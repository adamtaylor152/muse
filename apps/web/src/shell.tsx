import { Link, Outlet, useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { api, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { allItems, fromTmdb, img, STATUS_LABEL, tmdb, useCatalog, type Item } from './data.ts';
import { Face } from './history.tsx';
import { entryToItem, remember, statusOf, useLibrary, useToasts, type Entry } from './library.ts';
import { Logo } from './logo.tsx';
import { AutoOnboarding } from './plex-panel.tsx';
import { Art, detailLink, Icon } from './ui.tsx';
import { MusicPreviewBar } from './music-extras.tsx';

const TABS = [
  { path: '/', label: 'Home' },
  { path: '/movies', label: 'Movies' },
  { path: '/tv', label: 'TV' },
  { path: '/music', label: 'Music' },
  { path: '/watchlist', label: 'Watchlist' },
];
/** The More menu. */
const MORE = [
  { path: '/lists', label: 'Lists' },
  { path: '/requests', label: 'Requests' },
  { path: '/stats', label: 'Stats' },
  { path: '/calendar', label: 'Calendar' },
  { path: '/history', label: 'History' },
];
/** Admin pages, shown as one Activity area with tabs. Everyone can open Downloads. */
const ACTIVITY = [
  { path: '/downloads', label: 'Downloads' },
  { path: '/wanted', label: 'Wanted' },
  { path: '/attention', label: 'Needs attention' },
  { path: '/blocklist', label: 'Blocklist' },
  { path: '/library-import', label: 'Import library' },
  { path: '/import-files', label: 'Import files' },
  { path: '/activity', label: 'Log' },
];
/** A phone's bottom bar fits this many tabs; the rest join the More menu there. */
const PHONE_TABS = 3;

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
  ['TRaSH Guides', 'https://trash-guides.info', 'Suggested lists of good and low-quality release groups.', 'MIT licence.'],
] as const;

export function Credits() {
  return (
    <div className="page">
      <div className="page-title-block">
        <span className="page-kicker">About · Sources</span>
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
  const { data: attention } = useApi<unknown[]>(admin ? '/attention' : null, ['attention']);
  const problems = attention?.length ?? 0;
  const [open, setOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const more = useRef<HTMLDetailsElement>(null);
  const path = useLocation({ select: (l) => l.pathname });
  const section =
    path === '/' ? 'home'
      : path.startsWith('/movies') ? 'movie'
        : path.startsWith('/tv') ? 'tv'
          : path.startsWith('/music/artist/') || path.startsWith('/music/album/') || path.startsWith('/title/') ? 'title'
            : path.startsWith('/music') ? 'music'
              : 'utility';
  const closeMore = () => more.current?.removeAttribute('open');
  useEffect(closeMore, [path]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(true);
      }
      if (e.key === 'Escape') closeMore();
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
  }, []);

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className={scrolled ? 'nav nav-solid' : 'nav'}>
        <Link to="/" className="wordmark" aria-label="Muse 360 home"><Logo height={26} /></Link>
        <nav aria-label="Main" className="tabs">
          {TABS.map((t) => (
            <Link key={t.path} to={t.path} activeOptions={{ exact: t.path === '/' }} activeProps={{ 'aria-current': 'page' }}>
              {t.label}
            </Link>
          ))}
          <button className="tab-search" onClick={() => setOpen(true)}>Search</button>
          <details className="more" ref={more}>
            <summary className={MORE.some((m) => path.startsWith(m.path)) ? 'on' : undefined}>More</summary>
            <div className="more-menu" onClick={closeMore}>
              {TABS.slice(PHONE_TABS).map((t) => <Link key={t.path} to={t.path} className="phone-only" activeProps={{ 'aria-current': 'page' }}>{t.label}</Link>)}
              {MORE.map((t) => <Link key={t.path} to={t.path} activeProps={{ 'aria-current': 'page' }}>{t.label}</Link>)}
              {!admin && <Link to="/downloads" activeProps={{ 'aria-current': 'page' }}>Downloads</Link>}
            </div>
          </details>
        </nav>
        <div className="nav-right">
          <button className="nav-search" onClick={() => setOpen(true)} aria-label="Search (⌘K)">
            <Icon.search />
            <span className="nav-search-label">Search</span>
            <kbd className="kbd" aria-hidden="true">⌘K</kbd>
          </button>
          {admin && (
            <Link to={problems ? '/attention' : '/downloads'} className="icon-btn" aria-label={`Activity, ${problems} ${problems === 1 ? 'needs' : 'need'} attention`}>
              <Icon.bell />
              {problems > 0 && <span className="dot" aria-hidden="true">{problems}</span>}
            </Link>
          )}
          <Link to="/settings" className="avatar-link" aria-label="Settings">
            <Face name={me?.username ?? 'Muse'} avatar={me?.avatar ?? null} size={32} />
          </Link>
        </div>
      </header>
      <main id="main" data-section={section}>
        <Outlet />
      </main>
      <footer className="footer">
        <p>
          Metadata provided by <a href="https://www.themoviedb.org" target="_blank" rel="noreferrer">TMDB</a>,{' '}
          <a href="https://thetvdb.com" target="_blank" rel="noreferrer">TheTVDB</a>, <a href="https://www.tvmaze.com" target="_blank" rel="noreferrer">TVmaze</a>,{' '}
          <a href="https://musicbrainz.org" target="_blank" rel="noreferrer">MusicBrainz</a> and <Link to="/credits">others</Link>. This product uses the TMDB API but is not endorsed or certified by TMDB.
        </p>
      </footer>
      <Spotlight open={open} onClose={() => setOpen(false)} />
      <AutoOnboarding />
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

/** Spotlight-style search: your library first, then TMDB results you can add. */
function Spotlight({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const catalog = useCatalog();
  const lib = useLibrary();
  const admin = canDo(useMe(), 'admin');
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [remote, setRemote] = useState<Item[]>([]);
  const [remoteMusic, setRemoteMusic] = useState<Item[]>([]);
  const [mine, setMine] = useState<Item[]>([]);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setQ('');
      setRemote([]);
      setRemoteMusic([]);
      setMine([]);
      setActive(0);
      d.showModal();
    } else if (!open && d.open) d.close();
  }, [open]);

  // Your library, searched by the server (it can hold 100k+ titles).
  useEffect(() => {
    const term = q.trim();
    if (!term) return setMine([]);
    let live = true;
    const t = setTimeout(() => {
      api<Entry[]>(`/library/search?q=${encodeURIComponent(term)}&limit=8`)
        .then((list) => { remember(list); if (live) setMine(list.map(entryToItem)); })
        .catch(() => live && setMine([]));
    }, 120);
    return () => { live = false; clearTimeout(t); };
  }, [q]);

  useEffect(() => {
    const term = q.trim();
    if (!catalog?.live || term.length < 2) return setRemote([]);
    const t = setTimeout(() => {
      type R = { results: (Parameters<typeof fromTmdb>[0] & { media_type: string })[] };
      tmdb<R>(`/search/multi?query=${encodeURIComponent(term)}`)
        .then((r) => setRemote(r.results.filter((x) => x.media_type === 'movie' || x.media_type === 'tv').slice(0, 6).map((x) => fromTmdb(x, x.media_type as 'movie' | 'tv'))))
        .catch(() => setRemote([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q, catalog?.live]);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return setRemoteMusic([]);
    let live = true;
    const t = setTimeout(() => {
      type MbHit = { mbid: string; name: string; artistName?: string | null; albumTitle?: string | null; albumMbid?: string | null; lengthMs?: number | null; year?: number | null; coverUrl?: string; inLibrary?: boolean; workId?: string | null; status?: 'none' | 'available' | 'wanted' | 'skipped' };
      void Promise.all([
        api<MbHit[]>(`/music/search?q=${encodeURIComponent(term)}&type=artist`).catch(() => []),
        api<MbHit[]>(`/music/search?q=${encodeURIComponent(term)}&type=album`).catch(() => []),
        api<MbHit[]>(`/music/search?q=${encodeURIComponent(term)}&type=track`).catch(() => []),
      ]).then(([artists, albums, tracks]) => {
        if (!live) return;
        const hits: Item[] = [
          ...artists.slice(0, 2).map((a) => ({
            id: `artist-${a.mbid}`, mbid: a.mbid, workId: a.workId ?? undefined, type: 'music' as const, kind: 'artist',
            title: a.name, overview: '', status: a.inLibrary ? ('available' as const) : ('none' as const),
          })),
          ...albums.slice(0, 2).map((a) => ({
            id: `album-${a.mbid}`, mbid: a.mbid, workId: a.workId ?? undefined, type: 'music' as const, kind: 'album',
            title: a.name, artistName: a.artistName ?? undefined, year: a.year ?? undefined,
            poster: a.coverUrl ? img(a.coverUrl) : undefined, overview: '', status: a.inLibrary ? ('available' as const) : ('none' as const),
          })),
          ...tracks.slice(0, 3).map((tr) => ({
            id: `track-${tr.mbid}`, mbid: tr.mbid, workId: tr.workId ?? undefined, type: 'music' as const, kind: 'track',
            title: tr.name, artistName: tr.artistName ?? undefined, albumTitle: tr.albumTitle ?? undefined, albumMbid: tr.albumMbid ?? undefined,
            lengthMs: tr.lengthMs ?? undefined, year: tr.year ?? undefined,
            poster: tr.coverUrl ? img(tr.coverUrl) : undefined, overview: '', status: tr.status ?? (tr.inLibrary ? 'available' : 'none'),
          })),
        ];
        setRemoteMusic(hits);
      });
    }, 320);
    return () => { live = false; clearTimeout(t); };
  }, [q]);

  const needle = q.trim().toLowerCase();
  const match = (i: Item) => i.title.toLowerCase().includes(needle);
  // Library matches (ranked by the server: exact, starts-with, contains), then matching catalog / TMDB / MusicBrainz titles.
  const local = needle ? [...new Map([...mine, ...(catalog ? allItems(catalog).filter(match) : [])].map((i) => [i.id, i])).values()].slice(0, 5) : [];
  const discover = needle ? remote.filter((r) => !local.some((l) => l.id === r.id)).slice(0, 5) : [];
  const discoverMusic = needle ? remoteMusic.filter((r) => !local.some((l) => l.id === r.id)).slice(0, 5) : [];

  // Pages by name come first, so every screen is a few keys away.
  const allPages = [...TABS, ...MORE, ...(admin ? ACTIVITY : ACTIVITY.slice(0, 1)), { path: '/settings', label: 'Settings' }];
  const pages = needle ? allPages.filter((p) => p.label.toLowerCase().includes(needle)).slice(0, 3) : [];
  const quickPages = [
    { path: '/movies', label: 'Movies' },
    { path: '/tv', label: 'TV' },
    { path: '/music', label: 'Music' },
    { path: '/lists', label: 'Lists' },
    { path: '/stats', label: 'Stats' },
    { path: '/settings', label: 'Settings' },
  ];
  const rows: (Item | { path: string; label: string })[] = needle ? [...pages, ...local, ...discover, ...discoverMusic] : quickPages;

  const go = (row: (typeof rows)[number] | undefined) => {
    if (!row) return;
    onClose();
    void navigate('path' in row ? { to: row.path } : detailLink(row));
  };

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

  return (
    <dialog ref={ref} className="spotlight" onClose={onClose} onClick={(e) => e.target === ref.current && onClose()} aria-label="Search">
      <div className="spotlight-field">
        <Icon.search />
        <input
          autoFocus
          value={q}
          placeholder="Search movies, shows, music, or pages…"
          aria-controls="spotlight-results"
          aria-activedescendant={rows[active] ? `hit-${active}` : undefined}
          onChange={(e) => { setQ(e.target.value); setActive(0); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, rows.length - 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            if (e.key === 'Enter') go(rows[active]);
          }}
        />
        <kbd className="kbd" aria-hidden="true">ESC</kbd>
      </div>
      <ul id="spotlight-results" role="listbox">
        {!needle ? (
          <>
            <li role="presentation" className="spotlight-group">Jump to</li>
            {quickPages.map((p, i) => (
              <li key={p.path} id={`hit-${i}`} role="option" aria-selected={i === active} onMouseEnter={() => setActive(i)} onClick={() => go(p)}>
                <span className="thumb page-hit" aria-hidden="true"><Icon.right /></span>
                <span className="hit-text"><span>{p.label}</span><small>Page</small></span>
              </li>
            ))}
          </>
        ) : (
          <>
            {pages.length > 0 && <li role="presentation" className="spotlight-group">Pages</li>}
            {pages.map((h, i) => (
              <li key={h.path} id={`hit-${i}`} role="option" aria-selected={i === active} onMouseEnter={() => setActive(i)} onClick={() => go(h)}>
                <span className="thumb page-hit" aria-hidden="true"><Icon.right /></span>
                <span className="hit-text"><span>{h.label}</span><small>Page</small></span>
              </li>
            ))}
            {local.length > 0 && <li role="presentation" className="spotlight-group">In your library &amp; catalog</li>}
            {local.map((h, i) => renderItem(h, pages.length + i))}
            {discover.length > 0 && <li role="presentation" className="spotlight-group">Discover on TMDB</li>}
            {discover.map((h, i) => renderItem(h, pages.length + local.length + i))}
            {discoverMusic.length > 0 && <li role="presentation" className="spotlight-group">Discover music</li>}
            {discoverMusic.map((h, i) => renderItem(h, pages.length + local.length + discover.length + i))}
            {!rows.length && <li className="spotlight-empty">No matches for “{q}”. Try the original title.</li>}
          </>
        )}
      </ul>
      <div className="spotlight-foot" aria-hidden="true">
        <span><kbd className="kbd">↑</kbd> <kbd className="kbd">↓</kbd> Navigate</span>
        <span><kbd className="kbd">↵</kbd> Open</span>
        <span><kbd className="kbd">ESC</kbd> Close</span>
      </div>
    </dialog>
  );
}
