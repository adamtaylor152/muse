// Storage, Path Mapping, Downloader API, and Docker Volume Audit Engine.
// Inspects library root folders, live download client APIs (plus paused/masked imported clients),
// container mount points, filesystem device IDs for hardlinks, and generates actionable Docker/Unraid fixes.
import { constants as fsConstants } from 'node:fs';
import { access, lstat, readdir, readFile, readlink, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import type pg from 'pg';
import { mapPath, pathMappings, type IntegrationRow, type PathMapping } from './acquire.ts';
import { auditDownloadClient, type DirectoryCheck, type DownloadClientHealthReport } from './integration-health.ts';
import { getSetting } from './jobs.ts';
import { isPathInside, isRunningInContainer, normalizeRootPath } from './paths.ts';
import { redactUrlCredentials } from './secrets.ts';

export type LocalPathStatus =
  | 'readable'
  | 'permission-denied'
  | 'broken-symlink'
  | 'not-a-directory'
  | 'missing';

export type LocalPathProbe = {
  path: string;
  exists: boolean;
  readable: boolean;
  writable: boolean;
  isDirectory: boolean;
  dev: number | null;
  status: LocalPathStatus;
  errorCode?: string;
  symlinkTarget?: string;
  caseMatch?: string;
  visibleParent?: string;
  visibleSiblings?: string[];
};

export type ContainerMount = {
  mountPoint: string;
  dev: number | null;
  readOnly: boolean;
};

export type RootFolderAudit = {
  id: string;
  path: string;
  kind: string;
  works: number;
  probe: LocalPathProbe;
  suggestedPath?: string;
};

export type ClientStorageAudit = DownloadClientHealthReport & {
  url: string | null;
  needsCredentials: boolean;
  hasSecret: boolean;
};

export type MappingAudit = PathMapping & {
  clientName: string;
  probe: LocalPathProbe;
  hardlinkStatus: 'hardlink-ready' | 'copy-warning' | 'missing-path' | 'no-roots' | 'overlaps-library';
  overlapsLibraryRoot?: string;
};

export type StorageRequiredFixAction =
  | { kind: 'remove-mapping'; mappingId: string; label: string }
  | { kind: 'apply-mapping'; clientId: string | null; remote: string; local: string; label: string }
  | { kind: 'open-map-form'; clientId: string; remote: string; label: string }
  | { kind: 'edit-client'; clientId: string; label: string }
  | { kind: 'manual' };

export type StorageRequiredFix = {
  id: string;
  severity: 'error' | 'warning';
  category: 'bad-mapping' | 'missing-mapping' | 'missing-mount' | 'client-config' | 'permissions' | 'credentials' | 'root-folder';
  title: string;
  instruction: string;
  detail?: string;
  action?: StorageRequiredFixAction;
};

export type StorageOptionalNote = {
  id: string;
  code: string;
  title: string;
  detail: string;
  unraidHint?: string;
};

export type DockerRecommendation = {
  id: string;
  severity: 'error' | 'warning' | 'info';
  code: string;
  title: string;
  detail: string;
  composeSnippet?: string;
  unraidHint?: string;
  canFixInApp?: boolean;
};

export type StorageAuditReport = {
  checkedAt: string;
  environment: {
    inContainer: boolean;
    isDesktop: boolean;
    platform: string;
    uid: number | null;
    gid: number | null;
    mounts: ContainerMount[];
  };
  summary: {
    status: 'ready' | 'warnings' | 'action-required';
    errors: number;
    warnings: number;
    passed: number;
    unreachableRoots: number;
    clientsNeedingAuth: number;
    unreachableDownloadDirs: number;
    crossFsPairs: number;
  };
  roots: RootFolderAudit[];
  clients: ClientStorageAudit[];
  mappings: MappingAudit[];
  requiredFixes: StorageRequiredFix[];
  optionalOptimizations: StorageOptionalNote[];
  dockerRecommendations: DockerRecommendation[];
};

const SYSTEM_MOUNT_PREFIXES = [
  '/proc',
  '/sys',
  '/dev',
  '/etc',
  '/run',
  '/tmp',
  '/var',
  '/usr',
  '/lib',
  '/lib64',
  '/bin',
  '/sbin',
  '/app',
  '/root',
  '/home',
  '/boot',
];

const DEFAULT_SEARCH_BASES = ['/media', '/data', '/downloads', '/mnt', '/srv', '/share', '/volume1'];

/** Safely probes a local folder path, distinguishing missing vs broken symlink vs permission denied vs case mismatch. */
export async function probeLocalDirectory(rawPath: string): Promise<LocalPathProbe> {
  const path = normalizeRootPath(rawPath);
  const base: LocalPathProbe = {
    path,
    exists: false,
    readable: false,
    writable: false,
    isDirectory: false,
    dev: null,
    status: 'missing',
  };
  if (!path) return base;

  const lst = await lstat(path).catch((err: NodeJS.ErrnoException) => err);
  if (lst instanceof Error) {
    const code = (lst as NodeJS.ErrnoException).code;
    base.errorCode = code;
    if (code === 'EACCES' || code === 'EPERM') {
      base.status = 'permission-denied';
      return base;
    }
    // Check parent directory for case-insensitive match & visible siblings so the user gets immediate help.
    const parent = dirname(path);
    const targetName = basename(path);
    if (parent && parent !== path) {
      const entries = await readdir(parent, { withFileTypes: true }).catch(() => null);
      if (entries) {
        const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort();
        base.visibleParent = parent;
        if (dirs.length) base.visibleSiblings = dirs.slice(0, 10);
        const ci = dirs.find((name) => name.toLowerCase() === targetName.toLowerCase());
        if (ci && ci !== targetName) {
          base.caseMatch = join(parent, ci);
        }
      }
    }
    return base;
  }

  const st = await stat(path).catch((err: NodeJS.ErrnoException) => err);
  if (st instanceof Error) {
    const code = (st as NodeJS.ErrnoException).code;
    base.errorCode = code;
    if (lst.isSymbolicLink()) {
      base.exists = true;
      base.status = 'broken-symlink';
      base.symlinkTarget = await readlink(path).catch(() => undefined);
      return base;
    }
    if (code === 'EACCES' || code === 'EPERM') {
      base.exists = true;
      base.status = 'permission-denied';
      return base;
    }
    return base;
  }

  base.exists = true;
  base.dev = Number(st.dev);
  base.isDirectory = st.isDirectory();
  if (!st.isDirectory()) {
    base.status = 'not-a-directory';
    return base;
  }

  try {
    await access(path, fsConstants.R_OK);
    base.readable = true;
  } catch (err) {
    base.errorCode = (err as NodeJS.ErrnoException).code;
    base.status = 'permission-denied';
    return base;
  }

  base.writable = await access(path, fsConstants.W_OK).then(() => true, () => false);
  base.status = 'readable';
  return base;
}

/** Reads Linux `/proc/self/mountinfo` (when inside a container) to list user-mounted volumes and their device IDs. */
export async function detectContainerMounts(): Promise<ContainerMount[]> {
  if (process.platform !== 'linux') return [];
  const raw = await readFile('/proc/self/mountinfo', 'utf8').catch(() => '');
  if (!raw) return [];
  const seen = new Set<string>();
  const mounts: ContainerMount[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const cols = line.split(' ');
    const mountPoint = (cols[4] ?? '').replace(/\\040/g, ' ');
    const opts = cols[5] ?? '';
    if (!mountPoint || mountPoint === '/' || seen.has(mountPoint)) continue;
    if (SYSTEM_MOUNT_PREFIXES.some((p) => mountPoint === p || mountPoint.startsWith(`${p}/`))) continue;
    seen.add(mountPoint);
    const st = await stat(mountPoint).catch(() => null);
    mounts.push({
      mountPoint,
      dev: st ? Number(st.dev) : null,
      readOnly: opts.split(',').includes('ro'),
    });
  }
  return mounts.sort((a, b) => a.mountPoint.localeCompare(b.mountPoint));
}

const KIND_HINTS: Record<string, RegExp> = {
  movie: /^(movies?|films?|cinema|4k[\s._-]*movies?)$/i,
  series: /^(tv|tv[\s._-]*shows?|shows?|series|television|anime)$/i,
  music: /^(music|audio|flac|albums?|mp3|lossless)$/i,
};

/**
 * Finds the most likely readable local folder inside Muse for a remote *arr or downloader path
 * (e.g., Radarr `/movies` or `/data/media/movies` -> Muse `/media/movies`, or qBittorrent `/downloads` -> `/media/downloads`).
 */
export async function suggestLocalPathForRemote(
  db: pg.Pool,
  remotePath: string,
  opts: { kind?: string; extraBases?: string[]; mounts?: ContainerMount[] } = {},
): Promise<string | undefined> {
  const norm = remotePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length) return undefined;

  const roots = (await db.query<{ path: string; kind: string }>(`select path, kind from root_folder`)).rows;
  const mounts = opts.mounts ?? (await detectContainerMounts());
  const mountDirs = mounts
    .map((m) => m.mountPoint)
    .filter((m) => m !== '/config' && m !== '/cache');

  // 0. If an existing readable root folder matches the same trailing name (or same kind when only one exists), check it first.
  const leaf = parts[parts.length - 1]!.toLowerCase();
  for (const r of roots) {
    if (normalizeRootPath(r.path) === norm) continue;
    const base = basename(r.path).toLowerCase();
    if (base === leaf) {
      const p = await probeLocalDirectory(r.path);
      if (p.readable) return r.path;
    }
  }

  const candidateBases = [
    ...new Set([
      ...(opts.extraBases ?? []),
      ...mountDirs,
      ...roots.flatMap((r) => [dirname(r.path), dirname(dirname(r.path))]),
      ...DEFAULT_SEARCH_BASES,
    ]),
  ].filter((b) => b && b !== '/' && b !== '.');

  // 1. Exact suffix match under any search base (longest tail first, including full path /downloads -> /media/downloads).
  for (let i = 0; i < parts.length; i++) {
    const tail = parts.slice(i).join('/');
    for (const base of candidateBases) {
      const candidate = join(base, tail);
      if (candidate === norm) continue;
      const p = await probeLocalDirectory(candidate);
      if (p.readable) return candidate;
    }
  }

  // 2. Case-insensitive single-level or two-level match under readable bases (e.g. /movies -> /media/Movies or /media/media/Movies).
  for (const base of candidateBases) {
    const entries = await readdir(base, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;
    const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));
    const direct = dirs.find((d) => d.name.toLowerCase() === leaf);
    if (direct) {
      const cand = join(base, direct.name);
      if (cand !== norm && (await probeLocalDirectory(cand)).readable) return cand;
    }
    // Check one level deeper (e.g. /media/library/movies or /data/media/movies).
    for (const d of dirs.slice(0, 20)) {
      const subDir = join(base, d.name);
      const subEntries = await readdir(subDir, { withFileTypes: true }).catch(() => null);
      if (!subEntries) continue;
      const subHit = subEntries.find((e) => e.isDirectory() && e.name.toLowerCase() === leaf);
      if (subHit) {
        const cand = join(subDir, subHit.name);
        if (cand !== norm && (await probeLocalDirectory(cand)).readable) return cand;
      }
    }
  }

  // 3. Kind-based fallback under readable bases (e.g. Radarr `/cinema` -> `/media/movies`).
  const hintRe = opts.kind ? KIND_HINTS[opts.kind] : undefined;
  if (hintRe) {
    for (const base of candidateBases) {
      const entries = await readdir(base, { withFileTypes: true }).catch(() => null);
      if (!entries) continue;
      const hit = entries.find((e) => e.isDirectory() && hintRe.test(e.name));
      if (hit) {
        const cand = join(base, hit.name);
        if (cand !== norm && (await probeLocalDirectory(cand)).readable) return cand;
      }
    }
  }

  return undefined;
}

/** Formats a clear user-facing error message from a LocalPathProbe (plus optional swapped-field detection). */
export function formatPathProbeError(
  probe: LocalPathProbe,
  opts: { swappedRemote?: string; inContainer?: boolean; uid?: number | null; gid?: number | null } = {},
): string {
  const inContainer = opts.inContainer ?? isRunningInContainer();
  if (probe.status === 'permission-denied') {
    const uidInfo = opts.uid !== undefined && opts.uid !== null ? ` (UID ${opts.uid}, GID ${opts.gid ?? opts.uid})` : '';
    return inContainer
      ? `Muse 360 can see ${probe.path}, but doesn’t have permission to read it (${probe.errorCode ?? 'EACCES'})${uidInfo}. Check container PUID/PGID or folder permissions.`
      : `Muse 360 can see ${probe.path}, but doesn’t have permission to read it (${probe.errorCode ?? 'EACCES'}). Grant read access to the Muse user.`;
  }
  if (probe.status === 'broken-symlink') {
    return `${probe.path} is a broken symbolic link${probe.symlinkTarget ? ` pointing to ${probe.symlinkTarget}` : ''}, which doesn’t exist inside ${inContainer ? 'this container' : 'this machine'}. Mount the real target folder instead.`;
  }
  if (probe.status === 'not-a-directory') {
    return `${probe.path} exists, but it is a file rather than a folder.`;
  }
  if (opts.swappedRemote) {
    return `Muse 360 can’t see ${probe.path}, but it CAN see ${opts.swappedRemote}. It looks like the two fields are swapped — put the download client’s path (${probe.path}) in “Client path” and Muse’s path (${opts.swappedRemote}) in “Muse path”.`;
  }
  if (probe.caseMatch) {
    return `Folder not found at ${probe.path} (Linux paths are case-sensitive). Did you mean ${probe.caseMatch}?`;
  }
  if (probe.visibleParent && probe.visibleSiblings?.length) {
    return `Muse 360 can’t see ${probe.path}. Inside ${probe.visibleParent}, Muse sees: ${probe.visibleSiblings.slice(0, 6).join(', ')}.`;
  }
  return inContainer
    ? `Muse 360 can’t see a folder at ${probe.path} inside its container. Mount that volume in Docker or browse to the container path Muse sees.`
    : `Muse 360 can’t see a folder at ${probe.path}. Check the path and that Muse has permission to read it.`;
}

function commonParentOf(paths: string[]): string {
  const clean = paths.map((p) => p.replace(/\\/g, '/').replace(/\/+$/, '')).filter(Boolean);
  if (!clean.length) return '/media';
  const split = clean.map((p) => p.split('/').filter(Boolean));
  const first = split[0]!;
  const common: string[] = [];
  for (let i = 0; i < first.length; i++) {
    if (split.every((s) => s[i] === first[i])) common.push(first[i]!);
    else break;
  }
  return common.length ? `/${common.join('/')}` : `/${first[0] ?? 'media'}`;
}

function hasAnySecret(settings: Record<string, unknown> | null | undefined): boolean {
  if (!settings) return false;
  for (const k of ['password', 'apiKey', 'token']) {
    const v = settings[k];
    if (typeof v === 'string' && v.trim().length > 0) return true;
  }
  return false;
}

/** Runs a comprehensive Storage, Downloader API, Path Mapping, and Docker Volume audit. */
export async function buildStorageAudit(
  db: pg.Pool,
  opts: { fetch?: typeof fetch } = {},
): Promise<StorageAuditReport> {
  const inContainer = isRunningInContainer();
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;

  const [mounts, rootsRes, clientsRes, mappings, hardlinkOnly] = await Promise.all([
    detectContainerMounts(),
    db.query<{ id: string; path: string; kind: string; works: number }>(
      `select r.id, r.path, r.kind, (select count(*) from work w where w.root_folder_id = r.id)::int as works from root_folder r order by r.path`,
    ),
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client order by name`),
    pathMappings(db),
    getSetting<boolean>(db, 'hardlinkOnly'),
  ]);

  // 1. Audit library root folders
  const roots: RootFolderAudit[] = await Promise.all(
    rootsRes.rows.map(async (r) => {
      const probe = await probeLocalDirectory(r.path);
      const suggestedPath = probe.status === 'missing'
        ? (probe.caseMatch ?? (await suggestLocalPathForRemote(db, r.path, { kind: r.kind, mounts })))
        : undefined;
      return { ...r, probe, ...(suggestedPath ? { suggestedPath } : {}) };
    }),
  );

  const readableRoots = roots.filter((r) => r.probe.readable && r.probe.dev !== null);

  // 2. Audit every download client (live API for enabled clients; flag paused/masked ones needing auth)
  const clients: ClientStorageAudit[] = await Promise.all(
    clientsRes.rows.map(async (row) => {
      const rawUrl = typeof row.settings?.url === 'string' ? redactUrlCredentials(row.settings.url) : null;
      const secretPresent = hasAnySecret(row.settings);
      const needsCredentials = !row.enabled && !secretPresent;
      const report = await auditDownloadClient(db, row, opts.fetch);
      if (needsCredentials) {
        report.diagnostics.unshift({
          code: 'client-needs-credentials',
          severity: 'warning',
          title: `${row.name} needs its password or API key`,
          detail: `${row.name} was imported paused because Sonarr/Radarr/Lidarr hides passwords over its API. Enter its credentials here so Muse can connect and verify its download paths.`,
          suggestion: `Click “Enter credentials & test” on ${row.name} to activate it.`,
        });
      }
      return {
        ...report,
        url: rawUrl,
        needsCredentials,
        hasSecret: secretPresent,
      };
    }),
  );

  // 3. Audit saved path mappings (including poisoned mappings that redirect downloads into a library folder)
  const overlappingMappingMeta = new Map<string, { rootPath: string; fallbackLocal?: string; clients: Set<string> }>();
  for (const c of clients) {
    for (const d of c.directories) {
      if (d.insideLibraryRoot && d.overlappingMapping) {
        const prev = overlappingMappingMeta.get(d.overlappingMapping.id);
        if (prev) {
          prev.clients.add(c.name);
          if (!prev.fallbackLocal && d.overlappingMapping.fallbackLocal) {
            prev.fallbackLocal = d.overlappingMapping.fallbackLocal;
          }
        } else {
          overlappingMappingMeta.set(d.overlappingMapping.id, {
            rootPath: d.insideLibraryRoot,
            fallbackLocal: d.overlappingMapping.fallbackLocal,
            clients: new Set([c.name]),
          });
        }
      }
    }
  }

  const clientNameById = new Map(clientsRes.rows.map((c) => [c.id, c.name]));
  const mappingAudits: MappingAudit[] = await Promise.all(
    mappings.map(async (m) => {
      const probe = await probeLocalDirectory(m.local);
      const resLocal = resolvePath(m.local);
      const directOverlap = overlappingMappingMeta.get(m.id)?.rootPath
        ?? roots.find((r) => isPathInside(resolvePath(r.path), resLocal))?.path
        ?? (roots.length > 0
          && roots.every((r) => dirname(resolvePath(r.path)) === resLocal)
          && /(download|complete|torrent|usenet|nzb|sab|qbt|deluge|transmission)/i.test(m.remote)
          ? roots[0]!.path
          : undefined);

      let hardlinkStatus: MappingAudit['hardlinkStatus'] = 'no-roots';
      if (directOverlap) {
        hardlinkStatus = 'overlaps-library';
      } else if (!probe.readable) {
        hardlinkStatus = 'missing-path';
      } else if (readableRoots.length > 0) {
        const same = readableRoots.every((r) => r.probe.dev === probe.dev);
        hardlinkStatus = same ? 'hardlink-ready' : 'copy-warning';
      }
      return {
        ...m,
        clientName: m.clientId ? (clientNameById.get(m.clientId) ?? 'Download client') : 'All clients',
        probe,
        hardlinkStatus,
        ...(directOverlap ? { overlapsLibraryRoot: directOverlap } : {}),
      };
    }),
  );

  // 4. Generate concrete Docker / Unraid configuration recommendations + unified Required Fixes & Optional Optimizations
  const dockerRecommendations: DockerRecommendation[] = [];
  const requiredFixes: StorageRequiredFix[] = [];
  const optionalOptimizations: StorageOptionalNote[] = [];

  const visibleUserMounts = mounts
    .map((m) => m.mountPoint)
    .filter((mp) => mp !== '/config' && mp !== '/cache');
  const visibleMountsText = visibleUserMounts.length > 0 ? visibleUserMounts.join(', ') : null;

  const unreachableRoots = roots.filter((r) => !r.probe.readable);
  const readOnlyRoots = roots.filter((r) => r.probe.readable && !r.probe.writable);
  const readOnlyClientDirs = clients.flatMap((c) =>
    c.enabled && c.reachable
      ? c.directories.filter((d) => d.status === 'readable' && d.writable === false).map((d) => ({ client: c, dir: d }))
      : [],
  );
  const permDeniedPaths: string[] = [
    ...roots.filter((r) => r.probe.status === 'permission-denied').map((r) => r.path),
    ...mappingAudits.filter((m) => m.probe.status === 'permission-denied').map((m) => m.local),
    ...clients.flatMap((c) => c.directories.filter((d) => d.status === 'permission-denied').map((d) => d.localPath)),
  ];

  // (0) Poisoned / overlapping saved path mappings (top-priority 1-click fix!)
  const overlappingMappings = mappingAudits.filter((m) => Boolean(m.overlapsLibraryRoot));
  for (const m of overlappingMappings) {
    const meta = overlappingMappingMeta.get(m.id);
    const fallbackNote = meta?.fallbackLocal
      ? ` Removing it lets downloads resolve cleanly to ${meta.fallbackLocal}.`
      : '';
    requiredFixes.push({
      id: `bad-mapping:${m.id}`,
      severity: 'error',
      category: 'bad-mapping',
      title: `Remove bad path mapping: ${m.remote} → ${m.local}`,
      instruction: `${m.clientName}’s mapping sends downloads into library folder ${m.overlapsLibraryRoot}.${fallbackNote}`,
      action: { kind: 'remove-mapping', mappingId: m.id, label: 'Remove bad mapping' },
    });
  }

  if (readOnlyRoots.length > 0 || readOnlyClientDirs.length > 0) {
    const paths = [
      ...readOnlyRoots.map((r) => r.path),
      ...readOnlyClientDirs.map((x) => x.dir.localPath),
    ];
    const uidHint = `PUID=${uid ?? 1000}, PGID=${gid ?? 1000}, UMASK=002`;
    requiredFixes.push({
      id: 'fix-readonly-paths',
      severity: readOnlyRoots.length > 0 ? 'error' : 'warning',
      category: 'permissions',
      title: `Grant Read/Write access to ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3} more)` : ''}`,
      instruction: inContainer
        ? `Set the volume Access Mode to Read/Write (not :ro) in Docker / Unraid and align ${uidHint} (Unraid default: PUID=99, PGID=100).`
        : `Grant the Muse user write permission on ${paths.slice(0, 3).join(', ')}.`,
      action: { kind: 'manual' },
    });
    dockerRecommendations.push({
      id: 'storage-readonly-permission',
      severity: readOnlyRoots.length > 0 ? 'error' : 'warning',
      code: 'storage-readonly-permission',
      title: `Muse 360 has read-only access to ${paths.length} folder${paths.length === 1 ? '' : 's'}`,
      detail: `Muse can read ${paths.slice(0, 4).join(', ')}${paths.length > 4 ? ` (+${paths.length - 4} more)` : ''}, but cannot write to ${paths.length === 1 ? 'it' : 'them'}. Importing, renaming, and hardlinking new downloads require read + write permissions.`,
      unraidHint: inContainer
        ? `In Unraid / Docker, set Access Mode to Read/Write on ${paths[0]} and match ${uidHint} (Unraid: PUID=99, PGID=100, UMASK=002).`
        : undefined,
      canFixInApp: false,
    });
  }

  // (a) Unreachable library root folders (e.g. Radarr/Sonarr imported `/movies` while Muse uses `/media/movies`)
  if (unreachableRoots.length > 0) {
    const mappable = unreachableRoots.filter((r) => r.suggestedPath);
    const missingMounts = unreachableRoots.filter((r) => !r.suggestedPath && r.probe.status !== 'permission-denied');
    if (mappable.length > 0) {
      const examples = mappable.map((r) => `${r.path} → ${r.suggestedPath}`).join(', ');
      const arrParent = commonParentOf(mappable.map((r) => r.path));
      const museParent = commonParentOf(mappable.map((r) => r.suggestedPath!));
      requiredFixes.push({
        id: 'fix-arr-root-mismatch',
        severity: 'error',
        category: 'root-folder',
        title: `Remap ${mappable.length} library folder${mappable.length === 1 ? '' : 's'} (${examples})`,
        instruction: `Open the Folders step to remap ${examples} in one click, or change your Muse container mount from ${museParent} to ${arrParent}.`,
        action: { kind: 'manual' },
      });
      dockerRecommendations.push({
        id: 'arr-root-mismatch',
        severity: 'error',
        code: 'arr-root-mismatch',
        title: `${mappable.length} library folder${mappable.length === 1 ? '' : 's'} use a different path than Muse 360 sees`,
        detail: `Muse found matching folders inside this container (${examples}). Remap them in one click on the Folders step, or align your Docker Container Path from ${museParent} to ${arrParent}.`,
        unraidHint: inContainer
          ? `On Unraid, set Container Path to ${arrParent} (matching Sonarr/Radarr) — or click “Remap” on each folder in Muse.`
          : undefined,
        canFixInApp: true,
      });
    }
    if (missingMounts.length > 0) {
      const pathsList = missingMounts.map((r) => r.path).join(', ');
      requiredFixes.push({
        id: 'fix-missing-root-mounts',
        severity: 'error',
        category: 'missing-mount',
        title: `Mount missing library folder${missingMounts.length === 1 ? '' : 's'}: ${pathsList}`,
        instruction: inContainer
          ? `Add a Path / Volume mapping in Docker or Unraid with Container Path ${commonParentOf(missingMounts.map((r) => r.path))} pointing to your media share, then restart Muse 360.${visibleMountsText ? ` Currently mounted: ${visibleMountsText}.` : ''}`
          : `Create or mount ${pathsList} so Muse 360 can read it.`,
        action: { kind: 'manual' },
      });
      dockerRecommendations.push({
        id: 'missing-root-mounts',
        severity: 'error',
        code: 'missing-root-mounts',
        title: `${missingMounts.length} library folder${missingMounts.length === 1 ? ' is' : 's are'} not mounted inside Muse 360`,
        detail: `Muse cannot see ${pathsList}. Add the missing volume mount to your Docker config and restart Muse 360 — your setup progress is saved automatically.`,
        unraidHint: `On Unraid, edit the Muse360 container template and add a Path mapping whose Container Path covers ${pathsList}.`,
        canFixInApp: false,
      });
    }
  }

  // (b) Unreachable / overlapping download client directories (from live downloader API audit!)
  const unreadableClientDirs: { client: ClientStorageAudit; dir: DirectoryCheck }[] = [];
  const crossFsClientDirs: { client: ClientStorageAudit; dir: DirectoryCheck }[] = [];
  const unmappedOverlapDirs: { client: ClientStorageAudit; dir: DirectoryCheck }[] = [];
  for (const c of clients) {
    if (!c.enabled || !c.reachable) continue;
    const isUsenet = c.protocol === 'usenet' || ['sabnzbd', 'nzbget'].includes(c.implementation.toLowerCase());
    for (const d of c.directories) {
      if (d.status !== 'readable') unreadableClientDirs.push({ client: c, dir: d });
      else {
        if (d.insideLibraryRoot && !d.overlappingMapping) unmappedOverlapDirs.push({ client: c, dir: d });
        if (d.hardlinkStatus === 'different-filesystem' && !isUsenet) crossFsClientDirs.push({ client: c, dir: d });
      }
    }
  }

  for (const { client, dir } of unmappedOverlapDirs) {
    requiredFixes.push({
      id: `overlap-dir:${client.id}:${dir.remotePath}`,
      severity: 'error',
      category: 'client-config',
      title: `Move ${client.name}’s save folder out of ${dir.insideLibraryRoot}`,
      instruction: `${client.name} saves downloads to ${dir.remotePath} (Muse sees ${dir.localPath}), which overlaps your library folder ${dir.insideLibraryRoot}. Point ${client.name} to a separate downloads folder.`,
      action: { kind: 'manual' },
    });
  }

  if (unreadableClientDirs.length > 0) {
    const withSuggestion = unreadableClientDirs.filter((x) => x.dir.suggestedMapping);
    const withoutSuggestion = unreadableClientDirs.filter((x) => !x.dir.suggestedMapping && x.dir.status !== 'permission-denied');

    // Deduplicate suggested mappings per (clientId, remote, local) so 3 categories -> ONE crisp fix!
    const seenSuggested = new Map<string, { client: ClientStorageAudit; remote: string; local: string; dirs: string[] }>();
    for (const x of withSuggestion) {
      const sug = x.dir.suggestedMapping!;
      const key = `${x.client.id}:${sug.remote}:${sug.local}`;
      const cur = seenSuggested.get(key);
      if (cur) cur.dirs.push(x.dir.remotePath);
      else seenSuggested.set(key, { client: x.client, remote: sug.remote, local: sug.local, dirs: [x.dir.remotePath] });
    }
    for (const [key, item] of seenSuggested) {
      requiredFixes.push({
        id: `apply-map:${key}`,
        severity: 'error',
        category: 'missing-mapping',
        title: `Map ${item.remote} → ${item.local} for ${item.client.name}`,
        instruction: `${item.client.name} reports ${item.dirs.slice(0, 3).join(', ')}${item.dirs.length > 3 ? ` (+${item.dirs.length - 3} more)` : ''}. Muse found the matching folder at ${item.local}.`,
        action: {
          kind: 'apply-mapping',
          clientId: item.client.id,
          remote: item.remote,
          local: item.local,
          label: `Apply (${item.remote} → ${item.local})`,
        },
      });
    }

    if (withSuggestion.length > 0) {
      const pairs = [...seenSuggested.values()].map((x) => `${x.client.name}: ${x.remote} → ${x.local}`).join('; ');
      dockerRecommendations.push({
        id: 'downloader-path-mapping-needed',
        severity: 'error',
        code: 'downloader-path-mapping-needed',
        title: `Download client path differs from Muse’s container path`,
        detail: `Muse queried your download client API and found a matching folder locally (${pairs}). Click “Apply” in Required Fixes to fix it in one click.`,
        canFixInApp: true,
      });
    }

    // Deduplicate missing mounts per (clientId, topRemotePrefix)
    const seenMissing = new Map<string, { client: ClientStorageAudit; topPrefix: string; dirs: string[] }>();
    for (const x of withoutSuggestion) {
      const top = `/${x.dir.remotePath.replace(/\\/g, '/').replace(/^\/+/, '').split('/')[0] || 'downloads'}`;
      const key = `${x.client.id}:${top}`;
      const cur = seenMissing.get(key);
      if (cur) cur.dirs.push(x.dir.remotePath);
      else seenMissing.set(key, { client: x.client, topPrefix: top, dirs: [x.dir.remotePath] });
    }
    for (const [key, item] of seenMissing) {
      requiredFixes.push({
        id: `missing-dl:${key}`,
        severity: 'error',
        category: 'missing-mount',
        title: `Map or mount ${item.client.name}’s folder ${item.topPrefix}`,
        instruction: inContainer
          ? `${item.client.name} saves to ${item.dirs.slice(0, 3).join(', ')}, which Muse cannot see.${visibleMountsText ? ` Visible mounts in Muse: ${visibleMountsText}.` : ''} Either map ${item.topPrefix} to one of those folders, or add a Docker / Unraid Path mapping with Container Path ${item.topPrefix} pointing to ${item.client.name}’s host download folder.`
          : `${item.client.name} saves to ${item.dirs.slice(0, 3).join(', ')}, which doesn’t exist on this machine. Map ${item.topPrefix} to the local download folder below.`,
        action: { kind: 'open-map-form', clientId: item.client.id, remote: item.topPrefix, label: 'Map path…' },
      });
    }

    if (withoutSuggestion.length > 0) {
      const sample = withoutSuggestion[0]!;
      const clientRoot = `/${sample.dir.remotePath.replace(/\\/g, '/').replace(/^\/+/, '').split('/')[0] || 'downloads'}`;
      dockerRecommendations.push({
        id: 'downloader-mount-missing',
        severity: 'error',
        code: 'downloader-mount-missing',
        title: `Muse cannot see ${sample.client.name}’s download folder (${sample.dir.remotePath})`,
        detail: `${sample.client.name}’s API reports saving completed downloads to ${sample.dir.remotePath}${sample.dir.mapped ? ` (mapped to ${sample.dir.localPath})` : ''}, which does not exist in Muse’s container.${visibleMountsText ? ` Muse currently sees these mounts: ${visibleMountsText}.` : ''}`,
        unraidHint: `In Unraid / Docker, either map ${clientRoot} to your mounted downloads folder in Muse, or add a Path mapping on Muse360 with Container Path ${clientRoot} pointing to the same Host Path ${sample.client.name} uses for ${clientRoot}.`,
        canFixInApp: false,
      });
    }
  }

  // (b2) Critical client config errors (auto-remove, KeepHistory=0, no Usenet servers, etc.) + optional client notes
  const HANDLED_DIR_DIAG_CODES = new Set([
    'download-dir-unreadable',
    'download-dir-permission',
    'download-dir-not-dir',
    'download-dir-readonly',
    'download-dir-inside-library',
    'download-dir-cross-fs',
    'download-dir-subdir-pending',
    'download-dir-auto-mapped',
    'client-needs-credentials',
  ]);
  for (const c of clients) {
    if (!c.enabled) continue;
    if (!c.reachable) {
      requiredFixes.push({
        id: `client-unreachable:${c.id}`,
        severity: 'error',
        category: 'credentials',
        title: `Cannot reach ${c.name}`,
        instruction: c.error || `Verify ${c.name} is running and reachable from Muse 360.`,
        action: { kind: 'edit-client', clientId: c.id, label: `Configure ${c.name}` },
      });
      continue;
    }
    for (const diag of c.diagnostics) {
      if (diag.code === 'download-dir-cross-fs') {
        if (diag.severity === 'error') {
          requiredFixes.push({
            id: `hardlink-only:${c.id}`,
            severity: 'error',
            category: 'client-config',
            title: diag.title,
            instruction: `${diag.detail} ${diag.suggestion ?? ''}`.trim(),
            action: { kind: 'manual' },
          });
        }
        continue;
      }
      if (HANDLED_DIR_DIAG_CODES.has(diag.code)) continue;
      if (diag.severity === 'error') {
        requiredFixes.push({
          id: `client-diag:${c.id}:${diag.code}`,
          severity: 'error',
          category: 'client-config',
          title: `${c.name}: ${diag.title}`,
          instruction: diag.suggestion || diag.detail,
          detail: diag.suggestion ? diag.detail : undefined,
          action: { kind: 'manual' },
        });
      } else {
        optionalOptimizations.push({
          id: `opt-diag:${c.id}:${diag.code}`,
          code: diag.code,
          title: `${c.name}: ${diag.title}`,
          detail: `${diag.detail}${diag.suggestion ? ` ${diag.suggestion}` : ''}`,
        });
      }
    }
  }

  // (c) Cross-filesystem hardlink note (non-blocking optimization unless hardlinkOnly is enabled!)
  const usenetClientIds = new Set(
    clientsRes.rows
      .filter((c) => ['sabnzbd', 'nzbget'].includes(c.implementation.toLowerCase()))
      .map((c) => c.id),
  );
  const crossFsMappings = mappingAudits.filter(
    (m) => m.hardlinkStatus === 'copy-warning' && !(m.clientId && usenetClientIds.has(m.clientId)),
  );
  const crossFsPairs = crossFsClientDirs.length + crossFsMappings.length;
  if (crossFsPairs > 0 && !hardlinkOnly) {
    const dlPath = crossFsClientDirs[0]?.dir.localPath ?? crossFsMappings[0]?.local ?? '/downloads';
    const libPath = readableRoots[0]?.path ?? '/media/movies';
    optionalOptimizations.push({
      id: 'opt-cross-volume-hardlinks',
      code: 'docker-unified-volume-hardlinks',
      title: `Downloads (${dlPath}) and media (${libPath}) are on different volumes`,
      detail: `Imports work normally by copying files across volumes. If you intentionally keep downloads on a separate NVMe/cache pool from your media array, no change is needed. To enable instant zero-space hardlinks, place downloads and media on the same drive/share under one shared container mount.`,
      unraidHint: 'Unraid tip: If downloads are on a separate ZFS/NVMe pool (e.g. /mnt/cache/downloads) and media is on the array (/mnt/user/data/media), copying is expected and works cleanly.',
    });
    dockerRecommendations.push({
      id: 'docker-unified-volume-hardlinks',
      severity: 'warning',
      code: 'docker-unified-volume-hardlinks',
      title: 'Downloads and media are on different volumes — imports will copy instead of hardlinking',
      detail: `Muse sees downloads at ${dlPath} and your library at ${libPath} on different filesystems. This works fine (especially if downloads live on a separate NVMe/cache pool), though files are copied instead of hardlinked.`,
      unraidHint: 'Optional on Unraid: to enable hardlinks, keep both downloads and media on one share and mount that single parent path into Muse360, your download clients, and Plex/Jellyfin.',
      canFixInApp: false,
    });
  }

  // (d) Permission denied guidance with exact UID/GID
  if (permDeniedPaths.length > 0) {
    const uniquePerm = [...new Set(permDeniedPaths)];
    const uidStr = uid !== null ? `${uid}:${gid ?? uid}` : '1000:1000';
    requiredFixes.push({
      id: 'fix-docker-permissions',
      severity: 'error',
      category: 'permissions',
      title: `Fix folder permissions on ${uniquePerm.join(', ')}`,
      instruction: inContainer
        ? `Muse 360 is running as UID:GID ${uidStr} and was denied access. Match PUID/PGID to your folder owner (Unraid default: PUID=99, PGID=100, UMASK=002).`
        : `Grant the Muse user read/write access to ${uniquePerm.join(', ')}.`,
      action: { kind: 'manual' },
    });
    dockerRecommendations.push({
      id: 'docker-permissions',
      severity: 'error',
      code: 'docker-permissions',
      title: `Permission denied reading ${uniquePerm.length} folder${uniquePerm.length === 1 ? '' : 's'}`,
      detail: `Muse 360 is running as UID:GID ${uidStr} and was denied read access to ${uniquePerm.join(', ')}. Match Muse’s container user (PUID/PGID) to the owner of your media/downloads folders.`,
      unraidHint: 'On Unraid, set PUID=99, PGID=100, UMASK=002 on Muse360 (or run Tools → New Permissions on your media share) so Muse matches nobody:users.',
      canFixInApp: false,
    });
  }

  // (e) Paused/masked imported download clients needing API credentials
  const clientsNeedingAuth = clients.filter((c) => c.needsCredentials).length;
  for (const c of clients.filter((x) => x.needsCredentials)) {
    requiredFixes.push({
      id: `client-auth:${c.id}`,
      severity: 'warning',
      category: 'credentials',
      title: `Unlock ${c.name} (enter password or API key)`,
      instruction: `${c.name} was imported paused because *arr masks credentials. Enter its password/API key so Muse can verify its download folders.`,
      action: { kind: 'edit-client', clientId: c.id, label: `Unlock ${c.name}` },
    });
  }
  if (clientsNeedingAuth > 0) {
    const names = clients.filter((c) => c.needsCredentials).map((c) => c.name).join(', ');
    dockerRecommendations.push({
      id: 'clients-need-credentials',
      severity: 'warning',
      code: 'clients-need-credentials',
      title: `Enter credentials for ${clientsNeedingAuth} imported download client${clientsNeedingAuth === 1 ? '' : 's'}`,
      detail: `${names} came over from *arr paused because passwords/API keys are masked. Enter credentials above so Muse can connect to the API and verify download paths.`,
      canFixInApp: true,
    });
  }

  // Compute summary counts
  const clientErrors = clients.flatMap((c) => c.diagnostics).filter((d) => d.severity === 'error').length;
  const clientWarnings = clients.flatMap((c) => c.diagnostics).filter((d) => d.severity === 'warning').length;
  const rootErrors = unreachableRoots.length;
  const mappingErrors = mappingAudits.filter((m) => !m.probe.readable || Boolean(m.overlapsLibraryRoot)).length;
  const errors = rootErrors + mappingErrors + clientErrors;
  const warnings = clientWarnings + (crossFsMappings.length > 0 && crossFsClientDirs.length === 0 ? crossFsMappings.length : 0);
  const passed =
    readableRoots.length
    + clients.filter((c) => c.enabled && c.reachable && c.directories.every((d) => d.status === 'readable' && !d.insideLibraryRoot)).length
    + mappingAudits.filter((m) => m.hardlinkStatus === 'hardlink-ready').length;

  const status: StorageAuditReport['summary']['status'] =
    errors > 0 || requiredFixes.some((f) => f.severity === 'error') || dockerRecommendations.some((r) => r.severity === 'error')
      ? 'action-required'
      : warnings > 0 || requiredFixes.length > 0 || dockerRecommendations.some((r) => r.severity === 'warning')
        ? 'warnings'
        : 'ready';

  return {
    checkedAt: new Date().toISOString(),
    environment: {
      inContainer,
      isDesktop: process.env.MUSE_DESKTOP === '1',
      platform: process.platform,
      uid,
      gid,
      mounts,
    },
    summary: {
      status,
      errors,
      warnings,
      passed,
      unreachableRoots: unreachableRoots.length,
      clientsNeedingAuth,
      unreachableDownloadDirs: unreadableClientDirs.length,
      crossFsPairs,
    },
    roots,
    clients,
    mappings: mappingAudits,
    requiredFixes,
    optionalOptimizations,
    dockerRecommendations,
  };
}

/** Re-checks a remote path against saved mappings and checks parent-directory readability when a category subdir hasn't been created yet. */
export async function checkMappedDownloadPath(
  db: pg.Pool,
  clientId: string,
  remotePath: string,
): Promise<{ localPath: string; mapped: boolean; probe: LocalPathProbe; parentReadable: boolean; parentDev: number | null }> {
  const mappings = await pathMappings(db);
  const localPath = mapPath(mappings, clientId, remotePath);
  const mapped = localPath !== remotePath;
  const probe = await probeLocalDirectory(localPath);
  let parentReadable = false;
  let parentDev: number | null = null;
  if (probe.status === 'missing') {
    const parent = dirname(localPath);
    if (parent && parent !== '/' && parent !== localPath) {
      const parentProbe = await probeLocalDirectory(parent);
      if (parentProbe.readable) {
        parentReadable = true;
        parentDev = parentProbe.dev;
      }
    }
  }
  return { localPath, mapped, probe, parentReadable, parentDev };
}
