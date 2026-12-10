// First-class from-scratch Library Import workspace (v2):
// - Server folder browser, persistent resumable scan sessions (?session=<id>), and ignored-folder manager.
// - Live SSE progress for multi-thousand-item scans with multi-signal auto-matching.
// - Rich inline "Needs confirmation" full-cover-art chooser with keyboard shortcuts (1–6, /, S, Esc).
// - Duplicate & multi-version detection, TV monitoring presets, per-title overrides, and Naming Studio rename preview.
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { ago, api, bytes, useApi, useLive } from './api.ts';
import { hue, tmdbImg } from './data.ts';
import { reloadLibrary, toast } from './library.ts';
import { Icon } from './ui.tsx';

type ImportKind = 'movie' | 'series' | 'music';
type MatchConfidence = 'exact' | 'high' | 'review' | 'unmatched' | 'manual';
type FilterTab = 'all' | 'ready' | 'review' | 'unmatched' | 'duplicates' | 'existing';
type MonitorPreset = 'all' | 'future' | 'missing' | 'first-season' | 'latest-season' | 'none';
type DuplicateMode = 'replace' | 'version' | 'skip';

type Alias = { provider: string; namespace: string; value: string };

type MatchCandidate = {
  provider: 'tmdb' | 'musicbrainz';
  id: string;
  title: string;
  originalTitle?: string | null;
  year: number | null;
  posterPath?: string | null;
  overview?: string | null;
  rating?: number | null;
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
  loosePaths?: string[];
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
  duplicateGroupKey?: string | null;
  duplicateOfExistingWorkId?: string | null;
  duplicateOfExistingTitle?: string | null;
  recommendedBest?: boolean;
};

type ScanCounts = {
  total: number;
  exact: number;
  high: number;
  review: number;
  unmatched: number;
  alreadyInLibrary: number;
  duplicates?: number;
};

type PerItemOverride = {
  targetId?: string | null;
  monitored?: boolean;
  monitorPreset?: MonitorPreset;
  duplicateMode?: DuplicateMode;
};

type SessionEdits = {
  overrides: Record<string, MatchCandidate>;
  selected: Record<string, boolean>;
  perItem: Record<string, PerItemOverride>;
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
  edits?: SessionEdits;
  importResult?: ImportResult;
};

type SessionDetail = SessionSummary & {
  filteredTotal: number;
  items: ScanItem[];
};

type RecentSession = {
  id: string;
  path: string;
  kind: ImportKind;
  phase: string;
  updatedAt: string;
  counts: ScanCounts;
};

type OrganizePreview = {
  moves: { itemTitle: string; from: string; to: string; changed: boolean; conflict: boolean }[];
  changedCount: number;
  unchangedCount: number;
  conflictCount: number;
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
  { id: 'series', label: 'TV shows', noun: 'show', plural: 'shows', hint: 'Show folders, season folders, anime, or loose episodes', libraryTo: '/tv', accent: 'indigo' },
  { id: 'music', label: 'Music', noun: 'artist', plural: 'artists', hint: 'Artist folders with audio tags & discography matching', libraryTo: '/music', accent: 'violet' },
];

const MONITOR_PRESETS: { id: MonitorPreset; label: string }[] = [
  { id: 'all', label: 'All episodes' },
  { id: 'future', label: 'Future episodes only' },
  { id: 'missing', label: 'Missing episodes only' },
  { id: 'latest-season', label: 'Latest season only' },
  { id: 'first-season', label: 'First season only' },
  { id: 'none', label: 'None (track only)' },
];

const formatDuration = (ms: number) => {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

function qualityRank(it: Pick<ScanItem, 'quality' | 'totalBytes'>): number {
  const q = it.quality ?? '';
  const res = q.includes('4K') ? 500 : q.includes('1080p') ? 400 : q.includes('720p') ? 300 : q.includes('576p') ? 200 : q.includes('480p') ? 100 : 0;
  const src = q.includes('Remux') ? 40 : q.includes('BluRay') ? 30 : q.includes('WEB-DL') ? 20 : 0;
  const hdr = q.includes('DV') ? 12 : q.includes('HDR') ? 8 : 0;
  return res + src + hdr + Math.min(50, it.totalBytes / 1e9);
}

function readUrlParams(): { path: string; kind: ImportKind; autostart: boolean; session: string } {
  const hash = location.hash;
  const qIdx = hash.indexOf('?');
  const sp = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : location.search);
  const k = sp.get('kind');
  const kind: ImportKind = k === 'series' || k === 'music' ? k : 'movie';
  return { path: sp.get('path') ?? '', kind, autostart: sp.get('autostart') === '1', session: sp.get('session') ?? '' };
}

function setSessionHash(sessionId?: string) {
  const next = sessionId ? `#/library-import?session=${encodeURIComponent(sessionId)}` : '#/library-import';
  if (location.hash !== next) history.replaceState(null, '', next);
}

function posterUrl(posterPath: string, size: 'w185' | 'w342' = 'w185') {
  return posterPath.startsWith('http') ? `api/img?u=${encodeURIComponent(posterPath)}` : tmdbImg(size, posterPath);
}

function MatchThumb({ title, posterPath, kind, className = '' }: { title: string; posterPath?: string | null; kind: ImportKind; className?: string }) {
  if (posterPath) {
    return <img className={`libimp-thumb ${kind === 'music' ? 'libimp-thumb-sq' : ''} ${className}`} src={posterUrl(posterPath, 'w185')} alt="" loading="lazy" decoding="async" />;
  }
  const initials = title.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';
  return (
    <span className={`libimp-thumb libimp-thumb-fallback ${kind === 'music' ? 'libimp-thumb-sq' : ''} ${className}`} style={{ '--h': hue(title) } as CSSProperties} aria-hidden="true">
      {initials}
    </span>
  );
}

function CoverArt({ title, year, posterPath, kind }: { title: string; year: number | null; posterPath?: string | null; kind: ImportKind }) {
  if (posterPath) {
    return <img className="libimp-cover-img" src={posterUrl(posterPath, 'w342')} alt={`${title}${year ? ` (${year})` : ''} cover art`} loading="lazy" decoding="async" />;
  }
  return (
    <div className={`libimp-cover-fallback ${kind === 'music' ? 'is-sq' : ''}`} style={{ '--h': hue(title) } as CSSProperties} aria-hidden="true">
      <span className="libimp-cover-fallback-title">{title}</span>
      {year && <span className="libimp-cover-fallback-year">{year}</span>}
    </div>
  );
}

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

/**
 * Rich inline "Needs confirmation" full-cover-art pop-up with keyboard shortcuts:
 * 1–6 picks a cover immediately, / focuses search, S or → skips to next, Esc blurs/closes.
 */
function ConfirmMatchPopup({
  item,
  noun,
  queuePosition,
  queueTotal,
  onSelect,
  onSkipNext,
  onClose,
}: {
  item: ScanItem;
  noun: string;
  queuePosition?: number;
  queueTotal?: number;
  onSelect: (c: MatchCandidate) => void;
  onSkipNext?: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [searchHits, setSearchHits] = useState<MatchCandidate[] | null>(null);
  const [searching, setSearching] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const suggested = useMemo(() => {
    const out: MatchCandidate[] = [];
    const seen = new Set<string>();
    for (const c of [item.match, ...item.alternatives]) {
      if (!c) continue;
      const k = `${c.provider}:${c.id}`;
      if (!seen.has(k)) { seen.add(k); out.push(c); }
    }
    return out;
  }, [item.match, item.alternatives]);

  useEffect(() => {
    setQuery(!suggested.length && item.parsedTitle ? (item.parsedYear ? `${item.parsedTitle} ${item.parsedYear}` : item.parsedTitle) : '');
    setSearchHits(null);
    if (!suggested.length) inputRef.current?.focus();
  }, [item.id, item.parsedTitle, item.parsedYear, suggested.length]);

  const isSearchingMode = query.trim().length > 0;
  const cards = isSearchingMode ? (searchHits ?? []) : suggested;

  useEffect(() => {
    panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [item.id]);

  // Keyboard-driven confirmation shortcuts (1–6 pick, / search, S/→ skip, Esc blur or close).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const activeEl = document.activeElement;
      const inInput = activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLSelectElement;

      if (e.key === 'Escape') {
        e.preventDefault();
        if (inInput) (activeEl as HTMLElement).blur();
        else onClose();
        return;
      }
      if (inInput) return;

      if (e.key === '/') {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        return;
      }
      if ((e.key.toLowerCase() === 's' || e.key === 'ArrowRight') && onSkipNext) {
        e.preventDefault();
        onSkipNext();
        return;
      }
      if (/^[1-6]$/.test(e.key)) {
        const pick = cards[Number(e.key) - 1];
        if (pick) {
          e.preventDefault();
          onSelect(pick);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cards, onSelect, onSkipNext, onClose]);

  useEffect(() => {
    const term = query.trim();
    if (!term) {
      setSearchHits(null);
      setSearching(false);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      setSearching(true);
      api<MatchCandidate[]>(`/library-import/search?kind=${item.kind}&q=${encodeURIComponent(term)}`)
        .then((res) => { if (live) setSearchHits(res); })
        .catch(() => { if (live) setSearchHits([]); })
        .finally(() => { if (live) setSearching(false); });
    }, 220);
    return () => { live = false; clearTimeout(t); };
  }, [query, item.kind]);

  const needsConfirm = item.confidence === 'review' || item.confidence === 'unmatched';

  return (
    <div ref={panelRef} className="libimp-popup" role="dialog" aria-label={`Choose match for ${item.name}`}>
      <div className="libimp-popup-head">
        <div className="libimp-popup-title-wrap">
          <div className="libimp-popup-kicker-row">
            <span className={`libimp-badge ${needsConfirm ? 'libimp-badge-warn' : 'libimp-badge-manual'}`}>
              {needsConfirm ? 'Needs confirmation' : 'Change match'}
            </span>
            {queuePosition !== undefined && queueTotal !== undefined && queueTotal > 1 && (
              <span className="muted libimp-popup-step">{queuePosition} of {queueTotal} needing confirmation</span>
            )}
          </div>
          <h3 className="libimp-popup-heading">
            Which {noun} is <span>“{item.name}”</span>?
          </h3>
          <p className="muted libimp-popup-sub">
            {item.reason || (suggested.length > 1
              ? `Found ${suggested.length} possible matches on disk — pick the right cover art below, or search for another.`
              : `Pick the right cover art below or search by title, year, or ID.`)}
            {item.sampleFiles[0] && item.sampleFiles[0] !== item.name && (
              <> · File: <code>{item.sampleFiles[0]}</code></>
            )}
          </p>
        </div>
        <div className="libimp-popup-head-actions">
          {onSkipNext && (
            <button type="button" className="pill pill-glass pill-sm" onClick={onSkipNext}>Skip to next →</button>
          )}
          <button type="button" className="pill pill-glass pill-sm" onClick={onClose}>Close</button>
        </div>
      </div>

      <div className="libimp-popup-search">
        <Icon.search />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={item.kind === 'music'
            ? 'Not here? Search artist name or paste a MusicBrainz ID…'
            : 'Not here? Search title, year, tmdb:550, tt0137523, or tvdb:81189…'}
          aria-label="Search for the right title"
        />
        {isSearchingMode && (
          <button type="button" className="pill pill-glass pill-sm" onClick={() => setQuery('')}>
            {suggested.length > 0 ? 'Show suggested matches' : 'Clear'}
          </button>
        )}
      </div>

      <div className="libimp-popup-section-label">
        <span>
          {isSearchingMode
            ? (searching ? `Searching for “${query.trim()}”…` : `${plural(cards.length, 'search result')} for “${query.trim()}”`)
            : `Suggested matches (${cards.length})`}
        </span>
        <small className="muted">Click any cover or press 1–{Math.min(6, Math.max(1, cards.length))}</small>
      </div>

      {searching && !cards.length ? (
        <div className="libimp-cover-grid">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="libimp-cover-card libimp-cover-skeleton">
              <div className="libimp-cover-media skeleton-poster" />
              <div className="libimp-cover-body">
                <div className="skeleton-line" />
                <div className="skeleton-line short" />
              </div>
            </div>
          ))}
        </div>
      ) : !cards.length ? (
        <p className="muted libimp-popup-empty">
          No matches found for “{query.trim() || item.parsedTitle}”. Try the original title, remove the year, or paste a TMDB / IMDb ID.
        </p>
      ) : (
        <div className={`libimp-cover-grid ${item.kind === 'music' ? 'is-music' : ''}`}>
          {cards.map((c, idx) => {
            const isCurrent = item.match?.provider === c.provider && item.match?.id === c.id;
            const isBestGuess = !isSearchingMode && idx === 0;
            return (
              <button
                key={`${c.provider}:${c.id}`}
                type="button"
                className={`libimp-cover-card ${isCurrent ? 'is-current' : ''}`}
                onClick={() => onSelect(c)}
              >
                <div className={`libimp-cover-media ${item.kind === 'music' ? 'is-sq' : ''}`}>
                  <CoverArt title={c.title} year={c.year} posterPath={c.posterPath} kind={item.kind} />
                  <div className="libimp-cover-top-badges">
                    <span className="libimp-cover-top-left">
                      {idx < 6 && <kbd className="libimp-cover-kbd" aria-hidden="true">{idx + 1}</kbd>}
                      {isCurrent && item.confidence === 'manual' ? (
                        <span className="libimp-cover-pill is-selected"><Icon.check /> Selected</span>
                      ) : isBestGuess ? (
                        <span className="libimp-cover-pill is-best">Best · {c.score}%</span>
                      ) : c.score > 0 ? (
                        <span className="libimp-cover-pill">{c.score}%</span>
                      ) : null}
                    </span>
                    <span className="libimp-cover-top-right">
                      {c.rating ? <span className="libimp-cover-pill is-rating">★ {c.rating.toFixed(1)}</span> : null}
                      {c.countries?.[0] ? <span className="libimp-cover-pill">{c.countries[0]}</span> : null}
                    </span>
                  </div>
                  <div className="libimp-cover-hover-cta" aria-hidden="true">
                    <span>Choose this {noun}</span>
                  </div>
                </div>
                <div className="libimp-cover-body">
                  <strong className="libimp-cover-title">{c.title}</strong>
                  <div className="libimp-cover-meta">
                    <span>{c.year ?? 'Year unknown'}</span>
                    <span className="muted">{c.provider === 'tmdb' ? `TMDB #${c.id}` : 'MusicBrainz'}</span>
                  </div>
                  {c.originalTitle && <small className="muted libimp-cover-orig">{c.originalTitle}</small>}
                  {c.disambiguation && <small className="muted libimp-cover-orig">{c.disambiguation}</small>}
                  {c.overview && <p className="libimp-cover-overview">{c.overview}</p>}
                </div>
              </button>
            );
          })}
        </div>
      )}

      <div className="libimp-popup-foot" aria-hidden="true">
        <span><kbd className="kbd">1</kbd>–<kbd className="kbd">6</kbd> Pick cover</span>
        <span><kbd className="kbd">/</kbd> Search</span>
        {onSkipNext && <span><kbd className="kbd">S</kbd> Skip</span>}
        <span><kbd className="kbd">ESC</kbd> Close</span>
      </div>
    </div>
  );
}

/** Dry-run Naming Studio rename preview panel. */
function OrganizePreviewDrawer({ preview, onClose }: { preview: OrganizePreview; onClose: () => void }) {
  return (
    <section className="libimp-card libimp-preview-panel" role="region" aria-label="Naming Studio organize preview">
      <div className="libimp-progress-head">
        <div>
          <h3 className="libimp-summary-title">Naming Studio organize preview</h3>
          <p className="muted">
            <strong>{plural(preview.changedCount, 'file')}</strong> will move to your Naming Studio format
            {preview.unchangedCount > 0 ? ` · ${plural(preview.unchangedCount, 'file')} already match` : ''}
            {preview.conflictCount > 0 ? ` · ${plural(preview.conflictCount, 'destination conflict')} will be skipped safely` : ''}.
            {' '}Matching sidecars (<code>.srt</code>, <code>.nfo</code>) move along automatically and can be undone from Activity.
          </p>
        </div>
        <button type="button" className="pill pill-glass pill-sm" onClick={onClose}>Close preview</button>
      </div>
      <div className="table-wrap">
        <table className="data libimp-preview-table">
          <thead><tr><th>Title</th><th>Current path</th><th>New path</th><th>Status</th></tr></thead>
          <tbody>
            {preview.moves.slice(0, 120).map((m) => (
              <tr key={`${m.from}->${m.to}`} className={!m.changed ? 'off' : ''}>
                <td><strong>{m.itemTitle}</strong></td>
                <td><code className="libimp-path-cell">{m.from}</code></td>
                <td><code className="libimp-path-cell">{m.to}</code></td>
                <td>
                  {m.conflict ? <span className="libimp-badge libimp-badge-warn">Skipped (exists)</span>
                    : m.changed ? <span className="libimp-badge libimp-badge-ok">Will organize</span>
                      : <span className="libimp-badge libimp-badge-muted">Already matches</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function LibraryImportPage() {
  const initial = useMemo(() => readUrlParams(), []);
  const { data: rootFolders } = useApi<RootFolder[]>('/root-folders');
  const { data: targets } = useApi<Target[]>('/quality/targets');
  const { data: recentScans, reload: reloadRecent } = useApi<RecentSession[]>('/library-import/sessions');
  const { data: ignoredPaths, reload: reloadIgnored } = useApi<string[]>('/library-import/ignored');

  const [kind, setKind] = useState<ImportKind>(initial.kind);
  const [path, setPath] = useState(() => initial.path || localStorage.getItem('muse.libraryImportPath') || '');
  const [browsing, setBrowsing] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [startError, setStartError] = useState<string>();
  const [starting, setStarting] = useState(false);

  // Active scan session + hydrated items
  const [summary, setSummary] = useState<SessionSummary>();
  const [items, setItems] = useState<ScanItem[]>([]);
  const [hiddenPaths, setHiddenPaths] = useState<Set<string>>(() => new Set());

  // Persisted user edits on top of scanned items
  const [overrides, setOverrides] = useState<Record<string, MatchCandidate>>({});
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [perItem, setPerItem] = useState<Record<string, PerItemOverride>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [optionsRowId, setOptionsRowId] = useState<string | null>(null);
  const [walkthroughMode, setWalkthroughMode] = useState(false);

  // Review filters & pagination
  const [tab, setTab] = useState<FilterTab>('all');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);

  // Import defaults
  const [monitored, setMonitored] = useState(true);
  const [monitorPreset, setMonitorPreset] = useState<MonitorPreset>('all');
  const [addRootFolder, setAddRootFolder] = useState(true);
  const [organizeLooseFiles, setOrganizeLooseFiles] = useState(true);
  const [organizeWithNaming, setOrganizeWithNaming] = useState(false);
  const [organizePreview, setOrganizePreview] = useState<OrganizePreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [targetId, setTargetId] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  const editsLoadedRef = useRef(false);

  useEffect(() => {
    if (!targetId && targets?.length) {
      const def = targets.find((t) => t.isDefault) ?? targets[0];
      if (def) setTargetId(def.id);
    }
  }, [targets, targetId]);

  const hydrateSession = useCallback(async (id: string, restoreSavedEdits = false) => {
    const detail = await api<SessionDetail>(`/library-import/${id}`);
    setSummary(detail);
    setSessionHash(detail.id);
    if (detail.phase === 'ready' || detail.phase === 'done') {
      setItems(detail.items);
      if (restoreSavedEdits && detail.edits) {
        if (Object.keys(detail.edits.overrides ?? {}).length) setOverrides(detail.edits.overrides);
        if (Object.keys(detail.edits.perItem ?? {}).length) setPerItem(detail.edits.perItem);
        if (Object.keys(detail.edits.selected ?? {}).length) {
          setSelected(detail.edits.selected);
          editsLoadedRef.current = true;
          return;
        }
      }
      setSelected((prev) => {
        if (Object.keys(prev).length) return prev;
        const next: Record<string, boolean> = {};
        for (const it of detail.items) {
          // Auto-select exact/high matches, skipping non-best duplicates so users don't double-import by accident.
          const skipNonBestDupe = Boolean(it.duplicateGroupKey && !it.duplicateOfExistingWorkId && !it.recommendedBest);
          next[it.id] = !it.alreadyInLibrary && Boolean(it.match) && (it.confidence === 'exact' || it.confidence === 'high') && !skipNonBestDupe;
        }
        return next;
      });
      editsLoadedRef.current = true;
    }
    if (detail.phase === 'done') {
      void reloadLibrary();
      reloadRecent();
    }
  }, [reloadRecent]);

  // Resume session from URL ?session=<id> on first load.
  const resumedOnce = useRef(false);
  useEffect(() => {
    if (initial.session && !resumedOnce.current) {
      resumedOnce.current = true;
      void hydrateSession(initial.session, true).catch(() => setSessionHash(undefined));
    }
  }, [initial.session, hydrateSession]);

  // Debounced persistence of user confirmations, selections, and per-item overrides to Postgres.
  useEffect(() => {
    if (!summary || summary.phase !== 'ready' || !editsLoadedRef.current) return;
    const id = summary.id;
    const t = setTimeout(() => {
      void api(`/library-import/${id}/edits`, { method: 'PATCH', json: { overrides, selected, perItem } }).catch(() => undefined);
    }, 600);
    return () => clearTimeout(t);
  }, [summary?.id, summary?.phase, overrides, selected, perItem]);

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

  useEffect(() => {
    if (!summary || !['discovering', 'matching', 'importing'].includes(summary.phase)) return;
    const id = summary.id;
    const timer = setInterval(() => { void hydrateSession(id).catch(() => undefined); }, 1500);
    return () => clearInterval(timer);
  }, [summary?.id, summary?.phase, hydrateSession]);

  const startScan = useCallback(async (e?: FormEvent, overridePath?: string, overrideKind?: ImportKind) => {
    e?.preventDefault();
    const targetPath = (overridePath ?? path).trim();
    const targetKind = overrideKind ?? kind;
    if (!targetPath) return;
    setStarting(true);
    setStartError(undefined);
    setBrowsing(false);
    setItems([]);
    setHiddenPaths(new Set());
    setOverrides({});
    setSelected({});
    setPerItem({});
    setEditingId(null);
    setOptionsRowId(null);
    setOrganizePreview(null);
    setWalkthroughMode(false);
    setTab('all');
    setSearch('');
    setPage(0);
    editsLoadedRef.current = false;
    try {
      const s = await api<SessionSummary>('/library-import/scan', { json: { path: targetPath, kind: targetKind } });
      localStorage.setItem('muse.libraryImportPath', targetPath);
      setSummary(s);
      setSessionHash(s.id);
      setTimeout(() => void hydrateSession(s.id).catch(() => undefined), 180);
    } catch (err) {
      setStartError((err as Error).message);
    } finally {
      setStarting(false);
    }
  }, [path, kind, hydrateSession]);

  const autoStarted = useRef(false);
  useEffect(() => {
    if (initial.autostart && initial.path && !initial.session && !autoStarted.current) {
      autoStarted.current = true;
      void startScan(undefined, initial.path, initial.kind);
    }
  }, [initial.autostart, initial.path, initial.kind, initial.session, startScan]);

  const cancelScan = async () => {
    if (!summary) return;
    await api(`/library-import/${summary.id}`, { method: 'DELETE' }).catch(() => undefined);
    setSummary(undefined);
    setItems([]);
    setSessionHash(undefined);
  };

  const resetToSetup = () => {
    setSummary(undefined);
    setItems([]);
    setHiddenPaths(new Set());
    setOverrides({});
    setSelected({});
    setPerItem({});
    setEditingId(null);
    setOptionsRowId(null);
    setOrganizePreview(null);
    setWalkthroughMode(false);
    setSessionHash(undefined);
    reloadRecent();
  };

  // Effective view of each item with manual overrides AND live duplicate recomputation!
  const effectiveItems = useMemo(() => {
    const base = items
      .filter((it) => !hiddenPaths.has(it.path))
      .map((it) => {
        const manual = overrides[it.id];
        return manual ? { ...it, match: manual, confidence: 'manual' as MatchConfidence, reason: '' } : it;
      });
    const byMatchKey = new Map<string, ScanItem[]>();
    for (const it of base) {
      if (it.alreadyInLibrary || !it.match?.id) continue;
      const k = `${it.match.provider}:${it.match.id}`;
      const list = byMatchKey.get(k) ?? [];
      list.push(it);
      byMatchKey.set(k, list);
    }
    const bestIdByKey = new Map<string, string>();
    for (const [k, group] of byMatchKey) {
      if (group.length > 1) {
        const sorted = [...group].sort((a, b) => qualityRank(b) - qualityRank(a));
        bestIdByKey.set(k, sorted[0]!.id);
      }
    }
    return base.map((it) => {
      if (it.alreadyInLibrary || !it.match?.id) return it;
      const k = `${it.match.provider}:${it.match.id}`;
      const group = byMatchKey.get(k);
      if (group && group.length > 1) {
        return { ...it, duplicateGroupKey: k, recommendedBest: bestIdByKey.get(k) === it.id };
      }
      if (it.duplicateOfExistingWorkId) return { ...it, duplicateGroupKey: k, recommendedBest: false };
      return { ...it, duplicateGroupKey: null, recommendedBest: false };
    });
  }, [items, hiddenPaths, overrides]);

  const stats = useMemo(() => {
    let ready = 0, review = 0, unmatched = 0, existing = 0, duplicates = 0, loose = 0, totalSize = 0;
    for (const it of effectiveItems) {
      totalSize += it.totalBytes;
      if (it.isLooseFile && !it.alreadyInLibrary) loose++;
      if (!it.alreadyInLibrary && (it.duplicateGroupKey || it.duplicateOfExistingWorkId)) duplicates++;
      if (it.alreadyInLibrary) existing++;
      else if (it.confidence === 'exact' || it.confidence === 'high' || it.confidence === 'manual') ready++;
      else if (it.confidence === 'review') review++;
      else unmatched++;
    }
    const newTotal = effectiveItems.length - existing;
    const autoMatched = effectiveItems.filter((it) => !it.alreadyInLibrary && (it.confidence === 'exact' || it.confidence === 'high' || it.confidence === 'manual')).length;
    const matchPct = newTotal > 0 ? Math.round((autoMatched / newTotal) * 100) : 100;
    return { ready, review, unmatched, existing, duplicates, loose, totalSize, newTotal, matchPct };
  }, [effectiveItems]);

  const confirmQueue = useMemo(
    () => effectiveItems.filter((it) => !it.alreadyInLibrary && (it.confidence === 'review' || it.confidence === 'unmatched')),
    [effectiveItems],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return effectiveItems.filter((it) => {
      if (tab === 'ready' && (it.alreadyInLibrary || !['exact', 'high', 'manual'].includes(it.confidence))) return false;
      if (tab === 'review' && (it.alreadyInLibrary || it.confidence !== 'review')) return false;
      if (tab === 'unmatched' && (it.alreadyInLibrary || it.confidence !== 'unmatched')) return false;
      if (tab === 'duplicates' && (it.alreadyInLibrary || (!it.duplicateGroupKey && !it.duplicateOfExistingWorkId))) return false;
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
    () => effectiveItems.filter((it) => selected[it.id] && !it.alreadyInLibrary && it.match && perItem[it.id]?.duplicateMode !== 'skip'),
    [effectiveItems, selected, perItem],
  );
  const selectedFiles = useMemo(() => selectedItems.reduce((s, it) => s + it.fileCount, 0), [selectedItems]);
  const selectedBytes = useMemo(() => selectedItems.reduce((s, it) => s + it.totalBytes, 0), [selectedItems]);
  const selectedLoose = useMemo(() => selectedItems.filter((it) => it.isLooseFile).length, [selectedItems]);

  const openConfirmFor = (itemId: string, walk = false) => {
    setWalkthroughMode(walk);
    setEditingId(itemId);
    const targetItem = effectiveItems.find((x) => x.id === itemId);
    if (!targetItem) return;
    let nextTab = tab;
    if (tab !== 'all') {
      if (targetItem.confidence === 'review' && tab !== 'review') nextTab = 'review';
      else if (targetItem.confidence === 'unmatched' && tab !== 'unmatched') nextTab = 'unmatched';
    }
    if (nextTab !== tab) setTab(nextTab);
    const listAfterTab = effectiveItems.filter((it) => {
      if (nextTab === 'ready' && (it.alreadyInLibrary || !['exact', 'high', 'manual'].includes(it.confidence))) return false;
      if (nextTab === 'review' && (it.alreadyInLibrary || it.confidence !== 'review')) return false;
      if (nextTab === 'unmatched' && (it.alreadyInLibrary || it.confidence !== 'unmatched')) return false;
      if (nextTab === 'duplicates' && (it.alreadyInLibrary || (!it.duplicateGroupKey && !it.duplicateOfExistingWorkId))) return false;
      if (nextTab === 'existing' && !it.alreadyInLibrary) return false;
      return true;
    });
    const idx = listAfterTab.findIndex((x) => x.id === itemId);
    if (idx >= 0) setPage(Math.floor(idx / PAGE_SIZE));
  };

  const startConfirmWalkthrough = () => {
    const first = confirmQueue[0];
    if (!first) return;
    setSearch('');
    setTab(first.confidence === 'review' ? 'review' : 'unmatched');
    setWalkthroughMode(true);
    setEditingId(first.id);
    setPage(0);
  };

  const applyManualMatch = (itemId: string, candidate: MatchCandidate) => {
    const remaining = confirmQueue.filter((x) => x.id !== itemId);
    setOverrides((o) => ({ ...o, [itemId]: candidate }));
    setSelected((s) => ({ ...s, [itemId]: true }));
    toast(`Confirmed “${candidate.title}${candidate.year ? ` (${candidate.year})` : ''}”.`);
    if (walkthroughMode && remaining.length > 0) {
      openConfirmFor(remaining[0]!.id, true);
    } else {
      setEditingId(null);
      setWalkthroughMode(false);
    }
  };

  const skipToNextConfirm = (currentId: string) => {
    if (confirmQueue.length <= 1) { setEditingId(null); setWalkthroughMode(false); return; }
    const idx = confirmQueue.findIndex((x) => x.id === currentId);
    const next = confirmQueue[(idx + 1) % confirmQueue.length]!;
    openConfirmFor(next.id, true);
  };

  const resolveDuplicatesKeepBest = () => {
    const nextSel = { ...selected };
    const nextPer = { ...perItem };
    for (const it of effectiveItems) {
      if (!it.duplicateGroupKey && !it.duplicateOfExistingWorkId) continue;
      if (it.duplicateOfExistingWorkId) {
        nextSel[it.id] = false;
        nextPer[it.id] = { ...nextPer[it.id], duplicateMode: 'skip' };
      } else if (it.recommendedBest) {
        nextSel[it.id] = true;
        nextPer[it.id] = { ...nextPer[it.id], duplicateMode: 'replace' };
      } else {
        nextSel[it.id] = false;
        nextPer[it.id] = { ...nextPer[it.id], duplicateMode: 'skip' };
      }
    }
    setSelected(nextSel);
    setPerItem(nextPer);
    toast('Selected the highest-quality copy for each duplicate group.');
  };

  const ignoreFolder = async (it: ScanItem) => {
    try {
      await api('/library-import/ignore', { json: { path: it.path } });
      setHiddenPaths((prev) => new Set(prev).add(it.path));
      setSelected((s) => ({ ...s, [it.id]: false }));
      if (editingId === it.id) setEditingId(null);
      if (optionsRowId === it.id) setOptionsRowId(null);
      reloadIgnored();
      toast(`Ignored “${it.name}”. It won’t appear in future scans.`);
    } catch (err) {
      toast((err as Error).message);
    }
  };

  const unignoreFolder = async (p: string) => {
    await api(`/library-import/ignored?path=${encodeURIComponent(p)}`, { method: 'DELETE' }).catch(() => undefined);
    setHiddenPaths((prev) => { const n = new Set(prev); n.delete(p); return n; });
    reloadIgnored();
    toast('Removed from ignored folders.');
  };

  const selectAllReady = () => {
    const next = { ...selected };
    for (const it of effectiveItems) {
      if (!it.alreadyInLibrary && it.match && ['exact', 'high', 'manual'].includes(it.confidence)) next[it.id] = true;
    }
    setSelected(next);
  };

  const clearSelection = () => {
    const next: Record<string, boolean> = {};
    for (const it of effectiveItems) next[it.id] = false;
    setSelected(next);
  };

  const buildApplyPayloadItems = () => selectedItems.map((it) => {
    const ov = perItem[it.id];
    return {
      path: it.path,
      isLooseFile: it.isLooseFile,
      ...(it.loosePaths?.length ? { loosePaths: it.loosePaths } : {}),
      ...(ov?.targetId !== undefined ? { targetId: ov.targetId } : {}),
      ...(ov?.monitored !== undefined ? { monitored: ov.monitored } : {}),
      ...(ov?.monitorPreset ? { monitorPreset: ov.monitorPreset } : {}),
      ...(ov?.duplicateMode ? { duplicateMode: ov.duplicateMode } : {}),
      match: {
        provider: it.match!.provider,
        id: it.match!.id,
        title: it.match!.title,
        year: it.match!.year,
        posterPath: it.match!.posterPath ?? null,
        overview: it.match!.overview ?? null,
        aliases: it.match!.aliases,
      },
    };
  });

  const loadOrganizePreview = async () => {
    if (!summary || !selectedItems.length) return;
    setPreviewBusy(true);
    try {
      const p = await api<OrganizePreview>('/library-import/organize-preview', {
        json: { rootPath: summary.path, kind: summary.kind, items: buildApplyPayloadItems() },
      });
      setOrganizePreview(p);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setPreviewBusy(false);
    }
  };

  const runImport = async () => {
    if (!summary || !selectedItems.length) return;
    setSubmitting(true);
    setOrganizePreview(null);
    try {
      await api('/library-import/apply', {
        json: {
          sessionId: summary.id,
          rootPath: summary.path,
          kind: summary.kind,
          addRootFolder,
          organizeLooseFiles: !organizeWithNaming && (summary.kind === 'movie' || summary.kind === 'series') ? organizeLooseFiles : false,
          organizeWithNaming,
          monitored: summary.kind === 'series' ? monitorPreset !== 'none' : monitored,
          ...(summary.kind === 'series' ? { monitorPreset } : {}),
          targetId: targetId || null,
          async: true,
          items: buildApplyPayloadItems(),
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
        Starting from scratch with an existing media collection? Point Muse 360 at your folder — it reads embedded IDs, <code>.nfo</code> files, container &amp; audio tags, nested collections, and loose files, flags duplicates, and pops open full cover art whenever a title needs confirmation.
      </p>

      {/* ---------- Stage 1: Setup card ---------- */}
      {(!summary || summary.phase === 'cancelled' || summary.phase === 'error') && (
        <>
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
              <span><strong>Deep matching</strong> — reads <code>{'{tmdb-…}'}</code>, <code>.nfo</code>, container/audio tags, TVDB romaji &amp; discography cross-checks</span>
              <span><strong>Smart layouts</strong> — handles loose movies &amp; grouped TV episodes, <code>A–Z</code> collections, and skips NAS junk (<code>@eaDir</code>, <code>#recycle</code>)</span>
              <span><strong>Visual confirmation</strong> — multiple matches open full cover art with <code>1–6</code> keyboard selection and duplicate detection</span>
            </div>
          </section>

          {/* Resumable recent scans */}
          {recentScans && recentScans.length > 0 && (
            <section className="libimp-card libimp-recent">
              <div className="libimp-progress-head">
                <h2 className="libimp-summary-title">Resume a recent scan</h2>
                {ignoredPaths && ignoredPaths.length > 0 && (
                  <button type="button" className="link-btn" onClick={() => setShowIgnored((v) => !v)}>
                    {showIgnored ? 'Hide' : 'Manage'} ignored folders ({ignoredPaths.length})
                  </button>
                )}
              </div>
              <ul className="rows">
                {recentScans.map((rs) => (
                  <li key={rs.id} className="row">
                    <div className="row-main">
                      <span className="row-title"><code>{rs.path}</code></span>
                      <small className="muted">
                        {{ movie: 'Movies', series: 'TV shows', music: 'Music' }[rs.kind]} · {rs.counts.total.toLocaleString()} items
                        {rs.counts.review ? ` · ${rs.counts.review} needing confirmation` : ''} · {rs.phase === 'done' ? 'Imported' : 'Ready to review'} · {ago(rs.updatedAt)}
                      </small>
                    </div>
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => void hydrateSession(rs.id, true)}>
                      {rs.phase === 'done' ? 'View summary' : 'Resume review'}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {(!recentScans || !recentScans.length) && ignoredPaths && ignoredPaths.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <button type="button" className="link-btn" onClick={() => setShowIgnored((v) => !v)}>
                {showIgnored ? 'Hide' : 'Manage'} ignored folders ({ignoredPaths.length})
              </button>
            </div>
          )}

          {showIgnored && ignoredPaths && ignoredPaths.length > 0 && (
            <section className="libimp-card libimp-recent">
              <h3 className="libimp-summary-title">Ignored folders</h3>
              <ul className="rows">
                {ignoredPaths.map((p) => (
                  <li key={p} className="row">
                    <div className="row-main"><code>{p}</code></div>
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => void unignoreFolder(p)}>Un-ignore</button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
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
                <small className="muted">Needs confirmation</small>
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
            {summary.importResult.skipped > 0 ? ` (${summary.importResult.skipped.toLocaleString()} updated/skipped)` : ''}
            {' '}and indexed <strong>{plural(summary.importResult.files, 'file')}</strong>
            {summary.importResult.moved > 0 ? `, organizing ${plural(summary.importResult.moved, 'file')}` : ''}.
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
                  {plural(effectiveItems.length, kindInfo.noun, kindInfo.plural)} found in <code>{summary.path}</code>
                </h2>
                <p className="muted">
                  {bytes(stats.totalSize)} across {plural(effectiveItems.reduce((s, i) => s + i.fileCount, 0), 'media file')}
                  {' '}· scanned in {formatDuration(summary.elapsedMs)} · progress saved automatically
                </p>
              </div>
            </div>
            <div className="toolbar">
              {ignoredPaths && ignoredPaths.length > 0 && (
                <button type="button" className="pill pill-glass" onClick={() => setShowIgnored((v) => !v)}>
                  Ignored ({ignoredPaths.length})
                </button>
              )}
              <button type="button" className="pill pill-glass" onClick={() => void startScan(undefined, summary.path, summary.kind)}>Rescan</button>
              <button type="button" className="pill pill-glass" onClick={resetToSetup}>Change folder</button>
            </div>
          </section>

          {showIgnored && ignoredPaths && ignoredPaths.length > 0 && (
            <section className="libimp-card libimp-recent" style={{ marginBottom: 14 }}>
              <h3 className="libimp-summary-title">Ignored folders</h3>
              <ul className="rows">
                {ignoredPaths.map((p) => (
                  <li key={p} className="row">
                    <div className="row-main"><code>{p}</code></div>
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => void unignoreFolder(p)}>Un-ignore</button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {!effectiveItems.length ? (
            <div className="empty-card">
              <p className="empty">No {kindInfo.plural} were found in <code>{summary.path}</code>. Check that you selected the right media type and folder.</p>
            </div>
          ) : (
            <>
              {/* Needs confirmation walkthrough callout */}
              {confirmQueue.length > 0 && (
                <section className="libimp-confirm-banner" role="region" aria-label="Titles needing confirmation">
                  <div>
                    <strong>{plural(confirmQueue.length, kindInfo.noun, kindInfo.plural)} need confirmation</strong>
                    <p className="muted">
                      Multiple possible titles were found on disk. Open the cover-art chooser to pick with one click (or press <code>1–6</code>).
                    </p>
                  </div>
                  <button type="button" className="pill pill-white" onClick={startConfirmWalkthrough}>
                    Review covers ({confirmQueue.length})
                  </button>
                </section>
              )}

              {/* Duplicate warning callout */}
              {stats.duplicates > 0 && (
                <section className="libimp-dupe-banner" role="region" aria-label="Duplicate matches detected">
                  <div>
                    <strong>{plural(stats.duplicates, 'duplicate match')} detected</strong>
                    <p className="muted">
                      Multiple folders or files matched the same title (or an existing library entry). Keep the highest quality, import extras as separate versions, or skip them.
                    </p>
                  </div>
                  <div className="toolbar">
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => setTab('duplicates')}>Show duplicates</button>
                    <button type="button" className="pill pill-white pill-sm" onClick={resolveDuplicatesKeepBest}>Keep best quality only</button>
                  </div>
                </section>
              )}

              {/* Import Defaults Bar */}
              <section className="libimp-card libimp-defaults">
                <div className="libimp-default-field">
                  <label htmlFor="libimp-target">Quality target</label>
                  <select id="libimp-target" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                    <option value="">Default quality target</option>
                    {targets?.map((t) => <option key={t.id} value={t.id}>{t.name}{t.isDefault ? ' (default)' : ''}</option>)}
                  </select>
                </div>

                {summary.kind === 'series' ? (
                  <div className="libimp-default-field">
                    <label htmlFor="libimp-preset">Monitor preset</label>
                    <select id="libimp-preset" value={monitorPreset} onChange={(e) => setMonitorPreset(e.target.value as MonitorPreset)}>
                      {MONITOR_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                    </select>
                  </div>
                ) : (
                  <label className="switch">
                    <input type="checkbox" checked={monitored} onChange={(e) => setMonitored(e.target.checked)} />
                    <span>Monitor imported {kindInfo.plural}</span>
                  </label>
                )}

                <label className="switch">
                  <input type="checkbox" checked={addRootFolder} onChange={(e) => setAddRootFolder(e.target.checked)} />
                  <span>Watch as a library folder</span>
                </label>

                <label className="switch">
                  <input type="checkbox" checked={organizeWithNaming} onChange={(e) => { setOrganizeWithNaming(e.target.checked); if (!e.target.checked) setOrganizePreview(null); }} />
                  <span>Organize with Naming Studio format</span>
                </label>

                {organizeWithNaming && (
                  <button type="button" className="pill pill-glass pill-sm" disabled={previewBusy || !selectedItems.length} onClick={() => void loadOrganizePreview()}>
                    {previewBusy ? 'Building preview…' : 'Preview renames'}
                  </button>
                )}

                {!organizeWithNaming && (summary.kind === 'movie' || summary.kind === 'series') && stats.loose > 0 && (
                  <label className="switch">
                    <input type="checkbox" checked={organizeLooseFiles} onChange={(e) => setOrganizeLooseFiles(e.target.checked)} />
                    <span>Organize {plural(stats.loose, 'loose item')} into folders</span>
                  </label>
                )}
              </section>

              {organizePreview && (
                <OrganizePreviewDrawer preview={organizePreview} onClose={() => setOrganizePreview(null)} />
              )}

              {/* Filter Tabs & Search */}
              <div className="libimp-toolbar">
                <div className="chips" role="tablist" aria-label="Filter matches">
                  <button role="tab" aria-selected={tab === 'all'} aria-pressed={tab === 'all'} onClick={() => setTab('all')}>
                    All <span className="libimp-cnt">{effectiveItems.length.toLocaleString()}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'ready'} aria-pressed={tab === 'ready'} onClick={() => setTab('ready')}>
                    Ready <span className="libimp-cnt s-available">{stats.ready.toLocaleString()}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'review'} aria-pressed={tab === 'review'} onClick={() => setTab('review')}>
                    Needs confirmation <span className={`libimp-cnt ${stats.review ? 's-wanted' : ''}`}>{stats.review.toLocaleString()}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'unmatched'} aria-pressed={tab === 'unmatched'} onClick={() => setTab('unmatched')}>
                    Unmatched <span className={`libimp-cnt ${stats.unmatched ? 's-problem' : ''}`}>{stats.unmatched.toLocaleString()}</span>
                  </button>
                  {stats.duplicates > 0 && (
                    <button role="tab" aria-selected={tab === 'duplicates'} aria-pressed={tab === 'duplicates'} onClick={() => setTab('duplicates')}>
                      Duplicates <span className="libimp-cnt s-wanted">{stats.duplicates.toLocaleString()}</span>
                    </button>
                  )}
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
                  <button type="button" className="link-btn" onClick={clearSelection}>Clear</button>
                </div>
              </div>

              {/* Match Rows */}
              <div className="libimp-list">
                {!visible.length ? (
                  <div className="empty-card"><p className="empty">No items match this filter.</p></div>
                ) : visible.map((it) => {
                  const ov = perItem[it.id];
                  const isDupe = !it.alreadyInLibrary && Boolean(it.duplicateGroupKey || it.duplicateOfExistingWorkId);
                  const isOn = Boolean(selected[it.id]) && !it.alreadyInLibrary && Boolean(it.match) && ov?.duplicateMode !== 'skip';
                  const isEditing = editingId === it.id;
                  const showRowOpts = optionsRowId === it.id;
                  const needsConfirm = !it.alreadyInLibrary && (it.confidence === 'review' || it.confidence === 'unmatched');
                  const totalCovers = (it.match ? 1 : 0) + it.alternatives.length;
                  const queueIdx = confirmQueue.findIndex((x) => x.id === it.id);
                  const hasCustomOverrides = Boolean(ov?.targetId !== undefined || ov?.monitored !== undefined || ov?.monitorPreset);
                  const metaParts = [
                    it.kind === 'series'
                      ? `${plural(it.seasonCount, 'season')} · ${plural(it.fileCount, 'episode')}`
                      : it.kind === 'music'
                        ? `${plural(it.albumCount, 'album')} · ${plural(it.fileCount, 'track')}`
                        : plural(it.fileCount, 'file'),
                    bytes(it.totalBytes),
                  ];

                  return (
                    <article key={it.id} className={`libimp-row ${isOn ? 'is-on' : ''} ${isEditing ? 'is-expanded' : ''} ${it.alreadyInLibrary ? 'is-existing' : ''} conf-${it.confidence}`}>
                      <div className="libimp-row-check">
                        <input
                          type="checkbox"
                          checked={isOn}
                          disabled={it.alreadyInLibrary || !it.match}
                          aria-label={`Select ${it.name}`}
                          onChange={(e) => {
                            const on = e.target.checked;
                            setSelected((s) => ({ ...s, [it.id]: on }));
                            if (on && ov?.duplicateMode === 'skip') {
                              setPerItem((p) => ({ ...p, [it.id]: { ...p[it.id], duplicateMode: 'replace' } }));
                            }
                          }}
                        />
                      </div>

                      {/* On disk */}
                      <div className="libimp-col-disk">
                        <div className="libimp-disk-title">
                          <span className="libimp-folder-name" title={it.path}>{it.name}</span>
                          {it.isLooseFile && <span className="tag tag-info">{it.kind === 'series' ? 'Loose episodes' : 'Loose file'}</span>}
                          {it.quality && <span className="q-chip">{it.quality}</span>}
                          {isDupe && (
                            <span className={`libimp-badge ${it.recommendedBest ? 'libimp-badge-ok' : 'libimp-badge-warn'}`}>
                              {it.duplicateOfExistingWorkId ? 'In library (other folder)' : it.recommendedBest ? 'Duplicate · Best' : 'Duplicate'}
                            </span>
                          )}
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
                            <button
                              type="button"
                              className="libimp-thumb-btn"
                              disabled={it.alreadyInLibrary}
                              onClick={() => openConfirmFor(it.id, false)}
                              aria-label={`Choose cover art for ${it.name}`}
                            >
                              <MatchThumb title={it.match.title} posterPath={it.match.posterPath} kind={it.kind} />
                              {needsConfirm && totalCovers > 1 && (
                                <span className="libimp-thumb-count" aria-hidden="true">+{totalCovers - 1}</span>
                              )}
                            </button>
                            <div className="libimp-match-info">
                              <div className="libimp-match-head">
                                <strong>{it.match.title}</strong>
                                {it.match.year && <span className="muted">{it.match.year}</span>}
                                {it.match.rating ? <span className="muted libimp-mini-rating">★ {it.match.rating.toFixed(1)}</span> : null}
                                {it.match.countries?.[0] && <span className="tag">{it.match.countries[0]}</span>}
                                {hasCustomOverrides && <span className="tag tag-info">Custom</span>}
                              </div>
                              {it.match.originalTitle && <small className="muted block">{it.match.originalTitle}</small>}
                              {it.match.disambiguation && <small className="muted block">{it.match.disambiguation}</small>}
                              {it.reason && <small className="libimp-reason block">{it.reason}</small>}
                              {isDupe && (
                                <div className="libimp-dupe-inline">
                                  <select
                                    aria-label={`Duplicate handling for ${it.name}`}
                                    value={ov?.duplicateMode ?? (isOn ? 'replace' : 'skip')}
                                    onChange={(e) => {
                                      const mode = e.target.value as DuplicateMode;
                                      setPerItem((p) => ({ ...p, [it.id]: { ...p[it.id], duplicateMode: mode } }));
                                      setSelected((s) => ({ ...s, [it.id]: mode !== 'skip' }));
                                    }}
                                  >
                                    <option value="replace">Import normally</option>
                                    <option value="version">Keep as extra version</option>
                                    <option value="skip">Skip duplicate</option>
                                  </select>
                                </div>
                              )}
                            </div>
                          </div>
                        ) : (
                          <div className="libimp-unmatched-box">
                            <span className="s-problem">Needs confirmation — no automatic match</span>
                            {it.reason && <small className="muted block">{it.reason}</small>}
                          </div>
                        )}
                      </div>

                      {/* Confidence & actions */}
                      <div className="libimp-col-status">
                        {it.alreadyInLibrary ? (
                          <span className="libimp-badge libimp-badge-muted">In library</span>
                        ) : it.confidence === 'manual' ? (
                          <span className="libimp-badge libimp-badge-manual">Confirmed</span>
                        ) : it.confidence === 'exact' ? (
                          <span className="libimp-badge libimp-badge-ok">Exact · {it.match?.score ?? 100}%</span>
                        ) : it.confidence === 'high' ? (
                          <span className="libimp-badge libimp-badge-ok">High · {it.match?.score}%</span>
                        ) : it.confidence === 'review' ? (
                          <button
                            type="button"
                            className="libimp-badge libimp-badge-warn libimp-badge-btn"
                            aria-expanded={isEditing}
                            onClick={() => isEditing ? setEditingId(null) : openConfirmFor(it.id, false)}
                          >
                            Needs confirmation{totalCovers > 1 ? ` · ${totalCovers} matches` : ''}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="libimp-badge libimp-badge-err libimp-badge-btn"
                            aria-expanded={isEditing}
                            onClick={() => isEditing ? setEditingId(null) : openConfirmFor(it.id, false)}
                          >
                            Needs confirmation
                          </button>
                        )}

                        {!it.alreadyInLibrary && (
                          <div className="libimp-row-btns">
                            <button
                              type="button"
                              className={`pill pill-sm ${needsConfirm && !isEditing ? 'pill-white' : 'pill-glass'}`}
                              aria-expanded={isEditing}
                              onClick={() => {
                                if (isEditing) { setEditingId(null); setWalkthroughMode(false); }
                                else openConfirmFor(it.id, false);
                              }}
                            >
                              {isEditing ? 'Close' : needsConfirm ? 'Choose match' : 'Change'}
                            </button>
                            <button
                              type="button"
                              className="pill pill-glass pill-sm"
                              aria-expanded={showRowOpts}
                              onClick={() => setOptionsRowId(showRowOpts ? null : it.id)}
                              title="Per-title quality, monitoring, or ignore"
                            >
                              {showRowOpts ? 'Hide' : '•••'}
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Per-title override & ignore drawer */}
                      {showRowOpts && !it.alreadyInLibrary && (
                        <div className="libimp-row-opts">
                          <div className="libimp-default-field">
                            <label>Quality target</label>
                            <select
                              value={ov?.targetId ?? ''}
                              onChange={(e) => setPerItem((p) => ({ ...p, [it.id]: { ...p[it.id], targetId: e.target.value || undefined } }))}
                            >
                              <option value="">Use import default</option>
                              {targets?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                            </select>
                          </div>
                          {it.kind === 'series' ? (
                            <div className="libimp-default-field">
                              <label>Monitor preset</label>
                              <select
                                value={ov?.monitorPreset ?? ''}
                                onChange={(e) => setPerItem((p) => ({ ...p, [it.id]: { ...p[it.id], monitorPreset: (e.target.value || undefined) as MonitorPreset | undefined } }))}
                              >
                                <option value="">Use import default</option>
                                {MONITOR_PRESETS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                              </select>
                            </div>
                          ) : (
                            <label className="switch">
                              <input
                                type="checkbox"
                                checked={ov?.monitored ?? monitored}
                                onChange={(e) => setPerItem((p) => ({ ...p, [it.id]: { ...p[it.id], monitored: e.target.checked } }))}
                              />
                              <span>Monitor this {kindInfo.noun}</span>
                            </label>
                          )}
                          <button type="button" className="pill pill-glass pill-sm libimp-ignore-btn" onClick={() => void ignoreFolder(it)}>
                            Ignore folder permanently
                          </button>
                        </div>
                      )}

                      {/* Full-width inline cover-art pop-up chooser */}
                      {isEditing && (
                        <div className="libimp-popup-slot">
                          <ConfirmMatchPopup
                            item={it}
                            noun={kindInfo.noun}
                            queuePosition={queueIdx >= 0 ? queueIdx + 1 : undefined}
                            queueTotal={queueIdx >= 0 ? confirmQueue.length : undefined}
                            onSelect={(c) => applyManualMatch(it.id, c)}
                            onSkipNext={queueIdx >= 0 && confirmQueue.length > 1 ? () => skipToNextConfirm(it.id) : undefined}
                            onClose={() => { setEditingId(null); setWalkthroughMode(false); }}
                          />
                        </div>
                      )}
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
                    {organizeWithNaming ? ' · Naming Studio organize ON'
                      : organizeLooseFiles && selectedLoose > 0 ? ` · ${plural(selectedLoose, 'loose item')} will be organized` : ''}
                    {' '}· {summary.kind === 'series' ? MONITOR_PRESETS.find((m) => m.id === monitorPreset)?.label : (monitored ? 'Monitored' : 'Unmonitored')}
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
