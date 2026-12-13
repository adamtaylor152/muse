// First-class from-scratch Library Import workspace (v3):
// - Server folder browser, multi-folder /media auto-detect, persistent resumable scan sessions (?session=<id>), and ignored-folder manager.
// - Live SSE progress for multi-thousand-item scans with multi-signal auto-matching (embedded IDs, .nfo, tags, runtime tie-break, TVDB, discography).
// - True server-side pagination + delta edit saves + server-side session apply so 25,000+ item libraries stay instant.
// - Rich inline "Needs confirmation" full-cover-art chooser with keyboard shortcuts (1–6, /, S, Esc).
// - Wrong media-type guard, duplicate & multi-version detection, TV episode preview & auto anime ordering,
//   Blu-ray/DVD disc rip badges, bulk tags, optional background MediaInfo probe, Naming Studio preview, and live post-import enrichment progress.
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ago, api, bytes, useApi, useLive } from './api.ts';
import { hue, tmdbImg } from './data.ts';
import { desktopBridge } from './desktop.ts';
import { reloadLibrary, toast } from './library.ts';
import { Icon } from './ui.tsx';

type ImportKind = 'movie' | 'series' | 'music';
type MatchConfidence = 'exact' | 'high' | 'review' | 'unmatched' | 'manual';
type FilterTab = 'all' | 'ready' | 'review' | 'unmatched' | 'duplicates' | 'existing';
type MonitorPreset = 'all' | 'future' | 'missing' | 'first-season' | 'latest-season' | 'none';
type DuplicateMode = 'replace' | 'version' | 'skip';
type EpisodeOrdering = 'aired' | 'dvd' | 'absolute';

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

type EpisodeAnalysis = {
  parsedCount: number;
  unparsedCount: number;
  numberingStyle: 'aired' | 'absolute' | 'daily' | 'mixed' | 'unknown';
  suggestedOrdering?: EpisodeOrdering;
  parsedSamples: { file: string; label: string }[];
  unparsedSamples: string[];
};

type KindHint = {
  suggestedKind: ImportKind;
  reason: string;
};

type PerItemOverride = {
  targetId?: string | null;
  monitored?: boolean;
  monitorPreset?: MonitorPreset | null;
  ordering?: EpisodeOrdering | null;
  duplicateMode?: DuplicateMode;
  tags?: string[];
};

type ScanItem = {
  id: string;
  path: string;
  relPath: string;
  name: string;
  kind: ImportKind;
  isLooseFile: boolean;
  loosePaths?: string[];
  flatAlbumDirs?: string[];
  discRip?: 'bluray' | 'dvd' | null;
  isCompilation?: boolean;
  fileCount: number;
  seasonCount: number;
  albumCount: number;
  totalBytes: number;
  quality: string | null;
  sampleFiles: string[];
  episodeAnalysis?: EpisodeAnalysis;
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
  selected?: boolean;
  perItem?: PerItemOverride | null;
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

type SessionStats = {
  total: number;
  ready: number;
  review: number;
  unmatched: number;
  duplicates: number;
  existing: number;
  loose: number;
  totalSize: number;
  totalFiles: number;
  matchPct: number;
  selectedCount: number;
  selectedFiles: number;
  selectedBytes: number;
  selectedLoose: number;
  confirmCount: number;
};

type ImportResult = {
  imported: number;
  skipped: number;
  files: number;
  moved: number;
  failed: string[];
  rootFolderId: string | null;
  workIds?: string[];
  probeQueued?: number;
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
  kindHint?: KindHint;
  elapsedMs: number;
  etaMs: number;
  importResult?: ImportResult;
};

type SessionPage = SessionSummary & {
  stats: SessionStats;
  confirmQueueIds: string[];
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

type DetectedSubfolder = {
  path: string;
  name: string;
  kind: ImportKind;
  estimatedItems: number;
  reason: string;
};

type BatchQueueItem = {
  path: string;
  name: string;
  kind: ImportKind;
  status: 'pending' | 'active' | 'done';
  sessionId?: string;
};

type InspectResult = {
  id: string;
  path: string;
  name: string;
  files: { relPath: string; size: number }[];
  mediaInfo: {
    resolution?: string;
    videoCodec?: string;
    hdr?: string[];
    audioCodecs?: string[];
    audioChannels?: string;
    atmos?: boolean;
    durationSec?: number;
    subtitleLanguages?: string[];
    musicFormat?: string;
  } | null;
  containerTags: {
    title?: string;
    year?: number;
    artist?: string;
    albumArtist?: string;
    album?: string;
    aliases: Alias[];
  } | null;
  nfo: { title: string | null; year: number | null; aliases: Alias[] };
};

type UnmappedEpisodesResult = {
  unmappedCount: number;
  groups: {
    workId: string;
    title: string;
    year: number | null;
    files: { id: string; path: string; name: string; size: number }[];
    units: { id: string; season: number; episode: number; title: string }[];
  }[];
};

type EnrichmentStatus = {
  total: number;
  done: number;
  running: number;
  queued: number;
  failed: number;
  pct: number;
  breakdown: {
    metadata: { done: number; total: number };
    episodes: { done: number; total: number };
    probe: { done: number; total: number };
  };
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

const EMPTY_STATS: SessionStats = {
  total: 0, ready: 0, review: 0, unmatched: 0, duplicates: 0, existing: 0, loose: 0,
  totalSize: 0, totalFiles: 0, matchPct: 100, selectedCount: 0, selectedFiles: 0, selectedBytes: 0, selectedLoose: 0, confirmCount: 0,
};

const KIND_META: { id: ImportKind; label: string; noun: string; plural: string; hint: string; libraryTo: string; accent: string }[] = [
  { id: 'movie', label: 'Movies', noun: 'movie', plural: 'movies', hint: 'Subfolders, nested collections, disc rips, or loose files', libraryTo: '/movies', accent: 'cyan' },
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

const normalizeTag = (raw: string) =>
  raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '');

function readUrlParams(): { path: string; kind: ImportKind; autostart: boolean; session: string; reselect: boolean } {
  const hash = location.hash;
  const qIdx = hash.indexOf('?');
  const sp = new URLSearchParams(qIdx >= 0 ? hash.slice(qIdx + 1) : location.search);
  const k = sp.get('kind');
  const kind: ImportKind = k === 'series' || k === 'music' ? k : 'movie';
  return {
    path: sp.get('path') ?? '',
    kind,
    autostart: sp.get('autostart') === '1',
    session: sp.get('session') ?? '',
    reselect: sp.get('reselect') === '1',
  };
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

function FolderBrowser({
  initialPath,
  onPick,
  onDetect,
  onClose,
}: {
  initialPath: string;
  onPick: (p: string) => void;
  onDetect: (p: string) => void;
  onClose: () => void;
}) {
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
          <code className="libimp-code">{data ? (data.path || 'Drives') : (cur || '/')}</code>
        </div>
        <div className="libimp-browser-actions">
          {desktopBridge() && (
            <button
              type="button"
              className="pill pill-glass pill-sm"
              onClick={async () => {
                const chosen = await desktopBridge()!.pickFolder(data?.path || undefined);
                if (chosen) { onPick(chosen); onClose(); }
              }}
            >
              Choose folder…
            </button>
          )}
          {data?.path && (
            <button type="button" className="pill pill-glass pill-sm" onClick={() => { onPick(data.path); onDetect(data.path); onClose(); }}>
              Detect subfolders
            </button>
          )}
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
  sessionId,
  item,
  noun,
  queuePosition,
  queueTotal,
  onSelect,
  onSkipNext,
  onClose,
}: {
  sessionId: string;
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
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRetryTick, setSearchRetryTick] = useState(0);
  const [searching, setSearching] = useState(false);
  const [inspectOpen, setInspectOpen] = useState(false);
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectData, setInspectData] = useState<InspectResult | null>(null);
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
    setSearchError(null);
    setInspectOpen(false);
    setInspectData(null);
    if (!suggested.length) inputRef.current?.focus();
  }, [item.id, item.parsedTitle, item.parsedYear, suggested.length]);

  const toggleInspect = async () => {
    if (inspectOpen) { setInspectOpen(false); return; }
    setInspectOpen(true);
    if (inspectData) return;
    setInspectLoading(true);
    try {
      const data = await api<InspectResult>(`/library-import/${sessionId}/inspect/${encodeURIComponent(item.id)}`);
      setInspectData(data);
    } catch {
      setInspectData(null);
    } finally {
      setInspectLoading(false);
    }
  };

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
      setSearchError(null);
      setSearching(false);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      setSearching(true);
      setSearchError(null);
      api<MatchCandidate[]>(`/library-import/search?kind=${item.kind}&q=${encodeURIComponent(term)}`)
        .then((res) => { if (live) { setSearchHits(res); setSearchError(null); } })
        .catch((err: Error) => {
          if (live) {
            setSearchHits([]);
            setSearchError(err.message || 'Metadata search failed. Try again shortly.');
          }
        })
        .finally(() => { if (live) setSearching(false); });
    }, 220);
    return () => { live = false; clearTimeout(t); };
  }, [query, item.kind, searchRetryTick]);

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
          <button type="button" className="pill pill-glass pill-sm" aria-expanded={inspectOpen} onClick={() => void toggleInspect()}>
            {inspectOpen ? 'Hide files' : 'Inspect files'}
          </button>
          {onSkipNext && (
            <button type="button" className="pill pill-glass pill-sm" onClick={onSkipNext}>Skip to next →</button>
          )}
          <button type="button" className="pill pill-glass pill-sm" onClick={onClose}>Close</button>
        </div>
      </div>

      {inspectOpen && (
        <div className="libimp-inspect-box" role="region" aria-label="Folder and file inspection">
          {inspectLoading ? (
            <p className="muted">Inspecting files &amp; container metadata…</p>
          ) : !inspectData ? (
            <p className="muted">Couldn’t inspect files for this folder.</p>
          ) : (
            <>
              <div className="libimp-inspect-pills">
                {inspectData.mediaInfo?.resolution && <span className="q-chip">{inspectData.mediaInfo.resolution}</span>}
                {inspectData.mediaInfo?.videoCodec && <span className="libimp-sig">{inspectData.mediaInfo.videoCodec.toUpperCase()}</span>}
                {inspectData.mediaInfo?.hdr?.length ? <span className="libimp-sig">{inspectData.mediaInfo.hdr.join(' / ').toUpperCase()}</span> : null}
                {inspectData.mediaInfo?.audioCodecs?.length ? (
                  <span className="libimp-sig">
                    {inspectData.mediaInfo.audioCodecs[0]!.toUpperCase()}
                    {inspectData.mediaInfo.audioChannels ? ` ${inspectData.mediaInfo.audioChannels}` : ''}
                    {inspectData.mediaInfo.atmos ? ' Atmos' : ''}
                  </span>
                ) : null}
                {inspectData.mediaInfo?.durationSec ? (
                  <span className="libimp-sig">{Math.round(inspectData.mediaInfo.durationSec / 60)} min</span>
                ) : null}
                {inspectData.mediaInfo?.subtitleLanguages?.length ? (
                  <span className="libimp-sig">Subs: {inspectData.mediaInfo.subtitleLanguages.slice(0, 5).join(', ')}</span>
                ) : null}
                {inspectData.containerTags?.title && (
                  <span className="libimp-sig">Container title: “{inspectData.containerTags.title}”</span>
                )}
                {inspectData.containerTags?.albumArtist && (
                  <span className="libimp-sig">Album artist: “{inspectData.containerTags.albumArtist}”</span>
                )}
                {inspectData.nfo.title && (
                  <span className="libimp-sig">NFO: “{inspectData.nfo.title}{inspectData.nfo.year ? ` (${inspectData.nfo.year})` : ''}”</span>
                )}
              </div>
              {inspectData.files.length > 0 && (
                <ul className="libimp-inspect-files">
                  {inspectData.files.map((f) => (
                    <li key={f.relPath}>
                      <code title={f.relPath}>{f.relPath}</code>
                      <small className="muted">{bytes(f.size)}</small>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}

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
      ) : searchError && isSearchingMode ? (
        <div className="libimp-popup-empty" role="alert">
          <p>{searchError}</p>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.5rem' }}>
            <button type="button" className="pill pill-glass pill-sm" onClick={() => setSearchRetryTick((n) => n + 1)}>
              Retry search
            </button>
            <Link to="/settings" className="pill pill-glass pill-sm">
              Open Settings
            </Link>
          </div>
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
            {' '}Matching sidecars (<code>.srt</code>, <code>.nfo</code>) move along automatically, empty folders are tidied up, disc rips stay intact, and moves can be undone from Activity.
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

/** Live post-import enrichment progress bar (metadata, episode lists, MediaInfo probing). */
function EnrichmentProgress({ sessionId, onFinished }: { sessionId: string; onFinished?: () => void }) {
  const [status, setStatus] = useState<EnrichmentStatus | null>(null);
  const finishedOnce = useRef(false);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    finishedOnce.current = false;
    const poll = async () => {
      try {
        const res = await api<EnrichmentStatus>(`/library-import/${sessionId}/enrichment`);
        if (!live) return;
        setStatus(res);
        if (res.total > 0 && (res.running > 0 || res.queued > 0)) {
          timer = setTimeout(() => void poll(), 2000);
        } else if (!finishedOnce.current) {
          finishedOnce.current = true;
          onFinishedRef.current?.();
        }
      } catch {
        // A transient error must not end the polling: try again, a little slower.
        if (live) timer = setTimeout(() => void poll(), 4000);
      }
    };
    void poll();
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [sessionId]);

  if (!status || status.total === 0) return null;
  const active = status.running > 0 || status.queued > 0;

  return (
    <div className="libimp-enrich-box" role="region" aria-label="Background enrichment progress">
      <div className="libimp-enrich-head">
        <strong>
          {active
            ? `Enriching library in background (${status.done.toLocaleString()} of ${status.total.toLocaleString()})`
            : `Background enrichment complete (${status.done.toLocaleString()} of ${status.total.toLocaleString()})`}
        </strong>
        <span className="muted">{status.pct}%</span>
      </div>
      <div className="libimp-bar" role="progressbar" aria-valuenow={status.pct} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${status.pct}%` }} />
      </div>
      <div className="libimp-enrich-pills">
        {status.breakdown.metadata.total > 0 && (
          <span className="libimp-sig">Posters &amp; metadata: {status.breakdown.metadata.done}/{status.breakdown.metadata.total}</span>
        )}
        {status.breakdown.episodes.total > 0 && (
          <span className="libimp-sig">Episode lists: {status.breakdown.episodes.done}/{status.breakdown.episodes.total}</span>
        )}
        {status.breakdown.probe.total > 0 && (
          <span className="libimp-sig">MediaInfo probe: {status.breakdown.probe.done}/{status.breakdown.probe.total}</span>
        )}
        {status.failed > 0 && (
          <span className="libimp-badge libimp-badge-warn">{plural(status.failed, 'job')} failed</span>
        )}
      </div>
    </div>
  );
}

/** Post-import unmapped TV episode cleanup handoff: maps stubborn OVAs/specials directly via PATCH /api/files/:id. */
function UnmappedEpisodesPanel({ sessionId, refreshKey }: { sessionId: string; refreshKey: number }) {
  const [data, setData] = useState<UnmappedEpisodesResult | null>(null);
  const [busyFileId, setBusyFileId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<UnmappedEpisodesResult>(`/library-import/${sessionId}/unmapped`);
      setData(res);
    } catch {
      setData(null);
    }
  }, [sessionId]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  if (!data || data.unmappedCount === 0) return null;

  const mapFile = async (fileId: string, unitId: string) => {
    if (!unitId) return;
    setBusyFileId(fileId);
    try {
      await api(`/files/${fileId}`, { method: 'PATCH', json: { unitIds: [unitId] } });
      toast('Mapped file to episode.');
      await load();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusyFileId(null);
    }
  };

  return (
    <div className="libimp-unmapped-box" role="region" aria-label="Unmapped episode files">
      <div className="libimp-enrich-head">
        <strong className="s-wanted">{plural(data.unmappedCount, 'episode file')} couldn’t be matched automatically</strong>
        <button type="button" className="link-btn" onClick={() => void load()}>Refresh</button>
      </div>
      <p className="muted" style={{ fontSize: 13 }}>
        Pick the right episode for any specials, OVAs, or unusually named files below.
      </p>
      {data.groups.map((g) => (
        <div key={g.workId} className="libimp-unmapped-group">
          <div className="libimp-unmapped-show">
            <strong>{g.title}{g.year ? ` (${g.year})` : ''}</strong>
            {!g.units.length && <small className="muted">Episode list still syncing…</small>}
          </div>
          <ul className="libimp-unmapped-list">
            {g.files.map((f) => (
              <li key={f.id}>
                <div className="libimp-unmapped-file">
                  <code title={f.path}>{f.name}</code>
                  <small className="muted">{bytes(f.size)}</small>
                </div>
                {g.units.length > 0 && (
                  <select
                    aria-label={`Assign episode for ${f.name}`}
                    defaultValue=""
                    disabled={busyFileId === f.id}
                    onChange={(e) => void mapFile(f.id, e.target.value)}
                  >
                    <option value="">Choose episode…</option>
                    {g.units.map((u) => (
                      <option key={u.id} value={u.id}>
                        S{String(u.season).padStart(2, '0')}E{String(u.episode).padStart(2, '0')} — {u.title}
                      </option>
                    ))}
                  </select>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** Combined Ignored Folders & Custom Glob Patterns manager drawer. */
function IgnoreManagerCard({
  ignoredPaths,
  ignorePatterns,
  onUnignorePath,
  onSavePatterns,
  onClose,
}: {
  ignoredPaths: string[];
  ignorePatterns: string[];
  onUnignorePath: (p: string) => void;
  onSavePatterns: (next: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState('');

  const addPattern = async () => {
    const clean = draft.trim();
    if (!clean) return;
    setDraft('');
    await onSavePatterns([...new Set([...ignorePatterns, clean])]);
  };

  const removePattern = async (pat: string) => {
    await onSavePatterns(ignorePatterns.filter((p) => p !== pat));
  };

  return (
    <section className="libimp-card libimp-recent" style={{ marginBottom: 14 }}>
      <div className="libimp-progress-head">
        <h3 className="libimp-summary-title">Ignored folders &amp; glob patterns</h3>
        <button type="button" className="pill pill-glass pill-sm" onClick={onClose}>Close</button>
      </div>

      <div className="libimp-pattern-wrap">
        <label className="muted" htmlFor="libimp-glob-input" style={{ fontSize: 13 }}>
          Skip any folder or filename matching a glob pattern (e.g. <code>*_sample.*</code>, <code>Trailers</code>, <code>Unsorted*</code>, <code>*.part</code>):
        </label>
        <div className="libimp-path-input-row">
          <input
            id="libimp-glob-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void addPattern(); } }}
            placeholder="Add glob pattern, e.g. Unsorted* or *_preview.mkv…"
          />
          <button type="button" className="pill pill-glass pill-sm" disabled={!draft.trim()} onClick={() => void addPattern()}>
            Add pattern
          </button>
        </div>
        {ignorePatterns.length > 0 && (
          <div className="libimp-pattern-chips">
            {ignorePatterns.map((pat) => (
              <span key={pat} className="libimp-tag-chip">
                <code>{pat}</code>
                <button type="button" aria-label={`Remove pattern ${pat}`} onClick={() => void removePattern(pat)}>×</button>
              </span>
            ))}
          </div>
        )}
      </div>

      {ignoredPaths.length > 0 && (
        <div>
          <small className="muted block" style={{ marginBottom: 6 }}>Ignored folders ({ignoredPaths.length}):</small>
          <ul className="rows">
            {ignoredPaths.map((p) => (
              <li key={p} className="row">
                <div className="row-main"><code>{p}</code></div>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => onUnignorePath(p)}>Un-ignore</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export function LibraryImportPage() {
  const initial = useMemo(() => readUrlParams(), []);
  const { data: rootFolders, reload: reloadRootFolders } = useApi<RootFolder[]>('/root-folders');
  const { data: targets } = useApi<Target[]>('/quality/targets');
  const { data: recentScans, reload: reloadRecent } = useApi<RecentSession[]>('/library-import/sessions');
  const { data: ignoredPaths, reload: reloadIgnored } = useApi<string[]>('/library-import/ignored');
  const { data: ignorePatterns, reload: reloadPatterns } = useApi<string[]>('/library-import/ignore-patterns');

  const [kind, setKind] = useState<ImportKind>(initial.kind);
  const [path, setPath] = useState(() => initial.path || localStorage.getItem('muse.libraryImportPath') || '');
  const [browsing, setBrowsing] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [detectedFolders, setDetectedFolders] = useState<DetectedSubfolder[] | null>(null);
  const [detectedSelected, setDetectedSelected] = useState<Record<string, boolean>>({});
  const [batchQueue, setBatchQueue] = useState<BatchQueueItem[]>([]);
  const [unmappedRefresh, setUnmappedRefresh] = useState(0);
  const [showIgnored, setShowIgnored] = useState(false);
  const [startError, setStartError] = useState<string | undefined>(() =>
    initial.reselect ? 'Your folder path could not be carried across restart — please select the folder again below.' : undefined,
  );
  const [starting, setStarting] = useState(false);
  const [addingRoot, setAddingRoot] = useState(false);

  // Active scan session + server-paginated slice
  const [summary, setSummary] = useState<SessionSummary>();
  const [stats, setStats] = useState<SessionStats>(EMPTY_STATS);
  const [confirmQueueIds, setConfirmQueueIds] = useState<string[]>([]);
  const [pageItems, setPageItems] = useState<ScanItem[]>([]);
  const [filteredTotal, setFilteredTotal] = useState(0);
  const [pageLoading, setPageLoading] = useState(false);

  // Row drawers & walkthrough state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [optionsRowId, setOptionsRowId] = useState<string | null>(null);
  const [episodesRowId, setEpisodesRowId] = useState<string | null>(null);
  const [walkthroughMode, setWalkthroughMode] = useState(false);
  const pendingOpenFirstRef = useRef(false);

  // Server-side filters & pagination
  const [tab, setTab] = useState<FilterTab>('all');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(0);

  // Import defaults
  const [monitored, setMonitored] = useState(true);
  const [monitorPreset, setMonitorPreset] = useState<MonitorPreset>('all');
  const [addRootFolder, setAddRootFolder] = useState(true);
  const [organizeLooseFiles, setOrganizeLooseFiles] = useState(true);
  const [organizeWithNaming, setOrganizeWithNaming] = useState(false);
  const [probeMediaInfo, setProbeMediaInfo] = useState(false);
  const [importTags, setImportTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [organizePreview, setOrganizePreview] = useState<OrganizePreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [targetId, setTargetId] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!targetId && targets?.length) {
      const def = targets.find((t) => t.isDefault) ?? targets[0];
      if (def) setTargetId(def.id);
    }
  }, [targets, targetId]);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(0);
    }, 200);
    return () => clearTimeout(t);
  }, [search]);

  const fetchSessionPage = useCallback(async (
    id: string,
    opts?: { filter?: FilterTab; q?: string; pageIdx?: number },
  ) => {
    const f = opts?.filter ?? tab;
    const q = opts?.q ?? debouncedSearch;
    const p = opts?.pageIdx ?? page;
    setPageLoading(true);
    try {
      const sp = new URLSearchParams({ filter: f, offset: String(p * PAGE_SIZE), limit: String(PAGE_SIZE) });
      if (q) sp.set('q', q);
      const res = await api<SessionPage>(`/library-import/${id}?${sp.toString()}`);
      setSummary(res);
      setSessionHash(res.id);
      if (res.stats) setStats(res.stats);
      setConfirmQueueIds(res.confirmQueueIds ?? []);
      setFilteredTotal(res.filteredTotal ?? 0);
      if (res.phase === 'ready' || res.phase === 'done') {
        setPageItems(res.items);
        if (pendingOpenFirstRef.current) {
          pendingOpenFirstRef.current = false;
          const firstNeed = res.items.find((x) => !x.alreadyInLibrary && (x.confidence === 'review' || x.confidence === 'unmatched')) ?? res.items[0];
          setEditingId(firstNeed ? firstNeed.id : null);
          if (!firstNeed) setWalkthroughMode(false);
        }
      }
      if (res.phase === 'done') {
        void reloadLibrary();
        reloadRecent();
        setBatchQueue((q) => q.map((item) => (item.sessionId === res.id || item.path === res.path ? { ...item, status: 'done', sessionId: res.id } : item)));
      }
      return res;
    } finally {
      setPageLoading(false);
    }
  }, [tab, debouncedSearch, page, reloadRecent]);

  // Refetch server page whenever filter, debounced search, or page changes during review.
  useEffect(() => {
    if (summary?.id && summary.phase === 'ready') {
      void fetchSessionPage(summary.id, { filter: tab, q: debouncedSearch, pageIdx: page }).catch(() => undefined);
    }
  }, [summary?.id, summary?.phase, tab, debouncedSearch, page, fetchSessionPage]);

  // Resume session from URL ?session=<id> on first load.
  const resumedOnce = useRef(false);
  useEffect(() => {
    if (initial.session && !resumedOnce.current) {
      resumedOnce.current = true;
      void fetchSessionPage(initial.session, { filter: 'all', q: '', pageIdx: 0 }).catch(() => setSessionHash(undefined));
    }
  }, [initial.session, fetchSessionPage]);

  // Live SSE progress updates for scanning & importing phases.
  useLive(useCallback((type: string, data: unknown) => {
    if (type !== 'library-import' || !data || typeof data !== 'object') return;
    const ev = data as SessionSummary;
    setSummary((cur) => {
      if (!cur || cur.id !== ev.id) return cur;
      if ((ev.phase === 'ready' && cur.phase !== 'ready') || (ev.phase === 'done' && cur.phase !== 'done')) {
        void fetchSessionPage(ev.id, { filter: 'all', q: '', pageIdx: 0 }).catch(() => undefined);
      }
      return ev;
    });
  }, [fetchSessionPage]));

  // Fallback poll while discovering/matching/importing in case SSE lags.
  useEffect(() => {
    if (!summary || !['discovering', 'matching', 'importing'].includes(summary.phase)) return;
    const id = summary.id;
    const timer = setInterval(() => {
      void fetchSessionPage(id, { filter: 'all', q: '', pageIdx: 0 }).catch(() => undefined);
    }, 1500);
    return () => clearInterval(timer);
  }, [summary?.id, summary?.phase, fetchSessionPage]);

  const detectSubfolders = useCallback(async (targetPath?: string) => {
    const p = (targetPath ?? path).trim();
    if (!p) return;
    setDetecting(true);
    setStartError(undefined);
    try {
      const res = await api<{ folders: DetectedSubfolder[] }>(`/library-import/detect?path=${encodeURIComponent(p)}`);
      setDetectedFolders(res.folders);
      setDetectedSelected(Object.fromEntries(res.folders.map((f) => [f.path, true])));
      if (!res.folders.length) toast(`No child Movies / TV / Music subfolders found inside ${p}.`);
    } catch (err) {
      setStartError((err as Error).message);
    } finally {
      setDetecting(false);
    }
  }, [path]);

  const addEmptyRootFolder = useCallback(async (targetPath: string, targetKind: ImportKind) => {
    const cleanPath = targetPath.trim();
    if (!cleanPath) return;
    setAddingRoot(true);
    setStartError(undefined);
    try {
      await api('/root-folders', { json: { path: cleanPath, kind: targetKind } });
      localStorage.setItem('muse.libraryImportPath', cleanPath);
      const label = KIND_META.find((k) => k.id === targetKind)?.label ?? targetKind;
      toast(`Added ${cleanPath} as a ${label} library folder.`);
      reloadRootFolders();
      void reloadLibrary();
    } catch (err) {
      const msg = (err as Error).message;
      setStartError(msg);
      toast(msg);
    } finally {
      setAddingRoot(false);
    }
  }, [reloadRootFolders]);

  const startScan = useCallback(async (e?: FormEvent, overridePath?: string, overrideKind?: ImportKind) => {
    e?.preventDefault();
    const targetPath = (overridePath ?? path).trim();
    const targetKind = overrideKind ?? kind;
    if (!targetPath) return;
    setStarting(true);
    setStartError(undefined);
    setBrowsing(false);
    setDetectedFolders(null);
    setPageItems([]);
    setStats(EMPTY_STATS);
    setConfirmQueueIds([]);
    setFilteredTotal(0);
    setEditingId(null);
    setOptionsRowId(null);
    setEpisodesRowId(null);
    setOrganizePreview(null);
    setWalkthroughMode(false);
    setTab('all');
    setSearch('');
    setDebouncedSearch('');
    setPage(0);
    try {
      const s = await api<SessionSummary>('/library-import/scan', { json: { path: targetPath, kind: targetKind } });
      localStorage.setItem('muse.libraryImportPath', targetPath);
      setKind(targetKind);
      setPath(targetPath);
      setSummary(s);
      setSessionHash(s.id);
      setBatchQueue((q) => q.map((item) => (item.path === targetPath ? { ...item, status: 'active', sessionId: s.id } : item)));
      setTimeout(() => void fetchSessionPage(s.id, { filter: 'all', q: '', pageIdx: 0 }).catch(() => undefined), 180);
    } catch (err) {
      setStartError((err as Error).message);
    } finally {
      setStarting(false);
    }
  }, [path, kind, fetchSessionPage]);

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
    setPageItems([]);
    setSessionHash(undefined);
  };

  const resetToSetup = () => {
    setSummary(undefined);
    setPageItems([]);
    setStats(EMPTY_STATS);
    setConfirmQueueIds([]);
    setEditingId(null);
    setOptionsRowId(null);
    setEpisodesRowId(null);
    setOrganizePreview(null);
    setWalkthroughMode(false);
    setSessionHash(undefined);
    reloadRecent();
  };

  /** Sends a lightweight delta edit to the server and refreshes stats & the current page. */
  const sendEditDelta = useCallback(async (
    delta: {
      overrides?: Record<string, MatchCandidate>;
      removeOverrides?: string[];
      selected?: Record<string, boolean>;
      perItem?: Record<string, PerItemOverride>;
      bulkAction?: 'select-matched' | 'keep-best-duplicates' | 'deselect-all';
    },
    opts?: { reloadPage?: boolean; nextTab?: FilterTab; nextPage?: number },
  ) => {
    if (!summary) return null;
    const res = await api<{ stats?: SessionStats; confirmQueueIds?: string[] }>(`/library-import/${summary.id}/edits`, {
      method: 'PATCH',
      json: delta,
    });
    if (res.stats) setStats(res.stats);
    if (res.confirmQueueIds) setConfirmQueueIds(res.confirmQueueIds);
    if (opts?.reloadPage !== false) {
      await fetchSessionPage(summary.id, {
        filter: opts?.nextTab ?? tab,
        q: debouncedSearch,
        pageIdx: opts?.nextPage ?? page,
      });
    }
    return res;
  }, [summary, fetchSessionPage, tab, debouncedSearch, page]);

  const startConfirmWalkthrough = () => {
    if (!summary || stats.confirmCount === 0) return;
    const nextTab: FilterTab = stats.review > 0 ? 'review' : 'unmatched';
    setWalkthroughMode(true);
    setSearch('');
    setDebouncedSearch('');
    pendingOpenFirstRef.current = true;
    if (tab === nextTab && page === 0 && !debouncedSearch) {
      const firstNeed = pageItems.find((x) => !x.alreadyInLibrary && (x.confidence === 'review' || x.confidence === 'unmatched'));
      if (firstNeed) {
        pendingOpenFirstRef.current = false;
        setEditingId(firstNeed.id);
      } else {
        void fetchSessionPage(summary.id, { filter: nextTab, q: '', pageIdx: 0 });
      }
    } else {
      setTab(nextTab);
      setPage(0);
    }
  };

  const applyManualMatch = async (itemId: string, candidate: MatchCandidate) => {
    toast(`Confirmed “${candidate.title}${candidate.year ? ` (${candidate.year})` : ''}”.`);
    const res = await sendEditDelta({ overrides: { [itemId]: candidate }, selected: { [itemId]: true } }, { reloadPage: false });
    const nextStats = res?.stats ?? stats;
    if (walkthroughMode && nextStats.confirmCount > 0) {
      const targetTab: FilterTab = nextStats.review > 0 ? 'review' : 'unmatched';
      pendingOpenFirstRef.current = true;
      if (tab !== targetTab) {
        setTab(targetTab);
        setPage(0);
      } else if (summary) {
        await fetchSessionPage(summary.id, { filter: targetTab, q: debouncedSearch, pageIdx: 0 });
      }
    } else {
      setEditingId(null);
      setWalkthroughMode(false);
      if (summary) await fetchSessionPage(summary.id);
    }
  };

  const skipToNextConfirm = (currentId: string) => {
    if (!summary) return;
    const idxOnPage = pageItems.findIndex((x) => x.id === currentId);
    const nextOnPage = pageItems.slice(idxOnPage + 1).find((x) => !x.alreadyInLibrary && (x.confidence === 'review' || x.confidence === 'unmatched'));
    if (nextOnPage) {
      setEditingId(nextOnPage.id);
      return;
    }
    const pageCount = Math.max(1, Math.ceil(filteredTotal / PAGE_SIZE));
    if (page + 1 < pageCount) {
      pendingOpenFirstRef.current = true;
      setPage(page + 1);
      return;
    }
    const firstOnPage = pageItems.find((x) => x.id !== currentId && !x.alreadyInLibrary && (x.confidence === 'review' || x.confidence === 'unmatched'));
    if (firstOnPage) setEditingId(firstOnPage.id);
    else { setEditingId(null); setWalkthroughMode(false); }
  };

  const resolveDuplicatesKeepBest = async () => {
    await sendEditDelta({ bulkAction: 'keep-best-duplicates' });
    toast('Selected the highest-quality copy for each duplicate group.');
  };

  const selectAllReady = async () => {
    await sendEditDelta({ bulkAction: 'select-matched' });
  };

  const clearSelection = async () => {
    await sendEditDelta({ bulkAction: 'deselect-all' });
  };

  const ignoreFolder = async (it: ScanItem) => {
    try {
      await api('/library-import/ignore', { json: { path: it.path } });
      if (editingId === it.id) setEditingId(null);
      if (optionsRowId === it.id) setOptionsRowId(null);
      if (episodesRowId === it.id) setEpisodesRowId(null);
      reloadIgnored();
      if (summary) await fetchSessionPage(summary.id);
      toast(`Ignored “${it.name}”. It won’t appear in future scans.`);
    } catch (err) {
      toast((err as Error).message);
    }
  };

  const unignoreFolder = async (p: string) => {
    await api(`/library-import/ignored?path=${encodeURIComponent(p)}`, { method: 'DELETE' }).catch(() => undefined);
    reloadIgnored();
    if (summary && summary.phase === 'ready') await fetchSessionPage(summary.id);
    toast('Removed from ignored folders.');
  };

  const saveIgnorePatterns = async (next: string[]) => {
    await api('/library-import/ignore-patterns', { method: 'PUT', json: { patterns: next } });
    reloadPatterns();
    toast('Saved ignore patterns. Rescan to apply them to this folder.');
  };

  const startBatchQueue = async (folders: DetectedSubfolder[]) => {
    if (!folders.length) return;
    const queue: BatchQueueItem[] = folders.map((f, idx) => ({
      path: f.path,
      name: f.name,
      kind: f.kind,
      status: idx === 0 ? 'active' : 'pending',
    }));
    setBatchQueue(queue);
    await startScan(undefined, folders[0]!.path, folders[0]!.kind);
  };

  const nextBatchItem = useMemo(
    () => batchQueue.find((b) => b.status === 'pending'),
    [batchQueue],
  );
  const totalIgnoreRules = (ignoredPaths?.length ?? 0) + (ignorePatterns?.length ?? 0);

  const addDraftTag = () => {
    const parts = tagDraft.split(/[,\s]+/).map(normalizeTag).filter(Boolean);
    if (!parts.length) { setTagDraft(''); return; }
    setImportTags((prev) => [...new Set([...prev, ...parts])].slice(0, 20));
    setTagDraft('');
  };

  const onTagKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addDraftTag();
    } else if (e.key === 'Backspace' && !tagDraft && importTags.length) {
      setImportTags((prev) => prev.slice(0, -1));
    }
  };

  const loadOrganizePreview = async () => {
    if (!summary || !stats.selectedCount) return;
    setPreviewBusy(true);
    try {
      const p = await api<OrganizePreview>(`/library-import/${summary.id}/organize-preview`, { json: { limit: 200 } });
      setOrganizePreview(p);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setPreviewBusy(false);
    }
  };

  const runImport = async () => {
    if (!summary || !stats.selectedCount) return;
    const extraDraft = tagDraft.split(/[,\s]+/).map(normalizeTag).filter(Boolean);
    const finalTags = [...new Set([...importTags, ...extraDraft])].slice(0, 20);
    if (extraDraft.length) { setImportTags(finalTags); setTagDraft(''); }

    setSubmitting(true);
    setOrganizePreview(null);
    try {
      await api(`/library-import/${summary.id}/apply-session`, {
        json: {
          addRootFolder,
          organizeLooseFiles: !organizeWithNaming && (summary.kind === 'movie' || summary.kind === 'series') ? organizeLooseFiles : false,
          organizeWithNaming,
          monitored: summary.kind === 'series' ? monitorPreset !== 'none' : monitored,
          ...(summary.kind === 'series' ? { monitorPreset } : {}),
          targetId: targetId || null,
          ...(finalTags.length ? { tags: finalTags } : {}),
          probeMediaInfo,
          async: true,
        },
      });
      setSummary((s) => (s ? { ...s, phase: 'importing', processed: 0, total: stats.selectedCount } : s));
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const kindInfo = KIND_META.find((k) => k.id === (summary?.kind ?? kind))!;
  const progressPct = summary && summary.total > 0 ? Math.min(100, Math.round((summary.processed / summary.total) * 100)) : 0;
  const pageCount = Math.max(1, Math.ceil(filteredTotal / PAGE_SIZE));

  return (
    <div className="page libimp-page">
      <div className="page-title-block">
        <span className="page-kicker">Library · From Disk</span>
        <h1 className="page-title">Import existing library</h1>
      </div>
      <p className="lede">
        Starting from scratch with an existing media collection? Point Muse 360 at your folder — it reads embedded IDs, <code>.nfo</code> files, Plex/Jellyfin matches, container &amp; audio tags, runtime tie-breakers, Blu-ray/DVD disc rips, and loose files, flags duplicates, and pops open full cover art whenever a title needs confirmation.
      </p>

      {/* Multi-root Batch Import Queue Strip */}
      {batchQueue.length > 1 && (
        <section className="libimp-batch-bar" role="region" aria-label="Multi-library import queue">
          <div className="libimp-batch-steps">
            {batchQueue.map((b, i) => {
              const meta = KIND_META.find((m) => m.id === b.kind)!;
              const isCurrent = summary?.path === b.path;
              return (
                <button
                  key={b.path}
                  type="button"
                  className={`libimp-batch-step ${isCurrent ? 'is-current' : ''} is-${b.status}`}
                  onClick={() => {
                    if (b.sessionId) void fetchSessionPage(b.sessionId, { filter: 'all', q: '', pageIdx: 0 });
                    else void startScan(undefined, b.path, b.kind);
                  }}
                >
                  <span className="libimp-batch-num">{b.status === 'done' ? '✓' : i + 1}</span>
                  <span>{b.name}</span>
                  <small className="muted">{meta.label}</small>
                </button>
              );
            })}
          </div>
          <button type="button" className="link-btn" onClick={() => setBatchQueue([])}>Clear queue</button>
        </section>
      )}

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
                  <button
                    type="button"
                    className="pill pill-glass"
                    disabled={detecting || !path.trim()}
                    onClick={() => void detectSubfolders()}
                    title="Auto-detect Movies, TV, and Music subfolders inside a parent folder like /media"
                  >
                    {detecting ? 'Detecting…' : 'Auto-detect'}
                  </button>
                </div>
              </label>
              <div className="toolbar">
                <button type="submit" className="pill pill-brand pill-lg" disabled={starting || addingRoot || !path.trim()}>
                  {starting ? 'Starting scan…' : 'Scan & match library'}
                </button>
                <button
                  type="button"
                  className="pill pill-glass pill-lg"
                  disabled={starting || addingRoot || !path.trim()}
                  onClick={() => void addEmptyRootFolder(path, kind)}
                  title="Register this folder as a library root right away, even if it has no media files yet"
                >
                  {addingRoot ? 'Adding folder…' : 'Add empty folder'}
                </button>
              </div>
            </form>

            {startError && <p className="form-error" role="alert">{startError}</p>}

            {detectedFolders && detectedFolders.length > 0 && (
              <div className="libimp-detect-grid" role="region" aria-label="Detected media libraries">
                <div className="libimp-detect-head">
                  <strong>Detected {plural(detectedFolders.length, 'library folder')} inside <code>{path}</code></strong>
                  <div className="toolbar">
                    {detectedFolders.length > 1 && (
                      <button
                        type="button"
                        className="pill pill-brand pill-sm"
                        disabled={!detectedFolders.some((d) => detectedSelected[d.path])}
                        onClick={() => void startBatchQueue(detectedFolders.filter((d) => detectedSelected[d.path]))}
                      >
                        Queue &amp; scan selected ({detectedFolders.filter((d) => detectedSelected[d.path]).length})
                      </button>
                    )}
                    <button type="button" className="link-btn" onClick={() => setDetectedFolders(null)}>Dismiss</button>
                  </div>
                </div>
                <div className="libimp-detect-cards">
                  {detectedFolders.map((d) => {
                    const meta = KIND_META.find((m) => m.id === d.kind)!;
                    const checked = Boolean(detectedSelected[d.path]);
                    return (
                      <div key={d.path} className={`libimp-detect-card libimp-accent-${meta.accent}`}>
                        <div className="libimp-detect-left">
                          {detectedFolders.length > 1 && (
                            <input
                              type="checkbox"
                              checked={checked}
                              aria-label={`Include ${d.name} in import queue`}
                              onChange={(e) => setDetectedSelected((s) => ({ ...s, [d.path]: e.target.checked }))}
                            />
                          )}
                          <div>
                            <div className="libimp-detect-title">
                              <strong>{d.name}</strong>
                              <span className="tag">{meta.label}</span>
                            </div>
                            <small className="muted block"><code>{d.path}</code></small>
                            <small className="muted block">{plural(d.estimatedItems, 'item')} · {d.reason}</small>
                          </div>
                        </div>
                        <button type="button" className="pill pill-glass pill-sm" onClick={() => void startScan(undefined, d.path, d.kind)}>
                          Scan now
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {browsing && (
              <FolderBrowser
                initialPath={path}
                onPick={(p) => setPath(p)}
                onDetect={(p) => void detectSubfolders(p)}
                onClose={() => setBrowsing(false)}
              />
            )}

            <div className="libimp-features">
              <span><strong>Deep matching</strong> — reads <code>{'{tmdb-…}'}</code>, <code>.nfo</code>, container/audio tags, runtime tie-breaks, TVDB romaji &amp; discography</span>
              <span><strong>Smart layouts</strong> — handles loose movies, grouped TV episodes, anime absolute numbering, <code>BDMV</code>/<code>VIDEO_TS</code> rips &amp; skips NAS junk</span>
              <span><strong>Visual confirmation</strong> — multiple matches open full cover art with <code>1–6</code> keyboard selection, bulk tags &amp; duplicate controls</span>
            </div>
          </section>

          {/* Resumable recent scans */}
          {recentScans && recentScans.length > 0 && (
            <section className="libimp-card libimp-recent">
              <div className="libimp-progress-head">
                <h2 className="libimp-summary-title">Resume a recent scan</h2>
                <button type="button" className="link-btn" onClick={() => setShowIgnored((v) => !v)}>
                  {showIgnored ? 'Hide' : 'Manage'} ignore rules{totalIgnoreRules ? ` (${totalIgnoreRules})` : ''}
                </button>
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
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => void fetchSessionPage(rs.id, { filter: 'all', q: '', pageIdx: 0 })}>
                      {rs.phase === 'done' ? 'View summary' : 'Resume review'}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {(!recentScans || !recentScans.length) && (
            <div style={{ marginTop: 14 }}>
              <button type="button" className="link-btn" onClick={() => setShowIgnored((v) => !v)}>
                {showIgnored ? 'Hide' : 'Manage'} ignore rules{totalIgnoreRules ? ` (${totalIgnoreRules})` : ''}
              </button>
            </div>
          )}

          {showIgnored && (
            <IgnoreManagerCard
              ignoredPaths={ignoredPaths ?? []}
              ignorePatterns={ignorePatterns ?? []}
              onUnignorePath={(p) => void unignoreFolder(p)}
              onSavePatterns={saveIgnorePatterns}
              onClose={() => setShowIgnored(false)}
            />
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
            {summary.importResult.probeQueued ? ` Queued ${plural(summary.importResult.probeQueued, 'MediaInfo probe')}.` : ''}
          </p>

          <EnrichmentProgress sessionId={summary.id} onFinished={() => setUnmappedRefresh((n) => n + 1)} />

          {summary.kind === 'series' && (
            <UnmappedEpisodesPanel sessionId={summary.id} refreshKey={unmappedRefresh} />
          )}

          {summary.importResult.failed.length > 0 && (
            <div className="callout">
              <strong>{plural(summary.importResult.failed.length, 'item')} couldn’t be imported:</strong>
              <ul className="why">
                {summary.importResult.failed.slice(0, 10).map((f) => <li key={f}>{f}</li>)}
              </ul>
            </div>
          )}
          <div className="toolbar">
            {nextBatchItem && (
              <button
                type="button"
                className="pill pill-brand pill-lg"
                onClick={() => void startScan(undefined, nextBatchItem.path, nextBatchItem.kind)}
              >
                Next queued library: {nextBatchItem.name} →
              </button>
            )}
            <Link to={kindInfo.libraryTo} className={`pill ${nextBatchItem ? 'pill-glass' : 'pill-brand'} pill-lg`}>Open {kindInfo.label} library</Link>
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
                  {plural(stats.total, kindInfo.noun, kindInfo.plural)} found in <code>{summary.path}</code>
                </h2>
                <p className="muted">
                  {bytes(stats.totalSize)} across {plural(stats.totalFiles, 'media file')}
                  {' '}· scanned in {formatDuration(summary.elapsedMs)} · progress saved automatically
                </p>
              </div>
            </div>
            <div className="toolbar">
              <a
                className="pill pill-glass"
                href={`api/library-import/${summary.id}/export?format=csv&filter=${tab}${debouncedSearch ? `&q=${encodeURIComponent(debouncedSearch)}` : ''}`}
                download
              >
                Export CSV
              </a>
              <a
                className="pill pill-glass"
                href={`api/library-import/${summary.id}/export?format=json&filter=${tab}${debouncedSearch ? `&q=${encodeURIComponent(debouncedSearch)}` : ''}`}
                download
              >
                JSON
              </a>
              <button type="button" className="pill pill-glass" onClick={() => setShowIgnored((v) => !v)}>
                Ignore rules{totalIgnoreRules ? ` (${totalIgnoreRules})` : ''}
              </button>
              <button type="button" className="pill pill-glass" onClick={() => void startScan(undefined, summary.path, summary.kind)}>Rescan</button>
              <button type="button" className="pill pill-glass" onClick={resetToSetup}>Change folder</button>
            </div>
          </section>

          {/* Wrong media-type guard banner */}
          {summary.kindHint && (
            <section className="libimp-kind-hint-banner" role="alert">
              <div>
                <strong>Wrong media type?</strong>
                <p className="muted">{summary.kindHint.reason}</p>
              </div>
              <button
                type="button"
                className="pill pill-white pill-sm"
                onClick={() => void startScan(undefined, summary.path, summary.kindHint!.suggestedKind)}
              >
                Switch to {KIND_META.find((m) => m.id === summary.kindHint!.suggestedKind)?.label} &amp; rescan
              </button>
            </section>
          )}

          {showIgnored && (
            <IgnoreManagerCard
              ignoredPaths={ignoredPaths ?? []}
              ignorePatterns={ignorePatterns ?? []}
              onUnignorePath={(p) => void unignoreFolder(p)}
              onSavePatterns={saveIgnorePatterns}
              onClose={() => setShowIgnored(false)}
            />
          )}

          {stats.total === 0 ? (
            <div className="empty-card">
              <p className="empty">No {kindInfo.plural} were found in <code>{summary.path}</code>. Check that you selected the right media type and folder — or add it as an empty library folder to start fresh.</p>
              <div className="toolbar">
                {rootFolders?.some((r) => r.path === summary.path && r.kind === summary.kind) ? (
                  <Link to={kindInfo.libraryTo} className="pill pill-brand">Open {kindInfo.label} library</Link>
                ) : (
                  <button
                    type="button"
                    className="pill pill-brand"
                    disabled={addingRoot}
                    onClick={() => void addEmptyRootFolder(summary.path, summary.kind)}
                  >
                    {addingRoot ? 'Adding folder…' : `Add empty ${kindInfo.label} folder`}
                  </button>
                )}
                <a className="pill pill-glass" href="#/settings?s=folders">Manage folders in Settings</a>
              </div>
            </div>
          ) : (
            <>
              {/* Needs confirmation walkthrough callout */}
              {stats.confirmCount > 0 && (
                <section className="libimp-confirm-banner" role="region" aria-label="Titles needing confirmation">
                  <div>
                    <strong>{plural(stats.confirmCount, kindInfo.noun, kindInfo.plural)} need confirmation</strong>
                    <p className="muted">
                      Multiple possible titles were found on disk. Open the cover-art chooser to pick with one click (or press <code>1–6</code>).
                    </p>
                  </div>
                  <button type="button" className="pill pill-white" onClick={startConfirmWalkthrough}>
                    Review covers ({stats.confirmCount})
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
                    <button type="button" className="pill pill-glass pill-sm" onClick={() => { setTab('duplicates'); setPage(0); }}>Show duplicates</button>
                    <button type="button" className="pill pill-white pill-sm" onClick={() => void resolveDuplicatesKeepBest()}>Keep best quality only</button>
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
                  <button type="button" className="pill pill-glass pill-sm" disabled={previewBusy || !stats.selectedCount} onClick={() => void loadOrganizePreview()}>
                    {previewBusy ? 'Building preview…' : 'Preview renames'}
                  </button>
                )}

                {!organizeWithNaming && (summary.kind === 'movie' || summary.kind === 'series') && stats.loose > 0 && (
                  <label className="switch">
                    <input type="checkbox" checked={organizeLooseFiles} onChange={(e) => setOrganizeLooseFiles(e.target.checked)} />
                    <span>Organize {plural(stats.loose, 'loose item')} into folders</span>
                  </label>
                )}

                <label className="switch">
                  <input type="checkbox" checked={probeMediaInfo} onChange={(e) => setProbeMediaInfo(e.target.checked)} />
                  <span>Probe MediaInfo in background</span>
                </label>

                <div className="libimp-tag-field">
                  <label htmlFor="libimp-tags">Tags</label>
                  <div className="libimp-tag-input-wrap">
                    {importTags.map((t) => (
                      <span key={t} className="libimp-tag-chip">
                        #{t}
                        <button type="button" aria-label={`Remove tag ${t}`} onClick={() => setImportTags((prev) => prev.filter((x) => x !== t))}>×</button>
                      </span>
                    ))}
                    <input
                      id="libimp-tags"
                      value={tagDraft}
                      onChange={(e) => setTagDraft(e.target.value)}
                      onKeyDown={onTagKeyDown}
                      onBlur={addDraftTag}
                      placeholder={importTags.length ? 'Add tag…' : 'Tag imported items (e.g. 4k, anime)…'}
                    />
                  </div>
                </div>
              </section>

              {organizePreview && (
                <OrganizePreviewDrawer preview={organizePreview} onClose={() => setOrganizePreview(null)} />
              )}

              {/* Filter Tabs & Search */}
              <div className="libimp-toolbar">
                <div className="chips" role="tablist" aria-label="Filter matches">
                  <button role="tab" aria-selected={tab === 'all'} aria-pressed={tab === 'all'} onClick={() => { setTab('all'); setPage(0); }}>
                    All <span className="libimp-cnt">{stats.total.toLocaleString()}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'ready'} aria-pressed={tab === 'ready'} onClick={() => { setTab('ready'); setPage(0); }}>
                    Ready <span className="libimp-cnt s-available">{stats.ready.toLocaleString()}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'review'} aria-pressed={tab === 'review'} onClick={() => { setTab('review'); setPage(0); }}>
                    Needs confirmation <span className={`libimp-cnt ${stats.review ? 's-wanted' : ''}`}>{stats.review.toLocaleString()}</span>
                  </button>
                  <button role="tab" aria-selected={tab === 'unmatched'} aria-pressed={tab === 'unmatched'} onClick={() => { setTab('unmatched'); setPage(0); }}>
                    Unmatched <span className={`libimp-cnt ${stats.unmatched ? 's-problem' : ''}`}>{stats.unmatched.toLocaleString()}</span>
                  </button>
                  {stats.duplicates > 0 && (
                    <button role="tab" aria-selected={tab === 'duplicates'} aria-pressed={tab === 'duplicates'} onClick={() => { setTab('duplicates'); setPage(0); }}>
                      Duplicates <span className="libimp-cnt s-wanted">{stats.duplicates.toLocaleString()}</span>
                    </button>
                  )}
                  {stats.existing > 0 && (
                    <button role="tab" aria-selected={tab === 'existing'} aria-pressed={tab === 'existing'} onClick={() => { setTab('existing'); setPage(0); }}>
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
                  <button type="button" className="link-btn" onClick={() => void selectAllReady()}>Select matched</button>
                  <button type="button" className="link-btn" onClick={() => void clearSelection()}>Clear</button>
                </div>
              </div>

              {/* Match Rows (Server-paginated) */}
              <div className={`libimp-list ${pageLoading ? 'is-loading' : ''}`}>
                {!pageItems.length ? (
                  <div className="empty-card"><p className="empty">{pageLoading ? 'Loading items…' : 'No items match this filter.'}</p></div>
                ) : pageItems.map((it) => {
                  const ov = it.perItem ?? undefined;
                  const isDupe = !it.alreadyInLibrary && Boolean(it.duplicateGroupKey || it.duplicateOfExistingWorkId);
                  const isOn = Boolean(it.selected);
                  const isEditing = editingId === it.id;
                  const showRowOpts = optionsRowId === it.id;
                  const showEpisodes = episodesRowId === it.id;
                  const needsConfirm = !it.alreadyInLibrary && (it.confidence === 'review' || it.confidence === 'unmatched');
                  const totalCovers = (it.match ? 1 : 0) + it.alternatives.length;
                  const queueIdx = confirmQueueIds.indexOf(it.id);
                  const effectiveOrdering = ov?.ordering ?? it.episodeAnalysis?.suggestedOrdering;
                  const hasCustomOverrides = Boolean(ov?.targetId !== undefined || ov?.monitored !== undefined || ov?.monitorPreset || ov?.ordering);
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
                            setPageItems((cur) => cur.map((row) => (row.id === it.id ? { ...row, selected: on } : row)));
                            const delta: { selected: Record<string, boolean>; perItem?: Record<string, PerItemOverride> } = { selected: { [it.id]: on } };
                            if (on && ov?.duplicateMode === 'skip') delta.perItem = { [it.id]: { duplicateMode: 'replace' } };
                            void sendEditDelta(delta, { reloadPage: false });
                          }}
                        />
                      </div>

                      {/* On disk */}
                      <div className="libimp-col-disk">
                        <div className="libimp-disk-title">
                          <span className="libimp-folder-name" title={it.path}>{it.name}</span>
                          {it.isLooseFile && <span className="tag tag-info">{it.kind === 'series' ? 'Loose episodes' : 'Loose file'}</span>}
                          {it.discRip && <span className="tag tag-info">{it.discRip === 'bluray' ? 'Blu-ray Disc' : 'DVD Disc'}</span>}
                          {it.isCompilation && <span className="tag tag-info">Compilation</span>}
                          {it.flatAlbumDirs && it.flatAlbumDirs.length > 0 && <span className="tag tag-info">Flat albums</span>}
                          {it.quality && <span className="q-chip">{it.quality}</span>}
                          {it.episodeAnalysis?.suggestedOrdering === 'absolute' && <span className="tag tag-info">Anime · Absolute</span>}
                          {it.episodeAnalysis?.numberingStyle === 'daily' && <span className="tag">Daily</span>}
                          {it.episodeAnalysis && it.episodeAnalysis.unparsedCount > 0 && (
                            <span className="libimp-badge libimp-badge-warn">{it.episodeAnalysis.unparsedCount} unparsed</span>
                          )}
                          {isDupe && (
                            <span className={`libimp-badge ${it.recommendedBest ? 'libimp-badge-ok' : 'libimp-badge-warn'}`}>
                              {it.duplicateOfExistingWorkId ? 'In library (other folder)' : it.recommendedBest ? 'Duplicate · Best' : 'Duplicate'}
                            </span>
                          )}
                        </div>
                        {it.relPath !== it.name && <small className="muted libimp-relpath">{it.relPath}</small>}
                        <div className="libimp-disk-meta-row">
                          <small className="muted">{metaParts.join(' · ')}</small>
                          {it.kind === 'series' && it.episodeAnalysis && (
                            <button
                              type="button"
                              className="link-btn libimp-ep-toggle"
                              aria-expanded={showEpisodes}
                              onClick={() => setEpisodesRowId(showEpisodes ? null : it.id)}
                            >
                              {showEpisodes ? 'Hide episodes' : `Preview episodes (${it.episodeAnalysis.parsedCount}/${it.fileCount})`}
                            </button>
                          )}
                        </div>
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
                              onClick={() => { setWalkthroughMode(false); setEditingId(isEditing ? null : it.id); }}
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
                                      void sendEditDelta({
                                        perItem: { [it.id]: { duplicateMode: mode } },
                                        selected: { [it.id]: mode !== 'skip' },
                                      });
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
                            onClick={() => { setWalkthroughMode(false); setEditingId(isEditing ? null : it.id); }}
                          >
                            Needs confirmation{totalCovers > 1 ? ` · ${totalCovers} matches` : ''}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="libimp-badge libimp-badge-err libimp-badge-btn"
                            aria-expanded={isEditing}
                            onClick={() => { setWalkthroughMode(false); setEditingId(isEditing ? null : it.id); }}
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
                                else { setWalkthroughMode(false); setEditingId(it.id); }
                              }}
                            >
                              {isEditing ? 'Close' : needsConfirm ? 'Choose match' : 'Change'}
                            </button>
                            <button
                              type="button"
                              className="pill pill-glass pill-sm"
                              aria-expanded={showRowOpts}
                              onClick={() => setOptionsRowId(showRowOpts ? null : it.id)}
                              title="Per-title quality, monitoring, ordering, or ignore"
                            >
                              {showRowOpts ? 'Hide' : '•••'}
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Expandable TV episode parsing preview */}
                      {showEpisodes && it.episodeAnalysis && (
                        <div className="libimp-ep-drawer">
                          <div className="libimp-ep-summary">
                            <strong>Episode recognition: {it.episodeAnalysis.parsedCount} of {it.fileCount} files parsed</strong>
                            <span className="muted">
                              Detected pattern: <code>{it.episodeAnalysis.numberingStyle}</code>
                              {effectiveOrdering ? ` · Ordering: ${effectiveOrdering}` : ''}
                            </span>
                          </div>
                          {it.episodeAnalysis.parsedSamples.length > 0 && (
                            <div className="libimp-ep-grid">
                              {it.episodeAnalysis.parsedSamples.map((ep) => (
                                <div key={`${ep.label}-${ep.file}`} className="libimp-ep-chip">
                                  <span className="q-chip">{ep.label}</span>
                                  <code title={ep.file}>{ep.file}</code>
                                </div>
                              ))}
                            </div>
                          )}
                          {it.episodeAnalysis.unparsedSamples.length > 0 && (
                            <div className="libimp-ep-unparsed">
                              <strong className="s-wanted">Unparsed filenames ({it.episodeAnalysis.unparsedCount}):</strong>
                              <div className="libimp-ep-grid">
                                {it.episodeAnalysis.unparsedSamples.map((f) => (
                                  <code key={f} className="libimp-ep-unparsed-file">{f}</code>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Per-title override & ignore drawer */}
                      {showRowOpts && !it.alreadyInLibrary && (
                        <div className="libimp-row-opts">
                          <div className="libimp-default-field">
                            <label>Quality target</label>
                            <select
                              value={ov?.targetId ?? ''}
                              onChange={(e) => void sendEditDelta({ perItem: { [it.id]: { targetId: e.target.value || null } } })}
                            >
                              <option value="">Use import default</option>
                              {targets?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                            </select>
                          </div>
                          {it.kind === 'series' ? (
                            <>
                              <div className="libimp-default-field">
                                <label>Monitor preset</label>
                                <select
                                  value={ov?.monitorPreset ?? ''}
                                  onChange={(e) => void sendEditDelta({ perItem: { [it.id]: { monitorPreset: (e.target.value || null) as MonitorPreset | null } } })}
                                >
                                  <option value="">Use import default</option>
                                  {MONITOR_PRESETS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                                </select>
                              </div>
                              <div className="libimp-default-field">
                                <label>Episode ordering</label>
                                <select
                                  value={ov?.ordering ?? ''}
                                  onChange={(e) => void sendEditDelta({ perItem: { [it.id]: { ordering: (e.target.value || null) as EpisodeOrdering | null } } })}
                                >
                                  <option value="">Auto ({it.episodeAnalysis?.suggestedOrdering === 'absolute' ? 'Absolute' : 'Aired'})</option>
                                  <option value="aired">Aired (S01E01)</option>
                                  <option value="absolute">Absolute (Anime)</option>
                                  <option value="dvd">DVD order</option>
                                </select>
                              </div>
                            </>
                          ) : (
                            <label className="switch">
                              <input
                                type="checkbox"
                                checked={ov?.monitored ?? monitored}
                                onChange={(e) => void sendEditDelta({ perItem: { [it.id]: { monitored: e.target.checked } } })}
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
                            sessionId={summary.id}
                            item={it}
                            noun={kindInfo.noun}
                            queuePosition={queueIdx >= 0 ? queueIdx + 1 : undefined}
                            queueTotal={queueIdx >= 0 ? stats.confirmCount : undefined}
                            onSelect={(c) => void applyManualMatch(it.id, c)}
                            onSkipNext={needsConfirm && stats.confirmCount > 1 ? () => skipToNextConfirm(it.id) : undefined}
                            onClose={() => { setEditingId(null); setWalkthroughMode(false); }}
                          />
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>

              {/* Server-side Pagination for huge libraries */}
              {pageCount > 1 && (
                <div className="toolbar pager">
                  <button type="button" className="pill pill-glass" disabled={page === 0} onClick={() => { setPage((p) => Math.max(0, p - 1)); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
                    Previous
                  </button>
                  <span className="muted">
                    Page {page + 1} of {pageCount} ({filteredTotal.toLocaleString()} matching)
                  </span>
                  <button type="button" className="pill pill-glass" disabled={page >= pageCount - 1} onClick={() => { setPage((p) => Math.min(pageCount - 1, p + 1)); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>
                    Next
                  </button>
                </div>
              )}

              {/* Sticky Bottom Action Dock */}
              <div className="libimp-dock" role="region" aria-label="Import summary">
                <div className="libimp-dock-info">
                  <strong>{plural(stats.selectedCount, kindInfo.noun, kindInfo.plural)} selected</strong>
                  <small className="muted">
                    {plural(stats.selectedFiles, 'file')} · {bytes(stats.selectedBytes)}
                    {organizeWithNaming ? ' · Naming Studio organize ON'
                      : organizeLooseFiles && stats.selectedLoose > 0 ? ` · ${plural(stats.selectedLoose, 'loose item')} will be organized` : ''}
                    {importTags.length ? ` · ${plural(importTags.length, 'tag')}` : ''}
                    {probeMediaInfo ? ' · MediaInfo probe ON' : ''}
                    {' '}· {summary.kind === 'series' ? MONITOR_PRESETS.find((m) => m.id === monitorPreset)?.label : (monitored ? 'Monitored' : 'Unmonitored')}
                  </small>
                </div>
                <button
                  type="button"
                  className="pill pill-brand pill-lg"
                  disabled={!stats.selectedCount || submitting}
                  onClick={() => void runImport()}
                >
                  {submitting ? 'Starting import…' : `Import ${plural(stats.selectedCount, kindInfo.noun, kindInfo.plural)}`}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
