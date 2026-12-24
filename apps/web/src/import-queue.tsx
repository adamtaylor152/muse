// Shared multi-service API key collector, sequential background import queue monitor, top setup banner, and next-login celebration.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { api, bytes, useApi, useLive } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { reloadLibrary, toast } from './library.ts';
import { StatusPill } from './settings-primitives.tsx';

export type ImportAppId = 'sonarr' | 'radarr' | 'lidarr' | 'seerr' | 'tautulli';

export type TautulliUser = { userId: string; username: string; friendlyName?: string; plays: number };

export type RootFolderProbeAudit = {
  sourcePath: string;
  existsInMuse: boolean;
  readableInMuse: boolean;
  status: string;
  errorCode?: string;
  suggestedMusePath?: string;
};

export type ArrProbeDownloadClient = {
  name: string;
  implementation: string;
  url?: string;
  host?: string;
  port?: number;
  category?: string;
  enabled: boolean;
  masked: boolean;
};

export type ImportProbeRes = {
  ok: true;
  app: ImportAppId;
  label: string;
  version?: string;
  from: string;
  stageId?: string;
  serverId?: string;
  counts: Record<string, number>;
  rootFolders?: string[];
  rootFolderAudit?: RootFolderProbeAudit[];
  downloadClients?: ArrProbeDownloadClient[];
  remotePathMappings?: { host: string; remotePath: string; localPath: string }[];
  span?: { from: string; to: string };
  unmatchedUsers?: TautulliUser[];
  maskedSecrets: number;
  unsupported: string[];
  warnings: string[];
};

export type StagedImportService = {
  localId: string;
  persisted?: boolean;
  app: ImportAppId;
  label: string;
  from: string;
  version?: string;
  url?: string;
  apiKey?: string;
  configDir?: string;
  databaseUrl?: string;
  dbPath?: string;
  stageId?: string;
  originalFilename?: string;
  serverId?: string;
  userMap?: Record<string, string>;
  rootFolders?: string[];
  rootFolderAudit?: RootFolderProbeAudit[];
  rootFolderMap?: Record<string, string>;
  downloadClients?: ArrProbeDownloadClient[];
  remotePathMappings?: { host: string; remotePath: string; localPath: string }[];
  keepSyncing: boolean;
  counts: Record<string, number>;
  maskedSecrets: number;
  unsupported: string[];
  warnings: string[];
};

type PublicStagedServiceRes = {
  id: string;
  app: ImportAppId;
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

function fromPublicStaged(s: PublicStagedServiceRes): StagedImportService {
  return {
    localId: s.id,
    persisted: true,
    app: s.app,
    label: s.label,
    from: s.from,
    version: s.version,
    keepSyncing: s.keepSyncing,
    counts: s.counts ?? {},
    rootFolders: s.rootFolders,
    rootFolderAudit: s.rootFolderAudit,
    rootFolderMap: s.rootFolderMap,
    downloadClients: s.downloadClients,
    remotePathMappings: s.remotePathMappings,
    maskedSecrets: s.maskedSecrets ?? 0,
    unsupported: s.unsupported ?? [],
    warnings: s.warnings ?? [],
  };
}

export type ImportQueueStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';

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
};

export type ImportQueueItem = {
  id: string;
  position: number;
  app: ImportAppId;
  label: string;
  from: string;
  keepSyncing: boolean;
  status: ImportQueueStatus;
  phase: string;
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
  app: ImportAppId;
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
  revision?: number;
  paused: boolean;
  activeId: string | null;
  celebration?: ImportCelebration | null;
  connectedServers?: ConnectedServersSummary;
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
  items: ImportQueueItem[];
};

export type DetectedImportApp = {
  id: string;
  kind: string;
  name: string;
  url: string;
  detail?: string;
};

export const IMPORT_SERVICE_META: {
  id: ImportAppId;
  name: string;
  tagline: string;
  placeholder: string;
  mediaHint?: 'movie' | 'tv' | 'music';
}[] = [
  { id: 'sonarr', name: 'Sonarr', tagline: 'TV shows, seasons and episode files', placeholder: 'http://127.0.0.1:8989', mediaHint: 'tv' },
  { id: 'radarr', name: 'Radarr', tagline: 'Movies, files, collections and profiles', placeholder: 'http://127.0.0.1:7878', mediaHint: 'movie' },
  { id: 'lidarr', name: 'Lidarr', tagline: 'Artists, albums and lossless tracks', placeholder: 'http://127.0.0.1:8686', mediaHint: 'music' },
  { id: 'seerr', name: 'Seerr / Overseerr', tagline: 'Household users, requests and watchlists', placeholder: '/config/seerr' },
  { id: 'tautulli', name: 'Tautulli', tagline: 'Historical Plex watch and play stats', placeholder: '/config/tautulli/tautulli.db' },
];

export const IMPORT_COUNT_LABEL: Record<string, string> = {
  movies: 'movies',
  series: 'shows',
  artists: 'artists',
  albums: 'albums',
  seasons: 'seasons',
  episodes: 'episodes',
  files: 'files',
  rootFolders: 'folders',
  indexers: 'indexers',
  downloadClients: 'download clients',
  qualityProfiles: 'quality targets',
  customFormats: 'custom formats',
  metadataProfiles: 'metadata profiles',
  users: 'people',
  requests: 'requests',
  issues: 'issues',
  watchlist: 'watchlist items',
  plays: 'plays',
  tracks: 'tracks',
  tags: 'tags',
};

const PHASE_LABEL: Record<string, string> = {
  queued: 'Waiting in queue',
  connecting: 'Connecting to service…',
  settings: 'Importing folders, quality profiles and integrations…',
  reading: 'Reading source database…',
  importing: 'Importing library items and files…',
  finalizing: 'Finalizing and registering sync…',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

const ITEM_UNIT: Record<ImportAppId, string> = {
  sonarr: 'shows',
  radarr: 'movies',
  lidarr: 'artists',
  seerr: 'records',
  tautulli: 'plays',
};

export function formatCountsSummary(counts?: Record<string, number>, maxParts = 4): string {
  if (!counts) return '';
  // Prefer showing `episodes` over redundant `files` for Sonarr when both are identical.
  const entries = Object.entries(counts).filter(([k, n]) => {
    if (!n || n <= 0) return false;
    if (k === 'files' && counts.episodes && counts.episodes === n) return false;
    return true;
  });
  return entries
    .slice(0, maxParts)
    .map(([k, n]) => `${n.toLocaleString()} ${IMPORT_COUNT_LABEL[k] ?? k}`)
    .join(' · ');
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 1) return '<1s';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function estimateEta(item: ImportQueueItem): string | null {
  if (item.status !== 'running' || !item.startedAt) return null;
  const done = item.progress.processedItems;
  const total = item.progress.totalItems;
  if (done <= 0 || total <= done) return null;
  const elapsedSec = (Date.now() - Date.parse(item.startedAt)) / 1000;
  if (elapsedSec < 3) return null;
  const rate = done / elapsedSec;
  if (rate <= 0) return null;
  return `~${formatDuration((total - done) / rate)} left`;
}

function statusTone(status: ImportQueueStatus): 'ok' | 'warn' | 'bad' | 'info' | 'muted' {
  if (status === 'completed') return 'ok';
  if (status === 'running') return 'info';
  if (status === 'paused') return 'warn';
  if (status === 'failed') return 'bad';
  return 'muted';
}

function statusLabel(status: ImportQueueStatus): string {
  if (status === 'running') return 'Importing';
  if (status === 'queued') return 'Queued';
  if (status === 'paused') return 'Paused';
  if (status === 'completed') return 'Done';
  if (status === 'failed') return 'Failed';
  return 'Cancelled';
}

/** Live hook subscribed to SSE `import-queue` events with monotonic revision guarding so older HTTP responses never overwrite newer live snapshots. */
export function useImportQueue(enabled = true) {
  const [data, setData] = useState<ImportQueueSnapshot | null>(null);
  const [error, setError] = useState<string>();
  const completedCountRef = useRef<number | null>(null);
  const latestRevRef = useRef(0);

  const applySnapshot = useCallback((snap: ImportQueueSnapshot | null) => {
    if (!snap) {
      latestRevRef.current = 0;
      setData(null);
      return;
    }
    const rev = snap.revision ?? 0;
    if (rev > 0 && rev < latestRevRef.current) return;
    if (rev > latestRevRef.current) latestRevRef.current = rev;
    setData(snap);
    setError(undefined);
    const prev = completedCountRef.current;
    if (prev !== null && snap.summary.completed > prev) {
      void reloadLibrary().catch(() => undefined);
    }
    completedCountRef.current = snap.summary.completed;
  }, []);

  const reload = useCallback(async () => {
    if (!enabled) return;
    try {
      const snap = await api<ImportQueueSnapshot>('/import/queue');
      applySnapshot(snap);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [enabled, applySnapshot]);

  useEffect(() => {
    if (!enabled) {
      applySnapshot(null);
      return;
    }
    void reload();
    const onSignedIn = () => { void reload(); };
    window.addEventListener('muse:signed-in', onSignedIn);
    return () => { window.removeEventListener('muse:signed-in', onSignedIn); };
  }, [enabled, reload, applySnapshot]);

  useLive(
    useCallback(
      (type: string, payload: unknown) => {
        if (!enabled || type !== 'import-queue' || !payload || typeof payload !== 'object') return;
        applySnapshot(payload as ImportQueueSnapshot);
      },
      [enabled, applySnapshot],
    ),
  );

  return { queue: data, error, reload, setQueue: applySnapshot };
}

/** Persisted staged import services hydrated from Postgres so Docker restarts & browser refreshes never lose staged apps. */
export function usePersistedStagedImports(enabled = true) {
  const [staged, setStaged] = useState<StagedImportService[]>([]);
  const [loaded, setLoaded] = useState(false);

  const reload = useCallback(async () => {
    if (!enabled) return;
    try {
      const res = await api<{ items: PublicStagedServiceRes[] }>('/import/staged');
      setStaged((res.items ?? []).map(fromPublicStaged));
    } catch {
      // Keep current list on transient error.
    } finally {
      setLoaded(true);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setStaged([]);
      setLoaded(false);
      return;
    }
    void reload();
  }, [enabled, reload]);

  return { staged, setStaged, loaded, reload };
}

export function stagedToEnqueuePayload(items: StagedImportService[]) {
  return items.map((s) => ({
    app: s.app,
    label: s.label,
    ...(s.url ? { url: s.url } : {}),
    ...(s.apiKey ? { apiKey: s.apiKey } : {}),
    ...(s.configDir ? { configDir: s.configDir } : {}),
    ...(s.databaseUrl ? { databaseUrl: s.databaseUrl } : {}),
    ...(s.dbPath ? { dbPath: s.dbPath } : {}),
    ...(s.stageId ? { stageId: s.stageId } : {}),
    ...(s.originalFilename ? { originalFilename: s.originalFilename } : {}),
    ...(s.serverId ? { serverId: s.serverId } : {}),
    ...(s.userMap && Object.keys(s.userMap).length ? { userMap: s.userMap } : {}),
    ...(s.rootFolderMap && Object.keys(s.rootFolderMap).length ? { rootFolderMap: s.rootFolderMap } : {}),
    keepSyncing: s.keepSyncing,
    estimatedCounts: s.counts,
    maskedSecrets: s.maskedSecrets,
    unsupported: s.unsupported,
    warnings: s.warnings,
  }));
}

/** Enqueues all staged services (using server-side sealed credentials for persisted items). */
export async function enqueueAllStagedServices(
  items: StagedImportService[],
  startImmediately: boolean,
): Promise<{ added: ImportQueueItem[]; queue: ImportQueueSnapshot; remaining: StagedImportService[] }> {
  const persisted = items.filter((s) => s.persisted);
  const localOnly = items.filter((s) => !s.persisted);
  let lastQueue: ImportQueueSnapshot | null = null;
  const added: ImportQueueItem[] = [];
  let remaining: StagedImportService[] = [];

  if (persisted.length > 0) {
    const res = await api<{ added: ImportQueueItem[]; queue: ImportQueueSnapshot; items?: PublicStagedServiceRes[] }>('/import/staged/enqueue', {
      json: { startImmediately, ids: persisted.map((s) => s.localId) },
    });
    added.push(...res.added);
    lastQueue = res.queue;
    remaining = (res.items ?? []).map(fromPublicStaged);
  }
  if (localOnly.length > 0) {
    const res = await api<{ added: ImportQueueItem[]; queue: ImportQueueSnapshot }>('/import/queue', {
      json: { items: stagedToEnqueuePayload(localOnly), startImmediately },
    });
    added.push(...res.added);
    lastQueue = res.queue;
  }
  if (!lastQueue) throw new Error('No staged services to enqueue.');
  return { added, queue: lastQueue, remaining };
}

/**
 * Wizard-like multi-service API key collector.
 * Verifies each service in ~1s via lightweight probe, lets the user stage multiple services
 * (including multiple instances like Sonarr + Sonarr 4K), reorder them, and launch sequential background imports.
 */
export function ServiceQueueCollector({
  detected = [],
  servers = [],
  mediaFocus,
  liveQueue,
  staged,
  onStagedChange,
  onEnqueued,
  busyExternal = false,
  compact = false,
}: {
  detected?: DetectedImportApp[];
  servers?: { id: string; kind: string; name: string }[];
  mediaFocus?: ('movie' | 'tv' | 'music')[];
  liveQueue?: ImportQueueSnapshot | null;
  staged: StagedImportService[];
  onStagedChange: (next: StagedImportService[]) => void;
  onEnqueued?: (queue: ImportQueueSnapshot) => void;
  busyExternal?: boolean;
  compact?: boolean;
}) {
  const orderedServices = useMemo(() => {
    const focus = new Set(mediaFocus ?? ['tv', 'movie', 'music']);
    const detectedKinds = new Set(detected.map((d) => d.kind));
    return [...IMPORT_SERVICE_META].sort((a, b) => {
      const aDet = detectedKinds.has(a.id) ? 1 : 0;
      const bDet = detectedKinds.has(b.id) ? 1 : 0;
      if (aDet !== bDet) return bDet - aDet;
      const aFocus = a.mediaHint && focus.has(a.mediaHint) ? 1 : 0;
      const bFocus = b.mediaHint && focus.has(b.mediaHint) ? 1 : 0;
      if (aFocus !== bFocus) return bFocus - aFocus;
      return 0;
    });
  }, [detected, mediaFocus]);

  const [activeApp, setActiveApp] = useState<ImportAppId>(() => orderedServices[0]?.id ?? 'sonarr');
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [configDir, setConfigDir] = useState('');
  const [databaseUrl, setDatabaseUrl] = useState('');
  const [dbPath, setDbPath] = useState('');
  const [keepSyncing, setKeepSyncing] = useState(true);
  const [probing, setProbing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const [pendingTautulli, setPendingTautulli] = useState<{
    probe: ImportProbeRes;
    dbPath?: string;
    stageId?: string;
    originalFilename?: string;
  } | null>(null);
  const [userMap, setUserMap] = useState<Record<string, string>>({});
  const [customUserMap, setCustomUserMap] = useState<Record<string, boolean>>({});

  const urlTouchedRef = useRef(false);
  const probeReqRef = useRef(0);
  const locked = starting || busyExternal;
  const plexServers = useMemo(() => servers.filter((s) => s.kind === 'plex'), [servers]);

  const disposeStage = (stageId?: string) => {
    if (!stageId) return;
    void api(`/import/tautulli/stage/${encodeURIComponent(stageId)}`, { method: 'DELETE' }).catch(() => undefined);
  };
  const [serverId, setServerId] = useState(() => plexServers[0]?.id ?? '');

  const { data: users } = useApi<{ id: string; username: string; plexId?: string | null }[]>(
    activeApp === 'tautulli' ? '/users' : null,
  );

  useEffect(() => {
    if (plexServers.length === 0) {
      if (serverId) setServerId('');
    } else if (!plexServers.some((s) => s.id === serverId)) {
      setServerId(plexServers[0]!.id);
    }
  }, [plexServers, serverId]);

  const effectiveServerId = serverId || plexServers[0]?.id || '';
  const detectedForApp = detected.find((d) => d.kind === activeApp);

  useEffect(() => {
    if (!urlTouchedRef.current && !url && detectedForApp?.url) {
      setUrl(detectedForApp.url);
    }
  }, [detectedForApp?.url, url]);

  const activeMeta = IMPORT_SERVICE_META.find((m) => m.id === activeApp)!;

  const selectService = (next: ImportAppId) => {
    if (locked) return;
    probeReqRef.current += 1;
    if (pendingTautulli?.stageId) disposeStage(pendingTautulli.stageId);
    urlTouchedRef.current = false;
    setActiveApp(next);
    setLabel('');
    setApiKey('');
    setDatabaseUrl('');
    setError(undefined);
    setPendingTautulli(null);
    setUserMap({});
    setCustomUserMap({});
    setProbing(false);
    const hit = detected.find((d) => d.kind === next);
    setUrl(hit?.url ?? '');
  };

  const configuredApps = useMemo(() => {
    const s = new Set<ImportAppId>();
    for (const item of staged) s.add(item.app);
    for (const item of liveQueue?.items ?? []) {
      if (item.status !== 'cancelled') s.add(item.app);
    }
    return s;
  }, [staged, liveQueue?.items]);

  const advanceToNextService = (justAdded: ImportAppId, nextStaged: StagedImportService[]) => {
    const taken = new Set<ImportAppId>([...configuredApps, justAdded, ...nextStaged.map((x) => x.app)]);
    // Prefer advancing to the next unconfigured *arr or Seerr service so collecting API keys flows smoothly.
    const next = orderedServices.find((m) => !taken.has(m.id) && (m.id !== 'tautulli' || plexServers.length > 0));
    if (next) {
      selectService(next.id);
    } else {
      setLabel('');
      setApiKey('');
      setDatabaseUrl('');
      setPendingTautulli(null);
    }
  };

  const [savingStagedId, setSavingStagedId] = useState<string | null>(null);
  const [mapDrafts, setMapDrafts] = useState<Record<string, Record<string, string>>>({});
  const [browseTarget, setBrowseTarget] = useState<{ itemId: string; sourcePath: string } | null>(null);
  const [browseData, setBrowseData] = useState<{ path: string; parent: string | null; entries: { name: string; path: string }[]; quick: { path: string; label: string }[] } | null>(null);
  const [browsing, setBrowsing] = useState(false);

  const openPathBrowser = async (itemId: string, sourcePath: string, initialPath?: string) => {
    setBrowseTarget({ itemId, sourcePath });
    setBrowsing(true);
    try {
      const qs = initialPath ? `?path=${encodeURIComponent(initialPath)}` : '';
      const res = await api<{ path: string; parent: string | null; entries: { name: string; path: string }[]; quick: { path: string; label: string }[] }>(`/library-import/browse${qs}`);
      setBrowseData(res);
    } catch {
      const res = await api<{ path: string; parent: string | null; entries: { name: string; path: string }[]; quick: { path: string; label: string }[] }>('/library-import/browse').catch(() => null);
      setBrowseData(res);
    } finally {
      setBrowsing(false);
    }
  };

  const persistStagedRootMap = async (item: StagedImportService, nextMap: Record<string, string>) => {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(nextMap)) {
      const trimmed = v.trim();
      if (trimmed && trimmed !== k) clean[k] = trimmed;
    }
    setSavingStagedId(item.localId);
    try {
      if (item.persisted) {
        const res = await api<{ items: PublicStagedServiceRes[] }>(`/import/staged/${encodeURIComponent(item.localId)}`, {
          method: 'PATCH',
          json: { rootFolderMap: clean },
        });
        onStagedChange((res.items ?? []).map(fromPublicStaged));
      } else {
        onStagedChange(staged.map((s) => (s.localId === item.localId ? { ...s, rootFolderMap: Object.keys(clean).length ? clean : undefined } : s)));
      }
      toast(`Saved folder mapping for ${item.label}.`);
    } catch (err) {
      toast((err as Error).message || 'Could not save folder mapping.');
    } finally {
      setSavingStagedId(null);
    }
  };

  const appendVerifiedService = async (entry: StagedImportService) => {
    const dup = staged.some(
      (x) => x.app === entry.app && x.from.replace(/\/+$/, '').toLowerCase() === entry.from.replace(/\/+$/, '').toLowerCase(),
    );
    if (dup) {
      setError(`${entry.label} (${entry.from}) is already staged below.`);
      return;
    }
    // Auto-populate suggested Muse paths for any *arr root folders that don't match container paths.
    const autoMap: Record<string, string> = { ...(entry.rootFolderMap ?? {}) };
    for (const r of entry.rootFolderAudit ?? []) {
      if (!r.readableInMuse && r.suggestedMusePath && !autoMap[r.sourcePath]) {
        autoMap[r.sourcePath] = r.suggestedMusePath;
      }
    }
    const payload = {
      ...stagedToEnqueuePayload([{ ...entry, rootFolderMap: Object.keys(autoMap).length ? autoMap : undefined }])[0]!,
      ...(entry.version ? { version: entry.version } : {}),
      ...(entry.rootFolders?.length ? { rootFolders: entry.rootFolders } : {}),
      ...(entry.downloadClients?.length ? { downloadClients: entry.downloadClients } : {}),
      ...(entry.remotePathMappings?.length ? { remotePathMappings: entry.remotePathMappings } : {}),
    };
    const saved = await api<{ item: PublicStagedServiceRes; items: PublicStagedServiceRes[] }>('/import/staged', { json: payload });
    const next = (saved.items ?? []).map(fromPublicStaged);
    onStagedChange(next);
    const summary = formatCountsSummary(entry.counts, 2);
    const unmapped = (entry.rootFolderAudit ?? []).filter((r) => !r.readableInMuse && !autoMap[r.sourcePath]).length;
    toast(
      unmapped > 0
        ? `Verified and saved ${entry.label} — map ${unmapped} folder path${unmapped === 1 ? '' : 's'} below before starting.`
        : `Verified and saved ${entry.label}${summary ? ` (${summary})` : ''} — ready to queue.`,
    );
    advanceToNextService(entry.app, next);
  };

  const verifyAndStage = async (e: FormEvent) => {
    e.preventDefault();
    if (locked) return;
    const reqId = ++probeReqRef.current;
    setProbing(true);
    setError(undefined);
    try {
      const body =
        activeApp === 'seerr'
          ? {
              app: activeApp,
              ...(label.trim() ? { label: label.trim() } : {}),
              configDir: configDir.trim(),
              ...(databaseUrl.trim() ? { databaseUrl: databaseUrl.trim() } : {}),
            }
          : activeApp === 'tautulli'
            ? {
                app: activeApp,
                ...(label.trim() ? { label: label.trim() } : {}),
                dbPath: dbPath.trim(),
                ...(effectiveServerId ? { serverId: effectiveServerId } : {}),
              }
            : {
                app: activeApp,
                ...(label.trim() ? { label: label.trim() } : {}),
                url: url.trim(),
                apiKey: apiKey.trim(),
              };

      const res = await api<ImportProbeRes>('/import/probe', { json: body });
      if (probeReqRef.current !== reqId) return;
      if (activeApp === 'tautulli' && res.unmatchedUsers && res.unmatchedUsers.length > 0) {
        setPendingTautulli({ probe: res, dbPath: dbPath.trim() });
        setUserMap({});
        setCustomUserMap({});
        return;
      }

      await appendVerifiedService({
        localId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        app: res.app,
        label: res.label,
        from: res.from,
        version: res.version,
        ...(activeApp === 'seerr'
          ? { configDir: configDir.trim(), ...(databaseUrl.trim() ? { databaseUrl: databaseUrl.trim() } : {}) }
          : activeApp === 'tautulli'
            ? { dbPath: dbPath.trim(), serverId: res.serverId ?? effectiveServerId }
            : { url: url.trim(), apiKey: apiKey.trim() }),
        keepSyncing: activeApp === 'tautulli' ? false : keepSyncing,
        counts: res.counts,
        rootFolders: res.rootFolders,
        rootFolderAudit: res.rootFolderAudit,
        downloadClients: res.downloadClients,
        remotePathMappings: res.remotePathMappings,
        maskedSecrets: res.maskedSecrets,
        unsupported: res.unsupported,
        warnings: res.warnings,
      });
    } catch (err) {
      if (probeReqRef.current === reqId) setError((err as Error).message);
    } finally {
      if (probeReqRef.current === reqId) setProbing(false);
    }
  };

  const uploadTautulli = async (file: File) => {
    if (locked) return;
    const reqId = ++probeReqRef.current;
    setProbing(true);
    setError(undefined);
    try {
      const params = new URLSearchParams();
      if (effectiveServerId) params.set('serverId', effectiveServerId);
      if (file.name) params.set('filename', file.name);
      const qs = params.toString() ? `?${params.toString()}` : '';
      const res = await fetch(`api/import/tautulli/stage${qs}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      const probe = data as ImportProbeRes;
      if (probeReqRef.current !== reqId) {
        disposeStage(probe.stageId);
        return;
      }
      if (probe.unmatchedUsers && probe.unmatchedUsers.length > 0) {
        setPendingTautulli({ probe, stageId: probe.stageId, originalFilename: file.name });
        setUserMap({});
        setCustomUserMap({});
        return;
      }
      await appendVerifiedService({
        localId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        app: 'tautulli',
        label: label.trim() || probe.label,
        from: file.name || probe.from,
        stageId: probe.stageId,
        originalFilename: file.name,
        serverId: probe.serverId ?? effectiveServerId,
        keepSyncing: false,
        counts: probe.counts,
        maskedSecrets: 0,
        unsupported: [],
        warnings: probe.warnings,
      });
    } catch (err) {
      if (probeReqRef.current === reqId) setError((err as Error).message);
    } finally {
      if (probeReqRef.current === reqId) setProbing(false);
    }
  };

  const confirmPendingTautulli = async () => {
    if (!pendingTautulli) return;
    const { probe, dbPath: pPath, stageId, originalFilename } = pendingTautulli;
    const cleanMap = Object.fromEntries(
      Object.entries(userMap)
        .map(([k, v]): [string, string] => [k, v.trim()])
        .filter(([, v]) => v.length > 0),
    );
    setProbing(true);
    setError(undefined);
    try {
      await appendVerifiedService({
        localId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        app: 'tautulli',
        label: label.trim() || probe.label,
        from: originalFilename || probe.from,
        ...(pPath ? { dbPath: pPath } : {}),
        ...(stageId ? { stageId } : {}),
        ...(originalFilename ? { originalFilename } : {}),
        serverId: probe.serverId ?? effectiveServerId,
        userMap: cleanMap,
        keepSyncing: false,
        counts: probe.counts,
        maskedSecrets: 0,
        unsupported: [],
        warnings: probe.warnings,
      });
      setPendingTautulli(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setProbing(false);
    }
  };

  const moveStaged = async (idx: number, dir: -1 | 1) => {
    if (locked) return;
    const target = idx + dir;
    if (target < 0 || target >= staged.length) return;
    const next = [...staged];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved!);
    onStagedChange(next);
    if (next.every((s) => s.persisted)) {
      try {
        const res = await api<{ items: PublicStagedServiceRes[] }>('/import/staged/reorder', {
          json: { ids: next.map((s) => s.localId) },
        });
        onStagedChange((res.items ?? []).map(fromPublicStaged));
      } catch (err) {
        toast((err as Error).message);
      }
    }
  };

  const removeStaged = async (localId: string) => {
    if (locked) return;
    const victim = staged.find((x) => x.localId === localId);
    if (victim?.persisted) {
      try {
        const res = await api<{ items: PublicStagedServiceRes[] }>(`/import/staged/${encodeURIComponent(localId)}`, { method: 'DELETE' });
        onStagedChange((res.items ?? []).map(fromPublicStaged));
      } catch (err) {
        toast((err as Error).message);
      }
      return;
    }
    if (victim?.stageId) disposeStage(victim.stageId);
    onStagedChange(staged.filter((x) => x.localId !== localId));
  };

  const queuePaused = Boolean(liveQueue?.paused);
  const hasLiveQueue = (liveQueue?.summary.running ?? 0) + (liveQueue?.summary.queued ?? 0) + (liveQueue?.summary.paused ?? 0) > 0;

  const launchStagedQueue = async () => {
    if (!staged.length || locked) return;
    setStarting(true);
    setError(undefined);
    try {
      // Preserve paused state when appending to an explicitly paused queue.
      const shouldStartNow = !(hasLiveQueue && queuePaused);
      const res = await enqueueAllStagedServices(staged, shouldStartNow);
      onStagedChange(res.remaining);
      toast(
        shouldStartNow
          ? `Queued ${res.added.length} service${res.added.length === 1 ? '' : 's'} — importing one after another in the background.`
          : `Appended ${res.added.length} service${res.added.length === 1 ? '' : 's'} to the paused queue.`,
      );
      onEnqueued?.(res.queue);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="import-collector">
      {/* Service Selector Cards */}
      <div className={`import-service-grid${compact ? ' is-compact' : ''}`} role="group" aria-label="Services to connect">
        {orderedServices.map((svc) => {
          const isCurrent = activeApp === svc.id;
          const det = detected.find((d) => d.kind === svc.id);
          const stagedCount = staged.filter((x) => x.app === svc.id).length;
          const queuedCount = (liveQueue?.items ?? []).filter((x) => x.app === svc.id && x.status !== 'cancelled').length;
          return (
            <button
              key={svc.id}
              type="button"
              aria-pressed={isCurrent}
              className={`import-service-card${isCurrent ? ' is-active' : ''}${stagedCount > 0 || queuedCount > 0 ? ' is-added' : ''}`}
              onClick={() => selectService(svc.id)}
            >
              <span className="import-service-top">
                <strong>{svc.name}</strong>
                {stagedCount > 0 ? (
                  <StatusPill tone="ok">Staged{stagedCount > 1 ? ` ×${stagedCount}` : ''}</StatusPill>
                ) : queuedCount > 0 ? (
                  <StatusPill tone="info">In queue{queuedCount > 1 ? ` ×${queuedCount}` : ''}</StatusPill>
                ) : det ? (
                  <StatusPill tone="ok">Detected</StatusPill>
                ) : null}
              </span>
              <small className="muted">{svc.tagline}</small>
            </button>
          );
        })}
      </div>

      {/* Active Service Credential Collector */}
      <div className="wizard-subpanel">
        <div className="subcard-head">
          <div>
            <strong>Connect {activeMeta.name}</strong>
            <small className="muted" style={{ display: 'block', marginTop: 2 }}>
              This only checks the connection, which takes about a second. The import itself runs in the background.
            </small>
          </div>
          {detectedForApp && <StatusPill tone="ok">{detectedForApp.detail ?? 'Detected locally'}</StatusPill>}
        </div>

        {pendingTautulli ? (
          <div className="settings-stack" style={{ marginTop: 10 }}>
            <div className="callout">
              <strong>Verified {pendingTautulli.probe.label}</strong>
              <small className="muted">
                {formatCountsSummary(pendingTautulli.probe.counts)}
                {pendingTautulli.probe.span
                  ? ` · ${new Date(pendingTautulli.probe.span.from).toLocaleDateString()} – ${new Date(pendingTautulli.probe.span.to).toLocaleDateString()}`
                  : ''}
              </small>
            </div>
            <p className="muted">Optional: map unmatched Tautulli users to your Muse 360 accounts before queuing.</p>
            <div className="field-grid">
              {(pendingTautulli.probe.unmatchedUsers ?? []).map((u) => {
                const isCustom = Boolean(customUserMap[u.userId]);
                const currentVal = userMap[u.userId] ?? '';
                const selectVal = isCustom ? '__custom__' : currentVal;
                return (
                  <label key={u.userId} className="stacked-field">
                    {u.friendlyName || u.username} ({u.plays.toLocaleString()} plays)
                    <select
                      value={selectVal}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v === '__custom__') {
                          setCustomUserMap((prev) => ({ ...prev, [u.userId]: true }));
                          setUserMap((prev) => ({ ...prev, [u.userId]: '' }));
                        } else {
                          setCustomUserMap((prev) => ({ ...prev, [u.userId]: false }));
                          setUserMap((prev) => ({ ...prev, [u.userId]: v }));
                        }
                      }}
                    >
                      <option value="">Keep as separate Plex account</option>
                      {(users ?? []).map((mu) => {
                        const accountId = mu.plexId || `muse:${mu.id}`;
                        return (
                          <option key={mu.id} value={accountId}>
                            {mu.username}{mu.plexId ? ` (Plex ${mu.plexId})` : ''}
                          </option>
                        );
                      })}
                      <option value="__custom__">Enter Plex ID manually…</option>
                    </select>
                    {isCustom && (
                      <input
                        className="input-mono"
                        placeholder="Explicit Plex account ID"
                        value={currentVal}
                        onChange={(e) => setUserMap((prev) => ({ ...prev, [u.userId]: e.target.value }))}
                      />
                    )}
                  </label>
                );
              })}
            </div>
            <div className="form-actions">
              <button type="button" className="pill pill-white" disabled={probing || locked} onClick={() => void confirmPendingTautulli()}>
                {probing ? 'Saving…' : 'Add Tautulli to queue'}
              </button>
              <button
                type="button"
                className="pill pill-glass"
                disabled={locked}
                onClick={() => {
                  if (pendingTautulli.stageId) disposeStage(pendingTautulli.stageId);
                  setPendingTautulli(null);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : activeApp === 'tautulli' && plexServers.length === 0 ? (
          <div className="callout" style={{ marginTop: 10 }}>
            <strong>Connect Plex first for Tautulli history</strong>
            <small className="muted">
              Tautulli plays attach to your Plex server. Connect Plex in the next step, then you can queue <code>tautulli.db</code> anytime in Settings → Move from another app.
            </small>
          </div>
        ) : activeApp === 'tautulli' ? (
          <div className="settings-stack" style={{ marginTop: 10 }}>
            {plexServers.length > 1 && (
              <label className="field">
                <span className="field-label">Plex server for imported plays</span>
                <select value={effectiveServerId} onChange={(e) => setServerId(e.target.value)}>
                  {plexServers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
            )}
            <form className="form" onSubmit={verifyAndStage}>
              <label className="field">
                <span className="field-label">Path to tautulli.db</span>
                <input className="input-mono" value={dbPath} onChange={(e) => setDbPath(e.target.value)} placeholder="/config/tautulli/tautulli.db" required />
              </label>
              {error && <p className="form-error" role="alert">{error}</p>}
              <div className="toolbar">
                <button className="pill pill-white" disabled={probing || locked}>{probing ? 'Checking…' : 'Check and add to queue'}</button>
                <label className="pill pill-glass file-pick">
                  Upload tautulli.db instead
                  <input type="file" accept=".db,.sqlite,.sqlite3" disabled={probing || locked} onChange={(e) => e.target.files?.[0] && void uploadTautulli(e.target.files[0])} />
                </label>
              </div>
            </form>
          </div>
        ) : activeApp === 'seerr' ? (
          <form className="form" style={{ marginTop: 10 }} onSubmit={verifyAndStage}>
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Seerr / Overseerr config folder</span>
                <input className="input-mono" value={configDir} onChange={(e) => setConfigDir(e.target.value)} placeholder="/config/seerr" required />
                <small className="muted">Folder containing <code>settings.json</code> and <code>db/db.sqlite3</code>.</small>
              </label>
              <label className="field">
                <span className="field-label">Postgres URL (optional)</span>
                <input type="password" value={databaseUrl} onChange={(e) => setDatabaseUrl(e.target.value)} placeholder="Only if Seerr uses Postgres" />
              </label>
            </div>
            <label className="setting-row is-switch switch">
              <span className="setting-row-main">
                <span className="setting-row-title">Keep syncing every 30 minutes</span>
                <small className="muted">Safely bring over new requests while running side by side.</small>
              </span>
              <input type="checkbox" checked={keepSyncing} onChange={(e) => setKeepSyncing(e.target.checked)} />
            </label>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="form-actions">
              <button className="pill pill-white" disabled={probing || locked}>{probing ? 'Checking…' : 'Check and add to queue'}</button>
            </div>
          </form>
        ) : (
          <form className="form" style={{ marginTop: 10 }} onSubmit={verifyAndStage}>
            <div className="field-grid">
              <label className="field">
                <span className="field-label">{activeMeta.name} address</span>
                <input
                  type="url"
                  value={url}
                  onChange={(e) => { urlTouchedRef.current = true; setUrl(e.target.value); }}
                  placeholder={activeMeta.placeholder}
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">API key</span>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="Settings → General in the old app"
                  required
                />
              </label>
            </div>
            <div className="field-grid">
              <label className="field">
                <span className="field-label">Instance name (optional)</span>
                <input
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder={`e.g. ${activeMeta.name} or ${activeMeta.name} 4K`}
                />
                <small className="muted">Only needed if you run more than one {activeMeta.name}, for example a separate 4K one.</small>
              </label>
              <label className="setting-row is-switch switch" style={{ alignSelf: 'end' }}>
                <span className="setting-row-main">
                  <span className="setting-row-title">Keep syncing every 30 min</span>
                  <small className="muted">Muse 360 only reads from it, so you can keep using both until you switch over.</small>
                </span>
                <input type="checkbox" checked={keepSyncing} onChange={(e) => setKeepSyncing(e.target.checked)} />
              </label>
            </div>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="form-actions">
              <button className="pill pill-white" disabled={probing || locked}>
                {probing ? 'Checking…' : 'Check and add to queue'}
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Staged Services Ready to Launch Sequentially */}
      {staged.length > 0 && (
        <div className="import-staged-panel">
          <div className="wizard-block-head">
            <div>
              <h3 className="wizard-subhead">
                Ready to queue sequentially <StatusPill tone="ok">{staged.length} verified</StatusPill>
              </h3>
              <small className="muted">
                Services run strictly one after another in this order. Put smaller libraries first if you want them in Muse 360 right away.
              </small>
            </div>
            <button type="button" className="pill pill-brand" disabled={locked} onClick={() => void launchStagedQueue()}>
              {starting
                ? 'Queuing…'
                : hasLiveQueue && queuePaused
                  ? `Append ${staged.length} to paused queue`
                  : hasLiveQueue
                    ? `Append ${staged.length} to running queue`
                    : `Start ${staged.length} queued import${staged.length === 1 ? '' : 's'}`}
            </button>
          </div>

          <ol className="import-queue-list">
            {staged.map((item, idx) => {
              const auditRows = item.rootFolderAudit ?? [];
              const needsRootMap = auditRows.some((r) => !r.readableInMuse);
              const draftMap = mapDrafts[item.localId] ?? item.rootFolderMap ?? {};
              const maskedClients = (item.downloadClients ?? []).filter((c) => c.masked);
              return (
                <li key={item.localId} className="import-queue-item is-staged">
                  <span className="import-queue-pos" aria-hidden="true">#{idx + 1}</span>
                  <div className="import-queue-body">
                    <div className="import-queue-head">
                      <strong>{item.label}</strong>
                      <StatusPill tone="ok">Verified{item.version ? ` v${item.version}` : ''}</StatusPill>
                      {item.persisted && <StatusPill tone="muted">Saved</StatusPill>}
                      {item.keepSyncing && <StatusPill tone="muted">30m sync</StatusPill>}
                    </div>
                    <small className="muted">{item.from}</small>
                    {formatCountsSummary(item.counts) && (
                      <small className="import-queue-counts">{formatCountsSummary(item.counts)}</small>
                    )}
                    {item.maskedSecrets > 0 && (
                      <small className="s-warn">
                        {item.maskedSecrets} indexer/client password{item.maskedSecrets === 1 ? '' : 's'} hidden by {item.app} — will import paused
                        {maskedClients.length > 0 ? ` (${maskedClients.map((c) => c.name).join(', ')} can be unlocked on the Downloads step)` : ''}.
                      </small>
                    )}

                    {/* Inline *arr -> Muse root folder remapping when container path structures differ */}
                    {needsRootMap && (
                      <div className="wizard-pathmap-box">
                        <div className="subcard-head">
                          <strong>Map {item.label} folders to Muse 360’s paths</strong>
                          <StatusPill tone={auditRows.every((r) => r.readableInMuse || Boolean(item.rootFolderMap?.[r.sourcePath])) ? 'ok' : 'warn'}>
                            {auditRows.every((r) => r.readableInMuse || Boolean(item.rootFolderMap?.[r.sourcePath])) ? 'Mapped' : 'Action needed'}
                          </StatusPill>
                        </div>
                        <small className="muted">
                          {item.label} uses container paths Muse 360 can’t see directly. Map each folder to the path Muse sees (e.g. <code>/media/movies</code>) so imported titles and files match immediately, or update your Docker mounts and restart — this list is saved.
                        </small>
                        <div className="wizard-pathmap-rows">
                          {auditRows.map((row) => {
                            const mappedVal = draftMap[row.sourcePath] ?? '';
                            const isBrowsingThis = browseTarget?.itemId === item.localId && browseTarget?.sourcePath === row.sourcePath;
                            if (row.readableInMuse) {
                              return (
                                <div key={row.sourcePath} className="wizard-pathmap-row is-ok">
                                  <code>{row.sourcePath}</code>
                                  <StatusPill tone="ok">Matches Muse ✓</StatusPill>
                                </div>
                              );
                            }
                            return (
                              <div key={row.sourcePath} className="wizard-pathmap-row">
                                <div className="wizard-pathmap-pair">
                                  <span className="wizard-pathmap-from">
                                    <small className="muted">{item.label} path</small>
                                    <code>{row.sourcePath}</code>
                                  </span>
                                  <span className="wizard-pathmap-arrow" aria-hidden="true">→</span>
                                  <label className="wizard-pathmap-to">
                                    <small className="muted">Muse 360 path</small>
                                    <div className="toolbar">
                                      <input
                                        className="input-mono"
                                        value={mappedVal}
                                        placeholder={row.suggestedMusePath ?? '/media/movies'}
                                        onChange={(e) => {
                                          const v = e.target.value;
                                          setMapDrafts((prev) => ({
                                            ...prev,
                                            [item.localId]: { ...(prev[item.localId] ?? item.rootFolderMap ?? {}), [row.sourcePath]: v },
                                          }));
                                        }}
                                      />
                                      <button
                                        type="button"
                                        className="pill pill-glass pill-sm"
                                        disabled={browsing || locked}
                                        onClick={() => void openPathBrowser(item.localId, row.sourcePath, mappedVal || row.suggestedMusePath || undefined)}
                                      >
                                        Browse…
                                      </button>
                                      <button
                                        type="button"
                                        className="pill pill-white pill-sm"
                                        disabled={savingStagedId === item.localId || locked || !mappedVal.trim()}
                                        onClick={() => void persistStagedRootMap(item, { ...draftMap, [row.sourcePath]: mappedVal })}
                                      >
                                        {savingStagedId === item.localId ? 'Saving…' : 'Save'}
                                      </button>
                                    </div>
                                  </label>
                                </div>
                                {isBrowsingThis && browseData && (
                                  <div className="wizard-subpanel" style={{ marginTop: 8 }}>
                                    <div className="subcard-head">
                                      <div className="toolbar">
                                        {browseData.parent && (
                                          <button type="button" className="pill pill-glass pill-sm" disabled={browsing} onClick={() => void openPathBrowser(item.localId, row.sourcePath, browseData.parent!)}>↑ Up</button>
                                        )}
                                        <code>{browseData.path || 'Drives'}</code>
                                      </div>
                                      <div className="toolbar">
                                        {browseData.path && (
                                          <button
                                            type="button"
                                            className="pill pill-brand pill-sm"
                                            onClick={() => {
                                              const nextMap = { ...draftMap, [row.sourcePath]: browseData.path };
                                              setMapDrafts((prev) => ({ ...prev, [item.localId]: nextMap }));
                                              setBrowseTarget(null);
                                              void persistStagedRootMap(item, nextMap);
                                            }}
                                          >
                                            Use this folder
                                          </button>
                                        )}
                                        <button type="button" className="pill pill-glass pill-sm" onClick={() => setBrowseTarget(null)}>Close</button>
                                      </div>
                                    </div>
                                    {browseData.quick.length > 0 && (
                                      <div className="chips" style={{ marginTop: 6 }}>
                                        {browseData.quick.map((q) => (
                                          <button key={q.path} type="button" onClick={() => void openPathBrowser(item.localId, row.sourcePath, q.path)}>{q.label}</button>
                                        ))}
                                      </div>
                                    )}
                                    {browseData.entries.length > 0 && (
                                      <ul className="libimp-dir-grid" style={{ marginTop: 6 }}>
                                        {browseData.entries.slice(0, 36).map((e) => (
                                          <li key={e.path}>
                                            <button type="button" className="libimp-dir-btn" onClick={() => void openPathBrowser(item.localId, row.sourcePath, e.path)}>
                                              <span className="libimp-dir-icon" aria-hidden="true">▸</span>
                                              <span className="libimp-dir-name">{e.name}</span>
                                            </button>
                                          </li>
                                        ))}
                                      </ul>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="import-queue-actions">
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      disabled={idx === 0 || locked}
                      aria-label={`Move ${item.label} up`}
                      onClick={() => void moveStaged(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      disabled={idx === staged.length - 1 || locked}
                      aria-label={`Move ${item.label} down`}
                      onClick={() => void moveStaged(idx, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      disabled={locked}
                      onClick={() => void removeStaged(item.localId)}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </div>
  );
}

/** Persistent live monitor for the sequential background import queue. */
export function ImportQueuePanel({
  queue,
  onChanged,
  showLeaveHint = false,
  compact = false,
}: {
  queue: ImportQueueSnapshot | null;
  onChanged?: (next: ImportQueueSnapshot) => void;
  showLeaveHint?: boolean;
  compact?: boolean;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!queue || queue.items.length === 0) return null;

  const { summary, items, paused } = queue;
  const activeCount = summary.running + summary.queued + summary.paused;
  const finishedCount = summary.completed + summary.failed + summary.cancelled;
  const runningItem = items.find((i) => i.status === 'running') ?? null;

  const callAction = async (key: string, path: string, method: 'POST' | 'DELETE' = 'POST', json?: unknown) => {
    setBusyId(key);
    try {
      const next = await api<ImportQueueSnapshot>(path, { method, ...(json !== undefined ? { json } : {}) });
      onChanged?.(next);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const moveQueued = async (itemId: string, dir: -1 | 1) => {
    const idx = items.findIndex((i) => i.id === itemId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= items.length) return;
    const ids = items.map((i) => i.id);
    const [moved] = ids.splice(idx, 1);
    ids.splice(target, 0, moved!);
    await callAction(`move:${itemId}`, '/import/queue/reorder', 'POST', { ids });
  };

  return (
    <div className={`import-queue-panel${compact ? ' is-compact' : ''}`}>
      <div className="wizard-block-head">
        <div>
          <h3 className="wizard-subhead">
            Background import queue
            {summary.running > 0 ? (
              <StatusPill tone="info">Importing ({summary.pct}%)</StatusPill>
            ) : paused && activeCount > 0 ? (
              <StatusPill tone="warn">Paused</StatusPill>
            ) : summary.queued > 0 ? (
              <StatusPill tone="info">{summary.queued} queued</StatusPill>
            ) : summary.failed > 0 ? (
              <StatusPill tone="bad">{summary.failed} failed</StatusPill>
            ) : (
              <StatusPill tone="ok">All done</StatusPill>
            )}
          </h3>
          <small className="muted">
            {summary.completed} of {summary.total - summary.cancelled} services complete
            {summary.totalFiles > 0 ? ` · ${summary.processedFiles.toLocaleString()} / ${summary.totalFiles.toLocaleString()} files` : ''}
            {summary.worksCreated > 0 ? ` · ${summary.worksCreated.toLocaleString()} titles added` : ''}
          </small>
        </div>

        <div className="toolbar">
          {activeCount > 0 && (
            paused ? (
              <button
                type="button"
                className="pill pill-brand pill-sm"
                disabled={busyId !== null}
                onClick={() => void callAction('resume-all', '/import/queue/resume')}
              >
                Resume queue
              </button>
            ) : (
              <button
                type="button"
                className="pill pill-glass pill-sm"
                disabled={busyId !== null}
                onClick={() => void callAction('pause-all', '/import/queue/pause')}
              >
                Pause queue
              </button>
            )
          )}
          {finishedCount > 0 && (
            <button
              type="button"
              className="pill pill-glass pill-sm"
              disabled={busyId !== null}
              onClick={() => void callAction('clear-done', '/import/queue/completed', 'DELETE')}
            >
              Clear finished
            </button>
          )}
        </div>
      </div>

      {/* Overall progress bar */}
      {summary.total - summary.cancelled > 0 && (
        <div className="import-progress-bar" role="progressbar" aria-valuenow={summary.pct} aria-valuemin={0} aria-valuemax={100} aria-label="Overall import progress">
          <div className={`import-progress-fill${summary.running > 0 ? ' is-active' : ''}`} style={{ width: `${summary.pct}%` }} />
        </div>
      )}

      {showLeaveHint && (summary.running > 0 || summary.queued > 0) && (
        <div className="callout">
          <strong>No need to wait on this screen</strong>
          <small className="muted">
            {runningItem
              ? `${runningItem.label} is importing in the background, and ${summary.queued > 0 ? `${summary.queued} more service${summary.queued === 1 ? '' : 's'} will run automatically after it finishes` : 'you can watch live progress from anywhere in Muse 360'}.`
              : 'Your services are queued sequentially in the background.'}{' '}
            You can finish setup or close this tab — progress is saved and resumes automatically.
          </small>
        </div>
      )}

      {!compact && (
        <ol className="import-queue-list">
          {items.map((item, idx) => {
            const eta = estimateEta(item);
            const canReorder = item.status === 'queued' || item.status === 'paused';
            const unit = ITEM_UNIT[item.app];
            const progressParts: string[] = [];
            if (item.progress.totalItems > 0) {
              progressParts.push(`${item.progress.processedItems.toLocaleString()} / ${item.progress.totalItems.toLocaleString()} ${unit}`);
            } else if (item.progress.estimatedCounts) {
              const est = formatCountsSummary(item.progress.estimatedCounts, 3);
              if (est) progressParts.push(est);
            }
            if (item.progress.totalFiles > 0) {
              progressParts.push(`${item.progress.processedFiles.toLocaleString()} / ${item.progress.totalFiles.toLocaleString()} files`);
            } else if (item.progress.processedFiles > 0) {
              progressParts.push(`${item.progress.processedFiles.toLocaleString()} files`);
            }
            if (item.app === 'tautulli' && item.progress.plays > 0) {
              progressParts.push(`${item.progress.plays.toLocaleString()} plays imported`);
            }

            return (
              <li key={item.id} className={`import-queue-item is-${item.status}`}>
                <span className="import-queue-pos" aria-hidden="true">#{idx + 1}</span>
                <div className="import-queue-body">
                  <div className="import-queue-head">
                    <strong>{item.label}</strong>
                    <StatusPill tone={statusTone(item.status)}>
                      {item.status === 'running' ? `${statusLabel(item.status)} · ${item.pct}%` : statusLabel(item.status)}
                    </StatusPill>
                    {item.keepSyncing && <StatusPill tone="muted">30m sync</StatusPill>}
                  </div>
                  <small className="muted">
                    {item.from}
                    {item.status === 'running' ? ` · ${PHASE_LABEL[item.phase] ?? item.phase}` : ''}
                    {eta ? ` · ${eta}` : ''}
                  </small>
                  {progressParts.length > 0 && (
                    <small className="import-queue-counts">
                      {progressParts.join(' · ')}
                      {item.status === 'running' && item.progress.currentItem ? ` · Current: ${item.progress.currentItem}` : ''}
                    </small>
                  )}
                  {(item.status === 'running' || item.status === 'paused') && (
                    <div className="import-progress-bar is-thin" role="progressbar" aria-valuenow={item.pct} aria-valuemin={0} aria-valuemax={100}>
                      <div className={`import-progress-fill${item.status === 'running' ? ' is-active' : ''}`} style={{ width: `${item.pct}%` }} />
                    </div>
                  )}
                  {item.error && <small className="s-problem">{item.error}</small>}
                </div>

                <div className="import-queue-actions">
                  {canReorder && (
                    <>
                      <button
                        type="button"
                        className="pill pill-glass pill-sm"
                        disabled={idx === 0 || busyId !== null || items[idx - 1]?.status === 'running'}
                        aria-label={`Move ${item.label} up`}
                        onClick={() => void moveQueued(item.id, -1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="pill pill-glass pill-sm"
                        disabled={idx === items.length - 1 || busyId !== null}
                        aria-label={`Move ${item.label} down`}
                        onClick={() => void moveQueued(item.id, 1)}
                      >
                        ↓
                      </button>
                    </>
                  )}
                  {(item.status === 'running' || item.status === 'queued') && (
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      disabled={busyId !== null}
                      onClick={() => void callAction(`pause:${item.id}`, `/import/queue/${item.id}/pause`)}
                    >
                      Pause
                    </button>
                  )}
                  {item.status === 'paused' && (
                    <button
                      type="button"
                      className="pill pill-white pill-sm"
                      disabled={busyId !== null}
                      onClick={() => void callAction(`resume:${item.id}`, `/import/queue/${item.id}/resume`)}
                    >
                      Resume
                    </button>
                  )}
                  {(item.status === 'failed' || item.status === 'cancelled') && (
                    <button
                      type="button"
                      className="pill pill-white pill-sm"
                      disabled={busyId !== null}
                      onClick={() => void callAction(`retry:${item.id}`, `/import/queue/${item.id}/retry`)}
                    >
                      Retry
                    </button>
                  )}
                  {(item.status === 'running' || item.status === 'queued' || item.status === 'paused') ? (
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      disabled={busyId !== null}
                      onClick={() => void callAction(`cancel:${item.id}`, `/import/queue/${item.id}/cancel`)}
                    >
                      Cancel
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="pill pill-glass pill-sm"
                      disabled={busyId !== null}
                      onClick={() => void callAction(`del:${item.id}`, `/import/queue/${item.id}`, 'DELETE')}
                    >
                      Remove
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

const SAW_ACTIVE_KEY = 'muse.import.sawActive';
const OPEN_CELEBRATION_EVENT = 'muse:open-import-celebration';

const readSawActive = () => {
  try { return sessionStorage.getItem(SAW_ACTIVE_KEY) === '1'; } catch { return false; }
};

const writeSawActive = (active: boolean) => {
  try {
    if (active) sessionStorage.setItem(SAW_ACTIVE_KEY, '1');
    else sessionStorage.removeItem(SAW_ACTIVE_KEY);
  } catch { /* ignore storage errors */ }
};

const NUDGE_APP_LABELS: Record<ImportAppId, string> = {
  sonarr: 'Sonarr',
  radarr: 'Radarr',
  lidarr: 'Lidarr',
  seerr: 'Seerr',
  tautulli: 'Tautulli',
};

const NUDGE_APP_ORDER: ImportAppId[] = ['sonarr', 'radarr', 'lidarr', 'seerr', 'tautulli'];

export type ImportQueueBannerProps = {
  mode?: 'app' | 'wizard';
  queue?: ImportQueueSnapshot | null;
  onQueueChange?: (next: ImportQueueSnapshot) => void;
  currentStep?: string;
  onJumpStep?: (step: 'import' | 'server') => void;
};

/**
 * Temporary full-width top banner with live progress bar shown during first-time setup and across the app
 * while background imports run. Encourages connecting Plex, Jellyfin / Emby, or additional *arr apps,
 * and flips to a live completion strip when imports finish in the current tab.
 */
export function ImportQueueBanner({
  mode = 'app',
  queue: externalQueue,
  onQueueChange,
  currentStep,
  onJumpStep,
}: ImportQueueBannerProps) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const managed = externalQueue !== undefined;
  const internal = useImportQueue(admin && !managed);
  const queue = managed ? externalQueue : internal.queue;
  const setQueue = useCallback(
    (next: ImportQueueSnapshot) => {
      if (managed) onQueueChange?.(next);
      else internal.setQueue(next);
    },
    [managed, onQueueChange, internal],
  );

  const [minimized, setMinimized] = useState(false);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sawActiveRef = useRef(readSawActive());

  const summary = queue?.summary;
  const hasWork = Boolean(summary && (summary.running > 0 || summary.queued > 0 || summary.paused > 0));
  const hasFailure = Boolean(summary && !hasWork && summary.failed > 0);
  const celebration = queue?.celebration ?? null;

  useEffect(() => {
    if (hasWork) {
      sawActiveRef.current = true;
      writeSawActive(true);
    }
  }, [hasWork]);

  useEffect(() => {
    const onSignedIn = () => {
      sawActiveRef.current = false;
      setDismissedKey(null);
    };
    window.addEventListener('muse:signed-in', onSignedIn);
    return () => { window.removeEventListener('muse:signed-in', onSignedIn); };
  }, []);

  if (!admin || !queue || !summary) return null;

  // Show green live-completion banner when imports finished during this visit (next login auto-opens the modal instead).
  const showLiveComplete = Boolean(!hasWork && !hasFailure && celebration && sawActiveRef.current);
  if (!hasWork && !hasFailure && !showLiveComplete) return null;

  const stateKey = showLiveComplete
    ? `done:${celebration?.id ?? ''}`
    : `${summary.running}:${summary.queued}:${summary.failed}:${summary.completed}`;
  if ((hasFailure || showLiveComplete) && dismissedKey === stateKey) return null;

  const { items, paused } = queue;
  const active =
    items.find((i) => i.status === 'running') ??
    items.find((i) => i.status === 'queued') ??
    items.find((i) => i.status === 'paused') ??
    items.find((i) => i.status === 'failed');
  const eta = active ? estimateEta(active) : null;
  const effectiveTotal = Math.max(1, summary.total - summary.cancelled);
  const currentPosition = Math.min(effectiveTotal, summary.completed + (summary.running > 0 || summary.queued > 0 || summary.paused > 0 ? 1 : 0));
  const barPct = hasWork ? Math.max(summary.running > 0 ? 3 : 0, summary.pct) : 100;

  const connected = queue.connectedServers ?? { plex: 0, jellyfin: 0, emby: 0, subsonic: 0 };
  const hasMediaServer = connected.plex + connected.jellyfin + connected.emby > 0;
  const queuedApps = new Set(items.filter((i) => i.status !== 'cancelled').map((i) => i.app));
  const missingApps = NUDGE_APP_ORDER.filter((app) => !queuedApps.has(app));
  const showServerNudge = !hasMediaServer && !(mode === 'wizard' && currentStep === 'server');
  const showArrNudges = missingApps.length > 0 && !(mode === 'wizard' && currentStep === 'import');
  const suggestedApps = missingApps.slice(0, showServerNudge ? 3 : 4);

  const togglePause = async () => {
    setBusy(true);
    try {
      const next = await api<ImportQueueSnapshot>(paused ? '/import/queue/resume' : '/import/queue/pause', { method: 'POST' });
      setQueue(next);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const openCelebration = () => {
    window.dispatchEvent(new Event(OPEN_CELEBRATION_EVENT));
  };

  const detailLine = showLiveComplete && celebration
    ? [
        `${celebration.totals.services} ${celebration.totals.services === 1 ? 'service' : 'services'} imported`,
        celebration.totals.files > 0 ? `${celebration.totals.files.toLocaleString()} files` : null,
        celebration.totals.totalSizeBytes > 0 ? bytes(celebration.totals.totalSizeBytes) : null,
        `finished in ${formatDuration(celebration.elapsedSeconds)}`,
      ].filter(Boolean).join(' · ')
    : summary.running > 0 && active
      ? [
          active.progress.totalFiles > 0
            ? `${active.progress.processedFiles.toLocaleString()} / ${active.progress.totalFiles.toLocaleString()} files`
            : active.progress.totalItems > 0
              ? `${active.progress.processedItems.toLocaleString()} / ${active.progress.totalItems.toLocaleString()} ${ITEM_UNIT[active.app]}`
              : PHASE_LABEL[active.phase] ?? 'Starting…',
          active.progress.currentItem ? active.progress.currentItem : null,
          eta,
        ].filter(Boolean).join(' · ')
      : hasFailure && active?.error
        ? active.error
        : paused
          ? 'Paused — resume anytime to continue sequentially where you left off'
          : 'Importing sequentially in the background so you can keep setting up';

  const headline = showLiveComplete
    ? 'All first-time imports complete!'
    : summary.running > 0 && active
      ? `Importing ${active.label} (${currentPosition} of ${effectiveTotal}) · ${active.pct}%`
      : paused
        ? `Import queue paused · ${summary.queued + summary.paused} remaining`
        : summary.queued > 0
          ? `Preparing ${active?.label ?? 'next import'} (${summary.queued} queued)…`
          : `${summary.failed} background import${summary.failed === 1 ? '' : 's'} need attention`;

  const bannerCls = [
    'import-top-banner',
    mode === 'wizard' ? 'is-wizard' : 'is-app',
    hasFailure ? 'is-error' : '',
    showLiveComplete ? 'is-complete' : '',
    minimized ? 'is-minimized' : '',
  ].filter(Boolean).join(' ');

  return (
    <aside className={bannerCls} role="status" aria-live="polite" aria-label="First-time setup import progress">
      <div className="import-top-banner-inner">
        <div className="import-top-row">
          <div className="import-top-status">
            <span
              className={`import-global-dot${summary.running > 0 ? ' is-live' : ''}${showLiveComplete ? ' is-complete' : ''}${hasFailure ? ' is-error' : ''}`}
              aria-hidden="true"
            />
            <div className="import-top-copy">
              <div className="import-top-headline">
                <strong>{headline}</strong>
                {hasWork && effectiveTotal > 1 && !minimized && (
                  <span className="import-top-pipeline" aria-label="Queued services">
                    {items.filter((i) => i.status !== 'cancelled').map((it) => (
                      <span
                        key={it.id}
                        className={`import-pipe-chip is-${it.status}`}
                        title={`${it.label}: ${statusLabel(it.status)}${it.status === 'running' ? ` (${it.pct}%)` : ''}`}
                      >
                        <span aria-hidden="true">
                          {it.status === 'completed' ? '✓' : it.status === 'running' ? '●' : it.status === 'paused' ? '❚❚' : it.status === 'failed' ? '!' : '○'}
                        </span>
                        {it.label}
                      </span>
                    ))}
                  </span>
                )}
              </div>
              {!minimized && <small className="muted">{detailLine}</small>}
            </div>
          </div>

          <div className="import-top-actions">
            {showLiveComplete && (
              <>
                <button type="button" className="pill pill-brand pill-sm" onClick={openCelebration}>
                  View celebration and stats
                </button>
                <button
                  type="button"
                  className="pill pill-glass pill-sm"
                  onClick={() => setDismissedKey(stateKey)}
                  aria-label="Hide completion banner"
                >
                  ×
                </button>
              </>
            )}
            {hasWork && (
              <>
                <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void togglePause()}>
                  {paused ? 'Resume' : 'Pause'}
                </button>
                {mode === 'wizard' && onJumpStep ? (
                  currentStep !== 'import' && (
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => onJumpStep('import')}>
                      Queue
                    </button>
                  )
                ) : (
                  <a href="#/settings?s=import" className="pill pill-glass pill-sm">Queue</a>
                )}
                <button
                  type="button"
                  className="pill pill-glass pill-sm"
                  aria-expanded={!minimized}
                  onClick={() => setMinimized((v) => !v)}
                  title={minimized ? 'Expand import banner' : 'Minimize import banner'}
                >
                  {minimized ? 'Expand' : 'Hide'}
                </button>
              </>
            )}
            {hasFailure && (
              <>
                {mode === 'wizard' && onJumpStep ? (
                  <button type="button" className="pill pill-white pill-sm" onClick={() => onJumpStep('import')}>
                    Review queue
                  </button>
                ) : (
                  <a href="#/settings?s=import" className="pill pill-white pill-sm">Review queue</a>
                )}
                <button
                  type="button"
                  className="pill pill-glass pill-sm"
                  onClick={() => setDismissedKey(stateKey)}
                  aria-label="Dismiss import alert"
                >
                  ×
                </button>
              </>
            )}
          </div>
        </div>

        {hasWork && (
          <div className="import-top-progress-wrap">
            <div className="import-progress-bar is-top">
              <div className={`import-progress-fill${summary.running > 0 ? ' is-active' : ''}`} style={{ width: `${barPct}%` }} />
            </div>
            <span className="import-top-pct muted" aria-hidden="true">{summary.pct}%</span>
          </div>
        )}

        {hasWork && !minimized && (showServerNudge || showArrNudges) && (
          <div className="import-top-nudge">
            <span className="import-top-nudge-text">
              {showServerNudge && showArrNudges
                ? 'While this runs in the background, connect Plex or Jellyfin for playback and watch sync, or add more *arr apps:'
                : showServerNudge
                  ? 'All your *arr apps are queued — connect Plex or Jellyfin next for instant streaming and watch sync:'
                  : 'Complete your import while this runs — queue another *arr app:'}
            </span>
            <div className="import-top-nudge-chips">
              {showServerNudge && (
                mode === 'wizard' && onJumpStep ? (
                  <>
                    <button type="button" className="import-nudge-chip is-server" onClick={() => onJumpStep('server')}>
                      + Connect Plex
                    </button>
                    <button type="button" className="import-nudge-chip is-server" onClick={() => onJumpStep('server')}>
                      + Connect Jellyfin / Emby
                    </button>
                  </>
                ) : (
                  <>
                    <a href="#/settings?s=servers" className="import-nudge-chip is-server">+ Connect Plex</a>
                    <a href="#/settings?s=servers" className="import-nudge-chip is-server">+ Connect Jellyfin / Emby</a>
                  </>
                )
              )}
              {showArrNudges && suggestedApps.map((app) => (
                mode === 'wizard' && onJumpStep ? (
                  <button key={app} type="button" className="import-nudge-chip" onClick={() => onJumpStep('import')}>
                    + Add {NUDGE_APP_LABELS[app]}
                  </button>
                ) : (
                  <a key={app} href="#/settings?s=import" className="import-nudge-chip">
                    + Add {NUDGE_APP_LABELS[app]}
                  </a>
                )
              ))}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

const CONFETTI_COLORS = ['#64d2ff', '#7d7aff', '#bf5af2', '#30d158', '#ffd60a', '#ff6b9d', '#ff9f0a', '#ffffff'];

const CONFETTI_PIECES = Array.from({ length: 36 }, (_, i) => {
  const shape = i % 5 === 0 ? 'sparkle' : i % 3 === 0 ? 'square' : 'ribbon';
  return {
    id: i,
    shape,
    x: ((i * 29 + 7) % 96) + 2,
    delay: ((i * 17) % 28) * 0.12,
    dur: 3.6 + ((i * 13) % 24) * 0.11,
    drift: ((i % 2 === 0 ? 1 : -1) * (24 + ((i * 19) % 66))),
    rot: (i % 2 === 0 ? 1 : -1) * (320 + ((i * 47) % 420)),
    color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
  };
});

function CelebrationCrest() {
  return (
    <div className="import-celebration-crest" aria-hidden="true">
      <svg width="88" height="88" viewBox="0 0 88 88" fill="none">
        <defs>
          <linearGradient id="muse-crest-grad" x1="12" y1="10" x2="76" y2="78" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#64d2ff" />
            <stop offset="52%" stopColor="#7d7aff" />
            <stop offset="100%" stopColor="#bf5af2" />
          </linearGradient>
          <linearGradient id="muse-crest-ring" x1="6" y1="6" x2="82" y2="82" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#64d2ff" stopOpacity="0.65" />
            <stop offset="50%" stopColor="#30d158" stopOpacity="0.45" />
            <stop offset="100%" stopColor="#bf5af2" stopOpacity="0.65" />
          </linearGradient>
        </defs>
        <circle cx="44" cy="44" r="40" stroke="url(#muse-crest-ring)" strokeWidth="1.5" strokeDasharray="4 4" className="crest-orbit" />
        <circle cx="44" cy="44" r="32" fill="url(#muse-crest-grad)" fillOpacity="0.16" stroke="url(#muse-crest-grad)" strokeWidth="2" />
        <path
          d="M31.5 44.5 40 53 57 35"
          stroke="#ffffff"
          strokeWidth="4.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M70 16 71.7 20.3 76 22 71.7 23.7 70 28 68.3 23.7 64 22 68.3 20.3Z" fill="#ffd60a" />
        <path d="M18 62 19.3 65.2 22.5 66.5 19.3 67.8 18 71 16.7 67.8 13.5 66.5 16.7 65.2Z" fill="#64d2ff" />
        <circle cx="20" cy="21" r="2.5" fill="#bf5af2" />
      </svg>
    </div>
  );
}

function serviceStatLine(svc: ImportCelebrationService): string {
  const parts: string[] = [];
  if (svc.files > 0) parts.push(`${svc.files.toLocaleString()} files`);
  else if (svc.worksCreated + svc.worksMatched > 0) parts.push(`${(svc.worksCreated + svc.worksMatched).toLocaleString()} titles`);
  if (svc.plays > 0) parts.push(`${svc.plays.toLocaleString()} plays`);
  if (svc.requests > 0) parts.push(`${svc.requests.toLocaleString()} requests`);
  if (svc.indexers + svc.downloadClients > 0) parts.push(`${svc.indexers + svc.downloadClients} integrations`);
  parts.push(formatDuration(svc.elapsedSeconds));
  return parts.join(' · ');
}

export function ImportCelebrationModal({
  celebration,
  connectedServers,
  busy,
  onDismiss,
}: {
  celebration: ImportCelebration;
  connectedServers?: ConnectedServersSummary;
  busy?: boolean;
  onDismiss: (navigateTo?: string) => void;
}) {
  const primaryRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    primaryRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDismiss]);

  const { totals, services } = celebration;
  const hasMediaServer = Boolean(
    connectedServers && (connectedServers.plex + connectedServers.jellyfin + connectedServers.emby > 0),
  );

  const stats: { label: string; value: string; hint?: string; accent?: string }[] = [];
  if (totals.files > 0) {
    stats.push({
      label: totals.series > 0 && totals.movies === 0 ? 'Episodes and files' : 'Library files',
      value: totals.files.toLocaleString(),
      hint: totals.totalSizeBytes > 0 ? bytes(totals.totalSizeBytes) : undefined,
      accent: 'cyan',
    });
  }
  if (totals.totalSizeBytes > 0 && totals.files === 0) {
    stats.push({ label: 'Library size', value: bytes(totals.totalSizeBytes), accent: 'cyan' });
  }
  if (totals.series > 0) {
    stats.push({ label: 'TV shows', value: totals.series.toLocaleString(), accent: 'indigo' });
  }
  if (totals.movies > 0) {
    stats.push({ label: 'Movies', value: totals.movies.toLocaleString(), accent: 'violet' });
  }
  if (totals.artists > 0 || totals.albums > 0) {
    stats.push({
      label: totals.artists > 0 ? 'Music artists' : 'Music albums',
      value: (totals.artists > 0 ? totals.artists : totals.albums).toLocaleString(),
      hint: totals.artists > 0 && totals.albums > 0 ? `${totals.albums.toLocaleString()} albums` : undefined,
      accent: 'emerald',
    });
  }
  if (totals.plays > 0) {
    stats.push({ label: 'Watch history', value: totals.plays.toLocaleString(), hint: 'plays imported', accent: 'gold' });
  }
  if (totals.requests > 0) {
    stats.push({ label: 'Requests', value: totals.requests.toLocaleString(), accent: 'pink' });
  }
  if (totals.indexers + totals.downloadClients > 0) {
    stats.push({
      label: 'Automations',
      value: (totals.indexers + totals.downloadClients).toLocaleString(),
      hint: [
        totals.indexers > 0 ? `${totals.indexers} indexers` : null,
        totals.downloadClients > 0 ? `${totals.downloadClients} clients` : null,
      ].filter(Boolean).join(' · '),
      accent: 'cyan',
    });
  }
  if (stats.length < 2) {
    stats.push({
      label: 'Services imported',
      value: totals.services.toLocaleString(),
      hint: formatDuration(celebration.elapsedSeconds),
      accent: 'indigo',
    });
  }

  return (
    <div
      className="import-celebration-backdrop"
      role="presentation"
      onClick={(e) => { if (e.target === e.currentTarget) onDismiss(); }}
    >
      <div className="import-confetti-layer" aria-hidden="true">
        {CONFETTI_PIECES.map((p) => (
          <span
            key={p.id}
            className={`import-confetti-piece is-${p.shape}`}
            style={{
              '--x': `${p.x}%`,
              '--delay': `${p.delay.toFixed(2)}s`,
              '--dur': `${p.dur.toFixed(2)}s`,
              '--drift': `${p.drift}px`,
              '--rot': `${p.rot}deg`,
              '--color': p.color,
            } as CSSProperties}
          />
        ))}
      </div>

      <div
        className="import-celebration-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-celebration-title"
      >
        <button
          type="button"
          className="import-celebration-close"
          onClick={() => onDismiss()}
          disabled={busy}
          aria-label="Close congratulations"
        >
          ×
        </button>

        <CelebrationCrest />

        <div className="import-celebration-head">
          <span className="import-celebration-kicker">Import complete</span>
          <h2 id="import-celebration-title">Congratulations — your library is ready!</h2>
          <p className="muted">
            {totals.services === 1
              ? `Finished importing ${services[0]?.label ?? 'your service'} in ${formatDuration(celebration.elapsedSeconds)}.`
              : `Finished importing all ${totals.services} services in ${formatDuration(celebration.elapsedSeconds)}.`}
            {' '}Everything is indexed, matched, and ready to browse in Muse 360.
          </p>
        </div>

        <div className="import-celebration-stats">
          {stats.slice(0, 6).map((stat) => (
            <div key={stat.label} className={`import-celebration-stat is-${stat.accent ?? 'cyan'}`}>
              <strong>{stat.value}</strong>
              <span>{stat.label}</span>
              {stat.hint && <small className="muted">{stat.hint}</small>}
            </div>
          ))}
        </div>

        {services.length > 0 && (
          <div className="import-celebration-services" aria-label="Imported services">
            {services.map((svc) => (
              <div key={svc.id} className="import-celebration-service-chip">
                <span className="import-celebration-check" aria-hidden="true">✓</span>
                <strong>{svc.label}</strong>
                <small className="muted">{serviceStatLine(svc)}</small>
              </div>
            ))}
          </div>
        )}

        <div className="import-celebration-actions">
          <button
            ref={primaryRef}
            type="button"
            className="pill pill-brand pill-lg"
            disabled={busy}
            onClick={() => onDismiss()}
          >
            Explore Muse 360
          </button>
          {!hasMediaServer ? (
            <button
              type="button"
              className="pill pill-glass pill-lg"
              disabled={busy}
              onClick={() => onDismiss('#/settings?s=servers')}
            >
              Connect Plex / Jellyfin
            </button>
          ) : (
            <button
              type="button"
              className="pill pill-glass pill-lg"
              disabled={busy}
              onClick={() => onDismiss('#/stats')}
            >
              View Library Stats
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Mounted in the main Shell (and optionally in SetupWizard with autoOpen=false) to display
 * the CSS-confetti congratulations modal automatically on next login / return visit after
 * background imports finish, or immediately when triggered from the completion banner.
 */
export function ImportCelebrationHost({
  autoOpen = true,
  queue: externalQueue,
  onQueueChange,
}: {
  autoOpen?: boolean;
  queue?: ImportQueueSnapshot | null;
  onQueueChange?: (next: ImportQueueSnapshot) => void;
}) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const managed = externalQueue !== undefined;
  const internal = useImportQueue(admin && !managed);
  const queue = managed ? externalQueue : internal.queue;
  const setQueue = useCallback(
    (next: ImportQueueSnapshot) => {
      if (managed) onQueueChange?.(next);
      else internal.setQueue(next);
    },
    [managed, onQueueChange, internal],
  );
  const reload = internal.reload;

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const sawActiveRef = useRef(readSawActive());
  const autoShownIdRef = useRef<string | null>(null);

  const summary = queue?.summary;
  const hasWork = Boolean(summary && (summary.running > 0 || summary.queued > 0 || summary.paused > 0));
  const celebration = queue?.celebration ?? null;

  useEffect(() => {
    if (hasWork) {
      sawActiveRef.current = true;
      writeSawActive(true);
    }
  }, [hasWork]);

  useEffect(() => {
    const onSignedIn = () => {
      sawActiveRef.current = false;
      writeSawActive(false);
      autoShownIdRef.current = null;
      if (!managed) void reload();
    };
    const onOpenManual = () => {
      setOpen(true);
    };
    window.addEventListener('muse:signed-in', onSignedIn);
    window.addEventListener(OPEN_CELEBRATION_EVENT, onOpenManual);
    return () => {
      window.removeEventListener('muse:signed-in', onSignedIn);
      window.removeEventListener(OPEN_CELEBRATION_EVENT, onOpenManual);
    };
  }, [managed, reload]);

  useEffect(() => {
    if (!autoOpen || !admin || hasWork || !celebration) return;
    if (sawActiveRef.current) return;
    if (autoShownIdRef.current === celebration.id) return;
    autoShownIdRef.current = celebration.id;
    setOpen(true);
  }, [autoOpen, admin, hasWork, celebration]);

  const dismiss = useCallback(async (navigateTo?: string) => {
    setOpen(false);
    writeSawActive(false);
    if (celebration) {
      setBusy(true);
      try {
        const res = await api<{ ok: true; queue: ImportQueueSnapshot }>('/import/celebration/dismiss', {
          method: 'POST',
          json: { id: celebration.id },
        });
        if (res.queue) setQueue(res.queue);
      } catch {
        /* ignore network errors on dismiss */
      } finally {
        setBusy(false);
      }
    }
    if (navigateTo) location.hash = navigateTo;
  }, [celebration, setQueue]);

  if (!admin || !open || !celebration) return null;

  return (
    <ImportCelebrationModal
      celebration={celebration}
      connectedServers={queue?.connectedServers}
      busy={busy}
      onDismiss={(to) => void dismiss(to)}
    />
  );
}
