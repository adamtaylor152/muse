// Storage, Path Mapping, Downloader API, and Docker Volume Audit Engine.
// Inspects library root folders, live download client APIs (plus paused/masked imported clients),
// container mount points, filesystem device IDs for hardlinks, and generates actionable Docker/Unraid fixes.
import { constants as fsConstants } from 'node:fs';
import { access, lstat, readdir, readFile, readlink, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type pg from 'pg';
import { mapPath, pathMappings, type IntegrationRow, type PathMapping } from './acquire.ts';
import { auditDownloadClient, type DirectoryCheck, type DownloadClientHealthReport } from './integration-health.ts';
import { isRunningInContainer, normalizeRootPath } from './paths.ts';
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
  hardlinkStatus: 'hardlink-ready' | 'copy-warning' | 'missing-path' | 'no-roots';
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

  const [mounts, rootsRes, clientsRes, mappings] = await Promise.all([
    detectContainerMounts(),
    db.query<{ id: string; path: string; kind: string; works: number }>(
      `select r.id, r.path, r.kind, (select count(*) from work w where w.root_folder_id = r.id)::int as works from root_folder r order by r.path`,
    ),
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client order by name`),
    pathMappings(db),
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

  // 3. Audit saved path mappings
  const clientNameById = new Map(clientsRes.rows.map((c) => [c.id, c.name]));
  const mappingAudits: MappingAudit[] = await Promise.all(
    mappings.map(async (m) => {
      const probe = await probeLocalDirectory(m.local);
      let hardlinkStatus: MappingAudit['hardlinkStatus'] = 'no-roots';
      if (!probe.readable) {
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
      };
    }),
  );

  // 4. Generate concrete Docker / Unraid configuration recommendations
  const dockerRecommendations: DockerRecommendation[] = [];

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

  if (readOnlyRoots.length > 0 || readOnlyClientDirs.length > 0) {
    const paths = [
      ...readOnlyRoots.map((r) => r.path),
      ...readOnlyClientDirs.map((x) => x.dir.localPath),
    ];
    dockerRecommendations.push({
      id: 'storage-readonly-permission',
      severity: readOnlyRoots.length > 0 ? 'error' : 'warning',
      code: 'storage-readonly-permission',
      title: `Muse 360 has read-only access to ${paths.length} folder${paths.length === 1 ? '' : 's'}`,
      detail: `Muse can read ${paths.slice(0, 4).join(', ')}${paths.length > 4 ? ` (+${paths.length - 4} more)` : ''}, but cannot write to ${paths.length === 1 ? 'it' : 'them'}. Importing, renaming, and hardlinking new downloads require read + write permissions.`,
      composeSnippet: inContainer
        ? `services:\n  muse:\n    environment:\n      - PUID=${uid ?? 1000}\n      - PGID=${gid ?? 1000}\n      - UMASK=002\n    volumes:\n      - /path/on/host/data:/media   # ensure mount is NOT :ro`
        : undefined,
      unraidHint: inContainer
        ? 'On Unraid, set the Muse360 volume Access Mode to Read/Write (not Read Only) and ensure PUID=99, PGID=100, UMASK=002.'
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
      dockerRecommendations.push({
        id: 'arr-root-mismatch',
        severity: 'error',
        code: 'arr-root-mismatch',
        title: `${mappable.length} library folder${mappable.length === 1 ? '' : 's'} use a different path than Muse 360 sees`,
        detail: `Muse found matching folders inside this container (${examples}). You can either remap them in one click on the Folders step (rewriting imported paths), or align your Docker volume mount so Muse uses ${arrParent} like Radarr/Sonarr.`,
        composeSnippet: inContainer
          ? `services:\n  muse:\n    volumes:\n      - /path/on/host:${arrParent}   # match Radarr/Sonarr (currently mounted at ${museParent})`
          : undefined,
        unraidHint: inContainer
          ? `On Unraid, set Container Path to ${arrParent} (matching Sonarr/Radarr) with the same Host Path (e.g. /mnt/user/data) — or click “Remap” on each folder in Muse.`
          : undefined,
        canFixInApp: true,
      });
    }
    if (missingMounts.length > 0) {
      const pathsList = missingMounts.map((r) => r.path).join(', ');
      const mountLines = [...new Set(missingMounts.map((r) => {
        const top = `/${r.path.replace(/^\/+/, '').split('/')[0] || 'media'}`;
        return `      - /path/on/host${top}:${top}`;
      }))].join('\n');
      dockerRecommendations.push({
        id: 'missing-root-mounts',
        severity: 'error',
        code: 'missing-root-mounts',
        title: `${missingMounts.length} library folder${missingMounts.length === 1 ? ' is' : 's are'} not mounted inside Muse 360`,
        detail: `Muse cannot see ${pathsList}. Add the missing volume mount to your Docker config and restart Muse 360 — your setup progress is saved automatically.`,
        composeSnippet: `services:\n  muse:\n    volumes:\n${mountLines}`,
        unraidHint: `On Unraid, edit the Muse360 container template and add a Path mapping whose Container Path covers ${pathsList}.`,
        canFixInApp: false,
      });
    }
  }

  // (b) Unreachable download client directories (from live downloader API audit!)
  const unreadableClientDirs: { client: ClientStorageAudit; dir: DirectoryCheck }[] = [];
  const crossFsClientDirs: { client: ClientStorageAudit; dir: DirectoryCheck }[] = [];
  for (const c of clients) {
    if (!c.enabled || !c.reachable) continue;
    for (const d of c.directories) {
      if (d.status !== 'readable') unreadableClientDirs.push({ client: c, dir: d });
      else if (d.hardlinkStatus === 'different-filesystem') crossFsClientDirs.push({ client: c, dir: d });
    }
  }

  if (unreadableClientDirs.length > 0) {
    const withSuggestion = unreadableClientDirs.filter((x) => x.dir.suggestedMapping);
    const withoutSuggestion = unreadableClientDirs.filter((x) => !x.dir.suggestedMapping && x.dir.status !== 'permission-denied');

    if (withSuggestion.length > 0) {
      const pairs = withSuggestion.map((x) => `${x.client.name}: ${x.dir.suggestedMapping!.remote} → ${x.dir.suggestedMapping!.local}`).join('; ');
      dockerRecommendations.push({
        id: 'downloader-path-mapping-needed',
        severity: 'error',
        code: 'downloader-path-mapping-needed',
        title: `Download client path differs from Muse’s container path`,
        detail: `Muse queried your download client API and found a matching folder locally (${pairs}). Click “Apply mapping” below to fix it immediately, or unify both containers on one shared Docker volume.`,
        canFixInApp: true,
      });
    }

    if (withoutSuggestion.length > 0) {
      const sample = withoutSuggestion[0]!;
      const clientRoot = `/${sample.dir.remotePath.replace(/^\/+/, '').split('/')[0] || 'downloads'}`;
      const museMediaBase = readableRoots.length ? commonParentOf(readableRoots.map((r) => r.path)) : '/media';
      const unifiedBase = museMediaBase.startsWith('/data') ? '/data' : '/media';
      dockerRecommendations.push({
        id: 'downloader-mount-missing',
        severity: 'error',
        code: 'downloader-mount-missing',
        title: `Muse cannot see ${sample.client.name}’s download folder (${sample.dir.remotePath})`,
        detail: `${sample.client.name}’s API reports saving completed downloads to ${sample.dir.remotePath}${sample.dir.mapped ? ` (mapped to ${sample.dir.localPath})` : ''}, which does not exist in Muse’s container. Mount your shared parent folder (containing both downloads and media) into BOTH containers so imports and hardlinks work.`,
        composeSnippet: `services:\n  muse:\n    volumes:\n      - /path/on/host/data:${unifiedBase}          # contains ${unifiedBase}/downloads and ${unifiedBase}/movies\n  ${sample.client.implementation}:\n    volumes:\n      - /path/on/host/data:${unifiedBase}          # use ${unifiedBase}/downloads instead of ${clientRoot}`,
        unraidHint: `On Unraid, give both Muse360 and ${sample.client.name} ONE shared Path: Host Path /mnt/user/data → Container Path /data (or /media), then point ${sample.client.name}’s download folder to ${unifiedBase}/downloads.`,
        canFixInApp: false,
      });
    }
  }

  // (c) Cross-filesystem hardlink warning (separate Docker volumes like /downloads + /movies!)
  const crossFsMappings = mappingAudits.filter((m) => m.hardlinkStatus === 'copy-warning');
  const crossFsPairs = crossFsClientDirs.length + crossFsMappings.length;
  if (crossFsPairs > 0) {
    const dlPath = crossFsClientDirs[0]?.dir.localPath ?? crossFsMappings[0]?.local ?? '/downloads';
    const libPath = readableRoots[0]?.path ?? '/media/movies';
    dockerRecommendations.push({
      id: 'docker-unified-volume-hardlinks',
      severity: 'warning',
      code: 'docker-unified-volume-hardlinks',
      title: 'Downloads and media are on different Docker volumes — hardlinks disabled',
      detail: `Muse sees downloads at ${dlPath} and your library at ${libPath} on different filesystems. Separate Docker volume mounts (even pointing to the same host drive!) prevent instant hardlinks and double disk usage while seeding.`,
      composeSnippet: `services:\n  muse:\n    volumes:\n      - /path/on/host/data:/data   # single parent volume for both /data/downloads and /data/media\n  # Remove separate - /host/downloads:/downloads and - /host/movies:/movies mounts`,
      unraidHint: 'On Unraid, replace separate /movies, /tv, and /downloads container paths with ONE shared share mount: /mnt/user/data → /data in Muse360, your download clients, and Plex/Jellyfin.',
      canFixInApp: false,
    });
  }

  // (d) Permission denied guidance with exact UID/GID
  if (permDeniedPaths.length > 0) {
    const uniquePerm = [...new Set(permDeniedPaths)];
    const uidStr = uid !== null ? `${uid}:${gid ?? uid}` : '1000:1000';
    dockerRecommendations.push({
      id: 'docker-permissions',
      severity: 'error',
      code: 'docker-permissions',
      title: `Permission denied reading ${uniquePerm.length} folder${uniquePerm.length === 1 ? '' : 's'}`,
      detail: `Muse 360 is running as UID:GID ${uidStr} and was denied read access to ${uniquePerm.join(', ')}. Match Muse’s container user to the owner of your media/downloads folders.`,
      composeSnippet: `services:\n  muse:\n    user: "1000:1000"   # set to your host media owner UID:GID (e.g. 99:100 on Unraid)`,
      unraidHint: 'On Unraid, set Extra Parameters to --user 99:100 (or run Tools → New Permissions on your media share) so Muse matches nobody:users.',
      canFixInApp: false,
    });
  }

  // (e) Paused/masked imported download clients needing API credentials
  const clientsNeedingAuth = clients.filter((c) => c.needsCredentials).length;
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
  const mappingErrors = mappingAudits.filter((m) => !m.probe.readable).length;
  const errors = rootErrors + mappingErrors + clientErrors;
  const warnings = clientWarnings + (crossFsMappings.length > 0 && crossFsClientDirs.length === 0 ? crossFsMappings.length : 0);
  const passed =
    readableRoots.length
    + clients.filter((c) => c.enabled && c.reachable && c.directories.every((d) => d.status === 'readable')).length
    + mappingAudits.filter((m) => m.hardlinkStatus === 'hardlink-ready').length;

  const status: StorageAuditReport['summary']['status'] =
    errors > 0 || dockerRecommendations.some((r) => r.severity === 'error')
      ? 'action-required'
      : warnings > 0 || dockerRecommendations.some((r) => r.severity === 'warning')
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
