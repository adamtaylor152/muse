// Unified System Health, Task Runner, Disk Space, Hardlink Verifier, and Recycle Bin Browser.
import { saveScheduleRule, scheduleRules, type ScheduleRule } from './schedules.ts';
import { constants as fsConstants } from 'node:fs';
import { copyFile, link, lstat, mkdir, readdir, realpath, rmdir, stat, statfs, unlink } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { clientCategories, pathMappings, removeEmptyFolders } from './acquire.ts';
import { can } from './auth.ts';
import { getConfig } from './config.ts';
import { buildRedactedDiagnostics, checkReleaseUpdate, getLogs, museVersion } from './diagnostics.ts';
import {
  detectDockerSocketInfo,
  discoverDockerStack,
  runDockerAutoConfig,
  type DockerAutoConfigOverride,
  type DockerTransport,
} from './docker-discovery.ts';
import { accountToken } from './identity.ts';
import { enqueue, getSetting, logActivity, setSetting } from './jobs.ts';
import { ffprobeAvailable } from './mediainfo.ts';
import { isRunningInContainer } from './paths.ts';
import { redactUrlCredentials } from './secrets.ts';
import { applyVerifiedStackMappings, verifyConnectedStack, type ApplyStackMappingsInput } from './stack-verifier.ts';
import { buildStorageAudit, detectContainerMounts, probeLocalDirectory, suggestLocalPathForRemote } from './storage-audit.ts';

export type WizardStatus = 'in_progress' | 'completed' | 'skipped';
export type WizardPath = 'fresh' | 'migrate';
export type WizardMedia = 'movie' | 'tv' | 'music';
export type WizardState = {
  status: WizardStatus;
  path: WizardPath | null;
  step: string;
  media: WizardMedia[];
  openInteractiveImport?: boolean;
  revision: number;
  updatedAt: string;
};

export type DetectedLocalService = {
  id: string;
  kind: string;
  category: 'server' | 'indexer' | 'client' | 'import';
  name: string;
  url: string;
  detail?: string;
};

type ProbeSpec = {
  id: string;
  kind: string;
  category: DetectedLocalService['category'];
  name: string;
  baseUrl: string;
  probeUrl: string;
  match: (res: Response, body: string) => { ok: boolean; kind?: string; name?: string; detail?: string };
};

/** Strictly hardcoded loopback probes (never user-supplied URLs) for first-run local app auto-detection. */
const LOCAL_PROBES: ProbeSpec[] = [
  {
    id: 'plex', kind: 'plex', category: 'server', name: 'Plex Media Server',
    baseUrl: 'http://127.0.0.1:32400', probeUrl: 'http://127.0.0.1:32400/identity',
    match: (res, body) => ({ ok: (res.ok || res.status === 401) && (body.includes('machineIdentifier') || body.includes('MediaContainer') || Boolean(res.headers.get('x-plex-protocol'))), detail: 'Detected on port 32400' }),
  },
  {
    id: 'jellyfin', kind: 'jellyfin', category: 'server', name: 'Jellyfin / Emby',
    baseUrl: 'http://127.0.0.1:8096', probeUrl: 'http://127.0.0.1:8096/System/Info/Public',
    match: (res, body) => {
      if (!res.ok) return { ok: false };
      try {
        const j = JSON.parse(body) as { ProductName?: string; ServerName?: string; Version?: string };
        if (!j.ServerName && !j.ProductName) return { ok: false };
        const isEmby = /emby/i.test(j.ProductName ?? '');
        return { ok: true, kind: isEmby ? 'emby' : 'jellyfin', name: j.ServerName || (isEmby ? 'Emby' : 'Jellyfin'), detail: j.Version ? `${isEmby ? 'Emby' : 'Jellyfin'} ${j.Version}` : undefined };
      } catch { return { ok: false }; }
    },
  },
  {
    id: 'navidrome', kind: 'subsonic', category: 'server', name: 'Navidrome',
    baseUrl: 'http://127.0.0.1:4533', probeUrl: 'http://127.0.0.1:4533/ping',
    match: (res, body) => ({ ok: res.ok && /ok|pong|navidrome/i.test(body), detail: 'Detected on port 4533' }),
  },
  {
    id: 'prowlarr', kind: 'prowlarr', category: 'indexer', name: 'Prowlarr',
    baseUrl: 'http://127.0.0.1:9696', probeUrl: 'http://127.0.0.1:9696/ping',
    match: (res, body) => ({ ok: res.ok && body.includes('OK'), detail: 'Detected on port 9696' }),
  },
  {
    id: 'jackett', kind: 'jackett', category: 'indexer', name: 'Jackett',
    baseUrl: 'http://127.0.0.1:9117', probeUrl: 'http://127.0.0.1:9117/UI/Login',
    match: (res, body) => ({
      ok: (res.ok && /jackett/i.test(body)) || (res.status >= 300 && res.status < 400 && /\/UI\//i.test(res.headers.get('location') ?? '')),
      detail: 'Detected on port 9117',
    }),
  },
  {
    id: 'qbittorrent', kind: 'qbittorrent', category: 'client', name: 'qBittorrent',
    baseUrl: 'http://127.0.0.1:8080', probeUrl: 'http://127.0.0.1:8080/api/v2/app/version',
    match: (res, body) => ({
      ok: (res.ok && /^v?\d+\.\d+/.test(body.trim())) || (res.status === 403 && /forbidden/i.test(body)),
      detail: res.ok && /^v?\d+\.\d+/.test(body.trim()) ? `qBittorrent ${body.trim()}` : 'Web UI detected on port 8080',
    }),
  },
  {
    id: 'sabnzbd-8080', kind: 'sabnzbd', category: 'client', name: 'SABnzbd',
    baseUrl: 'http://127.0.0.1:8080', probeUrl: 'http://127.0.0.1:8080/api?mode=version&output=json',
    match: (res, body) => {
      if (!res.ok) return { ok: false };
      try {
        const j = JSON.parse(body) as { version?: string };
        return j.version ? { ok: true, detail: `SABnzbd ${j.version}` } : { ok: false };
      } catch { return { ok: false }; }
    },
  },
  {
    id: 'sabnzbd-8085', kind: 'sabnzbd', category: 'client', name: 'SABnzbd',
    baseUrl: 'http://127.0.0.1:8085', probeUrl: 'http://127.0.0.1:8085/api?mode=version&output=json',
    match: (res, body) => {
      if (!res.ok) return { ok: false };
      try {
        const j = JSON.parse(body) as { version?: string };
        return j.version ? { ok: true, detail: `SABnzbd ${j.version}` } : { ok: false };
      } catch { return { ok: false }; }
    },
  },
  {
    id: 'transmission', kind: 'transmission', category: 'client', name: 'Transmission',
    baseUrl: 'http://127.0.0.1:9091', probeUrl: 'http://127.0.0.1:9091/transmission/rpc',
    match: (res) => ({ ok: res.status === 409 || res.status === 401 || res.ok, detail: 'Detected on port 9091' }),
  },
  {
    id: 'deluge', kind: 'deluge', category: 'client', name: 'Deluge',
    baseUrl: 'http://127.0.0.1:8112', probeUrl: 'http://127.0.0.1:8112/',
    match: (res, body) => ({ ok: res.ok && /deluge/i.test(body), detail: 'Detected on port 8112' }),
  },
  {
    id: 'nzbget', kind: 'nzbget', category: 'client', name: 'NZBGet',
    baseUrl: 'http://127.0.0.1:6789', probeUrl: 'http://127.0.0.1:6789/',
    match: (res, body) => ({
      ok: (res.status === 401 && /nzbget/i.test(res.headers.get('www-authenticate') ?? '')) || (res.ok && /nzbget/i.test(body)),
      detail: 'Detected on port 6789',
    }),
  },
  {
    id: 'slskd', kind: 'slskd', category: 'client', name: 'Soulseek (slskd)',
    baseUrl: 'http://127.0.0.1:5030', probeUrl: 'http://127.0.0.1:5030/api/v0/application',
    match: (res, body) => ({ ok: res.status === 401 || (res.ok && body.includes('version')), detail: 'Detected on port 5030' }),
  },
  {
    id: 'sonarr', kind: 'sonarr', category: 'import', name: 'Sonarr',
    baseUrl: 'http://127.0.0.1:8989', probeUrl: 'http://127.0.0.1:8989/ping',
    match: (res, body) => ({ ok: res.ok && body.includes('OK'), detail: 'Detected on port 8989' }),
  },
  {
    id: 'radarr', kind: 'radarr', category: 'import', name: 'Radarr',
    baseUrl: 'http://127.0.0.1:7878', probeUrl: 'http://127.0.0.1:7878/ping',
    match: (res, body) => ({ ok: res.ok && body.includes('OK'), detail: 'Detected on port 7878' }),
  },
  {
    id: 'lidarr', kind: 'lidarr', category: 'import', name: 'Lidarr',
    baseUrl: 'http://127.0.0.1:8686', probeUrl: 'http://127.0.0.1:8686/ping',
    match: (res, body) => ({ ok: res.ok && body.includes('OK'), detail: 'Detected on port 8686' }),
  },
  {
    id: 'seerr', kind: 'seerr', category: 'import', name: 'Seerr / Overseerr',
    baseUrl: 'http://127.0.0.1:5055', probeUrl: 'http://127.0.0.1:5055/api/v1/status',
    match: (res, body) => {
      if (!res.ok) return { ok: false };
      try {
        const j = JSON.parse(body) as { version?: string };
        return j.version ? { ok: true, detail: `v${j.version} on port 5055` } : { ok: false };
      } catch { return { ok: false }; }
    },
  },
  {
    id: 'tautulli', kind: 'tautulli', category: 'import', name: 'Tautulli',
    baseUrl: 'http://127.0.0.1:8181', probeUrl: 'http://127.0.0.1:8181/status',
    match: (res, body) => ({ ok: res.ok && /tautulli|plexpy|ok/i.test(body), detail: 'Detected on port 8181' }),
  },
];

/** Safely probes common loopback ports (127.0.0.1 only, 450ms timeout) to assist first-run setup. */
export async function probeLocalServices(fetchImpl: typeof fetch = fetch, timeoutMs = 450): Promise<DetectedLocalService[]> {
  const results = await Promise.allSettled(
    LOCAL_PROBES.map(async (spec): Promise<DetectedLocalService | null> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetchImpl(spec.probeUrl, { method: 'GET', signal: ctrl.signal, redirect: 'manual' });
        const body = await res.text().catch(() => '');
        const hit = spec.match(res, body.slice(0, 4096));
        if (!hit.ok) return null;
        return {
          id: spec.id,
          kind: hit.kind ?? spec.kind,
          category: spec.category,
          name: hit.name ?? spec.name,
          url: spec.baseUrl,
          ...(hit.detail ? { detail: hit.detail } : {}),
        };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  const seen = new Set<string>();
  const out: DetectedLocalService[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value) {
      const key = `${r.value.kind}:${r.value.url}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(r.value);
      }
    }
  }
  return out;
}

function normalizeWizardState(raw: unknown): WizardState | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const status: WizardStatus = o.status === 'completed' || o.status === 'skipped' ? o.status : 'in_progress';
  const path: WizardPath | null = o.path === 'fresh' || o.path === 'migrate' ? o.path : null;
  const step = typeof o.step === 'string' && o.step.trim() ? o.step.trim() : 'start';
  const mediaRaw = Array.isArray(o.media) ? o.media.filter((m): m is WizardMedia => m === 'movie' || m === 'tv' || m === 'music') : [];
  const media: WizardMedia[] = mediaRaw.length ? [...new Set(mediaRaw)] : ['movie', 'tv', 'music'];
  const openInteractiveImport = typeof o.openInteractiveImport === 'boolean' ? o.openInteractiveImport : undefined;
  const revision = typeof o.revision === 'number' && Number.isInteger(o.revision) && o.revision >= 1 ? o.revision : 1;
  const updatedAt = typeof o.updatedAt === 'string' ? o.updatedAt : new Date().toISOString();
  return { status, path, step, media, ...(openInteractiveImport !== undefined ? { openInteractiveImport } : {}), revision, updatedAt };
}

/**
 * `shortest` is the fewest hours an admin may set between runs, and is there only on tasks whose schedule can change: no more
 * often than usual for the ones that ask other services. `longest`: it looks back only so far, so a longer gap would miss
 * things. A `long` task carries on while there is work, so a time of day needs an end too. A `needed` task cannot be turned off.
 */
export const SYSTEM_TASKS: { kind: string; label: string; description: string; interval: string; shortest?: number; longest?: number; long?: true; needed?: true }[] = [
  { kind: 'rss-sync', label: 'Check indexers for new releases', description: 'Asks your indexers what has been posted since the last check.', interval: 'Every 15 minutes' },
  { kind: 'check-queue', label: 'Check downloads', description: 'Updates download progress and imports the ones that have finished.', interval: 'Every 30 seconds' },
  { kind: 'check-pending', label: 'Grab held releases', description: 'Grabs releases that were held back to wait for a better one, once the wait is over.', interval: 'Every minute' },
  { kind: 'enforce-seeding', label: 'Remove torrents that have finished seeding', description: 'Removes finished torrents once they reach the seeding ratio or time set for their indexer.', interval: 'Every 30 minutes' },
  { kind: 'search-missing', label: 'Search for missing titles and upgrades', description: 'Searches your indexers for monitored movies, shows and albums you do not have yet, and for better copies.', interval: 'Every 6 hours', shortest: 6 },
  { kind: 'backlog-hunter', label: 'Search the backlog a little at a time', description: 'Works through missing titles and upgrades a few at a time, within your search limits, and waits while anyone is watching remotely.', interval: 'As often as you set' },
  { kind: 'sync-companion-4k', label: 'Keep 1080p copies of 4K titles', description: 'Adds a 1080p copy of 4K titles that keep being converted during playback, and removes copies nobody uses.', interval: 'Every 6 hours', shortest: 6 },
  { kind: 'sync-prowlarr', label: 'Sync indexers from Prowlarr', description: 'Keeps your indexers, their API keys and whether each is on matched to Prowlarr.', interval: 'Every 6 hours', shortest: 6 },
  { kind: 'sync-jackett', label: 'Sync indexers from Jackett', description: 'Keeps your indexers matched to Jackett.', interval: 'Every 6 hours', shortest: 6 },
  { kind: 'check-integrations', label: 'Check connections and folders', description: 'Checks download client settings, that Muse can see the download folders, and that indexers respond.', interval: 'Every 30 minutes', shortest: 1, needed: true },
  { kind: 'media-digest', label: 'Send the weekly digest', description: 'Sends the household a weekly summary of new arrivals and titles that are leaving soon.', interval: 'Weekly' },
  { kind: 'scan-all', label: 'Scan library folders', description: 'Looks through the library folders for new, changed and removed files. On its schedule it leaves out libraries set to be scanned only by hand.', interval: 'Every 12 hours', shortest: 1 },
  { kind: 'reap-playback', label: 'End stale playback sessions', description: 'Ends playback sessions whose player has stopped reporting.', interval: 'Every minute' },
  { kind: 'index-streams', label: 'Read media tracks', description: 'Reads the video, audio and subtitle tracks and keyframes of files that have not been read yet.', interval: 'Every 30 minutes', shortest: 1, long: true, needed: true },
  { kind: 'analyze-video', label: 'Find intros and credits, and make seek pictures', description: 'Goes over video files that have not been done yet, one at a time, and waits while anyone is watching. Each library’s options say whether it takes part.', interval: 'Every 30 minutes', shortest: 1, long: true },
  { kind: 'analyze-audio', label: 'Analyse music', description: 'Works out loudness, tempo and key for music that has not been analysed yet.', interval: 'Every 30 minutes', shortest: 1, long: true },
  { kind: 'backfill-metadata', label: 'Fill in missing artwork and ratings', description: 'Fetches missing artwork, ratings, age ratings and genres for movies and shows.', interval: 'Every 30 minutes', shortest: 1, long: true },
  { kind: 'media-sync', label: 'Sync with media servers', description: 'Brings library contents and availability in line with Plex, Jellyfin and Emby.', interval: 'Every 6 hours', shortest: 6 },
  { kind: 'sync-overlays', label: 'Update poster badges', description: 'Puts your chosen 4K, HDR, Atmos, rating and leaving-soon badges on Plex posters.', interval: 'Daily', shortest: 24 },
  { kind: 'fetch-subtitles', label: 'Download missing subtitles', description: 'Downloads missing subtitles from OpenSubtitles.', interval: 'Every 6 hours', shortest: 6 },
  { kind: 'sync-smart-collections', label: 'Refresh smart collections', description: 'Refreshes rule-based and seasonal collections and what is pinned to Home.', interval: 'Every 6 hours', shortest: 6 },
  { kind: 'sync-franchises', label: 'Check franchises for new movies', description: 'Checks the movie franchises you monitor for newly announced sequels.', interval: 'Daily', shortest: 24 },
  { kind: 'release-radar', label: 'Check for newly released movies and shows', description: 'Checks for digital and physical releases that came out recently.', interval: 'Daily', shortest: 24, longest: 48 },
  { kind: 'sync-watchlists', label: 'Sync watchlists', description: 'Brings in people’s Plex and Trakt watchlists.', interval: 'Every 30 minutes', shortest: 1 },
  { kind: 'sync-lists', label: 'Refresh subscribed lists', description: 'Refreshes the Trakt, TMDB and Muse chart lists you subscribe to.', interval: 'Every 3 hours', shortest: 3 },
  { kind: 'sync-artists', label: 'Check artists for new albums', description: 'Checks MusicBrainz for new albums by artists you follow.', interval: 'Daily', shortest: 24 },
  { kind: 'music-radar', label: 'Check for new music releases', description: 'Checks for new releases by artists you follow and tells you about them.', interval: 'Daily', shortest: 24 },
  { kind: 'listenbrainz-scrobble', label: 'Send plays to ListenBrainz', description: 'Sends finished Plexamp and Jellyfin track plays to ListenBrainz.', interval: 'Every 15 minutes', shortest: 1 },
  { kind: 'retention', label: 'Clean up storage', description: 'Applies your storage clean-up and leaving-soon rules.', interval: 'Daily', shortest: 24 },
  { kind: 'empty-recycle-bin', label: 'Clear old files from the recycle bin', description: 'Deletes recycled files that are older than the time you chose to keep them.', interval: 'Daily', shortest: 24 },
  { kind: 'backup', label: 'Back up settings', description: 'Saves a copy of your Muse settings and rules.', interval: 'Daily', shortest: 24 },
  { kind: 'prune-jobs', label: 'Clear old task logs', description: 'Deletes logs of finished background tasks that are more than 7 days old.', interval: 'Daily' },
];

const ALLOWED_TASKS = new Set<string>(SYSTEM_TASKS.map((t) => t.kind));

type BinSpec = { binDir: string; rootPath: string | null; rootId: string | null };

async function recycleBins(db: pg.Pool): Promise<{ bins: BinSpec[]; retentionDays: number; customPath: string }> {
  const media = await getConfig(db, 'media');
  const { rows: roots } = await db.query<{ id: string; path: string }>(`select id, path from root_folder order by path`);
  if (media.recycleBinPath) {
    return {
      bins: [{ binDir: resolve(media.recycleBinPath), rootPath: null, rootId: null }],
      retentionDays: media.recycleBinDays,
      customPath: media.recycleBinPath,
    };
  }
  return {
    bins: roots.map((r) => ({ binDir: resolve(join(r.path, '.recycle')), rootPath: resolve(r.path), rootId: r.id })),
    retentionDays: media.recycleBinDays,
    customPath: '',
  };
}

/** Canonicalizes a path by resolving symlinks on its deepest existing ancestor while preserving missing trailing segments. */
async function realpathWithExistingAncestor(p: string): Promise<string | null> {
  const abs = resolve(p);
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    const real = await realpath(cur).catch(() => null);
    if (real) return tail.length ? join(real, ...tail) : real;
    const parent = dirname(cur);
    if (parent === cur) return null;
    tail.unshift(basename(cur));
    cur = parent;
  }
}

async function findContainingBin(targetPath: string, bins: BinSpec[]): Promise<{ bin: BinSpec; resolved: string; realBinDir: string; realPath: string } | null> {
  const resolved = resolve(targetPath);
  for (const bin of bins) {
    if (!resolved.startsWith(bin.binDir + sep)) continue;
    const realBinDir = await realpathWithExistingAncestor(bin.binDir);
    const realPath = await realpathWithExistingAncestor(resolved);
    if (!realBinDir || !realPath || !realPath.startsWith(realBinDir + sep)) return null;
    return { bin, resolved, realBinDir, realPath };
  }
  return null;
}

async function findContainingRoot(
  destPath: string,
  roots: { id: string; path: string }[],
  bins: BinSpec[],
): Promise<{ id: string; path: string; realRoot: string; realDest: string } | null> {
  const resolvedDest = resolve(destPath);
  const realDest = await realpathWithExistingAncestor(resolvedDest);
  if (!realDest) return null;
  // Never allow restoring back into a recycle bin directory.
  for (const bin of bins) {
    const realBin = await realpathWithExistingAncestor(bin.binDir);
    if (resolvedDest === bin.binDir || resolvedDest.startsWith(bin.binDir + sep)) return null;
    if (realBin && (realDest === realBin || realDest.startsWith(realBin + sep))) return null;
  }
  for (const root of roots) {
    const resolvedRoot = resolve(root.path);
    if (!resolvedDest.startsWith(resolvedRoot + sep)) continue;
    const realRoot = await realpathWithExistingAncestor(resolvedRoot);
    if (!realRoot || !realDest.startsWith(realRoot + sep)) continue;
    return { id: root.id, path: resolvedRoot, realRoot, realDest };
  }
  return null;
}

type RecycledItem = {
  path: string;
  relativePath: string;
  name: string;
  originalPath: string | null;
  size: number;
  deletedAt: string;
  binDir: string;
  rootPath: string | null;
};

async function listRecycledItems(bins: BinSpec[]): Promise<RecycledItem[]> {
  const items: RecycledItem[] = [];
  const walk = async (dir: string, bin: BinSpec) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full, bin);
      } else if (e.isFile()) {
        const s = await stat(full).catch(() => null);
        if (!s) continue;
        const rel = relative(bin.binDir, full);
        items.push({
          path: full,
          relativePath: rel,
          name: e.name,
          originalPath: bin.rootPath ? join(bin.rootPath, rel) : null,
          size: s.size,
          deletedAt: s.mtime.toISOString(),
          binDir: bin.binDir,
          rootPath: bin.rootPath,
        });
      }
    }
  };
  for (const bin of bins) await walk(bin.binDir, bin);
  items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  return items;
}

export function systemRoutes(
  app: FastifyInstance,
  {
    db,
    fetch: f,
    probeFetch,
    dockerTransport,
    hasTmdb = false,
    hasAggregator = false,
  }: {
    db: pg.Pool;
    fetch?: typeof fetch;
    probeFetch?: typeof fetch;
    dockerTransport?: DockerTransport;
    hasTmdb?: boolean;
    hasAggregator?: boolean;
  },
) {
  const requireAdmin = (req: { user?: Parameters<typeof can>[0] }, reply: { code: (n: number) => { send: (body: unknown) => unknown } }) => {
    if (req.user && !can(req.user, 'admin')) {
      reply.code(403).send({ error: 'Only admins can access system diagnostics' });
      return false;
    }
    return true;
  };

  /** Admin: unified System Health, Disk Space, Indexer/Client Health, and Scheduled Tasks status. */
  app.get('/api/system/status', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const [media, rules, rootsRes, idxRes, cliRes, jobsRes, pendingRes, ffprobe] = await Promise.all([
      getConfig(db, 'media'),
      scheduleRules(db),
      db.query<{ id: string; path: string; kind: string; works: number }>(
        `select r.id, r.path, r.kind, (select count(*) from work w where w.root_folder_id = r.id)::int as works from root_folder r order by r.path`,
      ),
      db.query<{ id: string; name: string; implementation: string; enabled: boolean; disabledUntil: string | null; cooldownUntil: string | null }>(
        `select i.id, i.name, i.implementation, i.enabled,
                i.disabled_until as "disabledUntil",
                h.cooldown_until as "cooldownUntil"
         from indexer i left join indexer_health h on h.indexer_id = i.id
         order by i.priority, i.name`,
      ),
      db.query<{ id: string; name: string; implementation: string; enabled: boolean; category: string | null }>(
        `select id, name, implementation, enabled, category from download_client order by name`,
      ),
      db.query<{ kind: string; status: string; finished_at: string | null; error: string | null; attempts: number; queued: number; running: number }>(
        `with latest as (
           select distinct on (kind) kind, status, finished_at, error, attempts
           from job order by kind, coalesce(finished_at, created_at) desc
         ),
         counts as (
           select kind,
                  count(*) filter (where status = 'queued')::int as queued,
                  count(*) filter (where status = 'running')::int as running
           from job group by kind
         )
         select l.kind, l.status, l.finished_at, l.error, l.attempts,
                coalesce(c.queued, 0) as queued, coalesce(c.running, 0) as running
         from latest l left join counts c on c.kind = l.kind`,
      ),
      db.query<{ n: number }>(`select count(*)::int as n from pending_release where status = 'pending'`),
      ffprobeAvailable(),
    ]);

    const disks = await Promise.all(rootsRes.rows.map(async (r) => {
      try {
        const fs = await statfs(r.path);
        const totalBytes = Number(fs.blocks) * Number(fs.bsize);
        const freeBytes = Number(fs.bavail) * Number(fs.bsize);
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        const usedPct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
        const freeMb = freeBytes / 1e6;
        const lowSpace = (media.minFreeSpaceMb > 0 && freeMb < media.minFreeSpaceMb) || (totalBytes > 0 && freeBytes / totalBytes < 0.08);
        return { ...r, exists: true, totalBytes, freeBytes, usedBytes, usedPct, lowSpace };
      } catch {
        return { ...r, exists: false, totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPct: 0, lowSpace: true };
      }
    }));

    const now = Date.now();
    const indexers = idxRes.rows.map(({ cooldownUntil, ...i }) => ({
      ...i,
      failing: Boolean(
        i.enabled
        && ((i.disabledUntil && Date.parse(i.disabledUntil) > now) || (cooldownUntil && Date.parse(cooldownUntil) > now)),
      ),
    }));

    const byKind = new Map(jobsRes.rows.map((j) => [j.kind, j]));
    const tasks = SYSTEM_TASKS.map((t) => {
      const j = byKind.get(t.kind);
      return {
        ...t,
        schedule: rules.get(t.kind) ?? null,
        lastStatus: j?.status ?? null,
        lastFinishedAt: j?.finished_at ?? null,
        lastError: j?.error ?? null,
        queued: j?.queued ?? 0,
        running: j?.running ?? 0,
      };
    });

    return {
      runtime: {
        museVersion: museVersion(),
        nodeVersion: process.version,
        platform: process.platform,
        uptimeSeconds: Math.round(process.uptime()),
        memoryRssBytes: process.memoryUsage().rss,
        ffprobeAvailable: ffprobe,
        workerEnabled: process.env.MUSE_WORKER !== 'off',
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        pendingReleases: pendingRes.rows[0]?.n ?? 0,
      },
      disks,
      indexers,
      clients: cliRes.rows,
      tasks,
    };
  });

  /** Admin: manually trigger any scheduled background task right now. */
  app.post<{ Params: { kind: string } }>('/api/system/tasks/:kind/run', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { kind } = req.params;
    if (!ALLOWED_TASKS.has(kind)) return reply.code(400).send({ error: `Unknown task: ${kind}` });
    await enqueue(db, kind, kind === 'rss-sync' || kind === 'scan-all' || SYSTEM_TASKS.some((t) => t.kind === kind && t.long) ? { manual: true } : {}, { dedupeKey: `manual:${kind}`, priority: 10 });
    return reply.code(202).send({ queued: true, kind });
  });

  /** Admin: give a task its own schedule, or (DELETE) go back to the usual one. The worker reads it within a minute. */
  const adjustable = (kind: string) => SYSTEM_TASKS.find((t) => t.kind === kind && t.shortest);
  app.put<{ Params: { kind: string }; Body: { every?: number; at?: string; until?: string; off?: true } }>('/api/system/tasks/:kind/schedule', {
    schema: { body: { type: 'object', additionalProperties: false, properties: {
      every: { type: 'integer', minimum: 1, maximum: 168 }, at: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }, until: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }, off: { const: true },
    } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const task = adjustable(req.params.kind);
    if (!task) return reply.code(400).send({ error: 'This task’s schedule cannot be changed' });
    const { every, at, until, off } = req.body;
    if ([every, at, off].filter((x) => x !== undefined).length !== 1 || (until !== undefined && at === undefined)) return reply.code(400).send({ error: 'Choose one way for this task to run' });
    if (off && task.needed) return reply.code(400).send({ error: `“${task.label}” cannot be turned off, but you can choose when it runs` });
    if (every !== undefined && every < task.shortest!) return reply.code(400).send({ error: `“${task.label}” can run every ${task.shortest === 1 ? 'hour' : `${task.shortest} hours`} at most` });
    if (every !== undefined && task.longest && every > task.longest) return reply.code(400).send({ error: `“${task.label}” has to run every ${task.longest} hours at least, or it misses things` });
    if (at !== undefined && Boolean(task.long) !== (until !== undefined)) return reply.code(400).send({ error: task.long ? `“${task.label}” can take hours: say when it should stop as well` : `“${task.label}” needs only a time to start` });
    if (at !== undefined && at === until) return reply.code(400).send({ error: 'Choose a different time to stop' });
    const rule: ScheduleRule = off ? { off } : at !== undefined ? { at, ...(until ? { until } : {}) } : { every: every! };
    await saveScheduleRule(db, task.kind, rule);
    return { kind: task.kind, schedule: rule };
  });
  app.delete<{ Params: { kind: string } }>('/api/system/tasks/:kind/schedule', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!adjustable(req.params.kind)) return reply.code(400).send({ error: 'This task’s schedule cannot be changed' });
    await saveScheduleRule(db, req.params.kind, null);
    return reply.code(204).send();
  });

  /** Admin: check whether download paths and library root folders share a filesystem for instant hardlinks & atomic moves. */
  app.get('/api/system/hardlinks', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const [{ rows: roots }, mappings, { rows: clients }] = await Promise.all([
      db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder order by path`),
      pathMappings(db),
      db.query<{ id: string; name: string }>(`select id, name from download_client`),
    ]);
    const clientName = new Map(clients.map((c) => [c.id, c.name]));

    const probeDev = async (p: string) => {
      const s = await stat(p).catch(() => null);
      return s ? { exists: true, dev: Number(s.dev) } : { exists: false, dev: null };
    };

    const rootInfos = await Promise.all(roots.map(async (r) => ({ ...r, ...(await probeDev(r.path)) })));
    const mappingInfos = await Promise.all(mappings.map(async (m) => ({
      ...m,
      clientName: m.clientId ? (clientName.get(m.clientId) ?? 'Download client') : 'All clients',
      ...(await probeDev(m.local)),
    })));

    const checks: {
      mappingId: string; clientName: string; remotePath: string; localPath: string;
      rootId: string; rootPath: string; rootKind: string;
      sameFilesystem: boolean; status: 'hardlink-ready' | 'copy-warning' | 'missing-path'; message: string;
    }[] = [];

    for (const m of mappingInfos) {
      for (const r of rootInfos) {
        if (!m.exists || !r.exists) {
          checks.push({
            mappingId: m.id, clientName: m.clientName, remotePath: m.remote, localPath: m.local,
            rootId: r.id, rootPath: r.path, rootKind: r.kind,
            sameFilesystem: false, status: 'missing-path',
            message: !m.exists ? `Download folder ${m.local} is not reachable.` : `Root folder ${r.path} is not reachable.`,
          });
        } else if (m.dev === r.dev) {
          checks.push({
            mappingId: m.id, clientName: m.clientName, remotePath: m.remote, localPath: m.local,
            rootId: r.id, rootPath: r.path, rootKind: r.kind,
            sameFilesystem: true, status: 'hardlink-ready',
            message: 'Same filesystem — instant hardlinks and atomic moves will work without doubling disk space.',
          });
        } else {
          checks.push({
            mappingId: m.id, clientName: m.clientName, remotePath: m.remote, localPath: m.local,
            rootId: r.id, rootPath: r.path, rootKind: r.kind,
            sameFilesystem: false, status: 'copy-warning',
            message: isRunningInContainer()
              ? 'Different filesystems — imports will copy files and double disk usage while seeding. Mount one shared parent volume (e.g. /data) in Docker.'
              : 'Different filesystems — imports will copy files and double disk usage while seeding. Keep downloads and media libraries on the same drive or volume for instant hardlinks.',
          });
        }
      }
    }

    const rootDevices = new Set(rootInfos.filter((r) => r.exists).map((r) => r.dev));
    return {
      roots: rootInfos,
      mappings: mappingInfos,
      checks,
      allRootsSameFilesystem: rootDevices.size <= 1,
    };
  });

  /** Admin: comprehensive Storage, Root Folder, Live Downloader API, Hardlink, and Docker Volume Audit. */
  app.get('/api/system/storage-audit', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return buildStorageAudit(db, { fetch: f });
  });

  /** Admin: test any two local paths to check if hardlinks / atomic moves are possible between them. */
  app.post<{ Body: { sourcePath: string; targetPath: string } }>('/api/system/hardlinks/check', {
    schema: {
      body: {
        type: 'object',
        required: ['sourcePath', 'targetPath'],
        additionalProperties: false,
        properties: {
          sourcePath: { type: 'string', minLength: 1, maxLength: 1000 },
          targetPath: { type: 'string', minLength: 1, maxLength: 1000 },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const [src, dst] = await Promise.all([stat(req.body.sourcePath).catch(() => null), stat(req.body.targetPath).catch(() => null)]);
    if (!src) return { sameFilesystem: false, status: 'missing-path', message: `Can’t see ${req.body.sourcePath}` };
    if (!dst) return { sameFilesystem: false, status: 'missing-path', message: `Can’t see ${req.body.targetPath}` };
    const same = Number(src.dev) === Number(dst.dev);
    return {
      sameFilesystem: same,
      status: same ? 'hardlink-ready' : 'copy-warning',
      message: same
        ? 'Same filesystem — instant hardlinks and atomic moves are supported.'
        : 'Different filesystems — files will be copied instead of hardlinked.',
    };
  });

  /** Admin: browse files in the recycle bin(s). */
  app.get('/api/system/recycle-bin', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { bins, retentionDays, customPath } = await recycleBins(db);
    const items = await listRecycledItems(bins);
    const totalBytes = items.reduce((n, i) => n + i.size, 0);
    return { retentionDays, customPath, totalBytes, count: items.length, items };
  });

  /** Admin: restore a recycled file back to its original library path (or custom destination inside a root folder). */
  app.post<{ Body: { path: string; destination?: string } }>('/api/system/recycle-bin/restore', {
    schema: {
      body: {
        type: 'object',
        required: ['path'],
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 2000 },
          destination: { type: 'string', minLength: 1, maxLength: 2000 },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { bins } = await recycleBins(db);
    const hit = await findContainingBin(req.body.path, bins);
    if (!hit) return reply.code(400).send({ error: 'File is not inside a configured recycle bin' });
    const exists = await lstat(hit.realPath).catch(() => null);
    if (!exists?.isFile()) return reply.code(404).send({ error: 'Recycled file no longer exists' });

    const rel = relative(hit.realBinDir, hit.realPath);
    const dest = req.body.destination ? resolve(req.body.destination) : hit.bin.rootPath ? join(hit.bin.rootPath, rel) : null;
    if (!dest) return reply.code(400).send({ error: 'Set a destination folder when restoring from a custom recycle bin path' });

    const { rows: roots } = await db.query<{ id: string; path: string }>(`select id, path from root_folder order by path`);
    const destRoot = await findContainingRoot(dest, roots, bins);
    if (!destRoot) {
      return reply.code(400).send({ error: 'Restore destination must be inside a configured library root folder' });
    }

    const occupied = await lstat(destRoot.realDest).then(() => true, (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    });
    if (occupied) {
      return reply.code(409).send({ error: 'A file already exists at the restore destination' });
    }

    await mkdir(dirname(destRoot.realDest), { recursive: true });
    // Atomic no-clobber restore: neither link nor COPYFILE_EXCL can overwrite an occupied destination.
    try {
      await link(hit.realPath, destRoot.realDest);
      await unlink(hit.realPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return reply.code(409).send({ error: 'A file already exists at the restore destination' });
      }
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP') {
        try {
          await copyFile(hit.realPath, destRoot.realDest, fsConstants.COPYFILE_EXCL);
        } catch (copyErr) {
          if ((copyErr as NodeJS.ErrnoException).code === 'EEXIST') {
            return reply.code(409).send({ error: 'A file already exists at the restore destination' });
          }
          throw copyErr;
        }
        await unlink(hit.realPath);
      } else {
        throw err;
      }
    }
    await removeEmptyFolders(dirname(hit.realPath), hit.realBinDir);

    // Reactivate a title whose added_at was cleared by retention cleanup; leave already-active titles untouched.
    const ancestorDirs = new Set<string>();
    for (const [d, r] of [[dest, destRoot.path], [destRoot.realDest, destRoot.realRoot]] as const) {
      let cur = dirname(d);
      while (cur !== r && cur.startsWith(r + sep)) {
        ancestorDirs.add(cur);
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    if (ancestorDirs.size) {
      await db.query(
        `update work set added_at = now(), updated_at = now()
         where added_at is null and status = 'active' and path = any ($1::text[])`,
        [[...ancestorDirs]],
      );
    }

    const top = relative(destRoot.path, dest).split(sep)[0];
    if (top && top !== '..') {
      const dir = join(destRoot.path, top);
      await enqueue(db, 'scan-folder', { rootId: destRoot.id, dir }, { dedupeKey: `scan-folder:${dir}` });
    }
    await logActivity(db, { kind: 'restore', message: `Restored ${basename(dest)} from the recycle bin` });
    return { restored: true, to: dest };
  });

  /** Admin: permanently delete one recycled file (when `path` is given) or empty the entire recycle bin. */
  app.delete<{ Body?: { path?: string } }>('/api/system/recycle-bin', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: { path: { type: 'string', minLength: 1, maxLength: 2000 } },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { bins } = await recycleBins(db);
    const singlePath = req.body?.path;
    if (singlePath) {
      const hit = await findContainingBin(singlePath, bins);
      if (!hit) return reply.code(400).send({ error: 'File is not inside a configured recycle bin' });
      const s = await lstat(hit.realPath).catch(() => null);
      if (!s?.isFile()) return reply.code(404).send({ error: 'Recycled file not found' });
      await unlink(hit.realPath);
      await removeEmptyFolders(dirname(hit.realPath), hit.realBinDir);
      return { removed: 1, freedBytes: s.size };
    }
    const items = await listRecycledItems(bins);
    let removed = 0, freedBytes = 0;
    for (const item of items) {
      const ok = await unlink(item.path).then(() => true, () => false);
      if (ok) {
        removed++;
        freedBytes += item.size;
        await removeEmptyFolders(dirname(item.path), item.binDir);
      }
    }
    for (const bin of bins) await rmdir(bin.binDir).catch(() => undefined);
    if (removed) await logActivity(db, { kind: 'cleanup', message: `Emptied recycle bin (${removed} file${removed === 1 ? '' : 's'})` });
    return { removed, freedBytes };
  });

  /** Admin: live first-run setup checklist + full guided wizard state & environment context. */
  app.get('/api/system/onboarding', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const [dismissed, rawWizard, plexTok, publicUrl, defaultMusicTargetId, counts, foldersRes, serversRes, targetsRes, indexersRes, clientsRes] = await Promise.all([
      getSetting<boolean>(db, 'onboarding.dismissed'),
      getSetting<unknown>(db, 'onboarding.wizard'),
      accountToken(db),
      getSetting<string>(db, 'publicUrl'),
      getSetting<string>(db, 'quality.defaultMusicTargetId'),
      db.query<{ folders: number; servers: number; indexers: number; clients: number; works: number; targets: number; users: number }>(
        `select
           (select count(*)::int from root_folder) as folders,
           (select count(*)::int from media_server) as servers,
           (select count(*)::int from indexer where enabled) as indexers,
           (select count(*)::int from download_client where enabled) as clients,
           (select count(*)::int from work where added_at is not null and status = 'active') as works,
           (select count(*)::int from quality_target) as targets,
           (select count(*)::int from app_user) as users`,
      ),
      db.query<{ id: string; path: string; kind: string; works: number }>(
        `select r.id, r.path, r.kind, (select count(*) from work w where w.root_folder_id = r.id)::int as works from root_folder r order by r.path`,
      ),
      db.query<{ id: string; kind: string; name: string; machineId: string | null }>(
        `select id, kind, name, settings->>'machineId' as "machineId" from media_server order by name`,
      ),
      db.query<{ id: string; name: string; isDefault: boolean; kind: string | null; createdAt: string }>(
        `select id, name, is_default as "isDefault", config->>'kind' as kind, created_at as "createdAt" from quality_target order by is_default desc, created_at asc, name asc`,
      ),
      db.query<{ id: string; name: string; implementation: string; enabled: boolean }>(
        `select id, name, implementation, enabled from indexer order by priority, name`,
      ),
      db.query<{ id: string; name: string; implementation: string; enabled: boolean; category: string | null; options: Record<string, unknown> | null; settings: Record<string, unknown> | null }>(
        `select id, name, implementation, enabled, category, options, settings from download_client order by name`,
      ),
    ]);
    const c = counts.rows[0]!;
    const mounts = await detectContainerMounts();
    const summaryFolders = await Promise.all(
      foldersRes.rows.map(async (folder) => {
        const probe = await probeLocalDirectory(folder.path);
        const suggestedPath = probe.status === 'missing'
          ? (probe.caseMatch ?? (await suggestLocalPathForRemote(db, folder.path, { kind: folder.kind, mounts })))
          : undefined;
        return {
          ...folder,
          exists: probe.exists,
          readable: probe.readable,
          status: probe.status,
          ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
          ...(suggestedPath ? { suggestedPath } : {}),
        };
      }),
    );
    const summaryClients = clientsRes.rows.map((cli) => {
      const settings = cli.settings ?? {};
      const url = typeof settings.url === 'string' && settings.url ? redactUrlCredentials(settings.url) : null;
      const hasSecret = ['password', 'apiKey', 'token'].some((k) => typeof settings[k] === 'string' && (settings[k] as string).trim().length > 0);
      return {
        id: cli.id,
        name: cli.name,
        implementation: cli.implementation,
        enabled: cli.enabled,
        category: cli.category ?? null,
        categories: clientCategories({ options: cli.options ?? undefined }),
        url,
        needsAuth: !cli.enabled && !hasSecret,
      };
    });
    const steps = [
      { id: 'folders', title: 'Add a folder of films, shows or music', detail: 'Muse scans it, matches every title and plays the files itself.', done: c.folders > 0, to: '/library-import', optional: false },
      { id: 'server', title: 'Connect Plex, Jellyfin or Emby', detail: 'If you run one already, Muse works beside it: watch history, live streams and collections stay in step.', done: c.servers > 0, to: '/settings?s=servers', optional: true },
      { id: 'indexer', title: 'Add an indexer or Prowlarr', detail: 'Connect Torznab/Newznab indexers or import all of Prowlarr in one click.', done: c.indexers > 0, to: '/settings?s=indexers', optional: true },
      { id: 'client', title: 'Connect a download client', detail: 'Hook up qBittorrent, SABnzbd, NZBGet, Transmission, Deluge, or rTorrent.', done: c.clients > 0, to: '/settings?s=clients', optional: true },
      { id: 'import', title: 'Move from Sonarr, Radarr, Lidarr, or Seerr', detail: 'Import existing libraries, quality profiles, requests, and Tautulli history.', done: c.works > 0, to: '/settings?s=import', optional: true },
    ];
    const required = steps.filter((s) => !s.optional);
    const doneCount = required.filter((s) => s.done).length;
    const musicTargets = targetsRes.rows.filter((t) => t.kind === 'music');
    const effectiveMusicId = musicTargets.some((t) => t.id === defaultMusicTargetId)
      ? defaultMusicTargetId
      : (musicTargets[0]?.id ?? null);
    const summaryTargets = targetsRes.rows.map(({ createdAt: _c, ...t }) => ({
      ...t,
      isMusicDefault: t.kind === 'music' && t.id === effectiveMusicId,
    }));
    const dockerInfo = detectDockerSocketInfo();
    return {
      dismissed: Boolean(dismissed),
      complete: doneCount === required.length,
      doneCount,
      totalRequired: required.length,
      steps,
      wizard: normalizeWizardState(rawWizard),
      environment: {
        inContainer: isRunningInContainer(),
        isDesktop: process.env.MUSE_DESKTOP === '1',
        platform: process.platform,
        hasTmdb: Boolean(hasTmdb),
        hasAggregator: Boolean(hasAggregator),
        hasPlexToken: Boolean(plexTok),
        publicUrl: publicUrl?.trim() || null,
        dockerSocketMounted: dockerInfo.socketMounted,
        dockerViaProxy: dockerInfo.viaProxy,
        dockerAvailable: Boolean(dockerTransport) || Boolean(dockerInfo.endpoint && (!dockerInfo.socketMounted || dockerInfo.readable)),
      },
      counts: c,
      summary: {
        folders: summaryFolders,
        servers: serversRes.rows,
        targets: summaryTargets,
        indexers: indexersRes.rows,
        clients: summaryClients,
      },
    };
  });

  /** Admin: update persisted first-run setup wizard progress, path, media focus, or completion status. */
  app.put<{
    Body: {
      status?: WizardStatus;
      path?: WizardPath | null;
      step?: string;
      media?: WizardMedia[];
      openInteractiveImport?: boolean;
      expectedRevision?: number;
      reopen?: boolean;
    };
  }>('/api/system/onboarding/wizard', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { enum: ['in_progress', 'completed', 'skipped'] },
          path: { anyOf: [{ enum: ['fresh', 'migrate'] }, { type: 'null' }] },
          step: { type: 'string', minLength: 1, maxLength: 40 },
          media: { type: 'array', minItems: 1, maxItems: 3, items: { enum: ['movie', 'tv', 'music'] } },
          openInteractiveImport: { type: 'boolean' },
          expectedRevision: { type: 'integer', minimum: 0 },
          reopen: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const client = await db.connect();
    try {
      await client.query('begin');
      const { rows: [existingRow] } = await client.query<{ value: unknown }>(
        `select value from setting where key = 'onboarding.wizard' for update`,
      );
      const existing = normalizeWizardState(existingRow?.value);
      if (existing && req.body.expectedRevision !== undefined && existing.revision !== req.body.expectedRevision) {
        await client.query('rollback');
        return reply.code(409).send({ error: 'Setup state changed in another tab.', wizard: existing });
      }
      const prev: WizardState = existing ?? {
        status: 'in_progress',
        path: null,
        step: 'start',
        media: ['movie', 'tv', 'music'],
        revision: 0,
        updatedAt: new Date().toISOString(),
      };
      const prevTerminal = prev.status === 'completed' || prev.status === 'skipped';
      // Never allow an in-flight progress write to reopen a finished/skipped wizard unless explicitly reopened.
      if (prevTerminal && req.body.status === 'in_progress' && req.body.reopen !== true) {
        await client.query('rollback');
        return prev;
      }
      const nextStatus: WizardStatus = req.body.status ?? prev.status;
      const nextOpenImport = req.body.openInteractiveImport !== undefined ? req.body.openInteractiveImport : prev.openInteractiveImport;
      const next: WizardState = {
        status: nextStatus,
        path: req.body.path !== undefined ? req.body.path : prev.path,
        step: req.body.step ?? prev.step,
        media: req.body.media ? [...new Set(req.body.media)] : prev.media,
        ...(nextOpenImport !== undefined ? { openInteractiveImport: nextOpenImport } : {}),
        revision: prev.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      await client.query(
        `insert into setting (key, value) values ('onboarding.wizard', $1::jsonb)
         on conflict (key) do update set value = excluded.value`,
        [JSON.stringify(next)],
      );
      await client.query('commit');
      return next;
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
  });

  /** Admin: safely probes common localhost ports (127.0.0.1 only) to auto-detect locally running media & *arr apps. */
  app.get('/api/system/probe-local', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { services: await probeLocalServices(probeFetch ?? fetch) };
  });

  /** Admin: read-only Docker Engine sibling container discovery (never returns secrets to the browser). */
  app.get('/api/system/docker-discover', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return discoverDockerStack(db, { transport: dockerTransport });
  });

  /** Admin: 1-click Docker auto-configuration using server-side secret extraction and exact host-mount math. */
  app.post<{
    Body?: {
      containerIds?: string[];
      overrides?: Record<string, DockerAutoConfigOverride>;
      enqueueImports?: boolean;
    };
  }>('/api/system/docker-autoconfig', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          containerIds: { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 128 } },
          enqueueImports: { type: 'boolean' },
          overrides: {
            type: 'object',
            maxProperties: 100,
            additionalProperties: {
              type: 'object',
              additionalProperties: false,
              properties: {
                url: { type: 'string', maxLength: 500 },
                username: { type: 'string', maxLength: 200 },
                password: { type: 'string', maxLength: 500 },
                apiKey: { type: 'string', maxLength: 500 },
                category: { type: 'string', maxLength: 100 },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    try {
      return await runDockerAutoConfig(db, req.body ?? {}, { transport: dockerTransport, fetch: f });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** Admin: Cross-app live directory, file-signature & R/W permissions verifier across Plex/Jellyfin, staged *arr apps, and download clients. */
  app.post('/api/system/verify-stack', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    try {
      return await verifyConnectedStack(db, { fetch: f, dockerTransport });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** Admin: Atomically apply verified cross-app root folders, media server folder maps, *arr rootFolderMaps, and download path mappings. */
  app.post<{ Body: ApplyStackMappingsInput }>('/api/system/verify-stack/apply', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          addRootFolders: {
            type: 'array',
            maxItems: 100,
            items: {
              type: 'object',
              required: ['path', 'kind'],
              additionalProperties: false,
              properties: {
                path: { type: 'string', minLength: 1, maxLength: 1000 },
                kind: { enum: ['movie', 'series', 'music'] },
              },
            },
          },
          mediaServerMappings: {
            type: 'array',
            maxItems: 200,
            items: {
              type: 'object',
              required: ['serverId', 'from', 'to'],
              additionalProperties: false,
              properties: {
                serverId: { type: 'string', format: 'uuid' },
                from: { type: 'string', minLength: 1, maxLength: 1000 },
                to: { type: 'string', minLength: 1, maxLength: 1000 },
              },
            },
          },
          arrRootFolderMaps: {
            type: 'array',
            maxItems: 200,
            items: {
              type: 'object',
              required: ['stagedId', 'remotePath', 'musePath'],
              additionalProperties: false,
              properties: {
                stagedId: { type: 'string', minLength: 1, maxLength: 100 },
                remotePath: { type: 'string', minLength: 1, maxLength: 1000 },
                musePath: { type: 'string', minLength: 1, maxLength: 1000 },
              },
            },
          },
          downloadPathMappings: {
            type: 'array',
            maxItems: 200,
            items: {
              type: 'object',
              required: ['remote', 'local'],
              additionalProperties: false,
              properties: {
                clientId: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] },
                remote: { type: 'string', minLength: 1, maxLength: 1000 },
                local: { type: 'string', minLength: 1, maxLength: 1000 },
              },
            },
          },
          startStagedImports: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    try {
      return await applyVerifiedStackMappings(db, req.body ?? {});
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Body: { dismissed: boolean } }>('/api/system/onboarding/dismiss', {
    schema: { body: { type: 'object', required: ['dismissed'], additionalProperties: false, properties: { dismissed: { type: 'boolean' } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await setSetting(db, 'onboarding.dismissed', req.body.dismissed);
    return { ok: true, dismissed: req.body.dismissed };
  });

  /** Admin: live in-memory log tail (newest first), filterable by level and search text. */
  app.get<{ Querystring: { level?: string; q?: string; limit?: string } }>('/api/system/logs', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const limit = req.query.limit ? Number(req.query.limit) : 200;
    return { entries: getLogs({ level: req.query.level, q: req.query.q, limit: Number.isFinite(limit) ? limit : 200 }) };
  });

  /** Admin: one-click secret-free diagnostics JSON bundle for support/bug reports. */
  app.get('/api/system/diagnostics', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const bundle = await buildRedactedDiagnostics(db);
    reply.header('content-disposition', 'attachment; filename="muse-diagnostics.json"');
    return bundle;
  });

  /** Admin: check GitHub releases for a newer Muse 360 version (cached 24h unless ?fresh=1). */
  app.get<{ Querystring: { fresh?: string } }>('/api/system/update', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return checkReleaseUpdate(db, f ?? fetch, { fresh: req.query.fresh === '1' || req.query.fresh === 'true' });
  });
}
