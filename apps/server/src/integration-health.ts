// Proactive Integration Health & Configuration Audit Engine:
// Inspects every download client (auto-remove hazards, missing categories, paused queues, low space),
// verifies Muse can read each client's actual download directories (and suggests path mappings + checks hardlinks),
// unifies indexer health/budgets/Jackett /all/ checks, and syncs Needs Attention alerts automatically.
import { explainFailure } from './explain.ts';
import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { basename, dirname, resolve as resolvePath } from 'node:path';
import {
  isJackettAllUrl,
  prowlarrInspect,
  type ClientDiagnostic,
  type ClientInfo,
  type DiagnosticSeverity,
} from '@muse/acquire';
import type { JellyfinServer, SubsonicServer } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { allClientCategories, clientCategories, clientFor, clientOptions, downloadRemotePath, findMatchingPathMapping, guessMapping, mapPath, pathMappings, type IntegrationRow } from './acquire.ts';
import type { ClientCategories } from './config.ts';
import { can } from './auth.ts';
import { detectDockerSocketInfo } from './docker-discovery.ts';
import { listIndexerHealth } from './indexer-health.ts';
import { getProwlarrSyncConfig } from './indexer-ops.ts';
import { getSetting, raise, resolve as resolveAttention } from './jobs.ts';
import {
  applySelfHealedPathMapping,
  discoverClientPathMapping,
  DOWNLOAD_FOLDER_HINT_RE,
  readContainerUserMounts,
  type AutoHealedMapping,
  type DownloadItemPathSample,
} from './path-healing.ts';
import { isPathInside, isRunningInContainer } from './paths.ts';
import { connect, folderFor, toServerPath, withPlex, type ServerRow } from './routes-mediaserver.ts';

export type DirectoryCheck = {
  remotePath: string;
  localPath: string;
  mapped: boolean;
  status: 'readable' | 'unreadable' | 'permission-denied' | 'not-a-directory';
  writable?: boolean;
  errorCode?: string;
  hardlinkStatus: 'same-filesystem' | 'different-filesystem' | 'unknown';
  insideLibraryRoot?: string;
  overlappingMapping?: {
    id: string;
    remote: string;
    local: string;
    fallbackLocal?: string;
  };
  suggestedMapping?: { remote: string; local: string };
};

export type IncompleteDirCheck = {
  remotePath: string;
  localPath: string;
  mapped: boolean;
  visibleInMuse: boolean;
  readable: boolean;
  writable: boolean;
  sameFsAsComplete: boolean | null;
  insideLibraryRoot?: string;
};

export type DownloadClientHealthReport = {
  id: string;
  name: string;
  implementation: string;
  protocol: string;
  enabled: boolean;
  category: string | null;
  categories: ClientCategories;
  availableCategories: string[];
  categoryDirs: Record<string, string>;
  reachable: boolean;
  version: string | null;
  apiVersion: string | null;
  latencyMs: number;
  error: string | null;
  paused: boolean;
  freeSpaceBytes: number | null;
  defaultDownloadDir: string | null;
  categoryDownloadDir: string | null;
  incompleteDownloadDir: string | null;
  incompleteDirCheck?: IncompleteDirCheck | null;
  autoHealedMapping?: AutoHealedMapping;
  directories: DirectoryCheck[];
  diagnostics: ClientDiagnostic[];
};

export type IndexerAuditItem = {
  id: string;
  name: string;
  implementation: string;
  protocol: 'torrent' | 'usenet' | 'soulseek';
  enabled: boolean;
  status: 'healthy' | 'cooldown' | 'budget-exceeded' | 'disabled' | 'failing';
  requestsToday: number;
  dailyApiLimit: number;
  grabsToday: number;
  dailyGrabLimit: number;
  consecutiveFailures: number;
  avgLatencyMs: number;
  lastError: string | null;
  cooldownUntil: string | null;
  lastSuccessAt: string | null;
  diagnostics: ClientDiagnostic[];
};

export type MediaServerHealthReport = {
  id: string;
  name: string;
  kind: ServerRow['kind'];
  reachable: boolean;
  version: string | null;
  latencyMs: number;
  error: string | null;
  updateAvailable: boolean;
  hasPendingRestart: boolean;
  uncoveredRoots: string[];
  diagnostics: ClientDiagnostic[];
};

export type IntegrationHealthReport = {
  checkedAt: string;
  summary: {
    status: 'healthy' | 'warning' | 'error';
    errors: number;
    warnings: number;
    infos: number;
    clientsReachable: number;
    clientsTotal: number;
    indexersHealthy: number;
    indexersTotal: number;
    mediaServersReachable: number;
    mediaServersTotal: number;
  };
  clients: DownloadClientHealthReport[];
  indexers: IndexerAuditItem[];
  mediaServers: MediaServerHealthReport[];
  prowlarr: {
    configured: boolean;
    reachable?: boolean;
    version?: string | null;
    failingCount?: number;
    diagnostics: ClientDiagnostic[];
  };
  globalDiagnostics: ClientDiagnostic[];
};

const CRITICAL_MEDIA_SERVER_CONFIG_PRIORITY = [
  'plex-relay-active',
  'jf-pending-restart',
  'plex-auto-empty-trash',
] as const;
const CRITICAL_MEDIA_SERVER_CONFIG_CODES = new Set<string>(CRITICAL_MEDIA_SERVER_CONFIG_PRIORITY);

const CRITICAL_CLIENT_CONFIG_CODES = new Set([
  'qbt-auto-remove',
  'deluge-auto-remove',
  'deluge-label-plugin-disabled',
  'sab-history-auto-delete',
  'sab-no-servers',
  'nzbget-keep-history-zero',
  'nzbget-no-servers',
  'slskd-server-disconnected',
]);

/** Checks readability, permissions, library-folder overlap, and hardlink readiness for a client's reported download directories. */
export async function checkClientDirectories(
  db: pg.Pool,
  clientRow: Pick<IntegrationRow, 'id' | 'name' | 'implementation'>,
  remoteDirs: string[],
): Promise<{ directories: DirectoryCheck[]; diagnostics: ClientDiagnostic[] }> {
  const uniqueDirs = [...new Set(remoteDirs.map((d) => d.trim()).filter(Boolean))];
  if (!uniqueDirs.length) return { directories: [], diagnostics: [] };

  const [mappings, rootsRes, hardlinkOnly, containerMounts] = await Promise.all([
    pathMappings(db),
    db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder order by path`),
    getSetting<boolean>(db, 'hardlinkOnly'),
    readContainerUserMounts(),
  ]);

  const rootStats = await Promise.all(
    rootsRes.rows.map(async (r) => {
      const st = await stat(r.path).catch(() => null);
      return { ...r, exists: Boolean(st), dev: st ? Number(st.dev) : null };
    }),
  );
  const existingRoots = rootStats.filter((r) => r.exists && r.dev !== null);
  const resolvedMounts = containerMounts.map((m) => resolvePath(m));

  // Pre-probe mapped paths so category subfolders whose sibling default dir is readable know their parent is live.
  const preReadableDirs: string[] = [];
  for (const rp of uniqueDirs) {
    const lp = mapPath(mappings, clientRow.id, rp);
    const ok = await access(lp, fsConstants.R_OK)
      .then(() => stat(lp))
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (ok) preReadableDirs.push(resolvePath(lp));
  }

  const directories: DirectoryCheck[] = [];
  const diagnostics: ClientDiagnostic[] = [];
  const inContainer = isRunningInContainer();

  for (const remotePath of uniqueDirs) {
    const matchedMapping = findMatchingPathMapping(mappings, clientRow.id, remotePath);
    const localPath = mapPath(mappings, clientRow.id, remotePath);
    const mapped = localPath !== remotePath;

    let readable = false;
    let errorCode: string | undefined;
    let isDir = false;
    let dev: number | null = null;
    try {
      await access(localPath, fsConstants.R_OK);
      const st = await stat(localPath);
      isDir = st.isDirectory();
      dev = Number(st.dev);
      readable = isDir;
    } catch (err) {
      errorCode = (err as NodeJS.ErrnoException).code;
    }

    if (!readable) {
      if (errorCode === 'EACCES' || errorCode === 'EPERM') {
        directories.push({
          remotePath,
          localPath,
          mapped,
          status: 'permission-denied',
          errorCode,
          hardlinkStatus: 'unknown',
        });
        diagnostics.push({
          code: 'download-dir-permission',
          severity: 'error',
          title: `Muse does not have permission to read ${clientRow.name}’s download folder`,
          detail: `Muse can see ${localPath}, but reading it failed with ${errorCode}. Imports from ${clientRow.name} will fail until permissions are fixed.`,
          suggestion: inContainer
            ? 'Check that Muse and the download client containers share matching PUID/PGID values and group read permissions.'
            : 'Grant the Muse user read/execute permissions on this download directory.',
        });
      } else if (!errorCode && !isDir) {
        directories.push({
          remotePath,
          localPath,
          mapped,
          status: 'not-a-directory',
          hardlinkStatus: 'unknown',
        });
        diagnostics.push({
          code: 'download-dir-not-dir',
          severity: 'error',
          title: `${clientRow.name}’s download path is not a folder`,
          detail: `${localPath} exists on disk, but is not a directory.`,
        });
      } else {
        const suggested = await guessMapping(db, remotePath);
        // Check whether a valid parent folder exists (e.g. /downloads or /downloads/complete is mounted/mapped,
        // while /downloads/complete/tv hasn't been created by the first download yet). Works for both mapped and unmapped paths.
        const parentOverlap = rootStats.find((r) => isPathInside(r.path, resolvePath(localPath)) || isPathInside(resolvePath(localPath), r.path));
        let validParentDir: string | null = null;
        let validParentStat: Awaited<ReturnType<typeof stat>> | null = null;
        if (!parentOverlap && errorCode !== 'ENOTDIR') {
          let cursor = dirname(localPath);
          for (let depth = 0; depth < 2; depth++) {
            if (!cursor || cursor === '/' || cursor === localPath) break;
            const resCursor = resolvePath(cursor);
            const rawStat = await stat(cursor).catch(() => null);
            // If an intervening path component exists as a non-directory file, the child folder cannot be created.
            if (rawStat && !rawStat.isDirectory()) break;
            const st = rawStat && (await access(cursor, fsConstants.R_OK).then(() => true, () => false)) ? rawStat : null;
            if (st?.isDirectory()) {
              const insideMapped = Boolean(mapped && matchedMapping && isPathInside(resolvePath(matchedMapping.local), resCursor));
              const insideMount = resolvedMounts.some((m) => isPathInside(m, resCursor));
              const insideReadableClientDir = preReadableDirs.some((d) => isPathInside(d, resCursor));
              const nativeDownloadParent = !inContainer && DOWNLOAD_FOLDER_HINT_RE.test(basename(cursor));
              if (insideMapped || insideMount || insideReadableClientDir || nativeDownloadParent) {
                validParentDir = cursor;
                validParentStat = st;
                break;
              }
            }
            const next = dirname(cursor);
            if (next === cursor) break;
            cursor = next;
          }
        }
        if (validParentDir && validParentStat) {
          const pDev = Number(validParentStat.dev);
          const parentWritable = await access(validParentDir, fsConstants.W_OK).then(() => true, () => false);
          let hardlinkStatus: DirectoryCheck['hardlinkStatus'] = 'unknown';
          if (existingRoots.length > 0) {
            hardlinkStatus = existingRoots.every((r) => r.dev === pDev) ? 'same-filesystem' : 'different-filesystem';
          }
          directories.push({
            remotePath,
            localPath,
            mapped,
            status: 'readable',
            writable: parentWritable,
            hardlinkStatus,
          });
          diagnostics.push({
            code: 'download-dir-subdir-pending',
            severity: 'info',
            title: `${clientRow.name} subfolder ${localPath} doesn’t exist yet`,
            detail: `Parent folder ${validParentDir} is readable${parentWritable ? ' & writable' : ' (read-only)'} by Muse (${hardlinkStatus === 'same-filesystem' ? 'hardlink-ready' : hardlinkStatus === 'different-filesystem' ? 'different filesystem from library' : 'mounted'}). ${clientRow.name} will create ${localPath} on its first download.`,
          });
          continue;
        }
        directories.push({
          remotePath,
          localPath,
          mapped,
          status: 'unreadable',
          errorCode: errorCode ?? 'ENOENT',
          hardlinkStatus: 'unknown',
          ...(suggested ? { suggestedMapping: suggested } : {}),
        });
        diagnostics.push({
          code: 'download-dir-unreadable',
          severity: 'error',
          title: `Muse cannot see ${clientRow.name}’s download folder`,
          detail: `${clientRow.name} saves downloads to ${remotePath}${mapped ? ` (mapped to ${localPath})` : ''}, which doesn’t exist from Muse’s perspective.`
            + (suggested ? ` Muse found a matching folder at ${suggested.local}.` : ''),
          suggestion: suggested
            ? `Add a path mapping from ${suggested.remote} → ${suggested.local}.`
            : inContainer
              ? `Mount ${clientRow.name}’s download volume into the Muse container and add a Path Mapping in Settings → Download clients → Folder names.`
              : `Check that ${remotePath} exists and is mounted on this machine, or add a Path Mapping in Settings → Download clients → Folder names.`,
        });
      }
      continue;
    }

    // Readable directory: check write permission, library folder overlap, and cross-filesystem hardlinks.
    const writable = await access(localPath, fsConstants.W_OK).then(() => true, () => false);
    if (!writable) {
      diagnostics.push({
        code: 'download-dir-readonly',
        severity: 'warning',
        title: `Muse has read-only access to ${clientRow.name}’s download folder`,
        detail: `Muse can read ${localPath}, but cannot write to it. Importing works, but removing completed downloads, deleting failed files, or unpacking archives into this folder will fail.`,
        suggestion: inContainer
          ? 'Mount the download volume read-write (remove :ro) and verify PUID/PGID/UMASK match your download client.'
          : 'Grant the Muse user write permission on this download directory.',
      });
    }
    const resolvedLocal = resolvePath(localPath);
    const overlap = rootStats.find((r) => isPathInside(r.path, resolvedLocal) || isPathInside(resolvedLocal, r.path));
    let overlappingMapping: DirectoryCheck['overlappingMapping'];
    if (overlap) {
      if (matchedMapping) {
        const withoutBad = mappings.filter((m) => m.id !== matchedMapping.id);
        const fallbackPath = mapPath(withoutBad, clientRow.id, remotePath);
        const fallbackResolved = resolvePath(fallbackPath);
        const fallbackOverlaps = rootStats.some((r) => isPathInside(r.path, fallbackResolved) || isPathInside(fallbackResolved, r.path));
        let fallbackLocal: string | undefined;
        if (!fallbackOverlaps) {
          const fallbackOk = await access(fallbackPath, fsConstants.R_OK)
            .then(() => stat(fallbackPath).then((s) => s.isDirectory()), () => false);
          if (fallbackOk) {
            fallbackLocal = fallbackPath;
          } else {
            const parent = dirname(fallbackPath);
            const parentOk = parent && parent !== '/' && parent !== fallbackPath
              ? await access(parent, fsConstants.R_OK).then(() => stat(parent).then((s) => s.isDirectory()), () => false)
              : false;
            if (parentOk) fallbackLocal = fallbackPath;
          }
        }
        overlappingMapping = {
          id: matchedMapping.id,
          remote: matchedMapping.remote,
          local: matchedMapping.local,
          ...(fallbackLocal ? { fallbackLocal } : {}),
        };
      }
      diagnostics.push({
        code: 'download-dir-inside-library',
        severity: 'error',
        title: overlappingMapping
          ? `Bad path mapping sends ${clientRow.name} downloads into a library folder`
          : `${clientRow.name}’s download folder overlaps a library root folder`,
        detail: overlappingMapping
          ? `Path mapping ${overlappingMapping.remote} → ${overlappingMapping.local} maps ${remotePath} to ${localPath}, which overlaps library folder ${overlap.path} (${overlap.kind}).`
          : `${localPath} overlaps library folder ${overlap.path} (${overlap.kind}). Downloading directly into a library folder causes media servers to scan incomplete files and breaks clean imports.`,
        suggestion: overlappingMapping
          ? `Remove the path mapping ${overlappingMapping.remote} → ${overlappingMapping.local}${overlappingMapping.fallbackLocal ? ` so ${remotePath} resolves to ${overlappingMapping.fallbackLocal}` : ''}.`
          : 'Keep downloads in a separate folder (e.g. /data/downloads) alongside your library folders (e.g. /data/media).',
      });
    }

    const isUsenetClient = ['sabnzbd', 'nzbget'].includes(clientRow.implementation.toLowerCase());
    let hardlinkStatus: DirectoryCheck['hardlinkStatus'] = 'unknown';
    if (dev !== null && existingRoots.length > 0) {
      const diffRoots = existingRoots.filter((r) => r.dev !== dev);
      if (diffRoots.length === 0) {
        hardlinkStatus = 'same-filesystem';
      } else {
        hardlinkStatus = 'different-filesystem';
        // Usenet imports move files (and delete the source) rather than seeding/hardlinking,
        // so cross-filesystem warnings only apply to torrents — unless Hardlink-only mode is enabled,
        // which can still fail on Keep/non-move Usenet imports.
        if (!isUsenetClient || hardlinkOnly) {
          diagnostics.push({
            code: 'download-dir-cross-fs',
            severity: hardlinkOnly ? 'error' : 'warning',
            title: hardlinkOnly
              ? `Hardlink-only mode will fail for ${clientRow.name}`
              : `${clientRow.name} downloads are on a different filesystem from your library`,
            detail: `${localPath} is on a different drive/mount than ${diffRoots.map((r) => r.path).join(', ')}. `
              + (hardlinkOnly
                ? (isUsenetClient
                  ? 'Keep/non-move imports will fail while Hardlink-only mode is enabled.'
                  : 'Imports will fail while Hardlink-only mode is enabled.')
                : 'Imports will copy files instead of hardlinking, doubling disk usage while seeding.'),
            suggestion: inContainer
              ? 'Mount one shared parent volume (e.g. /data) into both Muse and the download client containers.'
              : 'Put your download folder and library folders on the same drive/volume for instant hardlinks.',
          });
        }
      }
    }

    directories.push({
      remotePath,
      localPath,
      mapped,
      status: 'readable',
      writable,
      hardlinkStatus,
      ...(overlap ? { insideLibraryRoot: overlap.path } : {}),
      ...(overlappingMapping ? { overlappingMapping } : {}),
    });
  }

  return { directories, diagnostics };
}

/** Deeply inspects one download client: connectivity, client config hazards, and local download directory visibility. */
export async function auditDownloadClient(
  db: pg.Pool,
  row: IntegrationRow,
  f?: typeof fetch,
  opts: { autoHeal?: boolean; extraBases?: string[] } = {},
): Promise<DownloadClientHealthReport> {
  const cli = clientFor(row, f);
  const t0 = Date.now();
  const configuredCats = allClientCategories(row);
  const perMediaCats = clientCategories(row);
  const base: DownloadClientHealthReport = {
    id: row.id,
    name: row.name,
    implementation: row.implementation,
    protocol: cli.protocol,
    enabled: row.enabled,
    category: row.category ?? null,
    categories: perMediaCats,
    availableCategories: [],
    categoryDirs: {},
    reachable: false,
    version: null,
    apiVersion: null,
    latencyMs: 0,
    error: null,
    paused: false,
    freeSpaceBytes: null,
    defaultDownloadDir: null,
    categoryDownloadDir: null,
    incompleteDownloadDir: null,
    incompleteDirCheck: null,
    directories: [],
    diagnostics: [],
  };

  if (!row.enabled) {
    return base;
  }

  let info: ClientInfo | undefined;
  try {
    if (cli.inspect) {
      info = await cli.inspect(configuredCats.length > 1 ? configuredCats : configuredCats[0]);
      base.reachable = true;
      base.version = info.version ?? null;
      base.apiVersion = info.apiVersion ?? null;
      base.paused = Boolean(info.paused);
      base.freeSpaceBytes = info.freeSpaceBytes ?? null;
      base.defaultDownloadDir = info.defaultDownloadDir ?? null;
      base.categoryDownloadDir = info.categoryDownloadDir ?? null;
      base.incompleteDownloadDir = info.incompleteDownloadDir ?? null;
      base.availableCategories = info.categories ?? [];
      base.categoryDirs = info.categoryDirs ?? {};
      base.diagnostics.push(...info.diagnostics);
    } else {
      const r = await cli.test(configuredCats[0]);
      if (!r.ok) {
        base.error = r.error;
        base.diagnostics.push({
          code: 'client-unreachable',
          severity: 'error',
          title: `Can’t reach ${row.name}`,
          detail: r.error,
        });
        base.latencyMs = Math.max(1, Date.now() - t0);
        return base;
      }
      base.reachable = true;
      base.version = r.version ?? null;
      if (r.warnings?.length) base.diagnostics.push(...r.warnings);
    }
  } catch (err) {
    base.error = err instanceof Error ? err.message : String(err);
    base.diagnostics.push({
      code: 'client-unreachable',
      severity: 'error',
      title: `Can’t reach ${row.name}`,
      detail: base.error,
      suggestion: 'Check that the client is running, the URL and port are reachable from Muse, and credentials/API keys are valid.',
    });
    base.latencyMs = Math.max(1, Date.now() - t0);
    return base;
  }

  base.latencyMs = Math.max(1, Date.now() - t0);

  if (info?.downloadDirs.length) {
    const preDirDiagCount = base.diagnostics.length;
    let dirCheck = await checkClientDirectories(db, row, info.downloadDirs);
    const hasUnreadable = dirCheck.directories.some((d) => d.status === 'unreadable');
    const hasPending = dirCheck.diagnostics.some((d) => d.code === 'download-dir-subdir-pending');
    if (hasUnreadable || hasPending) {
      const liveItems = await cli.list().catch(() => []);
      // Prefer completed/seeding items first so finished folders on disk are checked before transient queue items.
      const sortedItems = [...liveItems].sort((a, b) => {
        const rank = (s: string) => (s === 'completed' || s === 'seeding' ? 0 : s === 'downloading' ? 1 : 2);
        return rank(a.state) - rank(b.state);
      });
      const samples: DownloadItemPathSample[] = [];
      for (const item of sortedItems) {
        const remote = downloadRemotePath(item);
        if (!remote) continue;
        samples.push({ remotePath: remote, name: item.name, sizeBytes: item.sizeBytes });
      }
      const discovered = await discoverClientPathMapping(db, row.id, samples, {
        remoteDirs: info.downloadDirs,
        extraBases: opts.extraBases,
      });
      if (discovered) {
        if (opts.autoHeal && row.id && !discovered.ambiguous) {
          const healed = await applySelfHealedPathMapping(db, {
            clientId: row.id,
            clientName: row.name,
            discovered,
            resolveClientDir: false,
          });
          base.autoHealedMapping = healed;
          dirCheck = await checkClientDirectories(db, row, info.downloadDirs);
          if (!dirCheck.directories.some((d) => d.status !== 'readable' || Boolean(d.insideLibraryRoot))) {
            await resolveAttention(db, `client-dir:${row.id}`).catch(() => undefined);
          }
          dirCheck.diagnostics.unshift({
            code: 'download-dir-auto-mapped',
            severity: 'info',
            title: `Auto-mapped ${row.name}’s download folder`,
            detail: discovered.confidence === 'direct-path-override'
              ? `Muse mapped ${healed.mapping.remote} → ${healed.mapping.local} for ${row.name} (verified directly on disk, overriding a conflicting global mapping).`
              : `Muse matched ${discovered.matchedFiles} ${discovered.matchedFiles === 1 ? 'download' : 'downloads'} on disk and mapped ${healed.mapping.remote} → ${healed.mapping.local} for ${row.name}.`,
            suggestion: 'Review or remove this mapping anytime in Settings → Download clients → Folder names.',
          });
        } else if (hasUnreadable) {
          if (discovered.ambiguous) {
            for (const d of dirCheck.directories) {
              if (d.status === 'unreadable') delete d.suggestedMapping;
            }
            for (const diag of dirCheck.diagnostics) {
              if (diag.code === 'download-dir-unreadable') {
                diag.detail = `${diag.detail} Muse found matching downloads in multiple local folders (including ${discovered.local}), so it did not auto-map a folder automatically.`;
                diag.suggestion = `Choose the exact folder for ${row.name} manually in Settings → Download clients → Folder names.`;
              }
            }
          } else {
            for (const d of dirCheck.directories) {
              if (d.status === 'unreadable') {
                d.suggestedMapping = { remote: discovered.remote, local: discovered.local };
              }
            }
            for (const diag of dirCheck.diagnostics) {
              if (diag.code === 'download-dir-unreadable') {
                const proof = discovered.confidence === 'direct-path-override'
                  ? `Muse can read ${discovered.local} directly (a global path mapping is rewriting it).`
                  : `Muse matched ${discovered.matchedFiles} ${discovered.matchedFiles === 1 ? 'download' : 'downloads'} from ${row.name} under ${discovered.local}.`;
                diag.detail = `${diag.detail} ${proof}`;
                diag.suggestion = `Map ${discovered.remote} → ${discovered.local} for ${row.name}.`;
              }
            }
          }
        }
      }
    }
    base.directories = dirCheck.directories;
    base.diagnostics.splice(preDirDiagCount, base.diagnostics.length - preDirDiagCount, ...dirCheck.diagnostics);
  }

  // Audit temporary / incomplete download directory separately (clients almost always use a separate temp dir).
  if (info?.incompleteDownloadDir?.trim()) {
    const remoteInc = info.incompleteDownloadDir.trim();
    const [mappings, rootsRes] = await Promise.all([
      pathMappings(db),
      db.query<{ path: string; kind: string }>(`select path, kind from root_folder order by path`),
    ]);
    const localInc = mapPath(mappings, row.id, remoteInc);
    const mapped = localInc !== remoteInc;
    const incStat = await stat(localInc).catch(() => null);
    const visibleInMuse = Boolean(incStat?.isDirectory());
    const readable = visibleInMuse && await access(localInc, fsConstants.R_OK).then(() => true, () => false);
    const writable = visibleInMuse && await access(localInc, fsConstants.W_OK).then(() => true, () => false);
    const resolvedInc = visibleInMuse ? resolvePath(localInc) : null;
    const overlap = resolvedInc
      ? rootsRes.rows.find((r) => isPathInside(r.path, resolvedInc) || isPathInside(resolvedInc, r.path))
      : undefined;

    let sameFsAsComplete: boolean | null = null;
    if (incStat?.isDirectory()) {
      const firstReadableComplete = base.directories.find((d) => d.status === 'readable');
      if (firstReadableComplete) {
        const compStat = await stat(firstReadableComplete.localPath).catch(() => null);
        if (compStat) sameFsAsComplete = Number(compStat.dev) === Number(incStat.dev);
      }
    }

    base.incompleteDirCheck = {
      remotePath: remoteInc,
      localPath: localInc,
      mapped,
      visibleInMuse,
      readable,
      writable,
      sameFsAsComplete,
      ...(overlap ? { insideLibraryRoot: overlap.path } : {}),
    };

    if (overlap) {
      base.diagnostics.push({
        code: 'incomplete-dir-inside-library',
        severity: 'error',
        title: `${row.name}’s temporary/incomplete folder overlaps a library root`,
        detail: `In-progress downloads in ${localInc} overlap ${overlap.path}. Media servers will scan broken partial files while downloading.`,
        suggestion: 'Move the client’s temporary/incomplete folder outside your media library folders.',
      });
    } else if (sameFsAsComplete === false) {
      base.diagnostics.push({
        code: 'incomplete-dir-cross-fs',
        severity: 'info',
        title: `${row.name}’s temporary and completed download folders are on different volumes`,
        detail: `Incomplete folder ${localInc} is on a different filesystem from completed downloads, so finished downloads must be copied instead of moved instantly.`,
        suggestion: 'Place incomplete and completed folders on the same volume (or keep temp on fast NVMe cache intentionally for Usenet unpacking).',
      });
    }
  }

  const cliOpts = clientOptions(row);
  if (row.implementation.toLowerCase() === 'rtorrent' && cliOpts.removeCompleted) {
    base.diagnostics.push({
      code: 'rtorrent-remove-completed-local-delete',
      severity: 'info',
      title: '“Remove completed” on rTorrent: Muse deletes the files itself',
      detail: 'rTorrent’s XML-RPC API removes the torrent entry but cannot delete payload data. When Muse removes a torrent with its data, it deletes the torrent’s content folder itself when a remote path mapping covers it. Data another torrent uses, or that could reach a library folder, is always kept, and an erase hook is not told to delete it. Add a path mapping for rTorrent’s download folder, even when both sides use the same path. Without one, Muse flags the torrent d.custom5=1 so an erase hook (ruTorrent’s erasedata plugin, or event.download.erased in .rtorrent.rc) can clean up.',
    });
  }

  return base;
}

const sanitizeError = (msg: string) =>
  msg
    .replace(/([?&])(X-Plex-Token|api_key|token|t|s|p)=[^&\s]+/gi, '$1$2=[redacted]')
    .replace(/\b(X-Plex-Token|api_key)=[^&\s]+/gi, '$1=[redacted]');

/** Proactively audits a connected Plex, Jellyfin, Emby, or Subsonic media server for hazards & misconfigurations. */
export async function auditMediaServer(
  db: pg.Pool,
  row: ServerRow,
  roots: { path: string; kind: string }[],
  f?: typeof fetch,
): Promise<MediaServerHealthReport> {
  const t0 = Date.now();
  const report: MediaServerHealthReport = {
    id: row.id,
    name: row.name,
    kind: row.kind,
    reachable: false,
    version: null,
    latencyMs: 0,
    error: null,
    updateAvailable: false,
    hasPendingRestart: false,
    uncoveredRoots: [],
    diagnostics: [],
  };

  const checkRoots = (locations: string[], hostedKinds: Set<string>) => {
    if (!locations.length || !roots.length) return;
    const maps = row.settings.folders ?? [];
    for (const r of roots) {
      if (hostedKinds.size > 0 && !hostedKinds.has(r.kind)) continue;
      if (!folderFor(toServerPath(r.path, maps), locations)) report.uncoveredRoots.push(r.path);
    }
    if (report.uncoveredRoots.length > 0) {
      report.diagnostics.push({
        code: 'media-server-uncovered-roots',
        severity: 'warning',
        title: `${row.name} doesn’t cover ${report.uncoveredRoots.length} library root folder${report.uncoveredRoots.length === 1 ? '' : 's'}`,
        detail: `No library on ${row.name} maps to ${report.uncoveredRoots.join(', ')}. Partial scans after imports will fall back to full library scans.`,
        suggestion: 'Add the folder to a library on your media server, or configure a Folder Mapping in Settings → Plex and Jellyfin.',
      });
    }
  };

  try {
    if (row.kind === 'plex') {
      const { id, prefs, sections, update } = await withPlex(db, row, f, async (plex) => {
        const [id, prefs, sections, update] = await Promise.all([
          plex.identity(),
          plex.prefs().catch(() => ({} as Record<string, string | number | boolean>)),
          plex.sections().catch(() => []),
          plex.checkUpdate().catch(() => ({ updateAvailable: false, version: undefined as string | undefined })),
        ]);
        return { id, prefs, sections, update };
      });
      report.reachable = true;
      report.version = id.version ?? null;
      report.updateAvailable = Boolean(update.updateAvailable);

      if (prefs.autoEmptyTrash === true || prefs.autoEmptyTrash === 1) {
        report.diagnostics.push({
          code: 'plex-auto-empty-trash',
          severity: 'warning',
          title: `“Empty trash automatically” is enabled on ${row.name}`,
          detail: 'If a drive or NAS share briefly disconnects during a scan, Plex will immediately purge metadata, custom posters, collections, and watch dates.',
          suggestion: 'Turn off “Empty trash automatically after every scan” in Plex Settings → Library.',
        });
      }

      const [{ rows: [swTranscode] }, { rows: [relayed] }] = await Promise.all([
        db.query<{ n: number }>(
          `select count(distinct session)::int as n from play_event
           where server_id = $1 and at > now() - interval '30 days'
             and decision = 'transcode' and stream->>'videoDecision' = 'transcode'
             and coalesce(stream->>'transcodeHw', 'false') <> 'true'`,
          [row.id],
        ).catch(() => ({ rows: [{ n: 0 }] })),
        db.query<{ yes: boolean }>(
          `select exists(
             select 1 from play_event
             where server_id = $1 and at > now() - interval '7 days'
               and stream->>'relayed' = 'true'
           ) as yes`,
          [row.id],
        ).catch(() => ({ rows: [{ yes: false }] })),
      ]);

      if (prefs.HardwareAcceleratedCodecs === false || prefs.HardwareAcceleratedCodecs === 0) {
        const recentSw = (swTranscode?.n ?? 0) > 0;
        report.diagnostics.push({
          code: 'plex-hw-transcode-disabled',
          severity: recentSw ? 'warning' : 'info',
          title: `Hardware-accelerated transcoding is disabled on ${row.name}`,
          detail: recentSw
            ? `${row.name} performed ${swTranscode!.n} software video transcode session${swTranscode!.n === 1 ? '' : 's'} in the last 30 days.`
            : 'Video transcodes will run on CPU instead of GPU/QuickSync.',
          suggestion: 'Enable “Use hardware acceleration when available” in Plex Settings → Transcoder (requires Plex Pass).',
        });
      }

      if (relayed?.yes) {
        report.diagnostics.push({
          code: 'plex-relay-active',
          severity: 'warning',
          title: `${row.name} recently served streams over Plex Relay`,
          detail: 'Plex Relay caps remote playback to 1–2 Mbps and forces heavy transcoding.',
          suggestion: 'Check port forwarding (TCP 32400) and Plex Settings → Remote Access.',
        });
      }

      if (update.updateAvailable) {
        report.diagnostics.push({
          code: 'plex-update-available',
          severity: 'info',
          title: `Plex Media Server update available for ${row.name}`,
          detail: update.version ? `Version ${update.version} is available (currently running ${report.version ?? 'unknown'}).` : 'A newer Plex Media Server release is available.',
        });
      }

      const hostedKinds = new Set<string>();
      for (const s of sections) {
        if (s.type === 'movie') hostedKinds.add('movie');
        else if (s.type === 'show') hostedKinds.add('series');
        else if (s.type === 'artist') hostedKinds.add('music');
      }
      checkRoots(sections.flatMap((s) => s.locations), hostedKinds);
    } else if (row.kind === 'jellyfin' || row.kind === 'emby') {
      const jf = connect(row, f) as JellyfinServer;
      const [health, libs, encoding] = await Promise.all([
        jf.systemHealth(),
        jf.libraries().catch(() => []),
        jf.encodingConfig().catch(() => null),
      ]);
      report.reachable = true;
      report.version = health.version || null;
      report.updateAvailable = health.hasUpdateAvailable;
      report.hasPendingRestart = health.hasPendingRestart;

      if (health.hasPendingRestart) {
        report.diagnostics.push({
          code: 'jf-pending-restart',
          severity: 'warning',
          title: `${row.name} has a pending restart`,
          detail: 'Plugin updates or configuration changes will not take effect until the server is restarted.',
          suggestion: `Restart ${row.name} from its admin dashboard.`,
        });
      }

      if (health.hasUpdateAvailable) {
        report.diagnostics.push({
          code: 'jf-update-available',
          severity: 'info',
          title: `Server update available for ${row.name}`,
          detail: `Currently running ${report.version ?? 'unknown'}; a newer release is available.`,
        });
      }

      const failedTasks = health.tasks.filter((t) => t.lastStatus === 'Failed');
      if (failedTasks.length > 0) {
        report.diagnostics.push({
          code: 'jf-failed-tasks',
          severity: 'warning',
          title: `${failedTasks.length} scheduled task${failedTasks.length === 1 ? '' : 's'} failed on ${row.name}`,
          detail: `Failed: ${failedTasks.slice(0, 5).map((t) => t.name).join(', ')}.`,
          suggestion: `Check ${row.name} → Dashboard → Scheduled Tasks for error details.`,
        });
      }

      const hwDisabled = row.kind === 'emby'
        ? (encoding?.hardwareAccelerationMode !== undefined
          ? encoding.hardwareAccelerationMode === 0
          : encoding?.hardwareAccelerationType?.toLowerCase() === 'none')
        : encoding?.hardwareAccelerationType?.toLowerCase() === 'none';

      if (hwDisabled) {
        const { rows: [swTranscode] } = await db.query<{ n: number }>(
          `select count(distinct session)::int as n from play_event
           where server_id = $1 and at > now() - interval '30 days'
             and decision = 'transcode' and stream->>'videoDecision' = 'transcode'
             and coalesce(stream->>'transcodeHw', 'false') <> 'true'`,
          [row.id],
        ).catch(() => ({ rows: [{ n: 0 }] }));
        const recentSw = (swTranscode?.n ?? 0) > 0;
        report.diagnostics.push({
          code: 'jf-hw-transcode-disabled',
          severity: recentSw ? 'warning' : 'info',
          title: `Hardware acceleration is disabled on ${row.name}`,
          detail: recentSw
            ? `${row.name} performed ${swTranscode!.n} software video transcode session${swTranscode!.n === 1 ? '' : 's'} in the last 30 days with hardware acceleration disabled.`
            : 'Transcoding is currently configured for software CPU encoding only.',
          suggestion: `Configure VAAPI, QSV, NVENC, or VideoToolbox in ${row.name} → Dashboard → Playback → Transcoding.`,
        });
      }

      const hostedKinds = new Set<string>();
      for (const l of libs) {
        const t = (l.collectionType ?? '').toLowerCase();
        if (t === 'movies') hostedKinds.add('movie');
        else if (t === 'tvshows') hostedKinds.add('series');
        else if (t === 'music') hostedKinds.add('music');
      }
      checkRoots(libs.flatMap((l) => l.locations), hostedKinds);
    } else {
      const sub = connect(row, f) as SubsonicServer;
      const ping = await sub.ping();
      report.reachable = true;
      report.version = ping.version || null;
    }
  } catch (err) {
    report.error = sanitizeError(err instanceof Error ? err.message : String(err));
    report.diagnostics.push({
      code: 'media-server-unreachable',
      severity: 'error',
      title: `Can’t reach ${row.name}`,
      detail: report.error,
      suggestion: 'Check that the media server is running, reachable from MUSE, and its token/API key is still valid.',
    });
  }

  report.latencyMs = Math.max(1, Date.now() - t0);
  return report;
}

/** Runs a comprehensive health audit across all download clients, download directories, indexers, media servers, and Prowlarr sync. */
export async function auditIntegrations(
  db: pg.Pool,
  opts: { fetch?: typeof fetch; updateAttention?: boolean; autoHeal?: boolean } = {},
): Promise<IntegrationHealthReport> {
  const autoHeal = opts.autoHeal ?? Boolean(opts.updateAttention);
  const [clientRowsRes, indexerRowsRes, mediaServerRowsRes, rootRowsRes, healthRows, prowlarrCfg] = await Promise.all([
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client order by name`),
    db.query<{
      id: string;
      name: string;
      implementation: string;
      settings: Record<string, unknown>;
      enabled: boolean;
      disabled_until: Date | null;
      last_error: string | null;
    }>(`select id, name, implementation, settings, enabled, disabled_until, last_error from indexer order by priority, name`),
    db.query<ServerRow>(`select id, kind, name, settings from media_server order by name`),
    db.query<{ path: string; kind: string }>(`select path, kind from root_folder order by path`),
    listIndexerHealth(db),
    getProwlarrSyncConfig(db),
  ]);

  const [clients, mediaServers] = await Promise.all([
    Promise.all(clientRowsRes.rows.map((row) => auditDownloadClient(db, row, opts.fetch, { autoHeal }))),
    Promise.all(mediaServerRowsRes.rows.map((row) => auditMediaServer(db, row, rootRowsRes.rows, opts.fetch))),
  ]);

  const healthById = new Map(healthRows.map((h) => [h.indexerId, h]));
  const now = Date.now();
  const indexers: IndexerAuditItem[] = indexerRowsRes.rows.map((r) => {
    const h = healthById.get(r.id);
    const impl = r.implementation.toLowerCase();
    const protocol: IndexerAuditItem['protocol'] = impl === 'newznab' ? 'usenet' : impl === 'slskd' ? 'soulseek' : 'torrent';
    const disabledByBackoff = Boolean(r.enabled && r.disabled_until && r.disabled_until.getTime() > now);
    const status: IndexerAuditItem['status'] = !r.enabled
      ? 'disabled'
      : h?.status === 'budget-exceeded'
        ? 'budget-exceeded'
        : h?.status === 'cooldown' || disabledByBackoff
          ? 'cooldown'
          : (h?.consecutiveFailures ?? 0) > 0 && (h?.lastError || r.last_error)
            ? 'failing'
            : 'healthy';

    const diagnostics: ClientDiagnostic[] = [];
    const url = typeof r.settings?.url === 'string' ? r.settings.url : '';
    if (r.enabled && url && isJackettAllUrl(url)) {
      diagnostics.push({
        code: 'jackett-all-endpoint',
        severity: 'warning',
        title: `${r.name} uses Jackett’s /all aggregate endpoint`,
        detail: 'Using Jackett’s /all feed slows searches when any single tracker is down and prevents per-indexer Hit-and-Run rules, categories, and cooldowns.',
        suggestion: 'Replace it using “Bring them in from Jackett” to import each tracker individually.',
      });
    }
    if (status === 'cooldown') {
      const errMsg = h?.lastError ?? r.last_error ?? 'Repeated errors';
      diagnostics.push({
        code: 'indexer-cooldown',
        severity: 'warning',
        title: `${r.name} is temporarily cooling down`,
        detail: errMsg,
        suggestion: 'Check API key / tracker status, or click Reset health once resolved.',
      });
    } else if (status === 'budget-exceeded') {
      diagnostics.push({
        code: 'indexer-budget',
        severity: 'warning',
        title: `${r.name} reached its daily API or grab budget`,
        detail: `API: ${h?.requestsToday ?? 0}/${h?.dailyApiLimit || '∞'} · Grabs: ${h?.grabsToday ?? 0}/${h?.dailyGrabLimit || '∞'} (resets at 00:00 UTC).`,
      });
    }

    return {
      id: r.id,
      name: r.name,
      implementation: r.implementation,
      protocol,
      enabled: r.enabled,
      status,
      requestsToday: h?.requestsToday ?? 0,
      dailyApiLimit: h?.dailyApiLimit ?? 0,
      grabsToday: h?.grabsToday ?? 0,
      dailyGrabLimit: h?.dailyGrabLimit ?? 0,
      consecutiveFailures: h?.consecutiveFailures ?? 0,
      avgLatencyMs: h?.avgLatencyMs ?? 0,
      lastError: h?.lastError ?? r.last_error ?? null,
      cooldownUntil: h?.cooldownUntil ?? (disabledByBackoff && r.disabled_until ? r.disabled_until.toISOString() : null),
      lastSuccessAt: h?.lastSuccessAt ?? null,
      diagnostics,
    };
  });

  // Prowlarr live sync health check (if configured).
  const prowlarr: IntegrationHealthReport['prowlarr'] = {
    configured: Boolean(prowlarrCfg.url && prowlarrCfg.apiKey),
    diagnostics: [],
  };
  if (prowlarr.configured && prowlarrCfg.apiKey) {
    try {
      const insp = await prowlarrInspect({ url: prowlarrCfg.url, apiKey: prowlarrCfg.apiKey, fetch: opts.fetch });
      prowlarr.reachable = true;
      prowlarr.version = insp.version ?? null;
      prowlarr.failingCount = insp.failingCount;
      prowlarr.diagnostics.push(...insp.healthWarnings);
      if (insp.failingCount > 0) {
        prowlarr.diagnostics.push({
          code: 'prowlarr-failing-indexers',
          severity: 'warning',
          title: `${insp.failingCount} Prowlarr indexer${insp.failingCount === 1 ? ' is' : 's are'} temporarily disabled due to failures`,
          detail: 'Prowlarr has backed off one or more indexers after repeated errors.',
          suggestion: 'Open Prowlarr → Indexers to inspect the failing tracker(s).',
        });
      }
    } catch (err) {
      prowlarr.reachable = false;
      prowlarr.diagnostics.push({
        code: 'prowlarr-unreachable',
        severity: 'warning',
        title: 'Can’t reach configured Prowlarr instance',
        detail: err instanceof Error ? err.message : String(err),
        suggestion: 'Verify your Prowlarr URL and API key in Settings → Indexers → Prowlarr live sync.',
      });
    }
  }

  // Global protocol-coverage diagnostics.
  const globalDiagnostics: ClientDiagnostic[] = [];
  const enabledClients = clients.filter((c) => c.enabled);
  const enabledIndexers = indexers.filter((i) => i.enabled);
  const hasClientProto = (p: string) => enabledClients.some((c) => c.protocol === p);
  const hasIndexerProto = (p: string) => enabledIndexers.some((i) => i.protocol === p);

  if (hasIndexerProto('torrent') && !hasClientProto('torrent')) {
    globalDiagnostics.push({
      code: 'missing-torrent-client',
      severity: 'warning',
      title: 'Torrent indexers are enabled, but no torrent download client is connected',
      detail: 'Muse can search torrent releases, but cannot grab them without a torrent client (qBittorrent, Transmission, Deluge, or rTorrent).',
      suggestion: 'Add a torrent client in Settings → Download clients.',
    });
  }
  if (hasIndexerProto('usenet') && !hasClientProto('usenet')) {
    globalDiagnostics.push({
      code: 'missing-usenet-client',
      severity: 'warning',
      title: 'Usenet indexers are enabled, but no Usenet download client is connected',
      detail: 'Muse can search NZB releases, but cannot grab them without SABnzbd or NZBGet.',
      suggestion: 'Add SABnzbd or NZBGet in Settings → Download clients.',
    });
  }
  if (hasClientProto('torrent') && !hasIndexerProto('torrent')) {
    globalDiagnostics.push({
      code: 'missing-torrent-indexer',
      severity: 'info',
      title: 'Torrent client connected with no Torznab indexers enabled',
      detail: 'Add a Torznab indexer, Prowlarr, or Jackett so Muse can send torrent releases to your client.',
    });
  }
  if (hasClientProto('usenet') && !hasIndexerProto('usenet')) {
    globalDiagnostics.push({
      code: 'missing-usenet-indexer',
      severity: 'info',
      title: 'Usenet client connected with no Newznab indexers enabled',
      detail: 'Add a Newznab indexer or sync Usenet indexers from Prowlarr.',
    });
  }

  // Security hygiene: nudge the admin to remove /var/run/docker.sock once first-time setup is finished,
  // and auto-resolve the alert as soon as the mount is removed (or replaced with a socket proxy).
  const sockInfo = detectDockerSocketInfo();
  const rawWizard = await getSetting<{ status?: string }>(db, 'onboarding.wizard');
  const wizardFinished = rawWizard?.status === 'completed' || rawWizard?.status === 'skipped';
  const dockerSocketNeedsCleanup = sockInfo.socketMounted && !sockInfo.viaProxy && wizardFinished;
  if (dockerSocketNeedsCleanup) {
    globalDiagnostics.push({
      code: 'docker-socket-cleanup',
      severity: 'info',
      title: 'Setup is complete — you can remove /var/run/docker.sock',
      detail: 'Muse 360 only needs /var/run/docker.sock during first-time auto-setup. Removing it now hardens your container.',
      suggestion: 'Delete `- /var/run/docker.sock:/var/run/docker.sock:ro` from compose.yaml (or your Unraid container template) and restart Muse 360.',
    });
  }

  // Optionally sync Needs Attention alerts so critical issues surface proactively and auto-resolve once fixed!
  if (opts.updateAttention) {
    if (dockerSocketNeedsCleanup) {
      await raise(db, {
        kind: 'security',
        tone: 'info',
        title: 'Setup is complete — remove /var/run/docker.sock from Docker',
        detail: 'Muse 360 only uses /var/run/docker.sock during first-time auto-setup. Remove `- /var/run/docker.sock:/var/run/docker.sock:ro` from compose.yaml or your Unraid template and restart Muse 360 to harden your container.',
        actions: [{ label: 'Dismiss', action: 'dismiss' }],
        dedupeKey: 'docker-socket-cleanup',
      });
    } else {
      await resolveAttention(db, 'docker-socket-cleanup').catch(() => undefined);
    }
    for (const c of clients) {
      if (!c.enabled) {
        await Promise.all([
          resolveAttention(db, `client:${c.id}`).catch(() => undefined),
          resolveAttention(db, `client-config:${c.id}`).catch(() => undefined),
          resolveAttention(db, `client-dir:${c.id}`).catch(() => undefined),
        ]);
        continue;
      }

      if (!c.reachable) {
        await raise(db, {
          kind: 'client-down',
          title: `Can’t reach ${c.name}`,
          cause: c.error, detail: explainFailure(c.error ?? '', c.implementation, c.name),
          actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings?s=clients' } }, { label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `client:${c.id}`,
        });
        continue;
      }
      await resolveAttention(db, `client:${c.id}`).catch(() => undefined);

      const criticalConfig = c.diagnostics.filter((d) => CRITICAL_CLIENT_CONFIG_CODES.has(d.code));
      if (criticalConfig.length > 0) {
        const first = criticalConfig[0]!;
        await raise(db, {
          kind: 'client-config',
          title: `${c.name}: ${first.title}`,
          detail: [first.detail, first.suggestion].filter(Boolean).join(' '),
          actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings?s=clients' } }, { label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `client-config:${c.id}`,
        });
      } else {
        await resolveAttention(db, `client-config:${c.id}`).catch(() => undefined);
      }

      const badDir = c.directories.find((d) => d.status !== 'readable' || Boolean(d.insideLibraryRoot));
      if (badDir) {
        const diag = c.diagnostics.find((d) => d.code.startsWith('download-dir-') && d.severity === 'error')
          ?? c.diagnostics.find((d) => d.code.startsWith('download-dir-'));
        await raise(db, {
          kind: 'path-mismatch',
          title: diag?.title ?? `Muse can’t read ${c.name}’s download folder`,
          detail: [diag?.detail ?? `${badDir.remotePath} → ${badDir.localPath}`, diag?.suggestion].filter(Boolean).join(' '),
          actions: [
            ...(badDir.suggestedMapping
              ? [{ label: `Use ${badDir.suggestedMapping.local} for ${badDir.suggestedMapping.remote}`, action: 'path-mapping-add', payload: { clientId: c.id, ...badDir.suggestedMapping } }]
              : []),
            { label: 'Open settings', action: 'open', payload: { to: '/settings?s=clients' } },
            { label: 'Dismiss', action: 'dismiss' },
          ],
          dedupeKey: `client-dir:${c.id}`,
        });
      } else if (c.directories.length > 0) {
        await resolveAttention(db, `client-dir:${c.id}`).catch(() => undefined);
      }
    }

    for (const ix of indexers) {
      const jackettAll = ix.diagnostics.find((d) => d.code === 'jackett-all-endpoint');
      if (jackettAll) {
        await raise(db, {
          kind: 'indexer-config',
          tone: 'info',
          title: jackettAll.title,
          detail: [jackettAll.detail, jackettAll.suggestion].filter(Boolean).join(' '),
          actions: [{ label: 'Open indexers', action: 'open', payload: { to: '/settings?s=indexers' } }, { label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `jackett-all:${ix.id}`,
        });
      } else {
        await resolveAttention(db, `jackett-all:${ix.id}`).catch(() => undefined);
      }
    }

    for (const ms of mediaServers) {
      if (!ms.reachable) {
        await raise(db, {
          kind: 'media-server-down',
          title: `Can’t reach ${ms.name}`,
          cause: ms.error, detail: explainFailure(ms.error ?? '', ms.kind, ms.name),
          actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings?s=servers' } }, { label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `ms-down:${ms.id}`,
        });
        continue;
      }
      await Promise.all([
        resolveAttention(db, `ms-down:${ms.id}`).catch(() => undefined),
        resolveAttention(db, `ms-health:${ms.id}`).catch(() => undefined),
      ]);

      const criticalMs = ms.diagnostics.filter((d) => CRITICAL_MEDIA_SERVER_CONFIG_CODES.has(d.code));
      if (criticalMs.length > 0) {
        const prioritized = [...criticalMs].sort(
          (a, b) => CRITICAL_MEDIA_SERVER_CONFIG_PRIORITY.indexOf(a.code as typeof CRITICAL_MEDIA_SERVER_CONFIG_PRIORITY[number])
            - CRITICAL_MEDIA_SERVER_CONFIG_PRIORITY.indexOf(b.code as typeof CRITICAL_MEDIA_SERVER_CONFIG_PRIORITY[number]),
        )[0]!;
        await raise(db, {
          kind: 'media-server-config',
          tone: 'info',
          title: prioritized.title,
          detail: [prioritized.detail, prioritized.suggestion].filter(Boolean).join(' '),
          actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings?s=servers' } }, { label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `ms-config:${ms.id}`,
        });
      } else {
        await resolveAttention(db, `ms-config:${ms.id}`).catch(() => undefined);
      }
    }
  }

  // Tally severities across everything.
  const allDiagnostics: ClientDiagnostic[] = [
    ...clients.flatMap((c) => c.diagnostics),
    ...indexers.flatMap((i) => i.diagnostics),
    ...mediaServers.flatMap((m) => m.diagnostics),
    ...prowlarr.diagnostics,
    ...globalDiagnostics,
  ];
  const countSeverity = (sev: DiagnosticSeverity) => allDiagnostics.filter((d) => d.severity === sev).length;
  const errors = countSeverity('error');
  const warnings = countSeverity('warning');
  const infos = countSeverity('info');

  return {
    checkedAt: new Date().toISOString(),
    summary: {
      status: errors > 0 ? 'error' : warnings > 0 ? 'warning' : 'healthy',
      errors,
      warnings,
      infos,
      clientsReachable: enabledClients.filter((c) => c.reachable).length,
      clientsTotal: enabledClients.length,
      indexersHealthy: enabledIndexers.filter((i) => i.status === 'healthy').length,
      indexersTotal: enabledIndexers.length,
      mediaServersReachable: mediaServers.filter((m) => m.reachable).length,
      mediaServersTotal: mediaServers.length,
    },
    clients,
    indexers,
    mediaServers,
    prowlarr,
    globalDiagnostics,
  };
}

export function integrationHealthRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: typeof fetch }) {
  app.get('/api/system/integrations/health', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can inspect integration health' });
    return auditIntegrations(db, { fetch: f, updateAttention: false });
  });

  app.post('/api/system/integrations/health/run', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run integration health checks' });
    return auditIntegrations(db, { fetch: f, updateAttention: true });
  });
}
