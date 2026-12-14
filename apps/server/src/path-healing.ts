// Download-client path mapping, file-verified cross-container discovery, and automatic self-healing.
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import type { QueueItem } from '@muse/acquire';
import { joinRemotePath } from '@muse/acquire';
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

const PATH_MAPPINGS_LOCK_KEY = 72841901;

/** Runs a serialized read-modify-write on the `pathMappings` setting inside a Postgres advisory-locked transaction. */
async function mutatePathMappings<T>(db: pg.Pool, mutate: (current: PathMapping[]) => { next: PathMapping[]; result: T }): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`select pg_advisory_xact_lock($1)`, [PATH_MAPPINGS_LOCK_KEY]);
    const current = (await getSetting<PathMapping[]>(client, 'pathMappings')) ?? [];
    const { next, result } = mutate(current);
    await setSetting(client, 'pathMappings', next);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Saves or replaces a path mapping for `(clientId, remote)` in settings using a serialized DB transaction. */
export function upsertPathMapping(db: pg.Pool, input: Omit<PathMapping, 'id'>): Promise<PathMapping> {
  return mutatePathMappings(db, (current) => {
    const remote = normalizeRootPath(input.remote);
    const local = normalizeRootPath(input.local);
    const list = current.filter(
      (x) => !(x.clientId === input.clientId && normalizeRootPath(x.remote) === remote),
    );
    const row: PathMapping = { id: randomUUID(), clientId: input.clientId, remote, local };
    return { next: [...list, row], result: row };
  });
}

/** Removes a path mapping by ID using the same serialized DB transaction as saves. */
export function deletePathMapping(db: pg.Pool, id: string): Promise<boolean> {
  return mutatePathMappings(db, (current) => {
    const next = current.filter((x) => x.id !== id);
    return { next, result: next.length !== current.length };
  });
}

/** Computes the effective mapping list that would exist after saving `(clientId, remote, local)`. */
function withCandidateMapping(
  existing: PathMapping[],
  clientId: string,
  candidate: { remote: string; local: string },
): PathMapping[] {
  const normRemote = normalizeRootPath(candidate.remote);
  return [
    ...existing.filter((x) => !(x.clientId === clientId && normalizeRootPath(x.remote) === normRemote)),
    { id: 'cand', clientId, remote: normRemote, local: normalizeRootPath(candidate.local) },
  ];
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

export type DerivedPathPair = { remote: string; local: string; isIdentity: boolean; wrapsLibrary: boolean };

/**
 * Returns all safe `{ remote, local }` prefix candidates (broadest non-wrapping first, then wrapping fallback)
 * given a client-reported `remotePath` and verified `foundLocalPath`. Preserves Windows drive letters and UNC roots.
 */
export function derivePathMappingCandidates(
  remotePath: string,
  foundLocalPath: string,
  libraryRoots: string[],
): DerivedPathPair[] {
  const trimmedRemote = remotePath.trim();
  const isUnc = trimmedRemote.startsWith('\\\\') || trimmedRemote.startsWith('//');
  const win = isUnc || isWinPath(trimmedRemote);
  const normRemote = trimSlash(trimmedRemote).replace(/\\/g, '/');
  const normLocal = trimSlash(resolvePath(foundLocalPath)).replace(/\\/g, '/');
  const remoteParts = normRemote.split('/').filter(Boolean);
  const localParts = normLocal.split('/').filter(Boolean);
  const minRemotePrefixParts = isUnc ? 2 : 1; // UNC roots require \\server\share
  if (remoteParts.length < minRemotePrefixParts + 1 || localParts.length < 2) return [];

  // Count longest matching trailing segments while preserving the required prefix segments on both sides.
  let maxCommon = 0;
  while (
    remoteParts.length - maxCommon > minRemotePrefixParts
    && localParts.length - maxCommon > 1
  ) {
    const rSeg = remoteParts[remoteParts.length - 1 - maxCommon]!;
    const lSeg = localParts[localParts.length - 1 - maxCommon]!;
    if (win ? rSeg.toLowerCase() !== lSeg.toLowerCase() : rSeg !== lSeg) break;
    maxCommon++;
  }
  if (maxCommon === 0) return [];

  const buildPair = (common: number): DerivedPathPair => {
    const rPrefixParts = remoteParts.slice(0, remoteParts.length - common);
    const lPrefixParts = localParts.slice(0, localParts.length - common);
    const remote = isUnc
      ? `\\\\${rPrefixParts.join('\\')}`
      : win
        ? rPrefixParts.join('\\')
        : `/${rPrefixParts.join('/')}`;
    const local = `/${lPrefixParts.join('/')}`;
    const isIdentity = !win && remote === local;
    const wrapsLibrary = libraryRoots.some((r) => isPathInside(resolvePath(local), r));
    return { remote, local, isIdentity, wrapsLibrary };
  };

  const out: DerivedPathPair[] = [];
  const seen = new Set<string>();
  const pushIfUnique = (pair: DerivedPathPair) => {
    const key = `${pair.remote}=>${pair.local}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(pair);
  };

  // Pass 1 (preferred): broadest valid mappings whose local base does NOT wrap any library root.
  for (let c = maxCommon; c >= 1; c--) {
    const pair = buildPair(c);
    if (isSafeDownloadMappingTarget(pair.local, normLocal, libraryRoots, { allowWrappingLibrary: false })) {
      pushIfUnique(pair);
    }
  }
  // Pass 2 (fallback): allow a shared parent like /data when the mapped target itself stays outside library roots.
  for (let c = maxCommon; c >= 1; c--) {
    const pair = buildPair(c);
    if (isSafeDownloadMappingTarget(pair.local, normLocal, libraryRoots, { allowWrappingLibrary: true })) {
      pushIfUnique(pair);
    }
  }
  return out;
}

/**
 * Computes the cleanest `{ remote, local }` prefix mapping given a client-reported `remotePath`
 * and the verified `foundLocalPath` where Muse located that exact file or folder on disk.
 */
export function derivePathMapping(
  remotePath: string,
  foundLocalPath: string,
  libraryRoots: string[],
): DerivedPathPair | null {
  return derivePathMappingCandidates(remotePath, foundLocalPath, libraryRoots)[0] ?? null;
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
 * under a proposed mapping list, while strictly rejecting any directory that would overlap a library root.
 */
async function evalRemoteDirUnderMappings(
  proposedMappings: PathMapping[],
  candidateLocal: string,
  clientId: string,
  remoteDir: string,
  libraryRoots: string[],
): Promise<{ readable: boolean; directReadable: boolean; overlapsLibrary: boolean }> {
  const mapped = mapPath(proposedMappings, clientId, remoteDir);
  const resMapped = resolvePath(mapped);
  if (libraryRoots.some((r) => isPathInside(r, resMapped) || isPathInside(resMapped, r))) {
    return { readable: false, directReadable: false, overlapsLibrary: true };
  }
  if (await isReadableDir(mapped)) return { readable: true, directReadable: true, overlapsLibrary: false };
  // Also accept when the mapped category subfolder hasn't been created yet, if its parent under `candidateLocal` exists.
  const parent = dirname(mapped);
  if (parent && parent !== '/' && parent !== mapped && isPathInside(resolvePath(candidateLocal), resolvePath(parent))) {
    if (await isReadableDir(parent)) return { readable: true, directReadable: false, overlapsLibrary: false };
  }
  return { readable: false, directReadable: false, overlapsLibrary: false };
}

/**
 * Verifies that applying `proposedMappings` does not break any `remoteDirs` that were already readable
 * under `existingMappings` and does not map any `remoteDir` into or over a library root.
 */
async function evaluateProposedRuleSet(
  existingMappings: PathMapping[],
  proposedMappings: PathMapping[],
  candidateLocal: string,
  clientId: string,
  remoteDirs: string[],
  libraryRoots: string[],
  existingReadableDirs: Set<string>,
): Promise<{ safe: boolean; fixedDirs: number }> {
  let fixedDirs = 0;
  for (const rd of remoteDirs) {
    const res = await evalRemoteDirUnderMappings(proposedMappings, candidateLocal, clientId, rd, libraryRoots);
    if (res.overlapsLibrary) return { safe: false, fixedDirs: 0 };
    // Already-existing readable directories must remain directly readable (never downgraded to a missing subfolder).
    if (existingReadableDirs.has(rd) && !res.directReadable) return { safe: false, fixedDirs: 0 };
    if (res.readable) fixedDirs++;
  }
  return { safe: true, fixedDirs };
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
  const existingReadableDirs = new Set<string>();
  for (const rd of remoteDirs) {
    const mapped = mapPath(mappings, clientId, rd);
    if (await isReadableDir(mapped)) existingReadableDirs.add(rd);
  }

  /** Evaluates an identity override (broad global prefix only if it preserves working dirs, otherwise narrow verified prefix). */
  const tryIdentityOverride = async (
    globalRule: PathMapping,
    verifiedDir: string,
    verifiedTarget: string,
    matchedFiles: number,
    matchedNames: string[],
  ): Promise<DiscoveredMapping | null> => {
    const broadRemote = normalizeRootPath(globalRule.remote);
    const narrowRemote = normalizeRootPath(verifiedDir);
    // Prefer broad override only when all working dirs for this client remain readable under it; otherwise use narrow verified dir.
    const candidatesToTry = broadRemote === narrowRemote ? [narrowRemote] : [broadRemote, narrowRemote];
    for (const prefix of candidatesToTry) {
      if (!prefix || prefix === '/' || isWinPath(prefix)) continue;
      if (!(await isReadableDir(prefix))) continue;
      if (!isSafeDownloadMappingTarget(prefix, verifiedTarget, roots)) continue;
      const proposed = withCandidateMapping(mappings, clientId, { remote: prefix, local: prefix });
      if (resolvePath(mapPath(proposed, clientId, verifiedTarget)) !== resolvePath(verifiedTarget)) continue;
      const evalRes = await evaluateProposedRuleSet(mappings, proposed, prefix, clientId, remoteDirs, roots, existingReadableDirs);
      if (!evalRes.safe) continue;
      return {
        remote: prefix,
        local: prefix,
        confidence: 'direct-path-override',
        matchedFiles,
        matchedNames,
        fixedDirs: evalRes.fixedDirs,
        ambiguous: false,
      };
    }
    return null;
  };

  // 1. Check for a global ("Every client") mapping hijacking a path that already exists directly in Muse.
  for (const dir of remoteDirs) {
    const matched = findMatchingPathMapping(mappings, clientId, dir);
    if (!matched || matched.clientId) continue; // Only override global mappings here.
    const mappedLocal = mapPath(mappings, clientId, dir);
    if (mappedLocal === dir || await isReadableDir(mappedLocal)) continue;
    const normRemote = normalizeRootPath(dir);
    if (!isWinPath(normRemote) && await isReadableDir(normRemote) && isSafeDownloadMappingTarget(normRemote, normRemote, roots)) {
      const override = await tryIdentityOverride(matched, normRemote, normRemote, 0, []);
      if (override) return override;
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
      const verifiedDir = dirname(normRemote);
      const override = await tryIdentityOverride(matched, verifiedDir, normRemote, 1, [sample.name?.trim() || basename(normRemote)]);
      if (override) return override;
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

        // Pick the broadest safe candidate that actually wins under the effective rule set (accounting for longer existing rules).
        const derivedCandidates = derivePathMappingCandidates(probe.remoteForDerive, foundPath, index.roots);
        let winning: DerivedPathPair | null = null;
        for (const derived of derivedCandidates) {
          // Skip identity mapping unless a global mapping is actively rewriting this remote path.
          if (derived.isIdentity) {
            const existing = findMatchingPathMapping(index.mappings, clientId, probe.remoteForDerive);
            if (!existing || existing.clientId || mapPath(index.mappings, clientId, probe.remoteForDerive) === normalizeRootPath(probe.remoteForDerive)) {
              continue;
            }
          }
          if (!(await isReadableDir(derived.local))) continue;
          const proposedMappings = withCandidateMapping(index.mappings, clientId, derived);
          const roundTrip = resolvePath(mapPath(proposedMappings, clientId, probe.remoteForDerive));
          if (roundTrip !== resolvePath(foundPath)) continue;
          winning = derived;
          break;
        }
        if (!winning) continue;

        const key = `${winning.remote}=>${winning.local}`;
        const cur = tally.get(key);
        if (cur) {
          cur.matchedNames.add(probe.label);
        } else {
          tally.set(key, {
            remote: winning.remote,
            local: winning.local,
            wrapsLibrary: winning.wrapsLibrary,
            matchedNames: new Set([probe.label]),
            fixedDirs: 0,
          });
        }
      }
    }
  }

  if (tally.size === 0) return null;

  const rawCandidates = [...tally.values()];
  const candidates: CandidateTally[] = [];
  for (const c of rawCandidates) {
    if (remoteDirs.length > 0) {
      const proposed = withCandidateMapping(mappings, clientId, c);
      const evalRes = await evaluateProposedRuleSet(mappings, proposed, c.local, clientId, remoteDirs, roots, existingReadableDirs);
      if (!evalRes.safe) continue;
      c.fixedDirs = evalRes.fixedDirs;
    }
    candidates.push(c);
  }
  if (candidates.length === 0) return null;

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

function normalizeReleaseTitleKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.(?:nzb|torrent)$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Recovers recently failed grabs for a client (`MUSE can't see ...`, `Disappeared from ...`, or `Couldn't hardlink ...`)
 * by matching them against live completed/seeding items from the download client (by ID or normalized release name),
 * verifying the mapped path is readable on disk, and atomically queueing `import-download`.
 */
export async function recoverClientFailedGrabs(
  db: pg.Pool,
  clientId: string,
  liveItems: QueueItem[],
  opts: { excludeGrabId?: string } = {},
): Promise<{ retried: number; remainingPathFailed: number; remainingDisappeared: number }> {
  const [allMappings, stuckRes, claimedRes] = await Promise.all([
    pathMappings(db),
    db.query<{ id: string; client_item_id: string | null; error: string | null; release: { title?: string } | null; remote: string | null }>(
      `select g.id, g.client_item_id, g.error, g.release,
              (select j.payload->>'remote' from job j where j.kind = 'import-download' and j.payload->>'grabId' = g.id::text order by j.created_at desc limit 1) as remote
       from grab g
       where g.client_id = $1
         and g.status = 'failed'
         and (g.error like 'MUSE can’t see %' or g.error like 'Disappeared from %' or g.error like 'Couldn’t hardlink %')
         and g.updated_at > now() - interval '7 days'`,
      [clientId],
    ),
    db.query<{ client_item_id: string }>(
      `select client_item_id from grab where client_id = $1 and client_item_id is not null and status in ('grabbed', 'downloading', 'importing', 'imported') and updated_at > now() - interval '30 days'`,
      [clientId],
    ),
  ]);
  const claimedIds = new Set(claimedRes.rows.map((r) => r.client_item_id.toLowerCase()));
  const completedItems = liveItems.filter((i) => i.state === 'completed' || i.state === 'seeding');

  let retried = 0;
  let remainingPathFailed = 0;
  let remainingDisappeared = 0;

  for (const s of stuckRes.rows) {
    if (s.id === opts.excludeGrabId) continue;
    const isPathErr = Boolean(s.error?.startsWith('MUSE can’t see '));
    const isDisappearedErr = Boolean(s.error?.startsWith('Disappeared from '));

    let matched = s.client_item_id
      ? completedItems.find((i) => i.id.toLowerCase() === s.client_item_id!.toLowerCase())
      : undefined;
    let relinkedId: string | null = null;
    if (!matched) {
      const wantKey = normalizeReleaseTitleKey(s.release?.title ?? '');
      if (wantKey.length >= 6) {
        matched = completedItems.find((i) => !claimedIds.has(i.id.toLowerCase()) && normalizeReleaseTitleKey(i.name) === wantKey);
        if (matched) relinkedId = matched.id;
      }
    }

    const remote = matched
      ? (matched.contentPath?.trim() || (matched.savePath?.trim() ? joinRemotePath(matched.savePath.trim(), matched.name) : null))
      : s.remote;
    if (!remote) {
      if (isPathErr) remainingPathFailed++;
      if (isDisappearedErr) remainingDisappeared++;
      continue;
    }

    const mapped = mapPath(allMappings, clientId, remote);
    if (!(await isReadableEntry(mapped))) {
      if (isPathErr) remainingPathFailed++;
      if (isDisappearedErr) remainingDisappeared++;
      continue;
    }

    const tx = await db.connect();
    try {
      await tx.query('BEGIN');
      const upd = relinkedId
        ? await tx.query(
          `update grab set status = 'importing', error = null, client_item_id = $2, updated_at = now() where id = $1 and status = 'failed'`,
          [s.id, relinkedId],
        )
        : await tx.query(
          `update grab set status = 'importing', error = null, updated_at = now() where id = $1 and status = 'failed'`,
          [s.id],
        );
      if (upd.rowCount) {
        await enqueue(tx, 'import-download', { grabId: s.id, path: mapped, remote }, { dedupeKey: `import-download:${s.id}` });
        await tx.query('COMMIT');
        if (relinkedId) claimedIds.add(relinkedId.toLowerCase());
        retried++;
      } else {
        await tx.query('ROLLBACK');
      }
    } catch (err) {
      await tx.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      tx.release();
    }
  }

  return { retried, remainingPathFailed, remainingDisappeared };
}

/** Retries recently failed path-mismatch grabs for a client atomically (status update + job enqueue in one transaction). */
export async function retryStuckPathMismatchGrabs(
  db: pg.Pool,
  clientId: string,
  opts: { excludeGrabId?: string } = {},
): Promise<{ retried: number; remainingFailed: number }> {
  const allMappings = await pathMappings(db);
  const { rows: stuck } = await db.query<{ id: string; remote: string | null }>(
    `select g.id,
            (select j.payload->>'remote' from job j where j.kind = 'import-download' and j.payload->>'grabId' = g.id::text order by j.created_at desc limit 1) as remote
     from grab g
     where g.client_id = $1 and g.status = 'failed' and g.error like 'MUSE can’t see %' and g.updated_at > now() - interval '7 days'`,
    [clientId],
  );
  let retried = 0;
  let remainingFailed = 0;
  for (const s of stuck) {
    if (s.id === opts.excludeGrabId) continue;
    if (!s.remote) {
      remainingFailed++;
      continue;
    }
    const mapped = mapPath(allMappings, clientId, s.remote);
    if (!(await isReadableEntry(mapped))) {
      remainingFailed++;
      continue;
    }
    const tx = await db.connect();
    try {
      await tx.query('BEGIN');
      const upd = await tx.query(
        `update grab set status = 'importing', error = null, updated_at = now() where id = $1 and status = 'failed'`,
        [s.id],
      );
      if (upd.rowCount) {
        await enqueue(tx, 'import-download', { grabId: s.id, path: mapped, remote: s.remote }, { dedupeKey: `import-download:${s.id}` });
        await tx.query('COMMIT');
        retried++;
      } else {
        await tx.query('ROLLBACK');
      }
    } catch (err) {
      await tx.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      tx.release();
    }
  }
  return { retried, remainingFailed };
}

/**
 * Persists a verified self-healed path mapping for a download client, retries stuck downloads,
 * resolves open path-mismatch alerts only when no unresolved path failures remain, and logs Activity.
 */
export async function applySelfHealedPathMapping(
  db: pg.Pool,
  opts: {
    clientId: string;
    clientName: string;
    discovered: DiscoveredMapping;
    workId?: string;
    excludeGrabId?: string;
    resolveClientDir?: boolean;
  },
): Promise<AutoHealedMapping> {
  const mapping = await upsertPathMapping(db, {
    clientId: opts.clientId,
    remote: opts.discovered.remote,
    local: opts.discovered.local,
  });
  const { retried: retriedGrabs, remainingFailed } = await retryStuckPathMismatchGrabs(db, opts.clientId, {
    excludeGrabId: opts.excludeGrabId,
  });
  const resolves: Promise<unknown>[] = [];
  if (remainingFailed === 0) {
    resolves.push(resolveAttention(db, `path-mismatch:${opts.clientId}`).catch(() => undefined));
  }
  if (opts.resolveClientDir !== false) {
    resolves.push(resolveAttention(db, `client-dir:${opts.clientId}`).catch(() => undefined));
  }
  await Promise.all(resolves);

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
