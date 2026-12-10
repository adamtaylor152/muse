// Unified System Health, Disk Space, Background Task Runner, Hardlink Verifier, and Recycle Bin Browser.
import { useState, type FormEvent } from 'react';
import { ago, api, bytes, useApi } from './api.ts';
import { toast } from './library.ts';

type DiskRow = { id: string; path: string; kind: string; works: number; exists: boolean; totalBytes: number; freeBytes: number; usedBytes: number; usedPct: number; lowSpace: boolean };
type IndexerHealth = { id: string; name: string; implementation: string; enabled: boolean; disabledUntil: string | null; failing: boolean };
type ClientHealth = { id: string; name: string; implementation: string; enabled: boolean; category: string | null };
type TaskRow = { kind: string; label: string; description: string; interval: string; lastStatus: string | null; lastFinishedAt: string | null; lastError: string | null; queued: number; running: number };
type SystemStatus = {
  runtime: { nodeVersion: string; platform: string; uptimeSeconds: number; memoryRssBytes: number; ffprobeAvailable: boolean; workerEnabled: boolean; pendingReleases: number };
  disks: DiskRow[];
  indexers: IndexerHealth[];
  clients: ClientHealth[];
  tasks: TaskRow[];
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

const uptimeLabel = (sec: number) => {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return [d && `${d}d`, h && `${h}h`, `${m}m`].filter(Boolean).join(' ');
};

export function SystemHealthPanel() {
  const { data: status, reload: reloadStatus } = useApi<SystemStatus>('/system/status', ['activity', 'queue']);
  const { data: hardlinks, reload: reloadHardlinks } = useApi<HardlinkReport>('/system/hardlinks');
  const { data: bin, reload: reloadBin } = useApi<RecycleBinData>('/system/recycle-bin', ['activity']);
  const [runningTask, setRunningTask] = useState<string | null>(null);
  const [busyBin, setBusyBin] = useState(false);
  const [srcPath, setSrcPath] = useState('');
  const [dstPath, setDstPath] = useState('');
  const [customCheck, setCustomCheck] = useState<{ status: string; message: string } | null>(null);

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

  const restoreItem = async (item: RecycledItem) => {
    setBusyBin(true);
    try {
      const r = await api<{ to: string }>('/system/recycle-bin/restore', { method: 'POST', json: { path: item.path } });
      toast(`Restored ${item.name} to ${r.to}.`);
      reloadBin();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyBin(false);
    }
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
    <div className="stack">
      <section className="panel" id="storage-and-system-health">
        <div className="toolbar" style={{ marginBottom: '0.6rem' }}>
          <div>
            <h2>Storage and system health</h2>
            <p className="muted">Live disk space for every library folder, runtime diagnostics, and indexer health in one place.</p>
          </div>
          <button className="pill pill-glass pill-sm" onClick={() => { reloadStatus(); reloadHardlinks(); reloadBin(); }}>Refresh</button>
        </div>

        {!status ? <p className="muted">Checking system…</p> : (
          <>
            <dl className="spec-strip" style={{ marginBottom: '1rem' }}>
              <div><dt>Runtime</dt><dd>Node {status.runtime.nodeVersion} · {uptimeLabel(status.runtime.uptimeSeconds)}</dd></div>
              <div><dt>Memory</dt><dd>{bytes(status.runtime.memoryRssBytes)}</dd></div>
              <div>
                <dt>MediaInfo (ffprobe)</dt>
                <dd className={status.runtime.ffprobeAvailable ? 's-available' : 's-wanted'}>
                  {status.runtime.ffprobeAvailable ? 'Active' : 'Not installed (filename fallback)'}
                </dd>
              </div>
              <div>
                <dt>Background worker</dt>
                <dd className={status.runtime.workerEnabled ? 's-available' : 'muted'}>
                  {status.runtime.workerEnabled ? 'Running' : 'Off'}
                </dd>
              </div>
              <div>
                <dt>Indexers</dt>
                <dd className={status.indexers.some((i) => i.failing) ? 's-problem' : 's-available'}>
                  {status.indexers.filter((i) => i.enabled && !i.failing).length} healthy / {status.indexers.length} total
                </dd>
              </div>
              <div>
                <dt>Clients</dt>
                <dd>{status.clients.filter((c) => c.enabled).length} enabled</dd>
              </div>
            </dl>

            {status.disks.length === 0 ? (
              <p className="muted">No root folders added yet. Add a Movies, TV, or Music folder under Settings → Folders.</p>
            ) : (
              <ul className="rows">
                {status.disks.map((d) => (
                  <li key={d.id} className="row">
                    <div className="row-main">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '0.75rem' }}>
                        <span className="row-title"><code>{d.path}</code></span>
                        <small className={d.lowSpace || !d.exists ? 's-problem' : 's-available'}>
                          {!d.exists ? 'Folder unreachable' : `${bytes(d.freeBytes)} free of ${bytes(d.totalBytes)} (${d.usedPct}% used)`}
                        </small>
                      </div>
                      <div className={d.lowSpace || !d.exists ? 'meter meter-bad' : 'meter'} role="progressbar" aria-label={`${d.path} disk usage`} aria-valuenow={d.usedPct} aria-valuemin={0} aria-valuemax={100}>
                        <span style={{ width: `${d.usedPct}%` }} />
                      </div>
                      <small className="muted">{d.kind === 'movie' ? 'Movies' : d.kind === 'series' ? 'TV shows' : 'Music'} · {d.works.toLocaleString()} {d.works === 1 ? 'title' : 'titles'}</small>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      <section className="panel" id="hardlink-and-atomic-move-check">
        <h2>Hardlink and atomic-move check</h2>
        <p className="muted">Hardlinks let Muse 360 import finished torrents instantly without duplicating disk space while you seed. Both folders must live on the same filesystem.</p>
        {!hardlinks ? <p className="muted">Inspecting filesystems…</p> : (
          <>
            {hardlinks.checks.length > 0 ? (
              <ul className="rows" style={{ marginBottom: '0.85rem' }}>
                {hardlinks.checks.map((c) => (
                  <li key={`${c.mappingId}-${c.rootId}`} className="row">
                    <div className="row-main">
                      <span className="row-title"><code>{c.localPath}</code> → <code>{c.rootPath}</code></span>
                      <small className={c.status === 'hardlink-ready' ? 's-available' : c.status === 'copy-warning' ? 's-wanted' : 's-problem'}>
                        {c.status === 'hardlink-ready' ? 'Instant hardlinks ready' : c.status === 'copy-warning' ? 'Cross-filesystem copy warning' : 'Folder unreachable'} — {c.message}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted" style={{ marginBottom: '0.75rem' }}>
                {hardlinks.allRootsSameFilesystem
                  ? 'All configured library folders share one filesystem. Test your download folder below to verify hardlinks.'
                  : 'Your library folders span multiple filesystems. Test any download path below to verify hardlinks.'}
              </p>
            )}

            <form className="inline-form" onSubmit={(e) => void checkCustomPaths(e)}>
              <label className="field grow">Download folder path<input placeholder="/data/downloads" value={srcPath} onChange={(e) => setSrcPath(e.target.value)} /></label>
              <label className="field grow">Library root folder<input placeholder={hardlinks.roots[0]?.path ?? '/data/media/movies'} value={dstPath} onChange={(e) => setDstPath(e.target.value)} /></label>
              <button type="submit" className="pill pill-glass">Test hardlink</button>
            </form>
            {customCheck && (
              <p className={customCheck.status === 'hardlink-ready' ? 's-available' : customCheck.status === 'copy-warning' ? 's-wanted' : 's-problem'} style={{ marginTop: '0.5rem' }}>
                {customCheck.message}
              </p>
            )}
          </>
        )}
      </section>

      <section className="panel" id="recycle-bin">
        <div className="toolbar" style={{ marginBottom: '0.6rem' }}>
          <div>
            <h2>Recycle bin{bin ? ` (${bin.count})` : ''}</h2>
            <p className="muted">
              Replaced upgrades and removed copies are kept here safely{bin?.retentionDays ? ` for ${bin.retentionDays} days` : ' until you empty the bin'}.
              {bin && bin.totalBytes > 0 ? ` Using ${bytes(bin.totalBytes)}.` : ''}
            </p>
          </div>
          {bin && bin.count > 0 && (
            <button className="pill pill-glass pill-sm" disabled={busyBin} onClick={() => void emptyAll()}>Empty bin ({bytes(bin.totalBytes)})</button>
          )}
        </div>
        {!bin ? <p className="muted">Scanning recycle bin…</p> : bin.items.length === 0 ? (
          <p className="muted">The recycle bin is empty.</p>
        ) : (
          <ul className="rows">
            {bin.items.slice(0, 50).map((item) => (
              <li key={item.path} className="row">
                <div className="row-main">
                  <span className="row-title">{item.name}</span>
                  <small className="muted row-sub">{item.relativePath} · {bytes(item.size)} · recycled {ago(item.deletedAt)}</small>
                </div>
                <div className="row-actions">
                  {item.originalPath && (
                    <button className="pill pill-white pill-sm" disabled={busyBin} onClick={() => void restoreItem(item)}>Restore</button>
                  )}
                  <button className="pill pill-glass pill-sm" disabled={busyBin} onClick={() => void deleteItem(item)}>Delete</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel" id="background-tasks">
        <h2>Background tasks</h2>
        <p className="muted">Every scheduled maintenance, sync, and search job — with one-click manual triggers.</p>
        {!status ? <p className="muted">Loading tasks…</p> : (
          <ul className="rows">
            {status.tasks.map((t) => (
              <li key={t.kind} className="row">
                <div className="row-main">
                  <span className="row-title">{t.label} <small className="muted">· {t.interval}</small></span>
                  <small className="muted row-sub">{t.description}</small>
                  <small className={t.lastError ? 's-problem' : t.running > 0 ? 's-wanted' : 'muted'}>
                    {t.running > 0 ? 'Running now…'
                      : t.queued > 0 ? 'Queued to run'
                      : t.lastError ? `Last run failed: ${t.lastError}`
                      : t.lastFinishedAt ? `Last finished ${ago(t.lastFinishedAt)}`
                      : 'Not run yet'}
                  </small>
                </div>
                <button
                  className="pill pill-glass pill-sm"
                  disabled={runningTask === t.kind || t.running > 0}
                  onClick={() => void runTask(t)}
                >
                  {runningTask === t.kind || t.running > 0 ? 'Running…' : 'Run now'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
