// Shared multi-service API key collector, sequential background import queue monitor, and global progress banner.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, useApi, useLive } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { reloadLibrary, toast } from './library.ts';
import { StatusPill } from './settings.tsx';

export type ImportAppId = 'sonarr' | 'radarr' | 'lidarr' | 'seerr' | 'tautulli';

export type TautulliUser = { userId: string; username: string; friendlyName?: string; plays: number };

export type ImportProbeRes = {
  ok: true;
  app: ImportAppId;
  label: string;
  version?: string;
  from: string;
  stageId?: string;
  serverId?: string;
  counts: Record<string, number>;
  span?: { from: string; to: string };
  unmatchedUsers?: TautulliUser[];
  maskedSecrets: number;
  unsupported: string[];
  warnings: string[];
};

export type StagedImportService = {
  localId: string;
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
  keepSyncing: boolean;
  counts: Record<string, number>;
  maskedSecrets: number;
  unsupported: string[];
  warnings: string[];
};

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

export type ImportQueueSnapshot = {
  revision?: number;
  paused: boolean;
  activeId: string | null;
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
  { id: 'sonarr', name: 'Sonarr', tagline: 'TV shows, seasons & episode files', placeholder: 'http://127.0.0.1:8989', mediaHint: 'tv' },
  { id: 'radarr', name: 'Radarr', tagline: 'Movies, files, collections & profiles', placeholder: 'http://127.0.0.1:7878', mediaHint: 'movie' },
  { id: 'lidarr', name: 'Lidarr', tagline: 'Artists, albums & lossless tracks', placeholder: 'http://127.0.0.1:8686', mediaHint: 'music' },
  { id: 'seerr', name: 'Seerr / Overseerr', tagline: 'Household users, requests & watchlists', placeholder: '/config/seerr' },
  { id: 'tautulli', name: 'Tautulli', tagline: 'Historical Plex watch & play stats', placeholder: '/config/tautulli/tautulli.db' },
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
  settings: 'Importing folders, quality profiles & integrations…',
  reading: 'Reading source database…',
  importing: 'Importing library items & files…',
  finalizing: 'Finalizing & registering sync…',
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
    keepSyncing: s.keepSyncing,
    estimatedCounts: s.counts,
    maskedSecrets: s.maskedSecrets,
    unsupported: s.unsupported,
    warnings: s.warnings,
  }));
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

  const appendVerifiedService = (entry: StagedImportService) => {
    const dup = staged.some(
      (x) => x.app === entry.app && x.from.replace(/\/+$/, '').toLowerCase() === entry.from.replace(/\/+$/, '').toLowerCase(),
    );
    if (dup) {
      setError(`${entry.label} (${entry.from}) is already staged below.`);
      return;
    }
    const next = [...staged, entry];
    onStagedChange(next);
    const summary = formatCountsSummary(entry.counts, 2);
    toast(`Verified ${entry.label}${summary ? ` (${summary})` : ''} — added to queue.`);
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

      appendVerifiedService({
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
      appendVerifiedService({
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

  const confirmPendingTautulli = () => {
    if (!pendingTautulli) return;
    const { probe, dbPath: pPath, stageId, originalFilename } = pendingTautulli;
    const cleanMap = Object.fromEntries(
      Object.entries(userMap)
        .map(([k, v]): [string, string] => [k, v.trim()])
        .filter(([, v]) => v.length > 0),
    );
    appendVerifiedService({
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
  };

  const moveStaged = (idx: number, dir: -1 | 1) => {
    if (locked) return;
    const target = idx + dir;
    if (target < 0 || target >= staged.length) return;
    const next = [...staged];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved!);
    onStagedChange(next);
  };

  const removeStaged = (localId: string) => {
    if (locked) return;
    const victim = staged.find((x) => x.localId === localId);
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
      const res = await api<{ added: ImportQueueItem[]; queue: ImportQueueSnapshot }>('/import/queue', {
        json: { items: stagedToEnqueuePayload(staged), startImmediately: shouldStartNow },
      });
      onStagedChange([]);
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
              Quick verification only — takes ~1 second even for 300,000+ episode libraries.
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
              <button type="button" className="pill pill-white" disabled={locked} onClick={confirmPendingTautulli}>Add Tautulli to queue</button>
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
                <button className="pill pill-white" disabled={probing || locked}>{probing ? 'Verifying…' : 'Verify & add to queue'}</button>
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
              <button className="pill pill-white" disabled={probing || locked}>{probing ? 'Verifying…' : 'Verify & add to queue'}</button>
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
                <small className="muted">Helpful if you run multiple {activeMeta.name} instances (HD, 4K, Anime).</small>
              </label>
              <label className="setting-row is-switch switch" style={{ alignSelf: 'end' }}>
                <span className="setting-row-main">
                  <span className="setting-row-title">Keep syncing every 30 min</span>
                  <small className="muted">Read-only side-by-side mode until you switch over.</small>
                </span>
                <input type="checkbox" checked={keepSyncing} onChange={(e) => setKeepSyncing(e.target.checked)} />
              </label>
            </div>
            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="form-actions">
              <button className="pill pill-white" disabled={probing || locked}>
                {probing ? 'Verifying connection…' : 'Verify & add to queue'}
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
            {staged.map((item, idx) => (
              <li key={item.localId} className="import-queue-item is-staged">
                <span className="import-queue-pos" aria-hidden="true">#{idx + 1}</span>
                <div className="import-queue-body">
                  <div className="import-queue-head">
                    <strong>{item.label}</strong>
                    <StatusPill tone="ok">Verified{item.version ? ` v${item.version}` : ''}</StatusPill>
                    {item.keepSyncing && <StatusPill tone="muted">30m sync</StatusPill>}
                  </div>
                  <small className="muted">{item.from}</small>
                  {formatCountsSummary(item.counts) && (
                    <small className="import-queue-counts">{formatCountsSummary(item.counts)}</small>
                  )}
                  {item.maskedSecrets > 0 && (
                    <small className="s-warn">
                      {item.maskedSecrets} indexer/client password{item.maskedSecrets === 1 ? '' : 's'} hidden by {item.app} — will import paused.
                    </small>
                  )}
                </div>
                <div className="import-queue-actions">
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    disabled={idx === 0 || locked}
                    aria-label={`Move ${item.label} up`}
                    onClick={() => moveStaged(idx, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    disabled={idx === staged.length - 1 || locked}
                    aria-label={`Move ${item.label} down`}
                    onClick={() => moveStaged(idx, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    disabled={locked}
                    onClick={() => removeStaged(item.localId)}
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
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

/** Compact non-intrusive global progress bar shown in the main Shell for admins while background imports run. */
export function ImportQueueBanner() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { queue, setQueue } = useImportQueue(admin);
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!admin || !queue) return null;
  const { summary, items, paused } = queue;
  const hasWork = summary.running > 0 || summary.queued > 0 || summary.paused > 0;
  const hasFailure = !hasWork && summary.failed > 0;
  if (!hasWork && !hasFailure) return null;

  const latestKey = `${summary.running}:${summary.queued}:${summary.failed}:${summary.completed}`;
  if (hasFailure && dismissedAt === latestKey) return null;

  const active = items.find((i) => i.status === 'running') ?? items.find((i) => i.status === 'queued') ?? items.find((i) => i.status === 'paused') ?? items.find((i) => i.status === 'failed');
  const eta = active ? estimateEta(active) : null;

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

  return (
    <aside className={`import-global-banner${hasFailure ? ' is-error' : ''}`} role="status" aria-live="polite" aria-label="Background import progress">
      <div className="import-global-main">
        <span className={`import-global-dot${summary.running > 0 ? ' is-live' : ''}`} aria-hidden="true" />
        <div className="import-global-text">
          <strong>
            {summary.running > 0 && active
              ? `Importing ${active.label} (${summary.completed + 1} of ${summary.total - summary.cancelled}) · ${active.pct}%`
              : paused
                ? `Import queue paused (${summary.queued + summary.paused} remaining)`
                : summary.queued > 0
                  ? `Starting ${active?.label ?? 'import'} (${summary.queued} queued)…`
                  : `${summary.failed} background import${summary.failed === 1 ? '' : 's'} need attention`}
          </strong>
          <small className="muted">
            {summary.running > 0 && active
              ? [
                  active.progress.totalFiles > 0
                    ? `${active.progress.processedFiles.toLocaleString()} / ${active.progress.totalFiles.toLocaleString()} files`
                    : active.progress.totalItems > 0
                      ? `${active.progress.processedItems.toLocaleString()} / ${active.progress.totalItems.toLocaleString()} ${ITEM_UNIT[active.app]}`
                      : null,
                  active.progress.currentItem ? active.progress.currentItem : null,
                  eta,
                ].filter(Boolean).join(' · ')
              : hasFailure && active?.error
                ? active.error
                : 'Running sequentially in the background'}
          </small>
        </div>
      </div>

      {hasWork && (
        <div className="import-progress-bar is-banner">
          <div className={`import-progress-fill${summary.running > 0 ? ' is-active' : ''}`} style={{ width: `${summary.pct}%` }} />
        </div>
      )}

      <div className="import-global-actions">
        {hasWork && (
          <button type="button" className="pill pill-glass pill-sm" disabled={busy} onClick={() => void togglePause()}>
            {paused ? 'Resume' : 'Pause'}
          </button>
        )}
        <a href="#/settings?s=import" className="pill pill-white pill-sm">View queue</a>
        {hasFailure && (
          <button type="button" className="pill pill-glass pill-sm" onClick={() => setDismissedAt(latestKey)} aria-label="Dismiss import alert">
            ×
          </button>
        )}
      </div>
    </aside>
  );
}
