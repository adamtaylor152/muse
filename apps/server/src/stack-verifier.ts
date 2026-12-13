// Cross-App Live Directory, File-Signature & Permissions Verification Engine.
// Collects live paths & sample files from connected Media Servers (Plex, Jellyfin, Emby — including custom libraries
// like /cartoons and /documentaries), staged *arr apps (Sonarr, Radarr, Lidarr), and Download Clients (completed,
// per-category, and temporary/incomplete directories), then mathematically verifies which Muse local folders match
// the same physical disk directories, checks Read + Write permissions, and verifies hardlink / atomic-move alignment.
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import type { JellyfinServer } from '@muse/mediaserver';
import type pg from 'pg';
import { pathMappings, type IntegrationRow, type PathMapping } from './acquire.ts';
import { discoverDockerStack, type DockerTransport } from './docker-discovery.ts';
import {
  enqueueImportServices,
  loadStoredStagedServices,
  updateStagedServiceRootFolderMap,
} from './import-queue.ts';
import { auditDownloadClient, type DownloadClientHealthReport } from './integration-health.ts';
import { setSetting } from './jobs.ts';
import { isRunningInContainer, normalizeRootPath } from './paths.ts';
import { connect, withPlex, type FolderMapping, type ServerRow } from './routes-mediaserver.ts';
import { detectContainerMounts, probeLocalDirectory } from './storage-audit.ts';

export type MatchConfidence = 'file-verified' | 'folder-verified' | 'docker-mount' | 'exact-path' | 'unmatched';

export type VerifiedMediaServerRef = {
  serverId: string;
  serverName: string;
  serverKind: ServerRow['kind'];
  libraryName: string;
  libraryKind: 'movie' | 'series' | 'music' | null;
  remotePath: string;
  mapped: boolean;
  confidence: MatchConfidence;
  matchedFiles: number;
  matchedTitles: string[];
  sampleCount: number;
};

export type VerifiedArrRef = {
  stagedId: string;
  app: 'sonarr' | 'radarr' | 'lidarr';
  label: string;
  remotePath: string;
  mapped: boolean;
  confidence: MatchConfidence;
  matchedFiles: number;
  matchedTitles: string[];
  sampleCount: number;
};

export type VerifiedMediaLocation = {
  id: string;
  displayName: string;
  kind: 'movie' | 'series' | 'music';
  musePath: string | null;
  alreadyRootFolder: boolean;
  isCustomLibrary: boolean;
  readWriteStatus: 'read-write' | 'read-only' | 'permission-denied' | 'missing';
  readable: boolean;
  writable: boolean;
  dev: number | null;
  hardlinkReady: boolean | null;
  confidence: MatchConfidence;
  matchedFiles: number;
  matchedTitles: string[];
  mediaServers: VerifiedMediaServerRef[];
  arrApps: VerifiedArrRef[];
};

export type VerifiedDownloadClient = DownloadClientHealthReport & {
  readWriteStatus: 'read-write' | 'read-only' | 'unreadable' | 'overlap' | 'paused' | 'unreachable';
  hardlinkReady: boolean | null;
};

export type StackVerificationReport = {
  checkedAt: string;
  environment: {
    inContainer: boolean;
    uid: number | null;
    gid: number | null;
    mounts: string[];
  };
  summary: {
    status: 'ready' | 'needs-review' | 'action-required';
    mediaVerified: number;
    mediaUnmatched: number;
    mediaReadOnly: number;
    customLibrariesFound: number;
    clientsReachable: number;
    clientsTotal: number;
    clientsReadOnly: number;
    clientsUnreadable: number;
    pendingMappings: number;
    stagedImportsWaiting: number;
  };
  mediaLocations: VerifiedMediaLocation[];
  downloadClients: VerifiedDownloadClient[];
  warnings: string[];
};

export type LocalDirCandidate = {
  path: string;
  readable: boolean;
  writable: boolean;
  dev: number | null;
  childNames: Set<string>;
  childRawByLower: Map<string, string>;
};

export type ContentMatchResult = {
  musePath: string;
  confidence: 'file-verified' | 'folder-verified' | 'exact-path';
  matchedFiles: number;
  matchedTitles: string[];
  score: number;
};

const SKIP_DIR_NAMES = new Set([
  'proc', 'sys', 'dev', 'etc', 'run', 'tmp', 'var', 'usr', 'lib', 'lib64', 'bin', 'sbin', 'app', 'boot',
  'node_modules', '.git', '.recycle', '@eaDir', '#recycle', '$RECYCLE.BIN', 'System Volume Information',
  'lost+found', 'appdata', 'config', 'cache',
]);

const STANDARD_LIBRARY_NAMES = new Set(['movies', 'movie', 'films', 'tv', 'tv shows', 'shows', 'series', 'music', 'audio']);

function normalizeSlash(p: string): string {
  const s = p.replace(/\\/g, '/').trim();
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

/** Extracts the relative tail of `fullPath` underneath `remoteRoot` (case-insensitive for Windows/mixed roots). */
export function relativeUnderRoot(remoteRoot: string, fullPath: string): string | null {
  const root = normalizeSlash(remoteRoot);
  const full = normalizeSlash(fullPath);
  if (!root || !full) return null;
  if (full.toLowerCase() === root.toLowerCase()) return '';
  const prefix = root === '/' ? '/' : `${root}/`;
  if (full.toLowerCase().startsWith(prefix.toLowerCase())) {
    return full.slice(prefix.length).replace(/^\/+/, '');
  }
  return null;
}

/** Scans Muse's visible local directories (container mounts + existing root parents + extraBases, depth 0..3) cleanly. */
export async function scanMuseCandidateDirs(
  db: pg.Pool,
  opts: { extraBases?: string[]; maxDirs?: number } = {},
): Promise<LocalDirCandidate[]> {
  const maxDirs = opts.maxDirs ?? 180;
  const [mounts, rootsRes] = await Promise.all([
    detectContainerMounts(),
    db.query<{ path: string }>(`select path from root_folder order by path`),
  ]);

  const seedBases = [
    ...new Set([
      ...(opts.extraBases ?? []),
      ...mounts.map((m) => m.mountPoint).filter((m) => m !== '/config' && m !== '/cache'),
      ...rootsRes.rows.flatMap((r) => [r.path, dirname(r.path), dirname(dirname(r.path))]),
      '/media',
      '/data',
      '/mnt',
      '/srv',
      '/share',
      '/volume1',
    ].map((p) => normalizeRootPath(p)).filter((b) => b && b !== '/' && b !== '.')),
  ];

  const visited = new Set<string>();
  const candidates: LocalDirCandidate[] = [];

  const queue: { path: string; depth: number }[] = [];
  for (const base of seedBases) {
    if (visited.has(base)) continue;
    const st = await stat(base).catch(() => null);
    if (!st?.isDirectory()) continue;
    visited.add(base);
    queue.push({ path: base, depth: 0 });
  }

  while (queue.length > 0 && candidates.length < maxDirs) {
    const cur = queue.shift()!;
    const st = await stat(cur.path).catch(() => null);
    if (!st?.isDirectory()) continue;
    const readable = await access(cur.path, fsConstants.R_OK).then(() => true, () => false);
    if (!readable) continue;
    const writable = await access(cur.path, fsConstants.W_OK).then(() => true, () => false);
    const entries = await readdir(cur.path, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;

    const childNames = new Set<string>();
    const childRawByLower = new Map<string, string>();
    const subdirs: string[] = [];

    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (SKIP_DIR_NAMES.has(e.name)) continue;
      const lower = e.name.toLowerCase();
      childNames.add(lower);
      childRawByLower.set(lower, e.name);
      if (e.isDirectory() && cur.depth < 2) {
        subdirs.push(join(cur.path, e.name));
      }
    }

    candidates.push({
      path: cur.path,
      readable,
      writable,
      dev: Number(st.dev),
      childNames,
      childRawByLower,
    });

    // Descend into subdirectories to discover custom folders like /media/Cartoons, /data/media/Documentaries, etc.
    // Cap fanout so a library with 5,000 movie folders doesn't enqueue 5,000 movie subfolders!
    if (cur.depth < 2 && subdirs.length > 0 && subdirs.length <= 40) {
      for (const sub of subdirs) {
        if (visited.has(sub)) continue;
        visited.add(sub);
        queue.push({ path: sub, depth: cur.depth + 1 });
      }
    }
  }

  return candidates;
}

/**
 * Matches a remote Plex/Jellyfin library location or *arr root folder against Muse's visible local directories
 * using real file stat verification and child title-folder overlap (works for arbitrary container paths and custom
 * libraries like /cartoons or /documentaries).
 */
export async function matchRemoteDirByContent(
  remoteRoot: string,
  samplePaths: string[],
  candidates: LocalDirCandidate[],
): Promise<ContentMatchResult | null> {
  const normRemote = normalizeSlash(remoteRoot);
  const relTails: string[] = [];
  const topSegments = new Set<string>();
  const topSegmentRaw = new Map<string, string>();

  for (const raw of samplePaths) {
    const rel = relativeUnderRoot(normRemote, raw);
    if (!rel) continue;
    relTails.push(rel);
    const first = rel.split('/')[0]?.trim();
    if (first) {
      topSegments.add(first.toLowerCase());
      topSegmentRaw.set(first.toLowerCase(), first);
    }
  }

  const candidateByPath = new Map(candidates.map((c) => [normalizeSlash(c.path), c]));
  let best: ContentMatchResult | null = null;

  for (const cand of candidates) {
    const matchedTitleList: string[] = [];
    for (const seg of topSegments) {
      if (cand.childNames.has(seg)) {
        matchedTitleList.push(cand.childRawByLower.get(seg) ?? topSegmentRaw.get(seg) ?? seg);
      }
    }

    // Only stat actual files when at least 1 top-level segment matches (or exact path matches) to stay ultra-fast.
    const exactPathMatch = normalizeSlash(cand.path) === normRemote;
    let matchedFiles = 0;
    if (matchedTitleList.length > 0 || (exactPathMatch && relTails.length > 0)) {
      const filesToProbe = relTails.filter((t) => t.includes('/') || /\.[a-z0-9]{2,5}$/i.test(t)).slice(0, 8);
      for (const rel of filesToProbe) {
        const existsOnDisk = await stat(join(cand.path, rel)).then(() => true, () => false);
        if (existsOnDisk) matchedFiles++;
      }
    }

    if (matchedFiles > 0) {
      const score = 10_000 + matchedFiles * 100 + matchedTitleList.length * 10 + (exactPathMatch ? 5 : 0);
      if (!best || score > best.score) {
        best = {
          musePath: cand.path,
          confidence: 'file-verified',
          matchedFiles,
          matchedTitles: matchedTitleList.slice(0, 5),
          score,
        };
      }
    } else if (matchedTitleList.length > 0) {
      const score = 1_000 + matchedTitleList.length * 25 + (exactPathMatch ? 5 : 0);
      if (!best || score > best.score) {
        best = {
          musePath: cand.path,
          confidence: 'folder-verified',
          matchedFiles: 0,
          matchedTitles: matchedTitleList.slice(0, 5),
          score,
        };
      }
    }
  }

  if (best) return best;

  // Fallback: exact path exists and is readable in Muse (e.g. empty library folder with 0 items yet).
  const exact = candidateByPath.get(normRemote);
  if (exact?.readable) {
    return { musePath: exact.path, confidence: 'exact-path', matchedFiles: 0, matchedTitles: [], score: 100 };
  }
  const directProbe = await probeLocalDirectory(normRemote);
  if (directProbe.readable) {
    return { musePath: directProbe.path, confidence: 'exact-path', matchedFiles: 0, matchedTitles: [], score: 100 };
  }

  return null;
}

/**
 * Streams an *arr list endpoint (`/api/v3/movie`, `/api/v3/series`, `/api/v1/artist`) and extracts up to `perRoot`
 * sample `path` entries per root folder while reading at most `maxBytes` (prevents 40 MB JSON spikes on 80k-show installs).
 */
export async function sampleArrRootFolders(
  app: 'sonarr' | 'radarr' | 'lidarr',
  baseUrl: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
  opts: { perRoot?: number; maxBytes?: number } = {},
): Promise<{ rootPath: string; samplePaths: string[] }[]> {
  const perRoot = opts.perRoot ?? 20;
  const maxBytes = opts.maxBytes ?? 2_500_000;
  const cleanUrl = baseUrl.replace(/\/+$/, '');
  const apiVer = app === 'lidarr' ? 'v1' : 'v3';
  const headers = { 'X-Api-Key': apiKey, accept: 'application/json' };

  const rfRes = await fetchFn(`${cleanUrl}/api/${apiVer}/rootfolder`, {
    headers,
    signal: AbortSignal.timeout(8_000),
  });
  if (!rfRes.ok) throw new Error(`${app} rootfolder returned HTTP ${rfRes.status}`);
  const rfJson = (await rfRes.json()) as { path?: string }[];
  const roots = rfJson.map((r) => normalizeSlash(r.path ?? '')).filter(Boolean);
  if (!roots.length) return [];

  const samplesByRoot = new Map<string, string[]>(roots.map((r) => [r, []]));
  const endpoint = app === 'radarr'
    ? `${cleanUrl}/api/v3/movie`
    : app === 'lidarr'
      ? `${cleanUrl}/api/v1/artist`
      : `${cleanUrl}/api/v3/series?includeSeasonImages=false`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8_000);
  try {
    const res = await fetchFn(endpoint, { headers, signal: ctrl.signal });
    if (!res.ok) return roots.map((rootPath) => ({ rootPath, samplePaths: [] }));

    const pushPath = (rawPath: string) => {
      const norm = normalizeSlash(rawPath);
      if (!norm) return;
      for (const r of roots) {
        const list = samplesByRoot.get(r)!;
        if (list.length >= perRoot) continue;
        if (relativeUnderRoot(r, norm)) {
          list.push(norm);
          return;
        }
      }
    };
    const allFull = () => roots.every((r) => (samplesByRoot.get(r)?.length ?? 0) >= perRoot);

    if (!res.body) {
      const items = (await res.json().catch(() => [])) as { path?: string; movieFile?: { path?: string } }[];
      for (const item of items) {
        if (item.movieFile?.path) pushPath(item.movieFile.path);
        else if (item.path) pushPath(item.path);
        if (allFull()) break;
      }
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let totalBytes = 0;
      const pathRe = /"path"\s*:\s*"((?:[^"\\]|\\.)+)"/g;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        buf += decoder.decode(value, { stream: true });
        let m: RegExpExecArray | null;
        let lastIdx = 0;
        pathRe.lastIndex = 0;
        while ((m = pathRe.exec(buf)) !== null) {
          lastIdx = pathRe.lastIndex;
          try {
            const decoded = JSON.parse(`"${m[1]}"`) as string;
            pushPath(decoded);
          } catch { /* ignore malformed escape */ }
          if (allFull()) break;
        }
        // Keep trailing tail in case a `"path":"..."` token spans chunks.
        buf = buf.slice(Math.max(lastIdx, buf.length - 512));
        if (allFull() || totalBytes >= maxBytes) {
          await reader.cancel().catch(() => undefined);
          break;
        }
      }
    }
  } catch {
    // Aborted early or timed out — return whatever samples were collected so far.
  } finally {
    clearTimeout(timer);
  }

  return roots.map((rootPath) => ({ rootPath, samplePaths: samplesByRoot.get(rootPath) ?? [] }));
}

type SampledServerLibrary = {
  serverId: string;
  serverName: string;
  serverKind: ServerRow['kind'];
  libraryName: string;
  libraryKind: 'movie' | 'series' | 'music' | null;
  remotePath: string;
  samplePaths: string[];
  existingMaps: FolderMapping[];
};

/** Samples ALL library sections (including custom ones like /cartoons, /documentaries) and up to 25 real files per section. */
async function sampleMediaServerLibraries(
  db: pg.Pool,
  row: ServerRow,
  fetchFn?: typeof fetch,
): Promise<SampledServerLibrary[]> {
  const existingMaps = row.settings.folders ?? [];
  const out: SampledServerLibrary[] = [];

  if (row.kind === 'plex') {
    await withPlex(db, row, fetchFn, async (p) => {
      const sections = await p.sections();
      for (const sec of sections) {
        const kind: 'movie' | 'series' | 'music' | null =
          sec.type === 'movie' ? 'movie' : sec.type === 'show' ? 'series' : sec.type === 'artist' ? 'music' : null;
        if (!sec.locations.length) continue;
        // Sample actual media files (movie -> movie, show -> episode, artist -> track) in ONE small paged request!
        const itemType = sec.type === 'show' ? 'episode' : sec.type === 'artist' ? 'track' : sec.type === 'movie' ? 'movie' : undefined;
        let files: string[] = [];
        if (itemType) {
          const page = await p.items(sec.key, { type: itemType, offset: 0, size: 35 }).catch(() => ({ items: [] }));
          files = page.items.flatMap((it) => it.files ?? []).filter(Boolean);
        }
        for (const loc of sec.locations) {
          const normLoc = normalizeSlash(loc);
          const locSamples = files.filter((f) => relativeUnderRoot(normLoc, f) !== null);
          out.push({
            serverId: row.id,
            serverName: row.name,
            serverKind: row.kind,
            libraryName: sec.title,
            libraryKind: kind,
            remotePath: normLoc,
            samplePaths: locSamples,
            existingMaps,
          });
        }
      }
    });
    return out;
  }

  if (row.kind === 'jellyfin' || row.kind === 'emby') {
    const jf = connect(row, fetchFn) as JellyfinServer;
    const libs = await jf.libraries();
    for (const lib of libs) {
      const low = (lib.collectionType ?? '').toLowerCase();
      const kind: 'movie' | 'series' | 'music' | null =
        low === 'movies' ? 'movie' : low === 'tvshows' ? 'series' : low === 'music' ? 'music' : null;
      if (!lib.locations.length) continue;
      const includeItemTypes = kind === 'movie' ? ['Movie'] : kind === 'series' ? ['Episode', 'Series'] : kind === 'music' ? ['Audio'] : ['Movie', 'Episode', 'Series'];
      const page = await jf.items({ parentId: lib.id, includeItemTypes, limit: 35 }).catch(() => ({ items: [] }));
      const paths = page.items.map((it) => it.path).filter((x): x is string => Boolean(x));
      for (const loc of lib.locations) {
        const normLoc = normalizeSlash(loc);
        const locSamples = paths.filter((p) => relativeUnderRoot(normLoc, p) !== null);
        out.push({
          serverId: row.id,
          serverName: row.name,
          serverKind: row.kind,
          libraryName: lib.name,
          libraryKind: kind,
          remotePath: normLoc,
          samplePaths: locSamples,
          existingMaps,
        });
      }
    }
    return out;
  }

  return out;
}

function inferMediaKindFromName(name: string): 'movie' | 'series' | 'music' {
  const n = name.toLowerCase();
  if (/\b(music|audio|flac|mp3|albums?|artists?|soundtracks?)\b/.test(n)) return 'music';
  if (/\b(tv|shows?|series|anime|cartoon|cartoons|kids|animation|television|docuseries)\b/.test(n)) return 'series';
  return 'movie';
}

function isCustomLibraryName(name: string, path: string): boolean {
  const n = name.trim().toLowerCase();
  const base = basename(path).trim().toLowerCase();
  return !STANDARD_LIBRARY_NAMES.has(n) && !STANDARD_LIBRARY_NAMES.has(base);
}

/**
 * Runs the unified Cross-App Live Directory, File-Signature & Permissions Verification across all connected
 * Media Servers (Plex/Jellyfin/Emby), staged *arr apps (Sonarr/Radarr/Lidarr), Download Clients, and Muse's disk.
 */
export async function verifyConnectedStack(
  db: pg.Pool,
  opts: { fetch?: typeof fetch; dockerTransport?: DockerTransport; extraBases?: string[] } = {},
): Promise<StackVerificationReport> {
  const inContainer = isRunningInContainer();
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  const warnings: string[] = [];

  const [mounts, rootsRes, serversRes, clientsRes, stagedServices, candidateDirs, dockerReport] = await Promise.all([
    detectContainerMounts(),
    db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder order by path`),
    db.query<ServerRow>(`select id, kind, name, settings from media_server order by name`),
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client order by name`),
    loadStoredStagedServices(db),
    scanMuseCandidateDirs(db, { extraBases: opts.extraBases }),
    discoverDockerStack(db, { transport: opts.dockerTransport }).catch(() => null),
  ]);

  // Build Docker mount lookup (remote peer container path -> exact Muse container path) when docker.sock is available.
  const dockerMountByPeer = new Map<string, string>();
  if (dockerReport?.available) {
    for (const app of dockerReport.apps) {
      for (const m of app.mounts) {
        if (m.musePath) {
          dockerMountByPeer.set(`${app.kind}:${normalizeSlash(m.peerPath)}`, normalizeSlash(m.musePath));
        }
      }
    }
  }
  const dockerMatchFor = (kind: string, remotePath: string): string | null => {
    const norm = normalizeSlash(remotePath);
    for (const [k, museBase] of dockerMountByPeer) {
      if (!k.startsWith(`${kind}:`)) continue;
      const peerBase = k.slice(kind.length + 1);
      const rel = relativeUnderRoot(peerBase, norm);
      if (rel !== null) return rel ? posix.join(museBase, rel) : museBase;
    }
    return null;
  };

  // Sample all media servers, staged *arr apps, and download clients concurrently.
  const arrStaged = stagedServices.filter(
    (s) => (s.app === 'sonarr' || s.app === 'radarr' || s.app === 'lidarr') && s.config.url && s.config.apiKey,
  );

  const [serverSamplesList, arrSamplesList, clientReports] = await Promise.all([
    Promise.all(
      serversRes.rows.map(async (srv) => {
        try {
          return await sampleMediaServerLibraries(db, srv, opts.fetch);
        } catch (err) {
          warnings.push(`Could not inspect ${srv.name}: ${err instanceof Error ? err.message : String(err)}`);
          return [] as SampledServerLibrary[];
        }
      }),
    ),
    Promise.all(
      arrStaged.map(async (st) => {
        try {
          const roots = await sampleArrRootFolders(
            st.app as 'sonarr' | 'radarr' | 'lidarr',
            st.config.url!,
            st.config.apiKey!,
            opts.fetch,
          );
          return { staged: st, roots };
        } catch (err) {
          warnings.push(`Could not sample ${st.label}: ${err instanceof Error ? err.message : String(err)}`);
          return { staged: st, roots: (st.rootFolders ?? []).map((p) => ({ rootPath: normalizeSlash(p), samplePaths: [] })) };
        }
      }),
    ),
    Promise.all(clientsRes.rows.map((row) => auditDownloadClient(db, row, opts.fetch))),
  ]);

  const existingRootsByPath = new Map(rootsRes.rows.map((r) => [normalizeSlash(r.path), r]));
  const candidateByPath = new Map(candidateDirs.map((c) => [normalizeSlash(c.path), c]));

  // Reconcile into unified physical media locations keyed by musePath (or `unmatched:<remotePath>`).
  const locationMap = new Map<string, VerifiedMediaLocation>();

  const ensureLocation = async (
    key: string,
    seed: { musePath: string | null; displayName: string; kind: 'movie' | 'series' | 'music'; isCustom: boolean },
  ): Promise<VerifiedMediaLocation> => {
    const existing = locationMap.get(key);
    if (existing) return existing;
    let readable = false;
    let writable = false;
    let dev: number | null = null;
    let readWriteStatus: VerifiedMediaLocation['readWriteStatus'] = 'missing';
    if (seed.musePath) {
      const cached = candidateByPath.get(normalizeSlash(seed.musePath));
      if (cached) {
        readable = cached.readable;
        writable = cached.writable;
        dev = cached.dev;
        readWriteStatus = writable ? 'read-write' : 'read-only';
      } else {
        const probe = await probeLocalDirectory(seed.musePath);
        readable = probe.readable;
        writable = probe.writable;
        dev = probe.dev;
        readWriteStatus = probe.status === 'permission-denied'
          ? 'permission-denied'
          : !probe.readable
            ? 'missing'
            : probe.writable
              ? 'read-write'
              : 'read-only';
      }
    }
    const loc: VerifiedMediaLocation = {
      id: key,
      displayName: seed.displayName,
      kind: seed.kind,
      musePath: seed.musePath,
      alreadyRootFolder: Boolean(seed.musePath && existingRootsByPath.has(normalizeSlash(seed.musePath))),
      isCustomLibrary: seed.isCustom,
      readWriteStatus,
      readable,
      writable,
      dev,
      hardlinkReady: null,
      confidence: 'unmatched',
      matchedFiles: 0,
      matchedTitles: [],
      mediaServers: [],
      arrApps: [],
    };
    locationMap.set(key, loc);
    return loc;
  };

  // Seed existing root folders first so they always appear in the R/W audit even if no server/arr matches them yet.
  for (const r of rootsRes.rows) {
    const norm = normalizeSlash(r.path);
    const loc = await ensureLocation(norm, {
      musePath: norm,
      displayName: basename(norm) || norm,
      kind: (r.kind === 'series' || r.kind === 'music' ? r.kind : 'movie'),
      isCustom: isCustomLibraryName(basename(norm), norm),
    });
    if (loc.readable) loc.confidence = 'exact-path';
  }

  // Match every Media Server library section (including /cartoons, /documentaries, 4K, etc.) by real files!
  for (const srvLib of serverSamplesList.flat()) {
    const contentHit = await matchRemoteDirByContent(srvLib.remotePath, srvLib.samplePaths, candidateDirs);
    const existingMapHit = srvLib.existingMaps.find((m) => normalizeSlash(m.to) === srvLib.remotePath);
    const dockerHit = dockerMatchFor(srvLib.serverKind, srvLib.remotePath);

    let musePath: string | null = null;
    let confidence: MatchConfidence = 'unmatched';
    let matchedFiles = 0;
    let matchedTitles: string[] = [];

    if (contentHit && (contentHit.confidence === 'file-verified' || contentHit.confidence === 'folder-verified')) {
      musePath = normalizeSlash(contentHit.musePath);
      confidence = contentHit.confidence;
      matchedFiles = contentHit.matchedFiles;
      matchedTitles = contentHit.matchedTitles;
    } else if (existingMapHit && (await probeLocalDirectory(existingMapHit.from)).readable) {
      musePath = normalizeSlash(existingMapHit.from);
      confidence = contentHit?.confidence ?? 'exact-path';
    } else if (dockerHit && (await probeLocalDirectory(dockerHit)).readable) {
      musePath = normalizeSlash(dockerHit);
      confidence = 'docker-mount';
    } else if (contentHit) {
      musePath = normalizeSlash(contentHit.musePath);
      confidence = contentHit.confidence;
    }

    const kind = srvLib.libraryKind ?? inferMediaKindFromName(srvLib.libraryName || srvLib.remotePath);
    const key = musePath ?? `unmatched:ms:${srvLib.serverId}:${srvLib.remotePath}`;
    const loc = await ensureLocation(key, {
      musePath,
      displayName: srvLib.libraryName || basename(srvLib.remotePath),
      kind,
      isCustom: isCustomLibraryName(srvLib.libraryName, srvLib.remotePath),
    });
    // Prefer Plex/Jellyfin's human library title (e.g. "Cartoons", "Documentaries") over raw folder basename.
    if (srvLib.libraryName) loc.displayName = srvLib.libraryName;
    if (isCustomLibraryName(srvLib.libraryName, srvLib.remotePath)) loc.isCustomLibrary = true;

    const alreadyMapped = Boolean(
      musePath && (
        musePath === srvLib.remotePath
        || srvLib.existingMaps.some((m) => normalizeSlash(m.from) === musePath && normalizeSlash(m.to) === srvLib.remotePath)
      ),
    );
    loc.mediaServers.push({
      serverId: srvLib.serverId,
      serverName: srvLib.serverName,
      serverKind: srvLib.serverKind,
      libraryName: srvLib.libraryName,
      libraryKind: srvLib.libraryKind,
      remotePath: srvLib.remotePath,
      mapped: alreadyMapped,
      confidence,
      matchedFiles,
      matchedTitles,
      sampleCount: srvLib.samplePaths.length,
    });
    if (confidence === 'file-verified' || (loc.confidence === 'unmatched' && confidence !== 'unmatched')) {
      loc.confidence = confidence;
    }
    loc.matchedFiles = Math.max(loc.matchedFiles, matchedFiles);
    if (matchedTitles.length > loc.matchedTitles.length) loc.matchedTitles = matchedTitles;
  }

  // Match every staged *arr app's root folders (Sonarr / Radarr / Lidarr) by real files & title folders!
  for (const { staged, roots } of arrSamplesList) {
    const arrKind: 'movie' | 'series' | 'music' = staged.app === 'radarr' ? 'movie' : staged.app === 'lidarr' ? 'music' : 'series';
    const existingMap = staged.config.rootFolderMap ?? {};
    for (const rf of roots) {
      const contentHit = await matchRemoteDirByContent(rf.rootPath, rf.samplePaths, candidateDirs);
      const savedMapped = existingMap[rf.rootPath] ? normalizeSlash(existingMap[rf.rootPath]!) : null;
      const dockerHit = dockerMatchFor(staged.app, rf.rootPath);

      let musePath: string | null = null;
      let confidence: MatchConfidence = 'unmatched';
      let matchedFiles = 0;
      let matchedTitles: string[] = [];

      if (contentHit && (contentHit.confidence === 'file-verified' || contentHit.confidence === 'folder-verified')) {
        musePath = normalizeSlash(contentHit.musePath);
        confidence = contentHit.confidence;
        matchedFiles = contentHit.matchedFiles;
        matchedTitles = contentHit.matchedTitles;
      } else if (savedMapped && (await probeLocalDirectory(savedMapped)).readable) {
        musePath = savedMapped;
        confidence = 'exact-path';
      } else if (dockerHit && (await probeLocalDirectory(dockerHit)).readable) {
        musePath = normalizeSlash(dockerHit);
        confidence = 'docker-mount';
      } else if (contentHit) {
        musePath = normalizeSlash(contentHit.musePath);
        confidence = contentHit.confidence;
      }

      const key = musePath ?? `unmatched:arr:${staged.id}:${rf.rootPath}`;
      const loc = await ensureLocation(key, {
        musePath,
        displayName: basename(rf.rootPath) || rf.rootPath,
        kind: arrKind,
        isCustom: isCustomLibraryName(basename(rf.rootPath), rf.rootPath),
      });
      const alreadyMapped = Boolean(musePath && (musePath === rf.rootPath || savedMapped === musePath));
      loc.arrApps.push({
        stagedId: staged.id,
        app: staged.app as 'sonarr' | 'radarr' | 'lidarr',
        label: staged.label,
        remotePath: rf.rootPath,
        mapped: alreadyMapped,
        confidence,
        matchedFiles,
        matchedTitles,
        sampleCount: rf.samplePaths.length,
      });
      if (confidence === 'file-verified' || (loc.confidence === 'unmatched' && confidence !== 'unmatched')) {
        loc.confidence = confidence;
      }
      loc.matchedFiles = Math.max(loc.matchedFiles, matchedFiles);
      if (matchedTitles.length > loc.matchedTitles.length) loc.matchedTitles = matchedTitles;
    }
  }

  // Cross-check hardlink filesystem device IDs between verified media locations and readable download dirs!
  const readableDownloadDevs: number[] = [];
  const verifiedClients: VerifiedDownloadClient[] = [];
  for (const c of clientReports) {
    let readWriteStatus: VerifiedDownloadClient['readWriteStatus'] = 'read-write';
    if (!c.enabled) readWriteStatus = 'paused';
    else if (!c.reachable) readWriteStatus = 'unreachable';
    else if (c.directories.some((d) => d.status !== 'readable')) readWriteStatus = 'unreadable';
    else if (c.directories.some((d) => Boolean(d.insideLibraryRoot))) readWriteStatus = 'overlap';
    else if (c.directories.some((d) => d.writable === false)) readWriteStatus = 'read-only';

    const clientDevs: number[] = [];
    for (const d of c.directories) {
      if (d.status !== 'readable') continue;
      const st = await stat(d.localPath).catch(() => null);
      if (st) {
        clientDevs.push(Number(st.dev));
        readableDownloadDevs.push(Number(st.dev));
      }
    }

    const mediaDevs = [...locationMap.values()].map((l) => l.dev).filter((d): d is number => d !== null);
    const hardlinkReady = clientDevs.length > 0 && mediaDevs.length > 0
      ? clientDevs.every((cd) => mediaDevs.every((md) => md === cd))
      : null;

    verifiedClients.push({ ...c, readWriteStatus, hardlinkReady });
  }

  const mediaLocations = [...locationMap.values()].map((loc) => {
    const hardlinkReady = loc.dev !== null && readableDownloadDevs.length > 0
      ? readableDownloadDevs.every((dd) => dd === loc.dev)
      : null;
    return { ...loc, hardlinkReady };
  }).sort((a, b) => a.displayName.localeCompare(b.displayName));

  const mediaVerified = mediaLocations.filter((l) => l.musePath !== null && l.readable).length;
  const mediaUnmatched = mediaLocations.filter((l) => l.musePath === null || !l.readable).length;
  const mediaReadOnly = mediaLocations.filter((l) => l.readWriteStatus === 'read-only' || l.readWriteStatus === 'permission-denied').length;
  const customLibrariesFound = mediaLocations.filter((l) => l.isCustomLibrary && !l.alreadyRootFolder && l.musePath !== null).length;
  const clientsReachable = verifiedClients.filter((c) => c.enabled && c.reachable).length;
  const clientsReadOnly = verifiedClients.filter((c) => c.readWriteStatus === 'read-only').length;
  const clientsUnreadable = verifiedClients.filter((c) => c.readWriteStatus === 'unreadable' || c.readWriteStatus === 'overlap').length;

  let pendingMappings = 0;
  for (const loc of mediaLocations) {
    if (!loc.musePath) continue;
    if (!loc.alreadyRootFolder) pendingMappings++;
    pendingMappings += loc.mediaServers.filter((m) => !m.mapped && m.remotePath !== loc.musePath).length;
    pendingMappings += loc.arrApps.filter((a) => !a.mapped && a.remotePath !== loc.musePath).length;
  }
  for (const c of verifiedClients) {
    pendingMappings += c.directories.filter((d) => d.status !== 'readable' && Boolean(d.suggestedMapping)).length;
  }

  const status: StackVerificationReport['summary']['status'] =
    mediaUnmatched > 0 || mediaReadOnly > 0 || clientsUnreadable > 0 || clientsReadOnly > 0
      ? 'action-required'
      : pendingMappings > 0
        ? 'needs-review'
        : 'ready';

  return {
    checkedAt: new Date().toISOString(),
    environment: {
      inContainer,
      uid,
      gid,
      mounts: mounts.map((m) => m.mountPoint).filter((m) => m !== '/config' && m !== '/cache'),
    },
    summary: {
      status,
      mediaVerified,
      mediaUnmatched,
      mediaReadOnly,
      customLibrariesFound,
      clientsReachable,
      clientsTotal: verifiedClients.length,
      clientsReadOnly,
      clientsUnreadable,
      pendingMappings,
      stagedImportsWaiting: stagedServices.length,
    },
    mediaLocations,
    downloadClients: verifiedClients,
    warnings,
  };
}

export type ApplyStackMappingsInput = {
  /** Root folders to ensure exist in Muse (e.g. newly discovered custom Plex libraries like /cartoons, /documentaries). */
  addRootFolders?: { path: string; kind: 'movie' | 'series' | 'music' }[];
  /** Media server folder mappings (Muse path -> Plex/Jellyfin path). */
  mediaServerMappings?: { serverId: string; from: string; to: string }[];
  /** Staged *arr rootFolderMap overrides (stagedId -> { [arrRemotePath]: musePath }). */
  arrRootFolderMaps?: { stagedId: string; remotePath: string; musePath: string }[];
  /** Download client path mappings (clientId -> { remote, local }). */
  downloadPathMappings?: { clientId: string | null; remote: string; local: string }[];
  /** Optional: launch all persisted staged imports after applying verified mappings. */
  startStagedImports?: boolean;
};

/** Atomically applies verified cross-app root folders, Plex/Jellyfin mappings, *arr rootFolderMaps, and download path mappings. */
export async function applyVerifiedStackMappings(
  db: pg.Pool,
  input: ApplyStackMappingsInput,
): Promise<{
  rootsAdded: number;
  serverMappingsSaved: number;
  arrMapsUpdated: number;
  downloadMappingsSaved: number;
  stagedImportsStarted: number;
}> {
  let rootsAdded = 0;
  let serverMappingsSaved = 0;
  let arrMapsUpdated = 0;
  let downloadMappingsSaved = 0;

  // 1. Add approved root folders (including custom Plex libraries like /cartoons, /documentaries)
  for (const rf of input.addRootFolders ?? []) {
    const cleanPath = normalizeRootPath(rf.path);
    if (!cleanPath) continue;
    const probe = await probeLocalDirectory(cleanPath);
    if (!probe.readable) continue;
    const res = await db.query(
      `insert into root_folder (path, kind) values ($1, $2) on conflict (path) do nothing returning id`,
      [cleanPath, rf.kind],
    );
    if (res.rowCount) rootsAdded++;
  }

  // 2. Merge & save Media Server folder mappings per server
  const byServer = new Map<string, { from: string; to: string }[]>();
  for (const m of input.mediaServerMappings ?? []) {
    const from = normalizeRootPath(m.from);
    const to = normalizeSlash(m.to);
    if (!from || !to || from === to) continue;
    const list = byServer.get(m.serverId) ?? [];
    list.push({ from, to });
    byServer.set(m.serverId, list);
  }
  for (const [serverId, incoming] of byServer) {
    const { rows: [srv] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [serverId]);
    if (!srv) continue;
    const merged: FolderMapping[] = [...(srv.settings.folders ?? [])];
    let changed = false;
    for (const item of incoming) {
      const exists = merged.some((e) => normalizeSlash(e.from) === item.from && normalizeSlash(e.to) === item.to);
      if (!exists) {
        merged.push(item);
        changed = true;
        serverMappingsSaved++;
      }
    }
    if (changed) {
      await db.query(
        `update media_server set settings = settings || jsonb_build_object('folders', $2::jsonb) where id = $1`,
        [serverId, JSON.stringify(merged)],
      );
    }
  }

  // 3. Merge & save staged *arr rootFolderMap entries
  const byStaged = new Map<string, Record<string, string>>();
  for (const item of input.arrRootFolderMaps ?? []) {
    const remote = normalizeSlash(item.remotePath);
    const muse = normalizeRootPath(item.musePath);
    if (!remote || !muse || remote === muse) continue;
    const map = byStaged.get(item.stagedId) ?? {};
    map[remote] = muse;
    byStaged.set(item.stagedId, map);
  }
  if (byStaged.size > 0) {
    const stagedList = await loadStoredStagedServices(db);
    for (const [stagedId, incomingMap] of byStaged) {
      const cur = stagedList.find((s) => s.id === stagedId);
      if (!cur) continue;
      const mergedMap = { ...(cur.config.rootFolderMap ?? {}), ...incomingMap };
      if (await updateStagedServiceRootFolderMap(db, stagedId, mergedMap)) {
        arrMapsUpdated++;
      }
    }
  }

  // 4. Merge & save download client path mappings
  if (input.downloadPathMappings?.length) {
    const existing = await pathMappings(db);
    const next: PathMapping[] = [...existing];
    let changed = false;
    for (const m of input.downloadPathMappings) {
      const remote = normalizeSlash(m.remote);
      const local = normalizeRootPath(m.local);
      if (!remote || !local || remote === local) continue;
      const probe = await probeLocalDirectory(local);
      if (!probe.readable) continue;
      const dup = next.some((e) => (e.clientId ?? null) === (m.clientId ?? null) && normalizeSlash(e.remote) === remote);
      if (!dup) {
        next.push({ id: randomUUID(), clientId: m.clientId ?? null, remote, local });
        changed = true;
        downloadMappingsSaved++;
      }
    }
    if (changed) await setSetting(db, 'pathMappings', next);
  }

  // 5. Optionally launch staged *arr imports now that all directories are verified!
  let stagedImportsStarted = 0;
  if (input.startStagedImports) {
    const stagedNow = await loadStoredStagedServices(db);
    if (stagedNow.length > 0) {
      const res = await enqueueImportServices(
        db,
        stagedNow.map((s) => ({
          app: s.app,
          label: s.label,
          ...s.config,
          keepSyncing: s.keepSyncing,
          estimatedCounts: s.counts,
        })),
        { startImmediately: true },
      );
      stagedImportsStarted = res.added.length;
    }
  }

  return { rootsAdded, serverMappingsSaved, arrMapsUpdated, downloadMappingsSaved, stagedImportsStarted };
}
