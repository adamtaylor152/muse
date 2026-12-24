import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { hue, img, nextImageFallback, STATUS_LABEL, type Item, type Status } from './data.ts';
import { api, useApi } from './api.ts';
import type { QueueRow } from './activity.tsx';
import { canDo, useMe } from './auth.tsx';
import { addToLibrary, entryOf, reloadLibrary, resolutionOf, statusOf, toast, useLibrary } from './library.ts';

// ---------- Icons (inline, 20px, currentColor) ----------
const svg = (d: ReactNode, size = 20) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
);
/** A date as 'YYYY-MM-DD' in the viewer's own time zone (toISOString would give the UTC day). */
export const localDay = (d = new Date()) => d.toLocaleDateString('en-CA');

export const Icon = {
  search: () => svg(<><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>),
  play: () => <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" /></svg>,
  plus: () => svg(<path d="M12 5v14M5 12h14" />),
  check: () => svg(<path d="m5 12 5 5 9-10" />),
  // Small ones for a file's facts: where it came from, and a download under way.
  web: () => svg(<><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></>, 14),
  disc: () => svg(<><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="2.5" /></>, 14),
  antenna: () => svg(<><rect x="3" y="8" width="18" height="12" rx="2" /><path d="m8 3 4 5 4-5" /></>, 14),
  download: () => svg(<><path d="M12 4v11M7 10l5 5 5-5" /><path d="M5 20h14" /></>, 14),
  info: () => svg(<><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>),
  bell: () => svg(<><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></>),
  left: () => svg(<path d="m15 18-6-6 6-6" />, 28),
  right: () => svg(<path d="m9 18 6-6-6-6" />, 28),
  // Navigation & mobile app bar icons
  home: () => svg(<><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V20a1 1 0 0 0 1 1h4.5v-6h3v6H18a1 1 0 0 0 1-1V9.5" /></>, 21),
  film: () => svg(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 4v16M17 4v16M3 8h4M3 12h18M3 16h4M17 8h4M17 16h4" /></>, 21),
  tv: () => svg(<><rect x="2" y="7" width="20" height="13" rx="2.5" /><path d="m17 2-5 5-5-5" /></>, 21),
  music: () => svg(<><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></>, 21),
  grid: () => svg(<><rect x="3.5" y="3.5" width="7" height="7" rx="1.8" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.8" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.8" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.8" /></>, 21),
  bookmark: () => svg(<path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z" />),
  sparkles: () => svg(<><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" /><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" /></>),
  list: () => svg(<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />),
  inbox: () => svg(<><path d="M4 13h5l2 3h2l2-3h5" /><path d="M5.45 5.11 3 13v6a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6l-2.45-7.89A2 2 0 0 0 16.64 4H7.36a2 2 0 0 0-1.91 1.11z" /></>),
  chart: () => svg(<path d="M5 20v-7M10 20V8M15 20v-4M20 20V4" />),
  calendar: () => svg(<><rect x="3" y="4" width="18" height="17" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" /></>),
  clock: () => svg(<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>),
  downloads: () => svg(<><path d="M12 4v11M7 10l5 5 5-5" /><path d="M5 20h14" /></>),
  settings: () => svg(<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 .99-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51.99H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></>),
};

// ---------- Artwork with generated fallback ----------
export function Art({ item, kind, className = '' }: { item: Item; kind: 'poster' | 'backdrop'; className?: string }) {
  const initial = kind === 'poster' ? item.poster : item.backdrop ?? item.poster;
  const [src, setSrc] = useState(initial);
  const [broken, setBroken] = useState(false);
  useEffect(() => { setSrc(initial); setBroken(false); }, [initial]);
  if (src && !broken) {
    return (
      <img
        className={`art ${className}`}
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => {
          const next = nextImageFallback(src);
          if (next && next !== src) setSrc(next);
          else setBroken(true);
        }}
      />
    );
  }
  return (
    <div className={`art art-fallback art-${kind} ${className}`} style={{ '--h': hue(item.title) } as CSSProperties} aria-hidden="true">
      <span>{item.title}</span>
    </div>
  );
}

/** Transparent ClearLogo for Movie, TV, and Artist hero headers, with clean H1 fallback on missing or broken art. */
export function HeroTitleLogo({ title, clearLogo }: { title: string; clearLogo?: string | null }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [clearLogo]);
  if (!clearLogo || broken) return <h1>{title}</h1>;
  return (
    <div className="hero-logo-wrap">
      <h1 className="sr-only">{title}</h1>
      <img
        className="hero-clearlogo"
        src={img(clearLogo, { w: 500 })}
        alt={title}
        decoding="async"
        onError={() => setBroken(true)}
      />
    </div>
  );
}

const RES_BADGE: Record<string, string> = { '2160p': '4K', '1080p': '1080p', '720p': '720p', '576p': 'SD', '480p': 'SD' };

function StatusGlyph({ status }: { status: Exclude<Status, 'none'> }) {
  if (status === 'available') return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10" /></svg>;
  if (status === 'wanted') return <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" /></svg>;
  if (status === 'pending') return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>;
  if (status === 'problem') return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" aria-hidden="true"><path d="M12 7v6M12 17h.01" /></svg>;
  return <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" aria-hidden="true"><path d="M6 12h12" /></svg>;
}

/** Library status: compact corner glyph + resolution tag on posters; quiet editorial label on heroes and title pages. */
export function Badge({ status, resolution, compact = false }: { status: Status; resolution?: string | null; compact?: boolean }) {
  if (status === 'none') return null;
  const res = status === 'available' && resolution ? RES_BADGE[resolution] ?? resolution : null;
  if (compact) {
    return (
      <span className="poster-marks">
        {res && <span className="poster-res" title={`Your copy is ${res}`}>{res}</span>}
        <span className={`poster-icon status-${status}`} title={STATUS_LABEL[status]} role="img" aria-label={STATUS_LABEL[status]}>
          <StatusGlyph status={status} />
        </span>
      </span>
    );
  }
  return (
    <span className="status-row">
      <span className={`status-tag status-${status}`}><StatusGlyph status={status} />{STATUS_LABEL[status]}</span>
      {res && <span className="res-tag" title={`Your copy is ${res}`}>{res}</span>}
    </span>
  );
}

// ---------- Primary action, by library state and role ----------
// Owners add straight to the library (MUSE downloads it); everyone else asks, and a manager approves.
export function PrimaryAction({ item, large = false }: { item: Item; large?: boolean }) {
  const lib = useLibrary();
  const me = useMe();
  const [busy, setBusy] = useState(false);
  const cls = `pill pill-white${large ? ' pill-lg' : ''}`;
  const entry = item.tmdbId && item.type !== 'music' ? entryOf(item.id, lib) : null;
  // Only titles still waiting for files ask for the download queue.
  const { data: queue } = useApi<QueueRow[]>(entry?.status === 'wanted' ? '/queue' : null, ['queue', 'activity']); // an import ends with an activity event
  const active = (queue ?? []).filter((q) => q.workId === entry?.id && ['grabbed', 'downloading', 'importing'].includes(q.status));
  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    try {
      toast(await fn());
    } catch (e) {
      toast(e instanceof Error ? e.message : 'That didn’t work.');
    } finally {
      setBusy(false);
    }
  };
  const add = () => run(async () => {
    await addToLibrary(item);
    return `Added ${item.title} to the library as wanted.`;
  });
  const ask = () => run(async () => {
    const r = await api<{ status: string }>('/requests', { json: { type: item.type, tmdbId: item.tmdbId } });
    void reloadLibrary();
    return r.status === 'pending' ? `Asked for ${item.title}. You’ll hear when it’s approved.` : `Added ${item.title} to the library as wanted.`;
  });
  if (entry === undefined) return <span className={`${cls} pill-static`} aria-busy="true" />; // still asking the library
  const status = statusOf(item, lib);
  if (status === 'available') return <span className={`${cls} pill-static`}><Icon.check /> Ready to watch</span>;
  if (status === 'problem') return <Link to="/attention" className={cls}>Fix problem</Link>;
  if (active.length) {
    const q = active[0]!;
    const text = active.length > 1 ? `Downloading ${active.length} releases` : q.status === 'importing' ? 'Importing…' : q.state === 'stalled' ? 'Download stalled' : q.progress > 0 ? `Downloading ${Math.round(q.progress * 100)}%` : 'Download starting';
    return <Link to="/downloads" className={`pill pill-glass${large ? ' pill-lg' : ''}`}><Icon.download /> {text}</Link>;
  }
  if (status === 'wanted' && entry) {
    return canDo(me, 'admin')
      ? <button className={cls} disabled={busy} onClick={() => run(async () => { await api(`/works/${entry.id}/search`, { method: 'POST' }); return `Searching for ${item.title}. Results show up in Activity.`; })}><Icon.search /> Search now</button>
      : <span className={`${cls} pill-static`}>Downloading soon</span>;
  }
  if (status === 'pending') return <span className={`${cls} pill-static`}>Waiting for approval</span>;
  if (!item.tmdbId) return null;
  return canDo(me, 'admin')
    ? <button className={cls} onClick={add} disabled={busy} aria-busy={busy}><Icon.plus /> {busy ? 'Adding…' : 'Add to library'}</button>
    : <button className={cls} onClick={ask} disabled={busy} aria-busy={busy}><Icon.plus /> {busy ? 'Asking…' : canDo(me, 'auto_approve') ? 'Add to library' : 'Ask for this'}</button>;
}

export const detailLink = (item: Item) =>
  item.tmdbId && item.type !== 'music' ? { to: '/title/$id' as const, params: { id: item.id } }
    : item.type === 'music' && item.mbid && item.kind === 'artist' ? { to: '/music/artist/$mbid' as const, params: { mbid: item.mbid } }
    : item.type === 'music' && item.mbid && item.kind === 'album' ? { to: '/music/album/$mbid' as const, params: { mbid: item.mbid } }
    : item.type === 'music' && item.mbid && item.kind === 'track' ? { to: '/music/song/$mbid' as const, params: { mbid: item.mbid } }
    : item.workId ? { to: '/work/$id' as const, params: { id: item.workId } }
    : { to: '/music' as const };

// ---------- Cards ----------
export function PosterCard({ item, sub }: { item: Item; sub?: string }) {
  const lib = useLibrary();
  const status = statusOf(item, lib);
  const autoSub = [item.year, item.rating ? `★ ${item.rating.toFixed(1)}` : null].filter(Boolean).join(' · ');
  return (
    <Link {...detailLink(item)} className={`card poster-card${item.type === 'music' ? ' square' : ''}`}>
      <div className="card-frame">
        <Art item={item} kind="poster" />
        <Badge status={status} resolution={resolutionOf(item, lib)} compact />
      </div>
      <span className="card-title">{item.title}</span>
      <span className="card-sub" title={sub ?? autoSub}>{sub ?? autoSub}</span>
    </Link>
  );
}

export function WideCard({ item, label, progress, stalled, play }: { item: Item; label: string; progress?: number; stalled?: boolean; play?: { id: string; unit?: string } }) {
  // `play`: the card starts Muse's player (that film, or that episode) instead of opening the title's page.
  const link = play ? (play.unit ? { to: '/play/$id/$unit', params: { id: play.id, unit: play.unit } } : { to: '/play/$id', params: { id: play.id } }) : detailLink(item);
  return (
    <Link {...link} className="card wide-card" aria-label={play ? `Play ${item.title}: ${label}` : undefined}>
      <div className="card-frame">
        <Art item={item} kind="backdrop" />
        <div className="wide-scrim" />
        <div className="wide-text">
          <span className="wide-title">{item.title}</span>
          <span className={stalled ? 'wide-label warn' : 'wide-label'}>{label}</span>
        </div>
        {play && <span className="wide-play" aria-hidden="true"><Icon.play /></span>}
        {progress !== undefined && (
          <div className={stalled ? 'bar bar-stalled' : 'bar'} role="progressbar" aria-label={`${item.title}: ${label}`} aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${progress * 100}%` }} />
          </div>
        )}
      </div>
    </Link>
  );
}

const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Traps keyboard focus inside a modal/drawer/sheet, handles Escape, and restores focus on close. */
export function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
  onEscape?: () => void,
) {
  const onEscRef = useRef(onEscape);
  onEscRef.current = onEscape;

  useEffect(() => {
    if (!active) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    const el = containerRef.current;
    if (el) {
      const focusables = [...el.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((n) => n.offsetParent !== null);
      (focusables[0] ?? el).focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (onEscRef.current) {
          e.preventDefault();
          onEscRef.current();
        }
        return;
      }
      if (e.key !== 'Tab' || !containerRef.current) return;
      const focusables = [...containerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((n) => n.offsetParent !== null);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (e.shiftKey) {
        if (document.activeElement === first || !containerRef.current.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !containerRef.current.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (prevFocus && document.contains(prevFocus)) prevFocus.focus();
    };
  }, [active, containerRef]);
}

// ---------- Horizontal shelf with paging arrows ----------
export function Shelf({ title, children, more }: { title: string; children: ReactNode; more?: { to: string; label: string } }) {
  const track = useRef<HTMLDivElement>(null);
  const page = (dir: 1 | -1) => track.current?.scrollBy({ left: dir * track.current.clientWidth * 0.85, behavior: 'smooth' });
  if (Array.isArray(children) && children.length === 0) return null; // e.g. a row with nothing within a kid's rating cap
  return (
    <section className="shelf" aria-label={title}>
      <div className="shelf-head">
        <h2>{title}</h2>
        {more && <Link to={more.to} className="shelf-more">{more.label}</Link>}
      </div>
      <div className="shelf-body">
        <button className="shelf-arrow left" onClick={() => page(-1)} aria-label={`Scroll ${title} back`}><Icon.left /></button>
        <div className="shelf-track" ref={track}>{children}</div>
        <button className="shelf-arrow right" onClick={() => page(1)} aria-label={`Scroll ${title} forward`}><Icon.right /></button>
      </div>
    </section>
  );
}

/**
 * Hands focus back when an inline editor closes: to the control that opened it, or, when that control was drawn
 * afresh, to the row or section it sat in. Without this a keyboard user is dropped at the top of the page.
 */
export function useFocusBack(open: boolean | string) {
  const from = useRef<{ el: HTMLElement | null; near: HTMLElement | null; label: string }>({ el: null, near: null, label: '' });
  const was = useRef<boolean | string>(false);
  const label = (el: Element) => el.getAttribute('aria-label') ?? el.textContent ?? '';
  // Read while rendering: by the time an effect runs, the editor's own field has already taken focus. A page with
  // several editors passes which one is open, so going from one straight to another remembers the second opener.
  if (open && open !== was.current) {
    const el = document.activeElement as HTMLElement | null;
    from.current = { el, near: el?.closest<HTMLElement>('li, section, main') ?? null, label: el ? label(el) : '' };
  }
  useEffect(() => {
    if (was.current && !open) {
      const { el, near, label: name } = from.current;
      requestAnimationFrame(() => {
        // The editor took focus with it when it went. If focus is somewhere else by now, the person moved on: leave it.
        if (document.activeElement && document.activeElement !== document.body) return;
        el?.focus();
        if (document.activeElement === el || !near?.isConnected) return;
        // A button that is hidden while its editor is open comes back as a new element: find it by its name.
        const again = name ? [...near.querySelectorAll<HTMLElement>('button, a[href]')].find((b) => label(b) === name) : undefined;
        again?.focus();
      });
    }
    was.current = open;
  }, [open]);
}
