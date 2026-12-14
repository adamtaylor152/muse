// Wanted (what's missing, what could be better) with bulk search, the blocklist, and importing files from any folder.
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ago, api, bytes, useApi } from './api.ts';
import { img, tmdbImg } from './data.ts';
import { toast, type IndexEntry } from './library.ts';
import { LogoMark } from './logo.tsx';

// ---------- Wanted ----------
type WantedRow = { workId: string; title: string; year: number | null; kind: string; posterPath: string | null; count: number; labels: string[]; lastSearchAt: string | null; notOutUntil: string | null; downloading: number };
type Bulk = { batch: string; total: number; done: number; left: number; running: boolean; label: string; startedAt: string } | null;

const PAGE = 50;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** A bulk search's progress, with a stop button. Shown on Wanted while one runs. */
function BulkProgress() {
  const { data, reload } = useApi<Bulk>('/search/bulk', ['activity']);
  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (!data?.running) return;
    const t = setInterval(reload, 4000);
    return () => clearInterval(t);
  }, [data?.running, reload]);
  if (!data?.running) return null;
  const stop = async () => {
    setStopping(true);
    try {
      const r = await api<{ stopped: number }>('/search/bulk', { method: 'DELETE' });
      toast(`Stopped. ${plural(r.stopped, 'title')} won’t be searched.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setStopping(false);
    }
  };
  const pct = data.total ? data.done / data.total : 0;
  return (
    <div className="callout bulk" role="status">
      <div className="toolbar">
        <strong>Searching {data.label}: {data.done.toLocaleString()} of {data.total.toLocaleString()} done</strong>
        <button className="pill pill-glass" disabled={stopping} onClick={() => void stop()}>{stopping ? 'Stopping…' : 'Stop'}</button>
      </div>
      <div className="meter" role="progressbar" aria-label="Bulk search progress" aria-valuenow={Math.round(pct * 100)} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${pct * 100}%` }} /></div>
      <small className="muted">A few seconds between titles, so your indexers don’t limit you. Results show up in Activity.</small>
    </div>
  );
}

export function Wanted() {
  const [tab, setTab] = useState<'missing' | 'upgrades' | 'audit'>('missing');
  const [type, setType] = useState<'all' | 'movie' | 'tv' | 'music'>('all');
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const [offset, setOffset] = useState(0);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => { const t = setTimeout(() => setTerm(q.trim()), 250); return () => clearTimeout(t); }, [q]);
  useEffect(() => { setOffset(0); setPicked(new Set()); }, [tab, type, term]);
  const qs = `tab=${tab === 'audit' ? 'upgrades' : tab}&type=${type}&limit=${PAGE}&offset=${offset}${term ? `&q=${encodeURIComponent(term)}` : ''}`;
  const { data, reload } = useApi<{ total: number; items: number; rows: WantedRow[] }>(tab === 'audit' ? null : `/wanted?${qs}`, ['activity']);
  const [bulkKey, setBulkKey] = useState(0);

  const search = async (body: object, what: string) => {
    try {
      await api('/search/bulk', { json: body });
      toast(`Searching ${what}.`);
      setPicked(new Set());
      setBulkKey((k) => k + 1);
      reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const searchable = data?.rows.filter((r) => !r.notOutUntil) ?? [];
  const allPicked = searchable.length > 0 && searchable.every((r) => picked.has(r.workId));
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title-block">
            <h1 className="page-title">{tab === 'audit' ? 'Quality audit' : 'Wanted'}</h1>
          </div>
          <p className="lede">
            {tab === 'missing' ? 'Titles and episodes you don’t have yet.'
              : tab === 'upgrades' ? 'Files below the quality goal you set. Muse 360 keeps looking for better ones until they reach it.'
                : 'A full health check of your library: files below your Quality Target, 4K files missing clean SRT subtitles, duplicates, and unidentified titles.'}
          </p>
        </div>
        <div className="chips" role="tablist" aria-label="Show">
          <button role="tab" aria-selected={tab === 'missing'} onClick={() => setTab('missing')}>Missing</button>
          <button role="tab" aria-selected={tab === 'upgrades'} onClick={() => setTab('upgrades')}>Could be better</button>
          <button role="tab" aria-selected={tab === 'audit'} onClick={() => setTab('audit')}>Quality audit</button>
        </div>
      </div>
      <BulkProgress key={bulkKey} />
      {tab === 'audit' ? <QualityAudit onUpgradeAll={() => void search({ tab: 'upgrades' }, 'everything below your quality target')} /> : (
      <>
      <div className="toolbar wanted-tools">
        <div className="chips" role="group" aria-label="Kind">
          {([['all', 'Everything'], ['movie', 'Movies'], ['tv', 'TV'], ['music', 'Music']] as const).map(([id, label]) => <button key={id} aria-pressed={type === id} onClick={() => setType(id)}>{label}</button>)}
        </div>
        <label className="select-label grow">
          <span className="sr-only">Filter by title</span>
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by title" />
        </label>
        {picked.size > 0
          ? <button className="pill pill-white" onClick={() => search({ workIds: [...picked] }, plural(picked.size, 'title'))}>Search {plural(picked.size, 'title')}</button>
          : data && data.total > 0 && <button className="pill pill-white" onClick={() => confirm(`Search all ${plural(data.total, 'title')}? Muse 360 spaces the searches out so your indexers don’t limit you.`) && search({ tab, type, q: term || undefined }, `all ${plural(data.total, 'title')}`)}>Search all {data.total.toLocaleString()}</button>}
      </div>
      {!data ? <p className="empty">Loading…</p> : !data.rows.length ? (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">{term ? `Nothing here matches “${term}”.` : tab === 'missing' ? 'Nothing missing. Every monitored title and aired episode is in your library.' : 'Everything has reached your quality goal.'}</p>
        </div>
      ) : (
        <>
          <p className="muted">{plural(data.total, 'title')}{tab === 'missing' ? '' : `, ${plural(data.items, 'file')} to improve`}. Newest first.
            {' '}<label className="pick-all"><input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(searchable.map((r) => r.workId)))} /> Pick everything on this page</label>
          </p>
          <table className="data data-page">
            <thead><tr><th><span className="sr-only">Pick</span></th><th>Title</th><th className="col-extra">Type</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
            {data.rows.map((r) => (
              <tr key={r.workId} className={picked.has(r.workId) ? 'picked' : undefined}>
                <td><input type="checkbox" aria-label={`Pick ${r.title}`} checked={picked.has(r.workId)} disabled={Boolean(r.notOutUntil)} onChange={() => toggle(r.workId)} /></td>
                <td className="col-main">
                  <span className="cell-title">
                    {r.posterPath ? <img src={r.posterPath.startsWith('http') ? img(r.posterPath) : tmdbImg('w92', r.posterPath)} alt="" loading="lazy" /> : <span className="thumb" aria-hidden="true" />}
                    <span>
                      <Link to="/work/$id" params={{ id: r.workId }}>{r.title}{r.year ? ` (${r.year})` : ''}</Link>
                      {(r.kind === 'series' || tab === 'upgrades') && (
                        <span className="cell-sub">
                          {r.kind === 'series'
                            ? `${plural(r.count, 'episode')}${tab === 'missing' && r.count > r.labels.length ? ', latest' : ''}: ${r.labels.join(', ')}${r.count > r.labels.length ? '…' : ''}`
                            : `You have ${r.labels[0]}`}
                        </span>
                      )}
                    </span>
                  </span>
                </td>
                <td className="col-fit col-extra">{r.kind === 'series' ? 'TV' : r.kind === 'album' ? 'Album' : 'Movie'}</td>
                <td className={`nowrap ${r.notOutUntil ? 's-wanted' : r.downloading ? 's-available' : 'muted'}`}>
                    {r.downloading ? (r.kind === 'series' && tab === 'missing' ? (r.downloading >= r.count ? 'Downloading all of them now' : `Downloading ${r.downloading} of them now`) : 'Downloading now')
                      : r.notOutUntil === 'unknown' ? 'No release date yet: Muse 360 starts looking once there is one.'
                      : r.notOutUntil ? `Not out yet. Muse 360 starts looking on ${new Date(r.notOutUntil).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}.`
                      : r.lastSearchAt ? `Last searched ${ago(r.lastSearchAt)}` : 'Not searched yet'}
                </td>
                <td className="col-actions">
                  {r.downloading > 0 && r.downloading >= r.count ? <Link to="/downloads" className="pill pill-glass">See download</Link>
                    : !r.notOutUntil && <button className="pill pill-glass" onClick={() => search({ workIds: [r.workId] }, r.title)}>Search</button>}
                </td>
              </tr>
            ))}
            </tbody>
          </table>
          {data.total > PAGE && (
            <div className="toolbar pager">
              <button className="pill pill-glass" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</button>
              <span className="muted">{offset + 1}–{Math.min(offset + PAGE, data.total)} of {data.total.toLocaleString()}</span>
              <button className="pill pill-glass" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>Next</button>
            </div>
          )}
        </>
      )}
      </>
      )}
    </div>
  );
}

type AuditRes = {
  summary: { belowTarget: number; missingSrt4k: number; duplicates: number; unidentified: number; totalReclaimableBytes: number; subtitlesConfigured: boolean; primarySubtitleLanguage: string };
  belowTarget: { workId: string; title: string; year: number | null; kind: string; count: number; labels?: string[] }[];
  missingSrt4k: { fileId: string; workId: string; title: string; year: number | null; path: string; size: number }[];
  duplicates: { workId: string; title: string; year: number | null; files: number; reclaimableBytes: number }[];
  unidentified: { workId: string; title: string; year: number | null; path: string | null }[];
};

function QualityAudit({ onUpgradeAll }: { onUpgradeAll: () => void }) {
  const { data, reload } = useApi<AuditRes>('/audit', ['activity']);
  const [syncingSubs, setSyncingSubs] = useState(false);

  const fetchSubs = async () => {
    setSyncingSubs(true);
    try {
      const r = await api<{ scanned: number; downloaded: number }>('/subtitles/sync', { json: {} });
      toast(`Scanned ${r.scanned} files and downloaded ${r.downloaded} SRT ${r.downloaded === 1 ? 'subtitle' : 'subtitles'}.`);
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSyncingSubs(false);
    }
  };

  if (!data) return <p className="empty">Auditing your library…</p>;
  const { summary: s } = data;
  return (
    <div className="form">
      <div className="health-metrics">
        <div><small className="muted">Below Quality Target</small><strong>{s.belowTarget}</strong></div>
        <div><small className="muted">4K missing {s.primarySubtitleLanguage.toUpperCase()} SRT</small><strong>{s.missingSrt4k}</strong></div>
        <div><small className="muted">Duplicate titles</small><strong>{s.duplicates}{s.totalReclaimableBytes > 0 ? ` (${bytes(s.totalReclaimableBytes)})` : ''}</strong></div>
        <div><small className="muted">Unidentified titles</small><strong>{s.unidentified}</strong></div>
      </div>

      {data.belowTarget.length > 0 && (
        <section className="panel">
          <div className="panel-head">
            <h2>Below Quality Target ({s.belowTarget})</h2>
            <div className="toolbar">
              <button className="pill pill-white pill-sm" onClick={onUpgradeAll}>Upgrade all {s.belowTarget}</button>
            </div>
          </div>
          <ul className="rows">
            {data.belowTarget.slice(0, 12).map((r) => (
              <li key={r.workId} className="row">
                <div className="row-main">
                  <Link to="/work/$id" params={{ id: r.workId }} className="row-title">{r.title}{r.year ? ` (${r.year})` : ''}</Link>
                  <small className="muted">{r.labels?.join(' · ') || `${r.count} files below target`}</small>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.missingSrt4k.length > 0 && (
        <section className="panel">
          <div className="panel-head">
            <h2>4K files without {s.primarySubtitleLanguage.toUpperCase()} SRT sidecar ({s.missingSrt4k})</h2>
            <p className="muted">4K files playing with image-based subtitles force a video transcode. Adding an SRT lets Plex and Jellyfin direct play.</p>
            <div className="toolbar">
              <button className="pill pill-brand pill-sm" disabled={syncingSubs || !s.subtitlesConfigured} onClick={() => void fetchSubs()}>
                {syncingSubs ? 'Fetching SRTs…' : s.subtitlesConfigured ? 'Fetch missing SRTs now' : 'Configure OpenSubtitles key in Settings'}
              </button>
            </div>
          </div>
          <ul className="rows">
            {data.missingSrt4k.slice(0, 12).map((f) => (
              <li key={f.fileId} className="row">
                <div className="row-main">
                  <Link to="/work/$id" params={{ id: f.workId }} className="row-title">{f.title}{f.year ? ` (${f.year})` : ''}</Link>
                  <small className="muted">{f.path.split('/').pop()} · {bytes(f.size)}</small>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.duplicates.length > 0 && (
        <section className="panel">
          <div className="panel-head">
            <h2>Duplicate files ({s.duplicates})</h2>
            <Link to="/attention" className="pill pill-glass pill-sm">Clean up in Needs attention</Link>
          </div>
          <ul className="rows">
            {data.duplicates.slice(0, 10).map((d) => (
              <li key={d.workId} className="row">
                <div className="row-main">
                  <Link to="/work/$id" params={{ id: d.workId }} className="row-title">{d.title}{d.year ? ` (${d.year})` : ''}</Link>
                  <small className="muted">{d.files} files · {bytes(d.reclaimableBytes)} reclaimable</small>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {s.belowTarget === 0 && s.missingSrt4k === 0 && s.duplicates === 0 && s.unidentified === 0 && (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">Your library passed every quality and media check.</p>
        </div>
      )}
    </div>
  );
}

// ---------- Blocklist ----------
type Blocked = { id: number; workId: string | null; workTitle: string | null; release: string; reason: string; createdAt: string };
const BLOCKLIST_PAGE = 100;

export function Blocklist() {
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => { const t = setTimeout(() => { setTerm(q.trim()); setOffset(0); }, 250); return () => clearTimeout(t); }, [q]);
  const qs = `limit=${BLOCKLIST_PAGE}&offset=${offset}${term ? `&q=${encodeURIComponent(term)}` : ''}`;
  const { data, error, reload } = useApi<{ total: number; rows: Blocked[] }>(`/blocklist?${qs}`, ['activity', 'downloads', 'queue']);
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());

  useEffect(() => { setPicked(new Set()); }, [term, offset]);

  const remove = async (body: { ids?: number[]; all?: boolean; search?: boolean }) => {
    setBusy(true);
    try {
      const r = await api<{ removed: number }>('/blocklist/remove', { json: body });
      toast(`${plural(r.removed, 'release')} unblocked.${body.search ? ' Searching indexers now.' : ''}`);
      setPicked(new Set());
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const rows = data?.rows ?? [];
  const allPicked = rows.length > 0 && rows.every((r) => picked.has(r.id));
  const toggleAll = () => setPicked(allPicked ? new Set() : new Set(rows.map((r) => r.id)));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title-block">
            <h1 className="page-title">Blocklist</h1>
          </div>
          <p className="lede">Releases Muse 360 won’t download again, because they failed or you turned them down. Unblock a release to allow it again.</p>
        </div>
        {data && data.total > 0 && (
          <button className="pill pill-glass" disabled={busy} onClick={() => confirm(`Clear all ${plural(data.total, 'release')} from the blocklist?`) && void remove({ all: true, search: false })}>
            Clear blocklist ({data.total.toLocaleString()})
          </button>
        )}
      </div>
      {error && <p className="s-problem">{error}</p>}
      <div className="toolbar">
        <label className="select-label grow"><span className="sr-only">Filter</span><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by title or release" /></label>
        {picked.size > 0 && (
          <>
            <button className="pill pill-white pill-sm" disabled={busy} onClick={() => void remove({ ids: [...picked], search: true })}>Unblock {picked.size} &amp; search</button>
            <button className="pill pill-glass pill-sm" disabled={busy} onClick={() => void remove({ ids: [...picked], search: false })}>Unblock {picked.size}</button>
          </>
        )}
      </div>
      {!data ? <p className="empty">Loading…</p> : !rows.length ? (
        <div className="empty-card">
          <LogoMark size={28} />
          <p className="empty">{term ? `Nothing matches “${term}”.` : 'Nothing is blocked. When a download fails, its release lands here so Muse 360 tries a different one.'}</p>
        </div>
      ) : (
        <>
          <table className="data data-page">
            <thead>
              <tr>
                <th><input type="checkbox" aria-label="Select all on this page" checked={allPicked} onChange={toggleAll} /></th>
                <th>Title and release</th>
                <th>Why</th>
                <th className="num">Blocked</th>
                <th><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
            {rows.map((b) => (
              <tr key={b.id} className={picked.has(b.id) ? 'picked' : undefined}>
                <td><input type="checkbox" aria-label={`Pick ${b.release}`} checked={picked.has(b.id)} onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(b.id)) n.delete(b.id); else n.add(b.id); return n; })} /></td>
                <td className="col-main">
                  {b.workId ? <Link to="/work/$id" params={{ id: b.workId }}>{b.workTitle}</Link> : b.workTitle ?? 'Removed title'}
                  <span className="cell-sub release-title">{b.release}</span>
                </td>
                <td className="reason-cell muted">{b.reason}</td>
                <td className="col-fit num"><time dateTime={b.createdAt} title={new Date(b.createdAt).toLocaleString()}>{ago(b.createdAt)}</time></td>
                <td className="col-actions">
                  <div className="row-actions">
                    <button className="pill pill-glass pill-sm" disabled={busy} onClick={() => void remove({ ids: [b.id], search: false })}>Unblock</button>
                    {b.workId && <button className="pill pill-white pill-sm" disabled={busy} onClick={() => void remove({ ids: [b.id], search: true })}>Unblock &amp; search</button>}
                  </div>
                </td>
              </tr>
            ))}
            </tbody>
          </table>
          {data.total > BLOCKLIST_PAGE && (
            <div className="toolbar pager">
              <button className="pill pill-glass" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - BLOCKLIST_PAGE))}>Previous</button>
              <span className="muted">{offset + 1}–{Math.min(offset + BLOCKLIST_PAGE, data.total)} of {data.total.toLocaleString()}</span>
              <button className="pill pill-glass" disabled={offset + BLOCKLIST_PAGE >= data.total} onClick={() => setOffset(offset + BLOCKLIST_PAGE)}>Next</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ---------- Import files from a folder ----------
type Proposal = {
  path: string; size: number; mediaKind?: 'video' | 'audio'; quality: string; existingQuality?: string | null; downgradeWarning?: string | null;
  inLibrary: boolean; confidence: 'high' | 'low' | 'none'; reason: string;
  match: { workId: string; title: string; year: number | null; kind: string; season?: number; episodes?: number[]; label: string } | null;
};
type Choice = { on: boolean; workId?: string; title?: string; kind?: string; season?: number; episodes?: string };

const CONFIDENCE = { high: ['Sure', 's-available'], low: ['Check this', 's-wanted'], none: ['No match', 's-problem'] } as const;

/** Type to find a movie, TV show, or music album in your library. */
function TitlePicker({ value, onPick }: { value?: string; onPick: (e: IndexEntry) => void }) {
  const [q, setQ] = useState(value ?? '');
  const [hits, setHits] = useState<IndexEntry[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (blurTimer.current) clearTimeout(blurTimer.current); }, []);
  useEffect(() => setQ(value ?? ''), [value]);
  useEffect(() => {
    if (!open || q.trim().length < 2) {
      setHits([]);
      setActive(0);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      void api<IndexEntry[]>(`/library/search?q=${encodeURIComponent(q.trim())}&limit=8`, { signal: ctrl.signal })
        .then((l) => {
          if (ctrl.signal.aborted) return;
          setHits(l.filter((e) => e.kind !== 'artist'));
          setActive(0);
        }, (e: Error) => {
          if (!ctrl.signal.aborted && e.name !== 'AbortError') setHits([]);
        });
    }, 200);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [q, open]);
  const choose = (h: IndexEntry) => {
    onPick(h);
    setQ(`${h.title}${h.year ? ` (${h.year})` : ''}`);
    setOpen(false);
  };
  return (
    <div className="picker">
      <input
        value={q}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open && hits.length > 0}
        aria-controls={listId}
        aria-activedescendant={open && hits[active] ? `${listId}-${active}` : undefined}
        aria-label="Title"
        placeholder="Pick a title or album"
        onFocus={() => {
          if (blurTimer.current) clearTimeout(blurTimer.current);
          setOpen(true);
        }}
        onBlur={() => {
          if (blurTimer.current) clearTimeout(blurTimer.current);
          blurTimer.current = setTimeout(() => setOpen(false), 150);
        }}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onKeyDown={(e) => {
          if (!open || !hits.length) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(i + 1, hits.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
          else if (e.key === 'Enter' && hits[active]) { e.preventDefault(); choose(hits[active]!); }
          else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
        }}
      />
      {open && hits.length > 0 && (
        <ul id={listId} role="listbox">
          {hits.map((h, idx) => (
            <li
              key={h.id}
              id={`${listId}-${idx}`}
              role="option"
              aria-selected={idx === active}
              onMouseEnter={() => setActive(idx)}
              onMouseDown={(e) => { e.preventDefault(); choose(h); }}
            >
              {h.title}{h.year ? ` (${h.year})` : ''} <small className="muted">{h.type === 'tv' ? 'TV' : h.type === 'music' ? 'Album' : 'Movie'}</small>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ImportFiles() {
  const { data: quickRoots } = useApi<{ path: string; label: string }[]>('/import-files/roots');
  const [path, setPath] = useState(() => {
    try { return localStorage.getItem('muse.importPath') ?? ''; } catch { return ''; }
  });
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<{ files: Proposal[]; truncated: boolean }>();
  const [choices, setChoices] = useState<Choice[]>([]);
  const [mode, setMode] = useState<'keep' | 'move'>('keep');
  const [kindFilter, setKindFilter] = useState<'all' | 'video' | 'audio'>('all');

  const scan = async (e?: FormEvent, overridePath?: string) => {
    e?.preventDefault();
    const target = (overridePath ?? path).trim();
    if (!target) return;
    setBusy(true);
    setError(undefined);
    try {
      const r = await api<{ files: Proposal[]; truncated: boolean }>('/import-files/scan', { json: { path: target } });
      try { localStorage.setItem('muse.importPath', target); } catch { /* ignore storage restrictions */ }
      setResult(r);
      setKindFilter('all');
      setChoices(r.files.map((f) => ({
        on: Boolean(f.match) && f.confidence === 'high' && !f.inLibrary && !f.downgradeWarning,
        workId: f.match?.workId, title: f.match ? `${f.match.title}${f.match.year ? ` (${f.match.year})` : ''}` : undefined, kind: f.match?.kind,
        season: f.match?.season, episodes: f.match?.episodes?.join(', '),
      })));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const set = (i: number, patch: Partial<Choice>) => setChoices((c) => c.map((x, n) => (n === i ? { ...x, ...patch } : x)));
  const ready = result
    ? choices.map((c, i) => ({ c, f: result.files[i] })).filter((x): x is { c: Choice; f: Proposal } => Boolean(x.c.on && x.c.workId && x.f))
    : [];
  const go = async () => {
    const items = ready.map(({ c, f }) => {
      const eps = (c.episodes ?? '').split(/[\s,]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 0);
      return { path: f.path, workId: c.workId!, ...(c.kind === 'series' && eps.length ? { season: c.season ?? 1, episodes: eps } : {}) };
    });
    setImporting(true);
    try {
      await api('/import-files', { json: { mode, items } });
      toast(`${mode === 'move' ? 'Moving' : 'Importing'} ${plural(items.length, 'file')}. Progress shows in Activity.`);
      setResult(undefined);
      setChoices([]);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setImporting(false);
    }
  };
  const allOn = choices.length > 0 && choices.every((c, i) => c.on || !c.workId || result?.files[i]?.inLibrary);
  const hasBothKinds = Boolean(result?.files.some((f) => f.mediaKind === 'audio') && result?.files.some((f) => f.mediaKind !== 'audio'));

  return (
    <div className="page">
      <div className="page-title-block">
        <h1 className="page-title">Import files</h1>
      </div>
      <p className="lede">Bring in movies, TV episodes, or music albums you already have from any folder Muse 360 can see. Muse 360 flags potential downgrades and maps tracks automatically.</p>
      {quickRoots && quickRoots.length > 0 && (
        <div className="chips" role="group" aria-label="Quick-pick folders" style={{ marginBottom: '0.6rem' }}>
          {quickRoots.map((r) => (
            <button key={r.path} type="button" onClick={() => { setPath(r.path); void scan(undefined, r.path); }}>{r.label}</button>
          ))}
        </div>
      )}
      <form className="inline-form" onSubmit={scan}>
        <label className="field grow">Folder
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/downloads/finished" required pattern="/.*" title="A full path, starting with /" />
        </label>
        <button className="pill pill-white" disabled={busy} aria-busy={busy}>{busy ? 'Looking…' : 'Look in this folder'}</button>
      </form>
      {error && <p className="form-error" role="alert">{error}</p>}
      {result && (
        !result.files.length ? <p className="empty">No video or audio files in that folder.</p> : (
          <>
            <div className="toolbar" style={{ marginTop: '0.6rem' }}>
              <p className="muted">{plural(result.files.length, 'media file')}{result.truncated ? ' (the first 1,000; import these, then look again)' : ''}.
                {' '}<label className="pick-all"><input type="checkbox" checked={allOn} onChange={() => setChoices((c) => c.map((x, i) => ({ ...x, on: !allOn && Boolean(x.workId) && !result.files[i]!.inLibrary })))} /> Pick every matched file</label>
              </p>
              {hasBothKinds && (
                <div className="chips" role="group" aria-label="Media kind">
                  <button aria-pressed={kindFilter === 'all'} onClick={() => setKindFilter('all')}>All</button>
                  <button aria-pressed={kindFilter === 'video'} onClick={() => setKindFilter('video')}>Video</button>
                  <button aria-pressed={kindFilter === 'audio'} onClick={() => setKindFilter('audio')}>Music</button>
                </div>
              )}
            </div>
            <div className="table-wrap">
              <table className="data import-table">
                <thead><tr><th scope="col"><span className="sr-only">Import</span></th><th scope="col">File</th><th scope="col">Title / Album</th><th scope="col">Episodes</th><th scope="col">Match</th></tr></thead>
                <tbody>
                  {result.files.map((f, i) => {
                    if (kindFilter === 'audio' && f.mediaKind !== 'audio') return null;
                    if (kindFilter === 'video' && f.mediaKind === 'audio') return null;
                    const c = choices[i]!;
                    const [word, cls] = f.inLibrary ? ['Already in your library', 'muted'] as const : CONFIDENCE[c.workId && !f.match ? 'high' : f.confidence];
                    return (
                      <tr key={f.path} className={c.on ? '' : 'off'}>
                        <td><input type="checkbox" aria-label={`Import ${f.path.split('/').pop()}`} checked={c.on} disabled={!c.workId || f.inLibrary} onChange={(e) => set(i, { on: e.target.checked })} /></td>
                        <td><div className="file-cell"><span className="release-title">{f.path.split('/').pop()}</span><small className="muted">{[f.mediaKind === 'audio' ? 'Music' : null, f.quality, bytes(f.size)].filter(Boolean).join(' · ')}</small></div></td>
                        <td><TitlePicker value={c.title} onPick={(e) => set(i, { workId: e.id, title: `${e.title}${e.year ? ` (${e.year})` : ''}`, kind: e.type === 'tv' ? 'series' : e.type === 'music' ? 'album' : 'movie', on: !f.inLibrary })} /></td>
                        <td>{c.kind === 'series' ? (
                          <span className="episode-pick">
                            <label>S <input type="number" min={0} value={c.season ?? 1} onChange={(e) => set(i, { season: Number(e.target.value) })} aria-label="Season" /></label>
                            <label>E <input value={c.episodes ?? ''} onChange={(e) => set(i, { episodes: e.target.value })} placeholder="1, 2" aria-label="Episodes" /></label>
                          </span>
                        ) : <span className="muted">—</span>}</td>
                        <td>
                          <span className={cls}>{word}</span>
                          {f.downgradeWarning && !f.inLibrary && <small className="s-wanted block">⚠ {f.downgradeWarning}</small>}
                          {f.reason && !f.inLibrary && <small className="muted block">{f.reason}</small>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="chips" role="group" aria-label="What to do with the files">
              <button aria-pressed={mode === 'keep'} onClick={() => setMode('keep')}>Keep the originals</button>
              <button aria-pressed={mode === 'move'} onClick={() => setMode('move')}>Move them into the library</button>
            </div>
            <small className="muted block">{mode === 'keep' ? 'Muse 360 hardlinks each file, or copies it when the library is on another drive. The originals stay where they are, so torrents keep seeding.' : 'The files leave this folder. Use this for files you don’t need to keep seeding.'}</small>
            <button className="pill pill-white" disabled={!ready.length || importing} onClick={() => void go()}>{importing ? 'Importing…' : `${mode === 'move' ? 'Move' : 'Import'} ${plural(ready.length, 'file')}`}</button>
          </>
        )
      )}
    </div>
  );
}
