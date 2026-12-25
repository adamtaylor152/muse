// The Settings page "Health and tasks": system health, integration checks, hardlinks, recycle bin, tasks, logs and the metadata cache.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ago, api, bytes, onLive, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { configureImageCdn } from './data.ts';
import { toast } from './library.ts';
import { Advanced, Empty, KindTag, LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from './settings-primitives.tsx';

type DiskRow = { id: string; path: string; kind: string; works: number; exists: boolean; totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number; lowSpace: boolean };
type IndexerHealth = { id: string; name: string; implementation: string; enabled: boolean; disabledUntil: string | null; failing: boolean };
type ClientHealth = { id: string; name: string; implementation: string; enabled: boolean; category: string | null };
type Schedule = { every: number } | { at: string; until?: string } | { off: true };
type TaskRow = { kind: string; label: string; description: string; interval: string; schedule?: Schedule | null; shortest?: number; longest?: number; long?: boolean; needed?: boolean; lastStatus: string | null; lastFinishedAt: string | null; lastError: string | null; queued: number; running: number };
type SystemStatus = {
  runtime: { museVersion?: string; nodeVersion: string; platform: string; uptimeSeconds: number; memoryRssBytes: number; ffprobeAvailable: boolean; workerEnabled: boolean; pendingReleases: number; timeZone?: string };
  disks: DiskRow[];
  indexers: IndexerHealth[];
  clients: ClientHealth[];
  tasks: TaskRow[];
};

const hours = (n: number) => (n === 1 ? 'Every hour' : n === 24 ? 'Every day' : n === 168 ? 'Every week' : n % 24 === 0 ? `Every ${n / 24} days` : `Every ${n} hours`);

const said = (s: Schedule) => ('off' in s ? 'only when you start it' : 'every' in s ? hours(s.every).toLowerCase() : s.until ? `between ${s.at} and ${s.until}` : `once a day at ${s.at}`);

/** When one task runs: its usual interval, one of the admin's own, or a time of day. Kept only when saved, so looking through the choices changes nothing. */
function TaskSchedule({ task, onSaved }: { task: TaskRow; onSaved: () => Promise<void> }) {
  const own = task.schedule ?? null;
  const [draft, setDraft] = useState<Schedule | null>();
  const [busy, setBusy] = useState(false);
  const select = useRef<HTMLSelectElement>(null);
  const now = draft === undefined ? own : draft;
  const changed = JSON.stringify(now) !== JSON.stringify(own);
  const save = async () => {
    setBusy(true);
    try {
      await api(`/system/tasks/${encodeURIComponent(task.kind)}/schedule`, now ? { method: 'PUT', json: now } : { method: 'DELETE' });
      await onSaved();
      toast(now ? `“${task.label}” now runs ${said(now)}.` : `“${task.label}” runs as usual again.`);
      select.current?.focus(); // the Save button is gone
      setDraft(undefined);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const every = [...new Set([1, 2, 3, 6, 12, 24, 48, 168, ...(own && 'every' in own ? [own.every] : [])])].filter((n) => n >= (task.shortest ?? 1) && n <= (task.longest ?? 168)).sort((a, b) => a - b);
  return (
    <form className="task-when" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <select ref={select} aria-label={`When to run ${task.label}`} value={!now ? 'usual' : 'off' in now ? 'off' : 'at' in now ? 'at' : String(now.every)}
        onChange={(e) => { const v = e.target.value; setDraft(v === 'usual' ? null : v === 'off' ? { off: true } : v === 'at' ? (own && 'at' in own ? own : task.long ? { at: '01:00', until: '07:00' } : { at: '03:00' }) : { every: Number(v) }); }}>
        <option value="usual">As usual: {task.interval.charAt(0).toLowerCase() + task.interval.slice(1)}</option>
        {every.map((n) => <option key={n} value={n}>{hours(n)}</option>)}
        <option value="at">{task.long ? 'Only between two times' : 'Once a day at a set time'}</option>
        {!task.needed && <option value="off">Only when I start it</option>}
      </select>
      {now && 'at' in now && <input type="time" required aria-label={task.long ? `Time to start ${task.label}` : `Time of day to run ${task.label}`} value={now.at} onChange={(e) => setDraft({ ...now, at: e.target.value })} />}
      {now && 'at' in now && now.until !== undefined && <><span className="muted">to</span><input type="time" required aria-label={`Time to stop ${task.label}`} value={now.until} onChange={(e) => setDraft({ ...now, until: e.target.value })} /></>}
      {changed && <button className="pill pill-white pill-sm" disabled={busy} aria-label={`Save when to run ${task.label}`}>Save</button>}
    </form>
  );
}

type LogEntry = { id: number; at: string; level: 'info' | 'warn' | 'error'; source: string; message: string };
type UpdateStatus = {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  releaseName: string | null;
  publishedAt: string | null;
  checkedAt: string;
  error?: string;
};

type HardlinkCheck = {
  mappingId: string; clientName: string; remotePath: string; localPath: string;
  rootId: string; rootPath: string; rootKind: string;
  sameFilesystem: boolean; status: 'hardlink-ready' | 'copy-warning' | 'missing-path'; message: string;
};
type HardlinkReport = {
  roots: { id: string; path: string; kind: string; exists: boolean; dev: number | null }[];
  mappings: { id: string; clientName: string; remote: string; local: string; exists: boolean; dev: number | null }[];
  checks: HardlinkCheck[];
  allRootsSameFilesystem: boolean;
};

type RecycledItem = { path: string; relativePath: string; name: string; originalPath: string | null; size: number; deletedAt: string; binDir: string; rootPath: string | null };
type RecycleBinData = { retentionDays: number; customPath: string; totalBytes: number; count: number; items: RecycledItem[] };

type IntegrationDiag = { code: string; severity: 'error' | 'warning' | 'info'; title: string; detail: string; suggestion?: string };
type IntegrationDirCheck = {
  remotePath: string;
  localPath: string;
  mapped: boolean;
  status: 'readable' | 'unreadable' | 'permission-denied' | 'not-a-directory';
  hardlinkStatus: 'same-filesystem' | 'different-filesystem' | 'unknown';
  insideLibraryRoot?: string;
  suggestedMapping?: { remote: string; local: string };
};
type IntegrationHealthReport = {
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
    mediaServersReachable?: number;
    mediaServersTotal?: number;
  };
  clients: {
    id: string;
    name: string;
    implementation: string;
    protocol: string;
    enabled: boolean;
    category: string | null;
    reachable: boolean;
    version: string | null;
    latencyMs: number;
    error: string | null;
    paused: boolean;
    freeSpaceBytes: number | null;
    directories: IntegrationDirCheck[];
    diagnostics: IntegrationDiag[];
  }[];
  mediaServers?: {
    id: string;
    name: string;
    kind: string;
    reachable: boolean;
    version: string | null;
    latencyMs: number;
    error: string | null;
    updateAvailable: boolean;
    hasPendingRestart: boolean;
    uncoveredRoots: string[];
    diagnostics: IntegrationDiag[];
  }[];
  prowlarr: { configured: boolean; reachable?: boolean; version?: string | null; failingCount?: number; diagnostics: IntegrationDiag[] };
  globalDiagnostics: IntegrationDiag[];
};

// ponytail: folders with the same size and free space are treated as one disk. The API has no device id;
// add one to /system/status if two different disks ever report identical numbers.
const groupDisks = (disks: DiskRow[]) => {
  const byDisk = new Map<string, DiskRow[]>();
  for (const d of disks) {
    const key = d.exists ? `${d.totalBytes}:${d.freeBytes}` : d.id;
    byDisk.set(key, [...(byDisk.get(key) ?? []), d]);
  }
  return [...byDisk.values()];
};

const uptimeLabel = (sec: number) => {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return [d && `${d}d`, h && `${h}h`, `${m}m`].filter(Boolean).join(' ');
};

export function SystemHealthPanel() {
  const admin = canDo(useMe(), 'admin');
  const { data: status, error: statusError, reload: reloadStatus } = useApi<SystemStatus>('/system/status', ['activity', 'queue']);
  const { data: integHealth, error: integError, reload: reloadInteg } = useApi<IntegrationHealthReport>('/system/integrations/health', ['activity']);
  const { data: hardlinks, error: hardlinksError, reload: reloadHardlinks } = useApi<HardlinkReport>('/system/hardlinks');
  const { data: bin, error: binError, reload: reloadBin } = useApi<RecycleBinData>('/system/recycle-bin', ['activity']);
  const { data: updateInfo, reload: reloadUpdate } = useApi<UpdateStatus>('/system/update');
  const [checkingInteg, setCheckingInteg] = useState(false);
  const [logLevel, setLogLevel] = useState<'all' | 'info' | 'warn' | 'error'>('all');
  const [logQ, setLogQ] = useState('');
  const logUrl = `/system/logs?limit=150${logLevel !== 'all' ? `&level=${logLevel}` : ''}${logQ.trim() ? `&q=${encodeURIComponent(logQ.trim())}` : ''}`;
  const { data: logsRes, error: logsError, reload: reloadLogs } = useApi<{ entries: LogEntry[] }>(logUrl, ['log', 'activity']);
  const [runningTask, setRunningTask] = useState<string | null>(null);
  const [busyBin, setBusyBin] = useState(false);
  const [binVisible, setBinVisible] = useState(50);
  const [restoringPath, setRestoringPath] = useState<string | null>(null);
  const [restoreDest, setRestoreDest] = useState('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [downloadingDiag, setDownloadingDiag] = useState(false);
  const [srcPath, setSrcPath] = useState('');
  const [dstPath, setDstPath] = useState('');
  const [customCheck, setCustomCheck] = useState<{ status: string; message: string } | null>(null);

  const checkUpdatesNow = async () => {
    setCheckingUpdate(true);
    try {
      const r = await api<UpdateStatus>('/system/update?fresh=1');
      reloadUpdate();
      toast(r.updateAvailable ? `Muse 360 v${r.latestVersion} is available.` : r.error ? `Update check: ${r.error}` : `You’re up to date (v${r.currentVersion}).`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setCheckingUpdate(false);
    }
  };

  const downloadDiagnostics = async () => {
    setDownloadingDiag(true);
    try {
      const bundle = await api<Record<string, unknown>>('/system/diagnostics');
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `muse-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast('Downloaded redacted diagnostics bundle.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setDownloadingDiag(false);
    }
  };

  const runTask = async (t: TaskRow) => {
    setRunningTask(t.kind);
    try {
      await api(`/system/tasks/${encodeURIComponent(t.kind)}/run`, { method: 'POST' });
      toast(`Queued “${t.label}”. It runs in the background.`);
      reloadStatus();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setRunningTask(null);
    }
  };

  const checkCustomPaths = async (e: FormEvent) => {
    e.preventDefault();
    if (!srcPath.trim() || !dstPath.trim()) return;
    try {
      const r = await api<{ status: string; message: string }>('/system/hardlinks/check', {
        method: 'POST',
        json: { sourcePath: srcPath.trim(), targetPath: dstPath.trim() },
      });
      setCustomCheck(r);
    } catch (err) {
      toast((err as Error).message);
    }
  };

  const restoreItem = async (item: RecycledItem, destination?: string) => {
    setBusyBin(true);
    try {
      const r = await api<{ to: string }>('/system/recycle-bin/restore', {
        method: 'POST',
        json: { path: item.path, ...(destination ? { destination } : {}) },
      });
      toast(`Restored ${item.name} to ${r.to}.`);
      setRestoringPath(null);
      setRestoreDest('');
      reloadBin();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyBin(false);
    }
  };

  const availableRoots = hardlinks?.roots.map((r) => ({ id: r.id, path: r.path, kind: r.kind }))
    ?? status?.disks.map((d) => ({ id: d.id, path: d.path, kind: d.kind }))
    ?? [];

  const openCustomRestore = (item: RecycledItem) => {
    if (restoringPath === item.path) {
      setRestoringPath(null);
      setRestoreDest('');
      return;
    }
    const defaultRoot = availableRoots[0]?.path.replace(/\/+$/, '') ?? '';
    const rel = item.relativePath.replace(/^\/+/, '');
    setRestoringPath(item.path);
    setRestoreDest(defaultRoot ? `${defaultRoot}/${rel}` : '');
  };

  const deleteItem = async (item: RecycledItem) => {
    if (!confirm(`Permanently delete ${item.name} (${bytes(item.size)})? This cannot be undone.`)) return;
    setBusyBin(true);
    try {
      await api('/system/recycle-bin', { method: 'DELETE', json: { path: item.path } });
      toast(`Deleted ${item.name}.`);
      reloadBin();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyBin(false);
    }
  };

  const emptyAll = async () => {
    if (!bin?.count || !confirm(`Permanently empty all ${bin.count} recycled files (${bytes(bin.totalBytes)})?`)) return;
    setBusyBin(true);
    try {
      const r = await api<{ removed: number; freedBytes: number }>('/system/recycle-bin', { method: 'DELETE' });
      toast(`Emptied ${r.removed} ${r.removed === 1 ? 'file' : 'files'}, freeing ${bytes(r.freedBytes)}.`);
      reloadBin();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyBin(false);
    }
  };

  return (
    <>
      <Panel
        title="System health"
        lede="Disk space in each library folder, the state of the server, and whether a newer version is out."
        badge={updateInfo?.updateAvailable ? (
          <StatusPill tone="warn">v{updateInfo.latestVersion} available</StatusPill>
        ) : status?.runtime.museVersion ? (
          <StatusPill tone="ok">v{status.runtime.museVersion}</StatusPill>
        ) : undefined}
        actions={
          <>
            <button type="button" className="pill pill-glass" disabled={checkingUpdate} onClick={() => void checkUpdatesNow()}>
              {checkingUpdate ? 'Checking…' : 'Check for updates'}
            </button>
            <button type="button" className="pill pill-glass" onClick={() => { reloadStatus(); reloadInteg(); reloadHardlinks(); reloadBin(); reloadLogs(); }}>Refresh</button>
          </>
        }
      >
        {updateInfo?.updateAvailable && (
          <div className="callout callout-warn">
            <strong>{updateInfo.releaseName || `Muse 360 v${updateInfo.latestVersion}`} is available</strong>
            <small className="muted">
              You are running v{updateInfo.currentVersion}{updateInfo.publishedAt ? `, and this one was published ${ago(updateInfo.publishedAt)}` : ''}.
            </small>
            <div className="toolbar">
              <button
                type="button"
                className="pill pill-glass pill-sm"
                onClick={() => {
                  const cmd = `docker compose pull && docker compose up -d`;
                  void navigator.clipboard?.writeText(cmd).then(() => toast('Copied Docker update command.'));
                }}
              >
                Copy Docker update command
              </button>
              {updateInfo.releaseUrl && (
                <a className="pill pill-glass pill-sm" href={updateInfo.releaseUrl} target="_blank" rel="noreferrer">Release notes</a>
              )}
            </div>
          </div>
        )}
        {statusError && <LoadError what={status ? 'the latest system status' : 'system status'} error={statusError} retry={reloadStatus} />}
        {!status ? (!statusError && <p className="settings-note">Checking the system…</p>) : (
          <>
            <dl className="kpi-grid">
              <div className="kpi-card"><dt>Uptime</dt><dd>{uptimeLabel(status.runtime.uptimeSeconds)}</dd></div>
              <div className="kpi-card"><dt>Node</dt><dd>{status.runtime.nodeVersion}</dd></div>
              <div className="kpi-card"><dt>Memory</dt><dd>{bytes(status.runtime.memoryRssBytes)}</dd></div>
              <div className="kpi-card">
                <dt>MediaInfo</dt>
                <dd className={status.runtime.ffprobeAvailable ? undefined : 's-wanted'}>{status.runtime.ffprobeAvailable ? 'Active' : 'Not installed'}</dd>
              </div>
              <div className="kpi-card"><dt>Background worker</dt><dd>{status.runtime.workerEnabled ? 'Running' : 'Off'}</dd></div>
              <div className="kpi-card">
                <dt>Indexers</dt>
                <dd className={status.indexers.some((i) => i.failing) ? 's-problem' : undefined}>
                  {status.indexers.filter((i) => i.enabled && !i.failing).length} of {status.indexers.length} healthy
                </dd>
              </div>
              <div className="kpi-card">
                <dt>Download clients</dt>
                <dd className={integHealth && (integHealth.summary.clientsReachable < integHealth.summary.clientsTotal || integHealth.summary.errors > 0) ? 's-problem' : integHealth && integHealth.summary.warnings > 0 ? 's-wanted' : undefined}>
                  {integHealth
                    ? `${integHealth.summary.clientsReachable} of ${integHealth.summary.clientsTotal} reachable`
                    : `${status.clients.filter((c) => c.enabled).length} enabled`}
                </dd>
              </div>
            </dl>

            {status.disks.length === 0 ? (
              <Empty>No library folders yet. Add a Movies, TV or Music folder under <a href="#/settings?s=folders" className="link-btn">Folders</a>.</Empty>
            ) : (
              <table className="data disk-table">
                <thead><tr><th>Disk and its folders</th><th>Used</th><th className="num">Free</th><th className="num">Size</th></tr></thead>
                <tbody>
                  {groupDisks(status.disks).map((g) => {
                    const d = g[0]!;
                    const bad = g.some((f) => f.lowSpace);
                    return (
                      <tr key={d.id}>
                        <td>
                          {g.map((f) => (
                            <div key={f.id} className="disk-folder">
                              <KindTag kind={f.kind} />
                              <code>{f.path}</code>
                              <small className={f.exists ? 'muted' : 's-problem'}>{f.exists ? `${f.works.toLocaleString()} ${f.works === 1 ? 'title' : 'titles'}` : 'Folder unreachable'}</small>
                            </div>
                          ))}
                        </td>
                        <td>
                          {d.exists && (
                            <div className={bad ? 'meter meter-bad' : 'meter'} role="progressbar" aria-label={`${d.path} disk usage`} aria-valuenow={d.usedPct} aria-valuemin={0} aria-valuemax={100}>
                              <span style={{ width: `${d.usedPct}%` }} />
                            </div>
                          )}
                        </td>
                        <td className={`num ${bad ? 's-problem' : ''}`}>{d.exists ? `${bad ? 'Low: ' : ''}${bytes(d.freeBytes)} (${100 - d.usedPct}%)` : ''}</td>
                        <td className="num muted">{d.exists ? bytes(d.totalBytes) : ''}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </>
        )}
        <div className="settings-actions">
          <button type="button" className="pill pill-glass" disabled={downloadingDiag} onClick={() => void downloadDiagnostics()}>
            {downloadingDiag ? 'Preparing…' : 'Download diagnostics'}
          </button>
          {admin && <a className="pill pill-glass" href="#/setup">Setup wizard</a>}
        </div>
      </Panel>

      <Panel
        title="Download clients and media servers"
        lede="Checks that each download client and media server can be reached and is set up safely."
        badge={integHealth ? (
          <StatusPill tone={integHealth.summary.status === 'error' ? 'bad' : integHealth.summary.status === 'warning' ? 'warn' : 'ok'}>
            {integHealth.summary.status === 'error'
              ? `${integHealth.summary.errors} ${integHealth.summary.errors === 1 ? 'error' : 'errors'}`
              : integHealth.summary.status === 'warning'
                ? `${integHealth.summary.warnings} ${integHealth.summary.warnings === 1 ? 'warning' : 'warnings'}`
                : 'All clear'}
          </StatusPill>
        ) : undefined}
        actions={
          <button
            type="button"
            className="pill pill-glass"
            disabled={checkingInteg}
            onClick={async () => {
              setCheckingInteg(true);
              try {
                await api('/system/integrations/health/run', { method: 'POST' });
                reloadInteg();
                reloadHardlinks();
                toast('Checks finished.');
              } catch (e) {
                toast((e as Error).message);
              } finally {
                setCheckingInteg(false);
              }
            }}
          >
            {checkingInteg ? 'Checking…' : 'Run checks'}
          </button>
        }
      >
        {integError && <LoadError what={integHealth ? 'the latest check results' : 'the check results'} error={integError} retry={reloadInteg} />}
        {!integHealth ? (!integError && <p className="settings-note">Checking download clients, media servers, folders and indexers…</p>) : (
          <>
            {(integHealth.summary.mediaServersTotal ?? 0) > 0 && (
              <p className="settings-note">
                {integHealth.summary.clientsReachable} of {integHealth.summary.clientsTotal} download clients reachable,{' '}
                {integHealth.summary.indexersHealthy} of {integHealth.summary.indexersTotal} indexers healthy,{' '}
                {integHealth.summary.mediaServersReachable ?? 0} of {integHealth.summary.mediaServersTotal} media servers reachable.
              </p>
            )}
            <DiagCallouts items={integHealth.globalDiagnostics} />
            <DiagCallouts items={integHealth.prowlarr.diagnostics} />
            {integHealth.clients.length === 0 ? (
              <Empty>No download clients yet. Add one under <a href="#/settings?s=clients" className="link-btn">Download clients</a>.</Empty>
            ) : (
              <ul className="rows">
                {integHealth.clients.map((c) => {
                  const errCount = c.diagnostics.filter((d) => d.severity === 'error').length;
                  const warnCount = c.diagnostics.filter((d) => d.severity === 'warning').length;
                  return (
                    <li key={c.id} className="row">
                      <div className="row-main">
                        <span className="row-title">
                          {c.name}{' '}
                          {!c.enabled ? <StatusPill tone="muted">Paused</StatusPill>
                            : !c.reachable ? <StatusPill tone="bad">Unreachable</StatusPill>
                            : errCount > 0 ? <StatusPill tone="bad">{errCount} {errCount === 1 ? 'error' : 'errors'}</StatusPill>
                            : warnCount > 0 ? <StatusPill tone="warn">{warnCount} {warnCount === 1 ? 'warning' : 'warnings'}</StatusPill>
                            : <StatusPill tone="ok">Healthy</StatusPill>}
                        </span>
                        <small className="muted">
                          {c.implementation}
                          {c.version ? ` · ${c.version}` : ''}
                          {c.category ? ` · category ${c.category}` : ''}
                          {c.reachable && c.latencyMs ? ` · ${c.latencyMs} ms` : ''}
                          {c.freeSpaceBytes != null ? ` · ${bytes(c.freeSpaceBytes)} free` : ''}
                        </small>
                        {c.directories.map((dir) => (
                          <div key={dir.remotePath} className="toolbar">
                            <StatusPill tone={dir.status === 'readable' && !dir.insideLibraryRoot ? (dir.hardlinkStatus === 'different-filesystem' ? 'warn' : 'ok') : 'bad'}>
                              {dir.status === 'readable'
                                ? dir.insideLibraryRoot
                                  ? 'Overlaps library'
                                  : dir.hardlinkStatus === 'same-filesystem'
                                    ? 'Readable, hardlinks work'
                                    : dir.hardlinkStatus === 'different-filesystem'
                                      ? 'Readable, files are copied'
                                      : 'Readable'
                                : dir.status === 'permission-denied'
                                  ? 'Permission denied'
                                  : 'Unreadable'}
                            </StatusPill>
                            <code>{dir.remotePath}</code>
                            {dir.mapped && <><span className="muted">→</span><code>{dir.localPath}</code></>}
                            {dir.suggestedMapping && (
                              <button
                                type="button"
                                className="pill pill-glass pill-sm"
                                onClick={async () => {
                                  try {
                                    await api('/path-mappings', { json: { clientId: c.id, ...dir.suggestedMapping } });
                                    toast(`Mapped ${dir.suggestedMapping!.remote} → ${dir.suggestedMapping!.local}.`);
                                    reloadInteg();
                                    reloadHardlinks();
                                  } catch (e) {
                                    toast((e as Error).message);
                                  }
                                }}
                              >
                                Map to {dir.suggestedMapping.local}
                              </button>
                            )}
                          </div>
                        ))}
                        <DiagLines items={c.diagnostics} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {(integHealth.mediaServers?.length ?? 0) > 0 && (
              <>
                <h4 className="settings-subhead">Media servers</h4>
                <ul className="rows">
                  {integHealth.mediaServers!.map((ms) => {
                    const errCount = ms.diagnostics.filter((d) => d.severity === 'error').length;
                    const warnCount = ms.diagnostics.filter((d) => d.severity === 'warning').length;
                    return (
                      <li key={ms.id} className="row">
                        <div className="row-main">
                          <span className="row-title">
                            {ms.name}{' '}
                            {!ms.reachable ? <StatusPill tone="bad">Unreachable</StatusPill>
                              : errCount > 0 ? <StatusPill tone="bad">{errCount} {errCount === 1 ? 'error' : 'errors'}</StatusPill>
                              : warnCount > 0 ? <StatusPill tone="warn">{warnCount} {warnCount === 1 ? 'warning' : 'warnings'}</StatusPill>
                              : <StatusPill tone="ok">Healthy</StatusPill>}
                          </span>
                          <small className="muted">
                            {ms.kind}
                            {ms.version ? ` · ${ms.version}` : ''}
                            {ms.reachable && ms.latencyMs ? ` · ${ms.latencyMs} ms` : ''}
                          </small>
                          <DiagLines items={ms.diagnostics} />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </>
        )}
      </Panel>

      <Panel
        title="Hardlinks and instant moves"
        lede="Checks whether finished downloads can be hardlinked into your library, which needs both folders on the same filesystem."
      >
        {hardlinksError && <LoadError what={hardlinks ? 'the latest filesystem check' : 'the filesystem check'} error={hardlinksError} retry={reloadHardlinks} />}
        {!hardlinks ? (!hardlinksError && <p className="settings-note">Checking filesystems…</p>) : (
          <>
            {hardlinks.checks.length > 0 ? (
              <ul className="rows">
                {hardlinks.checks.map((c) => (
                  <li key={`${c.mappingId}-${c.rootId}`} className="row">
                    <div className="row-main">
                      <span className="row-title">
                        <code>{c.localPath}</code> <span className="muted">→</span> <code>{c.rootPath}</code>{' '}
                        <StatusPill tone={c.status === 'hardlink-ready' ? 'ok' : c.status === 'copy-warning' ? 'warn' : 'bad'}>
                          {c.status === 'hardlink-ready' ? 'Hardlinks work' : c.status === 'copy-warning' ? 'Files are copied' : 'Unreachable'}
                        </StatusPill>
                      </span>
                      <small className="muted">{c.message}</small>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="settings-note">
                {hardlinks.allRootsSameFilesystem
                  ? 'All your library folders are on one filesystem. Test your download folder below to check that hardlinks work.'
                  : 'Your library folders are on more than one filesystem. Test a download folder below to check that hardlinks work.'}
              </p>
            )}

            <form className="settings-stack" onSubmit={(e) => void checkCustomPaths(e)}>
              <h4 className="settings-subhead">Test two folders</h4>
              <div className="settings-list">
                <SettingRow
                  label="Download folder"
                  hint="Where your download client saves finished files."
                  control={(ids) => <input {...ids} className="input-mono" placeholder="/data/downloads" value={srcPath} onChange={(e) => setSrcPath(e.target.value)} />}
                />
                <SettingRow
                  label="Library folder"
                  hint="The folder those files are imported into."
                  control={(ids) => <input {...ids} className="input-mono" placeholder={hardlinks.roots[0]?.path ?? '/data/media/movies'} value={dstPath} onChange={(e) => setDstPath(e.target.value)} />}
                />
              </div>
              <div className="settings-actions">
                <button type="submit" className="pill pill-white" disabled={!srcPath.trim() || !dstPath.trim()}>Test hardlink</button>
              </div>
              {customCheck && (
                <div className={`callout${customCheck.status === 'hardlink-ready' ? ' callout-ok' : customCheck.status === 'copy-warning' ? ' callout-warn' : ' callout-bad'}`}>
                  <strong>{customCheck.status === 'hardlink-ready' ? 'Hardlinks work' : customCheck.status === 'copy-warning' ? 'Files are copied' : 'Could not check'}</strong>
                  <small className="muted">{customCheck.message}</small>
                </div>
              )}
            </form>
          </>
        )}
      </Panel>

      <Panel
        title="Recycle bin"
        lede={`Replaced and removed files are kept here ${bin?.retentionDays ? `for ${bin.retentionDays} days` : 'until you empty the bin'}.`}
        badge={bin ? <StatusPill tone={bin.count > 0 ? 'warn' : 'muted'}>{bin.count} {bin.count === 1 ? 'file' : 'files'}</StatusPill> : undefined}
        actions={bin && bin.count > 0 ? (
          <button type="button" className="pill pill-glass pill-danger" disabled={busyBin} onClick={() => void emptyAll()}>Empty bin ({bytes(bin.totalBytes)})</button>
        ) : undefined}
      >
        {binError && <LoadError what={bin ? 'the latest recycle bin contents' : 'the recycle bin'} error={binError} retry={reloadBin} />}
        {!bin ? (!binError && <p className="settings-note">Reading the recycle bin…</p>) : bin.items.length === 0 ? (
          <Empty>The recycle bin is empty. Files that an upgrade replaces or that you remove show up here.</Empty>
        ) : (
          <>
            <ul className="rows">
              {bin.items.slice(0, binVisible).map((item) => {
                const isCustomRestoreOpen = restoringPath === item.path;
                return (
                  <li key={item.path} className={`row${isCustomRestoreOpen ? ' row-open' : ''}`}>
                    <div className="row-main">
                      <span className="row-title">{item.name}</span>
                      <small className="muted row-sub">{item.relativePath} · {bytes(item.size)} · removed {ago(item.deletedAt)}</small>
                    </div>
                    <div className="row-actions">
                      {item.originalPath ? (
                        <button type="button" className="pill pill-glass pill-sm" disabled={busyBin} onClick={() => void restoreItem(item)}>Restore</button>
                      ) : (
                        <button
                          type="button"
                          className="pill pill-glass pill-sm"
                          disabled={busyBin}
                          aria-expanded={isCustomRestoreOpen}
                          onClick={() => openCustomRestore(item)}
                        >
                          {isCustomRestoreOpen ? 'Cancel' : 'Restore to…'}
                        </button>
                      )}
                      <button type="button" className="pill pill-glass pill-danger pill-sm" disabled={busyBin} onClick={() => void deleteItem(item)}>Delete</button>
                    </div>
                    {isCustomRestoreOpen && (
                      <form
                        className="row-detail settings-stack"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (restoreDest.trim()) void restoreItem(item, restoreDest.trim());
                        }}
                      >
                        {availableRoots.length > 0 && (
                          <div className="chips" role="group" aria-label="Library folders">
                            {availableRoots.map((root) => {
                              const rel = item.relativePath.replace(/^\/+/, '');
                              const candidate = `${root.path.replace(/\/+$/, '')}/${rel}`;
                              return (
                                <button
                                  key={root.id}
                                  type="button"
                                  aria-pressed={restoreDest === candidate}
                                  onClick={() => setRestoreDest(candidate)}
                                >
                                  {root.path}
                                </button>
                              );
                            })}
                          </div>
                        )}
                        <div className="settings-list">
                          <SettingRow
                            label="Restore to"
                            hint="The full path the file goes back to."
                            control={(ids) => (
                              <input
                                {...ids}
                                className="input-mono"
                                placeholder={`/media/movies/${item.relativePath}`}
                                value={restoreDest}
                                onChange={(e) => setRestoreDest(e.target.value)}
                                required
                              />
                            )}
                          />
                        </div>
                        <div className="settings-actions">
                          <button type="submit" className="pill pill-white" disabled={busyBin || !restoreDest.trim()}>Restore file</button>
                        </div>
                      </form>
                    )}
                  </li>
                );
              })}
            </ul>
            {bin.items.length > binVisible && (
              <div className="toolbar">
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setBinVisible((n) => n + 50)}>
                  Show more ({bin.items.length - binVisible} remaining)
                </button>
                <button type="button" className="link-btn" onClick={() => setBinVisible(bin.items.length)}>
                  Show all ({bin.items.length})
                </button>
              </div>
            )}
          </>
        )}
      </Panel>

      <Panel
        title="Background tasks"
        lede={`Work Muse 360 does on its own. Choose when each task runs, or start one now.${status?.runtime.timeZone ? ` Times are the server’s, in ${status.runtime.timeZone.replace(/_/g, ' ')}.` : ''}`}
      >
        {statusError && <LoadError what={status ? 'the latest task status' : 'background tasks'} error={statusError} retry={reloadStatus} />}
        {!status ? (!statusError && <p className="settings-note">Loading tasks…</p>) : status.tasks.length === 0 ? (
          <Empty>No background tasks are set up on this server.</Empty>
        ) : (
          <ul className="rows">
            {status.tasks.map((t) => (
              <li key={t.kind} className="row">
                <div className="row-main">
                  <span className="row-title">
                    {t.label}{' '}
                    {t.running > 0 ? <StatusPill tone="warn">Running</StatusPill>
                      : t.queued > 0 ? <StatusPill tone="info">Queued</StatusPill>
                      : t.lastError ? <StatusPill tone="bad">Failed</StatusPill>
                      : t.lastFinishedAt ? <StatusPill tone="ok">Finished</StatusPill>
                      : <StatusPill tone="muted">Not run yet</StatusPill>}
                  </span>
                  <small className="muted row-sub">{t.description}</small>
                  <small className={t.lastError && t.running === 0 && t.queued === 0 ? 's-problem' : 'muted'}>
                    {[t.shortest ? '' : `${t.interval}.`,
                      t.running > 0 || t.queued > 0 ? '' : t.lastError ? `Last run failed: ${t.lastError}` : t.lastFinishedAt ? `Last finished ${ago(t.lastFinishedAt)}.` : ''].filter(Boolean).join(' ')}
                  </small>
                  {t.shortest && <TaskSchedule task={t} onSaved={reloadStatus} />}
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="pill pill-glass pill-sm"
                    disabled={runningTask === t.kind || t.running > 0}
                    onClick={() => void runTask(t)}
                  >
                    {runningTask === t.kind || t.running > 0 ? 'Running…' : 'Run now'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="Live logs"
        lede="What the server is doing right now, with tokens and API keys removed."
        actions={
          <button type="button" className="pill pill-glass" onClick={reloadLogs}>Refresh</button>
        }
      >
        <div className="settings-list">
          <SettingRow
            label="Level"
            hint="Show every entry, or only one kind."
            control={(ids) => (
              <select {...ids} value={logLevel} onChange={(e) => setLogLevel(e.target.value as typeof logLevel)}>
                <option value="all">All</option>
                <option value="info">Info</option>
                <option value="warn">Warnings</option>
                <option value="error">Errors</option>
              </select>
            )}
          />
          <SettingRow
            label="Filter"
            hint="Matches the source or the message."
            control={(ids) => <input {...ids} type="search" placeholder="import" value={logQ} onChange={(e) => setLogQ(e.target.value)} />}
          />
        </div>
        {logsError && <LoadError what={logsRes ? 'the latest log entries' : 'the logs'} error={logsError} retry={reloadLogs} />}
        {!logsRes ? (!logsError && <p className="settings-note">Loading logs…</p>) : logsRes.entries.length === 0 ? (
          <Empty>{logLevel !== 'all' || logQ.trim() ? 'No log entries match this filter.' : 'Nothing has been logged yet.'}</Empty>
        ) : (
          <div className="log-console" role="log" aria-live="polite">
            {logsRes.entries.map((entry) => (
              <div key={entry.id} className={`log-line log-${entry.level}`}>
                <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
                <span className={`log-lvl log-lvl-${entry.level}`}>{entry.level.toUpperCase()}</span>
                <span className="log-src">{entry.source}</span>
                <span className="log-msg">{entry.message}</span>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <MuseIdCoveragePanel />

      <AggregatorOpsPanel />
    </>
  );
}

const severityWord = (s: IntegrationDiag['severity']) => (s === 'error' ? 'Error' : s === 'warning' ? 'Warning' : 'Note');

function DiagCallouts({ items }: { items: IntegrationDiag[] }) {
  return items.map((d, i) => (
    <div key={`${d.code}-${i}`} className={`callout${d.severity === 'error' ? ' callout-bad' : d.severity === 'warning' ? ' callout-warn' : ''}`}>
      <strong>{severityWord(d.severity)}: {d.title}</strong>
      <small className="muted">{d.detail}</small>
      {d.suggestion && <small>{d.suggestion}</small>}
    </div>
  ));
}

function DiagLines({ items }: { items: IntegrationDiag[] }) {
  return items.map((d, i) => (
    <small key={`${d.code}-${i}`} className="muted">
      <strong className={d.severity === 'error' ? 's-problem' : d.severity === 'warning' ? 's-wanted' : undefined}>{severityWord(d.severity)}: {d.title}</strong>{' '}
      {d.detail}{d.suggestion ? ` ${d.suggestion}` : ''}
    </small>
  ));
}

type QuotaBucketRow = {
  bucket: string;
  day: string;
  usedToday: number;
  dailyLimit: number;
  remaining: number;
  pctUsed: number;
  reserveOnly: boolean;
  exhausted: boolean;
  cooldownUntil: string | null;
  publishedLimit: string;
  ttlPolicy: string;
};

type AggStatsPayload = {
  enabled: boolean;
  configured: boolean;
  directImages?: boolean;
  aggregatorUrl?: string | null;
  quotas?: { day: string; buckets: QuotaBucketRow[] };
  statsError?: string;
  stats?: {
    uptimeSec: number;
    memoryMb: { rss: number; heapUsed: number };
    health?: { status: 'ok' | 'degraded'; flags: { flag: string; source: string; since: string; message: string }[] };
    errors?: {
      total: number;
      lastHour: number;
      bySource: Record<string, number>;
      recent: { id: number; at: string; severity: 'error' | 'warn'; source: string; message: string; code?: string }[];
    };
    providers: Record<string, { fresh: number; stale: number; miss: number; hitRate: number }>;
    apiCache: { provider: string; rows: number; bytes: number }[];
    hygiene?: { totalRows: number; hotRows7d: number; coldRows180d: number };
    artistArt: Record<string, number>;
    images: { files: number; bytes: number };
    r2?: {
      enabled: boolean;
      bucket?: string;
      publicUrl?: string | null;
      mirrored?: number;
      uploads?: number;
      totalObjects?: number;
      totalBytes?: number;
      totalMb?: number;
      mirroredLast24h?: number;
      byType?: Record<string, { objects: number; bytes: number }>;
      webpOptimize?: boolean;
      webpConverted?: number;
      webpSavedBytes?: number;
      backupLifecycleDays?: number;
    };
    backups?: {
      latest: { bucket: string; objectKey: string; bytes: number; durationMs: number; status: 'ok' | 'error'; error: string | null; at: string } | null;
      recentOkCount: number;
      recentTotalBytes: number;
    };
    endpoints?: { route: string; requests: number; errors5xx: number; avgMs: number }[];
    installs: { activeToday: number; active7d: number; flagged: number; revoked: number };
    jobs: Record<string, { lastRunAt: string; error?: string }>;
  };
};

type MuseIdBucket = { total: number; linked: number; percent: number };
type MuseIdLinkJob = {
  sweepId?: string;
  running: boolean;
  status?: 'running' | 'done' | 'interrupted' | 'unconfigured';
  phase: 'works' | 'episodes' | 'done';
  kindIndex: number;
  retryCount?: number;
  error?: string | null;
  worksChecked: number;
  worksLinked: number;
  seriesChecked: number;
  episodesLinked: number;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
};
type MuseIdStatsPayload = {
  movies: MuseIdBucket;
  series: MuseIdBucket;
  episodes: MuseIdBucket;
  artists: MuseIdBucket;
  albums: MuseIdBucket;
  overall: MuseIdBucket;
  linkJob?: MuseIdLinkJob | null;
};

const MUSE_KIND_LABELS = ['movies', 'TV shows', 'artists', 'albums'] as const;
const MUSE_ID_LEDE = 'How much of your library is linked to a MuseID, the permanent ID Muse 360 shares with Plex, Jellyfin and .nfo files.';

function MuseIdCoveragePanel() {
  const [data, setData] = useState<MuseIdStatsPayload>();
  const [busy, setBusy] = useState<'link' | 'nfo' | null>(null);
  const [loadError, setLoadError] = useState<string>();
  const inFlightRef = useRef(false);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const pollTimerRef = useRef<number | null>(null);

  const fetchStats = useCallback(async () => {
    if (inFlightRef.current) {
      pendingRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      const next = await api<MuseIdStatsPayload>('/system/muse-id/stats');
      if (mountedRef.current) { setData(next); setLoadError(undefined); }
    } catch (e) {
      // keep last known stats on transient UI poll errors
      if (mountedRef.current) setLoadError((e as Error).message);
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current && pendingRef.current) {
        pendingRef.current = false;
        void fetchStats();
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void fetchStats();
    const unsub = onLive((type) => {
      if (type === 'activity') void fetchStats();
    });
    return () => {
      mountedRef.current = false;
      unsub();
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [fetchStats]);

  const linkRunning = Boolean(data?.linkJob?.running);

  // Schedule the next poll only after the previous response settles (never aborting in-flight polls).
  useEffect(() => {
    if (!linkRunning) return;
    let cancelled = false;
    const scheduleNext = () => {
      pollTimerRef.current = window.setTimeout(async () => {
        if (cancelled) return;
        await fetchStats();
        if (!cancelled) scheduleNext();
      }, 3000);
    };
    scheduleNext();
    return () => {
      cancelled = true;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [linkRunning, fetchStats]);

  if (!data) {
    return loadError ? (
      <Panel title="MuseID coverage" lede={MUSE_ID_LEDE}>
        <LoadError what="MuseID coverage" error={loadError} retry={() => void fetchStats()} />
      </Panel>
    ) : null;
  }

  const linkAll = async () => {
    setBusy('link');
    try {
      const res = await api<{
        linked: number;
        episodesLinked?: number;
        remaining: number;
        backgroundQueued?: boolean;
        linkJob?: MuseIdLinkJob | null;
        stats?: MuseIdStatsPayload;
      }>('/system/muse-id/backfill', { method: 'POST', json: {} });
      if (res.stats) setData({ ...res.stats, linkJob: res.linkJob ?? null });
      const jobStatus = res.linkJob?.status;
      if (jobStatus === 'unconfigured') {
        toast(res.linkJob?.error ?? 'Cloud metadata aggregator is not configured.');
      } else if (jobStatus === 'interrupted') {
        toast(res.linkJob?.error ?? 'MuseID linking was interrupted by a temporary aggregator error. Try again shortly.');
      } else if (res.backgroundQueued) {
        toast(`Linking the whole library to MuseIDs. ${res.linked.toLocaleString()} linked so far, and the rest continues in the background.`);
      } else if (res.linked > 0 || (res.episodesLinked ?? 0) > 0) {
        const parts: string[] = [];
        if (res.linked > 0) parts.push(`${res.linked.toLocaleString()} titles`);
        if ((res.episodesLinked ?? 0) > 0) parts.push(`${res.episodesLinked!.toLocaleString()} episodes`);
        toast(`Linked ${parts.join(' and ')} to MuseIDs.`);
      } else if (jobStatus === 'done' || res.linkJob?.phase === 'done') {
        toast('All cached MuseID matches are already linked.');
      } else {
        toast('MuseID linking stopped before completing. Try again shortly.');
      }
      void fetchStats();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const exportNfo = async () => {
    setBusy('nfo');
    try {
      const res = await api<{ works: number; filesWritten: number }>('/library/export-nfo', { method: 'POST', json: {} });
      toast(`Wrote ${res.filesWritten.toLocaleString()} .nfo sidecars across ${res.works.toLocaleString()} titles.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const rows: { key: string; label: string; stat: MuseIdBucket }[] = [
    { key: 'movies', label: 'Movies', stat: data.movies },
    { key: 'series', label: 'TV shows', stat: data.series },
    { key: 'episodes', label: 'Episodes', stat: data.episodes },
    { key: 'artists', label: 'Artists', stat: data.artists },
    { key: 'albums', label: 'Albums', stat: data.albums },
  ];

  const tone = data.overall.total === 0 ? 'muted' : data.overall.percent >= 90 ? 'ok' : data.overall.percent >= 50 ? 'info' : 'warn';
  const lj = data.linkJob;
  const linkInterrupted = Boolean(lj && !lj.running && (lj.status === 'interrupted' || (lj.phase !== 'done' && lj.status !== 'unconfigured')));
  const linkUnconfigured = Boolean(lj && lj.status === 'unconfigured');
  const linkProgressLabel = lj?.running
    ? lj.phase === 'episodes'
      ? `Linking episodes in the background: ${lj.episodesLinked.toLocaleString()} linked across ${lj.seriesChecked.toLocaleString()} shows so far.`
      : `Linking ${MUSE_KIND_LABELS[lj.kindIndex] ?? 'library'} in the background: ${lj.worksLinked.toLocaleString()} linked of ${lj.worksChecked.toLocaleString()} checked so far.`
    : linkInterrupted
      ? `The last run was interrupted (${lj?.error ?? 'aggregator unavailable'}). Choose “Link library” to try again.`
      : linkUnconfigured
        ? (lj?.error ?? 'Cloud metadata aggregator is not configured.')
        : null;

  return (
    <Panel
      title="MuseID coverage"
      lede={MUSE_ID_LEDE}
      badge={
        <StatusPill tone={linkRunning ? 'info' : linkInterrupted ? 'warn' : linkUnconfigured ? 'muted' : tone}>
          {linkRunning
            ? 'Linking'
            : linkInterrupted
              ? 'Interrupted'
              : linkUnconfigured
                ? 'Aggregator not set up'
                : data.overall.total > 0
                  ? `${data.overall.percent}% linked`
                  : 'No titles yet'}
        </StatusPill>
      }
      actions={
        <>
          <button type="button" className="pill pill-white" disabled={busy !== null || linkRunning} onClick={() => void linkAll()}>
            {busy === 'link' || linkRunning ? 'Linking…' : 'Link library'}
          </button>
          <button type="button" className="pill pill-glass" disabled={busy !== null} onClick={() => void exportNfo()}>
            {busy === 'nfo' ? 'Writing…' : 'Write .nfo files'}
          </button>
        </>
      }
    >
      {linkProgressLabel && <p className="settings-note">{linkProgressLabel}</p>}
      <table className="data disk-table">
        <thead><tr><th>Type</th><th>Linked</th><th className="num">Titles</th><th className="num">Share</th></tr></thead>
        <tbody>
          {rows.map(({ key, label, stat }) => (
            <tr key={key}>
              <td>{label}</td>
              <td>
                <div className="meter" role="progressbar" aria-label={`${label} linked`} aria-valuenow={stat.total > 0 ? Math.min(100, stat.percent) : 0} aria-valuemin={0} aria-valuemax={100}>
                  <span style={{ width: `${stat.total > 0 ? Math.min(100, stat.percent) : 0}%` }} />
                </div>
              </td>
              <td className="num">{stat.total > 0 ? `${stat.linked.toLocaleString()} of ${stat.total.toLocaleString()}` : 'None yet'}</td>
              <td className="num muted">{stat.total > 0 ? `${stat.percent}%` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Panel>
  );
}

const AGGREGATOR_LEDE = 'Daily request limits, cache size and health of the shared metadata aggregator.';

function AggregatorOpsPanel() {
  const { data, error, reload } = useApi<AggStatsPayload>('/system/aggregator');
  const { data: installsData, reload: reloadInstalls } = useApi<{
    flagged: { id: string; reason: string; revoked: boolean; flaggedAt: string }[];
    revoked: { id: string; reason: string; revokedAt: string }[];
  }>('/system/aggregator/installs');
  const [busy, setBusy] = useState<string>();
  const [showAllQuotas, setShowAllQuotas] = useState(false);
  if (error) {
    return (
      <Panel title="Cloud metadata cache" lede={AGGREGATOR_LEDE}>
        <LoadError what="the cloud metadata cache" error={error} retry={reload} />
      </Panel>
    );
  }
  if (!data || !data.enabled || (!data.stats && !data.quotas)) return null;
  const s = data.stats;
  const healthFlags = s?.health?.flags ?? [];
  const recentErrors = s?.errors?.recent ?? [];
  const quotas = data.quotas?.buckets ?? [];
  const filteredQuotas = quotas.filter((b) => b.usedToday > 0 || b.exhausted || b.reserveOnly || ['omdb', 'opensubtitles:download', 'subdl:search', 'subdl:download', 'tmdb', 'musicbrainz'].includes(b.bucket));
  const visibleQuotas = showAllQuotas ? quotas : filteredQuotas;
  const totalCacheRows = s ? s.apiCache.reduce((n, r) => n + r.rows, 0) : 0;
  const totalCacheBytes = s ? s.apiCache.reduce((n, r) => n + r.bytes, 0) : 0;
  const portraits = s ? (s.artistArt.wikimedia ?? 0) + (s.artistArt.caa ?? 0) : 0;

  const trigger = async (target: 'all' | 'music' | 'lists' | 'anime' | 'packs' | 'hygiene' | 'r2' | 'art' | 'evict') => {
    setBusy(target);
    try {
      await api('/system/aggregator/refresh', { json: { target } });
      toast(`Triggered ${target} refresh on the cloud metadata cache.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const sendDigest = async () => {
    setBusy('digest');
    try {
      const res = await api<{ sent: boolean }>('/system/aggregator/digest', { method: 'POST' });
      toast(res.sent ? 'Sent Discord ops digest.' : 'Digest preview generated (no Discord webhook configured on aggregator).');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const manageInstall = async (id: string, action: 'unflag' | 'revoke') => {
    setBusy(`${action}:${id}`);
    try {
      await api(`/system/aggregator/installs/${encodeURIComponent(id)}/${action}`, { method: 'POST', json: action === 'revoke' ? { reason: 'revoked from MUSE System UI' } : undefined });
      toast(action === 'unflag' ? `Unflagged install ${id.slice(0, 8)}…` : `Revoked install ${id.slice(0, 8)}…`);
      reload();
      reloadInstalls();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const toggleDirectImages = async (next: boolean) => {
    setBusy('directImages');
    try {
      const res = await api<{ directImages: boolean; aggregatorUrl: string | null }>('/system/aggregator/settings', {
        method: 'PUT',
        json: { directImages: next },
      });
      configureImageCdn({ enabled: res.directImages, aggregatorUrl: res.aggregatorUrl });
      toast(next ? 'Images now load straight from the CDN.' : 'Images now pass through this server.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <Panel
      title="Cloud metadata cache"
      lede={AGGREGATOR_LEDE}
      badge={s
        ? healthFlags.length > 0
          ? <StatusPill tone="bad">{healthFlags.length} {healthFlags.length === 1 ? 'problem' : 'problems'}</StatusPill>
          : <StatusPill tone="ok">{s.installs.active7d} installs active this week</StatusPill>
        : data.statsError
          ? <StatusPill tone="warn">Stats unavailable{data.quotas ? ` · ${data.quotas.day}` : ''}</StatusPill>
          : data.quotas
            ? <StatusPill tone="ok">Connected · {data.quotas.day}</StatusPill>
            : undefined}
      actions={s ? undefined : <button type="button" className="pill pill-glass" onClick={reload}>Refresh</button>}
    >
      {!s && data.statsError && (
        <div className="callout callout-warn">
          <strong>Stats and controls are unavailable</strong>
          <small className="muted">{data.statsError}</small>
        </div>
      )}

      {healthFlags.length > 0 && (
        <div className="callout callout-bad">
          <strong>Problems the aggregator reports</strong>
          {healthFlags.map((f) => (
            <small key={f.flag}><code>{f.flag}</code> {f.message} <span className="muted">(since {ago(f.since)})</span></small>
          ))}
        </div>
      )}

      {s && (
        <dl className="kpi-grid">
          <div className="kpi-card"><dt>Cached records ({bytes(totalCacheBytes)})</dt><dd>{totalCacheRows.toLocaleString()}</dd></div>
          <div className="kpi-card"><dt>Cached images ({bytes(s.images.bytes)})</dt><dd>{s.images.files.toLocaleString()}</dd></div>
          <div className="kpi-card"><dt>Artist portraits</dt><dd>{portraits.toLocaleString()}</dd></div>
          <div className="kpi-card">
            <dt>
              {s.r2?.enabled
                ? [
                    'Images on R2',
                    s.r2.totalBytes ? bytes(s.r2.totalBytes) : null,
                    typeof s.r2.mirroredLast24h === 'number' && s.r2.mirroredLast24h > 0 ? `${s.r2.mirroredLast24h} added in 24 hours` : null,
                    s.r2.publicUrl ? s.r2.publicUrl.replace(/^https?:\/\//, '') : null,
                  ].filter(Boolean).join(' · ')
                : 'Image storage'}
            </dt>
            <dd>{s.r2?.enabled ? (s.r2.totalObjects ?? s.r2.mirrored ?? 0).toLocaleString() : 'Local disk'}</dd>
          </div>
          {s.backups?.latest && (
            <div className="kpi-card">
              <dt>Last R2 backup · {ago(s.backups.latest.at)}{s.r2?.backupLifecycleDays ? ` · kept ${s.r2.backupLifecycleDays} days` : ''}</dt>
              <dd className={s.backups.latest.status === 'ok' ? undefined : 's-problem'}>
                {s.backups.latest.status === 'ok' ? bytes(s.backups.latest.bytes) : 'Failed'}
              </dd>
            </div>
          )}
          {s.hygiene && (
            <div className="kpi-card">
              <dt>Records read this week · {s.hygiene.coldRows180d.toLocaleString()} unread for 180 days</dt>
              <dd>{s.hygiene.hotRows7d.toLocaleString()}</dd>
            </div>
          )}
          {s.errors && (
            <div className="kpi-card">
              <dt>Errors in the last hour · {s.errors.total.toLocaleString()} in total</dt>
              <dd className={s.errors.lastHour > 0 ? 's-problem' : undefined}>{s.errors.lastHour}</dd>
            </div>
          )}
        </dl>
      )}

      {s?.r2?.enabled && s.r2.byType && Object.keys(s.r2.byType).length > 0 && (
        <p className="settings-note">
          R2 bucket {s.r2.bucket ?? 'muse-art'} holds{' '}
          {Object.entries(s.r2.byType).map(([mime, info]) => `${info.objects.toLocaleString()} ${mime.replace('image/', '').toUpperCase()} (${bytes(info.bytes)})`).join(', ')}.
          {s.r2.webpOptimize ? ` Images are converted to WebP${s.r2.webpSavedBytes ? `, which has saved ${bytes(s.r2.webpSavedBytes)}` : ''}.` : ''}
        </p>
      )}

      {data.aggregatorUrl && (
        <div className="settings-list">
          <SettingSwitch
            label="Load images straight from the CDN"
            hint={<>Posters, backdrops and album covers come from <code>{s?.r2?.publicUrl ? s.r2.publicUrl.replace(/^https?:\/\//, '') : data.aggregatorUrl.replace(/^https?:\/\//, '')}</code> instead of passing through this server.</>}
            checked={Boolean(data.directImages)}
            disabled={busy === 'directImages'}
            onChange={(on) => void toggleDirectImages(on)}
          />
        </div>
      )}

      {recentErrors.length > 0 && (
        <>
          <h4 className="settings-subhead">Recent errors</h4>
          <div className="log-console" role="log">
            {recentErrors.slice(0, 15).map((err) => (
              <div key={err.id} className={`log-line log-${err.severity}`}>
                <time dateTime={err.at}>{new Date(err.at).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
                <span className={`log-lvl log-lvl-${err.severity}`}>{err.severity.toUpperCase()}</span>
                <span className="log-src">{err.source}</span>
                <span className="log-msg">{err.message}{err.code ? ` (${err.code})` : ''}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {quotas.length > 0 && (
        <>
          <div className="panel-sub-head">
            <h4 className="settings-subhead">Daily request limits ({data.quotas?.day} UTC)</h4>
            {quotas.length > filteredQuotas.length && (
              <button type="button" className="link-btn" onClick={() => setShowAllQuotas((v) => !v)}>
                {showAllQuotas ? 'Show only providers in use' : `Show all ${quotas.length} providers`}
              </button>
            )}
          </div>
          <ul className="rows">
            {visibleQuotas.map((b) => (
              <li key={b.bucket} className="row">
                <div className="row-main">
                  <div className="disk-head">
                    <span className="row-title">
                      <code>{b.bucket}</code>{' '}
                      <StatusPill tone={b.exhausted ? 'bad' : b.reserveOnly ? 'warn' : 'ok'}>
                        {b.exhausted ? 'Used up' : b.reserveOnly ? 'Nearly used up' : `${b.pctUsed}% used`}
                      </StatusPill>
                    </span>
                    <small className={b.exhausted ? 's-problem' : b.reserveOnly ? 's-wanted' : 'muted'}>
                      {b.usedToday.toLocaleString()} of {b.dailyLimit.toLocaleString()} today
                    </small>
                  </div>
                  <div className={b.exhausted ? 'meter meter-bad' : 'meter'} role="progressbar" aria-label={`${b.bucket} daily limit`} aria-valuenow={b.pctUsed} aria-valuemin={0} aria-valuemax={100}>
                    <span style={{ width: `${b.pctUsed}%` }} />
                  </div>
                  <small className="muted">
                    {b.publishedLimit} · {b.ttlPolicy}
                    {b.reserveOnly && !b.exhausted ? ' · background refreshes are paused' : ''}
                    {b.cooldownUntil ? ` · waiting until ${new Date(b.cooldownUntil).toLocaleTimeString()}` : ''}
                  </small>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      {s && Object.keys(s.providers).length > 0 && (
        <>
          <h4 className="settings-subhead">Answers served from the cache</h4>
          <ul className="rows">
            {Object.entries(s.providers).map(([p, v]) => (
              <li key={p} className="row">
                <div className="row-main">
                  <span className="row-title">{p}</span>
                  <small className="muted row-sub">{v.fresh} fresh · {v.stale} out of date · {v.miss} not cached</small>
                </div>
                <StatusPill tone={v.hitRate >= 0.7 ? 'ok' : 'muted'}>{Math.round(v.hitRate * 100)}% from cache</StatusPill>
              </li>
            ))}
          </ul>
        </>
      )}

      {s?.endpoints && s.endpoints.length > 0 && (
        <>
          <h4 className="settings-subhead">Busiest endpoints</h4>
          <ul className="rows">
            {s.endpoints.slice(0, 8).map((ep) => (
              <li key={ep.route} className="row">
                <div className="row-main">
                  <span className="row-title"><code>{ep.route}</code></span>
                  <small className="muted row-sub">{ep.requests.toLocaleString()} requests · {ep.avgMs} ms on average</small>
                </div>
                {ep.errors5xx > 0 && <StatusPill tone="bad">{ep.errors5xx} server {ep.errors5xx === 1 ? 'error' : 'errors'}</StatusPill>}
              </li>
            ))}
          </ul>
        </>
      )}

      {installsData && (installsData.flagged.length > 0 || installsData.revoked.length > 0) && (
        <>
          <h4 className="settings-subhead">Flagged and revoked installs</h4>
          <ul className="rows">
            {installsData.flagged.map((inst) => (
              <li key={`flag-${inst.id}`} className="row">
                <div className="row-main">
                  <span className="row-title">
                    <code>{inst.id.slice(0, 12)}…</code>{' '}
                    <StatusPill tone={inst.revoked ? 'bad' : 'warn'}>{inst.revoked ? 'Revoked' : 'Flagged'}</StatusPill>
                  </span>
                  <small className="muted row-sub">{inst.reason} · {ago(inst.flaggedAt)}</small>
                </div>
                <div className="row-actions">
                  <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void manageInstall(inst.id, 'unflag')}>
                    {busy === `unflag:${inst.id}` ? 'Unflagging…' : 'Unflag'}
                  </button>
                  {!inst.revoked && (
                    <button type="button" className="pill pill-glass pill-danger pill-sm" disabled={Boolean(busy)} onClick={() => void manageInstall(inst.id, 'revoke')}>
                      {busy === `revoke:${inst.id}` ? 'Revoking…' : 'Revoke'}
                    </button>
                  )}
                </div>
              </li>
            ))}
            {installsData.revoked
              .filter((rev) => !installsData.flagged.some((f) => f.id === rev.id))
              .map((rev) => (
                <li key={`rev-${rev.id}`} className="row">
                  <div className="row-main">
                    <span className="row-title">
                      <code>{rev.id.slice(0, 12)}…</code> <StatusPill tone="bad">Revoked</StatusPill>
                    </span>
                    <small className="muted row-sub">{rev.reason} · {ago(rev.revokedAt)}</small>
                  </div>
                  <div className="row-actions">
                    <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void manageInstall(rev.id, 'unflag')}>
                      {busy === `unflag:${rev.id}` ? 'Restoring…' : 'Restore'}
                    </button>
                  </div>
                </li>
              ))}
          </ul>
        </>
      )}

      {s && (
        <>
          <div className="settings-actions">
            <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('music')}>{busy === 'music' ? 'Refreshing…' : 'Refresh music'}</button>
            <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('lists')}>{busy === 'lists' ? 'Refreshing…' : 'Refresh lists'}</button>
            <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('packs')}>{busy === 'packs' ? 'Updating…' : 'Update quality rule sets'}</button>
          </div>
          <Advanced label="Maintenance">
            <div className="toolbar">
              <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('hygiene')}>{busy === 'hygiene' ? 'Removing…' : 'Remove old cache records'}</button>
              {s.r2?.enabled && <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('r2')}>{busy === 'r2' ? 'Copying…' : 'Backfill R2'}</button>}
              {s.r2?.enabled && <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('art')}>{busy === 'art' ? 'Warming…' : 'Warm R2 art'}</button>}
              {s.r2?.enabled && <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('evict')}>{busy === 'evict' ? 'Evicting…' : 'Evict mirrored PVC'}</button>}
              <button type="button" className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void sendDigest()}>{busy === 'digest' ? 'Sending…' : 'Send Discord digest'}</button>
            </div>
          </Advanced>
        </>
      )}
    </Panel>
  );
}
