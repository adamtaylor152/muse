import { Link, Outlet, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { attention, works } from './data.ts';

export const NAV = [
  { path: '/', label: 'Home' },
  { path: '/movies', label: 'Movies' },
  { path: '/tv', label: 'TV' },
  { path: '/music', label: 'Music' },
  { path: '/requests', label: 'Requests' },
  { path: '/calendar', label: 'Calendar' },
  { path: '/activity', label: 'Activity' },
  { path: '/attention', label: 'Needs attention' },
  { path: '/settings', label: 'Settings' },
] as const;

const LIBRARY_PATH = { movie: '/movies', series: '/tv', album: '/music' } as const;

export function Shell() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div className="shell">
      <a className="skip" href="#main">Skip to content</a>
      <nav className="rail" aria-label="Main">
        <Link to="/" className="wordmark" aria-label="MUSE home">
          muse
        </Link>
        <ul>
          {NAV.map((n) => (
            <li key={n.path}>
              <Link to={n.path} activeOptions={{ exact: n.path === '/' }} activeProps={{ 'aria-current': 'page' }}>
                {n.label}
                {n.path === '/attention' && <span className="count" aria-label={`${attention.length} items`}>{attention.length}</span>}
              </Link>
            </li>
          ))}
        </ul>
        <p className="credits">
          Metadata from <a href="https://thetvdb.com" target="_blank" rel="noreferrer">TheTVDB</a>,{' '}
          <a href="https://www.themoviedb.org" target="_blank" rel="noreferrer">TMDB</a> and{' '}
          <a href="https://www.tvmaze.com" target="_blank" rel="noreferrer">TVmaze</a>
        </p>
      </nav>
      <div className="stage">
        <header className="topbar">
          <button className="search" onClick={() => setOpen(true)}>
            <span>Search your library, find something new, or jump to a page</span>
            <kbd>⌘K</kbd>
          </button>
        </header>
        <main id="main" className="main">
          <Outlet />
        </main>
      </div>
      <Palette open={open} onClose={() => setOpen(false)} />
    </div>
  );
}

type Hit = { label: string; hint: string; to: string };

function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const navigate = useNavigate();

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setQ('');
      setActive(0);
      d.showModal();
    } else if (!open && d.open) d.close();
  }, [open]);

  const needle = q.trim().toLowerCase();
  const hits: Hit[] = [
    ...works.map((w) => ({ label: w.title, hint: `${w.year}, ${w.detail}`, to: LIBRARY_PATH[w.kind] })),
    ...NAV.map((n) => ({ label: n.label, hint: 'Page', to: n.path })),
  ].filter((h) => !needle || h.label.toLowerCase().includes(needle)).slice(0, 8);

  const go = (hit: Hit | undefined) => {
    if (!hit) return;
    onClose();
    void navigate({ to: hit.to });
  };

  return (
    <dialog ref={ref} className="palette" onClose={onClose} onClick={(e) => e.target === ref.current && onClose()} aria-label="Search">
      <input
        autoFocus
        value={q}
        placeholder="Type a title or a page"
        aria-controls="palette-results"
        aria-activedescendant={hits[active] ? `hit-${active}` : undefined}
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, hits.length - 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
          if (e.key === 'Enter') go(hits[active]);
        }}
      />
      <ul id="palette-results" role="listbox">
        {hits.map((h, i) => (
          <li key={h.label + h.to} id={`hit-${i}`} role="option" aria-selected={i === active} onMouseEnter={() => setActive(i)} onClick={() => go(h)}>
            <span>{h.label}</span>
            <small>{h.hint}</small>
          </li>
        ))}
        {!hits.length && <li className="palette-empty">Nothing in your library matches “{q}”. Check the spelling, or try the original title.</li>}
      </ul>
    </dialog>
  );
}
