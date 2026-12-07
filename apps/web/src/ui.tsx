import { Link } from '@tanstack/react-router';
import { useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { hue, STATUS_LABEL, type Item, type Status } from './data.ts';
import { addToLibrary, statusOf, toast, useLibrary } from './library.ts';

// ---------- Icons (inline, 20px, currentColor) ----------
const svg = (d: ReactNode, size = 20) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg>
);
export const Icon = {
  search: () => svg(<><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>),
  play: () => <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z" /></svg>,
  plus: () => svg(<path d="M12 5v14M5 12h14" />),
  check: () => svg(<path d="m5 12 5 5 9-10" />),
  info: () => svg(<><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>),
  bell: () => svg(<><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></>),
  left: () => svg(<path d="m15 18-6-6 6-6" />, 28),
  right: () => svg(<path d="m9 18 6-6-6-6" />, 28),
};

// ---------- Artwork with generated fallback ----------
export function Art({ item, kind, className = '' }: { item: Item; kind: 'poster' | 'backdrop'; className?: string }) {
  const src = kind === 'poster' ? item.poster : item.backdrop ?? item.poster;
  if (src) return <img className={`art ${className}`} src={src} alt="" loading="lazy" decoding="async" />;
  return (
    <div className={`art art-fallback art-${kind} ${className}`} style={{ '--h': hue(item.title) } as CSSProperties} aria-hidden="true">
      <span>{item.title}</span>
    </div>
  );
}

export function Badge({ status }: { status: Status }) {
  if (status === 'none') return null;
  return <span className={`badge badge-${status}`}>{STATUS_LABEL[status]}</span>;
}

// ---------- Primary action, Seerr-style by library state ----------
export function PrimaryAction({ item, large = false }: { item: Item; large?: boolean }) {
  const lib = useLibrary();
  const [busy, setBusy] = useState(false);
  const cls = `pill pill-white${large ? ' pill-lg' : ''}`;
  const add = async () => {
    setBusy(true);
    try {
      await addToLibrary(item);
      toast(`Added ${item.title}. MUSE will search for it once an indexer is connected.`);
    } catch (e) {
      toast(e instanceof Error ? e.message : `Couldn’t add ${item.title}.`);
    } finally {
      setBusy(false);
    }
  };
  switch (statusOf(item, lib)) {
    case 'available':
      return <button className={cls}><Icon.play /> Play on Plex</button>;
    case 'pending':
      return <button className={cls}><Icon.check /> Approve</button>;
    case 'wanted':
      return <button className={cls} onClick={() => toast('Searching needs an indexer. Connect one in Settings.')}><Icon.search /> Search now</button>;
    case 'problem':
      return <Link to="/attention" className={cls}>Fix problem</Link>;
    default:
      return <button className={cls} onClick={add} disabled={busy} aria-busy={busy}><Icon.plus /> {busy ? 'Adding…' : 'Add to library'}</button>;
  }
}

export const detailLink = (item: Item) =>
  item.type === 'music' ? { to: '/music' as const } : { to: '/title/$id' as const, params: { id: item.id } };

// ---------- Cards ----------
export function PosterCard({ item }: { item: Item }) {
  const status = statusOf(item, useLibrary());
  return (
    <Link {...detailLink(item)} className={`card poster-card${item.type === 'music' ? ' square' : ''}`}>
      <div className="card-frame">
        <Art item={item} kind="poster" />
        <Badge status={status} />
      </div>
      <span className="card-title">{item.title}</span>
      <span className="card-sub">{item.year ?? ''}</span>
    </Link>
  );
}

export function WideCard({ item, label, progress, stalled }: { item: Item; label: string; progress?: number; stalled?: boolean }) {
  return (
    <Link {...detailLink(item)} className="card wide-card">
      <div className="card-frame">
        <Art item={item} kind="backdrop" />
        <div className="wide-scrim" />
        <div className="wide-text">
          <span className="wide-title">{item.title}</span>
          <span className={stalled ? 'wide-label warn' : 'wide-label'}>{label}</span>
        </div>
        {progress !== undefined && (
          <div className={stalled ? 'bar bar-stalled' : 'bar'} role="progressbar" aria-label={`${item.title} download`} aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${progress * 100}%` }} />
          </div>
        )}
      </div>
    </Link>
  );
}

// ---------- Horizontal shelf with paging arrows ----------
export function Shelf({ title, children, more }: { title: string; children: ReactNode; more?: { to: string; label: string } }) {
  const track = useRef<HTMLDivElement>(null);
  const page = (dir: 1 | -1) => track.current?.scrollBy({ left: dir * track.current.clientWidth * 0.85, behavior: 'smooth' });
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
