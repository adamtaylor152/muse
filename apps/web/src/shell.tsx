import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { api, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { allItems, fromTmdb, STATUS_LABEL, tmdb, useCatalog, type Item } from './data.ts';
import { entryToItem, remember, statusOf, useLibrary, useToasts, type Entry } from './library.ts';
import { Art, detailLink, Icon } from './ui.tsx';

const TABS = [
  { path: '/', label: 'Home' },
  { path: '/movies', label: 'Movies' },
  { path: '/tv', label: 'TV' },
  { path: '/music', label: 'Music' },
  { path: '/watchlist', label: 'Watchlist' },
  { path: '/lists', label: 'Lists' },
  { path: '/requests', label: 'Requests' },
  { path: '/stats', label: 'Stats' },
] as const;

const SOURCES = [
  ['TMDB', 'https://www.themoviedb.org', 'Films and TV: details, artwork, discovery and recommendations.', 'This product uses the TMDB API but is not endorsed or certified by TMDB.'],
  ['TheTVDB', 'https://thetvdb.com', 'TV episode lists, orderings and changes.', 'Metadata provided by TheTVDB.'],
  ['TVmaze', 'https://www.tvmaze.com', 'TV schedules and show updates.', 'CC BY-SA 4.0.'],
  ['Wikidata', 'https://www.wikidata.org', 'Links between IMDb, TMDB, TheTVDB and MusicBrainz IDs, and merged records.', 'CC0.'],
  ['MusicBrainz', 'https://musicbrainz.org', 'Artists, albums, editions and tracks.', 'Core data CC0.'],
  ['Cover Art Archive', 'https://coverartarchive.org', 'Album covers.', 'Each image is under the licence its uploader chose.'],
  ['AcoustID', 'https://acoustid.org', 'Recognising music files by their sound.', 'CC BY-SA 3.0.'],
  ['Trakt', 'https://trakt.tv', 'Public lists and what people are watching, for MUSE’s lists and charts.', 'Data from Trakt.'],
  ['TRaSH Guides', 'https://trash-guides.info', 'Suggested lists of good and low-quality release groups.', 'MIT licence.'],
] as const;

export function Credits() {
  return (
    <div className="page">
      <h1 className="page-title">Credits</h1>
      <p className="muted">MUSE builds on these sources. Thank you to everyone who keeps them going.</p>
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(true);
      }
    };
    const onScroll = () => setScrolled(window.scrollY > 24);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll);
    };
  }, []);

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className={scrolled ? 'nav nav-solid' : 'nav'}>
        <Link to="/" className="wordmark" aria-label="MUSE home">MUSE</Link>
        <nav aria-label="Main" className="tabs">
          {TABS.map((t) => (
            <Link key={t.path} to={t.path} activeOptions={{ exact: t.path === '/' }} activeProps={{ 'aria-current': 'page' }}>
              {t.label}
            </Link>
          ))}
        </nav>
        <div className="nav-right">
          <button className="icon-btn" onClick={() => setOpen(true)} aria-label="Search (⌘K)"><Icon.search /></button>
          {admin && (
            <Link to="/attention" className="icon-btn" aria-label={`Needs attention, ${problems} items`}>
              <Icon.bell />
              {problems > 0 && <span className="dot" aria-hidden="true">{problems}</span>}
            </Link>
          )}
          <Link to="/settings" className="avatar" aria-label="Settings">{(me?.username ?? 'M').slice(0, 1).toUpperCase()}</Link>
        </div>
      </header>
      <main id="main">
        <Outlet />
      </main>
      <footer className="footer">
        <p>
          Metadata provided by <a href="https://www.themoviedb.org" target="_blank" rel="noreferrer">TMDB</a>,{' '}
          <a href="https://thetvdb.com" target="_blank" rel="noreferrer">TheTVDB</a>, <a href="https://www.tvmaze.com" target="_blank" rel="noreferrer">TVmaze</a>,{' '}
          <a href="https://musicbrainz.org" target="_blank" rel="noreferrer">MusicBrainz</a> and <Link to="/credits">others</Link>. This product uses the TMDB API but is not endorsed or certified by TMDB.
        </p>
        <nav aria-label="More">
          <Link to="/calendar">Calendar</Link>
          <Link to="/downloads">Downloads</Link>
          <Link to="/history">History</Link>
          {admin && <Link to="/wanted">Wanted</Link>}
          {admin && <Link to="/import-files">Import files</Link>}
          {admin && <Link to="/blocklist">Blocklist</Link>}
          {admin && <Link to="/activity">Activity</Link>}
          {admin && <Link to="/attention">Needs attention</Link>}
          <Link to="/settings">Settings</Link>
          <Link to="/credits">Credits</Link>
        </nav>
      </footer>
      <Spotlight open={open} onClose={() => setOpen(false)} />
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
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [remote, setRemote] = useState<Item[]>([]);
  const [mine, setMine] = useState<Item[]>([]);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setQ('');
      setRemote([]);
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
        .then((r) => setRemote(r.results.filter((x) => x.media_type === 'movie' || x.media_type === 'tv').slice(0, 8).map((x) => fromTmdb(x, x.media_type as 'movie' | 'tv'))))
        .catch(() => setRemote([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q, catalog?.live]);

  const needle = q.trim().toLowerCase();
  const match = (i: Item) => i.title.toLowerCase().includes(needle);
  // Library matches (ranked by the server: exact, starts-with, contains), then matching catalog titles.
  const local = needle ? [...new Map([...mine, ...(catalog ? allItems(catalog).filter(match) : [])].map((i) => [i.id, i])).values()] : [];
  const hits = [...local, ...remote.filter((r) => !local.some((l) => l.id === r.id))].slice(0, 8);

  const go = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    void navigate(detailLink(item));
  };

  return (
    <dialog ref={ref} className="spotlight" onClose={onClose} onClick={(e) => e.target === ref.current && onClose()} aria-label="Search">
      <div className="spotlight-field">
        <Icon.search />
        <input
          autoFocus
          value={q}
          placeholder="Movies, shows and music"
          aria-controls="spotlight-results"
          aria-activedescendant={hits[active] ? `hit-${active}` : undefined}
          onChange={(e) => { setQ(e.target.value); setActive(0); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, hits.length - 1)); }
            if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            if (e.key === 'Enter') go(hits[active]);
          }}
        />
      </div>
      {needle && (
        <ul id="spotlight-results" role="listbox">
          {hits.map((h, i) => (
            <li key={h.id} id={`hit-${i}`} role="option" aria-selected={i === active} onMouseEnter={() => setActive(i)} onClick={() => go(h)}>
              <Art item={h} kind="poster" className="thumb" />
              <span className="hit-text">
                <span>{h.title}</span>
                <small>{[h.type === 'tv' ? 'TV show' : h.type === 'movie' ? 'Movie' : h.kind === 'artist' ? 'Artist' : 'Album', h.year].filter(Boolean).join(', ')}</small>
              </span>
              <small className={`hit-status s-${statusOf(h, lib)}`}>{STATUS_LABEL[statusOf(h, lib)]}</small>
            </li>
          ))}
          {!hits.length && <li className="spotlight-empty">No matches for “{q}”. Try the original title.</li>}
        </ul>
      )}
    </dialog>
  );
}
