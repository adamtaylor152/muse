// Your watchlist: one shared copy, so the button on a title, the Home shelf and the page agree.
import { Link } from '@tanstack/react-router';
import { useSyncExternalStore } from 'react';
import { api, useApi } from './api.ts';
import { useMe } from './auth.tsx';
import { tmdbImg, type Item } from './data.ts';
import { toast } from './library.ts';
import { LogoMark } from './logo.tsx';
import { Icon, PosterCard, Shelf } from './ui.tsx';

export type WatchItem = { type: 'movie' | 'tv'; tmdbId: number; title: string; year: number | null; addedAt: string; source: 'muse' | 'plex' | 'seerr'; onPlex: boolean; posterPath: string | null; backdropPath: string | null; overview: string | null };

let items: WatchItem[] | undefined;
let loading = false;
let owner: string | undefined; // whose list `items` is
const subs = new Set<() => void>();
const set = (next: WatchItem[]) => { items = next; subs.forEach((s) => s()); };
const load = () => api<WatchItem[]>('/watchlist').then(set, () => undefined).finally(() => { loading = false; });

/** Your watchlist, newest first (undefined until it loads, or when nobody is signed in). */
export function useWatchlist() {
  const me = useMe();
  const list = useSyncExternalStore((l) => (subs.add(l), () => subs.delete(l)), () => items);
  if (me && (owner !== me.id || !items) && !loading) { owner = me.id; loading = true; void load(); }
  return me && owner === me.id ? list : undefined;
}

export const toItem = (w: WatchItem): Item => ({
  id: `${w.type}-${w.tmdbId}`, tmdbId: w.tmdbId, type: w.type, title: w.title, year: w.year ?? undefined, overview: w.overview ?? '', status: 'none',
  poster: w.posterPath ? tmdbImg('w500', w.posterPath) : undefined, backdrop: w.backdropPath ? tmdbImg('w1280', w.backdropPath) : undefined,
});

/** Add to / take off your watchlist. Shows at once; undone if the server says no. */
export function WatchlistButton({ item }: { item: Item }) {
  const list = useWatchlist();
  if (!list || !item.tmdbId || (item.type !== 'movie' && item.type !== 'tv')) return null;
  const on = list.some((w) => w.type === item.type && w.tmdbId === item.tmdbId);
  const toggle = async () => {
    const before = list;
    const path = `/watchlist/${item.type}/${item.tmdbId}`;
    try {
      if (on) {
        set(list.filter((w) => !(w.type === item.type && w.tmdbId === item.tmdbId)));
        await api(path, { method: 'DELETE' });
      } else {
        set([{ type: item.type as 'movie' | 'tv', tmdbId: item.tmdbId!, title: item.title, year: item.year ?? null, addedAt: new Date().toISOString(), source: 'muse', onPlex: false, posterPath: null, backdropPath: null, overview: item.overview }, ...list]);
        await api(path, { method: 'PUT', json: { title: item.title, ...(item.year ? { year: item.year } : {}) } });
      }
      void load(); // artwork and the Plex state come back from the server
    } catch (e) {
      set(before);
      toast((e as Error).message);
    }
  };
  return (
    <button className="pill pill-glass pill-lg" aria-pressed={on} onClick={toggle}>
      {on ? <Icon.check /> : <Icon.plus />} {on ? 'On your watchlist' : 'Watchlist'}
    </button>
  );
}

export function WatchlistShelf() {
  const list = useWatchlist();
  if (!list?.length) return null;
  return <Shelf title="Your watchlist" more={{ to: '/watchlist', label: 'All' }}>{list.slice(0, 20).map((w) => <PosterCard key={`${w.type}-${w.tmdbId}`} item={toItem(w)} />)}</Shelf>;
}

export function WatchlistPage() {
  const list = useWatchlist();
  const { data: sync } = useApi<{ plex: boolean; enabled: boolean }>('/me/watchlist');
  const trakt = useApi<{ connected: boolean }>(useMe() ? '/me/trakt' : null).data?.connected;
  return (
    <div className="page">
      <div className="page-title-block">
        <span className="page-kicker">Library · Saved</span>
        <h1 className="page-title">Watchlist</h1>
      </div>
      <p className="muted">
        {sync?.plex || trakt ? `Kept in step with your ${[sync?.plex && 'Plex', trakt && 'Trakt'].filter(Boolean).join(' and ')} watchlist. ` : ''}
        {sync?.enabled ? <>What you add is asked for, with your usual approval and limits (<Link to="/settings">Settings</Link>).</>
          : <>To have what you add asked for, turn it on in <Link to="/settings">Settings</Link>.</>}
      </p>
      {!list ? <p className="empty">Loading…</p>
        : list.length === 0 ? (
          <div className="empty-card">
            <LogoMark size={28} />
            <p className="empty">Nothing here yet. Open a film or show and choose Watchlist.</p>
          </div>
        )
        : <div className="grid">{list.map((w) => <PosterCard key={`${w.type}-${w.tmdbId}`} item={toItem(w)} sub={w.year ? String(w.year) : undefined} />)}</div>}
    </div>
  );
}
