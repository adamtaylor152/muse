// Download-client path mapping, file-verified cross-container discovery, and automatic self-healing.
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import type pg from 'pg';
import { enqueue, getSetting, logActivity, resolve as resolveAttention, setSetting } from './jobs.ts';
import { isPathInside, normalizeRootPath } from './paths.ts';

/** "The download client says /downloads, MUSE sees /mnt/data/downloads." A null client applies to every client. */
export type PathMapping = { id: string; clientId: string | null; remote: string; local: string };

export type DownloadItemPathSample = {
  remotePath: string;
  name?: string;
  sizeBytes?: number;
  /** Optional relative path inside a job folder (e.g. a single file inside a multi-file release folder). */
  innerRelPath?: string;
};

export type DiscoveredMapping = {
  remote: string;
  local: string;
  confidence: 'file-verified' | 'direct-path-override';
  matchedFiles: number;
  matchedNames: string[];
  fixedDirs: number;
  ambiguous: boolean;
};

export type AutoHealedMapping = {
  clientId: string;
  clientName: string;
  mapping: PathMapping;
  confidence: DiscoveredMapping['confidence'];
  matchedFiles: number;
  matchedNames: string[];
  retriedGrabs: number;
};

export const pathMappings = async (db: pg.Pool) => (await getSetting<PathMapping[]>(db, 'pathMappings')) ?? [];

const trimSlash = (p: string) => p.replace(/[\\/]+$/, '');

export const DOWNLOAD_FOLDER_HINT_RE = /^(downloads?|dl|torrents?|usenet|nzb|sabnzbd|nzbget|qbittorrent|qbt|deluge|transmission|complete|completed|incomplete)$/i;

const SYSTEM_MOUNT_PREFIXES = [
  '/proc', '/sys', '/dev', '/etc', '/run', '/tmp', '/var', '/usr',
  '/lib', '/lib64', '/bin', '/sbin', '/app', '/root', '/home', '/boot',
];

const SKIP_DIR_NAMES = new Set([
  'proc', 'sys', 'dev', 'etc', 'run', 'tmp', 'var', 'usr', 'lib', 'lib64', 'bin', 'sbin', 'app', 'boot',
  'node_modules', '.git', '.recycle', '@eaDir', '#recycle', '$RECYCLE.BIN', 'System Volume Information',
  'lost+found', 'appdata', 'config', 'cache',
]);

const GENERIC_LEAF_NAMES = new Set([
  'complete', 'completed', 'incomplete', 'downloads', 'download', 'dl', 'torrents', 'torrent',
  'usenet', 'nzb', 'sabnzbd', 'nzbget', 'qbittorrent', 'qbt', 'deluge', 'transmission',
  'movies', 'movie', 'tv', 'shows', 'series', 'music', 'audio', 'video', 'videos',
  'files', 'data', 'media', 'temp', 'tmp', 'sample', 'subs', 'subtitles', 'default', 'muse',
  'radarr', 'sonarr', 'lidarr', 'books', 'misc', 'other', 'new', 'incoming', 'finished',
]);

const isWinPath = (p: string) => p.includes('\\') || /^[a-zA-Z]:/.test(p);

/**
 * Returns the winning PathMapping rule for a client and remote path, if any.
 * Longest normalized remote prefix wins; on equal prefix length, a client-specific rule beats a global rule.
 */
export function findMatchingPathMapping(mappings: PathMapping[], clientId: string, remote: string): PathMapping | undefined {
  const normRemote = remote.replace(/\\/g, '/');
  const normRemoteLower = normRemote.toLowerCase();
  const winRemote = isWinPath(remote);
  return mappings
    .filter((x) => !x.clientId || x.clientId === clientId)
    .filter((x) => {
      const base = trimSlash(x.remote).replace(/\\/g, '/');
      if (!base) return false;
      if (winRemote || isWinPath(x.remote)) {
        const baseLower = base.toLowerCase();
        return normRemoteLower === baseLower || normRemoteLower.startsWith(baseLower + '/');
      }
      return normRemote === base || normRemote.startsWith(base + '/');
    })
    .sort((a, b) => {
      const lenDiff = trimSlash(b.remote).replace(/\\/g, '/').length - trimSlash(a.remote).replace(/\\/g, '/').length;
      if (lenDiff !== 0) return lenDiff;
      return Number(Boolean(b.clientId)) - Number(Boolean(a.clientId));
    })[0];
}

/** The client's path as MUSE sees it: longest matching prefix wins, client-specific overrides global. */
export function mapPath(mappings: PathMapping[], clientId: string, remote: string): string {
  const m = findMatchingPathMapping(mappings, clientId, remote);
  if (!m) return remote;
  const normRemote = remote.replace(/\\/g, '/');
  const tail = normRemote.slice(trimSlash(m.remote).replace(/\\/g, '/').length).replace(/^\/+/, '');
  return tail ? join(m.local, tail) : m.local;
}

export const localPath = async (db: pg.Pool, clientId: string, remote: string) => mapPath(await pathMappings(db), clientId, remote);

let mappingWriteChain: Promise<unknown> = Promise.resolve();

/** Saves or replaces a path mapping for `(clientId, remote)` in settings (serialized to prevent concurrent lost updates). */
export function upsertPathMapping(db: pg.Pool, input: Omit<PathMapping, 'id'>): Promise<PathMapping> {
  const run = async (): Promise<PathMapping> => {
    const remote = normalizeRootPath(input.remote);
    const local = normalizeRootPath(input.local);
    const list = (await pathMappings(db)).filter(
      (x) => !(x.clientId === input.clientId && normalizeRootPath(x.remote) === remote),
    );
    const row: PathMapping = { id: randomUUID(), clientId: input.clientId, remote, local };
    await setSetting(db, 'pathMappings', [...list, row]);
    return row;
  };
  const next = mappingWriteChain.then(run, run);
  mappingWriteChain = next.catch(() => undefined);
  return next;
}

/** Reads user-mounted volume paths from Linux `/proc/self/mountinfo` (excluding system, `/config`, and `/cache`). */
export async function readContainerUserMounts(): Promise<string[]> {
  if (process.platform !== 'linux') return [];
  const raw = await readFile('/proc/self/mountinfo', 'utf8').catch(() => '');
  if (!raw) return [];
  const seen = new Set<string>();
  const mounts: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const cols = line.split(' ');
    const mp = (cols[4] ?? '').replace(/\\040/g, ' ');
    if (!mp || mp === '/' || mp === '/config' || mp === '/cache' || seen.has(mp)) continue;
    if (SYSTEM_MOUNT_PREFIXES.some((p) => mp === p || mp.startsWith(`${p}/`))) continue;
    seen.add(mp);
    mounts.push(mp);
  }
  return mounts;
}

const isReadableDir = async (p: string): Promise<boolean> => {
  try {
    await access(p, fsConstants.R_OK);
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
};

const isReadableEntry = async (p: string): Promise<boolean> =>
  access(p, fsConstants.R_OK).then(() => true, () => false);

/** Checks that a candidate local mapping base + mapped target never overlap a library root folder or system root. */
export function isSafeDownloadMappingTarget(
  localBase: string,
  mappedTarget: string,
  libraryRoots: string[],
  opts: { allowWrappingLibrary?: boolean } = {},
): boolean {
  const resBase = resolvePath(localBase);
  const resTarget = resolvePath(mappedTarget);
  if (resBase === '/' || resBase === '/config' || resBase === '/cache') return false;
  if (SYSTEM_MOUNT_PREFIXES.some((p) => resBase === p)) return false;
  // Never map directly inside a library root folder.
  if (libraryRoots.some((r) => isPathInside(r, resBase))) return false;
  // Unless explicitly permitted in fallback mode, never pick a base that wraps a library root.
  if (!opts.allowWrappingLibrary && libraryRoots.some((r) => isPathInside(resBase, r))) return false;
  // Never let the resulting mapped download path overlap any library root folder.
  if (libraryRoots.some((r) => isPathInside(r, resTarget) || isPathInside(resTarget, r))) return false;
  return true;
}

/**
 * Computes the cleanest `{ remote, local }` prefix mapping given a client-reported `remotePath`
 * and the verified `foundLocalPath` where Muse located that exact file or folder on disk.
 */
export function derivePathMapping(
  remotePath: string,
  foundLocalPath: string,
  libraryRoots: string[],
): { remote: string; local: string; isIdentity: boolean; wrapsLibrary: boolean } | null {
  const win = isWinPath(remotePath);
  const normRemote = trimSlash(remotePath).replace(/\\/g, '/');
  const normLocal = trimSlash(resolvePath(foundLocalPath)).replace(/\\/g, '/');
  const remoteParts = normRemote.split('/').filter(Boolean);
  const localParts = normLocal.split('/').filter(Boolean);
  if (remoteParts.length < 2 || localParts.length < 2) return null;

  // Count longest matching trailing segments while preserving at least 1 prefix segment on both sides.
  let maxCommon = 0;
  while (
    remoteParts.length - maxCommon > 1
    && localParts.length - maxCommon > 1
  ) {
    const rSeg = remoteParts[remoteParts.length - 1 - maxCommon]!;
    const lSeg = localParts[localParts.length - 1 - maxCommon]!;
    if (win ? rSeg.toLowerCase() !== lSeg.toLowerCase() : rSeg !== lSeg) break;
    maxCommon++;
  }
  if (maxCommon === 0) return null;

  const buildPair = (common: number) => {
    const rPrefixParts = remoteParts.slice(0, remoteParts.length - common);
    const lPrefixParts = localParts.slice(0, localParts.length - common);
    const remote = win ? rPrefixParts.join('\\') : `/${rPrefixParts.join('/')}`;
    const local = `/${lPrefixParts.join('/')}`;
    const isIdentity = !win && remote === local;
    const wrapsLibrary = libraryRoots.some((r) => isPathInside(resolvePath(local), r));
    return { remote, local, isIdentity, wrapsLibrary };
  };

  // Pass 1 (preferred): broadest valid mapping whose local base does NOT wrap any library root.
  for (let c = maxCommon; c >= 1; c--) {
    const pair = buildPair(c);
    if (isSafeDownloadMappingTarget(pair.local, normLocal, libraryRoots, { allowWrappingLibrary: false })) {
      return pair;
    }
  }
  // Pass 2 (fallback): allow a shared parent like /data when the mapped target itself stays outside library roots.
  for (let c = maxCommon; c >= 1; c--) {
    const pair = buildPair(c);
    if (isSafeDownloadMappingTarget(pair.local, normLocal, libraryRoots, { allowWrappingLibrary: true })) {
      return pair;
    }
  }
  return null;
}

type IndexedEntry = { parentDir: string; actualName: string; isDir: boolean };

/**
 * Builds a bounded BFS index of files and folders visible inside Muse's non-library mount points,
 * existing mapped download directories, and sibling directories of library roots.
 */
async function buildLocalDownloadIndex(
  db: pg.Pool,
  opts: { extraBases?: string[]; maxDepth?: number; maxDirs?: number } = {},
): Promise<{
  byName: Map<string, IndexedEntry[]>;
  roots: string[];
  mounts: string[];
  mappings: PathMapping[];
}> {
  const maxDepth = opts.maxDepth ?? 3;
  const maxDirs = opts.maxDirs ?? 220;
  const [rootsRes, mappings, mounts] = await Promise.all([
    db.query<{ path: string }>(`select path from root_folder`),
    pathMappings(db),
    readContainerUserMounts(),
  ]);
  const roots = rootsRes.rows.map((r) => resolvePath(r.path));

  // Split search seeds into focused download/mount roots (scanned completely first) and broader parent fallbacks.
  const normalizeSeeds = (raw: string[]) => [
    ...new Set(
      raw
        .map((p) => normalizeRootPath(p))
        .filter((b) => Boolean(b) && b !== '/' && b !== '.' && b !== '/config' && b !== '/cache'),
    ),
  ];
  const primarySeeds = normalizeSeeds([
    ...(opts.extraBases ?? []),
    ...mappings.map((m) => m.local),
    ...mounts,
    '/downloads',
    '/data/downloads',
    '/media/downloads',
    ...roots.map((r) => dirname(r)),
  ]);
  const fallbackSeeds = normalizeSeeds([
    ...mappings.map((m) => dirname(m.local)),
    '/data',
    '/media',
    '/mnt',
    '/srv',
    '/share',
    '/volume1',
    ...roots.map((r) => dirname(dirname(r))),
  ]).filter((b) => !primarySeeds.includes(b));

  const byName = new Map<string, IndexedEntry[]>();
  const visited = new Set<string>();
  let scanned = 0;

  const scanSeedTier = async (seeds: string[], tierBudget: number) => {
    const queue: { dir: string; depth: number }[] = [];
    for (const base of seeds) {
      const resolved = resolvePath(base);
      if (visited.has(resolved)) continue;
      // Never scan inside a library root folder.
      if (roots.some((r) => isPathInside(r, resolved))) continue;
      if (!(await isReadableDir(resolved))) continue;
      visited.add(resolved);
      queue.push({ dir: resolved, depth: 0 });
    }

    let tierScanned = 0;
    while (queue.length > 0 && scanned < maxDirs && tierScanned < tierBudget) {
      const cur = queue.shift()!;
      scanned++;
      tierScanned++;
      const entries = await readdir(cur.dir, { withFileTypes: true }).catch(() => null);
      if (!entries) continue;

      const prioritizedSubdirs: string[] = [];
      const otherSubdirs: string[] = [];
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        if (SKIP_DIR_NAMES.has(e.name)) continue;
        const full = join(cur.dir, e.name);
        const isDir = e.isDirectory();
        // Skip library root folders entirely so we never scan or match library files.
        if (isDir && roots.some((r) => isPathInside(r, resolvePath(full)))) continue;

        const lower = e.name.toLowerCase();
        const list = byName.get(lower);
        const item: IndexedEntry = { parentDir: cur.dir, actualName: e.name, isDir };
        if (list) list.push(item);
        else byName.set(lower, [item]);

        if (isDir && cur.depth < maxDepth) {
          if (DOWNLOAD_FOLDER_HINT_RE.test(e.name)) prioritizedSubdirs.push(full);
          else otherSubdirs.push(full);
        }
      }

      // Always explore download-named subdirectories first, and cap fanout on huge flat directories.
      const subdirs = [
        ...prioritizedSubdirs,
        ...(otherSubdirs.length <= 40 ? otherSubdirs : otherSubdirs.slice(0, 15)),
      ];
      if (cur.depth < maxDepth && subdirs.length > 0) {
        for (const sub of subdirs) {
          const resSub = resolvePath(sub);
          if (visited.has(resSub)) continue;
          visited.add(resSub);
          queue.push({ dir: resSub, depth: cur.depth + 1 });
        }
      }
    }
  };

  // Exhaust focused download roots & mounts before exploring broad grandparent directories (like /mnt or /tmp).
  await scanSeedTier(primarySeeds, Math.ceil(maxDirs * 0.75));
  if (scanned < maxDirs) {
    await scanSeedTier(fallbackSeeds, maxDirs - scanned);
  }

  return { byName, roots, mounts, mappings };
}

function isSpecificEnoughName(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length < 5) return false;
  return !GENERIC_LEAF_NAMES.has(trimmed.toLowerCase());
}

/**
 * Checks whether a single remote directory becomes readable (or has a readable parent inside `localBase`)
 * under a candidate path mapping.
 */
async function mappingFixesRemoteDir(
  candidate: { remote: string; local: string },
  clientId: string,
  remoteDir: string,
): Promise<boolean> {
  const mapped = mapPath([{ id: 'cand', clientId, ...candidate }], clientId, remoteDir);
  if (await isReadableDir(mapped)) return true;
  // Also accept when the mapped category subfolder hasn't been created yet, if its parent under `candidate.local` exists.
  const parent = dirname(mapped);
  if (parent && parent !== '/' && parent !== mapped && isPathInside(resolvePath(candidate.local), resolvePath(parent))) {
    if (await isReadableDir(parent)) return true;
  }
  return false;
}

/**
 * Discovers a verified path mapping for a download client by:
 * 1. Checking if a global ("Every client") mapping is hijacking a remote path that Muse can already read directly, and
 * 2. Matching actual files/folders reported by the download client against Muse's visible non-library directories.
 */
export async function discoverClientPathMapping(
  db: pg.Pool,
  clientId: string,
  samples: DownloadItemPathSample[],
  opts: { remoteDirs?: string[]; extraBases?: string[] } = {},
): Promise<DiscoveredMapping | null> {
  const [rootsRes, mappings] = await Promise.all([
    db.query<{ path: string }>(`select path from root_folder`),
    pathMappings(db),
  ]);
  const roots = rootsRes.rows.map((r) => resolvePath(r.path));
  const remoteDirs = [...new Set((opts.remoteDirs ?? []).map((d) => d.trim()).filter(Boolean))];

  // 1. Check for a global ("Every client") mapping hijacking a path that already exists directly in Muse.
  for (const dir of remoteDirs) {
    const matched = findMatchingPathMapping(mappings, clientId, dir);
    if (!matched || matched.clientId) continue; // Only override global mappings here.
    const mappedLocal = mapPath(mappings, clientId, dir);
    if (mappedLocal === dir || await isReadableDir(mappedLocal)) continue;
    // Raw unmapped remote path is directly readable and safe -> client-specific identity override heals it!
    const normRemote = normalizeRootPath(dir);
    if (!isWinPath(normRemote) && await isReadableDir(normRemote) && isSafeDownloadMappingTarget(normRemote, normRemote, roots)) {
      const overrideRemote = normalizeRootPath(matched.remote);
      const overrideLocal = overrideRemote;
      if (await isReadableDir(overrideLocal) && isSafeDownloadMappingTarget(overrideLocal, normRemote, roots)) {
        let fixedDirs = 0;
        for (const rd of remoteDirs) {
          if (await mappingFixesRemoteDir({ remote: overrideRemote, local: overrideLocal }, clientId, rd)) fixedDirs++;
        }
        return {
          remote: overrideRemote,
          local: overrideLocal,
          confidence: 'direct-path-override',
          matchedFiles: 0,
          matchedNames: [],
          fixedDirs,
          ambiguous: false,
        };
      }
    }
  }

  // Also check if any reported sample item exists directly at its raw unmapped path while hijacked by a global mapping.
  for (const sample of samples.slice(0, 20)) {
    const normRemote = normalizeRootPath(sample.remotePath);
    if (!normRemote || isWinPath(normRemote)) continue;
    const matched = findMatchingPathMapping(mappings, clientId, normRemote);
    if (!matched || matched.clientId) continue;
    const mappedLocal = mapPath(mappings, clientId, normRemote);
    if (mappedLocal === normRemote || await isReadableEntry(mappedLocal)) continue;
    if (await isReadableEntry(normRemote)) {
      const overrideRemote = normalizeRootPath(matched.remote);
      if (await isReadableDir(overrideRemote) && isSafeDownloadMappingTarget(overrideRemote, normRemote, roots)) {
        let fixedDirs = 0;
        for (const rd of remoteDirs) {
          if (await mappingFixesRemoteDir({ remote: overrideRemote, local: overrideRemote }, clientId, rd)) fixedDirs++;
        }
        return {
          remote: overrideRemote,
          local: overrideRemote,
          confidence: 'direct-path-override',
          matchedFiles: 1,
          matchedNames: [sample.name?.trim() || basename(normRemote)],
          fixedDirs,
          ambiguous: false,
        };
      }
    }
  }

  if (!samples.length) return null;

  // 2. Scan Muse's non-library directories and match actual files/folders reported by the download client.
  const index = await buildLocalDownloadIndex(db, { extraBases: opts.extraBases });
  if (index.byName.size === 0) return null;

  type CandidateTally = {
    remote: string;
    local: string;
    wrapsLibrary: boolean;
    matchedNames: Set<string>;
    fixedDirs: number;
  };
  const tally = new Map<string, CandidateTally>();

  for (const sample of samples.slice(0, 40)) {
    const rawRemote = sample.remotePath.trim();
    if (!rawRemote) continue;
    const normRemote = trimSlash(rawRemote).replace(/\\/g, '/');
    const remoteSegments = normRemote.split('/').filter(Boolean);
    if (remoteSegments.length < 2) continue;

    // Build lookup probes: leaf of remotePath, plus (if innerRelPath is present) parent folder + verified inner file.
    const probes: { lookupName: string; remoteForDerive: string; innerRel?: string; label: string }[] = [];
    const leaf = remoteSegments[remoteSegments.length - 1]!;
    if (sample.innerRelPath) {
      const parentName = sample.name?.trim() || leaf;
      if (parentName) {
        probes.push({ lookupName: parentName, remoteForDerive: rawRemote, innerRel: sample.innerRelPath, label: parentName });
      }
    }
    if (isSpecificEnoughName(leaf)) {
      probes.push({ lookupName: leaf, remoteForDerive: rawRemote, label: sample.name?.trim() || leaf });
    }
    if (remoteSegments.length >= 3) {
      const parentSeg = remoteSegments[remoteSegments.length - 2]!;
      if (isSpecificEnoughName(parentSeg)) {
        probes.push({ lookupName: parentSeg, remoteForDerive: rawRemote, innerRel: leaf, label: sample.name?.trim() || `${parentSeg}/${leaf}` });
      }
    }

    for (const probe of probes) {
      const hits = index.byName.get(probe.lookupName.toLowerCase());
      if (!hits?.length) continue;

      for (const hit of hits) {
        const foundPath = probe.innerRel
          ? join(hit.parentDir, hit.actualName, probe.innerRel)
          : join(hit.parentDir, hit.actualName);

        if (probe.innerRel) {
          if (!(await isReadableEntry(foundPath))) continue;
        }
        // Avoid matching empty 0-byte placeholder files when the client reported a large completed file.
        if (!hit.isDir && !probe.innerRel && sample.sizeBytes && sample.sizeBytes > 1024) {
          const st = await stat(foundPath).catch(() => null);
          if (!st || st.size === 0) continue;
        }

        const derived = derivePathMapping(probe.remoteForDerive, foundPath, index.roots);
        if (!derived) continue;

        // Skip identity mapping unless a global mapping is actively rewriting this remote path.
        if (derived.isIdentity) {
          const existing = findMatchingPathMapping(index.mappings, clientId, probe.remoteForDerive);
          if (!existing || existing.clientId || mapPath(index.mappings, clientId, probe.remoteForDerive) === normalizeRootPath(probe.remoteForDerive)) {
            continue;
          }
        }

        if (!(await isReadableDir(derived.local))) continue;
        // Confirm the derived rule round-trips back to the exact verified file/folder on disk.
        const roundTrip = resolvePath(mapPath([{ id: 'cand', clientId, remote: derived.remote, local: derived.local }], clientId, probe.remoteForDerive));
        if (roundTrip !== resolvePath(foundPath)) continue;

        const key = `${derived.remote}=>${derived.local}`;
        const cur = tally.get(key);
        if (cur) {
          cur.matchedNames.add(probe.label);
        } else {
          tally.set(key, {
            remote: derived.remote,
            local: derived.local,
            wrapsLibrary: derived.wrapsLibrary,
            matchedNames: new Set([probe.label]),
            fixedDirs: 0,
          });
        }
      }
    }
  }

  if (tally.size === 0) return null;

  const candidates = [...tally.values()];
  if (remoteDirs.length > 0) {
    await Promise.all(
      candidates.map(async (c) => {
        let fixed = 0;
        for (const rd of remoteDirs) {
          if (await mappingFixesRemoteDir(c, clientId, rd)) fixed++;
        }
        c.fixedDirs = fixed;
      }),
    );
  }

  candidates.sort((a, b) => {
    if (b.fixedDirs !== a.fixedDirs) return b.fixedDirs - a.fixedDirs;
    if (b.matchedNames.size !== a.matchedNames.size) return b.matchedNames.size - a.matchedNames.size;
    if (a.wrapsLibrary !== b.wrapsLibrary) return Number(a.wrapsLibrary) - Number(b.wrapsLibrary);
    // Prefer broader (fewer-segment) remote prefix when equally accurate so one rule covers all categories.
    const aSegs = a.remote.replace(/\\/g, '/').split('/').filter(Boolean).length;
    const bSegs = b.remote.replace(/\\/g, '/').split('/').filter(Boolean).length;
    return aSegs - bSegs;
  });

  const top = candidates[0]!;
  const second = candidates[1];
  const ambiguous = Boolean(
    second
    && second.fixedDirs === top.fixedDirs
    && second.matchedNames.size === top.matchedNames.size
    && resolvePath(second.local) !== resolvePath(top.local),
  );

  return {
    remote: top.remote,
    local: top.local,
    confidence: 'file-verified',
    matchedFiles: top.matchedNames.size,
    matchedNames: [...top.matchedNames].slice(0, 5),
    fixedDirs: top.fixedDirs,
    ambiguous,
  };
}

/** Retries recently failed path-mismatch grabs for a client now that its path mapping is healed. */
export async function retryStuckPathMismatchGrabs(
  db: pg.Pool,
  clientId: string,
  opts: { excludeGrabId?: string } = {},
): Promise<number> {
  const allMappings = await pathMappings(db);
  const { rows: stuck } = await db.query<{ id: string; remote: string | null }>(
    `select g.id,
            (select j.payload->>'remote' from job j where j.kind = 'import-download' and j.payload->>'grabId' = g.id::text order by j.created_at desc limit 1) as remote
     from grab g
     where g.client_id = $1 and g.status = 'failed' and g.error like 'MUSE can’t see %' and g.updated_at > now() - interval '7 days'`,
    [clientId],
  );
  let retried = 0;
  for (const s of stuck) {
    if (s.id === opts.excludeGrabId || !s.remote) continue;
    const mapped = mapPath(allMappings, clientId, s.remote);
    if (!(await isReadableEntry(mapped))) continue;
    await db.query(`update grab set status = 'importing', error = null, updated_at = now() where id = $1`, [s.id]);
    await enqueue(db, 'import-download', { grabId: s.id, path: mapped, remote: s.remote }, { dedupeKey: `import-download:${s.id}` });
    retried++;
  }
  return retried;
}

/**
 * Persists a verified self-healed path mapping for a download client, resolves open path-mismatch alerts,
 * retries stuck downloads for that client, and records a clear Activity log entry.
 */
export async function applySelfHealedPathMapping(
  db: pg.Pool,
  opts: {
    clientId: string;
    clientName: string;
    discovered: DiscoveredMapping;
    workId?: string;
    excludeGrabId?: string;
  },
): Promise<AutoHealedMapping> {
  const mapping = await upsertPathMapping(db, {
    clientId: opts.clientId,
    remote: opts.discovered.remote,
    local: opts.discovered.local,
  });
  await Promise.all([
    resolveAttention(db, `path-mismatch:${opts.clientId}`).catch(() => undefined),
    resolveAttention(db, `client-dir:${opts.clientId}`).catch(() => undefined),
  ]);
  const retriedGrabs = await retryStuckPathMismatchGrabs(db, opts.clientId, { excludeGrabId: opts.excludeGrabId });
  const proof = opts.discovered.confidence === 'direct-path-override'
    ? 'verified directly on disk (overriding a conflicting global mapping)'
    : `matched ${opts.discovered.matchedFiles} ${opts.discovered.matchedFiles === 1 ? 'download' : 'downloads'} on disk${opts.discovered.matchedNames.length ? ` (${opts.discovered.matchedNames.slice(0, 2).join(', ')})` : ''}`;
  await logActivity(db, {
    kind: 'path-healed',
    ...(opts.workId ? { workId: opts.workId } : {}),
    message: `Auto-mapped ${opts.clientName} folder ${mapping.remote} → ${mapping.local} (${proof}).`,
  }).catch(() => undefined);

  return {
    clientId: opts.clientId,
    clientName: opts.clientName,
    mapping,
    confidence: opts.discovered.confidence,
    matchedFiles: opts.discovered.matchedFiles,
    matchedNames: opts.discovered.matchedNames,
    retriedGrabs,
  };
}
