// Proactive Integration Health & Configuration Audit Engine:
// Inspects every download client (auto-remove hazards, missing categories, paused queues, low space),
// verifies Muse can read each client's actual download directories (and suggests path mappings + checks hardlinks),
// unifies indexer health/budgets/Jackett /all/ checks, and syncs Needs Attention alerts automatically.
import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import {
  isJackettAllUrl,
  prowlarrInspect,
  type ClientDiagnostic,
  type ClientInfo,
  type DiagnosticSeverity,
} from '@muse/acquire';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { clientFor, clientOptions, guessMapping, mapPath, pathMappings, type IntegrationRow } from './acquire.ts';
import { can } from './auth.ts';
import { listIndexerHealth } from './indexer-health.ts';
import { getProwlarrSyncConfig } from './indexer-ops.ts';
import { getSetting, raise, resolve as resolveAttention } from './jobs.ts';
import { isPathInside, isRunningInContainer } from './paths.ts';

export type DirectoryCheck = {
  remotePath: string;
  localPath: string;
  mapped: boolean;
  status: 'readable' | 'unreadable' | 'permission-denied' | 'not-a-directory';
  errorCode?: string;
  hardlinkStatus: 'same-filesystem' | 'different-filesystem' | 'unknown';
  insideLibraryRoot?: string;
  suggestedMapping?: { remote: string; local: string };
};

export type DownloadClientHealthReport = {
  id: string;
  name: string;
  implementation: string;
  protocol: string;
  enabled: boolean;
  category: string | null;
  reachable: boolean;
  version: string | null;
  apiVersion: string | null;
  latencyMs: number;
  error: string | null;
  paused: boolean;
  freeSpaceBytes: number | null;
  defaultDownloadDir: string | null;
  categoryDownloadDir: string | null;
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
  };
  clients: DownloadClientHealthReport[];
  indexers: IndexerAuditItem[];
  prowlarr: {
    configured: boolean;
    reachable?: boolean;
    version?: string | null;
    failingCount?: number;
    diagnostics: ClientDiagnostic[];
  };
  globalDiagnostics: ClientDiagnostic[];
};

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

  const [mappings, rootsRes, hardlinkOnly] = await Promise.all([
    pathMappings(db),
    db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder order by path`),
    getSetting<boolean>(db, 'hardlinkOnly'),
  ]);

  const rootStats = await Promise.all(
    rootsRes.rows.map(async (r) => {
      const st = await stat(r.path).catch(() => null);
      return { ...r, exists: Boolean(st), dev: st ? Number(st.dev) : null };
    }),
  );
  const existingRoots = rootStats.filter((r) => r.exists && r.dev !== null);

  const directories: DirectoryCheck[] = [];
  const diagnostics: ClientDiagnostic[] = [];
  const inContainer = isRunningInContainer();

  for (const remotePath of uniqueDirs) {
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

    // Readable directory: check for library folder overlap and cross-filesystem hardlinks.
    const resolvedLocal = resolvePath(localPath);
    const overlap = rootStats.find((r) => isPathInside(r.path, resolvedLocal) || isPathInside(resolvedLocal, r.path));
    if (overlap) {
      diagnostics.push({
        code: 'download-dir-inside-library',
        severity: 'error',
        title: `${clientRow.name}’s download folder overlaps a library root folder`,
        detail: `${localPath} overlaps library folder ${overlap.path} (${overlap.kind}). Downloading directly into a library folder causes media servers to scan incomplete files and breaks clean imports.`,
        suggestion: 'Keep downloads in a separate folder (e.g. /data/downloads) alongside your library folders (e.g. /data/media).',
      });
    }

    let hardlinkStatus: DirectoryCheck['hardlinkStatus'] = 'unknown';
    if (dev !== null && existingRoots.length > 0) {
      const diffRoots = existingRoots.filter((r) => r.dev !== dev);
      if (diffRoots.length === 0) {
        hardlinkStatus = 'same-filesystem';
      } else {
        hardlinkStatus = 'different-filesystem';
        diagnostics.push({
          code: 'download-dir-cross-fs',
          severity: hardlinkOnly ? 'error' : 'warning',
          title: hardlinkOnly
            ? `Hardlink-only mode will fail for ${clientRow.name}`
            : `${clientRow.name} downloads are on a different filesystem from your library`,
          detail: `${localPath} is on a different drive/mount than ${diffRoots.map((r) => r.path).join(', ')}. `
            + (hardlinkOnly
              ? 'Imports will fail while Hardlink-only mode is enabled.'
              : 'Imports will copy files instead of hardlinking, doubling disk usage while seeding.'),
          suggestion: inContainer
            ? 'Mount one shared parent volume (e.g. /data) into both Muse and the download client containers.'
            : 'Put your download folder and library folders on the same drive/volume for instant hardlinks.',
        });
      }
    }

    directories.push({
      remotePath,
      localPath,
      mapped,
      status: 'readable',
      hardlinkStatus,
      ...(overlap ? { insideLibraryRoot: overlap.path } : {}),
    });
  }

  return { directories, diagnostics };
}

/** Deeply inspects one download client: connectivity, client config hazards, and local download directory visibility. */
export async function auditDownloadClient(
  db: pg.Pool,
  row: IntegrationRow,
  f?: typeof fetch,
): Promise<DownloadClientHealthReport> {
  const cli = clientFor(row, f);
  const t0 = Date.now();
  const base: DownloadClientHealthReport = {
    id: row.id,
    name: row.name,
    implementation: row.implementation,
    protocol: cli.protocol,
    enabled: row.enabled,
    category: row.category ?? null,
    reachable: false,
    version: null,
    apiVersion: null,
    latencyMs: 0,
    error: null,
    paused: false,
    freeSpaceBytes: null,
    defaultDownloadDir: null,
    categoryDownloadDir: null,
    directories: [],
    diagnostics: [],
  };

  if (!row.enabled) {
    return base;
  }

  let info: ClientInfo | undefined;
  try {
    if (cli.inspect) {
      info = await cli.inspect(row.category);
      base.reachable = true;
      base.version = info.version ?? null;
      base.apiVersion = info.apiVersion ?? null;
      base.paused = Boolean(info.paused);
      base.freeSpaceBytes = info.freeSpaceBytes ?? null;
      base.defaultDownloadDir = info.defaultDownloadDir ?? null;
      base.categoryDownloadDir = info.categoryDownloadDir ?? null;
      base.diagnostics.push(...info.diagnostics);
    } else {
      const r = await cli.test(row.category);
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
    const dirCheck = await checkClientDirectories(db, row, info.downloadDirs);
    base.directories = dirCheck.directories;
    base.diagnostics.push(...dirCheck.diagnostics);
  }

  const opts = clientOptions(row);
  if (row.implementation.toLowerCase() === 'rtorrent' && opts.removeCompleted) {
    base.diagnostics.push({
      code: 'rtorrent-remove-completed-keeps-files',
      severity: 'info',
      title: '“Remove completed” on rTorrent keeps files on disk',
      detail: 'rTorrent’s XML-RPC API removes the torrent entry but cannot delete payload data remotely without an .rtorrent.rc erase hook.',
    });
  }

  return base;
}

/** Runs a comprehensive health audit across all download clients, download directories, indexers, and Prowlarr sync. */
export async function auditIntegrations(
  db: pg.Pool,
  opts: { fetch?: typeof fetch; updateAttention?: boolean } = {},
): Promise<IntegrationHealthReport> {
  const [clientRowsRes, indexerRowsRes, healthRows, prowlarrCfg] = await Promise.all([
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
    listIndexerHealth(db),
    getProwlarrSyncConfig(db),
  ]);

  const clients = await Promise.all(clientRowsRes.rows.map((row) => auditDownloadClient(db, row, opts.fetch)));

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

  // Optionally sync Needs Attention alerts so critical issues surface proactively and auto-resolve once fixed!
  if (opts.updateAttention) {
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
          detail: c.error ?? 'Download client did not respond.',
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
        const diag = c.diagnostics.find((d) => d.code.startsWith('download-dir-'));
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
  }

  // Tally severities across everything.
  const allDiagnostics: ClientDiagnostic[] = [
    ...clients.flatMap((c) => c.diagnostics),
    ...indexers.flatMap((i) => i.diagnostics),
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
    },
    clients,
    indexers,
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
