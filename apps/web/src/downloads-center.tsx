// Cinema-Native Downloads Command Center:
// Live client telemetry, 16:9 "Now arriving" cinema transfer stage, 2:3 poster-anchored hairline queue rows,
// safe remove dialog (with H&R guard), and fixed Slide-Over Manual Import & Rescue Inspector.
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ago, api, bytes, speed, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { img, tmdbImg } from './data.ts';
import { toast, type IndexEntry } from './library.ts';
import { LogoMark } from './logo.tsx';
import { useFocusTrap } from './ui.tsx';

export type DownloadStatusMessage = {
  code: string;
  level: 'info' | 'warning' | 'error';
  message: string;
};

export type TrackedDownloadClient = {
  id: string;
  name: string;
  implementation: string;
  protocol: string;
  reachable: boolean;
  paused: boolean;
  version: string | null;
  downloadSpeedBps: number;
  uploadSpeedBps: number;
  freeSpaceBytes: number | null;
  activeCount: number;
  readyCount: number;
  seedingCount: number;
  lastError: string | null;
  polledAt: string | null;
  hasPathIssue: boolean;
};

export type TrackedDownloadItem = {
  id: string;
  grabId: string | null;
  clientId: string;
  clientName: string;
  clientItemId: string;
  protocol: string;
  origin: 'muse' | 'external';
  workId: string | null;
  workTitle: string;
  workKind: string | null;
  workYear: number | null;
  posterPath: string | null;
  backdropPath: string | null;
  unitIds: string[];
  unitLabel: string | null;
  releaseTitle: string | null;
  qualityLabel: string | null;
  indexer: string | null;
  verdict: string | null;
  category: string | null;
  state: 'queued' | 'downloading' | 'post_processing' | 'import_pending' | 'importing' | 'import_blocked' | 'imported' | 'failed_pending' | 'failed' | 'ignored';
  status: 'ok' | 'warning' | 'error';
  statusMessages: DownloadStatusMessage[];
  stage: string | null;
  sizeBytes: number;
  downloadedBytes: number;
  progress: number;
  speedBps: number;
  uploadSpeedBps: number;
  etaSeconds: number | null;
  seeders: number | null;
  leechers: number | null;
  ratio: number | null;
  seedingSeconds: number | null;
  outputPath: string | null;
  localPath: string | null;
  updatedAt: string;
};

type DownloadsOverviewRes = {
  clients: TrackedDownloadClient[];
  items: TrackedDownloadItem[];
  summary: {
    totalDownloadBps: number;
    totalUploadBps: number;
    activeCount: number;
    processingCount: number;
    readyCount: number;
    blockedCount: number;
    externalCount: number;
    failedCount: number;
  };
};

type PendingReleaseRow = {
  id: string;
  workId: string;
  title: string;
  kind: string;
  year: number | null;
  wantLabel: string;
  releaseTitle: string;
  indexer: string | null;
  protocol: string | null;
  sizeBytes: number | null;
  verdict: string;
  reason: string;
  grabAfter: string;
  createdAt: string;
};

type ThrottleStatus = {
  enabled: boolean;
  remoteOnly: boolean;
  limitKbps: number;
  limited: boolean;
  desiredLimited?: boolean;
  activeStreams: number;
  clientsUpdated?: number;
  pendingClients?: string[] | number;
};

type FilterTab = 'all' | 'active' | 'attention' | 'external' | 'failed' | 'completed';

const STAGE_LABEL: Record<string, string> = {
  verifying: 'Verifying',
  repairing: 'Repairing PAR2',
  extracting: 'Unpacking',
  moving: 'Moving to library',
};

function artUrl(path: string | null | undefined, size: 'w154' | 'w780' = 'w154'): string | null {
  if (!path) return null;
  return path.startsWith('http') ? img(path) : tmdbImg(size, path);
}

function formatEta(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0 || !Number.isFinite(seconds)) return '';
  if (seconds < 60) return `${Math.round(seconds)}s left`;
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m left`;
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return m > 0 ? `${h}h ${m}m left` : `${h}h left`;
}

function formatCountdown(iso: string, nowMs: number): string {
  const diffSec = Math.ceil((new Date(iso).getTime() - nowMs) / 1000);
  if (diffSec <= 0) return 'Grabbing now…';
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  if (h > 0) return `Grabs in ${h}h ${String(m).padStart(2, '0')}m`;
  return `Grabs in ${m}m ${String(s).padStart(2, '0')}s`;
}

function primaryMessage(item: TrackedDownloadItem): DownloadStatusMessage | null {
  if (item.statusMessages.length) {
    const err = item.statusMessages.find((m) => m.level === 'error');
    if (err) return err;
    const warn = item.statusMessages.find((m) => m.level === 'warning');
    if (warn) return warn;
    return item.statusMessages[0] ?? null;
  }
  return null;
}

function stateSummary(item: TrackedDownloadItem): { label: string; tone: 'ok' | 'warn' | 'bad' | 'accent' | 'muted' } {
  if (item.state === 'importing') return { label: 'Importing into library…', tone: 'ok' };
  if (item.state === 'post_processing') {
    const st = item.stage ? (STAGE_LABEL[item.stage] ?? item.stage) : 'Post-processing';
    return { label: `${st}…`, tone: 'accent' };
  }
  if (item.state === 'downloading') {
    if (item.status === 'warning') return { label: 'Stalled', tone: 'warn' };
    return { label: `${Math.round(item.progress * 100)}%`, tone: 'accent' };
  }
  if (item.state === 'queued') return { label: 'Queued', tone: 'muted' };
  if (item.state === 'import_pending') return { label: 'Ready to import', tone: 'ok' };
  if (item.state === 'import_blocked') return { label: 'Needs review', tone: 'warn' };
  if (item.state === 'failed' || item.state === 'failed_pending') return { label: 'Failed', tone: 'bad' };
  if (item.state === 'imported') return { label: 'Imported', tone: 'ok' };
  return { label: item.state, tone: 'muted' };
}

function ThroughputSparkline({ samples }: { samples: number[] }) {
  if (samples.length < 2) return null;
  const max = Math.max(1, ...samples);
  const w = 64;
  const h = 18;
  const pts = samples.map((v, i) => {
    const x = (i / (samples.length - 1)) * w;
    const y = h - 2 - (v / max) * (h - 4);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return (
    <svg className="dl-spark" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true">
      <polyline fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" points={pts} />
    </svg>
  );
}

const pendingCount = (p?: string[] | number) => (Array.isArray(p) ? p.length : (p ?? 0));

export function DownloadsCenter() {
  const admin = canDo(useMe(), 'admin');
  const { data: overview, error: overviewErr, reload } = useApi<DownloadsOverviewRes>('/downloads/overview', ['downloads', 'queue', 'activity']);
  const { data: pending, reload: reloadPending } = useApi<PendingReleaseRow[]>(admin ? '/queue/pending' : null, ['queue', 'activity']);
  const { data: throttle, reload: reloadThrottle } = useApi<ThrottleStatus>(admin ? '/downloads/throttle' : null, ['downloads', 'queue', 'activity']);

  const [tab, setTab] = useState<FilterTab>('all');
  const [clientFilter, setClientFilter] = useState('');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [polling, setPolling] = useState(false);
  const [inspectId, setInspectId] = useState<string | null>(null);
  const [removeTargets, setRemoveTargets] = useState<TrackedDownloadItem[] | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [speedHistory, setSpeedHistory] = useState<number[]>([]);

  // Live 1s ticker when delay-held pending releases exist.
  useEffect(() => {
    if (!pending?.length) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pending?.length]);

  // Keep a lightweight 12-sample throughput history for the subtle header sparkline.
  const totalDlBps = overview?.summary.totalDownloadBps ?? 0;
  useEffect(() => {
    if (!overview) return;
    setSpeedHistory((prev) => [...prev.slice(-11), totalDlBps]);
  }, [overview, totalDlBps]);

  // Clear stale selection IDs if items vanish after import/remove.
  useEffect(() => {
    if (!overview || !picked.size) return;
    const valid = new Set(overview.items.map((i) => i.id));
    setPicked((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [overview, picked.size]);

  const clients = overview?.clients ?? [];
  const items = overview?.items ?? [];
  const summary = overview?.summary;
  const inspectItem = useMemo(() => (inspectId ? items.find((i) => i.id === inspectId) ?? null : null), [inspectId, items]);

  // "Now arriving" cinema stage items: active downloading / post-processing / importing.
  const arrivingItems = useMemo(
    () => items.filter((i) => ['downloading', 'post_processing', 'importing'].includes(i.state)).slice(0, 6),
    [items],
  );

  const counts = useMemo(() => ({
    all: items.length,
    active: items.filter((i) => ['queued', 'downloading', 'post_processing', 'importing'].includes(i.state)).length,
    attention: items.filter((i) => ['import_pending', 'import_blocked'].includes(i.state)).length,
    external: items.filter((i) => i.origin === 'external' && i.state !== 'imported').length,
    failed: items.filter((i) => i.state === 'failed' || i.state === 'failed_pending').length,
    completed: items.filter((i) => i.state === 'imported').length,
  }), [items]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((i) => {
      if (clientFilter && i.clientId !== clientFilter) return false;
      if (tab === 'active' && !['queued', 'downloading', 'post_processing', 'importing'].includes(i.state)) return false;
      if (tab === 'attention' && !['import_pending', 'import_blocked'].includes(i.state)) return false;
      if (tab === 'external' && !(i.origin === 'external' && i.state !== 'imported')) return false;
      if (tab === 'failed' && !(i.state === 'failed' || i.state === 'failed_pending')) return false;
      if (tab === 'completed' && i.state !== 'imported') return false;
      if (q) {
        const hay = `${i.workTitle} ${i.unitLabel ?? ''} ${i.releaseTitle ?? ''} ${i.clientName} ${i.indexer ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, clientFilter, tab, query]);

  const togglePick = (id: string) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  const allShownPicked = filteredItems.length > 0 && filteredItems.every((i) => picked.has(i.id));
  const togglePickAll = () => {
    if (allShownPicked) {
      setPicked(new Set());
    } else {
      setPicked(new Set(filteredItems.map((i) => i.id)));
    }
  };

  const pollNow = async () => {
    setPolling(true);
    try {
      await api('/downloads/poll', { method: 'POST' });
      toast('Synced all download clients.');
      reload();
      reloadPending();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setPolling(false);
    }
  };

  const toggleThrottle = async () => {
    if (!throttle) return;
    setBusy(true);
    const effectiveLimited = throttle.desiredLimited ?? throttle.limited;
    try {
      const r = await api<ThrottleStatus>('/downloads/throttle', { method: 'POST', json: { limited: !effectiveLimited } });
      const pendingC = pendingCount(r.pendingClients);
      const updated = r.clientsUpdated ?? 0;
      const wantLimited = r.desiredLimited ?? r.limited;
      if (pendingC > 0 && updated === 0) {
        toast(`Could not update ${pendingC} download ${pendingC === 1 ? 'client' : 'clients'} — will retry automatically.`);
      } else if (pendingC > 0) {
        toast(`${wantLimited ? 'Slowed' : 'Restored speed on'} ${updated} ${updated === 1 ? 'client' : 'clients'}; ${pendingC} remaining will retry.`);
      } else {
        toast(r.limited ? (r.limitKbps > 0 ? `Slowed downloads to ${r.limitKbps} KB/s.` : 'Slowed downloads.') : 'Restored full download speed.');
      }
      reloadThrottle();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const autoDetectMappings = async () => {
    setBusy(true);
    try {
      const res = await api<{
        checkedClients: number;
        healed: { clientName: string; remote: string; local: string }[];
        retriedGrabs: number;
        unreachableClients?: string[];
      }>('/path-mappings/auto-detect', {
        method: 'POST',
      });
      const healedCount = res.healed?.length ?? 0;
      if (healedCount > 0) {
        const retryNote = res.retriedGrabs > 0 ? ` Retried ${res.retriedGrabs} stuck import${res.retriedGrabs === 1 ? '' : 's'}.` : '';
        toast(`Auto-healed ${healedCount} path ${healedCount === 1 ? 'mapping' : 'mappings'}.${retryNote} Polling clients now…`);
        await api('/downloads/poll', { method: 'POST' }).catch(() => undefined);
      } else {
        toast('Checked connected clients — no new path mappings could be auto-detected. Check volume mounts in Settings → Download Clients.');
      }
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const importOne = async (item: TrackedDownloadItem, force = false) => {
    if (!item.workId && !item.grabId) {
      setInspectId(item.id);
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; imported: string[] }>(`/downloads/${item.id}/import`, {
        method: 'POST',
        json: { force },
      });
      const count = res.imported?.length ?? 0;
      if (count > 0) {
        toast(`Imported ${item.workTitle} (${count} ${count === 1 ? 'file' : 'files'}).`);
      } else {
        toast(`Queued import for ${item.workTitle}.`);
      }
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const bulkImport = async (ids: string[]) => {
    if (!ids.length) return;
    setBusy(true);
    try {
      let totalProcessed = 0;
      const allErrors: { id: string; error: string }[] = [];
      for (let i = 0; i < ids.length; i += 100) {
        const batch = ids.slice(i, i + 100);
        const res = await api<{ ok: boolean; processed: number; errors: { id: string; error: string }[] }>('/downloads/bulk', {
          method: 'POST',
          json: { action: 'import', ids: batch },
        });
        totalProcessed += res.processed ?? 0;
        if (Array.isArray(res.errors)) allErrors.push(...res.errors);
      }
      const errNote = allErrors.length > 0
        ? ` (${allErrors.length} blocked${allErrors[0]?.error ? `: ${allErrors[0].error}` : ''})`
        : '';
      toast(`Imported ${totalProcessed} ${totalProcessed === 1 ? 'download' : 'downloads'}${errNote}.`);
      setPicked(new Set());
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const bulkIgnore = async (ids: string[]) => {
    if (!ids.length) return;
    setBusy(true);
    try {
      for (let i = 0; i < ids.length; i += 100) {
        await api('/downloads/bulk', { method: 'POST', json: { action: 'ignore', ids: ids.slice(i, i + 100) } });
      }
      toast(`Hidden ${ids.length} ${ids.length === 1 ? 'item' : 'items'} from Muse downloads.`);
      setPicked(new Set());
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const retryAllFailed = async () => {
    setBusy(true);
    try {
      const r = await api<{ retried: number; works: number }>('/queue/retry-failed', { method: 'POST' });
      toast(r.retried ? `Retrying ${r.works} ${r.works === 1 ? 'title' : 'titles'} (${r.retried} failed ${r.retried === 1 ? 'release' : 'releases'} blocklisted).` : 'No failed downloads eligible for automatic retry.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const clearFailed = async () => {
    setBusy(true);
    try {
      const r = await api<{ cleared: number }>('/queue/failed', { method: 'DELETE' });
      toast(`Cleared ${r.cleared} failed ${r.cleared === 1 ? 'download' : 'downloads'}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const grabPending = async (p: PendingReleaseRow) => {
    try {
      await api(`/queue/pending/${p.id}/grab`, { method: 'POST' });
      toast(`Grabbed ${p.releaseTitle} immediately.`);
      reloadPending();
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const cancelPending = async (p: PendingReleaseRow) => {
    try {
      await api(`/queue/pending/${p.id}`, { method: 'DELETE' });
      toast(`Cancelled release hold for ${p.title}.`);
      reloadPending();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const pathIssueClients = clients.filter((c) => c.hasPathIssue);
  const readyItemIds = items.filter((i) => i.state === 'import_pending' && i.workId).map((i) => i.id);
  const selectedItems = items.filter((i) => picked.has(i.id));

  const showNoticeBar = admin && (
    pathIssueClients.length > 0
    || (summary && (summary.blockedCount > 0 || readyItemIds.length > 0 || summary.externalCount > 0))
  );

  return (
    <div className="page dl-page">
      {/* Quiet Header & Live Client Telemetry Strip */}
      <header className="dl-head">
        <div>
          <h1 className="page-title">Downloads</h1>
          {admin && clients.length > 0 && (
            <div className="dl-telemetry" aria-label="Download client telemetry">
              {clients.map((c, idx) => {
                const dotCls = !c.reachable ? 'dl-dot dl-dot-bad' : c.hasPathIssue || c.paused ? 'dl-dot dl-dot-warn' : 'dl-dot dl-dot-ok';
                const rateText = !c.reachable
                  ? 'Offline'
                  : c.paused
                    ? 'Paused'
                    : c.downloadSpeedBps > 0
                      ? `↓ ${speed(c.downloadSpeedBps)}`
                      : c.uploadSpeedBps > 0
                        ? `↑ ${speed(c.uploadSpeedBps)}`
                        : 'Idle';
                return (
                  <span key={c.id} className="dl-telemetry-group">
                    {idx > 0 && <span className="dl-sep" aria-hidden="true" />}
                    <button
                      type="button"
                      className={`dl-telemetry-node${clientFilter === c.id ? ' is-selected' : ''}`}
                      onClick={() => setClientFilter((prev) => (prev === c.id ? '' : c.id))}
                      title={c.lastError ?? `${c.name} (${c.implementation})${c.version ? ` v${c.version}` : ''}`}
                    >
                      <span className={dotCls} aria-hidden="true" />
                      <strong>{c.name}</strong>
                      <span className="tabular">{rateText}</span>
                      {c.freeSpaceBytes !== null && <span className="dl-muted tabular">· {bytes(c.freeSpaceBytes)} free</span>}
                    </button>
                  </span>
                );
              })}
              {speedHistory.some((v) => v > 0) && (
                <>
                  <span className="dl-sep" aria-hidden="true" />
                  <ThroughputSparkline samples={speedHistory} />
                </>
              )}
            </div>
          )}
        </div>

        {admin && (
          <div className="dl-head-actions">
            <button type="button" className="dl-btn-ghost" disabled={polling} onClick={() => void pollNow()}>
              {polling ? 'Syncing…' : 'Sync clients'}
            </button>
            {throttle && (
              <button
                type="button"
                className={(throttle.desiredLimited ?? throttle.limited) ? 'dl-btn-primary' : 'dl-btn-ghost'}
                disabled={busy}
                onClick={() => void toggleThrottle()}
              >
                {(throttle.desiredLimited ?? throttle.limited)
                  ? `Throttled${throttle.limitKbps ? ` · ${throttle.limitKbps} KB/s` : ''}`
                  : 'Limit speed'}
              </button>
            )}
            {(summary?.failedCount ?? 0) > 0 && (
              <>
                <button type="button" className="dl-btn-ghost" disabled={busy} onClick={() => void retryAllFailed()}>
                  Retry failed ({summary!.failedCount})
                </button>
                <button type="button" className="dl-btn-ghost" disabled={busy} onClick={() => void clearFailed()}>
                  Clear failed
                </button>
              </>
            )}
          </div>
        )}
      </header>

      {overviewErr && (
        <div className="dl-notice-bar" role="alert">
          <div className="dl-notice-left">
            <span className="dl-dot dl-dot-bad" aria-hidden="true" />
            <span className="dl-notice-text">{overviewErr}</span>
          </div>
          <button type="button" className="dl-btn-ghost" onClick={reload}>Retry</button>
        </div>
      )}

      {/* Calm Single-Line Backlog / Path-Mismatch Notice Strip */}
      {showNoticeBar && (
        <div className="dl-notice-bar" role="status">
          <div className="dl-notice-left">
            <span className={`dl-dot ${pathIssueClients.length > 0 || (summary?.blockedCount ?? 0) > 0 ? 'dl-dot-warn' : 'dl-dot-accent'}`} aria-hidden="true" />
            <span className="dl-notice-text">
              {pathIssueClients.length > 0 ? (
                <>
                  <strong>Path mapping needed</strong> for {pathIssueClients.map((c) => c.name).join(', ')} — Muse cannot see the reported download folder yet.
                </>
              ) : (summary?.blockedCount ?? 0) > 0 ? (
                <>
                  <strong>{summary!.blockedCount} {summary!.blockedCount === 1 ? 'download needs' : 'downloads need'} review</strong> before importing into your library.
                </>
              ) : readyItemIds.length > 0 ? (
                <>
                  <strong>{readyItemIds.length} finished {readyItemIds.length === 1 ? 'download is' : 'downloads are'} ready</strong> to import into your library.
                </>
              ) : (
                <>
                  <strong>{summary?.externalCount ?? 0} external {(summary?.externalCount ?? 0) === 1 ? 'item' : 'items'}</strong> visible in your download client category — inspect to assign and import.
                </>
              )}
            </span>
          </div>
          <div className="dl-notice-actions">
            {pathIssueClients.length > 0 && (
              <button type="button" className="dl-btn-primary" disabled={busy} onClick={() => void autoDetectMappings()}>
                Auto-detect paths
              </button>
            )}
            {readyItemIds.length > 0 && (
              <button type="button" className="dl-btn-primary" disabled={busy} onClick={() => void bulkImport(readyItemIds)}>
                Import ready ({readyItemIds.length})
              </button>
            )}
            {(summary?.blockedCount ?? 0) > 0 && tab !== 'attention' && (
              <button type="button" className="dl-btn-ghost" onClick={() => setTab('attention')}>
                Review ({summary!.blockedCount})
              </button>
            )}
          </div>
        </div>
      )}

      {/* Cinema "Now Arriving" 16:9 Transfer Stage */}
      {(arrivingItems.length > 0 || (pending?.length ?? 0) > 0) && (
        <section className="dl-stage-section" aria-label="Now arriving">
          <div className="dl-section-head">
            <h2 className="dl-section-h2">Now arriving</h2>
            <span className="dl-section-sub tabular">
              {[
                arrivingItems.length > 0 ? `${arrivingItems.length} active` : null,
                (pending?.length ?? 0) > 0 ? `${pending!.length} held by release delay` : null,
                totalDlBps > 0 ? `${speed(totalDlBps)} total` : null,
              ].filter(Boolean).join(' · ')}
            </span>
          </div>
          <div className="dl-cinema-stage">
            {arrivingItems.map((item) => {
              const bg = artUrl(item.backdropPath, 'w780') ?? artUrl(item.posterPath, 'w780');
              const pct = Math.min(100, Math.max(0, Math.round(item.progress * 100)));
              const isMoving = item.state === 'importing' || item.stage === 'moving';
              const eta = formatEta(item.etaSeconds);
              const topRight = isMoving
                ? 'Importing'
                : item.state === 'post_processing'
                  ? (item.stage ? (STAGE_LABEL[item.stage] ?? item.stage) : 'Processing')
                  : item.speedBps > 0
                    ? speed(item.speedBps)
                    : `${pct}%`;
              return (
                <article
                  key={item.id}
                  className="dl-wide-card"
                  {...(admin ? {
                    role: 'button',
                    tabIndex: 0,
                    onClick: () => setInspectId(item.id),
                    onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setInspectId(item.id); } },
                  } : {})}
                >
                  <div className="dl-wide-art" style={bg ? { backgroundImage: `url(${bg})` } : undefined} />
                  <div className="dl-wide-scrim" />
                  <div className="dl-wide-top">
                    <span className="dl-wide-res">{item.qualityLabel ?? item.protocol.toUpperCase()}</span>
                    <span className="dl-wide-speed tabular">{topRight}</span>
                  </div>
                  <div className="dl-wide-body">
                    <div className="dl-wide-title">{item.workTitle}</div>
                    <div className="dl-wide-meta">
                      <span>{[item.unitLabel, item.clientName || null].filter(Boolean).join(' · ')}</span>
                      <span className="tabular">{[eta || `${pct}%`, item.sizeBytes > 0 ? bytes(item.sizeBytes) : null].filter(Boolean).join(' · ')}</span>
                    </div>
                  </div>
                  <div className={`dl-wide-bar${isMoving ? ' is-moving' : ''}`} role="progressbar" aria-label={`${item.workTitle} download progress`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                    <span style={{ width: `${isMoving ? 100 : pct}%` }} />
                  </div>
                </article>
              );
            })}

            {(pending ?? []).map((p) => (
              <article key={p.id} className="dl-wide-card dl-wide-pending">
                <div className="dl-wide-art" />
                <div className="dl-wide-scrim" />
                <div className="dl-wide-top">
                  <span className="dl-wide-res">Delay hold</span>
                  <span className="dl-wide-speed tabular">{formatCountdown(p.grabAfter, nowMs)}</span>
                </div>
                <div className="dl-wide-body">
                  <div className="dl-wide-title">{p.title}{p.year ? ` (${p.year})` : ''}</div>
                  <div className="dl-wide-meta">
                    <span>{[p.wantLabel, p.indexer, p.sizeBytes ? bytes(p.sizeBytes) : null].filter(Boolean).join(' · ')}</span>
                  </div>
                  {admin && (
                    <div className="dl-wide-pending-actions">
                      <button type="button" className="dl-btn-primary dl-btn-xs" onClick={() => void grabPending(p)}>Grab now</button>
                      <button type="button" className="dl-btn-ghost dl-btn-xs" onClick={() => void cancelPending(p)}>Cancel</button>
                    </div>
                  )}
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {/* Editorial Underline Filter Bar */}
      <div className="dl-filter-bar">
        <div className="dl-subtabs" role="tablist" aria-label="Filter downloads">
          {([
            ['all', 'All', counts.all],
            ['active', 'Active', counts.active],
            ['attention', 'Ready or needs review', counts.attention],
            ['external', 'External', counts.external],
            ['failed', 'Failed', counts.failed],
            ['completed', 'Imported', counts.completed],
          ] as const).map(([id, label, count]) => (
            (id === 'all' || id === 'active' || id === 'completed' || count > 0 || tab === id) ? (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={`dl-subtab${tab === id ? ' is-active' : ''}`}
                onClick={() => setTab(id)}
              >
                {label}
                {count > 0 && <span className="dl-tab-count tabular">{count}</span>}
              </button>
            ) : null
          ))}
        </div>

        <div className="dl-filter-controls">
          {admin && filteredItems.length > 0 && (
            <label className="dl-check-all">
              <input type="checkbox" checked={allShownPicked} onChange={togglePickAll} />
              <span>Select all</span>
            </label>
          )}
          <input
            type="search"
            className="dl-quiet-input"
            placeholder="Filter title or release…"
            aria-label="Filter downloads"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {admin && clients.length > 1 && (
            <select
              className="dl-quiet-select"
              aria-label="Filter by client"
              value={clientFilter}
              onChange={(e) => setClientFilter(e.target.value)}
            >
              <option value="">All clients</option>
              {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
        </div>
      </div>

      {/* 2:3 Poster-Anchored Hairline Queue Rows */}
      {!overview ? (
        <p className="empty">Loading downloads…</p>
      ) : filteredItems.length === 0 ? (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">
            {items.length > 0
              ? 'No downloads match this filter.'
              : 'Nothing is downloading. Downloads are optional: Muse organises what is already in your folders. Once indexers and a download client are set up in Settings, wanted titles show here as they arrive.'}
          </p>
        </div>
      ) : (
        <div className="dl-list" role="list">
          {filteredItems.map((item) => {
            const poster = artUrl(item.posterPath, 'w154');
            const st = stateSummary(item);
            const msg = primaryMessage(item);
            const pct = Math.min(100, Math.max(0, Math.round(item.progress * 100)));
            const isPicked = picked.has(item.id);
            const canQuickImport = admin && (item.state === 'import_pending' || item.state === 'import_blocked' || item.state === 'failed');
            const metaParts = [
              item.releaseTitle && item.releaseTitle !== item.workTitle ? item.releaseTitle : null,
              item.qualityLabel,
              item.sizeBytes > 0 ? bytes(item.sizeBytes) : null,
              item.clientName || null,
              item.indexer,
            ].filter(Boolean);

            return (
              <div key={item.id} role="listitem" className={`dl-row${isPicked ? ' is-picked' : ''}${!admin ? ' is-readonly' : ''}`}>
                {admin && (
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.workTitle}`}
                    checked={isPicked}
                    onChange={() => togglePick(item.id)}
                  />
                )}

                {/* 2:3 Poster Anchor */}
                {poster ? (
                  <img className="dl-poster" src={poster} alt="" loading="lazy" />
                ) : (
                  <div className="dl-poster dl-poster-unknown" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 3v12m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                    </svg>
                  </div>
                )}

                {/* Title + Unit Label + Quiet Metadata + Plain-English Status */}
                <div className="dl-main">
                  <div className="dl-title-line">
                    {item.workId ? (
                      <Link to="/work/$id" params={{ id: item.workId }} className="dl-title">{item.workTitle}</Link>
                    ) : (
                      <span className="dl-title">{item.workTitle}</span>
                    )}
                    {item.unitLabel && <span className="dl-unit">{item.unitLabel}</span>}
                    {item.origin === 'external' && <span className="dl-origin">External</span>}
                  </div>
                  {metaParts.length > 0 && (
                    <div className="dl-meta" title={item.releaseTitle ?? undefined}>
                      {metaParts.join(' · ')}
                    </div>
                  )}
                  <div className={`dl-status-line is-${msg ? (msg.level === 'error' ? 'bad' : msg.level === 'warning' ? 'warn' : 'ok') : st.tone}`}>
                    <span className={`dl-dot dl-dot-${msg ? (msg.level === 'error' ? 'bad' : msg.level === 'warning' ? 'warn' : 'ok') : st.tone}`} aria-hidden="true" />
                    <span>{msg ? msg.message : (item.verdict ? `${st.label} · ${item.verdict}` : st.label)}</span>
                  </div>
                </div>

                {/* Right-Aligned Quiet Telemetry */}
                <div className="dl-row-telemetry tabular">
                  <div className="dl-row-speed">
                    {item.speedBps > 0
                      ? speed(item.speedBps)
                      : item.uploadSpeedBps > 0
                        ? `↑ ${speed(item.uploadSpeedBps)}`
                        : item.state === 'imported'
                          ? ago(item.updatedAt)
                          : st.label}
                  </div>
                  <div className="dl-row-sub">
                    {item.etaSeconds && item.state === 'downloading'
                      ? `${pct}% · ${formatEta(item.etaSeconds)}`
                      : item.seeders !== null && item.protocol === 'torrent'
                        ? `${item.seeders} seed${item.seeders === 1 ? '' : 's'}${item.ratio !== null ? ` · ${item.ratio.toFixed(2)}×` : ''}`
                        : item.ratio !== null
                          ? `Ratio ${item.ratio.toFixed(2)}×`
                          : item.sizeBytes > 0
                            ? `${pct}%`
                            : ''}
                  </div>
                  {item.state !== 'imported' && (
                    <div className={`dl-thin-bar is-${st.tone}`} role="progressbar" aria-label={`${item.workTitle} progress`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                      <span style={{ width: `${pct}%` }} />
                    </div>
                  )}
                </div>

                {/* Minimalist Actions */}
                {admin && (
                  <div className="dl-row-actions">
                    {canQuickImport && (
                      <button
                        type="button"
                        className="dl-btn-primary dl-btn-xs"
                        disabled={busy}
                        onClick={() => void importOne(item, item.state === 'import_blocked')}
                      >
                        {item.workId ? (item.state === 'import_blocked' ? 'Force import' : 'Import') : 'Assign'}
                      </button>
                    )}
                    <button type="button" className="dl-btn-text" onClick={() => setInspectId(item.id)}>
                      Inspect
                    </button>
                    {item.state !== 'imported' && (
                      <button type="button" className="dl-btn-text dl-danger" onClick={() => setRemoveTargets([item])}>
                        Remove
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Floating Bulk Selection Pill */}
      {admin && selectedItems.length > 0 && (
        <div className="dl-bulk-float" role="region" aria-label="Bulk download actions">
          <span className="tabular"><strong>{selectedItems.length}</strong> selected</span>
          <button
            type="button"
            className="dl-btn-primary dl-btn-xs"
            disabled={busy}
            onClick={() => void bulkImport(selectedItems.map((i) => i.id))}
          >
            Import
          </button>
          <button
            type="button"
            className="dl-btn-ghost dl-btn-xs"
            disabled={busy}
            onClick={() => setRemoveTargets(selectedItems)}
          >
            Remove…
          </button>
          <button
            type="button"
            className="dl-btn-text"
            disabled={busy}
            onClick={() => void bulkIgnore(selectedItems.map((i) => i.id))}
          >
            Hide
          </button>
          <button type="button" className="dl-btn-text" onClick={() => setPicked(new Set())}>
            Clear
          </button>
        </div>
      )}

      {/* Safe Remove Modal */}
      {admin && removeTargets && removeTargets.length > 0 && (
        <SafeRemoveModal
          items={removeTargets}
          onClose={() => setRemoveTargets(null)}
          onDone={() => { setRemoveTargets(null); setPicked(new Set()); reload(); }}
        />
      )}

      {/* Fixed Slide-Over Manual Import & Rescue Inspector */}
      {admin && inspectItem && (
        <ManualImportDrawer
          key={inspectItem.id}
          item={inspectItem}
          onClose={() => setInspectId(null)}
          onDone={() => { setInspectId(null); reload(); reloadPending(); }}
        />
      )}
    </div>
  );
}

// ---------- Safe Remove Modal (Replaces Dangerous Hardcoded deleteData=true confirm) ----------

function SafeRemoveModal({
  items,
  onClose,
  onDone,
}: {
  items: TrackedDownloadItem[];
  onClose: () => void;
  onDone: () => void;
}) {
  const anySeedingTorrent = items.some((i) => i.protocol === 'torrent' && (i.progress >= 0.99 || (i.seedingSeconds ?? 0) > 0));
  const anyLinkedWork = items.some((i) => Boolean(i.workId));
  const [deleteData, setDeleteData] = useState(false);
  const [blocklist, setBlocklist] = useState(false);
  const [search, setSearch] = useState(false);
  const [confirmStopSeeding, setConfirmStopSeeding] = useState(false);
  const [busy, setBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  useFocusTrap(dialogRef, true, () => { if (!busy) onClose(); });

  const submit = async () => {
    setBusy(true);
    try {
      if (items.length === 1) {
        const one = items[0]!;
        const qs = new URLSearchParams({
          deleteData: String(deleteData),
          blocklist: String(blocklist),
          search: String(search),
        });
        await api(`/downloads/${one.id}?${qs.toString()}`, { method: 'DELETE' });
        toast(`Removed ${one.workTitle}${blocklist ? ' and blocklisted release' : ''}.`);
      } else {
        const allIds = items.map((i) => i.id);
        let totalProcessed = 0;
        const allErrors: { id: string; error: string }[] = [];
        for (let i = 0; i < allIds.length; i += 100) {
          const res = await api<{ processed: number; errors?: { id: string; error: string }[] }>('/downloads/bulk', {
            method: 'POST',
            json: {
              action: 'remove',
              ids: allIds.slice(i, i + 100),
              deleteData,
              blocklist,
              search,
            },
          });
          totalProcessed += res.processed ?? 0;
          if (res.errors?.length) allErrors.push(...res.errors);
        }
        const errCount = allErrors.length;
        if (errCount > 0) {
          toast(`Removed ${totalProcessed} download${totalProcessed === 1 ? '' : 's'}; ${errCount} failed (${allErrors[0]!.error}).`);
        } else {
          toast(`Removed ${totalProcessed} download${totalProcessed === 1 ? '' : 's'}${blocklist ? ' and blocklisted releases' : ''}.`);
        }
      }
      onDone();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const heading = items.length === 1 ? `Remove “${items[0]!.workTitle}”?` : `Remove ${items.length} downloads?`;

  return createPortal(
    <div className="dl-modal-backdrop" role="dialog" aria-modal="true" aria-label={heading} onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="dl-dialog" ref={dialogRef} tabIndex={-1}>
        <div className="dl-dialog-head">
          <h2>{heading}</h2>
          <button type="button" className="dl-icon-close" disabled={busy} aria-label="Close" onClick={onClose}>×</button>
        </div>
        <div className="dl-dialog-body">
          {items.length === 1 && items[0]!.releaseTitle && (
            <p className="dl-dialog-sub">{items[0]!.releaseTitle}</p>
          )}
          {anySeedingTorrent && (
            <div className="dl-dialog-warn">
              <span className="dl-dot dl-dot-warn" aria-hidden="true" />
              <span>Active seeding torrent detected. Removing it from your download client stops seeding immediately — even if you keep the files — which may trigger a private tracker hit-and-run warning.</span>
            </div>
          )}

          <label className="dl-check-row">
            <input type="checkbox" checked={deleteData} onChange={(e) => setDeleteData(e.target.checked)} />
            <span>
              <strong>Delete files from download client</strong>
              <small>Removes downloaded files from the client’s download folder. Library files already imported are never touched.</small>
            </span>
          </label>

          {anyLinkedWork && (
            <>
              <label className="dl-check-row">
                <input
                  type="checkbox"
                  checked={blocklist}
                  onChange={(e) => {
                    setBlocklist(e.target.checked);
                    if (!e.target.checked) setSearch(false);
                  }}
                />
                <span>
                  <strong>Add to blocklist</strong>
                  <small>Prevents Muse from automatically grabbing this release again.</small>
                </span>
              </label>

              <label className="dl-check-row">
                <input
                  type="checkbox"
                  checked={search}
                  disabled={!blocklist}
                  onChange={(e) => setSearch(e.target.checked)}
                />
                <span>
                  <strong>Search for a replacement release now</strong>
                  <small>Immediately queries your enabled indexers for the next best copy.</small>
                </span>
              </label>
            </>
          )}

          {anySeedingTorrent && (
            <label className="dl-check-row">
              <input type="checkbox" checked={confirmStopSeeding} onChange={(e) => setConfirmStopSeeding(e.target.checked)} />
              <span>
                <strong>Confirm stopping active seed</strong>
                <small>I understand this removes the torrent from the client and stops seeding.</small>
              </span>
            </label>
          )}
        </div>
        <div className="dl-dialog-foot">
          <button type="button" className="dl-btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="dl-btn-danger" disabled={busy || (anySeedingTorrent && !confirmStopSeeding)} onClick={() => void submit()}>
            {busy ? 'Removing…' : 'Remove'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------- Slide-Over Manual Import & Rescue Inspector ----------

type RescueInspectRes = {
  grab: { id: string; workId: string; workTitle: string; workKind: string; status: string; error: string | null; releaseTitle: string };
  downloadPath: string | null;
  archiveCount: number;
  stagingId?: string | null;
  units: { id: string; title: string | null; season: number | null; episode: number | null }[];
  files: {
    path: string;
    name: string;
    size: number;
    mediaKind: 'video' | 'audio';
    quality: string;
    season: number | null;
    episodes: number[];
    mappedSeason: number | null;
    mappedEpisodes: number[];
    suggestedUnitIds: string[];
    fromArchive?: boolean;
  }[];
};

type TrackedInspectRes = {
  download: {
    id: string;
    grabId: string | null;
    clientId: string;
    clientName: string;
    origin: string;
    workId: string | null;
    workTitle: string | null;
    workKind: string | null;
    title: string;
    state: string;
    status: string;
    statusMessages: DownloadStatusMessage[];
    outputPath: string | null;
  };
  downloadPath: string | null;
  archiveCount: number;
  units: { id: string; title: string | null; season: number | null; episode: number | null }[];
  files: RescueInspectRes['files'];
};

function ManualImportDrawer({
  item,
  onClose,
  onDone,
}: {
  item: TrackedDownloadItem;
  onClose: () => void;
  onDone: () => void;
}) {
  const isGrab = Boolean(item.grabId);
  const [customPath, setCustomPath] = useState(item.localPath ?? '');
  const [queryPath, setQueryPath] = useState('');
  const [scanSeq, setScanSeq] = useState(0);
  const [wantUnpack, setWantUnpack] = useState(false);
  const [assignedWorkId, setAssignedWorkId] = useState(item.workId ?? '');
  const [assignedWorkLabel, setAssignedWorkLabel] = useState(item.workId ? item.workTitle : '');
  const [workQuery, setWorkQuery] = useState(item.workId ? item.workTitle : '');
  const [workHits, setWorkHits] = useState<IndexEntry[]>([]);
  const [workPickerOpen, setWorkPickerOpen] = useState(false);
  const [activeHit, setActiveHit] = useState(0);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [unitOverrides, setUnitOverrides] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<'keep' | 'move'>(item.protocol === 'usenet' ? 'move' : 'keep');
  const [forceImport, setForceImport] = useState(item.state === 'import_blocked');
  const [busy, setBusy] = useState(false);
  const sheetRef = useRef<HTMLDivElement>(null);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (blurTimerRef.current) clearTimeout(blurTimerRef.current); }, []);

  type ScanState =
    | { status: 'loading' }
    | { status: 'error'; error: string }
    | {
        status: 'ready';
        downloadPath: string | null;
        archiveCount: number;
        stagingId: string | null;
        units: { id: string; title: string | null; season: number | null; episode: number | null }[];
        files: RescueInspectRes['files'];
      };

  const [scanState, setScanState] = useState<ScanState>({ status: 'loading' });

  useFocusTrap(sheetRef, true, () => { if (!busy) onClose(); });

  useEffect(() => {
    if (!workPickerOpen || workQuery.trim().length < 2) {
      setWorkHits([]);
      setActiveHit(0);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      void api<IndexEntry[]>(`/library/search?q=${encodeURIComponent(workQuery.trim())}&limit=8`, { signal: ctrl.signal })
        .then((l) => {
          if (ctrl.signal.aborted) return;
          setWorkHits(l.filter((e) => e.kind !== 'artist'));
          setActiveHit(0);
        }, (e: Error) => {
          if (!ctrl.signal.aborted && e.name !== 'AbortError') setWorkHits([]);
        });
    }, 180);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [workQuery, workPickerOpen]);

  const inspectUrl = useMemo(() => {
    const qs = new URLSearchParams();
    if (queryPath) qs.set('path', queryPath);
    if (isGrab && item.grabId) {
      if (wantUnpack) qs.set('unpack', '1');
      const s = qs.toString();
      return `/queue/rescue/${item.grabId}${s ? `?${s}` : ''}`;
    }
    if (assignedWorkId) qs.set('workId', assignedWorkId);
    const s = qs.toString();
    return `/downloads/${item.id}/inspect${s ? `?${s}` : ''}`;
  }, [isGrab, item.grabId, item.id, queryPath, wantUnpack, assignedWorkId]);

  useEffect(() => {
    const ctrl = new AbortController();
    setScanState({ status: 'loading' });
    setSelected({});
    setUnitOverrides({});
    void api<RescueInspectRes | TrackedInspectRes>(inspectUrl, { signal: ctrl.signal })
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setScanState({
          status: 'ready',
          downloadPath: res.downloadPath,
          archiveCount: res.archiveCount,
          stagingId: 'stagingId' in res ? (res.stagingId ?? null) : null,
          units: res.units,
          files: res.files,
        });
      })
      .catch((err: Error) => {
        if (ctrl.signal.aborted || err.name === 'AbortError') return;
        setScanState({ status: 'error', error: err.message });
      });
    return () => ctrl.abort();
  }, [inspectUrl, scanSeq]);

  const scanFolder = useCallback(() => {
    const trimmed = customPath.trim();
    setWantUnpack(false);
    if (trimmed === queryPath) setScanSeq((n) => n + 1);
    else setQueryPath(trimmed);
  }, [customPath, queryPath]);

  const pickWorkHit = (h: IndexEntry) => {
    const label = `${h.title}${h.year ? ` (${h.year})` : ''}`;
    setAssignedWorkId(h.id);
    setAssignedWorkLabel(label);
    setWorkQuery(label);
    setWorkPickerOpen(false);
  };

  const loading = scanState.status === 'loading';
  const inspectError = scanState.status === 'error' ? scanState.error : undefined;
  const files = scanState.status === 'ready' ? scanState.files : [];
  const units = scanState.status === 'ready' ? scanState.units : [];
  const downloadPath = scanState.status === 'ready' ? scanState.downloadPath : null;
  const archiveCount = scanState.status === 'ready' ? scanState.archiveCount : 0;
  const stagingId = scanState.status === 'ready' ? scanState.stagingId : null;
  const hasCommittedWork = Boolean(assignedWorkId);
  const canImport = scanState.status === 'ready'
    && hasCommittedWork
    && (!isGrab || files.some((f) => selected[f.path] ?? true));

  const runImport = async () => {
    if (scanState.status !== 'ready') return;
    if (!assignedWorkId) {
      toast('Select a title from the dropdown first.');
      return;
    }
    setBusy(true);
    try {
      if (isGrab && item.grabId) {
        const pickedFiles = scanState.files.filter((f) => selected[f.path] ?? true);
        if (!pickedFiles.length) {
          toast('Select at least one file to import.');
          setBusy(false);
          return;
        }
        const payloadItems = pickedFiles.map((f) => {
          const overrideUnit = unitOverrides[f.path];
          const unitIds = overrideUnit ? [overrideUnit] : f.suggestedUnitIds;
          return {
            filePath: f.path,
            ...(assignedWorkId !== item.workId ? { workId: assignedWorkId } : {}),
            ...(!overrideUnit && f.mappedSeason !== null ? { season: f.mappedSeason } : {}),
            ...(!overrideUnit && f.mappedEpisodes.length ? { episodes: f.mappedEpisodes } : {}),
            ...(unitIds.length ? { unitIds } : {}),
          };
        });
        const r = await api<{ imported: string[] }>(`/queue/rescue/${item.grabId}/import`, {
          method: 'POST',
          json: {
            downloadPath: scanState.downloadPath ?? undefined,
            ...(scanState.stagingId ? { stagingId: scanState.stagingId } : {}),
            mode,
            force: forceImport,
            items: payloadItems,
          },
        });
        toast(`Imported ${r.imported.length} ${r.imported.length === 1 ? 'file' : 'files'} into your library.`);
        onDone();
      } else {
        const r = await api<{ status?: string; imported?: string[]; message?: string }>(`/downloads/${item.id}/import`, {
          method: 'POST',
          json: {
            workId: assignedWorkId,
            ...(scanState.downloadPath ? { localPath: scanState.downloadPath } : {}),
            mode,
            force: forceImport,
          },
        });
        toast(r.imported?.length ? `Imported ${assignedWorkLabel || item.workTitle}.` : (r.message ?? 'Import completed.'));
        onDone();
      }
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const blocklistAndRetry = async () => {
    if (!item.grabId) return;
    const isSeeding = item.protocol === 'torrent' && (item.progress >= 0.99 || (item.seedingSeconds ?? 0) > 0);
    const msg = isSeeding
      ? `Hit-and-run warning: "${item.workTitle}" is an active seeding torrent. Blocklisting and grabbing the next release will remove it from ${item.clientName || 'your client'} and stop seeding immediately. Continue?`
      : `Blocklist "${item.releaseTitle ?? item.workTitle}", remove it from ${item.clientName || 'your client'}, and search for the next best release?`;
    if (!confirm(msg)) return;
    setBusy(true);
    try {
      await api(`/queue/rescue/${item.grabId}/retry-next`, { method: 'POST', json: { removeFromClient: true } });
      toast('Blocklisted release and searching for the next best copy.');
      onDone();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="dl-drawer-backdrop" role="dialog" aria-modal="true" aria-label={`Inspect ${item.workTitle}`} onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="dl-sheet" ref={sheetRef} tabIndex={-1}>
        <div className="dl-sheet-head">
          <div className="dl-sheet-title-wrap">
            <h2>Manual import and inspector</h2>
            <p className="dl-sheet-sub">{item.workTitle}{item.unitLabel ? ` · ${item.unitLabel}` : ''}</p>
          </div>
          <button type="button" className="dl-icon-close" disabled={busy} aria-label="Close inspector" onClick={onClose}>×</button>
        </div>

        <div className="dl-sheet-body">
          {/* Release & Client Metadata */}
          <div className="dl-inspector-meta">
            <div><span className="dl-field-label">Release</span><span className="dl-mono">{item.releaseTitle ?? item.workTitle}</span></div>
            <div className="dl-inspector-grid">
              <div><span className="dl-field-label">Client</span><span>{item.clientName || item.protocol}</span></div>
              <div><span className="dl-field-label">Client path</span><span className="dl-mono">{item.outputPath ?? '—'}</span></div>
            </div>
          </div>

          {/* Warnings / Failure Diagnostics */}
          {item.statusMessages.length > 0 && (
            <div className="dl-inspector-messages">
              {item.statusMessages.map((m, idx) => (
                <div key={`${m.code}-${idx}`} className={`dl-status-line is-${m.level === 'error' ? 'bad' : m.level === 'warning' ? 'warn' : 'ok'}`}>
                  <span className={`dl-dot dl-dot-${m.level === 'error' ? 'bad' : m.level === 'warning' ? 'warn' : 'ok'}`} aria-hidden="true" />
                  <span>{m.message}</span>
                </div>
              ))}
            </div>
          )}

          {inspectError && <p className="s-problem">{inspectError}</p>}

          {/* Assign / Override Library Title */}
          <div className="dl-field-block">
            <label className="dl-field-label" htmlFor="dl-work-picker">Library title</label>
            <div className="picker">
              <input
                id="dl-work-picker"
                className="dl-field-input"
                role="combobox"
                aria-autocomplete="list"
                value={workQuery}
                placeholder="Search movies, TV shows, or albums in your library…"
                aria-expanded={workPickerOpen && workHits.length > 0}
                aria-controls="dl-work-picker-list"
                aria-activedescendant={workPickerOpen && workHits[activeHit] ? `dl-work-opt-${activeHit}` : undefined}
                onFocus={() => {
                  if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
                  setWorkPickerOpen(true);
                }}
                onBlur={() => {
                  if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
                  blurTimerRef.current = setTimeout(() => setWorkPickerOpen(false), 180);
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  setWorkQuery(val);
                  if (val !== assignedWorkLabel) {
                    setAssignedWorkId('');
                    setAssignedWorkLabel('');
                  }
                  setWorkPickerOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && workPickerOpen) {
                    e.preventDefault();
                    setWorkPickerOpen(false);
                    return;
                  }
                  if (!workPickerOpen || !workHits.length) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveHit((i) => Math.min(i + 1, workHits.length - 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveHit((i) => Math.max(i - 1, 0));
                  } else if (e.key === 'Enter' && workHits[activeHit]) {
                    e.preventDefault();
                    pickWorkHit(workHits[activeHit]!);
                  }
                }}
              />
              {workPickerOpen && workHits.length > 0 && (
                <div id="dl-work-picker-list" role="listbox" className="dl-picker-list">
                  {workHits.map((h, idx) => (
                    <button
                      key={h.id}
                      id={`dl-work-opt-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={idx === activeHit}
                      className="dl-picker-opt"
                      onMouseDown={(e) => { e.preventDefault(); pickWorkHit(h); }}
                      onClick={() => pickWorkHit(h)}
                    >
                      <span>{h.title}{h.year ? ` (${h.year})` : ''}</span>
                      <small className="muted">{h.type === 'tv' ? 'TV' : h.type === 'music' ? 'Album' : 'Movie'}</small>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {workQuery.trim() && !assignedWorkId && (
              <small className="s-wanted">Choose a matching title from the list to confirm assignment.</small>
            )}
          </div>

          {/* Local Folder Path Override */}
          <div className="dl-field-block">
            <label className="dl-field-label" htmlFor="dl-folder-path">Server folder path</label>
            <div className="dl-inline-row">
              <input
                id="dl-folder-path"
                type="text"
                className="dl-field-input"
                placeholder={downloadPath ?? '/downloads/complete/Release.Folder'}
                value={customPath}
                onChange={(e) => setCustomPath(e.target.value)}
              />
              <button type="button" className="dl-btn-ghost" onClick={scanFolder}>Scan</button>
              {isGrab && archiveCount > 0 && !wantUnpack && (
                <button type="button" className="dl-btn-ghost" onClick={() => setWantUnpack(true)}>
                  Unpack ({archiveCount})
                </button>
              )}
            </div>
          </div>

          {/* Transfer Mode + Force Override */}
          <div className="dl-inspector-grid">
            <div className="dl-field-block">
              <label className="dl-field-label" htmlFor="dl-import-mode">File handling</label>
              <select
                id="dl-import-mode"
                className="dl-field-input"
                value={mode}
                onChange={(e) => setMode(e.target.value as 'keep' | 'move')}
              >
                <option value="keep">Hardlink / copy (keep originals)</option>
                <option value="move">Move into library</option>
              </select>
            </div>
            <label className="dl-force-check">
              <input type="checkbox" checked={forceImport} onChange={(e) => setForceImport(e.target.checked)} />
              <span>Override quality and sample checks</span>
            </label>
          </div>

          {/* Detected Media Files */}
          <div className="dl-field-block">
            <span className="dl-field-label">Detected files {files.length > 0 ? `(${files.length})` : ''}</span>
            {loading ? (
              <p className="muted">{wantUnpack ? 'Unpacking archives and scanning files…' : 'Inspecting folder…'}</p>
            ) : inspectError ? (
              <p className="s-problem">Fix the path or retry Scan before importing.</p>
            ) : files.length === 0 ? (
              <p className="muted">
                No video or audio files detected at <span className="dl-mono">{downloadPath ?? 'resolved path'}</span>
                {archiveCount > 0 ? ` (${archiveCount} archive file${archiveCount === 1 ? '' : 's'} found).` : '. Enter the folder path visible to Muse above and click Scan.'}
              </p>
            ) : (
              <ul className="dl-file-list">
                {files.map((f) => {
                  const checked = selected[f.path] ?? true;
                  const currentUnit = unitOverrides[f.path] ?? f.suggestedUnitIds[0] ?? '';
                  return (
                    <li key={f.path} className="dl-file-row">
                      <label className="dl-file-pick">
                        {isGrab && (
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => setSelected((prev) => ({ ...prev, [f.path]: e.target.checked }))}
                          />
                        )}
                        <span className="dl-file-info">
                          <span className="dl-file-name">{f.name}{f.fromArchive ? ' (archive)' : ''}</span>
                          <span className="dl-meta">
                            {[
                              bytes(f.size),
                              f.quality || f.mediaKind,
                              f.mappedSeason !== null && f.mappedEpisodes.length > 0
                                ? `S${String(f.mappedSeason).padStart(2, '0')}E${f.mappedEpisodes.map((e) => String(e).padStart(2, '0')).join('E')}`
                                : null,
                            ].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                      </label>
                      {isGrab && units.length > 0 && (
                        <select
                          className="dl-quiet-select"
                          aria-label={`Episode mapping for ${f.name}`}
                          value={currentUnit}
                          onChange={(e) => setUnitOverrides((prev) => ({ ...prev, [f.path]: e.target.value }))}
                        >
                          <option value="">Auto-detect episode</option>
                          {units.map((u) => (
                            <option key={u.id} value={u.id}>
                              S{String(u.season ?? 0).padStart(2, '0')}E{String(u.episode ?? 0).padStart(2, '0')} {u.title ?? ''}
                            </option>
                          ))}
                        </select>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        <div className="dl-sheet-foot">
          <div>
            {item.grabId && (
              <button type="button" className="dl-btn-text dl-danger" disabled={busy} onClick={() => void blocklistAndRetry()}>
                Blocklist and grab next
              </button>
            )}
          </div>
          <div className="dl-sheet-foot-right">
            <button type="button" className="dl-btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
            <button
              type="button"
              className="dl-btn-primary"
              disabled={busy || !canImport}
              onClick={() => void runImport()}
            >
              {busy ? 'Importing…' : forceImport ? 'Force import' : 'Import into library'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
