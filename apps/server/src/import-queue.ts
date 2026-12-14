// Persistent sequential multi-service import queue for massive libraries (300k+ episodes).
// Verifies each service in ~1s via lightweight probes, then streams imports one after another
// in a dedicated background loop so the setup wizard and main job worker never block.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  probeLidarr,
  probeRadarr,
  probeSonarr,
  streamLidarr,
  streamRadarr,
  streamSonarr,
  type ArrProbeDownloadClient,
  type ArrProbeResult,
  type Fetch,
  type StreamControl,
} from '@muse/importers';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { getSetting, logActivity, publish, setSetting } from './jobs.ts';
import { configDir } from './paths.ts';
import {
  applyPlanSettings,
  applySeerrData,
  applyTautulli,
  applyWorkBatch,
  IMPL,
  normalizeRootFolderMap,
  probeSeerrConfig,
  probeTautulliDb,
  raiseSharedFolders,
  readSeerrConfig,
  registerSyncSource,
  resolveTautulliServer,
  streamTautulliDb,
} from './routes-import.ts';
import { sealFields } from './secrets.ts';
import { detectContainerMounts, probeLocalDirectory, suggestLocalPathForRemote } from './storage-audit.ts';

export type ImportApp = 'sonarr' | 'radarr' | 'lidarr' | 'seerr' | 'tautulli';
export type ImportQueueStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
export type ImportQueuePhase =
  | 'queued'
  | 'connecting'
  | 'settings'
  | 'reading'
  | 'importing'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ImportQueueProgress = {
  totalItems: number;
  processedItems: number;
  totalFiles: number;
  processedFiles: number;
  worksCreated: number;
  worksMatched: number;
  indexers: number;
  downloadClients: number;
  users: number;
  requests: number;
  issues: number;
  watchlist: number;
  plays: number;
  playsSkipped: number;
  currentItem?: string | null;
  estimatedCounts?: Record<string, number>;
  maskedSecrets?: number;
  unsupported?: string[];
  warnings?: string[];
  checkpoint?: { offset?: number; lastSourceId?: number; lastPlayId?: number; settingsApplied?: boolean };
};

type StoredSourceConfig = {
  url?: string;
  apiKey?: string;
  configDir?: string;
  databaseUrlSecret?: string;
  dbPath?: string;
  stagedFile?: string;
  originalFilename?: string;
  serverId?: string;
  userMap?: Record<string, string>;
  rootFolderMap?: Record<string, string>;
};

export type RootFolderProbeAudit = {
  sourcePath: string;
  existsInMuse: boolean;
  readableInMuse: boolean;
  status: string;
  errorCode?: string;
  suggestedMusePath?: string;
};

type StoredStagedService = {
  id: string;
  app: ImportApp;
  label: string;
  from: string;
  version?: string;
  config: StoredSourceConfig;
  keepSyncing: boolean;
  counts: Record<string, number>;
  rootFolders?: string[];
  downloadClients?: ArrProbeDownloadClient[];
  remotePathMappings?: { host: string; remotePath: string; localPath: string }[];
  maskedSecrets: number;
  unsupported: string[];
  warnings: string[];
  createdAt: string;
};

export type PublicStagedService = {
  id: string;
  app: ImportApp;
  label: string;
  from: string;
  version?: string;
  keepSyncing: boolean;
  counts: Record<string, number>;
  rootFolders?: string[];
  rootFolderAudit?: RootFolderProbeAudit[];
  rootFolderMap?: Record<string, string>;
  downloadClients?: ArrProbeDownloadClient[];
  remotePathMappings?: { host: string; remotePath: string; localPath: string }[];
  maskedSecrets: number;
  unsupported: string[];
  warnings: string[];
  createdAt: string;
};

type ImportQueueRow = {
  id: string;
  position: number;
  app: ImportApp;
  label: string;
  source_config: StoredSourceConfig;
  keep_syncing: boolean;
  status: ImportQueueStatus;
  phase: ImportQueuePhase;
  progress: Partial<ImportQueueProgress>;
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};

export type PublicImportQueueItem = {
  id: string;
  position: number;
  app: ImportApp;
  label: string;
  from: string;
  keepSyncing: boolean;
  status: ImportQueueStatus;
  phase: ImportQueuePhase;
  pct: number;
  progress: ImportQueueProgress;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ImportCelebrationService = {
  id: string;
  app: ImportApp;
  label: string;
  worksCreated: number;
  worksMatched: number;
  files: number;
  plays: number;
  requests: number;
  indexers: number;
  downloadClients: number;
  elapsedSeconds: number;
};

export type ImportCelebration = {
  id: string;
  completedAt: string;
  dismissedAt: string | null;
  elapsedSeconds: number;
  services: ImportCelebrationService[];
  totals: {
    services: number;
    movies: number;
    series: number;
    artists: number;
    albums: number;
    files: number;
    importedFiles: number;
    plays: number;
    requests: number;
    indexers: number;
    downloadClients: number;
    totalSizeBytes: number;
  };
};

export type ConnectedServersSummary = {
  plex: number;
  jellyfin: number;
  emby: number;
  subsonic: number;
};

export type ImportQueueSnapshot = {
  revision: number;
  paused: boolean;
  activeId: string | null;
  celebration: ImportCelebration | null;
  connectedServers: ConnectedServersSummary;
  summary: {
    total: number;
    queued: number;
    running: number;
    paused: number;
    completed: number;
    failed: number;
    cancelled: number;
    totalItems: number;
    processedItems: number;
    totalFiles: number;
    processedFiles: number;
    worksCreated: number;
    worksMatched: number;
    pct: number;
  };
  items: PublicImportQueueItem[];
};

export type EnqueueServiceInput = {
  app: ImportApp;
  label?: string;
  url?: string;
  apiKey?: string;
  configDir?: string;
  databaseUrl?: string;
  dbPath?: string;
  stageId?: string;
  originalFilename?: string;
  serverId?: string;
  userMap?: Record<string, string>;
  rootFolderMap?: Record<string, string>;
  keepSyncing?: boolean;
  estimatedCounts?: Record<string, number>;
  maskedSecrets?: number;
  unsupported?: string[];
  warnings?: string[];
};

const APP_DEFAULT_LABELS: Record<ImportApp, string> = {
  sonarr: 'Sonarr',
  radarr: 'Radarr',
  lidarr: 'Lidarr',
  seerr: 'Seerr / Overseerr',
  tautulli: 'Tautulli',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAUSED_SETTING_KEY = 'importQueue.paused';
const CELEBRATION_SETTING_KEY = 'importQueue.celebration';
const STAGED_SETTING_KEY = 'importQueue.staged';
const ENQUEUE_LOCK_KEY = 'muse:import_queue:enqueue';

const queueWake = new EventEmitter();
queueWake.setMaxListeners(0);
const activeControllers = new Map<string, AbortController>();
let snapshotRevision = 0;
let workerShuttingDown = false;

/** Store staged Tautulli uploads inside configDir (/config in Docker) so they persist across container restarts. */
function uploadsDir() {
  return join(configDir(), 'import-uploads');
}

function stagedPathFor(stageId: string): string {
  if (!UUID_RE.test(stageId)) throw new Error('Invalid uploaded Tautulli file reference.');
  return join(uploadsDir(), `${stageId}.db`);
}

function validateAndSanitizeHttpUrl(rawUrl: string, serviceLabel: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Enter a valid http:// or https:// address for ${serviceLabel}.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Enter a valid http:// or https:// address for ${serviceLabel}.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Remove embedded username or password from the ${serviceLabel} URL and use the API key field instead.`);
  }
  return trimmed;
}

function safeDisplayUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      return parsed.toString().replace(/\/$/, '');
    }
  } catch { /* fall back to raw */ }
  return rawUrl;
}

function defaultProgress(raw?: Partial<ImportQueueProgress>): ImportQueueProgress {
  return {
    totalItems: raw?.totalItems ?? 0,
    processedItems: raw?.processedItems ?? 0,
    totalFiles: raw?.totalFiles ?? 0,
    processedFiles: raw?.processedFiles ?? 0,
    worksCreated: raw?.worksCreated ?? 0,
    worksMatched: raw?.worksMatched ?? 0,
    indexers: raw?.indexers ?? 0,
    downloadClients: raw?.downloadClients ?? 0,
    users: raw?.users ?? 0,
    requests: raw?.requests ?? 0,
    issues: raw?.issues ?? 0,
    watchlist: raw?.watchlist ?? 0,
    plays: raw?.plays ?? 0,
    playsSkipped: raw?.playsSkipped ?? 0,
    ...(raw?.currentItem !== undefined ? { currentItem: raw.currentItem } : {}),
    ...(raw?.estimatedCounts ? { estimatedCounts: raw.estimatedCounts } : {}),
    ...(raw?.maskedSecrets !== undefined ? { maskedSecrets: raw.maskedSecrets } : {}),
    ...(raw?.unsupported ? { unsupported: raw.unsupported } : {}),
    ...(raw?.warnings ? { warnings: raw.warnings } : {}),
    ...(raw?.checkpoint ? { checkpoint: raw.checkpoint } : {}),
  };
}

function estimatedItemCount(app: ImportApp, counts?: Record<string, number>): number {
  if (!counts) return 0;
  if (app === 'sonarr') return counts.series ?? 0;
  if (app === 'radarr') return counts.movies ?? 0;
  if (app === 'lidarr') return counts.artists ?? 0;
  if (app === 'seerr') return (counts.users ?? 0) + (counts.requests ?? 0) + (counts.issues ?? 0) + (counts.watchlist ?? 0);
  return counts.plays ?? 0;
}

function estimatedFileCount(app: ImportApp, counts?: Record<string, number>): number {
  if (!counts) return 0;
  if (app === 'sonarr') return counts.files ?? counts.episodes ?? 0;
  if (app === 'radarr' || app === 'lidarr') return counts.files ?? 0;
  return 0;
}

function sourceDisplayFrom(app: ImportApp, cfg: StoredSourceConfig): string {
  if (cfg.url) return safeDisplayUrl(cfg.url);
  if (cfg.configDir) return cfg.configDir;
  if (cfg.dbPath) return cfg.dbPath;
  if (cfg.originalFilename) return cfg.originalFilename;
  if (cfg.stagedFile) return 'Uploaded tautulli.db';
  return APP_DEFAULT_LABELS[app];
}

function normalizeSourceKey(app: ImportApp, cfg: StoredSourceConfig): string {
  const raw = cfg.url
    ? cfg.url.trim().replace(/\/+$/, '').toLowerCase()
    : cfg.configDir
      ? cfg.configDir.trim().replace(/\/+$/, '')
      : cfg.stagedFile
        ? `stage:${cfg.stagedFile}`
        : cfg.dbPath
          ? cfg.dbPath.trim()
          : '';
  return `${app}:${raw}`;
}

function itemPct(status: ImportQueueStatus, progress: ImportQueueProgress): number {
  if (status === 'completed') return 100;
  if (progress.totalItems > 0) {
    return Math.min(99, Math.max(0, Math.round((progress.processedItems / progress.totalItems) * 100)));
  }
  return 0;
}

function toPublicItem(row: ImportQueueRow): PublicImportQueueItem {
  const progress = defaultProgress(row.progress);
  return {
    id: row.id,
    position: row.position,
    app: row.app,
    label: row.label,
    from: sourceDisplayFrom(row.app, row.source_config ?? {}),
    keepSyncing: row.keep_syncing,
    status: row.status,
    phase: row.phase,
    pct: itemPct(row.status, progress),
    progress,
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizeError(err: unknown, cfg?: StoredSourceConfig): string {
  let msg = err instanceof Error ? err.message : String(err || 'Import failed');
  msg = msg.replace(/postgres(?:ql)?:\/\/[^\s@]+@/gi, 'postgres://***@');
  msg = msg.replace(/https?:\/\/[^\s/@]+@/gi, 'http://***@');
  if (cfg?.apiKey && cfg.apiKey.length >= 4) msg = msg.split(cfg.apiKey).join('***');
  if (cfg?.databaseUrlSecret && cfg.databaseUrlSecret.length >= 4) msg = msg.split(cfg.databaseUrlSecret).join('***');
  return msg.slice(0, 400);
}

/** Builds and persists a celebration summary once every active/queued/paused/failed import in the wave has finished cleanly. */
async function maybeRecordImportCelebration(db: pg.Pool): Promise<ImportCelebration | null> {
  const { rows: remaining } = await db.query<{ n: number }>(
    `select count(*)::int as n from import_queue where status in ('queued', 'running', 'paused', 'failed')`,
  );
  if ((remaining[0]?.n ?? 0) > 0) return null;

  const { rows: completedRows } = await db.query<ImportQueueRow>(
    `select id, position, app, label, source_config, keep_syncing, status, phase, progress, error, started_at, finished_at, created_at, updated_at
     from import_queue
     where status = 'completed'
     order by position asc, created_at asc`,
  );
  if (!completedRows.length) return null;

  const [worksRes, filesRes] = await Promise.all([
    db.query<{ movies: number; series: number; artists: number; albums: number }>(
      `select
         count(*) filter (where kind = 'movie')::int as movies,
         count(*) filter (where kind = 'series')::int as series,
         count(*) filter (where kind = 'artist')::int as artists,
         count(*) filter (where kind = 'album')::int as albums
       from work
       where added_at is not null and status = 'active'`,
    ),
    db.query<{ files: number; totalBytes: number }>(
      `select count(*)::int as files, coalesce(sum(size), 0)::float8 as "totalBytes" from file`,
    ),
  ]);

  let minStart = Infinity;
  let maxFinish = -Infinity;
  let importedFiles = 0;
  let plays = 0;
  let requests = 0;
  let indexers = 0;
  let downloadClients = 0;

  const services: ImportCelebrationService[] = completedRows.map((row) => {
    const p = defaultProgress(row.progress);
    const sAt = row.started_at ? Date.parse(row.started_at) : NaN;
    const fAt = row.finished_at ? Date.parse(row.finished_at) : NaN;
    if (Number.isFinite(sAt) && sAt < minStart) minStart = sAt;
    if (Number.isFinite(fAt) && fAt > maxFinish) maxFinish = fAt;
    const elapsedSeconds = Number.isFinite(sAt) && Number.isFinite(fAt) && fAt >= sAt ? Math.max(1, Math.round((fAt - sAt) / 1000)) : 1;
    importedFiles += p.processedFiles;
    plays += p.plays;
    requests += p.requests;
    indexers += p.indexers;
    downloadClients += p.downloadClients;
    return {
      id: row.id,
      app: row.app,
      label: row.label,
      worksCreated: p.worksCreated,
      worksMatched: p.worksMatched,
      files: p.processedFiles,
      plays: p.plays,
      requests: p.requests,
      indexers: p.indexers,
      downloadClients: p.downloadClients,
      elapsedSeconds,
    };
  });

  const elapsedSeconds =
    Number.isFinite(minStart) && Number.isFinite(maxFinish) && maxFinish >= minStart
      ? Math.max(1, Math.round((maxFinish - minStart) / 1000))
      : services.reduce((acc, s) => acc + s.elapsedSeconds, 0);

  const w = worksRes.rows[0] ?? { movies: 0, series: 0, artists: 0, albums: 0 };
  const f = filesRes.rows[0] ?? { files: 0, totalBytes: 0 };

  const celebration: ImportCelebration = {
    id: randomUUID(),
    completedAt: new Date().toISOString(),
    dismissedAt: null,
    elapsedSeconds,
    services,
    totals: {
      services: services.length,
      movies: w.movies,
      series: w.series,
      artists: w.artists,
      albums: w.albums,
      files: Math.max(f.files, importedFiles),
      importedFiles,
      plays,
      requests,
      indexers,
      downloadClients,
      totalSizeBytes: Number(f.totalBytes) || 0,
    },
  };

  await setSetting(db, CELEBRATION_SETTING_KEY, celebration);
  return celebration;
}

/** Returns the sanitized sequential import queue snapshot (credentials are never included). */
export async function getImportQueueSnapshot(db: pg.Pool): Promise<ImportQueueSnapshot> {
  const [paused, rawCelebration, { rows }, { rows: serverRows }] = await Promise.all([
    getSetting<boolean>(db, PAUSED_SETTING_KEY),
    getSetting<ImportCelebration | null>(db, CELEBRATION_SETTING_KEY),
    db.query<ImportQueueRow>(
      `select id, position, app, label, source_config, keep_syncing, status, phase, progress, error, started_at, finished_at, created_at, updated_at
       from import_queue
       order by position asc, created_at asc`,
    ),
    db.query<{ kind: string; n: number }>(`select kind, count(*)::int as n from media_server group by kind`),
  ]);

  const connectedServers: ConnectedServersSummary = { plex: 0, jellyfin: 0, emby: 0, subsonic: 0 };
  for (const s of serverRows) {
    if (s.kind === 'plex') connectedServers.plex = s.n;
    else if (s.kind === 'jellyfin') connectedServers.jellyfin = s.n;
    else if (s.kind === 'emby') connectedServers.emby = s.n;
    else if (s.kind === 'subsonic') connectedServers.subsonic = s.n;
  }

  const celebration = rawCelebration && !rawCelebration.dismissedAt ? rawCelebration : null;

  const items = rows.map(toPublicItem);
  let queued = 0;
  let running = 0;
  let pausedCount = 0;
  let completed = 0;
  let failed = 0;
  let cancelled = 0;
  let totalItems = 0;
  let processedItems = 0;
  let totalFiles = 0;
  let processedFiles = 0;
  let worksCreated = 0;
  let worksMatched = 0;
  let activeId: string | null = null;

  for (const item of items) {
    if (item.status === 'queued') queued++;
    else if (item.status === 'running') {
      running++;
      activeId = item.id;
    } else if (item.status === 'paused') pausedCount++;
    else if (item.status === 'completed') completed++;
    else if (item.status === 'failed') failed++;
    else if (item.status === 'cancelled') cancelled++;

    if (item.status === 'cancelled') continue;
    const itemTotal = item.progress.totalItems || estimatedItemCount(item.app, item.progress.estimatedCounts);
    const itemDone = item.status === 'completed' ? Math.max(itemTotal, item.progress.processedItems) : item.progress.processedItems;
    totalItems += itemTotal;
    processedItems += Math.min(itemTotal || itemDone, itemDone);

    const fileTotal = item.progress.totalFiles || estimatedFileCount(item.app, item.progress.estimatedCounts);
    totalFiles += Math.max(fileTotal, item.progress.processedFiles);
    processedFiles += item.progress.processedFiles;

    worksCreated += item.progress.worksCreated;
    worksMatched += item.progress.worksMatched;
  }

  const nonCancelled = items.length - cancelled;
  let pct = 0;
  if (nonCancelled > 0 && completed === nonCancelled) pct = 100;
  else if (totalItems > 0) pct = Math.min(99, Math.round((processedItems / totalItems) * 100));
  else if (nonCancelled > 0) pct = Math.round((completed / nonCancelled) * 100);

  snapshotRevision += 1;
  return {
    revision: snapshotRevision,
    paused: Boolean(paused),
    activeId,
    celebration,
    connectedServers,
    summary: {
      total: items.length,
      queued,
      running,
      paused: pausedCount,
      completed,
      failed,
      cancelled,
      totalItems,
      processedItems,
      totalFiles,
      processedFiles,
      worksCreated,
      worksMatched,
      pct,
    },
    items,
  };
}

async function emitQueueSnapshot(db: pg.Pool): Promise<ImportQueueSnapshot> {
  const snap = await getImportQueueSnapshot(db);
  publish('import-queue', snap);
  return snap;
}

export function wakeImportQueue() {
  queueWake.emit('wake');
}

function unsupportedFromProbe(probe: ArrProbeResult): string[] {
  return probe.providers.filter((p) => !IMPL[p.implementation]).map((p) => `${p.name} (${p.implementation})`);
}

/** Validates and normalizes an incoming service specification before inserting into import_queue. */
async function prepareServiceRow(db: pg.Pool, input: EnqueueServiceInput): Promise<{
  app: ImportApp;
  label: string;
  config: StoredSourceConfig;
  keepSyncing: boolean;
  progress: ImportQueueProgress;
}> {
  const app = input.app;
  let config: StoredSourceConfig;
  const defaultLabel = APP_DEFAULT_LABELS[app];

  if (app === 'sonarr' || app === 'radarr' || app === 'lidarr') {
    const url = validateAndSanitizeHttpUrl(input.url ?? '', defaultLabel);
    const apiKey = input.apiKey?.trim() ?? '';
    if (!apiKey) throw new Error(`Enter the API key for ${defaultLabel}.`);
    const rootFolderMap = normalizeRootFolderMap(input.rootFolderMap);
    config = { url, apiKey, ...(rootFolderMap ? { rootFolderMap } : {}) };
  } else if (app === 'seerr') {
    const configDirPath = input.configDir?.trim() ?? '';
    if (!configDirPath) throw new Error('Enter the Seerr / Overseerr config folder containing settings.json.');
    const databaseUrl = input.databaseUrl?.trim() ?? '';
    config = {
      configDir: configDirPath,
      ...(databaseUrl ? { databaseUrlSecret: databaseUrl } : {}),
    };
  } else {
    const serverId = await resolveTautulliServer(db, input.serverId);
    const dbPath = input.dbPath?.trim() ?? '';
    const stageId = input.stageId?.trim() ?? '';
    if (!dbPath && !stageId) throw new Error('Provide the path to tautulli.db or upload a copy first.');
    if (dbPath && stageId) throw new Error('Provide either a local path to tautulli.db or an uploaded copy, not both.');
    let stagedFile: string | undefined;
    if (stageId) {
      stagedFile = stagedPathFor(stageId);
      const exists = await stat(stagedFile).then((s) => s.isFile(), () => false);
      if (!exists) throw new Error('Uploaded tautulli.db expired. Please upload it again.');
    }
    const cleanUserMap = input.userMap
      ? Object.fromEntries(
          Object.entries(input.userMap)
            .map(([k, v]): [string, string] => [k, v.trim()])
            .filter(([, v]) => v.length > 0),
        )
      : undefined;
    config = {
      serverId,
      ...(dbPath ? { dbPath } : {}),
      ...(stagedFile ? { stagedFile } : {}),
      ...(input.originalFilename ? { originalFilename: input.originalFilename.slice(0, 120) } : {}),
      ...(cleanUserMap && Object.keys(cleanUserMap).length ? { userMap: cleanUserMap } : {}),
    };
  }

  const label = (input.label?.trim() || defaultLabel).slice(0, 80);
  const estimatedCounts = input.estimatedCounts;
  const progress = defaultProgress({
    totalItems: estimatedItemCount(app, estimatedCounts),
    totalFiles: estimatedFileCount(app, estimatedCounts),
    ...(estimatedCounts ? { estimatedCounts } : {}),
    ...(input.maskedSecrets !== undefined ? { maskedSecrets: input.maskedSecrets } : {}),
    ...(input.unsupported ? { unsupported: input.unsupported } : {}),
    ...(input.warnings ? { warnings: input.warnings } : {}),
  });

  return {
    app,
    label,
    config,
    keepSyncing: app === 'tautulli' ? false : Boolean(input.keepSyncing ?? true),
    progress,
  };
}

/** Atomically adds one or more services to the persistent sequential import queue inside a single transaction. */
export async function enqueueImportServices(
  db: pg.Pool,
  inputs: EnqueueServiceInput[],
  opts: { startImmediately?: boolean } = {},
): Promise<{ added: PublicImportQueueItem[]; queue: ImportQueueSnapshot }> {
  if (!inputs.length) throw new Error('Add at least one service to queue.');
  const prepared = [];
  for (const item of inputs) prepared.push(await prepareServiceRow(db, item));

  const startImmediately = opts.startImmediately !== false;
  const client = await db.connect();
  const addedRows: ImportQueueRow[] = [];
  try {
    await client.query('begin');
    await client.query(`select pg_advisory_xact_lock(hashtext($1))`, [ENQUEUE_LOCK_KEY]);

    const { rows: existingRows } = await client.query<{ app: ImportApp; status: ImportQueueStatus; source_config: StoredSourceConfig }>(
      `select app, status, source_config from import_queue`,
    );
    const activeKeys = new Set(
      existingRows
        .filter((r) => r.status === 'queued' || r.status === 'running' || r.status === 'paused')
        .map((r) => normalizeSourceKey(r.app, r.source_config ?? {})),
    );
    const claimedStageFiles = new Set(
      existingRows
        .map((r) => r.source_config?.stagedFile)
        .filter((f): f is string => Boolean(f)),
    );

    const batchKeys = new Set<string>();
    const batchStages = new Set<string>();
    for (const p of prepared) {
      const key = normalizeSourceKey(p.app, p.config);
      if (activeKeys.has(key) || batchKeys.has(key)) {
        throw Object.assign(new Error(`${p.label} (${sourceDisplayFrom(p.app, p.config)}) is already in the import queue.`), { statusCode: 409 });
      }
      if (p.config.stagedFile && (claimedStageFiles.has(p.config.stagedFile) || batchStages.has(p.config.stagedFile))) {
        throw Object.assign(new Error('That uploaded tautulli.db file is already claimed by another queue entry.'), { statusCode: 409 });
      }
      batchKeys.add(key);
      if (p.config.stagedFile) batchStages.add(p.config.stagedFile);
    }

    const pausedNow = Boolean(await getSetting<boolean>(client, PAUSED_SETTING_KEY));
    // When startImmediately is false: keep a paused queue paused (inserting as queued), or hold new items as paused if the queue is active.
    const initialStatus: ImportQueueStatus = !startImmediately && !pausedNow ? 'paused' : 'queued';

    const { rows: [posRow] } = await client.query<{ max: number }>(`select coalesce(max(position), 0)::int as max from import_queue`);
    let nextPos = (posRow?.max ?? 0) + 1;

    for (const p of prepared) {
      const { rows: [inserted] } = await client.query<ImportQueueRow>(
        `insert into import_queue (position, app, label, source_config, keep_syncing, status, phase, progress)
         values ($1, $2, $3, $4, $5, $6, 'queued', $7)
         returning id, position, app, label, source_config, keep_syncing, status, phase, progress, error, started_at, finished_at, created_at, updated_at`,
        [nextPos++, p.app, p.label, sealFields(p.config), p.keepSyncing, initialStatus, JSON.stringify(p.progress)],
      );
      addedRows.push(inserted!);
    }

    if (startImmediately) {
      await setSetting(client, PAUSED_SETTING_KEY, false);
    }
    // Clear any prior celebration so the new import wave generates a fresh summary once all services finish.
    await setSetting(client, CELEBRATION_SETTING_KEY, null);
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  if (startImmediately) wakeImportQueue();
  const queue = await emitQueueSnapshot(db);
  return { added: addedRows.map(toPublicItem), queue };
}

/** Resets any import_queue items interrupted mid-run by a server restart back to queued (preserving checkpoints). */
export async function recoverStuckImportQueue(db: pg.Pool): Promise<number> {
  const { rowCount } = await db.query(
    `update import_queue
     set status = 'queued', phase = 'queued', updated_at = now()
     where status = 'running'`,
  );
  if ((rowCount ?? 0) > 0) {
    await emitQueueSnapshot(db).catch(() => undefined);
    wakeImportQueue();
  }
  return rowCount ?? 0;
}

/** Removes abandoned staged tautulli.db uploads older than 24h that are not referenced by any queue or staged entry. */
export async function pruneOrphanStagedImports(db: pg.Pool, maxAgeMs = 24 * 60 * 60 * 1000): Promise<number> {
  const dir = uploadsDir();
  const entries = await readdir(dir).catch(() => []);
  if (!entries.length) return 0;
  const [{ rows }, persistedStaged] = await Promise.all([
    db.query<{ source_config: StoredSourceConfig }>(`select source_config from import_queue`),
    getSetting<StoredStagedService[]>(db, STAGED_SETTING_KEY),
  ]);
  const referenced = new Set([
    ...rows.map((r) => r.source_config?.stagedFile),
    ...(persistedStaged ?? []).map((s) => s.config?.stagedFile),
  ].filter((f): f is string => Boolean(f)));
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith('.db')) continue;
    const full = join(dir, name);
    if (referenced.has(full)) continue;
    const s = await stat(full).catch(() => null);
    if (!s || s.mtimeMs < cutoff) {
      await rm(full, { force: true }).catch(() => undefined);
      removed++;
    }
  }
  return removed;
}

async function checkItemControl(db: pg.Pool, id: string): Promise<StreamControl> {
  if (workerShuttingDown) return 'pause';
  const [globalPaused, res] = await Promise.all([
    getSetting<boolean>(db, PAUSED_SETTING_KEY),
    db.query<{ status: ImportQueueStatus }>(`select status from import_queue where id = $1`, [id]),
  ]);
  const status = res.rows[0]?.status;
  if (!status || status === 'cancelled') return 'cancel';
  if (status === 'paused' || globalPaused) return 'pause';
  return false;
}

async function cleanupStagedFile(cfg?: StoredSourceConfig) {
  if (!cfg?.stagedFile) return;
  await rm(cfg.stagedFile, { force: true }).catch(() => undefined);
}

/**
 * Claims and executes the next queued service in strict position order (one service at a time).
 * Returns true if an item was claimed and processed (even if it paused/failed/cancelled), false if idle.
 */
export async function processNextImportQueueItem(db: pg.Pool, fetchImpl?: Fetch): Promise<boolean> {
  if (workerShuttingDown || (await getSetting<boolean>(db, PAUSED_SETTING_KEY))) return false;

  const client = await db.connect();
  let item: ImportQueueRow | undefined;
  try {
    await client.query('begin');
    // Serialize claim attempts across multiple processes; the partial unique index also enforces single running row.
    const active = await client.query<{ id: string }>(`select id from import_queue where status = 'running' limit 1 for update`);
    if (active.rowCount) {
      await client.query('rollback');
      return false;
    }
    const claimed = await client.query<ImportQueueRow>(
      `update import_queue
       set status = 'running', phase = 'connecting', error = null, started_at = coalesce(started_at, now()), finished_at = null, updated_at = now()
       where id = (
         select id from import_queue
         where status = 'queued'
         order by position asc, created_at asc
         for update skip locked
         limit 1
       )
       returning id, position, app, label, source_config, keep_syncing, status, phase, progress, error, started_at, finished_at, created_at, updated_at`,
    );
    item = claimed.rows[0];
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    // Unique violation (23505) means another worker claimed the single running slot concurrently.
    if ((err as { code?: string }).code === '23505') return false;
    throw err;
  } finally {
    client.release();
  }

  if (!item) return false;

  const ctrl = new AbortController();
  activeControllers.set(item.id, ctrl);
  const progress = defaultProgress(item.progress);
  const cfg = item.source_config ?? {};
  const startedMs = Date.now();
  let lastEmitAt = 0;

  const persistProgress = async (phase: ImportQueuePhase, forceEmit = false) => {
    await db.query(
      `update import_queue set phase = $2, progress = $3, updated_at = now() where id = $1 and status = 'running'`,
      [item!.id, phase, JSON.stringify(progress)],
    );
    const now = Date.now();
    if (forceEmit || now - lastEmitAt >= 400) {
      lastEmitAt = now;
      await emitQueueSnapshot(db).catch(() => undefined);
    }
  };

  let committedComplete = false;
  try {
    await emitQueueSnapshot(db).catch(() => undefined);

    let stopped: StreamControl = false;
    const sharedFolders: string[] = [];

    if (item.app === 'sonarr' || item.app === 'radarr' || item.app === 'lidarr') {
      const afterSourceId = progress.checkpoint?.lastSourceId;
      let settingsCtx: Awaited<ReturnType<typeof applyPlanSettings>> | null = null;

      const streamFn = item.app === 'sonarr' ? streamSonarr : item.app === 'radarr' ? streamRadarr : streamLidarr;
      const streamRes = await streamFn(
        {
          url: cfg.url ?? '',
          apiKey: cfg.apiKey ?? '',
          fetch: fetchImpl,
          signal: ctrl.signal,
        },
        {
          ...(afterSourceId !== undefined ? { afterSourceId } : {}),
          onSettings: async ({ plan, totalItems, totalFilesEstimate }) => {
            progress.totalItems = totalItems;
            if (totalFilesEstimate > 0) progress.totalFiles = Math.max(progress.totalFiles, totalFilesEstimate);
            if (!progress.checkpoint?.settingsApplied) {
              await persistProgress('settings', true);
              settingsCtx = await applyPlanSettings(db, plan, { rootFolderMap: cfg.rootFolderMap });
              progress.indexers += settingsCtx.indexers;
              progress.downloadClients += settingsCtx.downloadClients;
              if (settingsCtx.unsupported.length) progress.unsupported = settingsCtx.unsupported;
              if (plan.warnings.length) progress.warnings = plan.warnings.slice(0, 50);
              progress.checkpoint = { ...progress.checkpoint, settingsApplied: true };
              await persistProgress('importing', true);
            } else {
              settingsCtx = await applyPlanSettings(db, plan, { rootFolderMap: cfg.rootFolderMap });
              await persistProgress('importing', true);
            }
          },
          onBatch: async ({ works, processedItems, totalItems, lastSourceId, lastTitle, warnings }) => {
            if (!settingsCtx) return;
            const res = await applyWorkBatch(db, works, {
              roots: settingsCtx.roots,
              targets: settingsCtx.targets,
              sharedFolders,
              rootFolderMap: settingsCtx.rootFolderMap,
            });
            progress.totalItems = totalItems;
            progress.processedItems = processedItems;
            progress.worksCreated += res.created;
            progress.worksMatched += res.matched;
            progress.processedFiles += res.files;
            if (progress.processedFiles > progress.totalFiles) progress.totalFiles = progress.processedFiles;
            progress.currentItem = lastTitle ?? null;
            if (warnings?.length) {
              const seen = new Set(progress.warnings ?? []);
              const merged = [...(progress.warnings ?? [])];
              for (const w of warnings) {
                if (!seen.has(w) && merged.length < 100) {
                  seen.add(w);
                  merged.push(w);
                }
              }
              progress.warnings = merged;
            }
            progress.checkpoint = { offset: processedItems, lastSourceId, settingsApplied: true };
            await persistProgress('importing');
          },
          shouldStop: () => checkItemControl(db, item!.id),
        },
      );

      stopped = streamRes.stopped;
      if (!stopped && sharedFolders.length) {
        await raiseSharedFolders(db, item.app, sharedFolders, streamRes.plan.warnings);
      }
      if (streamRes.plan.warnings.length) {
        const seen = new Set(progress.warnings ?? []);
        const merged = [...(progress.warnings ?? [])];
        for (const w of streamRes.plan.warnings) {
          if (!seen.has(w) && merged.length < 100) {
            seen.add(w);
            merged.push(w);
          }
        }
        progress.warnings = merged;
      }
    } else if (item.app === 'seerr') {
      await persistProgress('reading', true);
      const plan = await readSeerrConfig(cfg.configDir ?? '', cfg.databaseUrlSecret);
      if (plan.warnings.length) progress.warnings = plan.warnings.slice(0, 50);
      await persistProgress('importing', true);
      const res = await applySeerrData(db, plan, {
        onProgress: async (p) => {
          progress.totalItems = p.totalItems;
          progress.processedItems = p.processedItems;
          progress.users = p.users;
          progress.requests = p.requests;
          progress.issues = p.issues;
          progress.watchlist = p.watchlist;
          progress.checkpoint = { offset: p.processedItems, settingsApplied: true };
          await persistProgress('importing');
        },
        shouldStop: () => checkItemControl(db, item!.id),
      });
      stopped = res.stopped;
    } else if (item.app === 'tautulli') {
      const filePath = cfg.stagedFile || cfg.dbPath;
      if (!filePath) throw new Error('Missing Tautulli database path.');
      // Strictly honor the Plex server chosen when the import was queued (never silently redirect plays).
      const serverId = await resolveTautulliServer(db, cfg.serverId, { strict: Boolean(cfg.serverId) });
      await persistProgress('reading', true);
      await persistProgress('importing', true);
      const streamRes = await streamTautulliDb(filePath, {
        afterPlayId: progress.checkpoint?.lastPlayId,
        pageSize: 2000,
        shouldStop: () => checkItemControl(db, item!.id),
        onPage: async ({ plan, totalRows, processedRows, lastPlayId }) => {
          progress.totalItems = Math.max(progress.totalItems, totalRows);
          const applied = await applyTautulli(db, plan, serverId, cfg.userMap ?? {}, {
            shouldStop: () => checkItemControl(db, item!.id),
          });
          progress.plays += applied.imported;
          progress.playsSkipped += applied.skipped;
          progress.processedItems = processedRows;
          if (!applied.stopped) {
            progress.checkpoint = { offset: processedRows, lastPlayId, settingsApplied: true };
          }
          await persistProgress('importing');
        },
      });
      stopped = streamRes.stopped;
    }

    // Re-read authoritative current control state so a stale pause never overwrites a newer Resume or Cancel.
    const latestControl = await checkItemControl(db, item.id);
    if (latestControl === 'cancel') {
      await db.query(
        `update import_queue set status = 'cancelled', phase = 'cancelled', progress = $2, finished_at = coalesce(finished_at, now()), updated_at = now()
         where id = $1 and status in ('running', 'cancelled')`,
        [item.id, JSON.stringify(progress)],
      );
      await emitQueueSnapshot(db).catch(() => undefined);
      return true;
    }
    if (latestControl === 'pause' || (stopped === 'pause' && workerShuttingDown)) {
      const targetStatus: ImportQueueStatus = workerShuttingDown ? 'queued' : 'paused';
      const targetPhase: ImportQueuePhase = workerShuttingDown ? 'queued' : 'importing';
      await db.query(
        `update import_queue set status = $2, phase = $3, progress = $4, updated_at = now()
         where id = $1 and status in ('running', 'paused')`,
        [item.id, targetStatus, targetPhase, JSON.stringify(progress)],
      );
      await emitQueueSnapshot(db).catch(() => undefined);
      return true;
    }
    if (stopped === 'pause') {
      // User already resumed the item before the batch exited: leave as queued so next iteration resumes smoothly.
      await db.query(
        `update import_queue set status = 'queued', phase = 'queued', progress = $2, updated_at = now()
         where id = $1 and status = 'running'`,
        [item.id, JSON.stringify(progress)],
      );
      await emitQueueSnapshot(db).catch(() => undefined);
      return true;
    }

    await persistProgress('finalizing', true);
    progress.currentItem = null;

    // Atomically finalize only if we still own the running row (never overwrite a concurrent cancel/pause).
    const doneRes = await db.query<{ id: string }>(
      `update import_queue set status = 'completed', phase = 'completed', progress = $2, error = null, finished_at = now(), updated_at = now()
       where id = $1 and status = 'running'
       returning id`,
      [item.id, JSON.stringify(progress)],
    );
    if (!doneRes.rowCount) {
      await emitQueueSnapshot(db).catch(() => undefined);
      return true;
    }
    committedComplete = true;

    // Post-completion side effects are isolated so a transient reporting error never reverts a completed import to failed.
    try {
      if (item.keep_syncing && item.app !== 'tautulli') {
        await registerSyncSource(db, {
          app: item.app,
          url: cfg.url,
          apiKey: cfg.apiKey,
          configDir: cfg.configDir,
          databaseUrlSecret: cfg.databaseUrlSecret,
          rootFolderMap: cfg.rootFolderMap,
        });
      }
      await cleanupStagedFile(cfg);

      const elapsedSec = Math.max(1, Math.round((Date.now() - startedMs) / 1000));
      if (item.app === 'tautulli') {
        await logActivity(db, {
          kind: 'plays-imported',
          message: `Imported ${progress.plays.toLocaleString()} plays from ${item.label}${progress.playsSkipped ? ` (${progress.playsSkipped.toLocaleString()} duplicates skipped)` : ''} (${elapsedSec}s)`,
          data: progress,
        });
      } else {
        const parts = [
          progress.worksCreated && `${progress.worksCreated.toLocaleString()} titles added`,
          progress.worksMatched && `${progress.worksMatched.toLocaleString()} already in MUSE`,
          progress.processedFiles && `${progress.processedFiles.toLocaleString()} files`,
          progress.indexers && `${progress.indexers} indexers`,
          progress.downloadClients && `${progress.downloadClients} download clients`,
          progress.users && `${progress.users} users`,
          progress.requests && `${progress.requests} requests`,
          progress.issues && `${progress.issues} issues`,
        ].filter(Boolean);
        await logActivity(db, {
          kind: 'import',
          message: `Imported from ${item.label}: ${parts.join(', ') || 'nothing new'} (${elapsedSec}s)`,
          data: progress,
        });
      }
      await maybeRecordImportCelebration(db);
    } catch { /* keep completed status intact */ }

    await emitQueueSnapshot(db).catch(() => undefined);
    return true;
  } catch (err) {
    if (committedComplete) return true;

    // If aborted due to cancel/pause/shutdown, honor the current requested state instead of marking failed.
    const control = await checkItemControl(db, item.id).catch(() => false as StreamControl);
    if (workerShuttingDown) {
      await db.query(
        `update import_queue set status = 'queued', phase = 'queued', progress = $2, updated_at = now()
         where id = $1 and status = 'running'`,
        [item.id, JSON.stringify(progress)],
      ).catch(() => undefined);
      return true;
    }
    if (ctrl.signal.aborted && control === 'cancel') {
      await db.query(
        `update import_queue set status = 'cancelled', phase = 'cancelled', progress = $2, finished_at = coalesce(finished_at, now()), updated_at = now()
         where id = $1 and status in ('running', 'cancelled')`,
        [item.id, JSON.stringify(progress)],
      ).catch(() => undefined);
      await emitQueueSnapshot(db).catch(() => undefined);
      return true;
    }
    if (ctrl.signal.aborted && control === 'pause') {
      await db.query(
        `update import_queue set status = 'paused', phase = 'importing', progress = $2, updated_at = now()
         where id = $1 and status in ('running', 'paused')`,
        [item.id, JSON.stringify(progress)],
      ).catch(() => undefined);
      await emitQueueSnapshot(db).catch(() => undefined);
      return true;
    }

    const msg = sanitizeError(err, cfg);
    await db.query(
      `update import_queue set status = 'failed', phase = 'failed', progress = $2, error = $3, finished_at = now(), updated_at = now()
       where id = $1 and status = 'running'`,
      [item.id, JSON.stringify(progress), msg],
    ).catch(() => undefined);
    await emitQueueSnapshot(db).catch(() => undefined);
    return true;
  } finally {
    activeControllers.delete(item.id);
  }
}

/**
 * Starts the dedicated sequential background import queue worker.
 * Returns an async shutdown function that signals active imports to checkpoint cleanly
 * and awaits loop termination before the Postgres pool is closed.
 */
export function startImportQueueWorker(db: pg.Pool, fetchImpl?: Fetch): () => Promise<void> {
  let stopped = false;
  workerShuttingDown = false;
  let resolveWait: (() => void) | null = null;

  const onWake = () => {
    const fn = resolveWait;
    resolveWait = null;
    fn?.();
  };
  queueWake.on('wake', onWake);

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        resolveWait = null;
        resolve();
      }, ms);
      timer.unref();
      resolveWait = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const loopDone = (async () => {
    await recoverStuckImportQueue(db).catch(() => undefined);
    while (!stopped) {
      const worked = await processNextImportQueueItem(db, fetchImpl).catch(() => false);
      if (stopped) break;
      if (!worked) await wait(5000);
    }
  })();

  return async () => {
    stopped = true;
    workerShuttingDown = true;
    queueWake.off('wake', onWake);
    onWake();
    for (const ctrl of activeControllers.values()) ctrl.abort();
    await loopDone.catch(() => undefined);
    activeControllers.clear();
  };
}

const SERVICE_ITEM_SCHEMA = {
  type: 'object',
  required: ['app'],
  additionalProperties: false,
  properties: {
    app: { enum: ['sonarr', 'radarr', 'lidarr', 'seerr', 'tautulli'] },
    label: { type: 'string', maxLength: 80 },
    url: { type: 'string', maxLength: 500 },
    apiKey: { type: 'string', maxLength: 500 },
    configDir: { type: 'string', maxLength: 1000 },
    databaseUrl: { type: 'string', maxLength: 1000 },
    dbPath: { type: 'string', maxLength: 1000 },
    stageId: { type: 'string', maxLength: 64 },
    originalFilename: { type: 'string', maxLength: 120 },
    serverId: { type: 'string', format: 'uuid' },
    userMap: { type: 'object', additionalProperties: { type: 'string', maxLength: 120 } },
    rootFolderMap: { type: 'object', additionalProperties: { type: 'string', maxLength: 1000 } },
    keepSyncing: { type: 'boolean' },
    estimatedCounts: { type: 'object', additionalProperties: { type: 'number' } },
    maskedSecrets: { type: 'integer', minimum: 0 },
    unsupported: { type: 'array', items: { type: 'string', maxLength: 200 }, maxItems: 200 },
    warnings: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 100 },
  },
} as const;

async function auditArrRootFolders(
  db: pg.Pool,
  app: ImportApp,
  rootPaths: string[],
): Promise<RootFolderProbeAudit[]> {
  if (!rootPaths.length) return [];
  const kind = app === 'radarr' ? 'movie' : app === 'lidarr' ? 'music' : 'series';
  const mounts = await detectContainerMounts();
  return Promise.all(
    rootPaths.map(async (sourcePath) => {
      const probe = await probeLocalDirectory(sourcePath);
      const suggestedMusePath = !probe.readable && probe.status === 'missing'
        ? (probe.caseMatch ?? (await suggestLocalPathForRemote(db, sourcePath, { kind, mounts })))
        : undefined;
      return {
        sourcePath,
        existsInMuse: probe.exists,
        readableInMuse: probe.readable,
        status: probe.status,
        ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
        ...(suggestedMusePath ? { suggestedMusePath } : {}),
      };
    }),
  );
}

async function readStoredStaged(db: pg.Pool): Promise<StoredStagedService[]> {
  const raw = await getSetting<StoredStagedService[]>(db, STAGED_SETTING_KEY);
  return Array.isArray(raw) ? raw : [];
}

async function writeStoredStaged(db: pg.Pool, items: StoredStagedService[]): Promise<void> {
  await setSetting(db, STAGED_SETTING_KEY, sealFields(items));
}

async function toPublicStagedList(db: pg.Pool, stored: StoredStagedService[]): Promise<PublicStagedService[]> {
  return Promise.all(
    stored.map(async (s) => {
      const rootFolderAudit = s.rootFolders?.length ? await auditArrRootFolders(db, s.app, s.rootFolders) : undefined;
      return {
        id: s.id,
        app: s.app,
        label: s.label,
        from: s.from,
        ...(s.version ? { version: s.version } : {}),
        keepSyncing: s.keepSyncing,
        counts: s.counts ?? {},
        ...(s.rootFolders ? { rootFolders: s.rootFolders } : {}),
        ...(rootFolderAudit ? { rootFolderAudit } : {}),
        ...(s.config.rootFolderMap ? { rootFolderMap: s.config.rootFolderMap } : {}),
        ...(s.downloadClients ? { downloadClients: s.downloadClients } : {}),
        ...(s.remotePathMappings ? { remotePathMappings: s.remotePathMappings } : {}),
        maskedSecrets: s.maskedSecrets ?? 0,
        unsupported: s.unsupported ?? [],
        warnings: s.warnings ?? [],
        createdAt: s.createdAt,
      };
    }),
  );
}

/** Reads persisted staged services with unsealed credentials for server-side cross-app directory verification (never return raw to browser). */
export async function loadStoredStagedServices(db: pg.Pool): Promise<StoredStagedService[]> {
  return readStoredStaged(db);
}

/** Updates a persisted staged service's rootFolderMap atomically (used by the Cross-App Directory Verifier). */
export async function updateStagedServiceRootFolderMap(
  db: pg.Pool,
  id: string,
  rootFolderMap: Record<string, string>,
): Promise<boolean> {
  const current = await readStoredStaged(db);
  const idx = current.findIndex((s) => s.id === id);
  if (idx < 0) return false;
  const clean = normalizeRootFolderMap(rootFolderMap);
  const cur = current[idx]!;
  const nextConfig = { ...cur.config };
  if (clean && Object.keys(clean).length) nextConfig.rootFolderMap = clean;
  else delete nextConfig.rootFolderMap;
  current[idx] = { ...cur, config: nextConfig };
  await writeStoredStaged(db, current);
  return true;
}

/** Persists a verified service into server-side staged storage (sealed in Postgres); idempotent on duplicate source. */
export async function saveStagedService(
  db: pg.Pool,
  input: EnqueueServiceInput & {
    version?: string;
    rootFolders?: string[];
    downloadClients?: ArrProbeDownloadClient[];
    remotePathMappings?: { host: string; remotePath: string; localPath: string }[];
  },
): Promise<{ item: PublicStagedService; items: PublicStagedService[]; duplicate: boolean }> {
  const prepared = await prepareServiceRow(db, input);
  const current = await readStoredStaged(db);
  const key = normalizeSourceKey(prepared.app, prepared.config);
  const existingIdx = current.findIndex((x) => normalizeSourceKey(x.app, x.config) === key);
  if (existingIdx >= 0) {
    const pub = await toPublicStagedList(db, current);
    return { item: pub[existingIdx]!, items: pub, duplicate: true };
  }
  const entry: StoredStagedService = {
    id: randomUUID(),
    app: prepared.app,
    label: prepared.label,
    from: sourceDisplayFrom(prepared.app, prepared.config),
    ...(input.version ? { version: input.version } : {}),
    config: prepared.config,
    keepSyncing: prepared.keepSyncing,
    counts: input.estimatedCounts ?? {},
    ...(input.rootFolders?.length ? { rootFolders: input.rootFolders } : {}),
    ...(input.downloadClients?.length ? { downloadClients: input.downloadClients } : {}),
    ...(input.remotePathMappings?.length ? { remotePathMappings: input.remotePathMappings } : {}),
    maskedSecrets: input.maskedSecrets ?? 0,
    unsupported: input.unsupported ?? [],
    warnings: input.warnings ?? [],
    createdAt: new Date().toISOString(),
  };
  const next = [...current, entry];
  await writeStoredStaged(db, next);
  const pub = await toPublicStagedList(db, next);
  return { item: pub[pub.length - 1]!, items: pub, duplicate: false };
}

export function registerImportQueueRoutes(app: FastifyInstance, { db, fetch: fetchImpl }: { db: pg.Pool; fetch?: Fetch }) {
  const requireAdmin = (req: { user?: Parameters<typeof can>[0] }, reply: { code: (n: number) => { send: (body: unknown) => unknown } }) => {
    if (!can(req.user, 'admin')) {
      reply.code(403).send({ error: 'Only admins can manage the import queue' });
      return false;
    }
    return true;
  };

  /** Fast connection test & lightweight library counts (~1s even for 300k+ episodes; never pulls episode/track files). */
  app.post<{
    Body: {
      app: ImportApp;
      url?: string;
      apiKey?: string;
      configDir?: string;
      databaseUrl?: string;
      dbPath?: string;
      serverId?: string;
      label?: string;
    };
  }>('/api/import/probe', {
    schema: {
      body: {
        type: 'object',
        required: ['app'],
        additionalProperties: false,
        properties: {
          app: { enum: ['sonarr', 'radarr', 'lidarr', 'seerr', 'tautulli'] },
          label: { type: 'string', maxLength: 80 },
          url: { type: 'string', pattern: '^https?://', maxLength: 500 },
          apiKey: { type: 'string', maxLength: 500 },
          configDir: { type: 'string', maxLength: 1000 },
          databaseUrl: { type: 'string', maxLength: 1000 },
          dbPath: { type: 'string', maxLength: 1000 },
          serverId: { type: 'string', format: 'uuid' },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const b = req.body;
    try {
      if (b.app === 'sonarr' || b.app === 'radarr' || b.app === 'lidarr') {
        if (!b.url || !b.apiKey) return reply.code(400).send({ error: 'Give the address and API key (Settings → General in the old app).' });
        const cleanUrl = validateAndSanitizeHttpUrl(b.url, APP_DEFAULT_LABELS[b.app]);
        const fn = b.app === 'sonarr' ? probeSonarr : b.app === 'radarr' ? probeRadarr : probeLidarr;
        const res = await fn({ url: cleanUrl, apiKey: b.apiKey.trim(), fetch: fetchImpl });
        const rootPaths = (res.rootFolders ?? []).map((r) => r.path);
        const rootFolderAudit = await auditArrRootFolders(db, b.app, rootPaths);
        return {
          ok: true,
          app: b.app,
          label: b.label?.trim() || res.instanceName || APP_DEFAULT_LABELS[b.app],
          version: res.version,
          from: cleanUrl,
          counts: res.counts,
          rootFolders: rootPaths,
          rootFolderAudit,
          downloadClients: res.downloadClients ?? [],
          remotePathMappings: res.remotePathMappings ?? [],
          maskedSecrets: res.maskedSecrets,
          unsupported: unsupportedFromProbe(res),
          warnings: res.warnings,
        };
      }
      if (b.app === 'seerr') {
        if (!b.configDir?.trim()) return reply.code(400).send({ error: 'Give the folder that holds Seerr’s settings.json.' });
        const res = await probeSeerrConfig(b.configDir.trim(), b.databaseUrl?.trim() || undefined);
        return {
          ok: true,
          app: 'seerr' as const,
          label: b.label?.trim() || res.detectedName,
          from: b.configDir.trim(),
          counts: res.counts,
          maskedSecrets: 0,
          unsupported: [] as string[],
          warnings: res.warnings,
        };
      }
      if (!b.dbPath?.trim()) return reply.code(400).send({ error: 'Give the path to tautulli.db (or upload a copy).' });
      const res = await probeTautulliDb(db, b.dbPath.trim(), b.serverId);
      return {
        ok: true,
        app: 'tautulli' as const,
        label: b.label?.trim() || 'Tautulli',
        from: b.dbPath.trim(),
        serverId: res.serverId,
        counts: res.counts,
        span: res.span,
        unmatchedUsers: res.unmatchedUsers,
        maskedSecrets: 0,
        unsupported: [] as string[],
        warnings: res.warnings,
      };
    } catch (err) {
      return reply.code(400).send({ error: sanitizeError(err, { apiKey: b.apiKey, databaseUrlSecret: b.databaseUrl }) });
    }
  });

  /** Persisted staged import services (sealed in Postgres so users can safely restart Docker at any step). */
  app.get('/api/import/staged', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const stored = await readStoredStaged(db);
    return { items: await toPublicStagedList(db, stored) };
  });

  app.post<{
    Body: EnqueueServiceInput & {
      version?: string;
      rootFolders?: string[];
      downloadClients?: ArrProbeDownloadClient[];
      remotePathMappings?: { host: string; remotePath: string; localPath: string }[];
    };
  }>('/api/import/staged', {
    schema: {
      body: {
        type: 'object',
        required: ['app'],
        additionalProperties: false,
        properties: {
          ...SERVICE_ITEM_SCHEMA.properties,
          version: { type: 'string', maxLength: 60 },
          rootFolders: { type: 'array', items: { type: 'string', maxLength: 1000 }, maxItems: 50 },
          downloadClients: { type: 'array', maxItems: 50 },
          remotePathMappings: { type: 'array', maxItems: 100 },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    try {
      const saved = await saveStagedService(db, req.body);
      if (saved.duplicate) {
        return reply.code(409).send({ error: `${saved.item.label} (${saved.item.from}) is already staged.` });
      }
      return reply.code(201).send({ item: saved.item, items: saved.items });
    } catch (err) {
      return reply.code(400).send({ error: sanitizeError(err) });
    }
  });

  app.patch<{
    Params: { id: string };
    Body: { label?: string; keepSyncing?: boolean; rootFolderMap?: Record<string, string> };
  }>('/api/import/staged/:id', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          label: { type: 'string', minLength: 1, maxLength: 80 },
          keepSyncing: { type: 'boolean' },
          rootFolderMap: { type: 'object', additionalProperties: { type: 'string', maxLength: 1000 } },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const current = await readStoredStaged(db);
    const idx = current.findIndex((x) => x.id === req.params.id);
    if (idx < 0) return reply.code(404).send({ error: 'Staged service not found' });
    const target = current[idx]!;
    const nextMap = req.body.rootFolderMap !== undefined
      ? normalizeRootFolderMap(req.body.rootFolderMap)
      : target.config.rootFolderMap;
    const nextConfig: StoredSourceConfig = { ...target.config };
    if (nextMap) nextConfig.rootFolderMap = nextMap;
    else delete nextConfig.rootFolderMap;
    const updated: StoredStagedService = {
      ...target,
      ...(req.body.label ? { label: req.body.label.trim().slice(0, 80) } : {}),
      ...(req.body.keepSyncing !== undefined && target.app !== 'tautulli' ? { keepSyncing: req.body.keepSyncing } : {}),
      config: nextConfig,
    };
    const next = [...current];
    next[idx] = updated;
    await writeStoredStaged(db, next);
    const pub = await toPublicStagedList(db, next);
    return { item: pub[idx], items: pub };
  });

  app.post<{ Body: { ids: string[] } }>('/api/import/staged/reorder', {
    schema: {
      body: {
        type: 'object',
        required: ['ids'],
        additionalProperties: false,
        properties: { ids: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', format: 'uuid' } } },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const current = await readStoredStaged(db);
    const byId = new Map(current.map((s) => [s.id, s]));
    const reordered: StoredStagedService[] = [];
    const seen = new Set<string>();
    for (const id of req.body.ids) {
      const hit = byId.get(id);
      if (hit && !seen.has(id)) {
        reordered.push(hit);
        seen.add(id);
      }
    }
    for (const s of current) {
      if (!seen.has(s.id)) reordered.push(s);
    }
    await writeStoredStaged(db, reordered);
    return { items: await toPublicStagedList(db, reordered) };
  });

  app.delete<{ Params: { id: string } }>('/api/import/staged/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const current = await readStoredStaged(db);
    const victim = current.find((x) => x.id === req.params.id);
    if (!victim) return reply.code(404).send({ error: 'Staged service not found' });
    const next = current.filter((x) => x.id !== req.params.id);
    await writeStoredStaged(db, next);
    await cleanupStagedFile(victim.config);
    return { items: await toPublicStagedList(db, next) };
  });

  app.post<{ Body?: { startImmediately?: boolean; ids?: string[] } }>('/api/import/staged/enqueue', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: {
          startImmediately: { type: 'boolean' },
          ids: { type: 'array', items: { type: 'string', format: 'uuid' }, maxItems: 50 },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const current = await readStoredStaged(db);
    const pickIds = req.body?.ids?.length ? new Set(req.body.ids) : null;
    const toEnqueue = pickIds ? current.filter((s) => pickIds.has(s.id)) : current;
    if (!toEnqueue.length) return reply.code(400).send({ error: 'No staged services to enqueue.' });

    const inputs: EnqueueServiceInput[] = toEnqueue.map((s) => {
      const stageId = s.config.stagedFile
        ? s.config.stagedFile.replace(/^.*[\\/]/, '').replace(/\.db$/, '')
        : undefined;
      return {
        app: s.app,
        label: s.label,
        ...(s.config.url ? { url: s.config.url } : {}),
        ...(s.config.apiKey ? { apiKey: s.config.apiKey } : {}),
        ...(s.config.configDir ? { configDir: s.config.configDir } : {}),
        ...(s.config.databaseUrlSecret ? { databaseUrl: s.config.databaseUrlSecret } : {}),
        ...(s.config.dbPath ? { dbPath: s.config.dbPath } : {}),
        ...(stageId ? { stageId } : {}),
        ...(s.config.originalFilename ? { originalFilename: s.config.originalFilename } : {}),
        ...(s.config.serverId ? { serverId: s.config.serverId } : {}),
        ...(s.config.userMap ? { userMap: s.config.userMap } : {}),
        ...(s.config.rootFolderMap ? { rootFolderMap: s.config.rootFolderMap } : {}),
        keepSyncing: s.keepSyncing,
        estimatedCounts: s.counts,
        maskedSecrets: s.maskedSecrets,
        unsupported: s.unsupported,
        warnings: s.warnings,
      };
    });

    try {
      const result = await enqueueImportServices(db, inputs, { startImmediately: req.body?.startImmediately });
      const sentIds = new Set(toEnqueue.map((s) => s.id));
      const remaining = current.filter((s) => !sentIds.has(s.id));
      await writeStoredStaged(db, remaining);
      return reply.code(201).send({
        ...result,
        items: await toPublicStagedList(db, remaining),
      });
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(code).send({ error: sanitizeError(err) });
    }
  });

  /** Upload and stage tautulli.db on persistent storage with fast SQLite probe so large watch histories can be queued asynchronously. */
  app.register(async (tautulliScope) => {
    tautulliScope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 512 * 2 ** 20 }, (_req, body, done) => done(null, body));
    tautulliScope.post<{ Querystring: { serverId?: string; filename?: string } }>('/api/import/tautulli/stage', async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.subarray(0, 15).toString() !== 'SQLite format 3') {
        return reply.code(400).send({ error: 'That doesn’t look like a SQLite database file (tautulli.db).' });
      }
      const stageId = randomUUID();
      const dir = uploadsDir();
      const dest = stagedPathFor(stageId);
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(dest, body);
        const res = await probeTautulliDb(db, dest, req.query.serverId);
        return {
          ok: true,
          stageId,
          app: 'tautulli' as const,
          label: 'Tautulli',
          from: req.query.filename?.slice(0, 120) || 'tautulli.db',
          serverId: res.serverId,
          counts: res.counts,
          span: res.span,
          unmatchedUsers: res.unmatchedUsers,
          maskedSecrets: 0,
          unsupported: [] as string[],
          warnings: res.warnings,
        };
      } catch (err) {
        await rm(dest, { force: true }).catch(() => undefined);
        return reply.code(400).send({ error: sanitizeError(err) });
      }
    });
  });

  /** Explicitly dispose an unclaimed staged Tautulli upload when the user cancels or removes it before queuing. */
  app.delete<{ Params: { stageId: string } }>('/api/import/tautulli/stage/:stageId', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!UUID_RE.test(req.params.stageId)) return reply.code(400).send({ error: 'Invalid stage ID' });
    const target = stagedPathFor(req.params.stageId);
    const [{ rows }, persistedStaged] = await Promise.all([
      db.query<{ source_config: StoredSourceConfig }>(`select source_config from import_queue`),
      readStoredStaged(db),
    ]);
    if (rows.some((r) => r.source_config?.stagedFile === target) || persistedStaged.some((s) => s.config?.stagedFile === target)) {
      return reply.code(409).send({ error: 'Uploaded file is attached to a queued or staged import.' });
    }
    await rm(target, { force: true }).catch(() => undefined);
    return reply.code(204).send();
  });

  /** List the persistent sequential import queue with live progress and summary stats. */
  app.get('/api/import/queue', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return getImportQueueSnapshot(db);
  });

  /** Add one or multiple verified services to the sequential import queue. */
  app.post<{ Body: { items?: EnqueueServiceInput[]; startImmediately?: boolean } & Partial<EnqueueServiceInput> }>('/api/import/queue', {
    schema: {
      body: {
        oneOf: [
          {
            type: 'object',
            required: ['items'],
            additionalProperties: false,
            properties: {
              items: { type: 'array', minItems: 1, maxItems: 25, items: SERVICE_ITEM_SCHEMA },
              startImmediately: { type: 'boolean' },
            },
          },
          SERVICE_ITEM_SCHEMA,
        ],
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = req.body;
    const items = Array.isArray(body.items) ? body.items : [body as EnqueueServiceInput];
    try {
      const result = await enqueueImportServices(db, items, { startImmediately: body.startImmediately });
      return reply.code(201).send(result);
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode ?? 400;
      return reply.code(code).send({ error: sanitizeError(err) });
    }
  });

  /** Pause the entire sequential import queue at the next safe batch checkpoint. */
  app.post('/api/import/queue/pause', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await setSetting(db, PAUSED_SETTING_KEY, true);
    return emitQueueSnapshot(db);
  });

  /** Resume the sequential import queue (and move paused items back into queued order). */
  app.post('/api/import/queue/resume', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await setSetting(db, PAUSED_SETTING_KEY, false);
    await db.query(`update import_queue set status = 'queued', updated_at = now() where status = 'paused'`);
    wakeImportQueue();
    return emitQueueSnapshot(db);
  });

  /** Reorder queued/paused items so the user controls which service imports first. */
  app.post<{ Body: { ids: string[] } }>('/api/import/queue/reorder', {
    schema: {
      body: {
        type: 'object',
        required: ['ids'],
        additionalProperties: false,
        properties: {
          ids: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', format: 'uuid' } },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { ids } = req.body;
    const client = await db.connect();
    try {
      await client.query('begin');
      for (let i = 0; i < ids.length; i++) {
        await client.query(`update import_queue set position = $2, updated_at = now() where id = $1`, [ids[i], i + 1]);
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return emitQueueSnapshot(db);
  });

  /** Clear completed, failed, and cancelled rows from the import queue view. */
  app.delete('/api/import/queue/completed', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { rows } = await db.query<{ source_config: StoredSourceConfig }>(
      `delete from import_queue where status in ('completed', 'failed', 'cancelled') returning source_config`,
    );
    for (const r of rows) await cleanupStagedFile(r.source_config);
    return emitQueueSnapshot(db);
  });

  /** Pause a single queued or running item (other queued items continue sequentially). */
  app.post<{ Params: { id: string } }>('/api/import/queue/:id/pause', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid queue item ID' });
    const { rowCount } = await db.query(
      `update import_queue set status = 'paused', updated_at = now() where id = $1 and status in ('queued', 'running')`,
      [req.params.id],
    );
    if (!rowCount) return reply.code(404).send({ error: 'Queue item not found or not pauseable' });
    return emitQueueSnapshot(db);
  });

  /** Resume a paused item and wake the worker. */
  app.post<{ Params: { id: string } }>('/api/import/queue/:id/resume', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid queue item ID' });
    const { rowCount } = await db.query(
      `update import_queue set status = 'queued', updated_at = now() where id = $1 and status = 'paused'`,
      [req.params.id],
    );
    if (!rowCount) return reply.code(404).send({ error: 'Queue item not found or not paused' });
    await setSetting(db, PAUSED_SETTING_KEY, false);
    await setSetting(db, CELEBRATION_SETTING_KEY, null);
    wakeImportQueue();
    return emitQueueSnapshot(db);
  });

  /** Retry a failed or cancelled item (preserves checkpoint on failure unless resetProgress is set). */
  app.post<{ Params: { id: string }; Body?: { resetProgress?: boolean } }>('/api/import/queue/:id/retry', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid queue item ID' });
    const { rows: [existing] } = await db.query<ImportQueueRow>(
      `select id, status, progress, source_config from import_queue where id = $1`,
      [req.params.id],
    );
    if (!existing) return reply.code(404).send({ error: 'Queue item not found' });
    if (existing.status !== 'failed' && existing.status !== 'cancelled') {
      return reply.code(400).send({ error: 'Only failed or cancelled imports can be retried' });
    }
    // Verify staged upload still exists before accepting retry.
    if (existing.source_config?.stagedFile) {
      const ok = await stat(existing.source_config.stagedFile).then((s) => s.isFile(), () => false);
      if (!ok) return reply.code(400).send({ error: 'The uploaded tautulli.db file is no longer available. Upload a fresh copy to retry.' });
    }
    const reset = Boolean(req.body?.resetProgress) || existing.status === 'cancelled';
    const nextProgress = defaultProgress(existing.progress);
    if (reset) {
      nextProgress.processedItems = 0;
      nextProgress.processedFiles = 0;
      nextProgress.checkpoint = { offset: 0, settingsApplied: false };
    }
    await db.query(
      `update import_queue set status = 'queued', phase = 'queued', error = null, finished_at = null, progress = $2, updated_at = now() where id = $1`,
      [req.params.id, JSON.stringify(nextProgress)],
    );
    await setSetting(db, PAUSED_SETTING_KEY, false);
    await setSetting(db, CELEBRATION_SETTING_KEY, null);
    wakeImportQueue();
    return emitQueueSnapshot(db);
  });

  /** Cancel a queued, paused, or running import item immediately (keeps staged file so Retry still works until removed). */
  app.post<{ Params: { id: string } }>('/api/import/queue/:id/cancel', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid queue item ID' });
    const { rowCount } = await db.query(
      `update import_queue set status = 'cancelled', phase = 'cancelled', finished_at = now(), updated_at = now()
       where id = $1 and status in ('queued', 'running', 'paused')`,
      [req.params.id],
    );
    if (!rowCount) return reply.code(404).send({ error: 'Queue item not found or already finished' });
    activeControllers.get(req.params.id)?.abort();
    await maybeRecordImportCelebration(db).catch(() => undefined);
    return emitQueueSnapshot(db);
  });

  /** Fetch the undismissed next-login import completion celebration summary, if any. */
  app.get('/api/import/celebration', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const raw = await getSetting<ImportCelebration | null>(db, CELEBRATION_SETTING_KEY);
    return { celebration: raw && !raw.dismissedAt ? raw : null };
  });

  /** Dismiss the import completion celebration so it does not show again until a future import completes. */
  app.post<{ Body?: { id?: string } }>('/api/import/celebration/dismiss', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: { id: { type: 'string', maxLength: 64 } },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const raw = await getSetting<ImportCelebration | null>(db, CELEBRATION_SETTING_KEY);
    if (raw && !raw.dismissedAt && (!req.body?.id || req.body.id === raw.id)) {
      await setSetting(db, CELEBRATION_SETTING_KEY, { ...raw, dismissedAt: new Date().toISOString() });
    }
    const queue = await emitQueueSnapshot(db);
    return { ok: true, queue };
  });

  /** Delete an item from the import queue (aborts if currently running and removes any staged Tautulli file). */
  app.delete<{ Params: { id: string } }>('/api/import/queue/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid queue item ID' });
    const { rows: [deleted] } = await db.query<{ status: ImportQueueStatus; source_config: StoredSourceConfig }>(
      `delete from import_queue where id = $1 returning status, source_config`,
      [req.params.id],
    );
    if (!deleted) return reply.code(404).send({ error: 'Queue item not found' });
    activeControllers.get(req.params.id)?.abort();
    await cleanupStagedFile(deleted.source_config);
    if (deleted.status === 'queued' || deleted.status === 'running' || deleted.status === 'paused' || deleted.status === 'failed') {
      await maybeRecordImportCelebration(db).catch(() => undefined);
    }
    return emitQueueSnapshot(db);
  });
}
