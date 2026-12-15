// Unified System Health, Disk Space, Background Task Runner, Hardlink Verifier, and Recycle Bin Browser.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ago, api, bytes, onLive, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { configureImageCdn } from './data.ts';
import { toast } from './library.ts';
import { KindTag, Panel, StatusPill } from './settings-primitives.tsx';

type DiskRow = { id: string; path: string; kind: string; works: number; exists: boolean; totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number; lowSpace: boolean };
type IndexerHealth = { id: string; name: string; implementation: string; enabled: boolean; disabledUntil: string | null; failing: boolean };
type ClientHealth = { id: string; name: string; implementation: string; enabled: boolean; category: string | null };
type TaskRow = { kind: string; label: string; description: string; interval: string; lastStatus: string | null; lastFinishedAt: string | null; lastError: string | null; queued: number; running: number };
type SystemStatus = {
  runtime: { museVersion?: string; nodeVersion: string; platform: string; uptimeSeconds: number; memoryRssBytes: number; ffprobeAvailable: boolean; workerEnabled: boolean; pendingReleases: number };
  disks: DiskRow[];
  indexers: IndexerHealth[];
  clients: ClientHealth[];
  tasks: TaskRow[];
};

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
      toast(`Queued “${t.label}”.`);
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
        title="Storage and system health"
        lede="Live disk space for every library folder, runtime diagnostics, release updates, and indexer health in one place."
        badge={updateInfo?.updateAvailable ? (
          <StatusPill tone="warn">v{updateInfo.latestVersion} available</StatusPill>
        ) : status?.runtime.museVersion ? (
          <StatusPill tone="ok">v{status.runtime.museVersion}</StatusPill>
        ) : undefined}
        actions={
          <>
            {updateInfo?.updateAvailable && updateInfo.releaseUrl && (
              <a className="pill pill-brand" href={updateInfo.releaseUrl} target="_blank" rel="noreferrer">View v{updateInfo.latestVersion}</a>
            )}
            {admin && <a className="pill pill-glass" href="#/setup">Setup wizard</a>}
            <button type="button" className="pill pill-glass" disabled={checkingUpdate} onClick={() => void checkUpdatesNow()}>
              {checkingUpdate ? 'Checking…' : 'Check updates'}
            </button>
            <button type="button" className="pill pill-glass" disabled={downloadingDiag} onClick={() => void downloadDiagnostics()}>
              {downloadingDiag ? 'Preparing…' : 'Download diagnostics'}
            </button>
            <button type="button" className="pill pill-glass" onClick={() => { reloadStatus(); reloadInteg(); reloadHardlinks(); reloadBin(); reloadLogs(); }}>Refresh</button>
          </>
        }
      >
        {updateInfo?.updateAvailable && (
          <div className="callout callout-warn" style={{ marginBottom: '0.9rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            <div>
              <strong>{updateInfo.releaseName || `Muse 360 v${updateInfo.latestVersion}`} is available</strong>
              <small className="muted" style={{ display: 'block' }}>
                Running v{updateInfo.currentVersion}{updateInfo.publishedAt ? ` · published ${ago(updateInfo.publishedAt)}` : ''}
              </small>
            </div>
            <div className="toolbar">
              <button
                type="button"
                className="pill pill-glass pill-sm"
                onClick={() => {
                  const cmd = `docker compose pull && docker compose up -d`;
                  void navigator.clipboard?.writeText(cmd).then(() => toast('Copied Docker update command.'));
                }}
              >
                Copy Docker update
              </button>
              {updateInfo.releaseUrl && (
                <a className="pill pill-brand pill-sm" href={updateInfo.releaseUrl} target="_blank" rel="noreferrer">Release notes</a>
              )}
            </div>
          </div>
        )}
        {statusError && !status ? (
          <div className="callout callout-bad">
            <span className="s-problem">Couldn’t load system status: {statusError}</span>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => void reloadStatus()}>Retry</button>
          </div>
        ) : !status ? <p className="muted">Checking system…</p> : (
          <>
            {statusError && (
              <div className="callout callout-warn">
                <span className="s-wanted">Showing last loaded status — refresh failed: {statusError}</span>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void reloadStatus()}>Retry</button>
              </div>
            )}
            <ul className="status-line">
              <li><strong>Node {status.runtime.nodeVersion}</strong>, up {uptimeLabel(status.runtime.uptimeSeconds)}</li>
              <li>{bytes(status.runtime.memoryRssBytes)} memory</li>
              <li className={status.runtime.ffprobeAvailable ? undefined : 's-wanted'}>MediaInfo {status.runtime.ffprobeAvailable ? 'active' : 'not installed'}</li>
              <li>Background worker {status.runtime.workerEnabled ? 'running' : 'off'}</li>
              <li className={status.indexers.some((i) => i.failing) ? 's-problem' : undefined}>
                {status.indexers.filter((i) => i.enabled && !i.failing).length} of {status.indexers.length} indexers healthy
              </li>
              <li className={integHealth && (integHealth.summary.clientsReachable < integHealth.summary.clientsTotal || integHealth.summary.errors > 0) ? 's-problem' : integHealth && integHealth.summary.warnings > 0 ? 's-wanted' : undefined}>
                {integHealth
                  ? `${integHealth.summary.clientsReachable} of ${integHealth.summary.clientsTotal} download clients reachable`
                  : `${status.clients.filter((c) => c.enabled).length} download clients enabled`}
              </li>
            </ul>

            {status.disks.length === 0 ? (
              <div className="settings-empty">
                <p>No root folders added yet. Add a Movies, TV, or Music folder under <a href="#/settings?s=folders" className="link-btn">Settings → Folders</a>.</p>
              </div>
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
                        <td className={`num ${bad ? 's-problem' : ''}`}>{d.exists ? `${bytes(d.freeBytes)} (${100 - d.usedPct}%)` : ''}</td>
                        <td className="num muted">{d.exists ? bytes(d.totalBytes) : ''}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </>
        )}
      </Panel>

      <Panel
        title="Integration & media server health"
        lede="Live configuration audit for download clients, indexers, and media servers: auto-remove/trash hazards, folder visibility, HW transcoding, and protocol coverage."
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
                toast('Integration health check complete.');
              } catch (e) {
                toast((e as Error).message);
              } finally {
                setCheckingInteg(false);
              }
            }}
          >
            {checkingInteg ? 'Auditing…' : 'Run full audit'}
          </button>
        }
      >
        {integError && !integHealth ? (
          <div className="callout callout-bad">
            <span className="s-problem">Couldn’t audit integrations: {integError}</span>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => void reloadInteg()}>Retry</button>
          </div>
        ) : !integHealth ? (
          <p className="muted">Auditing download clients, media servers, folders, and indexers…</p>
        ) : (
          <>
            {(integHealth.summary.mediaServersTotal ?? 0) > 0 && (
              <p className="muted" style={{ marginTop: 0, marginBottom: '0.6rem', fontSize: '0.85rem' }}>
                Clients: {integHealth.summary.clientsReachable}/{integHealth.summary.clientsTotal} reachable
                {' · '}Indexers: {integHealth.summary.indexersHealthy}/{integHealth.summary.indexersTotal} healthy
                {' · '}Media servers: {integHealth.summary.mediaServersReachable ?? 0}/{integHealth.summary.mediaServersTotal} reachable
              </p>
            )}
            {integHealth.globalDiagnostics.length > 0 && (
              <div style={{ display: 'grid', gap: '0.45rem', marginBottom: '0.75rem' }}>
                {integHealth.globalDiagnostics.map((d, i) => (
                  <div key={`${d.code}-${i}`} className={`callout${d.severity === 'error' ? ' callout-bad' : d.severity === 'warning' ? ' callout-warn' : ''}`}>
                    <strong>{d.title}</strong> — <small className="muted">{d.detail}</small>
                    {d.suggestion && <div><small>{d.suggestion}</small></div>}
                  </div>
                ))}
              </div>
            )}
            {integHealth.prowlarr.diagnostics.length > 0 && (
              <div style={{ display: 'grid', gap: '0.45rem', marginBottom: '0.75rem' }}>
                {integHealth.prowlarr.diagnostics.map((d, i) => (
                  <div key={`prowlarr-${d.code}-${i}`} className={`callout${d.severity === 'error' ? ' callout-bad' : ' callout-warn'}`}>
                    <strong>{d.title}</strong> — <small className="muted">{d.detail}</small>
                    {d.suggestion && <div><small>{d.suggestion}</small></div>}
                  </div>
                ))}
              </div>
            )}
            {integHealth.clients.length === 0 ? (
              <div className="settings-empty">
                <p>No download clients connected yet. Add one under <a href="#/settings?s=clients" className="link-btn">Settings → Download clients</a>.</p>
              </div>
            ) : (
              <ul className="rows">
                {integHealth.clients.map((c) => {
                  const errCount = c.diagnostics.filter((d) => d.severity === 'error').length;
                  const warnCount = c.diagnostics.filter((d) => d.severity === 'warning').length;
                  return (
                    <li key={c.id} className="row">
                      <div className="row-main" style={{ width: '100%' }}>
                        <span className="row-title">
                          {c.name}
                          {!c.enabled ? <StatusPill tone="muted">Paused</StatusPill>
                            : !c.reachable ? <StatusPill tone="bad">Unreachable</StatusPill>
                            : errCount > 0 ? <StatusPill tone="bad">{errCount} {errCount === 1 ? 'error' : 'errors'}</StatusPill>
                            : warnCount > 0 ? <StatusPill tone="warn">{warnCount} {warnCount === 1 ? 'warning' : 'warnings'}</StatusPill>
                            : <StatusPill tone="ok">Healthy</StatusPill>}
                        </span>
                        <small className="muted">
                          {c.implementation}
                          {c.version ? ` · ${c.version}` : ''}
                          {c.category ? ` · category: ${c.category}` : ''}
                          {c.reachable && c.latencyMs ? ` · ${c.latencyMs} ms` : ''}
                          {c.freeSpaceBytes != null ? ` · ${bytes(c.freeSpaceBytes)} free` : ''}
                        </small>
                        {c.directories.length > 0 && (
                          <div style={{ display: 'grid', gap: '0.3rem', marginTop: '0.45rem' }}>
                            {c.directories.map((dir) => (
                              <div key={dir.remotePath} style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                                <StatusPill tone={dir.status === 'readable' && !dir.insideLibraryRoot ? (dir.hardlinkStatus === 'different-filesystem' ? 'warn' : 'ok') : 'bad'}>
                                  {dir.status === 'readable'
                                    ? dir.insideLibraryRoot
                                      ? 'Overlaps library'
                                      : dir.hardlinkStatus === 'same-filesystem'
                                        ? 'Readable · Hardlink ready'
                                        : dir.hardlinkStatus === 'different-filesystem'
                                          ? 'Readable · Copy mode'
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
                                    className="pill pill-white pill-sm"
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
                                    Use {dir.suggestedMapping.local}
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        {c.diagnostics.length > 0 && (
                          <div style={{ display: 'grid', gap: '0.35rem', marginTop: '0.45rem' }}>
                            {c.diagnostics.map((d, idx) => (
                              <div key={`${d.code}-${idx}`} className={`callout${d.severity === 'error' ? ' callout-bad' : d.severity === 'warning' ? ' callout-warn' : ''}`}>
                                <strong>{d.title}</strong>
                                <div><small className="muted">{d.detail}</small></div>
                                {d.suggestion && <div><small>{d.suggestion}</small></div>}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {(integHealth.mediaServers?.length ?? 0) > 0 && (
              <div style={{ marginTop: '0.85rem' }}>
                <div className="muted" style={{ fontSize: '0.8rem', fontWeight: 600, marginBottom: '0.35rem', textTransform: 'uppercase', letterSpacing: '0.04em' }}>Media servers</div>
                <ul className="rows">
                  {integHealth.mediaServers!.map((ms) => {
                    const errCount = ms.diagnostics.filter((d) => d.severity === 'error').length;
                    const warnCount = ms.diagnostics.filter((d) => d.severity === 'warning').length;
                    return (
                      <li key={ms.id} className="row">
                        <div className="row-main" style={{ width: '100%' }}>
                          <span className="row-title">
                            {ms.name}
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
                          {ms.diagnostics.length > 0 && (
                            <div style={{ display: 'grid', gap: '0.35rem', marginTop: '0.45rem' }}>
                              {ms.diagnostics.map((d, idx) => (
                                <div key={`${d.code}-${idx}`} className={`callout${d.severity === 'error' ? ' callout-bad' : d.severity === 'warning' ? ' callout-warn' : ''}`}>
                                  <strong>{d.title}</strong>
                                  <div><small className="muted">{d.detail}</small></div>
                                  {d.suggestion && <div><small>{d.suggestion}</small></div>}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </>
        )}
      </Panel>

      <Panel
        title="Hardlink and atomic-move check"
        lede="Hardlinks let Muse 360 import finished torrents instantly without duplicating disk space while you seed. Both folders must live on the same filesystem."
      >
        {hardlinksError && !hardlinks ? (
          <div className="callout callout-bad">
            <span className="s-problem">Couldn’t inspect filesystems: {hardlinksError}</span>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => void reloadHardlinks()}>Retry</button>
          </div>
        ) : !hardlinks ? <p className="muted">Inspecting filesystems…</p> : (
          <>
            {hardlinks.checks.length > 0 ? (
              <ul className="rows">
                {hardlinks.checks.map((c) => (
                  <li key={`${c.mappingId}-${c.rootId}`} className="row">
                    <div className="row-main">
                      <span className="row-title">
                        <code>{c.localPath}</code> <span className="muted">→</span> <code>{c.rootPath}</code>
                        <StatusPill tone={c.status === 'hardlink-ready' ? 'ok' : c.status === 'copy-warning' ? 'warn' : 'bad'}>
                          {c.status === 'hardlink-ready' ? 'Hardlink ready' : c.status === 'copy-warning' ? 'Copy warning' : 'Unreachable'}
                        </StatusPill>
                      </span>
                      <small className="muted">{c.message}</small>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="settings-empty">
                <p>
                  {hardlinks.allRootsSameFilesystem
                    ? 'All configured library folders share one filesystem. Test your download folder below to verify hardlinks.'
                    : 'Your library folders span multiple filesystems. Test any download path below to verify hardlinks.'}
                </p>
              </div>
            )}

            <form className="panel-sub" onSubmit={(e) => void checkCustomPaths(e)}>
              <h3 className="sub-label">Test two paths</h3>
              <div className="inline-form">
                <label className="stacked-field grow">Download folder path
                  <input className="input-mono" placeholder="/data/downloads" value={srcPath} onChange={(e) => setSrcPath(e.target.value)} />
                </label>
                <label className="stacked-field grow">Library root folder
                  <input className="input-mono" placeholder={hardlinks.roots[0]?.path ?? '/data/media/movies'} value={dstPath} onChange={(e) => setDstPath(e.target.value)} />
                </label>
                <button type="submit" className="pill pill-white" disabled={!srcPath.trim() || !dstPath.trim()}>Test hardlink</button>
              </div>
              {customCheck && (
                <div className={`callout${customCheck.status === 'hardlink-ready' ? ' callout-ok' : customCheck.status === 'copy-warning' ? ' callout-warn' : ' callout-bad'}`}>
                  <span className={customCheck.status === 'hardlink-ready' ? 's-available' : customCheck.status === 'copy-warning' ? 's-wanted' : 's-problem'}>
                    {customCheck.message}
                  </span>
                </div>
              )}
            </form>
          </>
        )}
      </Panel>

      <Panel
        title="Recycle bin"
        lede={`Replaced upgrades and removed copies are kept here safely${bin?.retentionDays ? ` for ${bin.retentionDays} days` : ' until you empty the bin'}.${bin && bin.totalBytes > 0 ? ` Using ${bytes(bin.totalBytes)}.` : ''}`}
        badge={bin ? <StatusPill tone={bin.count > 0 ? 'warn' : 'muted'}>{bin.count} {bin.count === 1 ? 'file' : 'files'}</StatusPill> : undefined}
        actions={bin && bin.count > 0 ? (
          <button className="pill pill-glass pill-danger" disabled={busyBin} onClick={() => void emptyAll()}>Empty bin ({bytes(bin.totalBytes)})</button>
        ) : undefined}
      >
        {binError && !bin ? (
          <div className="callout callout-bad">
            <span className="s-problem">Couldn’t scan recycle bin: {binError}</span>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => void reloadBin()}>Retry</button>
          </div>
        ) : !bin ? <p className="muted">Scanning recycle bin…</p> : bin.items.length === 0 ? (
          <div className="settings-empty">
            <p>The recycle bin is empty.</p>
          </div>
        ) : (
          <>
            {binError && (
              <div className="callout callout-warn">
                <span className="s-wanted">Showing last loaded recycle bin — refresh failed: {binError}</span>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => void reloadBin()}>Retry</button>
              </div>
            )}
            <ul className="rows">
              {bin.items.slice(0, binVisible).map((item) => {
                const isCustomRestoreOpen = restoringPath === item.path;
                return (
                  <li key={item.path} className={`row${isCustomRestoreOpen ? ' row-open' : ''}`}>
                    <div className="row-main">
                      <span className="row-title">{item.name}</span>
                      <small className="muted row-sub">{item.relativePath} · {bytes(item.size)} · recycled {ago(item.deletedAt)}</small>
                    </div>
                    <div className="row-actions">
                      {item.originalPath ? (
                        <button className="pill pill-white" disabled={busyBin} onClick={() => void restoreItem(item)}>Restore</button>
                      ) : (
                        <button
                          type="button"
                          className="pill pill-white"
                          disabled={busyBin}
                          aria-expanded={isCustomRestoreOpen}
                          onClick={() => openCustomRestore(item)}
                        >
                          {isCustomRestoreOpen ? 'Cancel' : 'Restore to…'}
                        </button>
                      )}
                      <button className="pill pill-glass pill-danger" disabled={busyBin} onClick={() => void deleteItem(item)}>Delete</button>
                    </div>
                    {isCustomRestoreOpen && (
                      <div className="row-detail">
                        <div className="settings-stack">
                          {availableRoots.length > 0 && (
                            <div className="chips" role="group" aria-label="Library root folders">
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
                          <form
                            className="inline-form"
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (restoreDest.trim()) void restoreItem(item, restoreDest.trim());
                            }}
                          >
                            <label className="stacked-field grow">
                              Restore destination path
                              <input
                                className="input-mono"
                                placeholder={`/media/movies/${item.relativePath}`}
                                value={restoreDest}
                                onChange={(e) => setRestoreDest(e.target.value)}
                                required
                              />
                            </label>
                            <button type="submit" className="pill pill-white pill-sm" disabled={busyBin || !restoreDest.trim()}>
                              Restore file
                            </button>
                          </form>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {bin.items.length > binVisible && (
              <div className="toolbar" style={{ marginTop: '0.75rem' }}>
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
        lede="Every scheduled maintenance, sync, and search job — with one-click manual triggers."
      >
        {statusError && !status ? (
          <div className="callout callout-bad">
            <span className="s-problem">Couldn’t load background tasks: {statusError}</span>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => void reloadStatus()}>Retry</button>
          </div>
        ) : !status ? <p className="muted">Loading tasks…</p> : (
          <ul className="rows">
            {status.tasks.map((t) => (
              <li key={t.kind} className="row">
                <div className="row-main">
                  <span className="row-title">
                    {t.label}
                    <StatusPill tone="muted">{t.interval}</StatusPill>
                    {t.running > 0 ? <StatusPill tone="warn">Running</StatusPill>
                      : t.queued > 0 ? <StatusPill tone="info">Queued</StatusPill>
                      : t.lastError ? <StatusPill tone="bad">Failed</StatusPill> : null}
                  </span>
                  <small className="muted row-sub">{t.description}</small>
                  <small className={t.lastError ? 's-problem' : t.running > 0 ? 's-wanted' : 'muted'}>
                    {t.running > 0 ? 'Running now…'
                      : t.queued > 0 ? 'Queued to run'
                      : t.lastError ? `Last run failed: ${t.lastError}`
                      : t.lastFinishedAt ? `Last finished ${ago(t.lastFinishedAt)}`
                      : 'Not run yet'}
                  </small>
                </div>
                <div className="row-actions">
                  <button
                    className="pill pill-glass"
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
        lede="Real-time server activity, warnings, and background job errors — tokens and API keys are automatically redacted."
        actions={
          <button type="button" className="pill pill-glass" onClick={reloadLogs}>Refresh</button>
        }
      >
        <div className="settings-stack">
          <div className="log-toolbar">
            <div className="chips" role="group" aria-label="Log level">
              {(['all', 'info', 'warn', 'error'] as const).map((lvl) => (
                <button key={lvl} type="button" aria-pressed={logLevel === lvl} onClick={() => setLogLevel(lvl)}>
                  {lvl === 'all' ? 'All' : lvl === 'warn' ? 'Warnings' : lvl === 'error' ? 'Errors' : 'Info'}
                </button>
              ))}
            </div>
            <input
              type="search"
              placeholder="Filter logs by source or message…"
              aria-label="Filter logs"
              value={logQ}
              onChange={(e) => setLogQ(e.target.value)}
            />
          </div>
          {logsError && !logsRes ? (
            <div className="callout callout-bad">
              <span className="s-problem">Couldn’t load live logs: {logsError}</span>
              <button type="button" className="pill pill-glass pill-sm" onClick={() => void reloadLogs()}>Retry</button>
            </div>
          ) : !logsRes ? <p className="muted">Loading live logs…</p> : (
            <>
              {logsError && (
                <div className="callout callout-warn">
                  <span className="s-wanted">Showing stale logs — refresh failed: {logsError}</span>
                  <button type="button" className="pill pill-glass pill-sm" onClick={() => void reloadLogs()}>Retry</button>
                </div>
              )}
              {logsRes.entries.length === 0 ? (
                <div className="settings-empty"><p>No log entries match this filter yet.</p></div>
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
            </>
          )}
        </div>
      </Panel>

      <MuseIdCoveragePanel />

      <AggregatorOpsPanel />
    </>
  );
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

function MuseIdCoveragePanel() {
  const [data, setData] = useState<MuseIdStatsPayload>();
  const [busy, setBusy] = useState<'link' | 'nfo' | null>(null);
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
      if (mountedRef.current) setData(next);
    } catch {
      // keep last known stats on transient UI poll errors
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

  if (!data) return null;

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
        toast(`Started full zero-quota MuseID sweep (${res.linked.toLocaleString()} linked so far; continuing in background across all titles & episodes).`);
      } else if (res.linked > 0 || (res.episodesLinked ?? 0) > 0) {
        const parts: string[] = [];
        if (res.linked > 0) parts.push(`${res.linked.toLocaleString()} titles`);
        if ((res.episodesLinked ?? 0) > 0) parts.push(`${res.episodesLinked!.toLocaleString()} episodes`);
        toast(`Linked ${parts.join(' and ')} to canonical MuseIDs (zero upstream quota).`);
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
      ? `Linking episodes in background (${lj.episodesLinked.toLocaleString()} episodes linked across ${lj.seriesChecked.toLocaleString()} shows…)`
      : `Linking ${MUSE_KIND_LABELS[lj.kindIndex] ?? 'library'} in background (${lj.worksLinked.toLocaleString()} linked / ${lj.worksChecked.toLocaleString()} checked…)`
    : linkInterrupted
      ? `Last sweep was interrupted (${lj?.error ?? 'aggregator unavailable'}). Click “Link library (zero-quota)” to retry.`
      : linkUnconfigured
        ? (lj?.error ?? 'Cloud metadata aggregator is not configured.')
        : null;

  return (
    <Panel
      title="Canonical MuseID coverage"
      lede="Permanent provider-independent IDs shared across Muse 360, Jellyfin, Plex, and .nfo sidecars. Linking uses zero upstream API quota."
      badge={
        <StatusPill tone={linkRunning ? 'info' : linkInterrupted ? 'warn' : linkUnconfigured ? 'muted' : tone}>
          {linkRunning
            ? 'Linking in background…'
            : linkInterrupted
              ? 'Sweep interrupted'
              : linkUnconfigured
                ? 'Aggregator unconfigured'
                : data.overall.total > 0
                  ? `${data.overall.percent}% linked (${data.overall.linked.toLocaleString()} / ${data.overall.total.toLocaleString()})`
                  : 'No items yet'}
        </StatusPill>
      }
      actions={
        <div className="toolbar">
          <button type="button" className="pill pill-white" disabled={busy !== null || linkRunning} onClick={() => void linkAll()}>
            {busy === 'link' || linkRunning ? 'Linking…' : 'Link library (zero-quota)'}
          </button>
          <button type="button" className="pill pill-glass" disabled={busy !== null} onClick={() => void exportNfo()}>
            {busy === 'nfo' ? 'Exporting…' : 'Export .nfo sidecars'}
          </button>
        </div>
      }
    >
      {linkProgressLabel && (
        <p className={linkInterrupted ? 's-wanted' : 'muted'} style={{ marginTop: 0, marginBottom: '0.75rem', fontSize: '0.85rem' }}>
          {linkProgressLabel}
        </p>
      )}
      <div className="settings-stack">
        {rows.map(({ key, label, stat }) => (
          <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: '0.88rem' }}>
              <span>{label}</span>
              <span className="muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {stat.total > 0 ? `${stat.linked.toLocaleString()} / ${stat.total.toLocaleString()} (${stat.percent}%)` : '—'}
              </span>
            </div>
            <div className="meter">
              <span style={{ width: `${stat.total > 0 ? Math.min(100, stat.percent) : 0}%` }} />
            </div>
          </div>
        ))}
      </div>
    </Panel>
  );
}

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
      <Panel
        title="Cloud metadata cache"
        lede="Live upstream API quotas, cache telemetry, and refresh triggers for the shared MUSE aggregator."
        actions={<button type="button" className="pill pill-glass" onClick={reload}>Retry</button>}
      >
        <p className="s-problem">Couldn’t load aggregator stats: {error}</p>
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
      toast(next ? 'Direct edge image delivery enabled.' : 'Switched back to local MUSE image proxy.');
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
      lede="Live upstream API quotas, store-once cache telemetry, R2 edge mirroring, and health flags for the shared MUSE aggregator."
      badge={s
        ? healthFlags.length > 0
          ? <StatusPill tone="bad">Degraded ({healthFlags.length} {healthFlags.length === 1 ? 'flag' : 'flags'})</StatusPill>
          : <StatusPill tone="ok">{s.installs.active7d} active installs (7d)</StatusPill>
        : data.statsError
          ? <StatusPill tone="warn">Stats unavailable{data.quotas ? ` · ${data.quotas.day}` : ''}</StatusPill>
          : data.quotas
            ? <StatusPill tone="ok">Connected · {data.quotas.day}</StatusPill>
            : undefined}
      actions={s ? (
        <div className="toolbar">
          <button className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('music')}>{busy === 'music' ? 'Refreshing…' : 'Refresh music'}</button>
          <button className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('lists')}>{busy === 'lists' ? 'Refreshing…' : 'Refresh lists'}</button>
          <button className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('packs')}>{busy === 'packs' ? 'Syncing…' : 'Sync TRaSH packs'}</button>
          <button className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('hygiene')}>{busy === 'hygiene' ? 'Pruning…' : 'Prune cold cache'}</button>
          {s.r2?.enabled && <button className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('r2')}>{busy === 'r2' ? 'Mirroring…' : 'Backfill R2'}</button>}
          {s.r2?.enabled && <button className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('art')}>{busy === 'art' ? 'Warming…' : 'Warm R2 art'}</button>}
          {s.r2?.enabled && <button className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void trigger('evict')}>{busy === 'evict' ? 'Evicting…' : 'Evict mirrored PVC'}</button>}
          <button className="pill pill-glass" disabled={Boolean(busy)} onClick={() => void sendDigest()}>{busy === 'digest' ? 'Sending…' : 'Send Discord digest'}</button>
        </div>
      ) : (
        <button type="button" className="pill pill-glass" onClick={reload}>Refresh</button>
      )}
    >
      {!s && data.statsError && (
        <div className="callout callout-warn" style={{ marginBottom: quotas.length > 0 ? '0.9rem' : 0 }}>
          <span className="s-wanted">Admin stats and controls are unavailable: {data.statsError}</span>
        </div>
      )}

      {healthFlags.length > 0 && (
        <div className="callout callout-bad" style={{ marginBottom: '0.9rem', display: 'grid', gap: '0.35rem' }}>
          <strong className="s-problem">Active aggregator health flags</strong>
          {healthFlags.map((f) => (
            <div key={f.flag} style={{ fontSize: 13 }}>
              <code>{f.flag}</code> — {f.message} <span className="muted">({ago(f.since)})</span>
            </div>
          ))}
        </div>
      )}

      {s && (
        <div className="stat-strip" style={{ marginBottom: '0.9rem' }}>
          <div className="stat-tile"><strong>{totalCacheRows.toLocaleString()}</strong><small>Cached records ({bytes(totalCacheBytes)})</small></div>
          <div className="stat-tile"><strong>{s.images.files.toLocaleString()}</strong><small>Cached images ({bytes(s.images.bytes)})</small></div>
          <div className="stat-tile"><strong>{portraits.toLocaleString()}</strong><small>Artist portraits</small></div>
          <div className="stat-tile">
            <strong>{s.r2?.enabled ? `${(s.r2.totalObjects ?? s.r2.mirrored ?? 0).toLocaleString()} on R2` : 'Local PVC'}</strong>
            <small>
              {s.r2?.enabled
                ? [
                    s.r2.totalBytes ? bytes(s.r2.totalBytes) : null,
                    typeof s.r2.mirroredLast24h === 'number' && s.r2.mirroredLast24h > 0 ? `+${s.r2.mirroredLast24h} (24h)` : null,
                    s.r2.publicUrl ? s.r2.publicUrl.replace(/^https?:\/\//, '') : 'R2 edge tier',
                  ].filter(Boolean).join(' · ')
                : 'Image edge tier'}
            </small>
          </div>
          {s.backups?.latest && (
            <div className="stat-tile">
              <strong className={s.backups.latest.status === 'ok' ? 's-available' : 's-problem'}>
                {s.backups.latest.status === 'ok' ? bytes(s.backups.latest.bytes) : 'Backup failed'}
              </strong>
              <small>R2 backup · {ago(s.backups.latest.at)}{s.r2?.backupLifecycleDays ? ` · ${s.r2.backupLifecycleDays}d retention` : ''}</small>
            </div>
          )}
          {s.hygiene && <div className="stat-tile"><strong>{s.hygiene.hotRows7d.toLocaleString()}</strong><small>Hot rows (7d) · {s.hygiene.coldRows180d} cold</small></div>}
          {s.errors && (
            <div className="stat-tile">
              <strong className={s.errors.lastHour > 0 ? 's-problem' : 's-available'}>{s.errors.lastHour}</strong>
              <small>Errors (1h) · {s.errors.total} total</small>
            </div>
          )}
        </div>
      )}

      {s?.r2?.enabled && s.r2.byType && Object.keys(s.r2.byType).length > 0 && (
        <div className="panel-sub" style={{ marginBottom: '0.9rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center' }}>
            <span className="sub-label" style={{ margin: 0 }}>R2 edge bucket ({s.r2.bucket ?? 'muse-art'})</span>
            {Object.entries(s.r2.byType).map(([mime, info]) => (
              <StatusPill key={mime} tone={mime === 'image/webp' ? 'ok' : 'muted'}>
                {mime.replace('image/', '').toUpperCase()}: {info.objects.toLocaleString()} ({bytes(info.bytes)})
              </StatusPill>
            ))}
            {s.r2.webpOptimize && (
              <StatusPill tone="ok">
                WebP auto-opt{s.r2.webpSavedBytes ? ` · saved ${bytes(s.r2.webpSavedBytes)}` : ''}
              </StatusPill>
            )}
          </div>
        </div>
      )}

      {data.aggregatorUrl && (
        <div className="panel-sub" style={{ marginBottom: '0.9rem' }}>
          <ul className="rows">
            <li className="row">
              <div className="row-main">
                <span className="row-title">
                  Direct edge image delivery{' '}
                  <StatusPill tone={data.directImages ? 'ok' : 'muted'}>
                    {data.directImages ? 'Direct CDN' : 'Local proxy'}
                  </StatusPill>
                </span>
                <small className="muted row-sub">
                  Load posters, backdrops, and album covers straight from{' '}
                  <code>{s?.r2?.publicUrl ? s.r2.publicUrl.replace(/^https?:\/\//, '') : data.aggregatorUrl.replace(/^https?:\/\//, '')}</code>{' '}
                  instead of proxying image bytes through this MUSE server.
                </small>
              </div>
              <div className="row-actions">
                <button
                  type="button"
                  className={`pill ${data.directImages ? 'pill-white' : 'pill-glass'} pill-sm`}
                  disabled={busy === 'directImages'}
                  onClick={() => void toggleDirectImages(!data.directImages)}
                >
                  {busy === 'directImages' ? 'Saving…' : data.directImages ? 'Use local proxy' : 'Enable direct CDN'}
                </button>
              </div>
            </li>
          </ul>
        </div>
      )}

      {recentErrors.length > 0 && (
        <div className="panel-sub" style={{ marginBottom: '0.9rem' }}>
          <h3 className="sub-label">Recent aggregator errors</h3>
          <div className="log-console" role="log" style={{ maxHeight: 220 }}>
            {recentErrors.slice(0, 15).map((err) => (
              <div key={err.id} className={`log-line log-${err.severity}`}>
                <time dateTime={err.at}>{new Date(err.at).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
                <span className={`log-lvl log-lvl-${err.severity}`}>{err.severity.toUpperCase()}</span>
                <span className="log-src">{err.source}</span>
                <span className="log-msg">{err.message}{err.code ? ` (${err.code})` : ''}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {quotas.length > 0 && (
        <div className="panel-sub" style={{ marginBottom: s ? '0.9rem' : 0 }}>
          <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: '0.5rem' }}>
            <h3 className="sub-label" style={{ margin: 0 }}>Upstream API daily quotas ({data.quotas?.day} UTC)</h3>
            {quotas.length > filteredQuotas.length && (
              <button type="button" className="link-btn" onClick={() => setShowAllQuotas((v) => !v)}>
                {showAllQuotas ? 'Show active & strict only' : `Show all ${quotas.length} providers`}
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
                        {b.exhausted ? 'Exhausted' : b.reserveOnly ? 'SWR paused (80%+)' : `${b.pctUsed}%`}
                      </StatusPill>
                    </span>
                    <small className={b.exhausted ? 's-problem' : b.reserveOnly ? 's-wanted' : 'muted'}>
                      {b.usedToday.toLocaleString()} / {b.dailyLimit.toLocaleString()} today
                    </small>
                  </div>
                  <div className={b.exhausted ? 'meter meter-bad' : 'meter'} role="progressbar" aria-label={`${b.bucket} daily quota`} aria-valuenow={b.pctUsed} aria-valuemin={0} aria-valuemax={100}>
                    <span style={{ width: `${b.pctUsed}%` }} />
                  </div>
                  <small className="muted">
                    {b.publishedLimit} · {b.ttlPolicy}
                    {b.cooldownUntil ? ` · cooling down until ${new Date(b.cooldownUntil).toLocaleTimeString()}` : ''}
                  </small>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {s && Object.keys(s.providers).length > 0 && (
        <ul className="rows">
          {Object.entries(s.providers).map(([p, v]) => (
            <li key={p} className="row">
              <div className="row-main">
                <span className="row-title">{p}</span>
                <small className="muted row-sub">{v.fresh} fresh · {v.stale} stale (SWR) · {v.miss} misses</small>
              </div>
              <div className="row-actions"><StatusPill tone={v.hitRate >= 0.7 ? 'ok' : 'muted'}>{Math.round(v.hitRate * 100)}% hit</StatusPill></div>
            </li>
          ))}
        </ul>
      )}

      {s?.endpoints && s.endpoints.length > 0 && (
        <div className="panel-sub" style={{ marginTop: '0.9rem' }}>
          <h3 className="sub-label">Top aggregator endpoints</h3>
          <ul className="rows">
            {s.endpoints.slice(0, 8).map((ep) => (
              <li key={ep.route} className="row">
                <div className="row-main">
                  <span className="row-title"><code>{ep.route}</code></span>
                  <small className="muted row-sub">{ep.requests.toLocaleString()} requests · {ep.avgMs}ms avg</small>
                </div>
                {ep.errors5xx > 0 && <StatusPill tone="bad">{ep.errors5xx} 5xx</StatusPill>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {installsData && (installsData.flagged.length > 0 || installsData.revoked.length > 0) && (
        <div className="panel-sub" style={{ marginTop: '0.9rem' }}>
          <h3 className="sub-label">Flagged &amp; revoked installs</h3>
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
                    <button type="button" className="pill pill-glass pill-sm" disabled={Boolean(busy)} onClick={() => void manageInstall(inst.id, 'revoke')}>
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
        </div>
      )}
    </Panel>
  );
}
