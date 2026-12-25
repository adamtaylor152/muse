import { Link, Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type JSX } from 'react';
import { api, useApi } from './api.ts';
import { canDo, useMe, usePageOpen } from './auth.tsx';
import { allItems, fromTmdb, img, STATUS_LABEL, tmdb, useCatalog, type Item } from './data.ts';
import { Face } from './history.tsx';
import { ImportCelebrationHost, ImportQueueBanner, useImportQueue } from './import-queue.tsx';
import { entryToItem, remember, statusOf, toast, useLibrary, useToasts, type Entry } from './library.ts';
import { Logo } from './logo.tsx';
import { AutoOnboarding } from './plex-panel.tsx';
import { Art, detailLink, Icon, useFocusTrap } from './ui.tsx';
import {
  MusicPreviewBar,
  nextMusicTrack,
  prevMusicTrack,
  setSleepTimer,
  startMusicRadio,
  toggleCurrentPlayback,
  togglePlayerShuffle,
  togglePlayerStage,
  useMusicPreview,
  useTrackNavigator,
} from './music-extras.tsx';
import { desktopBridge } from './desktop.ts';

const TABS = [
  { path: '/', label: 'Home' },
  { path: '/movies', label: 'Movies' },
  { path: '/tv', label: 'TV' },
  { path: '/music', label: 'Music' },
  { path: '/watchlist', label: 'Watchlist' },
];
/** The More menu. */
const MORE = [
  { path: '/collections', label: 'Collections' },
  { path: '/movie-night', label: 'Movie Night' },
  { path: '/lists', label: 'Lists' },
  { path: '/requests', label: 'Requests' },
  { path: '/stats', label: 'Stats' },
  { path: '/calendar', label: 'Calendar' },
  { path: '/history', label: 'History' },
];
/** Admin pages, shown as one Activity area with tabs. Everyone can open Downloads. */
const ACTIVITY = [
  { path: '/downloads', label: 'Downloads' },
  { path: '/seeding', label: 'Seeding' },
  { path: '/wanted', label: 'Wanted' },
  { path: '/blocklist', label: 'Blocklist' },
  { path: '/import-files', label: 'Import files' },
  { path: '/library-import', label: 'Import library' },
  { path: '/activity', label: 'History' },
  { path: '/attention', label: 'Needs attention' },
];
/** Primary tabs in the mobile app-style bottom bar. */
const MOBILE_TABS = [
  { path: '/', label: 'Home', accent: 'home', icon: Icon.home },
  { path: '/movies', label: 'Movies', accent: 'movie', icon: Icon.film },
  { path: '/tv', label: 'TV', accent: 'tv', icon: Icon.tv },
  { path: '/music', label: 'Music', accent: 'music', icon: Icon.music },
] as const;
/** Secondary destinations in the mobile "More" sheet (balanced 3×3 grid with Activity/Downloads + Settings). */
const MOBILE_MORE_ITEMS = [
  { path: '/watchlist', label: 'Watchlist', icon: Icon.bookmark },
  { path: '/collections', label: 'Collections', icon: Icon.grid },
  { path: '/movie-night', label: 'Movie Night', icon: Icon.sparkles },
  { path: '/lists', label: 'Lists', icon: Icon.list },
  { path: '/requests', label: 'Requests', icon: Icon.inbox },
  { path: '/calendar', label: 'Calendar', icon: Icon.calendar },
  { path: '/stats', label: 'Stats', icon: Icon.chart },
  { path: '/history', label: 'History', icon: Icon.clock },
] as const;

/** Desktop app sidebar: every section, grouped. Activity and the account row are added in the shell. */
const SIDE_GROUPS: { label?: string; items: readonly { path: string; label: string; icon: () => JSX.Element }[] }[] = [
  { items: MOBILE_TABS },
  { label: 'Yours', items: MOBILE_MORE_ITEMS.slice(0, 4) },
  { label: 'Library', items: MOBILE_MORE_ITEMS.slice(4) },
];

/** Wraps the Activity pages: admins get tabs between them. */
export function ActivityHub() {
  const admin = canDo(useMe(), 'admin');
  return (
    <>
      {admin && (
        <div className="subtabs-wrap">
          <nav aria-label="Activity" className="subtabs">
            {ACTIVITY.map((t) => <Link key={t.path} to={t.path} activeProps={{ 'aria-current': 'page' }}>{t.label}</Link>)}
          </nav>
        </div>
      )}
      <Outlet />
    </>
  );
}

const SOURCES = [
  ['TMDB', 'https://www.themoviedb.org', 'Films and TV: details, artwork, discovery and recommendations.', 'This product uses the TMDB API but is not endorsed or certified by TMDB.'],
  ['TheTVDB', 'https://thetvdb.com', 'TV episode lists, orderings and changes.', 'Metadata provided by TheTVDB.'],
  ['TVmaze', 'https://www.tvmaze.com', 'TV schedules and show updates.', 'CC BY-SA 4.0.'],
  ['Wikidata', 'https://www.wikidata.org', 'Links between IMDb, TMDB, TheTVDB and MusicBrainz IDs, and merged records.', 'CC0.'],
  ['MusicBrainz', 'https://musicbrainz.org', 'Artists, albums, editions, tracks, genres and curated series.', 'Core data CC0.'],
  ['ListenBrainz', 'https://listenbrainz.org', 'Music charts, fresh releases, similar artists and personal playlists.', 'MetaBrainz open data.'],
  ['Cover Art Archive', 'https://coverartarchive.org', 'Album covers.', 'Each image is under the licence its uploader chose.'],
  ['Wikipedia', 'https://www.wikipedia.org', 'Artist and album summaries and portraits.', 'CC BY-SA 4.0.'],
  ['AcoustID', 'https://acoustid.org', 'Recognising music files by their sound.', 'CC BY-SA 3.0.'],
  ['Trakt', 'https://trakt.tv', 'Public lists and what people are watching, for Muse 360’s lists and charts.', 'Data from Trakt.'],
  ['TRaSH Guides', 'https://trash-guides.info', 'Recommendations behind the built-in quality packs.', 'MIT licence.'],
] as const;

export function Credits() {
  return (
    <div className="page">
      <div className="page-title-block">
        <h1 className="page-title">Credits</h1>
      </div>
      <p className="muted">Muse 360 builds on these sources. Thank you to everyone who keeps them going.</p>
      <ul className="rows">
        {SOURCES.map(([name, url, what, terms]) => (
          <li key={name} className="row">
            <div className="row-main"><a className="row-title" href={url} target="_blank" rel="noreferrer">{name}</a><small className="muted">{what} {terms}</small></div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Shell() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const isOpen = usePageOpen();
  const { data: attentionSummary } = useApi<{ total: number; problems: number }>(admin ? '/attention/summary' : null, ['attention']);
  const { data: downloadsOverview } = useApi<{ summary: { activeCount: number; processingCount: number; readyCount: number; blockedCount: number; failedCount: number } }>(isOpen('/downloads') ? '/downloads/overview' : null, ['downloads', 'queue']);
  const problems = attentionSummary?.problems ?? 0;
  const activeDownloads = (downloadsOverview?.summary.activeCount ?? 0) + (downloadsOverview?.summary.processingCount ?? 0);
  const downloadIssues = (downloadsOverview?.summary.blockedCount ?? 0) + (downloadsOverview?.summary.failedCount ?? 0);
  const [open, setOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const mobileSheetRef = useRef<HTMLDivElement>(null);
  useFocusTrap(mobileSheetRef, sheetOpen, () => setSheetOpen(false));
  const [scrolled, setScrolled] = useState(false);
  const more = useRef<HTMLDetailsElement>(null);
  const path = useLocation({ select: (l) => l.pathname });
  const isSetup = path === '/setup';
  const { queue: importQueue, setQueue: setImportQueue } = useImportQueue(admin && !isSetup);
  const section =
    path === '/' ? 'home'
      : path.startsWith('/movies') ? 'movie'
        : path.startsWith('/tv') ? 'tv'
          : path.startsWith('/music/artist/') || path.startsWith('/music/album/') || path.startsWith('/title/') ? 'title'
            : path.startsWith('/music') ? 'music'
              : 'utility';
  const closeMore = () => more.current?.removeAttribute('open');
  useEffect(() => {
    closeMore();
    setSheetOpen(false);
    if (isSetup) setOpen(false);
  }, [path, isSetup]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (isSetup) return;
        e.preventDefault();
        setSheetOpen(false);
        setOpen(true);
      }
      if (e.key === 'Escape') {
        closeMore();
        setSheetOpen(false);
      }
    };
    const onClick = (e: MouseEvent) => { if (!more.current?.contains(e.target as Node)) closeMore(); };
    const onScroll = () => setScrolled(window.scrollY > 24);
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onClick);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onClick);
      window.removeEventListener('scroll', onScroll);
    };
  }, [isSetup]);

  if (isSetup) {
    return (
      <>
        <main id="main" data-section="setup">
          <Outlet />
        </main>
        <Toaster />
      </>
    );
  }

  const isPrimaryMobile = (tabPath: string) =>
    tabPath === '/' ? path === '/'
      : tabPath === '/movies' ? path.startsWith('/movies') || path.startsWith('/title/movie-')
        : tabPath === '/tv' ? path.startsWith('/tv') || path.startsWith('/title/tv-')
          : path.startsWith(tabPath);
  const inActivity = ACTIVITY.some((a) => path.startsWith(a.path));
  // Muse 360 Desktop gets an app layout: a sidebar with every section and a slim title bar.
  const desktop = Boolean(desktopBridge());
  const desktopTitle = inActivity ? (admin ? 'Activity' : 'Downloads')
    : path.startsWith('/settings') ? 'Settings'
      : SIDE_GROUPS.flatMap((g) => g.items).find((i) => isPrimaryMobile(i.path))?.label
        // Pages reached from inside another page, with no sidebar entry of their own.
        ?? (path.startsWith('/person') ? 'Cast and crew' : path.startsWith('/work') ? 'Library' : path === '/credits' ? 'Credits' : 'Muse 360');
  const mobileMoreActive = sheetOpen || !MOBILE_TABS.some((t) => isPrimaryMobile(t.path));

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      {desktop ? (
        <>
          <aside className="side">
            <Link to="/" className="wordmark" aria-label="Muse 360 home"><Logo height={20} /></Link>
            <nav aria-label="Main" className="side-nav">
              {SIDE_GROUPS.filter((group) => group.items.some((item) => isOpen(item.path))).map((group) => (
                <div key={group.label ?? 'main'} role="group" aria-label={group.label}>
                  {group.label && <p className="side-label">{group.label}</p>}
                  {group.items.filter((item) => isOpen(item.path)).map((item) => {
                    const Glyph = item.icon;
                    return (
                      <Link key={item.path} to={item.path} className="side-item" aria-current={isPrimaryMobile(item.path) ? 'page' : undefined}>
                        <Glyph />
                        <span className="side-text">{item.label}</span>
                      </Link>
                    );
                  })}
                </div>
              ))}
              {isOpen('/downloads') && <Link to="/downloads" className={`side-item${inActivity && !path.startsWith('/attention') ? ' is-active' : ''}`} aria-current={path === '/downloads' ? 'page' : undefined}>
                <Icon.downloads />
                <span className="side-text">Downloads</span>
                {activeDownloads > 0 && <span className="side-count" aria-label={`${activeDownloads} active ${activeDownloads === 1 ? 'download' : 'downloads'}`}>{activeDownloads}</span>}
              </Link>}
              {admin && (
                <Link to="/attention" className="side-item" aria-current={path.startsWith('/attention') ? 'page' : undefined}>
                  <Icon.bell />
                  <span className="side-text">Needs attention</span>
                  {problems > 0 && <span className="side-count" aria-label={`${problems} ${problems === 1 ? 'needs' : 'need'} attention`}>{problems}</span>}
                </Link>
              )}
            </nav>
            <Link to="/settings" className="side-item side-me" aria-label={me?.username ? `Settings for ${me.username}` : 'Settings'} activeProps={{ 'aria-current': 'page' }}>
              <Face name={me?.username ?? 'Muse'} avatar={me?.avatar ?? null} size={24} />
              <span className="side-text">{me?.username ?? 'Settings'}</span>
              <Icon.settings />
            </Link>
          </aside>
          <header className={scrolled ? 'nav nav-solid' : 'nav'}>
            <div className="nav-history" role="group" aria-label="History">
              <button type="button" className="icon-btn" aria-label="Back" onClick={() => window.history.back()}><Icon.left /></button>
              <button type="button" className="icon-btn" aria-label="Forward" onClick={() => window.history.forward()}><Icon.right /></button>
            </div>
            <p className="nav-title">{desktopTitle}</p>
            <div className="nav-right">
              <button className="nav-search" onClick={() => setOpen(true)} aria-label="Search (⌘K)">
                <Icon.search />
                <span className="nav-search-label">Search</span>
                <kbd className="kbd" aria-hidden="true">⌘K</kbd>
              </button>
            </div>
          </header>
        </>
      ) : (
        <header className={scrolled ? 'nav nav-solid' : 'nav'}>
          <Link to="/" className="wordmark" aria-label="Muse 360 home"><Logo height={26} /></Link>
          <nav aria-label="Main" className="tabs">
            {TABS.filter((t) => isOpen(t.path)).map((t) => (
              <Link key={t.path} to={t.path} activeOptions={{ exact: t.path === '/' }} activeProps={{ 'aria-current': 'page' }}>
                {t.label}
              </Link>
            ))}
            <details className="more" ref={more}>
              <summary className={MORE.some((m) => path.startsWith(m.path)) ? 'on' : undefined}>More</summary>
              <div className="more-menu" onClick={closeMore}>
                {MORE.filter((t) => isOpen(t.path)).map((t) => <Link key={t.path} to={t.path} activeProps={{ 'aria-current': 'page' }}>{t.label}</Link>)}
              </div>
            </details>
            {isOpen('/downloads') && <Link to="/downloads" className={`nav-downloads-link${inActivity && !path.startsWith('/attention') ? ' is-active' : ''}`} aria-current={path === '/downloads' ? 'page' : undefined}>
              Downloads
              {activeDownloads > 0 && <span className="nav-dl-count tabular">{activeDownloads}</span>}
              {admin && downloadIssues > 0 && <span className="nav-dl-warn-dot" aria-label={`${downloadIssues} download issues`} />}
            </Link>}
          </nav>
          <div className="nav-right">
            <button className="nav-search" onClick={() => setOpen(true)} aria-label="Search (⌘K)">
              <Icon.search />
              <span className="nav-search-label">Search</span>
              <kbd className="kbd" aria-hidden="true">⌘K</kbd>
            </button>
            {admin && (
              <Link to="/attention" className="icon-btn" aria-label={`Needs attention, ${problems} ${problems === 1 ? 'problem' : 'problems'}`}>
                <Icon.bell />
                {problems > 0 && <span className="dot" aria-hidden="true">{problems}</span>}
              </Link>
            )}
            <Link to="/settings" className="avatar-link" aria-label="Settings">
              <Face name={me?.username ?? 'Muse'} avatar={me?.avatar ?? null} size={32} />
            </Link>
          </div>
        </header>
      )}
      <main id="main" data-section={section}>
        <ImportQueueBanner mode="app" queue={importQueue} onQueueChange={setImportQueue} />
        <Outlet />
      </main>
      <footer className="footer">
        <p>
          Metadata provided by <a href="https://www.themoviedb.org" target="_blank" rel="noreferrer">TMDB</a>,{' '}
          <a href="https://thetvdb.com" target="_blank" rel="noreferrer">TheTVDB</a>, <a href="https://www.tvmaze.com" target="_blank" rel="noreferrer">TVmaze</a>,{' '}
          <a href="https://musicbrainz.org" target="_blank" rel="noreferrer">MusicBrainz</a> and <Link to="/credits">others</Link>. This product uses the TMDB API but is not endorsed or certified by TMDB.
        </p>
      </footer>
      {sheetOpen && (
        <>
          <div className="mobile-sheet-backdrop" onClick={() => setSheetOpen(false)} aria-hidden="true" />
          <div id="mobile-more-sheet" ref={mobileSheetRef} tabIndex={-1} className="mobile-sheet" role="dialog" aria-modal="true" aria-label="More navigation">
            <div className="mobile-sheet-handle" aria-hidden="true" />
            <button
              type="button"
              className="mobile-sheet-search"
              onClick={() => { setSheetOpen(false); setOpen(true); }}
            >
              <Icon.search />
              <span>Search titles, #tags, settings…</span>
            </button>
            <div className="mobile-sheet-grid" onClick={() => setSheetOpen(false)}>
              {MOBILE_MORE_ITEMS.filter((item) => isOpen(item.path)).map((item) => {
                const Glyph = item.icon;
                return (
                  <Link key={item.path} to={item.path} className="mobile-sheet-item" activeProps={{ 'aria-current': 'page' }}>
                    <span className="mobile-sheet-icon"><Glyph /></span>
                    <span>{item.label}</span>
                  </Link>
                );
              })}
              {isOpen('/downloads') && <Link
                to="/downloads"
                className={`mobile-sheet-item${inActivity && !path.startsWith('/attention') ? ' is-active' : ''}`}
                aria-current={path === '/downloads' ? 'page' : undefined}
              >
                <span className="mobile-sheet-icon">
                  <Icon.downloads />
                  {activeDownloads > 0 && <span className="mobile-badge" aria-hidden="true">{activeDownloads}</span>}
                </span>
                <span>Downloads</span>
              </Link>}
              {admin && (
                <Link
                  to="/attention"
                  className={`mobile-sheet-item${path.startsWith('/attention') ? ' is-active' : ''}`}
                  aria-current={path.startsWith('/attention') ? 'page' : undefined}
                >
                  <span className="mobile-sheet-icon">
                    <Icon.bell />
                    {problems > 0 && <span className="mobile-badge" aria-hidden="true">{problems}</span>}
                  </span>
                  <span>Attention</span>
                </Link>
              )}
              <Link to="/settings" className="mobile-sheet-item" activeProps={{ 'aria-current': 'page' }}>
                <span className="mobile-sheet-icon"><Icon.settings /></span>
                <span>Settings</span>
              </Link>
            </div>
          </div>
        </>
      )}
      <nav aria-label="Mobile navigation" className="mobile-bar">
        {MOBILE_TABS.filter((t) => isOpen(t.path)).map((t) => {
          const Glyph = t.icon;
          const active = isPrimaryMobile(t.path);
          return (
            <Link
              key={t.path}
              to={t.path}
              className={`mobile-tab${active ? ' is-active' : ''}`}
              data-accent={t.accent}
              aria-current={active ? 'page' : undefined}
              onClick={() => setSheetOpen(false)}
            >
              <span className="mobile-tab-icon"><Glyph /></span>
              <span className="mobile-tab-label">{t.label}</span>
            </Link>
          );
        })}
        <button
          type="button"
          className={`mobile-tab${mobileMoreActive ? ' is-active' : ''}`}
          data-accent="more"
          aria-expanded={sheetOpen}
          aria-controls="mobile-more-sheet"
          onClick={() => setSheetOpen((v) => !v)}
        >
          <span className="mobile-tab-icon">
            <Icon.grid />
            {admin && problems > 0 && <span className="mobile-tab-dot" aria-hidden="true" />}
          </span>
          <span className="mobile-tab-label">More</span>
        </button>
      </nav>
      <Spotlight open={open} onClose={() => setOpen(false)} />
      <AutoOnboarding />
      <ImportCelebrationHost queue={importQueue} onQueueChange={setImportQueue} />
      <MusicPreviewBar />
      <Toaster />
    </>
  );
}

function Toaster() {
  const toasts = useToasts();
  return (
    <div className="toaster" role="status" aria-live="polite">
      {toasts.map((t) => <p key={t.id} className="toast">{t.text}</p>)}
    </div>
  );
}

type PaletteEntry =
  | { kind: 'page'; id: string; label: string; sub: string; path: string; hash?: string }
  | { kind: 'action'; id: string; label: string; sub: string; run: () => Promise<void> }
  | { kind: 'tag'; id: string; label: string; sub: string; tag: string; to: '/movies' | '/tv' | '/music' };

/** Command Palette (⌘K): jump to any screen or settings panel, filter by #tag, run admin tasks, or search library + TMDB. */
function Spotlight({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const catalog = useCatalog(open); // asked for when the palette is first opened, not on every page load
  const lib = useLibrary();
  const admin = canDo(useMe(), 'admin');
  const isOpen = usePageOpen();
  const playingTrack = useMusicPreview();
  const navigateTrack = useTrackNavigator();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [remote, setRemote] = useState<Item[]>([]);
  const [remoteErr, setRemoteErr] = useState<string | null>(null);
  const [remoteMusic, setRemoteMusic] = useState<Item[]>([]);
  const [remoteMusicErr, setRemoteMusicErr] = useState<string | null>(null);
  const [mine, setMine] = useState<Item[]>([]);
  const [tags, setTags] = useState<{ tag: string; count: number; primaryType?: 'movie' | 'tv' | 'music' }[]>([]);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setQ('');
      setRemote([]);
      setRemoteErr(null);
      setRemoteMusic([]);
      setRemoteMusicErr(null);
      setMine([]);
      setActive(0);
      d.showModal();
      void api<{ tag: string; count: number; primaryType?: 'movie' | 'tv' | 'music' }[]>('/tags').then(setTags, () => setTags([]));
    } else if (!open && d.open) d.close();
  }, [open]);

  // Your library, searched by the server (it can hold 100k+ titles).
  useEffect(() => {
    const term = q.trim();
    if (!term || term.startsWith('#')) return setMine([]);
    let live = true;
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      api<Entry[]>(`/library/search?shown=search&q=${encodeURIComponent(term)}&limit=8`, { signal: ctrl.signal })
        .then((list) => { remember(list); if (live) setMine(list.map(entryToItem)); })
        .catch(() => live && setMine([]));
    }, 120);
    return () => { live = false; ctrl.abort(); clearTimeout(t); };
  }, [q]);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2 || term.startsWith('#')) {
      setRemote([]);
      setRemoteErr(null);
      return;
    }
    let live = true;
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      setRemoteErr(null);
      type TmdbRow = Parameters<typeof fromTmdb>[0] & { media_type?: string; release_date?: string; first_air_date?: string; popularity?: number };
      type R = { results: TmdbRow[] };
      const maxYear = new Date().getFullYear() + 2;
      const ym = term.match(/^(.*?)(?:[\s,–—-]+)?[(\[]?\s*((?:19|20)\d{2})\s*[)\]]?$/);
      const yNum = ym ? Number(ym[2]) : null;
      const cleanQ = ym ? ym[1]!.replace(/[\s,–—-]+$/, '').trim() : '';
      const hasYear = Boolean(ym && cleanQ.length >= 2 && yNum !== null && yNum >= 1900 && yNum <= maxYear);

      const baseQuery = hasYear ? cleanQ : term;
      const toRoman = baseQuery.replace(/\b(1[0-2]|[2-9])\b/g, (m, n: string, off: number) => {
        if (off === 0) return m;
        const map: Record<string, string> = { '2': 'II', '3': 'III', '4': 'IV', '5': 'V', '6': 'VI', '7': 'VII', '8': 'VIII', '9': 'IX', '10': 'X', '11': 'XI', '12': 'XII' };
        return map[n] ?? m;
      });
      const toArabic = baseQuery.replace(/\b(XII|XI|IX|VIII|VII|VI|IV|III|II)\b/gi, (m, r: string, off: number) => {
        if (off === 0) return m;
        const map: Record<string, string> = { ii: '2', iii: '3', iv: '4', vi: '6', vii: '7', viii: '8', ix: '9', xi: '11', xii: '12' };
        return map[r.toLowerCase()] ?? m;
      });
      const altNumQuery = toRoman.toLowerCase() !== baseQuery.toLowerCase()
        ? toRoman
        : toArabic.toLowerCase() !== baseQuery.toLowerCase()
          ? toArabic
          : null;

      if (!hasYear && !altNumQuery) {
        tmdb<R>(`/search/multi?query=${encodeURIComponent(term)}`, { signal: ctrl.signal })
          .then((r) => {
            if (!live) return;
            setRemote((r.results ?? []).filter((x) => x.media_type === 'movie' || x.media_type === 'tv').slice(0, 6).map((x) => fromTmdb(x, x.media_type as 'movie' | 'tv')));
            setRemoteErr(null);
          })
          .catch((err: Error) => {
            if (!live || ctrl.signal.aborted) return;
            setRemote([]);
            setRemoteErr(err.message || 'Online movie and TV search is temporarily unavailable.');
          });
        return;
      }

      const reqs: (Promise<R> | null)[] = [
        hasYear ? tmdb<R>(`/search/movie?query=${encodeURIComponent(cleanQ)}&year=${yNum}`, { signal: ctrl.signal }) : null,
        hasYear ? tmdb<R>(`/search/tv?query=${encodeURIComponent(cleanQ)}&first_air_date_year=${yNum}`, { signal: ctrl.signal }) : null,
        tmdb<R>(`/search/multi?query=${encodeURIComponent(baseQuery)}`, { signal: ctrl.signal }),
        altNumQuery ? tmdb<R>(`/search/multi?query=${encodeURIComponent(altNumQuery)}`, { signal: ctrl.signal }) : null,
      ];
      void Promise.allSettled(reqs.map((p) => p ?? Promise.resolve<R | null>(null))).then((settled) => {
        if (!live || ctrl.signal.aborted) return;
        const active = settled.filter((_, i) => reqs[i] !== null);
        if (active.length > 0 && active.every((s) => s.status === 'rejected')) {
          const firstErr = active.find((s): s is PromiseRejectedResult => s.status === 'rejected')?.reason as Error | undefined;
          setRemote([]);
          setRemoteErr(firstErr?.message || 'Online movie and TV search is temporarily unavailable.');
          return;
        }
        const pick = (i: number): R => {
          const s = settled[i];
          return s && s.status === 'fulfilled' && s.value ? s.value : { results: [] };
        };
        const mYear = pick(0);
        const tYear = pick(1);
        const multi = pick(2);
        const multiAlt = pick(3);
        const merged: { row: TmdbRow; kind: 'movie' | 'tv'; rank: number }[] = [];
        const seen = new Set<string>();
        const push = (row: TmdbRow, kind: 'movie' | 'tv') => {
          const key = `${kind}:${row.id}`;
          if (seen.has(key)) return;
          seen.add(key);
          const yr = Number((row.release_date || row.first_air_date || '').slice(0, 4)) || null;
          const titleHasYear = hasYear && new RegExp(`\\b${yNum}\\b`).test(row.title ?? row.name ?? '');
          const exactYear = hasYear ? (yr === yNum ? 2 : titleHasYear ? 2 : yr !== null && Math.abs(yr - yNum!) <= 1 ? 1 : 0) : 0;
          merged.push({ row, kind, rank: exactYear * 1000 + (row.popularity ?? 0) });
        };
        for (const r of mYear.results) push(r, 'movie');
        for (const r of tYear.results) push(r, 'tv');
        for (const r of [...multi.results, ...multiAlt.results]) {
          if (r.media_type === 'movie' || r.media_type === 'tv') push(r, r.media_type);
        }
        merged.sort((a, b) => b.rank - a.rank);
        setRemote(merged.slice(0, 6).map((x) => fromTmdb(x.row, x.kind)));
        setRemoteErr(null);
      });
    }, 250);
    return () => { live = false; ctrl.abort(); clearTimeout(t); };
  }, [q]);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2 || term.startsWith('#')) {
      setRemoteMusic([]);
      setRemoteMusicErr(null);
      return;
    }
    let live = true;
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      setRemoteMusicErr(null);
      type MbHit = { mbid: string; name: string; artistName?: string | null; albumTitle?: string | null; albumMbid?: string | null; lengthMs?: number | null; year?: number | null; coverUrl?: string; inLibrary?: boolean; workId?: string | null; status?: 'none' | 'available' | 'wanted' | 'skipped' };
      void Promise.allSettled([
        api<MbHit[]>(`/music/search?q=${encodeURIComponent(term)}&type=artist`, { signal: ctrl.signal }),
        api<MbHit[]>(`/music/search?q=${encodeURIComponent(term)}&type=album`, { signal: ctrl.signal }),
        api<MbHit[]>(`/music/search?q=${encodeURIComponent(term)}&type=track`, { signal: ctrl.signal }),
      ]).then(async (settled) => {
        if (!live || ctrl.signal.aborted) return;
        if (settled.every((s) => s.status === 'rejected')) {
          const firstErr = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected')?.reason as Error | undefined;
          setRemoteMusic([]);
          setRemoteMusicErr(firstErr?.message || 'Online music search is temporarily unavailable.');
          return;
        }
        const artists = settled[0].status === 'fulfilled' ? settled[0].value : [];
        const albums = settled[1].status === 'fulfilled' ? settled[1].value : [];
        const tracks = settled[2].status === 'fulfilled' ? settled[2].value : [];
        const topArtists = artists.slice(0, 2);
        const topAlbums = albums.slice(0, 2);
        const topTracks = tracks.slice(0, 3);
        const lookupKey = (kind: 'artist' | 'album' | 'track', hit: MbHit) => hit.workId ?? `${kind}-${hit.mbid.toLowerCase()}`;
        const toLookup: string[] = [];
        for (const a of topArtists) if (!a.status && (a.inLibrary || a.workId)) toLookup.push(lookupKey('artist', a));
        for (const a of topAlbums) if (!a.status && (a.inLibrary || a.workId)) toLookup.push(lookupKey('album', a));
        for (const tr of topTracks) if (!tr.status && (tr.inLibrary || tr.workId)) toLookup.push(lookupKey('track', tr));
        const looked = toLookup.length
          ? await api<Record<string, Entry>>('/library/lookup', { json: { keys: toLookup }, signal: ctrl.signal }).catch(() => ({} as Record<string, Entry>))
          : ({} as Record<string, Entry>);
        if (!live || ctrl.signal.aborted) return;
        const entries = Object.values(looked);
        if (entries.length) remember(entries);
        const statusFor = (kind: 'artist' | 'album' | 'track', hit: MbHit) =>
          hit.status ?? looked[lookupKey(kind, hit)]?.status ?? 'none';
        const hits: Item[] = [
          ...topArtists.map((a) => ({
            id: `artist-${a.mbid.toLowerCase()}`, mbid: a.mbid, workId: a.workId ?? undefined, type: 'music' as const, kind: 'artist',
            title: a.name, overview: '', status: statusFor('artist', a),
          })),
          ...topAlbums.map((a) => ({
            id: `album-${a.mbid.toLowerCase()}`, mbid: a.mbid, workId: a.workId ?? undefined, type: 'music' as const, kind: 'album',
            title: a.name, artistName: a.artistName ?? undefined, year: a.year ?? undefined,
            poster: a.coverUrl ? img(a.coverUrl) : undefined, overview: '', status: statusFor('album', a),
          })),
          ...topTracks.map((tr) => ({
            id: `track-${tr.mbid.toLowerCase()}`, mbid: tr.mbid, workId: tr.workId ?? undefined, type: 'music' as const, kind: 'track',
            title: tr.name, artistName: tr.artistName ?? undefined, albumTitle: tr.albumTitle ?? undefined, albumMbid: tr.albumMbid ?? undefined,
            lengthMs: tr.lengthMs ?? undefined, year: tr.year ?? undefined,
            poster: tr.coverUrl ? img(tr.coverUrl) : undefined, overview: '', status: statusFor('track', tr),
          })),
        ];
        setRemoteMusic(hits);
        setRemoteMusicErr(null);
      });
    }, 320);
    return () => { live = false; ctrl.abort(); clearTimeout(t); };
  }, [q]);

  const needle = q.trim().toLowerCase();
  const tagNeedle = needle.startsWith('#') ? needle.slice(1) : needle;
  const match = (i: Item) => i.title.toLowerCase().includes(needle);
  // Library matches (ranked by the server: exact, starts-with, contains), then matching catalog / TMDB / MusicBrainz titles.
  const local = needle && !needle.startsWith('#') ? [...new Map([...mine, ...(catalog ? allItems(catalog).filter(match) : [])].map((i) => [i.id, i])).values()].slice(0, 5) : [];
  const discover = needle && !needle.startsWith('#') ? remote.filter((r) => !local.some((l) => l.id === r.id)).slice(0, Math.max(3, 8 - local.length)) : [];
  const discoverMusic = needle && !needle.startsWith('#') ? remoteMusic.filter((r) => !local.some((l) => l.id === r.id)).slice(0, 5) : [];

  const settingsDeepLinks: PaletteEntry[] = admin ? [
    { kind: 'page', id: 's-setup', label: 'First-time setup wizard', sub: 'Guided onboarding', path: '/setup' },
    { kind: 'page', id: 's-health', label: 'Health, disk space and tasks', sub: 'Settings → System', path: '/settings', hash: '#/settings?s=health' },
    { kind: 'page', id: 's-quality', label: 'Quality targets', sub: 'Settings → Quality and downloads', path: '/settings', hash: '#/settings?s=quality' },
    { kind: 'page', id: 's-devices', label: 'Devices and sign-in history', sub: 'Settings → People and access', path: '/settings', hash: '#/settings?s=devices' },
    { kind: 'page', id: 's-profiles', label: 'Profiles: who’s watching', sub: 'Settings → You', path: '/settings', hash: '#/settings?s=profiles' },
    { kind: 'page', id: 's-libraries', label: 'Libraries', sub: 'Settings → Library', path: '/settings', hash: '#/settings?s=libraries' },
    { kind: 'page', id: 's-files', label: 'Naming and importing files', sub: 'Settings → Library', path: '/settings', hash: '#/settings?s=files' },
    { kind: 'page', id: 's-subtitles', label: 'Subtitles', sub: 'Settings → Library', path: '/settings', hash: '#/settings?s=subtitles' },
    { kind: 'page', id: 's-indexers', label: 'Indexers (Prowlarr and Jackett)', sub: 'Settings → Quality and downloads', path: '/settings', hash: '#/settings?s=indexers' },
    { kind: 'page', id: 's-clients', label: 'Download clients and throttling', sub: 'Settings → Quality and downloads', path: '/settings', hash: '#/settings?s=clients' },
    { kind: 'page', id: 's-integrations', label: 'Apps and automation', sub: 'Settings → Integrations', path: '/settings', hash: '#/settings?s=integrations' },
    { kind: 'page', id: 's-smarthome', label: 'Smart home and Alexa', sub: 'Settings → Integrations', path: '/settings', hash: '#/settings?s=smarthome' },
    { kind: 'page', id: 's-cleanup', label: 'Storage and clean-up', sub: 'Settings → Library', path: '/settings', hash: '#/settings?s=cleanup' },
    { kind: 'page', id: 's-backup', label: 'Backup and restore', sub: 'Settings → System', path: '/settings', hash: '#/settings?s=backup' },
    { kind: 'page', id: 's-import', label: 'Move from Sonarr / Radarr / Lidarr / Seerr', sub: 'Settings → Integrations', path: '/settings', hash: '#/settings?s=import' },
  ] : [];

  const runTask = (kind: string) => async () => {
    await api(`/system/tasks/${encodeURIComponent(kind)}/run`, { method: 'POST' });
    toast('Queued. It runs in the background.');
  };
  const adminActions: PaletteEntry[] = admin ? [
    { kind: 'action', id: 'act-rss', label: 'Check indexers for new releases now', sub: 'Run background task', run: runTask('rss-sync') },
    { kind: 'action', id: 'act-scan', label: 'Scan all library folders', sub: 'Run background task', run: runTask('scan-all') },
    { kind: 'action', id: 'act-media', label: 'Sync with Plex, Jellyfin and Emby', sub: 'Run background task', run: runTask('media-sync') },
    { kind: 'action', id: 'act-subs', label: 'Download missing subtitles', sub: 'Run background task', run: runTask('fetch-subtitles') },
    { kind: 'action', id: 'act-franchises', label: 'Check franchises for new movies', sub: 'Run background task', run: runTask('sync-franchises') },
  ] : [];

  const playerActions: PaletteEntry[] = playingTrack ? [
    {
      kind: 'action',
      id: 'act-music-toggle',
      label: playingTrack.playing ? `Pause “${playingTrack.title}”` : `Play “${playingTrack.title}”`,
      sub: `Music Player · ${playingTrack.artist}`,
      run: async () => { await toggleCurrentPlayback(); },
    },
    ...(playingTrack.queue.length > 1 ? [
      { kind: 'action', id: 'act-music-next', label: 'Next Track', sub: 'Music Player', run: async () => { nextMusicTrack(); } } as PaletteEntry,
      { kind: 'action', id: 'act-music-prev', label: 'Previous Track', sub: 'Music Player', run: async () => { prevMusicTrack(); } } as PaletteEntry,
    ] : []),
    ...(!playingTrack.isLiveRadio ? [
      {
        kind: 'action',
        id: 'act-music-album',
        label: `Go to Playing Album${playingTrack.album ? ` (${playingTrack.album})` : ''}`,
        sub: 'Music Navigation',
        run: async () => { await navigateTrack(playingTrack, 'album'); },
      } as PaletteEntry,
      {
        kind: 'action',
        id: 'act-music-artist',
        label: `Go to Playing Artist (${playingTrack.artist})`,
        sub: 'Music Navigation',
        run: async () => { await navigateTrack(playingTrack, 'artist'); },
      } as PaletteEntry,
      {
        kind: 'action',
        id: 'act-music-radio',
        label: `Start Radio from ${playingTrack.artist}`,
        sub: 'Music Player · Smart Radio',
        run: async () => { await startMusicRadio({ artistMbid: playingTrack.artistMbid, artist: playingTrack.artist, title: playingTrack.title }); },
      } as PaletteEntry,
    ] : []),
    {
      kind: 'action',
      id: 'act-music-stage',
      label: playingTrack.stageOpen ? 'Exit Full-Screen Stage' : 'Open Full-Screen Stage',
      sub: 'Music Player',
      run: async () => { togglePlayerStage(); },
    },
    {
      kind: 'action',
      id: 'act-music-sleep',
      label: 'Set Sleep Timer (30 min)',
      sub: 'Music Player · 10s fade-out',
      run: async () => { setSleepTimer('countdown', 30); },
    },
    {
      kind: 'action',
      id: 'act-music-shuffle',
      label: playingTrack.shuffle ? 'Disable Shuffle' : 'Enable Shuffle',
      sub: 'Music Player',
      run: async () => { togglePlayerShuffle(); },
    },
  ] : [];

  const allPages: PaletteEntry[] = [
    ...[...TABS, ...MORE, ...(admin ? ACTIVITY : ACTIVITY.slice(0, 1)), { path: '/settings', label: 'Settings' }].filter((p) => isOpen(p.path)).map((p): PaletteEntry => ({
      kind: 'page', id: `p-${p.path}`, label: p.label, sub: 'Page', path: p.path,
    })),
    ...settingsDeepLinks,
  ];
  const matchedPages = needle ? allPages.filter((p) => `${p.label} ${p.sub}`.toLowerCase().includes(needle)).slice(0, 4) : [];
  const matchedActions = needle ? [...playerActions, ...adminActions].filter((a) => `${a.label} ${a.sub}`.toLowerCase().includes(needle)).slice(0, 4) : [];
  const matchedTags: PaletteEntry[] = (needle.startsWith('#') || needle.length >= 2)
    ? tags.filter((t) => !tagNeedle || t.tag.toLowerCase().includes(tagNeedle)).slice(0, 4).map((t) => {
      const to = t.primaryType === 'tv' ? '/tv' : t.primaryType === 'music' ? '/music' : '/movies';
      const area = t.primaryType === 'tv' ? 'TV' : t.primaryType === 'music' ? 'Music' : 'Movies';
      return { kind: 'tag', id: `tag-${t.tag}`, label: `#${t.tag}`, sub: `Open ${area} · ${t.count} ${t.count === 1 ? 'title' : 'titles'}`, tag: t.tag, to };
    })
    : [];

  const quickPages = ([
    ...(playerActions.length > 0 ? playerActions.slice(0, 2) : []),
    { kind: 'page', id: 'q-movies', label: 'Movies and franchises', sub: 'Page', path: '/movies' },
    { kind: 'page', id: 'q-tv', label: 'TV', sub: 'Page', path: '/tv' },
    { kind: 'page', id: 'q-music', label: 'Music', sub: 'Page', path: '/music' },
    { kind: 'page', id: 'q-downloads', label: 'Downloads', sub: 'Page', path: '/downloads' },
    ...(admin ? [
      { kind: 'page', id: 'q-health', label: 'Health, disk space and tasks', sub: 'Settings', path: '/settings', hash: '#/settings?s=health' } as PaletteEntry,
      adminActions[0]!,
    ] : []),
  ] as PaletteEntry[]).filter((p) => p.kind !== 'page' || isOpen(p.path));

  const rows: (Item | PaletteEntry)[] = needle
    ? [...matchedPages, ...matchedActions, ...matchedTags, ...local, ...discover, ...discoverMusic]
    : quickPages;

  const isPalette = (r: Item | PaletteEntry): r is PaletteEntry => 'sub' in r;
  const go = (row: (typeof rows)[number] | undefined) => {
    if (!row) return;
    onClose();
    if (isPalette(row)) {
      if (row.kind === 'action') {
        void row.run().catch((e: Error) => toast(e.message));
      } else if (row.kind === 'tag') {
        void navigate({ to: row.to, search: { tag: row.tag } as never });
      } else if (row.hash) {
        location.hash = row.hash;
      } else {
        void navigate({ to: row.path });
      }
      return;
    }
    void navigate(detailLink(row));
  };

  const renderPalette = (p: PaletteEntry, idx: number) => (
    <li key={p.id} id={`hit-${idx}`} role="option" aria-selected={idx === active} onMouseEnter={() => setActive(idx)} onClick={() => go(p)}>
      <span className="thumb page-hit" aria-hidden="true">{p.kind === 'tag' ? '#' : <Icon.right />}</span>
      <span className="hit-text"><span>{p.label}</span><small>{p.sub}</small></span>
    </li>
  );

  const renderItem = (h: Item, idx: number) => (
    <li key={h.id} id={`hit-${idx}`} role="option" aria-selected={idx === active} onMouseEnter={() => setActive(idx)} onClick={() => go(h)}>
      <Art item={h} kind="poster" className="thumb" />
      <span className="hit-text">
        <span>{h.title}</span>
        <small>{[h.type === 'tv' ? 'TV show' : h.type === 'movie' ? 'Movie' : h.kind === 'artist' ? 'Artist' : h.kind === 'track' ? 'Song' : 'Album', h.artistName, h.albumTitle, h.year].filter(Boolean).join(' · ')}</small>
      </span>
      {statusOf(h, lib) !== 'none' && <small className={`hit-status s-${statusOf(h, lib)}`}>{STATUS_LABEL[statusOf(h, lib)]}</small>}
    </li>
  );

  const actionOffset = matchedPages.length;
  const tagOffset = actionOffset + matchedActions.length;
  const localOffset = tagOffset + matchedTags.length;
  const discoverOffset = localOffset + local.length;
  const discoverMusicOffset = discoverOffset + discover.length;

  return (
    <dialog ref={ref} className="spotlight" onClose={onClose} onClick={(e) => e.target === ref.current && onClose()} aria-label="Command palette">
      <div className="spotlight-field">
        <Icon.search />
        <input
          autoFocus
          value={q}
          placeholder="Search titles, #tags, settings, or actions…"
          aria-controls="spotlight-results"
          aria-activedescendant={rows[active] ? `hit-${active}` : undefined}
          onChange={(e) => { setQ(e.target.value); setActive(0); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, rows.length - 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            if (e.key === 'Enter') go(rows[active]);
          }}
        />
        <kbd className="kbd spotlight-esc" aria-hidden="true">ESC</kbd>
        <button type="button" className="spotlight-close" onClick={onClose} aria-label="Close search">×</button>
      </div>
      <ul id="spotlight-results" role="listbox">
        {!needle ? (
          <>
            <li role="presentation" className="spotlight-group">Quick jump and actions</li>
            {quickPages.map((p, i) => renderPalette(p, i))}
          </>
        ) : (
          <>
            {matchedPages.length > 0 && <li role="presentation" className="spotlight-group">Pages and settings</li>}
            {matchedPages.map((p, i) => renderPalette(p, i))}
            {matchedActions.length > 0 && <li role="presentation" className="spotlight-group">Quick actions</li>}
            {matchedActions.map((a, i) => renderPalette(a, actionOffset + i))}
            {matchedTags.length > 0 && <li role="presentation" className="spotlight-group">Tags</li>}
            {matchedTags.map((t, i) => renderPalette(t, tagOffset + i))}
            {local.length > 0 && <li role="presentation" className="spotlight-group">In your library and catalog</li>}
            {local.map((h, i) => renderItem(h, localOffset + i))}
            {discover.length > 0 && <li role="presentation" className="spotlight-group">Discover on TMDB</li>}
            {discover.map((h, i) => renderItem(h, discoverOffset + i))}
            {remoteErr && !discover.length && (
              <li role="status" className="spotlight-empty">{remoteErr}</li>
            )}
            {discoverMusic.length > 0 && <li role="presentation" className="spotlight-group">Discover music</li>}
            {discoverMusic.map((h, i) => renderItem(h, discoverMusicOffset + i))}
            {remoteMusicErr && !discoverMusic.length && (
              <li role="status" className="spotlight-empty">{remoteMusicErr}</li>
            )}
            {!rows.length && !remoteErr && !remoteMusicErr && <li className="spotlight-empty">No matches for “{q}”. Try a title, #tag, setting, or task name.</li>}
          </>
        )}
      </ul>
      <div className="spotlight-foot" aria-hidden="true">
        <span><kbd className="kbd">↑</kbd> <kbd className="kbd">↓</kbd> Navigate</span>
        <span><kbd className="kbd">↵</kbd> Run / Open</span>
        <span><kbd className="kbd">#</kbd> Filter tags</span>
        <span><kbd className="kbd">ESC</kbd> Close</span>
      </div>
    </dialog>
  );
}
