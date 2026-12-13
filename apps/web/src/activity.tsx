// Activity, Needs attention, Downloads (queue) and Calendar: the live views of what Muse 360 is doing.
import { localDay } from './ui.tsx';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { absolute, ago, api, bytes, useApi, useLive } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { toast } from './library.ts';
import { LogoMark } from './logo.tsx';
import { Identify } from './work.tsx';
import { img, tmdbImg } from './data.ts';
import { QueueRescueDrawer } from './power-intelligence-panels.tsx';


// ---------- Activity ----------
type ActivityRow = { id: string; at: string; kind: string; workId: string | null; title: string | null; message: string; data: { top?: { title: string; verdict?: string; accepted?: boolean }[] } | null; undoable: boolean };

export function Activity() {
  const { data, reload } = useApi<ActivityRow[]>('/activity?limit=100', ['activity']);
  const [open, setOpen] = useState<string>();
  const undo = async (a: ActivityRow) => {
    try {
      await api(`/activity/${a.id}/undo`, { method: 'POST' });
      toast('Undone.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  return (
    <div className="page">
      <div className="page-title-block">
        <span className="page-kicker">Activity · Log</span>
        <h1 className="page-title">Activity</h1>
      </div>
      <p className="lede">Every search, download and import, with the reason each release was picked or skipped. Anything that moved files can be undone.</p>
      {!data ? <p className="empty">Loading…</p> : !data.length ? (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">Nothing has happened yet. Add a title or connect a library folder to get started.</p>
        </div>
      ) : (
        <ol className="timeline">
          {data.map((a) => (
            <li key={a.id}>
              <time dateTime={a.at}>{ago(a.at)}</time>
              <div className="timeline-body">
                <p>{a.message}</p>
                {a.data?.top?.length ? (
                  <button className="link-btn" aria-expanded={open === a.id} onClick={() => setOpen(open === a.id ? undefined : a.id)}>
                    {open === a.id ? 'Hide releases' : `Why this release (${a.data.top.length} checked)`}
                  </button>
                ) : null}
                {open === a.id && (
                  <ul className="verdicts">
                    {a.data!.top!.map((t) => <li key={t.title} className={t.accepted ? 'ok' : 'no'}><span>{t.title}</span><small className="muted">{t.verdict}</small></li>)}
                  </ul>
                )}
              </div>
              {a.undoable && <button className="pill pill-glass" onClick={() => undo(a)}>Undo</button>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

// ---------- Needs attention ----------
export type AttentionRow = { id: string; kind: string; tone: 'problem' | 'info'; title: string; detail: string | null; actions: { label: string; action: string; payload?: Record<string, unknown> }[]; workId: string | null };
type AttentionSummary = {
  total: number;
  problems: number;
  info: number;
  suggestedCount?: number;
  byKind: { kind: string; count: number; tone: 'problem' | 'info'; canAutoMatch: boolean }[];
  preview: { id: string; kind: string; tone: 'problem' | 'info'; title: string }[];
};
type BulkRematchStatus = {
  running: boolean;
  cancelled: boolean;
  mode?: 'rematch' | 'accept-suggestions';
  kind: 'metadata-deleted' | 'unmatched-folder' | 'all';
  onUnmatched: 'keep' | 'dismiss';
  total: number;
  processed: number;
  matched: number;
  merged: number;
  unmatched: number;
  dismissed: number;
  failed: number;
  currentTitle: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
};

const ATTENTION_KIND_LABELS: Record<string, string> = {
  'metadata-deleted': 'Removed upstream',
  'unmatched-folder': 'Unmatched folders',
  'loose-files': 'Loose files',
  'shared-folder': 'Shared folders',
  'path-mismatch': 'Path mismatches',
  'import-failed': 'Import failed',
  'masked-secret': 'Re-enter secrets',
  'indexer-failing': 'Indexers',
  'client-down': 'Download clients',
  'media-server-down': 'Media servers',
};
const kindLabel = (kind: string) => ATTENTION_KIND_LABELS[kind] ?? kind.replace(/-/g, ' ');
const ATTENTION_PAGE_SIZE = 50;

export function Attention() {
  const [selectedKind, setSelectedKind] = useState<string>('all');
  const [page, setPage] = useState(0);
  const [autoDismissUnmatched, setAutoDismissUnmatched] = useState(false);
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [confirmAcceptSuggested, setConfirmAcceptSuggested] = useState(false);
  const [busyBulk, setBusyBulk] = useState(false);
  const [bulk, setBulk] = useState<BulkRematchStatus | null>(null);

  const { data: summary, reload: reloadSummary } = useApi<AttentionSummary>('/attention/summary', ['attention']);
  const queryUrl = `/attention?limit=${ATTENTION_PAGE_SIZE}&offset=${page * ATTENTION_PAGE_SIZE}${selectedKind !== 'all' ? `&kind=${encodeURIComponent(selectedKind)}` : ''}`;
  const { data, reload } = useApi<AttentionRow[]>(queryUrl, ['attention']);

  // Load initial bulk auto-match state and subscribe to live SSE updates.
  useEffect(() => {
    void api<BulkRematchStatus>('/attention/bulk-status').then(setBulk).catch(() => undefined);
  }, []);

  const onLiveEvent = useCallback((type: string, payload: unknown) => {
    if (type === 'attention-bulk' && payload && typeof payload === 'object') {
      setBulk(payload as BulkRematchStatus);
    }
  }, []);
  useLive(onLiveEvent);

  // Keep selectedKind valid if all items of that kind just resolved.
  useEffect(() => {
    if (selectedKind !== 'all' && summary && !summary.byKind.some((k) => k.kind === selectedKind)) {
      setSelectedKind('all');
      setPage(0);
    }
    setConfirmDismiss(false);
    setConfirmAcceptSuggested(false);
  }, [selectedKind, summary]);

  const activeTotal = selectedKind === 'all'
    ? (summary?.total ?? data?.length ?? 0)
    : (summary?.byKind.find((k) => k.kind === selectedKind)?.count ?? 0);
  const totalPages = Math.max(1, Math.ceil(activeTotal / ATTENTION_PAGE_SIZE));
  useEffect(() => {
    if (page >= totalPages) setPage(Math.max(0, totalPages - 1));
  }, [page, totalPages]);

  const autoMatchableCount = selectedKind === 'metadata-deleted' || selectedKind === 'unmatched-folder'
    ? activeTotal
    : (summary?.byKind.filter((k) => k.canAutoMatch).reduce((acc, k) => acc + k.count, 0) ?? 0);
  const autoMatchKind: 'metadata-deleted' | 'unmatched-folder' | 'all' =
    selectedKind === 'metadata-deleted' || selectedKind === 'unmatched-folder' ? selectedKind : 'all';
  const suggestedCount = (selectedKind === 'all' || selectedKind === 'unmatched-folder') ? (summary?.suggestedCount ?? 0) : 0;

  const acceptAllSuggested = async () => {
    if (suggestedCount > 10 && !confirmAcceptSuggested) {
      setConfirmAcceptSuggested(true);
      return;
    }
    setBusyBulk(true);
    try {
      const res = await api<{ started: boolean; alreadyRunning: boolean; status: BulkRematchStatus }>('/attention/bulk-accept-suggestions', {
        method: 'POST',
      });
      setConfirmAcceptSuggested(false);
      setBulk(res.status);
      toast(res.alreadyRunning ? 'A bulk match task is already running.' : `Accepting ${res.status.total.toLocaleString()} suggested matches in the background…`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyBulk(false);
    }
  };

  const startAutoMatch = async () => {
    setBusyBulk(true);
    try {
      const res = await api<{ started: boolean; alreadyRunning: boolean; status: BulkRematchStatus }>('/attention/bulk-rematch', {
        method: 'POST',
        json: { kind: autoMatchKind, onUnmatched: autoDismissUnmatched ? 'dismiss' : 'keep' },
      });
      setBulk(res.status);
      toast(res.alreadyRunning ? 'Auto-match is already running.' : `Auto-matching ${res.status.total.toLocaleString()} items in the background…`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyBulk(false);
    }
  };

  const stopAutoMatch = async () => {
    try {
      const res = await api<{ status: BulkRematchStatus }>('/attention/bulk-cancel', { method: 'POST' });
      setBulk(res.status);
      toast('Stopping auto-match…');
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const dismissAll = async () => {
    if (activeTotal > 10 && !confirmDismiss) {
      setConfirmDismiss(true);
      return;
    }
    setBusyBulk(true);
    try {
      const res = await api<{ resolved: number }>('/attention/bulk-dismiss', {
        method: 'POST',
        json: selectedKind === 'all' ? {} : { kind: selectedKind },
      });
      setConfirmDismiss(false);
      toast(`Kept ${res.resolved.toLocaleString()} item${res.resolved === 1 ? '' : 's'} as is. Your files were not touched.`);
      reloadSummary();
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusyBulk(false);
    }
  };

  const act = async (a: AttentionRow, i: number) => {
    const action = a.actions[i];
    if (action?.action === 'open' && typeof action.payload?.to === 'string') {
      location.hash = `#${action.payload.to}`;
      return;
    }
    try {
      const r = await api<{ message: string }>(`/attention/${a.id}/actions/${i}`, { method: 'POST' });
      toast(r.message);
      reloadSummary();
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const pct = bulk && bulk.total > 0 ? Math.min(100, Math.round((bulk.processed / bulk.total) * 100)) : 0;

  return (
    <div className="page">
      <div className="page-title-block">
        <span className="page-kicker">Activity · Attention</span>
        <h1 className="page-title">
          Needs attention
          {summary && summary.total > 0 && (
            <span className="muted" style={{ fontSize: '0.55em', fontWeight: 500, marginLeft: '0.5rem' }}>
              ({summary.total.toLocaleString()})
            </span>
          )}
        </h1>
      </div>
      <p className="lede">Things Muse 360 couldn’t settle on its own. Your files are never deleted to fix these.</p>

      {bulk && (bulk.running || (bulk.total > 0 && bulk.finishedAt)) && (
        <div className="panel" style={{ marginBottom: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            <div>
              <strong>
                {bulk.running
                  ? `${bulk.mode === 'accept-suggestions' ? 'Accepting suggested matches' : 'Auto-matching'} ${bulk.processed.toLocaleString()} / ${bulk.total.toLocaleString()} (${pct}%)`
                  : bulk.cancelled
                    ? `${bulk.mode === 'accept-suggestions' ? 'Bulk accept stopped' : 'Auto-match stopped'} (${bulk.processed.toLocaleString()} / ${bulk.total.toLocaleString()})`
                    : `${bulk.mode === 'accept-suggestions' ? 'Suggested matches accepted' : 'Auto-match complete'} (${bulk.processed.toLocaleString()} / ${bulk.total.toLocaleString()})`}
              </strong>
              {bulk.currentTitle && bulk.running && (
                <div className="muted" style={{ fontSize: '0.85rem', marginTop: '0.2rem' }}>{bulk.currentTitle}</div>
              )}
              {bulk.error && <div style={{ color: 'var(--danger, #f87171)', fontSize: '0.85rem', marginTop: '0.2rem' }}>{bulk.error}</div>}
            </div>
            {bulk.running ? (
              <button className="pill pill-glass" onClick={stopAutoMatch}>Stop</button>
            ) : (
              <button className="pill pill-glass" onClick={() => setBulk(null)}>Hide</button>
            )}
          </div>
          <div style={{ height: 6, borderRadius: 999, background: 'rgba(255,255,255,0.1)', overflow: 'hidden', margin: '0.7rem 0' }}>
            <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent, #fff)', transition: 'width 200ms ease' }} />
          </div>
          <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', fontSize: '0.85rem' }} className="muted">
            <span>Matched: <strong style={{ color: 'inherit' }}>{bulk.matched.toLocaleString()}</strong></span>
            {bulk.merged > 0 && <span>Merged duplicates: <strong style={{ color: 'inherit' }}>{bulk.merged.toLocaleString()}</strong></span>}
            <span>Unmatched: <strong style={{ color: 'inherit' }}>{bulk.unmatched.toLocaleString()}</strong></span>
            {bulk.dismissed > 0 && <span>Kept as is: <strong style={{ color: 'inherit' }}>{bulk.dismissed.toLocaleString()}</strong></span>}
            {bulk.failed > 0 && <span>Errors: <strong style={{ color: 'inherit' }}>{bulk.failed.toLocaleString()}</strong></span>}
          </div>
        </div>
      )}

      {summary && summary.total > 0 && (
        <div className="panel" style={{ marginBottom: '1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          {summary.byKind.length > 1 && (
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              <button
                className={selectedKind === 'all' ? 'pill pill-white' : 'pill pill-glass'}
                onClick={() => { setSelectedKind('all'); setPage(0); }}
              >
                All ({summary.total.toLocaleString()})
              </button>
              {summary.byKind.map((g) => (
                <button
                  key={g.kind}
                  className={selectedKind === g.kind ? 'pill pill-white' : 'pill pill-glass'}
                  onClick={() => { setSelectedKind(g.kind); setPage(0); }}
                >
                  {kindLabel(g.kind)} ({g.count.toLocaleString()})
                </button>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
              {autoMatchableCount > 0 && (
                <>
                  <button
                    className="pill pill-white"
                    disabled={busyBulk || Boolean(bulk?.running)}
                    onClick={startAutoMatch}
                  >
                    {bulk?.running && bulk.mode !== 'accept-suggestions'
                      ? `Auto-matching (${pct}%)…`
                      : `Auto-match all (${autoMatchableCount.toLocaleString()})`}
                  </button>
                  {suggestedCount > 0 && (
                    confirmAcceptSuggested ? (
                      <>
                        <button
                          className="pill pill-white"
                          disabled={busyBulk || Boolean(bulk?.running)}
                          onClick={acceptAllSuggested}
                        >
                          Confirm accept {suggestedCount.toLocaleString()} suggestions
                        </button>
                        <button className="pill pill-glass" onClick={() => setConfirmAcceptSuggested(false)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        className="pill pill-glass"
                        disabled={busyBulk || Boolean(bulk?.running)}
                        onClick={acceptAllSuggested}
                      >
                        {bulk?.running && bulk.mode === 'accept-suggestions'
                          ? `Accepting (${pct}%)…`
                          : `Accept all suggested matches (${suggestedCount.toLocaleString()})`}
                      </button>
                    )
                  )}
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.85rem', cursor: 'pointer' }} className="muted">
                    <input
                      type="checkbox"
                      checked={autoDismissUnmatched}
                      disabled={Boolean(bulk?.running)}
                      onChange={(e) => setAutoDismissUnmatched(e.target.checked)}
                    />
                    Keep unmatched as is if TMDB has no replacement
                  </label>
                </>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              {confirmDismiss ? (
                <>
                  <span className="muted" style={{ fontSize: '0.85rem' }}>
                    Clear {activeTotal.toLocaleString()} alert{activeTotal === 1 ? '' : 's'}? (Files stay untouched)
                  </span>
                  <button className="pill pill-white" disabled={busyBulk} onClick={dismissAll}>
                    Confirm keep all as is
                  </button>
                  <button className="pill pill-glass" disabled={busyBulk} onClick={() => setConfirmDismiss(false)}>
                    Cancel
                  </button>
                </>
              ) : (
                <button className="pill pill-glass" disabled={busyBulk || activeTotal === 0} onClick={dismissAll}>
                  Keep all {selectedKind === 'all' ? '' : `${kindLabel(selectedKind).toLowerCase()} `}as is ({activeTotal.toLocaleString()})
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {!data ? <p className="empty">Loading…</p> : !data.length ? (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">All clear. Nothing needs you right now.</p>
        </div>
      ) : (
        <>
          <ul className="issues">
            {data.map((a) => (
              <li key={a.id} className={`issue issue-${a.tone}`}>
                <div>
                  <h2>{a.title}</h2>
                  {a.detail && <p className="muted">{a.detail}</p>}
                </div>
                <div className="issue-actions">
                  {a.actions.map((x, i) => (
                    <button key={x.label} className={i === 0 && x.action !== 'dismiss' ? 'pill pill-white' : 'pill pill-glass'} onClick={() => act(a, i)}>
                      {x.label}
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
          {activeTotal > ATTENTION_PAGE_SIZE && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '1rem', gap: '0.75rem', flexWrap: 'wrap' }}>
              <span className="muted" style={{ fontSize: '0.85rem' }}>
                Showing {(page * ATTENTION_PAGE_SIZE + 1).toLocaleString()}–{Math.min((page + 1) * ATTENTION_PAGE_SIZE, activeTotal).toLocaleString()} of {activeTotal.toLocaleString()}
              </span>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button className="pill pill-glass" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
                  Previous
                </button>
                <button className="pill pill-glass" disabled={page + 1 >= totalPages} onClick={() => setPage((p) => p + 1)}>
                  Next
                </button>
              </div>
            </div>
          )}
        </>
      )}
      <LibraryHealth />
    </div>
  );
}

type Health = {
  unidentified: { id: string; title: string; year: number | null; kind: string; path: string | null }[];
  unmappedFiles: { id: string; path: string; workId: string; title: string }[];
  orphanedEpisodes: { id: string; title: string | null; numbering: { aired?: { season: number; episode: number } }; workId: string; workTitle: string }[];
  missingFolders: { id: string; title: string; path: string }[];
  duplicates: { id: string; title: string; year: number | null; path: string | null; files: number; identified: boolean }[][];
};

function LibraryHealth() {
  const { data, reload } = useApi<Health>('/library/health', ['activity']);
  if (!data) return null;
  const total = data.unidentified.length + data.unmappedFiles.length + data.orphanedEpisodes.length + data.missingFolders.length + data.duplicates.length;
  const keep = async (id: string, others: string[]) => {
    try {
      for (const from of others) await api(`/works/${id}/merge`, { method: 'POST', json: { from } });
      toast('Merged. You can undo this from Activity.');
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const byWork = [...Map.groupBy(data.unmappedFiles, (f) => f.workId).values()];
  return (
    <section className="health" aria-labelledby="health-title">
      <h2 id="health-title">Library health</h2>
      <DuplicateCopies />
      {!total ? <p className="muted">Every title is identified and every file is matched.</p> : (
        <div className="health-grid">
          {data.unidentified.length > 0 && (
            <div className="panel">
              <h3>Not identified ({data.unidentified.length})</h3>
              <p className="muted">Muse 360 can’t fetch details or find episodes for these until they’re matched.</p>
              {data.unidentified.map((w) => (
                <div key={w.id} className="health-item">
                  <Link to="/work/$id" params={{ id: w.id }} className="row-title">{w.title}{w.year ? ` (${w.year})` : ''}</Link>
                  {w.path && <small className="muted">{w.path}</small>}
                  {(w.kind === 'movie' || w.kind === 'series') && <Identify workId={w.id} title={w.title} kind={w.kind} />}
                </div>
              ))}
            </div>
          )}
          {byWork.length > 0 && (
            <div className="panel">
              <h3>Files not matched to an episode ({data.unmappedFiles.length})</h3>
              {byWork.map((files) => (
                <div key={files[0]!.workId} className="health-item">
                  <Link to="/work/$id" params={{ id: files[0]!.workId }} className="row-title">{files[0]!.title}: match {files.length} {files.length === 1 ? 'file' : 'files'}</Link>
                  {files.slice(0, 3).map((f) => <small key={f.id} className="muted">{f.path.split('/').pop()}</small>)}
                </div>
              ))}
            </div>
          )}
          {data.orphanedEpisodes.length > 0 && (
            <div className="panel">
              <h3>Episodes removed upstream ({data.orphanedEpisodes.length})</h3>
              <p className="muted">The metadata source dropped these, but you have the files. They stay; re-match a file if it now belongs to another episode.</p>
              {data.orphanedEpisodes.map((u) => <Link key={u.id} to="/work/$id" params={{ id: u.workId }} className="health-item">{u.workTitle} {u.numbering.aired ? `S${u.numbering.aired.season} E${u.numbering.aired.episode}` : ''} {u.title ?? ''}</Link>)}
            </div>
          )}
          {data.duplicates.length > 0 && (
            <div className="panel">
              <h3>Possible duplicates ({data.duplicates.length})</h3>
              <p className="muted">The same title appears more than once. Keep one and the others’ files, requests and history move to it.</p>
              {data.duplicates.map((group) => (
                <div key={group[0]!.id} className="health-item">
                  <span className="row-title">{group[0]!.title}{group[0]!.year ? ` (${group[0]!.year})` : ''}</span>
                  {group.map((w) => (
                    <div key={w.id} className="dup-row">
                      <small className="muted">{w.path ?? 'No folder'}, {w.files} {w.files === 1 ? 'file' : 'files'}{w.identified ? '' : ', not identified'}</small>
                      <button className="link-btn" onClick={() => keep(w.id, group.filter((o) => o.id !== w.id).map((o) => o.id))}>Keep this one</button>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          {data.missingFolders.length > 0 && (
            <div className="panel">
              <h3>Folders Muse 360 can’t see ({data.missingFolders.length})</h3>
              <p className="muted">A drive may be unplugged or a share disconnected. Nothing is removed while they’re missing.</p>
              {data.missingFolders.map((w) => <div key={w.id} className="health-item"><span className="row-title">{w.title}</span><small className="muted">{w.path}</small></div>)}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

type Copy = { path: string; size: number; quality: string; servers: string[]; inLibrary: boolean };
type DuplicateGroup = { id: string; workId: string; title: string; year: number | null; label: string; keep: Copy; remove: (Copy & { why: string })[] };

const copyLine = (c: Copy) => [c.quality, bytes(c.size), c.servers.length ? `in ${c.servers.join(', ')}` : '', c.inLibrary ? '' : 'not imported by Muse 360'].filter(Boolean).join(' · ');

/** Cleanup: the same movie or episode more than once. The best copy stays; the rest go to the recycle folder. */
function DuplicateCopies() {
  const { data, reload } = useApi<{ groups: DuplicateGroup[]; freeableBytes: number }>('/library/duplicates', ['activity']);
  const admin = canDo(useMe(), 'admin');
  const [busy, setBusy] = useState(false);
  if (!data?.groups.length) return null;
  const extras = data.groups.reduce((n, g) => n + g.remove.length, 0);
  const clean = async (paths?: string[]) => {
    setBusy(true);
    try {
      const r = await api<{ removed: number; freedBytes: number }>('/library/duplicates/clean', { json: paths ? { paths } : {} });
      toast(`Moved ${r.removed} ${r.removed === 1 ? 'copy' : 'copies'} to the recycle folder, freeing ${bytes(r.freedBytes)}. You can undo this from Activity.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
      reload();
    }
  };
  return (
    <div className="panel dupes">
      <div className="dupes-head">
        <div>
          <h3>Duplicate copies ({extras})</h3>
          <p className="muted">{data.groups.length} {data.groups.length === 1 ? 'title or episode has' : 'titles and episodes have'} more than one copy, on disk or in Plex and Jellyfin. Muse 360 keeps the best one by each title’s quality target and moves the others to the recycle folder, so you can undo it.</p>
        </div>
        {admin && <button className="pill pill-white" disabled={busy} onClick={() => clean()}>Clean up all · free {bytes(data.freeableBytes)}</button>}
      </div>
      {data.groups.map((g) => (
        <div key={g.id} className="health-item">
          <Link to="/work/$id" params={{ id: g.workId }} className="row-title">{g.title}{g.year ? ` (${g.year})` : ''}{g.label ? ` · ${g.label}` : ''}</Link>
          <div className="dupe-copy" title={g.keep.path}><span className="keep-tag">Keep</span><span>{g.keep.path.split('/').pop()}</span><small className="muted">{copyLine(g.keep)}</small></div>
          {g.remove.map((c) => (
            <div key={c.path} className="dupe-copy" title={c.path}>
              <span className="remove-tag">Remove</span><span className="muted">{c.path.split('/').pop()}</span>
              <small className="muted">{copyLine(c)}. {c.why}</small>
            </div>
          ))}
          {admin && <button className="link-btn" disabled={busy} onClick={() => clean(g.remove.map((c) => c.path))}>Remove {g.remove.length === 1 ? 'this copy' : `these ${g.remove.length} copies`}</button>}
        </div>
      ))}
    </div>
  );
}

// ---------- Downloads ----------
export type QueueRow = { id: string; workId: string; unitIds: string[]; title: string; release: string; status: string; error: string | null; verdict?: string | null; client: string | null; progress: number; etaSeconds?: number; state?: string; sizeBytes?: number; grabbedAt: string };
type PendingReleaseRow = { id: string; workId: string; title: string; kind: string; year: number | null; wantLabel: string; releaseTitle: string; indexer: string | null; protocol: string | null; sizeBytes: number | null; verdict: string; reason: string; grabAfter: string; createdAt: string };

const waitRemaining = (iso: string) => {
  const mins = Math.ceil((new Date(iso).getTime() - Date.now()) / 60_000);
  if (mins <= 0) return 'Grabbing shortly…';
  return mins >= 60 ? `Grabs in ${Math.floor(mins / 60)}h ${mins % 60}m` : `Grabs in ${mins} min`;
};

export const queueLabel = (q: QueueRow) =>
  q.status === 'failed' ? `Failed: ${q.error ?? 'unknown error'}`
    : q.status === 'imported' ? 'Imported'
    : q.status === 'importing' ? 'Importing…'
    : q.state === 'completed' || q.state === 'seeding' ? 'Finished, ready to import'
    : q.state === 'stalled' ? 'Stalled, waiting for peers'
    : q.state === 'queued' || q.status === 'grabbed' ? 'Waiting to start'
    : `${Math.round(q.progress * 100)}%${q.etaSeconds ? `, ${q.etaSeconds > 3600 ? `${Math.round(q.etaSeconds / 3600)} hr` : `${Math.max(1, Math.round(q.etaSeconds / 60))} min`} left` : ''}`;

export function Queue() {
  const admin = canDo(useMe(), 'admin');
  const { data, reload } = useApi<QueueRow[]>('/queue', ['queue', 'activity']);
  const { data: pending, reload: reloadPending } = useApi<PendingReleaseRow[]>(admin ? '/queue/pending' : null, ['queue', 'activity']);
  const { data: throttle, reload: reloadThrottle } = useApi<{
    enabled: boolean;
    remoteOnly: boolean;
    limitKbps: number;
    limited: boolean;
    desiredLimited?: boolean;
    activeStreams: number;
    clientsUpdated?: number;
    pendingClients?: string[] | number;
  }>(admin ? '/downloads/throttle' : null, ['queue', 'activity']);
  const pendingCount = (p?: string[] | number) => (Array.isArray(p) ? p.length : (p ?? 0));
  const [filter, setFilter] = useState<'all' | 'active' | 'stalled' | 'failed' | 'completed'>('all');
  const [clientFilter, setClientFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [rescueGrabId, setRescueGrabId] = useState<string | null>(null);

  const grabPending = async (p: PendingReleaseRow) => {
    try {
      await api(`/queue/pending/${p.id}/grab`, { method: 'POST' });
      toast(`Grabbed ${p.releaseTitle} immediately.`);
      reloadPending();
      reload();
    } catch (e) { toast((e as Error).message); }
  };
  const cancelPending = async (p: PendingReleaseRow) => {
    try {
      await api(`/queue/pending/${p.id}`, { method: 'DELETE' });
      toast(`Cancelled pending hold for ${p.title}.`);
      reloadPending();
    } catch (e) { toast((e as Error).message); }
  };

  const remove = async (q: QueueRow, blocklist: boolean) => {
    if (!confirm(`Remove ${q.release} from downloads?${blocklist ? ' Muse 360 won’t pick this release again and will look for another.' : ''}`)) return;
    try {
      await api(`/queue/${q.id}?deleteData=true&blocklist=${blocklist}`, { method: 'DELETE' });
      if (blocklist) await api(`/works/${q.workId}/search`, { method: 'POST' });
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const retryOne = async (q: QueueRow) => {
    try {
      await api(`/queue/${q.id}/retry`, { method: 'POST' });
      toast(`Blocklisted failed release and searching for another copy of ${q.title}.`);
      reload();
    } catch (e) { toast((e as Error).message); }
  };
  const retryAllFailed = async () => {
    setBusy(true);
    try {
      const r = await api<{ retried: number; works: number }>('/queue/retry-failed', { method: 'POST' });
      toast(r.retried ? `Retrying ${r.works} ${r.works === 1 ? 'title' : 'titles'} (${r.retried} failed ${r.retried === 1 ? 'release' : 'releases'} blocklisted).` : 'No failed downloads to retry.');
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };
  const clearFailed = async () => {
    setBusy(true);
    try {
      const r = await api<{ cleared: number }>('/queue/failed', { method: 'DELETE' });
      toast(`Cleared ${r.cleared} failed ${r.cleared === 1 ? 'download' : 'downloads'}.`);
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };

  const rows = data ?? [];
  const clients = [...new Set(rows.map((q) => q.client).filter((c): c is string => Boolean(c)))].sort();
  const activeCount = rows.filter((q) => ['grabbed', 'downloading', 'importing'].includes(q.status) && q.state !== 'stalled').length;
  const stalledCount = rows.filter((q) => q.state === 'stalled').length;
  const failedCount = rows.filter((q) => q.status === 'failed').length;
  const shown = rows
    .filter((q) => !clientFilter || q.client === clientFilter)
    .filter((q) => {
      if (filter === 'active') return ['grabbed', 'downloading', 'importing'].includes(q.status) && q.state !== 'stalled';
      if (filter === 'stalled') return q.state === 'stalled';
      if (filter === 'failed') return q.status === 'failed';
      if (filter === 'completed') return q.status === 'imported' || q.state === 'completed' || q.state === 'seeding';
      return true;
    });

  return (
    <div className="page">
      <div className="page-head">
        <div className="page-title-block">
          <span className="page-kicker">Activity · Queue</span>
          <h1 className="page-title">Downloads</h1>
          <p className="lede">What Muse 360 is downloading right now — with why each release was chosen and one-click recovery.</p>
        </div>
        {admin && (
          <div className="toolbar">
            {throttle && (() => {
              const throttlePending = pendingCount(throttle.pendingClients);
              const effectiveLimited = throttle.desiredLimited ?? throttle.limited;
              return (
                <button
                  className={effectiveLimited ? 'pill pill-white pill-sm' : 'pill pill-glass pill-sm'}
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const r = await api<{
                        limited: boolean;
                        desiredLimited?: boolean;
                        clientsUpdated?: number;
                        pendingClients?: string[] | number;
                        limitKbps: number;
                      }>('/downloads/throttle', { method: 'POST', json: { limited: !effectiveLimited } });
                      const pending = pendingCount(r.pendingClients);
                      const updated = r.clientsUpdated ?? 0;
                      const wantLimited = r.desiredLimited ?? r.limited;
                      if (pending > 0 && updated === 0) {
                        toast(`Could not update ${pending} download ${pending === 1 ? 'client' : 'clients'} — will retry automatically.`);
                      } else if (pending > 0 && updated > 0) {
                        toast(`${wantLimited ? 'Slowed' : 'Restored speed on'} ${updated} ${updated === 1 ? 'client' : 'clients'}; ${pending} remaining ${pending === 1 ? 'client' : 'clients'} will retry automatically.`);
                      } else {
                        toast(r.limited ? (r.limitKbps > 0 ? `Slowed downloads to ${r.limitKbps} KB/s.` : 'Slowed downloads.') : 'Restored full download speed.');
                      }
                      reloadThrottle();
                    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
                  }}
                >
                  {throttlePending > 0
                    ? `${effectiveLimited ? 'Throttling' : 'Restoring speed'} (${throttlePending} pending retry) · ${effectiveLimited ? 'Resume full speed' : 'Slow down downloads'}`
                    : throttle.limited
                      ? `Throttled${throttle.limitKbps ? ` (${throttle.limitKbps} KB/s)` : ''} · Resume full speed`
                      : 'Slow down downloads'}
                </button>
              );
            })()}
            {failedCount > 0 && (
              <>
                <button className="pill pill-white pill-sm" disabled={busy} onClick={() => void retryAllFailed()}>Retry all failed ({failedCount})</button>
                <button className="pill pill-glass pill-sm" disabled={busy} onClick={() => void clearFailed()}>Clear failed</button>
              </>
            )}
          </div>
        )}
      </div>
      {admin && rescueGrabId && (
        <QueueRescueDrawer
          key={rescueGrabId}
          grabId={rescueGrabId}
          onClose={() => setRescueGrabId(null)}
          onDone={() => { reload(); reloadPending(); }}
        />
      )}
      {(pending?.length ?? 0) > 0 && (
        <section className="panel" aria-labelledby="pending-heading" style={{ marginBottom: '1rem' }}>
          <div className="toolbar" style={{ marginBottom: '0.5rem' }}>
            <div>
              <h2 id="pending-heading" style={{ margin: 0 }}>Waiting for a better release ({pending!.length})</h2>
              <small className="muted">Held by your Quality Target’s release delay. If a better release arrives first, Muse 360 swaps automatically.</small>
            </div>
          </div>
          <ul className="rows">
            {pending!.map((p) => (
              <li key={p.id} className="row">
                <div className="row-main">
                  <Link to="/work/$id" params={{ id: p.workId }} className="row-title">{p.title}{p.year ? ` (${p.year})` : ''}</Link>
                  <small className="muted row-sub">{p.releaseTitle}{p.indexer ? ` · ${p.indexer}` : ''}{p.sizeBytes ? ` · ${bytes(p.sizeBytes)}` : ''}</small>
                  <small className="s-wanted">{waitRemaining(p.grabAfter)} — {p.reason}</small>
                </div>
                {admin && (
                  <div className="row-actions">
                    <button className="pill pill-white pill-sm" onClick={() => void grabPending(p)}>Grab now</button>
                    <button className="pill pill-glass pill-sm" onClick={() => void cancelPending(p)}>Cancel</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {rows.length > 0 && (
        <div className="toolbar dl-toolbar" style={{ marginBottom: '0.85rem' }}>
          <div className="chips chips-scroll" role="group" aria-label="Filter downloads">
            <button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All ({rows.length})</button>
            <button aria-pressed={filter === 'active'} onClick={() => setFilter('active')}>Active ({activeCount})</button>
            {stalledCount > 0 && <button aria-pressed={filter === 'stalled'} onClick={() => setFilter('stalled')}>Stalled ({stalledCount})</button>}
            {failedCount > 0 && <button aria-pressed={filter === 'failed'} onClick={() => setFilter('failed')}>Failed ({failedCount})</button>}
            <button aria-pressed={filter === 'completed'} onClick={() => setFilter('completed')}>Completed</button>
          </div>
          {clients.length > 1 && (
            <select className="select-pill" aria-label="Download client" value={clientFilter} onChange={(e) => setClientFilter(e.target.value)}>
              <option value="">All clients</option>
              {clients.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
        </div>
      )}
      {!data ? <p className="empty">Loading…</p> : !shown.length ? (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">{rows.length ? 'No downloads match this filter.' : 'Nothing downloading right now. Muse 360 checks your indexers regularly for wanted titles.'}</p>
        </div>
      ) : (
        <ul className="rows">
          {shown.map((q) => (
            <li key={q.id} className="row">
              <div className="row-main">
                <Link to="/work/$id" params={{ id: q.workId }} className="row-title">{q.title}</Link>
                <small className="muted row-sub">{q.release}{q.client ? `, via ${q.client}` : ''}{q.sizeBytes ? `, ${bytes(q.sizeBytes)}` : ''}</small>
                {q.verdict && <small className="muted">Picked: {q.verdict}</small>}
                <div className={q.status === 'failed' || q.state === 'stalled' ? 'meter meter-bad' : 'meter'} role="progressbar" aria-label={`${q.title} progress`} aria-valuenow={Math.round(q.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                  <span style={{ width: `${q.progress * 100}%` }} />
                </div>
                <small className={q.status === 'failed' ? 's-problem' : 'muted'}>{queueLabel(q)}</small>
              </div>
              {['grabbed', 'downloading'].includes(q.status) && (
                <div className="row-actions">
                  {(q.state === 'completed' || q.state === 'seeding') && <button className="pill pill-white" onClick={() => api(`/queue/${q.id}/import`, { method: 'POST' }).then(reload, (e: Error) => toast(e.message))}>Import</button>}
                  {admin && <button className="pill pill-glass" onClick={() => setRescueGrabId(q.id)}>Manual import</button>}
                  <button className="pill pill-glass" onClick={() => remove(q, true)}>Try another release</button>
                  <button className="pill pill-glass" onClick={() => remove(q, false)}>Cancel</button>
                </div>
              )}
              {admin && (q.status === 'failed' || q.status === 'importing') && (
                <div className="row-actions">
                  <button className="pill pill-white pill-sm" onClick={() => setRescueGrabId(q.id)}>Rescue / manual import</button>
                  {q.status === 'failed' && <button className="pill pill-glass pill-sm" onClick={() => void retryOne(q)}>Retry another release</button>}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------- Calendar ----------
type CalRow = { id: string; workId: string; kind?: 'episode' | 'movie' | 'album'; seriesTitle: string; title: string | null; artistName?: string | null; mbid?: string | null; airDate: string; numbering: { aired?: { season: number; episode: number } }; monitored: boolean; hasFile: boolean; downloadedAt: string | null; downloading: boolean; posterPath: string | null };
type CalStatus = 'have' | 'downloading' | 'missing' | 'upcoming' | 'unmonitored';
const CAL_STATUS: Record<CalStatus, string> = { have: 'Downloaded', downloading: 'Downloading', missing: 'Missing', upcoming: 'Upcoming', unmonitored: 'Not monitored' };
// Missing only once the day is over: something airing today hasn't had a chance yet.
const calStatus = (r: CalRow, today: string): CalStatus => r.hasFile ? 'have' : r.downloading ? 'downloading' : !r.monitored ? 'unmonitored' : r.airDate.slice(0, 10) < today ? 'missing' : 'upcoming';
const shortDate = (d: string | Date, opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }) => new Date(typeof d === 'string' && d.length === 10 ? `${d}T12:00` : d).toLocaleDateString(undefined, opts);

function CalItem({ r, today, wide }: { r: CalRow; today: string; wide?: boolean }) {
  const s = calStatus(r, today);
  const isAlbum = r.kind === 'album';
  const ep = isAlbum ? `Album · ${r.title ?? ''}` : r.numbering.aired ? `S${r.numbering.aired.season} E${r.numbering.aired.episode}${r.title ? `, ${r.title}` : ''}` : 'Film release';
  const label = s === 'have' && r.downloadedAt ? `Downloaded ${shortDate(r.downloadedAt)}` : CAL_STATUS[s];
  const poster = r.posterPath ? (r.posterPath.startsWith('http') ? img(r.posterPath) : tmdbImg('w92', r.posterPath)) : null;
  const linkProps = isAlbum && r.mbid
    ? { to: '/music/album/$mbid' as const, params: { mbid: r.mbid } }
    : { to: '/work/$id' as const, params: { id: r.workId } };
  return (
    <Link {...linkProps} className={`cal-item ${s}`} title={`${r.seriesTitle}, ${ep}: ${label}`}>
      {poster && <img src={poster} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
      <span>
        <strong>{r.seriesTitle}</strong>
        <small>{ep}</small>
      </span>
      {wide ? <span className={`cal-status ${s}`}>{label}</span> : s === 'have' && <span className="cal-have" role="img" aria-label={label}>✓</span>}
    </Link>
  );
}

type RadarItem = {
  workId: string | null; tmdbId: string; title: string; year: number | null; posterPath: string | null;
  inLibrary: boolean; monitored: boolean; hasFile: boolean; onWatchlist: boolean;
  theatrical: string | null; digital: string | null; physical: string | null;
  nextDate: string; nextKind: 'theatrical' | 'digital' | 'physical'; daysUntil: number;
};

export function Calendar() {
  const me = useMe();
  const [feed, setFeed] = useState<string>();
  const [feedFilter, setFeedFilter] = useState({ type: '', monitored: false, mine: false });
  const subscribe = async () => {
    if (!confirm('Generate a fresh calendar subscription link? Any previous calendar link will stop working (your personal API key is unaffected).')) return;
    try {
      const { feeds } = await api<{ feeds: { all: string } }>('/calendar/subscribe-key', { method: 'POST' });
      setFeed(absolute(feeds.all).replace(/^http/, 'webcal'));
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const feedUrl = feed && feed + (feedFilter.type ? `&type=${feedFilter.type}` : '') + (feedFilter.monitored ? '&monitored=true' : '') + (feedFilter.mine ? '&mine=true' : '');
  const [view, setView] = useState<'month' | 'list' | 'radar'>(() => {
    const saved = localStorage.getItem('muse.calendarView');
    return saved === 'list' ? 'list' : saved === 'radar' ? 'radar' : 'month';
  });
  const pickView = (v: 'month' | 'list' | 'radar') => { setView(v); localStorage.setItem('muse.calendarView', v); };
  const [mine, setMine] = useState(false);
  const today = localDay();
  const [month, setMonth] = useState(today.slice(0, 7)); // YYYY-MM
  const [type, setType] = useState('');
  const [y, m] = month.split('-').map(Number) as [number, number];
  const lead = new Date(y, m - 1, 1).getDay();
  // Whole weeks around the month. Built from calendar fields, not milliseconds, so daylight saving can't skip a day.
  const days = Array.from({ length: Math.ceil((lead + new Date(y, m, 0).getDate()) / 7) * 7 }, (_, i) => localDay(new Date(y, m - 1, 1 - lead + i)));
  const shift = (n: number) => setMonth(localDay(new Date(y, m - 1 + n, 1)).slice(0, 7));
  const { data } = useApi<CalRow[]>(view === 'radar' ? null : `/calendar?from=${days[0]}&to=${days.at(-1)}${mine ? '&mine=true' : ''}`, ['activity']);
  const { data: radar } = useApi<RadarItem[]>(view === 'radar' ? `/release-radar${mine ? '?mine=true' : ''}` : null, ['activity']);
  const rows = (data ?? []).filter((r) => !type || (type === 'tv' ? Boolean(r.numbering.aired) : type === 'music' ? r.kind === 'album' : r.kind !== 'album' && !r.numbering.aired));
  const byDay = Map.groupBy(rows, (r) => r.airDate.slice(0, 10));
  const inMonth = rows.filter((r) => r.airDate.startsWith(month));
  const counts = Map.groupBy(inMonth, (r) => calStatus(r, today));
  const monthName = shortDate(`${month}-01`, { month: 'long', year: 'numeric' });
  return (
    <div className="page">
      <div className="page-head">
        <div className="page-title-block">
          <span className="page-kicker">Schedule · Upcoming</span>
          <h1 className="page-title">{view === 'radar' ? 'Release radar' : 'Calendar'}</h1>
        </div>
        <div className="chips chips-scroll cal-head-chips">
          <div className="chips" role="group" aria-label="View">
            <button aria-pressed={view === 'month'} onClick={() => pickView('month')}>Month</button>
            <button aria-pressed={view === 'list'} onClick={() => pickView('list')}>List</button>
            <button aria-pressed={view === 'radar'} onClick={() => pickView('radar')}>Release radar</button>
          </div>
          {me && <button aria-pressed={mine} onClick={() => setMine((v) => !v)}>My watchlist &amp; shows</button>}
          {me && <button onClick={subscribe}>Add to my calendar app</button>}
        </div>
      </div>
      {feedUrl && (
        <div className="callout">
          <p>Open this link on your phone or computer, or paste it into your calendar app’s “subscribe” option:</p>
          <div className="toolbar">
            <label className="select-label">Show
              <select value={feedFilter.type} onChange={(e) => setFeedFilter({ ...feedFilter, type: e.target.value })}>
                <option value="">All media</option><option value="tv">TV only</option><option value="movie">Movies only</option><option value="music">Music only</option>
              </select>
            </label>
            <label className="switch"><input type="checkbox" checked={feedFilter.monitored} onChange={(e) => setFeedFilter({ ...feedFilter, monitored: e.target.checked })} /> <span>Only what Muse 360 will download</span></label>
            <label className="switch"><input type="checkbox" checked={feedFilter.mine} onChange={(e) => setFeedFilter({ ...feedFilter, mine: e.target.checked })} /> <span>Only my watchlist &amp; watched shows</span></label>
          </div>
          <a className="copy" href={feedUrl}>{feedUrl}</a>
        </div>
      )}
      {view === 'radar' ? (
        <ReleaseRadarList items={radar} />
      ) : (
      <>
      <div className="filters cal-toolbar">
        <div className="chips">
          <button onClick={() => shift(-1)} aria-label="Previous month">‹</button>
          <button onClick={() => setMonth(today.slice(0, 7))} aria-pressed={month === today.slice(0, 7)}>Today</button>
          <button onClick={() => shift(1)} aria-label="Next month">›</button>
        </div>
        <div className="cal-month-pick">
          <h2 className="cal-month" aria-live="polite">{monthName}</h2>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="18" rx="3" />
            <path d="M16 2v4M8 2v4M3 10h18" />
          </svg>
          <input type="month" aria-label="Go to month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch {} }} />
        </div>
        <select aria-label="Show" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All media</option><option value="tv">TV</option><option value="movie">Movies</option><option value="music">Music</option>
        </select>
        <ul className="cal-legend" aria-label={`${monthName} at a glance`}>
          {(Object.keys(CAL_STATUS) as CalStatus[]).filter((k) => counts.has(k)).map((k) => <li key={k} className={k}>{counts.get(k)!.length} {CAL_STATUS[k].toLowerCase()}</li>)}
        </ul>
      </div>
      {view === 'month' ? (
        <ol className="cal-grid" aria-label={`Releases in ${monthName}`} aria-busy={!data}>
          {days.slice(0, 7).map((d) => <li key={`h${d}`} className="cal-weekday" aria-hidden="true">{shortDate(d, { weekday: 'short' })}</li>)}
          {days.map((d) => (
            <li key={d} className={['day', d === today && 'today', d < today && 'past', !d.startsWith(month) && 'out'].filter(Boolean).join(' ')}>
              <span className="day-date">{shortDate(d, { weekday: 'short', day: 'numeric', month: d.endsWith('-01') || d === days[0] ? 'short' : undefined })}</span>
              {(byDay.get(d) ?? []).map((r) => <CalItem key={r.id} r={r} today={today} />)}
            </li>
          ))}
        </ol>
      ) : !inMonth.length ? (
        <p className="empty">{data ? `Nothing aired or released in ${monthName}.` : ''}</p>
      ) : (
        <div className="cal-list">
          {days.filter((d) => d.startsWith(month) && byDay.has(d)).map((d) => (
            <section key={d} className={d === today ? 'today' : d < today ? 'past' : undefined}>
              <h3>{shortDate(d, { weekday: 'long', month: 'long', day: 'numeric' })}{d === today && <span className="cal-today">Today</span>}</h3>
              <div>{byDay.get(d)!.map((r) => <CalItem key={r.id} r={r} today={today} wide />)}</div>
            </section>
          ))}
        </div>
      )}
      </>
      )}
    </div>
  );
}

function ReleaseRadarList({ items }: { items?: RadarItem[] }) {
  if (!items) return <p className="empty">Loading release dates…</p>;
  if (!items.length) {
    return (
      <div className="empty-card">
        <LogoMark size={28} />
        <p className="empty">No upcoming theatrical, digital, or Blu-ray releases in the next 4 months. Add movies to your library or watchlist to track them here.</p>
      </div>
    );
  }
  const countdown = (d: number) => (d === 0 ? 'Out today' : d === 1 ? 'Tomorrow' : d > 1 ? `In ${d} days` : `${Math.abs(d)}d ago`);
  return (
    <ul className="rows">
      {items.map((r) => (
        <li key={r.tmdbId} className="row">
          {r.posterPath ? <img className="row-poster" src={tmdbImg('w154', r.posterPath)} alt="" loading="lazy" /> : <span className="row-poster" />}
          <div className="row-main">
            <Link to="/title/$id" params={{ id: `movie-${r.tmdbId}` }} className="row-title">{r.title}{r.year ? ` (${r.year})` : ''}</Link>
            <div className="now-tags" style={{ marginTop: '0.25rem' }}>
              {r.theatrical && <span className="now-tag">In theaters · {shortDate(r.theatrical, { month: 'short', day: 'numeric' })}</span>}
              {r.digital && <span className="now-tag now-tag-ok">Digital · {shortDate(r.digital, { month: 'short', day: 'numeric' })}</span>}
              {r.physical && <span className="now-tag">Blu-ray · {shortDate(r.physical, { month: 'short', day: 'numeric' })}</span>}
              {r.onWatchlist && <span className="now-tag">Watchlist</span>}
              {r.hasFile && <span className="now-tag now-tag-ok">In library</span>}
            </div>
          </div>
          <span className={`now-tag ${r.daysUntil <= 0 ? 'now-tag-ok' : 'now-tag-warn'}`}>{countdown(r.daysUntil)}</span>
        </li>
      ))}
    </ul>
  );
}
