// First-class from-scratch Library Import workspace: browse server folders, scan & auto-match
// thousands of movies, TV shows, or music artists with live SSE progress, review ambiguous matches
// with poster previews and one-click alternatives, and bulk-import with quality & monitoring defaults.
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { api, bytes, useApi, useLive } from './api.ts';
import { hue, tmdbImg } from './data.ts';
import { reloadLibrary, toast } from './library.ts';
import { Icon } from './ui.tsx';

type ImportKind = 'movie' | 'series' | 'music';
type MatchConfidence = 'exact' | 'high' | 'review' | 'unmatched' | 'manual';
type FilterTab = 'all' | 'ready' | 'review' | 'unmatched' | 'existing';

type Alias = { provider: string; namespace: string; value: string };

type MatchCandidate = {
  provider: 'tmdb' | 'musicbrainz';
  id: string;
  title: string;
  originalTitle?: string | null;
  year: number | null;
  posterPath?: string | null;
  overview?: string | null;
  countries?: string[];
  disambiguation?: string | null;
  score: number;
  aliases: Alias[];
};

type ScanItem = {
  id: string;
  path: string;
  relPath: string;
  name: string;
  kind: ImportKind;
  isLooseFile: boolean;
  fileCount: number;
  seasonCount: number;
  albumCount: number;
  totalBytes: number;
  quality: string | null;
  sampleFiles: string[];
  parsedTitle: string;
  parsedYear: number | null;
  parsedCountry: string | null;
  embeddedAliases: Alias[];
  nfoSource: boolean;
  alreadyInLibrary: boolean;
  existingWorkId: string | null;
  existingTitle: string | null;
  confidence: MatchConfidence;
  match: MatchCandidate | null;
  alternatives: MatchCandidate[];
  signals: string[];
  reason: string;
};

type ScanCounts = {
  total: number;
  exact: number;
  high: number;
  review: number;
  unmatched: number;
  alreadyInLibrary: number;
};

type ImportResult = {
  imported: number;
  skipped: number;
  files: number;
  moved: number;
  failed: string[];
  rootFolderId: string | null;
};

type SessionSummary = {
  id: string;
  path: string;
  kind: ImportKind;
  phase: 'discovering' | 'matching' | 'ready' | 'importing' | 'done' | 'cancelled' | 'error';
  error?: string;
  processed: number;
  total: number;
  current: string;
  counts: ScanCounts;
  elapsedMs: number;
  etaMs: number;
  importResult?: ImportResult;
};

type SessionDetail = SessionSummary & {
  filteredTotal: number;
  items: ScanItem[];
};

type BrowseResult = {
  path: string;
  parent: string | null;
  entries: { name: string; path: string }[];
  quick: { path: string; label: string; kind?: string }[];
};

type Target = { id: string; name: string; isDefault?: boolean };
type RootFolder = { id: string; path: string; kind: ImportKind; works: number };

const PAGE_SIZE = 60;

const KIND_META: { id: ImportKind; label: string; noun: string; plural: string; hint: string; libraryTo: string; accent: string }[] = [
  { id: 'movie', label: 'Movies', noun: 'movie', plural: 'movies', hint: 'Subfolders, nested collections, or loose movie files', libraryTo: '/movies', accent: 'cyan' },
  { id: 'series', label: 'TV shows', noun: 'show', plural: 'shows', hint: 'Show folders, season folders, and anime', libraryTo: '/tv', accent: 'indigo' },
  { id: 'music', label: 'Music', noun: 'artist', plural: 'artists', hint: 'Artist folders matched with MusicBrainz', libraryTo: '/music', accent: 'violet' },
];

const formatDuration = (ms: number) => {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function readUrlParams(): { path: string; kind: ImportKind } {
  const hash = location.hash;
  const qIdx = hash.indexOf('?');
  const sp = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : location.search);
  const k = sp.get('kind');
  const kind: ImportKind = k === 'series' || k === 'music' ? k : 'movie';
  return { path: sp.get('path') ?? '', kind };
}

/** Compact poster thumbnail with instant cached TMDB art or generated monogram fallback. */
function MatchThumb({ title, posterPath, kind }: { title: string; posterPath?: string | null; kind: ImportKind }) {
  if (posterPath) {
    const src = posterPath.startsWith('http') ? `api/img?u=${encodeURIComponent(posterPath)}` : tmdbImg('w185', posterPath);
    return <img className={`libimp-thumb ${kind === 'music' ? 'libimp-thumb-sq' : ''}`} src={src} alt="" loading="lazy" decoding="async" />;
  }
  const initials = title.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';
  return (
    <span className={`libimp-thumb libimp-thumb-fallback ${kind === 'music' ? 'libimp-thumb-sq' : ''}`} style={{ '--h': hue(title) } as CSSProperties} aria-hidden="true">
      {initials}
    </span>
  );
}

/** Safe server-side directory browser drawer. */
function FolderBrowser({ initialPath, onPick, onClose }: { initialPath: string; onPick: (p: string) => void; onClose: () => void }) {
  const [cur, setCur] = useState(initialPath || '');
  const [data, setData] = useState<BrowseResult>();
  const [err, setErr] = useState<string>();
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (target: string) => {
    setLoading(true);
    setErr(undefined);
    try {
      const qs = target ? `?path=${encodeURIComponent(target)}` : '';
      const res = await api<BrowseResult>(`/library-import/browse${qs}`);
      setData(res);
      setCur(res.path);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(initialPath); }, [initialPath, load]);

  return (
    <div className="libimp-browser" role="region" aria-label="Browse server folders">
      <div className="libimp-browser-head">
        <div className="libimp-browser-path">
          {data?.parent && (
            <button type="button" className="pill pill-glass pill-sm" onClick={() => void load(data.parent!)}>↑ Up</button>
          )}
          <code className="libimp-code">{data?.path ?? (cur || '/')}</code>
        </div>
        <div className="libimp-browser-actions">
          {data?.path && <button type="button" className="pill pill-brand pill-sm" onClick={() => { onPick(data.path); onClose(); }}>Use this folder</button>}
          <button type="button" className="pill pill-glass pill-sm" onClick={onClose}>Close</button>
        </div>
      </div>

      {data && data.quick.length > 0 && (
        <div className="chips libimp-quick" role="group" aria-label="Quick locations">
          {data.quick.map((q) => (
            <button key={q.path} type="button" aria-pressed={q.path === data.path} onClick={() => void load(q.path)}>
              {q.label}
            </button>
          ))}
        </div>
      )}

      {err && <p className="form-error">{err}</p>}
      {loading && !data ? (
        <p className="muted">Reading folders…</p>
      ) : data && !data.entries.length ? (
        <p className="muted">No subfolders here — click <strong>Use this folder</strong> to scan this directory.</p>
      ) : (
        <ul className="libimp-dir-grid">
          {data?.entries.map((e) => (
            <li key={e.path}>
              <button type="button" className="libimp-dir-btn" onClick={() => void load(e.path)}>
                <span className="libimp-dir-icon" aria-hidden="true">▸</span>
                <span className="libimp-dir-name">{e.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Inline live TMDB / MusicBrainz search popover for overriding or fixing any match. */
function MatchEditor({
  kind,
  initialQuery,
  onSelect,
  onClose,
}: {
  kind: ImportKind;
  initialQuery: string;
  onSelect: (c: MatchCandidate) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState(initialQuery);
  const [hits, setHits] = useState<MatchCandidate[]>([]);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, []);

  useEffect(() => {
    const term = q.trim();
    if (!term) { setHits([]); return; }
    let live = true;
    const t = setTimeout(() => {
      setBusy(true);
      api<MatchCandidate[]>(`/library-import/search?kind=${kind}&q=${encodeURIComponent(term)}`)
        .then((res) => { if (live) setHits(res); })
        .catch(() => { if (live) setHits([]); })
        .finally(() => { if (live) setBusy(false); });
    }, 220);
    return () => { live = false; clearTimeout(t); };
  }, [q, kind]);

  return (
    <div className="libimp-editor" role="dialog" aria-label="Search for a match">
      <div className="libimp-editor-bar">
        <Icon.search />
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}
          placeholder={kind === 'music' ? 'Search artist name or paste MusicBrainz ID…' : 'Search title, year, tmdb:550, tt0137523, or tvdb:81189…'}
        />
        <button type="button" className="pill pill-glass pill-sm" onClick={onClose}>Done</button>
      </div>
      <div className="libimp-editor-list">
        {busy && !hits.length && <p className="muted libimp-editor-msg">Searching…</p>}
        {!busy && !hits.length && q.trim().length > 0 && <p className="muted libimp-editor-msg">No matches for “{q}”. Try the original title or a TMDB / IMDb ID.</p>}
        {hits.map((h) => (
          <button key={`${h.provider}:${h.id}`} type="button" className="libimp-editor-hit" onClick={() => { onSelect(h); onClose(); }}>
            <MatchThumb title={h.title} posterPath={h.posterPath} kind={kind} />
            <div className="libimp-editor-hit-body">
              <div className="libimp-editor-hit-top">
                <strong>{h.title}</strong>
                {h.year && <span className="muted">{h.year}</span>}
                {h.countries && h.countries.length > 0 && <span className="tag">{h.countries[0]}</span>}
                <span className="muted libimp-id-tag">{h.provider === 'tmdb' ? `TMDB #${h.id}` : 'MusicBrainz'}</span>
              </div>
              {h.originalTitle && <small className="muted block">Original: {h.originalTitle}</small>}
              {h.disambiguation && <small className="muted block">{h.disambiguation}</small>}
              {h.overview && <small className="muted libimp-overview">{h.overview}</small>}
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}

export function LibraryImportPage() {
  const initial = useMemo(() => readUrlParams(), []);
  const { data: rootFolders } = useApi<RootFolder[]>('/root-folders');
  const { data: targets } = useApi<Target[]>('/quality/targets');

  const [kind, setKind] = useState<ImportKind>(initial.kind);
  const [path, setPath] = useState(() => initial.path || localStorage.getItem('muse.libraryImportPath') || '');
  const [browsing, setBrowsing] = useState(false);
  const [startError, setStartError] = useState<string>();
  const [starting, setStarting] = useState(false);

  // Active scan session + hydrated items
  const [summary, setSummary] = useState<SessionSummary>();
  const [items, setItems] = useState<ScanItem[]>([]);

  // User edits on top of scanned items (overrides + selection state)
  const [overrides, setOverrides] = useState<Record<string, MatchCandidate>>({});
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | null>(null);

  // Review filters & pagination
  const [tab, setTab] = useState<FilterTab>('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);

  // Import defaults
  const [monitored, setMonitored] = useState(true);
  const [addRootFolder, setAddRootFolder] = useState(true);
  const [organizeLooseFiles, setOrganizeLooseFiles] = useState(true);
  const [targetId, setTargetId] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!targetId && targets?.length) {
      const def = targets.find((t) => t.isDefault) ?? targets[0];
      if (def) setTargetId(def.id);
    }
  }, [targets, targetId]);

  const hydrateSession = useCallback(async (id: string) => {
    const detail = await api<SessionDetail>(`/library-import/${id}`);
    setSummary(detail);
    if (detail.phase === 'ready' || detail.phase === 'done') {
      setItems(detail.items);
      setSelected((prev) => {
        if (Object.keys(prev).length) return prev;
        const next: Record<string, boolean> = {};
        for (const it of detail.items) {
          next[it.id] = !it.alreadyInLibrary && Boolean(it.match) && (it.confidence === 'exact' || it.confidence === 'high');
        }
        return next;
      });
    }
    if (detail.phase === 'done') void reloadLibrary();
  }, []);

  // Listen to real-time SSE scan & import progress.
  useLive(useCallback((type: string, data: unknown) => {
    if (type !== 'library-import' || !data || typeof data !== 'object') return;
    const ev = data as SessionSummary;
    setSummary((cur) => {
      if (!cur || cur.id !== ev.id) return cur;
      if ((ev.phase === 'ready' && cur.phase !== 'ready') || (ev.phase === 'done' && cur.phase !== 'done')) {
        void hydrateSession(ev.id);
      }
      return ev;
    });
  }, [hydrateSession]));

  // Safety polling while active in case SSE reconnects.
  useEffect(() => {
    if (!summary || !['discovering', 'matching', 'importing'].includes(summary.phase)) return;
    const id = summary.id;
    const timer = setInterval(() => { void hydrateSession(id).catch(() => undefined); }, 1500);
    return () => clearInterval(timer);
  }, [summary?.id, summary?.phase, hydrateSession]);

  const startScan = async (e?: FormEvent, overridePath?: string, overrideKind?: ImportKind) => {
    e?.preventDefault();
    const targetPath = (overridePath ?? path).trim();
    const targetKind = overrideKind ?? kind;
    if (!targetPath) return;
    setStarting(true);
    setStartError(undefined);
    setBrowsing(false);
    setItems([]);
    setOverrides({});
    setSelected({});
    setEditingId(null);
    setTab('all');
    setSearch('');
    setPage(0);
    try {
      const s = await api<SessionSummary>('/library-import/scan', { json: { path: targetPath, kind: targetKind } });
      localStorage.setItem('muse.libraryImportPath', targetPath);
      setSummary(s);
      // Fast local scans can finish almost instantly; hydrate right away.
      setTimeout(() => void hydrateSession(s.id).catch(() => undefined), 180);
    } catch (err) {
      setStartError((err as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const cancelScan = async () => {
    if (!summary) return;
    await api(`/library-import/${summary.id}`, { method: 'DELETE' }).catch(() => undefined);
    setSummary(undefined);
    setItems([]);
  };

  const resetToSetup = () => {
    setSummary(undefined);
    setItems([]);
    setOverrides({});
    setSelected({});
    setEditingId(null);
  };

  // Effective view of each item with manual overrides applied.
  const effectiveItems = useMemo(() => items.map((it) => {
    const manual = overrides[it.id];
    if (!manual) return it;
    return { ...it, match: manual, confidence: 'manual' as MatchConfidence, reason: '' };
  }), [items, overrides]);

  const stats = useMemo(() => {
    let ready = 0, review = 0, unmatched = 0, existing = 0, loose = 0, totalSize = 0;
    for (const it of effectiveItems) {
      totalSize += it.totalBytes;
      if (it.isLooseFile && !it.alreadyInLibrary) loose++;
      if (it.alreadyInLibrary) existing++;
      else if (it.confidence === 'exact' || it.confidence === 'high' || it.confidence === 'manual') ready++;
      else if (it.confidence === 'review') review++;
      else unmatched++;
    }
    const newTotal = effectiveItems.length - existing;
    const autoMatched = effectiveItems.filter((it) => !it.alreadyInLibrary && (it.confidence === 'exact' || it.confidence === 'high' || it.confidence === 'manual')).length;
    const matchPct = newTotal > 0 ? Math.round((autoMatched / newTotal) * 100) : 100;
    return { ready, review, unmatched, existing, loose, totalSize, newTotal, matchPct };
  }, [effectiveItems]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return effectiveItems.filter((it) => {
      if (tab === 'ready' && (it.alreadyInLibrary || !['exact', 'high', 'manual'].includes(it.confidence))) return false;
      if (tab === 'review' && (it.alreadyInLibrary || it.confidence !== 'review')) return false;
      if (tab === 'unmatched' && (it.alreadyInLibrary || it.confidence !== 'unmatched')) return false;
      if (tab === 'existing' && !it.alreadyInLibrary) return false;
      if (q) {
        return it.name.toLowerCase().includes(q)
          || it.relPath.toLowerCase().includes(q)
          || it.parsedTitle.toLowerCase().includes(q)
          || (it.match?.title.toLowerCase().includes(q) ?? false);
      }
      return true;
    });
  }, [effectiveItems, tab, search]);

  useEffect(() => { setPage(0); }, [tab, search]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const visible = filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const selectedItems = useMemo(
    () => effectiveItems.filter((it) => selected[it.id] && !it.alreadyInLibrary && it.match),
    [effectiveItems, selected],
  );
  const selectedFiles = useMemo(() => selectedItems.reduce((s, it) => s + it.fileCount, 0), [selectedItems]);
  const selectedBytes = useMemo(() => selectedItems.reduce((s, it) => s + it.totalBytes, 0), [selectedItems]);
  const selectedLoose = useMemo(() => selectedItems.filter((it) => it.isLooseFile).length, [selectedItems]);

  const applyManualMatch = (itemId: string, candidate: MatchCandidate) => {
    setOverrides((o) => ({ ...o, [itemId]: candidate }));
    setSelected((s) => ({ ...s, [itemId]: true }));
  };

  const selectAllReady = () => {
    const next = { ...selected };
    for (const it of effectiveItems) {
      if (!it.alreadyInLibrary && it.match && ['exact', 'high', 'manual'].includes(it.confidence)) next[it.id] = true;
    }
    setSelected(next);
  };

  const approveAllReview = () => {
    const next = { ...selected };
    for (const it of effectiveItems) {
      if (!it.alreadyInLibrary && it.match && it.confidence === 'review') next[it.id] = true;
    }
    setSelected(next);
  };

  const clearSelection = () => {
    const next: Record<string, boolean> = {};
    for (const it of effectiveItems) next[it.id] = false;
    setSelected(next);
  };

  const runImport = async () => {
    if (!summary || !selectedItems.length) return;
    setSubmitting(true);
    try {
      await api('/library-import/apply', {
        json: {
          sessionId: summary.id,
          rootPath: summary.path,
          kind: summary.kind,
          addRootFolder,
          organizeLooseFiles: summary.kind === 'movie' ? organizeLooseFiles : false,
          monitored,
          targetId: targetId || null,
          async: true,
          items: selectedItems.map((it) => ({
            path: it.path,
            isLooseFile: it.isLooseFile,
            match: {
              provider: it.match!.provider,
              id: it.match!.id,
              title: it.match!.title,
              year: it.match!.year,
              posterPath: it.match!.posterPath ?? null,
              overview: it.match!.overview ?? null,
              aliases: it.match!.aliases,
            },
          })),
        },
      });
      setSummary((s) => (s ? { ...s, phase: 'importing', processed: 0, total: selectedItems.length } : s));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const kindInfo = KIND_META.find((k) => k.id === (summary?.kind ?? kind))!;
  const progressPct = summary && summary.total > 0 ? Math.min(100, Math.round((summary.processed / summary.total) * 100)) : 0;

  return (
    <div className="page libimp-page">
      <div className="page-title-block">
        <span className="page-kicker">Library · From Disk</span>
        <h1 className="page-title">Import existing library</h1>
      </div>
      <p className="lede">
        Starting from scratch with an existing media collection? Point Muse 360 at your folder — it reads embedded IDs, <code>.nfo</code> files, nested collections, and loose files, matches every title automatically, and lets you confirm ambiguous ones before importing.
      </p>

      {/* ---------- Stage 1: Setup card ---------- */}
      {(!summary || summary.phase === 'cancelled' || summary.phase === 'error') && (
        <section className="libimp-card libimp-setup">
          {summary?.phase === 'error' && (
            <p className="form-error" role="alert">Scan stopped: {summary.error}</p>
          )}

          <div className="libimp-kind-grid" role="radiogroup" aria-label="Media type">
            {KIND_META.map((k) => (
              <button
                key={k.id}
                type="button"
                role="radio"
                aria-checked={kind === k.id}
                className={`libimp-kind-card libimp-accent-${k.accent}`}
                onClick={() => setKind(k.id)}
              >
                <span className="libimp-kind-title">{k.label}</span>
                <small className="muted">{k.hint}</small>
              </button>
            ))}
          </div>

          {rootFolders && rootFolders.length > 0 && (
            <div className="libimp-roots-row">
              <span className="muted libimp-roots-label">Existing library folders:</span>
              <div className="chips" role="group" aria-label="Existing library folders">
                {rootFolders.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    aria-pressed={path === r.path && kind === r.kind}
                    onClick={() => { setPath(r.path); setKind(r.kind); }}
                  >
                    {r.path} <small className="muted">({r.kind === 'series' ? 'TV' : r.kind === 'music' ? 'Music' : 'Movies'})</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          <form className="libimp-path-form" onSubmit={(e) => void startScan(e)}>
            <label className="field grow">
              Media folder path
              <div className="libimp-path-input-row">
                <input
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                  placeholder={kind === 'series' ? '/media/tv' : kind === 'music' ? '/media/music' : '/media/movies'}
                  required
                  pattern="/.*"
                  title="A full path starting with /"
                />
                <button type="button" className="pill pill-glass" onClick={() => setBrowsing((b) => !b)}>
                  {browsing ? 'Hide folders' : 'Browse…'}
                </button>
              </div>
            </label>
            <button type="submit" className="pill pill-brand pill-lg" disabled={starting || !path.trim()}>
              {starting ? 'Starting scan…' : 'Scan & match library'}
            </button>
          </form>

          {startError && <p className="form-error" role="alert">{startError}</p>}

          {browsing && (
            <FolderBrowser initialPath={path} onPick={(p) => setPath(p)} onClose={() => setBrowsing(false)} />
          )}

          <div className="libimp-features">
            <span><strong>ID &amp; NFO aware</strong> — reads <code>{'{tmdb-…}'}</code>, <code>{'{tvdb-…}'}</code>, <code>tt…</code>, and Kodi/Plex <code>.nfo</code> files</span>
            <span><strong>Messy layouts welcome</strong> — handles loose files, <code>A–Z</code> / collection subfolders, <code>Title, The</code>, editions, and <code>(US)/(UK)</code> tags</span>
            <span><strong>Non-destructive</strong> — nothing is deleted or changed until you click Import</span>
          </div>
        </section>
      )}

      {/* ---------- Stage 2: Live scanning / importing progress ---------- */}
      {summary && (summary.phase === 'discovering' || summary.phase === 'matching' || summary.phase === 'importing') && (
        <section className="libimp-card libimp-progress-card" aria-live="polite">
          <div className="libimp-progress-head">
            <div>
              <h2 className="libimp-progress-title">
                {summary.phase === 'discovering'
                  ? `Scanning ${summary.path}…`
                  : summary.phase === 'matching'
                    ? `Matching ${kindInfo.plural} (${summary.processed.toLocaleString()} of ${summary.total.toLocaleString()})`
                    : `Importing ${summary.processed.toLocaleString()} of ${summary.total.toLocaleString()} ${kindInfo.plural}…`}
              </h2>
              <p className="muted libimp-current-item">
                {summary.current ? `Currently reading: ${summary.current}` : 'Preparing…'}
                {summary.etaMs > 1500 ? ` · ~${formatDuration(summary.etaMs)} remaining` : ''}
              </p>
            </div>
            {summary.phase !== 'importing' && (
              <button type="button" className="pill pill-glass" onClick={() => void cancelScan()}>Cancel</button>
            )}
          </div>

          <div className="libimp-bar" role="progressbar" aria-valuenow={progressPct} aria-valuemin={0} aria-valuemax={100}>
            <span className={summary.phase === 'discovering' ? 'libimp-bar-indeterminate' : ''} style={{ width: `${summary.phase === 'discovering' ? 35 : progressPct}%` }} />
          </div>

          {summary.phase !== 'importing' && (
            <div className="libimp-stat-grid">
              <div className="libimp-stat">
                <strong className="s-available">{(summary.counts.exact + summary.counts.high).toLocaleString()}</strong>
                <small className="muted">Matched</small>
              </div>
              <div className="libimp-stat">
                <strong className="s-wanted">{summary.counts.review.toLocaleString()}</strong>
                <small className="muted">Needs review</small>
              </div>
              <div className="libimp-stat">
                <strong className="s-problem">{summary.counts.unmatched.toLocaleString()}</strong>
                <small className="muted">Unmatched</small>
              </div>
              <div className="libimp-stat">
                <strong>{summary.counts.alreadyInLibrary.toLocaleString()}</strong>
                <small className="muted">Already in library</small>
              </div>
            </div>
          )}
        </section>
      )}

      {/* ---------- Stage 4: Completion summary ---------- */}
      {summary?.phase === 'done' && summary.importResult && (
        <section className="libimp-card libimp-done-card">
          <div className="libimp-done-badge" aria-hidden="true"><Icon.check /></div>
          <h2>Library import complete</h2>
          <p className="muted">
            Added <strong>{plural(summary.importResult.imported, kindInfo.noun, kindInfo.plural)}</strong>
            {summary.importResult.skipped > 0 ? ` (${summary.importResult.skipped.toLocaleString()} updated)` : ''}
            {' '}and indexed <strong>{plural(summary.importResult.files, 'file')}</strong>
            {summary.importResult.moved > 0 ? `, organizing ${plural(summary.importResult.moved, 'loose file')} into folders` : ''}.
            {' '}Artwork, cast, and episode lists are finishing in the background.
          </p>
          {summary.importResult.failed.length > 0 && (
            <div className="callout">
              <strong>{plural(summary.importResult.failed.length, 'item')} couldn’t be imported:</strong>
              <ul className="why">
                {summary.importResult.failed.slice(0, 10).map((f) => <li key={f}>{f}</li>)}
              </ul>
            </div>
          )}
          <div className="toolbar">
            <Link to={kindInfo.libraryTo} className="pill pill-brand pill-lg">Open {kindInfo.label} library</Link>
            <button type="button" className="pill pill-glass pill-lg" onClick={resetToSetup}>Import another folder</button>
          </div>
        </section>
      )}

      {/* ---------- Stage 3: First-class Match Review Workspace ---------- */}
      {summary?.phase === 'ready' && (
        <>
          <section className="libimp-card libimp-summary-bar">
            <div className="libimp-summary-left">
              <div className="libimp-match-ring" data-good={stats.matchPct >= 85}>
                <strong>{stats.matchPct}%</strong>
                <span>matched</span>
              </div>
              <div>
                <h2 className="libimp-summary-title">
                  {plural(items.length, kindInfo.noun, kindInfo.plural)} found in <code>{summary.path}</code>
                </h2>
                <p className="muted">
                  {bytes(stats.totalSize)} across {plural(items.reduce((s, i) => s + i.fileCount, 0), 'media file')}
                  {' '}· scanned in {formatDuration(summary.elapsedMs)}
                </p>
              </div>
            </div>
            <div className="toolbar">
              <button type="button" className="pill pill-glass" onClick={() => void startScan(undefined, summary.path, summary.kind)}>Rescan</button>
              <button type="button" className="pill pill-glass" onClick={resetToSetup}>Change folder</button>
            </div>
          </section>

          {!items.length ? (
            <div className="empty-card">
              <p className="empty">No {kindInfo.plural} were found in <code>{summary.path}</code>. Check that you selected the right media type and folder.</p>
            </div>
          ) : (
            <>
              {/* Import Defaults Bar */}
              <section className="libimp-card libimp-defaults">
                <div className="libimp-default-field">
                  <label htmlFor="libimp-target">Quality target</label>
                  <select id="libimp-target" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                    <option value="">Default quality target</option>
                    {targets?.map((t) => <option key={t.id} value={t.id}>{t.name}{t.isDefault ? ' (default)' : ''}</option>)}
                  </select>
                </div>

                <label className="switch">
                  <input type="checkbox" checked={monitored} onChange={(e) => setMonitored(e.target.checked)} />
                  <span>Monitor imported {kindInfo.plural} <small className="muted">(upgrades &amp; missing episodes)</small></span>
                </label>

                <label className="switch">
                  <input type="checkbox" checked={addRootFolder} onChange={(e) => setAddRootFolder(e.target.checked)} />
                  <span>Watch as a library folder</span>
                </label>

                {summary.kind === 'movie' && stats.loose > 0 && (
                  <label className="switch">
                    <input type="checkbox" checked={organizeLooseFiles} onChange={(e) => setOrganizeLooseFiles(e.target.checked)} />
                    <span>Organize {plural(stats.loose, 'loose file')} into <code>Title (Year)/</code> folders</span>
                  </label>
                )}
              </section>

              {/* Filter Tabs & Search */}
              <div className="libimp-toolbar">
                <div className="chips" role="tablist" aria-label="Filter matches">
                  <button role="tab" aria-selected={tab === 'all'} aria-pressed={tab === 'all'} onClick={() => setTab('all')}>
                    All <span className="libimp-cnt">{items.length.toLocaleString()}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'ready'} aria-pressed={tab === 'ready'} onClick={() => setTab('ready')}>
                    Ready <span className="libimp-cnt s-available">{stats.ready.toLocaleString()}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'review'} aria-pressed={tab === 'review'} onClick={() => setTab('review')}>
                    Needs review <span className={`libimp-cnt ${stats.review ? 's-wanted' : ''}`}>{stats.review.toLocaleString()}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'unmatched'} aria-pressed={tab === 'unmatched'} onClick={() => setTab('unmatched')}>
                    Unmatched <span className={`libimp-cnt ${stats.unmatched ? 's-problem' : ''}`}>{stats.unmatched.toLocaleString()}</span>
                  </button>
                  {stats.existing > 0 && (
                    <button role="tab" aria-selected={tab === 'existing'} aria-pressed={tab === 'existing'} onClick={() => setTab('existing')}>
                      In library <span className="libimp-cnt">{stats.existing.toLocaleString()}</span>
                    </button>
                  )}
                </div>

                <div className="libimp-tools-right">
                  <input
                    type="search"
                    className="libimp-filter-input"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter folders or titles…"
                    aria-label="Filter folders or titles"
                  />
                  <button type="button" className="link-btn" onClick={selectAllReady}>Select matched</button>
                  {stats.review > 0 && <button type="button" className="link-btn" onClick={approveAllReview}>Approve review</button>}
                  <button type="button" className="link-btn" onClick={clearSelection}>Clear</button>
                </div>
              </div>

              {/* Match Rows */}
              <div className="libimp-list">
                {!visible.length ? (
                  <div className="empty-card"><p className="empty">No items match this filter.</p></div>
                ) : visible.map((it) => {
                  const isOn = Boolean(selected[it.id]) && !it.alreadyInLibrary && Boolean(it.match);
                  const isEditing = editingId === it.id;
                  const metaParts = [
                    it.kind === 'series'
                      ? `${plural(it.seasonCount, 'season')} · ${plural(it.fileCount, 'episode')}`
                      : it.kind === 'music'
                        ? `${plural(it.albumCount, 'album')} · ${plural(it.fileCount, 'track')}`
                        : plural(it.fileCount, 'file'),
                    bytes(it.totalBytes),
                  ];

                  return (
                    <article key={it.id} className={`libimp-row ${isOn ? 'is-on' : ''} ${it.alreadyInLibrary ? 'is-existing' : ''} conf-${it.confidence}`}>
                      <div className="libimp-row-check">
                        <input
                          type="checkbox"
                          checked={isOn}
                          disabled={it.alreadyInLibrary || !it.match}
                          aria-label={`Select ${it.name}`}
                          onChange={(e) => setSelected((s) => ({ ...s, [it.id]: e.target.checked }))}
                        />
                      </div>

                      {/* On disk */}
                      <div className="libimp-col-disk">
                        <div className="libimp-disk-title">
                          <span className="libimp-folder-name" title={it.path}>{it.name}</span>
                          {it.isLooseFile && <span className="tag tag-info">Loose file</span>}
                          {it.quality && <span className="q-chip">{it.quality}</span>}
                        </div>
                        {it.relPath !== it.name && <small className="muted libimp-relpath">{it.relPath}</small>}
                        <small className="muted">{metaParts.join(' · ')}</small>
                        {it.signals.length > 0 && (
                          <div className="libimp-signals">
                            {it.signals.slice(0, 3).map((sig) => <span key={sig} className="libimp-sig">{sig}</span>)}
                          </div>
                        )}
                      </div>

                      <div className="libimp-arrow" aria-hidden="true">→</div>

                      {/* Matched title */}
                      <div className="libimp-col-match">
                        {it.match ? (
                          <div className="libimp-match-main">
                            <MatchThumb title={it.match.title} posterPath={it.match.posterPath} kind={it.kind} />
                            <div className="libimp-match-info">
                              <div className="libimp-match-head">
                                <strong>{it.match.title}</strong>
                                {it.match.year && <span className="muted">{it.match.year}</span>}
                                {it.match.countries?.[0] && <span className="tag">{it.match.countries[0]}</span>}
                              </div>
                              {it.match.originalTitle && <small className="muted block">{it.match.originalTitle}</small>}
                              {it.match.disambiguation && <small className="muted block">{it.match.disambiguation}</small>}
                              {it.reason && <small className="libimp-reason block">{it.reason}</small>}
                              {!it.alreadyInLibrary && it.alternatives.length > 0 && (it.confidence === 'review' || it.confidence === 'unmatched') && (
                                <div className="libimp-alts">
                                  <span className="muted">Or:</span>
                                  {it.alternatives.slice(0, 3).map((alt) => (
                                    <button
                                      key={`${alt.provider}:${alt.id}`}
                                      type="button"
                                      className="libimp-alt-chip"
                                      onClick={() => applyManualMatch(it.id, alt)}
                                    >
                                      {alt.title}{alt.year ? ` (${alt.year})` : ''}{alt.countries?.[0] ? ` · ${alt.countries[0]}` : ''}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>
                        ) : (
                          <div className="libimp-unmatched-box">
                            <span className="s-problem">No automatic match</span>
                            {it.reason && <small className="muted block">{it.reason}</small>}
                            {it.alternatives.length > 0 && (
                              <div className="libimp-alts">
                                <span className="muted">Suggestions:</span>
                                {it.alternatives.slice(0, 3).map((alt) => (
                                  <button
                                    key={`${alt.provider}:${alt.id}`}
                                    type="button"
                                    className="libimp-alt-chip"
                                    onClick={() => applyManualMatch(it.id, alt)}
                                  >
                                    {alt.title}{alt.year ? ` (${alt.year})` : ''}
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        )}

                        {isEditing && (
                          <MatchEditor
                            kind={it.kind}
                            initialQuery={it.parsedTitle}
                            onSelect={(c) => applyManualMatch(it.id, c)}
                            onClose={() => setEditingId(null)}
                          />
                        )}
                      </div>

                      {/* Confidence & override button */}
                      <div className="libimp-col-status">
                        {it.alreadyInLibrary ? (
                          <span className="libimp-badge libimp-badge-muted">In library</span>
                        ) : it.confidence === 'manual' ? (
                          <span className="libimp-badge libimp-badge-manual">Matched by you</span>
                        ) : it.confidence === 'exact' ? (
                          <span className="libimp-badge libimp-badge-ok">Exact · {it.match?.score ?? 100}%</span>
                        ) : it.confidence === 'high' ? (
                          <span className="libimp-badge libimp-badge-ok">High · {it.match?.score}%</span>
                        ) : it.confidence === 'review' ? (
                          <span className="libimp-badge libimp-badge-warn">Review · {it.match?.score}%</span>
                        ) : (
                          <span className="libimp-badge libimp-badge-err">Unmatched</span>
                        )}

                        {!it.alreadyInLibrary && (
                          <button
                            type="button"
                            className="pill pill-glass pill-sm"
                            onClick={() => setEditingId(isEditing ? null : it.id)}
                          >
                            {isEditing ? 'Close' : it.match ? 'Change' : 'Find match'}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>

              {/* Pagination for huge libraries */}
              {pageCount > 1 && (
                <div className="toolbar pager">
                  <button type="button" className="pill pill-glass" disabled={page === 0} onClick={() => { setPage((p) => Math.max(0, p - 1)); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
                    Previous
                  </button>
                  <span className="muted">
                    Page {page + 1} of {pageCount} ({filtered.length.toLocaleString()} shown)
                  </span>
                  <button type="button" className="pill pill-glass" disabled={page >= pageCount - 1} onClick={() => { setPage((p) => Math.min(pageCount - 1, p + 1)); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
                    Next
                  </button>
                </div>
              )}

              {/* Sticky Bottom Action Dock */}
              <div className="libimp-dock" role="region" aria-label="Import summary">
                <div className="libimp-dock-info">
                  <strong>{plural(selectedItems.length, kindInfo.noun, kindInfo.plural)} selected</strong>
                  <small className="muted">
                    {plural(selectedFiles, 'file')} · {bytes(selectedBytes)}
                    {summary.kind === 'movie' && organizeLooseFiles && selectedLoose > 0 ? ` · ${plural(selectedLoose, 'loose file')} will be organized` : ''}
                    {' '}· {monitored ? 'Monitored' : 'Unmonitored'}
                  </small>
                </div>
                <button
                  type="button"
                  className="pill pill-brand pill-lg"
                  disabled={!selectedItems.length || submitting}
                  onClick={() => void runImport()}
                >
                  {submitting ? 'Starting import…' : `Import ${plural(selectedItems.length, kindInfo.noun, kindInfo.plural)}`}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
