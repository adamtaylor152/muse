// Complete Music experience: Discover & Suggestions, Artists & Albums libraries, rich Artist & Album Hero pages,
// Music Charts & Lists (ListenBrainz + MusicBrainz Series/Collections), Music List Subscriptions, and Saved Music Wantlist.
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent } from 'react';
import { ago, api, bytes, onLive, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { hue, img, STATUS_LABEL, type Item, type Status } from './data.ts';
import { Watchers } from './history.tsx';
import { entryToItem, reloadLibrary, remember, toast, type Entry } from './library.ts';
import { LogoMark } from './logo.tsx';
import { Art, Badge, HeroTitleLogo, Icon, Shelf } from './ui.tsx';
import { AddArtist, EditionPicker, ReleaseSearch, WorkPanel } from './work.tsx';
import { addToMusicQueue, ArtistConcertsBand, CompleteAlbumBanner, FoldSuggestionsBanner, MusicConcertsShelf, MusicHealthTab, MusicMixesShelf, MusicRadarShelf, playMusicQueue, playNextInQueue, PlaylistImportPanel, PreviewButton, SongLyricsAndCredits, startMusicRadio, type PlayableTrack } from './music-extras.tsx';
import { AddToPlaylistButton, ListeningNowStrip, MusicPlaylistsShelf } from './music-social.tsx';
import { MusicDailyMixesShelf, MusicMobileAndScrobblePanel } from './music-mobile-mixes.tsx';
import { MusicStudio, OfflinePinButton, playAlbumByWorkId, type StudioSection } from './music-studio.tsx';

// ---------- Shared types ----------
export type MusicCardData = {
  kind: 'artist' | 'album' | 'track';
  mbid: string;
  title: string;
  artistName?: string | null;
  artistMbid?: string | null;
  albumTitle?: string | null;
  albumMbid?: string | null;
  year?: number | null;
  releaseDate?: string | null;
  lengthMs?: number | null;
  primaryType?: string | null;
  coverUrl?: string | null;
  fallbackCoverUrl?: string | null;
  listenCount?: number;
  reason?: string;
  inLibrary?: boolean;
  workId?: string | null;
  status?: Status;
  audioFormat?: string | null;
};

export type MusicListItem = MusicCardData & { rank: number };
export type MusicListSummary = {
  id: string;
  source: 'listenbrainz' | 'musicbrainz';
  title: string;
  description: string;
  url?: string | null;
  owner?: string | null;
  count?: number;
  builtAt?: string;
  items?: MusicListItem[];
};
type MusicListMode = 'shelf' | 'watchlist' | 'add';
type MusicListOptions = { kinds?: ('artist' | 'album' | 'track')[]; yearFrom?: number; yearTo?: number; perSync?: number; onLeave?: 'keep' | 'unmonitor'; addAsSongs?: boolean; syncPlaylist?: boolean };
export type MusicSubscription = {
  id: string;
  listId: string;
  title: string;
  mode: MusicListMode;
  options: MusicListOptions;
  syncedAt: string | null;
  acted: number;
  result: Record<string, number | string> | null;
  items?: MusicListItem[];
};
type MusicPreview = {
  total: number; matching: number; owned: number; excluded: number; onWatchlist: number;
  toAct: number; firstSync: number; perSync: number; sample: MusicListItem[];
};

const MUSIC_LIST_MODES: Record<MusicListMode, string> = {
  shelf: 'Show it on Home & Music',
  watchlist: 'Put new picks on my saved music list',
  add: 'Add new picks to the library',
};
const MUSIC_SOURCE = { listenbrainz: 'ListenBrainz', musicbrainz: 'MusicBrainz' } as const;

const fmtDuration = (ms: number | null | undefined) => {
  if (!ms || ms <= 0) return '';
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
};
const fmtTotalDuration = (msList: (number | null | undefined)[]) => {
  const total = msList.reduce<number>((sum, v) => sum + (v && v > 0 ? v : 0), 0);
  if (!total) return undefined;
  const mins = Math.round(total / 60_000);
  return mins >= 60 ? `${Math.floor(mins / 60)} hr ${mins % 60} min` : `${mins} min`;
};

const serverName = (k: string) => (k === 'plex' ? 'Plex' : k === 'emby' ? 'Emby' : k === 'subsonic' ? 'Navidrome' : 'Jellyfin');

const triggerWorkSearch = async (workId: string, label: string) => {
  try {
    await api(`/works/${workId}/search`, { method: 'POST' });
    toast(`Searching for ${label}.`);
  } catch (e) {
    toast((e as Error).message);
  }
};

// ---------- Shared Music Wantlist (Saved Music) store ----------
export type MusicWatchItem = MusicCardData & { source: string; addedAt: string };
type MwState = { owner: string | undefined; items: MusicWatchItem[] | undefined };
let mwState: MwState = { owner: undefined, items: undefined };
let mwSession = 0;
let mwReadGen = 0;
let mwInFlight: { owner: string; session: number; readGen: number } | null = null;
const mwSubs = new Set<() => void>();
const emitMw = () => mwSubs.forEach((s) => s());
const resetMw = (nextOwner?: string) => {
  mwSession += 1;
  mwReadGen += 1;
  mwInFlight = null;
  mwState = { owner: nextOwner, items: undefined };
  emitMw();
};
if (typeof window !== 'undefined') {
  window.addEventListener('muse:signed-out', () => resetMw(undefined));
}

function loadMw(ownerId: string, force = false) {
  if (mwState.owner !== ownerId) resetMw(ownerId);
  if (!force && mwInFlight && mwInFlight.owner === ownerId && mwInFlight.session === mwSession && mwInFlight.readGen === mwReadGen) return;
  const session = mwSession;
  const readGen = mwReadGen;
  mwInFlight = { owner: ownerId, session, readGen };
  void api<MusicWatchItem[]>('/music/watchlist')
    .then((items) => {
      if (mwState.owner !== ownerId || mwSession !== session || mwReadGen !== readGen) return;
      mwState = { owner: ownerId, items };
      emitMw();
    }, () => undefined)
    .finally(() => {
      if (mwInFlight?.owner === ownerId && mwInFlight.session === session && mwInFlight.readGen === readGen) mwInFlight = null;
    });
}

export function useMusicWatchlist() {
  const me = useMe();
  const snap = useSyncExternalStore((l) => (mwSubs.add(l), () => mwSubs.delete(l)), () => mwState);
  useEffect(() => {
    if (!me) {
      if (mwState.owner !== undefined || mwState.items !== undefined) resetMw(undefined);
      return;
    }
    loadMw(me.id);
  }, [me?.id]);
  return me && snap.owner === me.id ? snap.items : undefined;
}

export function MusicWantlistButton({ kind, mbid, title, artistName, year, coverUrl }: {
  kind: 'artist' | 'album' | 'track'; mbid: string; title: string; artistName?: string | null; year?: number | null; coverUrl?: string | null;
}) {
  const me = useMe();
  const list = useMusicWatchlist();
  if (!me || !list) return null;
  const ownerId = me.id;
  const on = list.some((w) => w.kind === kind && w.mbid.toLowerCase() === mbid.toLowerCase());
  const toggle = async () => {
    if (mwState.owner !== ownerId) return;
    const before = list;
    const next = on
      ? list.filter((w) => !(w.kind === kind && w.mbid.toLowerCase() === mbid.toLowerCase()))
      : [{ kind, mbid, title, artistName: artistName ?? null, year: year ?? null, coverUrl: coverUrl ?? null, source: 'muse', addedAt: new Date().toISOString() }, ...list];
    const path = `/music/watchlist/${kind}/${mbid}`;
    const session = mwSession;
    const readGen = ++mwReadGen;
    mwInFlight = null;
    mwState = { owner: ownerId, items: next };
    emitMw();
    try {
      if (on) {
        await api(path, { method: 'DELETE' });
        if (mwState.owner === ownerId && mwSession === session) toast(`Removed ${title} from your saved music.`);
      } else {
        await api(path, { method: 'PUT', json: { title, artistName: artistName ?? null, year: year ?? null, coverUrl: coverUrl ?? null } });
        if (mwState.owner === ownerId && mwSession === session) toast(`Saved ${title} to your music wantlist.`);
      }
      if (mwState.owner === ownerId && mwSession === session && mwReadGen === readGen) loadMw(ownerId, true);
    } catch (e) {
      if (mwState.owner !== ownerId || mwSession !== session) return;
      if (mwReadGen === readGen) {
        mwState = { owner: ownerId, items: before };
        emitMw();
      } else {
        loadMw(ownerId, true);
      }
      toast((e as Error).message);
    }
  };
  return (
    <button className="pill pill-glass pill-lg" aria-pressed={on} onClick={() => void toggle()}>
      {on ? <Icon.check /> : <Icon.plus />} {on ? 'Saved' : 'Save'}
    </button>
  );
}

// ---------- Square Music Card ----------
export function MusicCardTile({ item, sub, onPlay }: { item: MusicCardData; sub?: string; onPlay?: () => void }) {
  const candidates: string[] = [];
  if (item.coverUrl) candidates.push(item.coverUrl);
  const rgFallback = item.fallbackCoverUrl ?? (item.kind === 'album' && /^[0-9a-f-]{36}$/i.test(item.mbid) ? `https://coverartarchive.org/release-group/${item.mbid}/front-500` : null);
  if (rgFallback && rgFallback !== item.coverUrl) candidates.push(rgFallback);

  const [srcIdx, setSrcIdx] = useState(0);
  useEffect(() => { setSrcIdx(0); }, [item.mbid, item.coverUrl]);
  const activeUrl = candidates[srcIdx] ?? null;

  const to = item.kind === 'artist' ? ('/music/artist/$mbid' as const) : item.kind === 'track' ? ('/music/song/$mbid' as const) : ('/music/album/$mbid' as const);
  const subtitle = sub ?? [item.artistName, item.albumTitle, item.year ?? (item.releaseDate ? item.releaseDate.slice(0, 4) : null), item.reason].filter(Boolean).join(' · ');
  const status = item.status ?? (item.inLibrary ? 'available' : 'none');
  const linkNode = (
    <Link to={to} params={{ mbid: item.mbid }} className="card poster-card square">
      <div className="card-frame">
        {activeUrl ? (
          <img
            className="art"
            src={img(activeUrl, { w: 250, fallback: srcIdx === 0 ? rgFallback : undefined })}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setSrcIdx((n) => n + 1)}
          />
        ) : (
          <div className="art art-fallback art-poster" style={{ '--h': hue(item.title) } as CSSProperties} aria-hidden="true">
            <span>{item.title}</span>
          </div>
        )}
        <Badge status={status} resolution={item.audioFormat} compact />
      </div>
      <span className="card-title">{item.title}</span>
      <span className="card-sub" title={subtitle}>{subtitle || (item.kind === 'artist' ? 'Artist' : item.kind === 'track' ? 'Song' : 'Album')}</span>
    </Link>
  );
  if (!onPlay) return linkNode;
  return (
    <div className="music-card-wrap">
      {linkNode}
      <button
        type="button"
        className="music-card-play"
        aria-label={`Play ${item.title}`}
        title={`Play ${item.title}`}
        onClick={onPlay}
      >
        ▶
      </button>
    </div>
  );
}

// ---------- Music List Cards, Shelves & Subscriptions ----------
export function MusicListCard({ list, featured = false }: { list: MusicListSummary; featured?: boolean }) {
  const slots = featured ? 5 : 4;
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const candidates = (list.items ?? []).filter((t) => t.coverUrl).slice(0, slots + 4);
  const art = candidates.filter((t) => !failed.has(t.mbid)).slice(0, slots);
  const emptySlots = Math.max(0, slots - art.length);
  const onFail = (mbid: string) => setFailed((prev) => {
    if (prev.has(mbid)) return prev;
    const next = new Set(prev);
    next.add(mbid);
    return next;
  });
  return (
    <Link to="/lists/music/$id" params={{ id: list.id }} className={featured ? 'list-card list-card-featured' : 'list-card'}>
      <div className="list-mosaic list-mosaic-music" data-slots={slots} style={{ '--hue': hue(list.title) } as CSSProperties}>
        {art.length === 0 ? (
          <div className="list-mosaic-empty" aria-hidden="true">
            <LogoMark size={24} />
            <span>{MUSIC_SOURCE[list.source]}</span>
          </div>
        ) : (
          <>
            {art.map((t) => <img key={t.mbid} className="art" src={img(t.coverUrl!, { w: 250, fallback: t.fallbackCoverUrl ?? undefined })} alt="" loading="lazy" decoding="async" onError={() => onFail(t.mbid)} />)}
            {Array.from({ length: emptySlots }, (_, i) => <span key={i} className="list-mosaic-slot" aria-hidden="true" />)}
          </>
        )}
      </div>
      <div className="list-card-body">
        <span className="list-card-title">{list.title}</span>
        {list.description && <p className="list-card-desc">{list.description}</p>}
        <div className="list-card-meta">
          <span className="list-card-source">
            <span className="list-source-name" data-source={list.source}>{MUSIC_SOURCE[list.source]}</span>
            {list.owner ? ` · ${list.owner}` : ''}
          </span>
          {list.count != null && list.count > 0 && <span className="list-card-count">{list.count.toLocaleString()} picks</span>}
        </div>
      </div>
    </Link>
  );
}

export function MusicListShelf({ list, title = list.title }: { list: MusicListSummary; title?: string }) {
  if (!list.items?.length) return null;
  return (
    <Shelf title={title} more={{ to: `/lists/music/${list.id}`, label: 'See all' }}>
      {list.items.map((i) => <MusicCardTile key={`${i.kind}-${i.mbid}`} item={i} />)}
    </Shelf>
  );
}

export function MusicListCardsShelf({ title, lists }: { title: string; lists: MusicListSummary[] }) {
  if (!lists.length) return null;
  return (
    <Shelf title={title} more={{ to: '/lists', label: 'All lists' }}>
      {lists.map((l) => <MusicListCard key={l.id} list={l} />)}
    </Shelf>
  );
}

/** Home & Music Discover: shelves for subscribed music lists. */
export function MusicSubscriptionShelves() {
  const me = useMe();
  const subs = useApi<MusicSubscription[]>(me ? '/music/lists/subscriptions?items=1' : null).data ?? [];
  return (
    <>
      {subs.map((s) => (
        <MusicListShelf key={s.id} list={{ id: s.listId, source: 'listenbrainz', title: s.title, description: '', items: s.items }} />
      ))}
    </>
  );
}

/** Home: trending music shelf (when user has music in library or ListenBrainz connected) + subscribed music lists. */
export function MusicHomeShelves() {
  const me = useMe();
  const { data: musicLib } = useApi<{ total: number }>('/library/page?type=music&limit=1');
  const { data: lb } = useApi<{ connected: boolean }>(me ? '/me/listenbrainz' : null);
  const active = Boolean((musicLib?.total ?? 0) > 0 || lb?.connected);
  const { data: discover } = useApi<{ trendingAlbums: MusicCardData[] }>(active ? '/music/discover' : null);
  const { data: popularMusic } = useApi<{ items: MusicCardData[] }>(active ? '/popular/music?kind=album&days=7&limit=16' : null);
  const { data: recs } = useApi<{ forYou: MusicCardData[] }>(active && me ? '/music/recommended' : null);
  return (
    <>
      <MusicSubscriptionShelves />
      {recs?.forYou && recs.forYou.length > 0 && (
        <Shelf title="Music picked for you" more={{ to: '/music', label: 'Music' }}>
          {recs.forYou.slice(0, 16).map((i) => <MusicCardTile key={`${i.kind}-${i.mbid}`} item={i} sub={i.reason} />)}
        </Shelf>
      )}
      {popularMusic?.items && popularMusic.items.length > 0 && (
        <Shelf title="Popular albums on Muse 360 this week" more={{ to: '/music', label: 'Music' }}>
          {popularMusic.items.map((i) => <MusicCardTile key={i.mbid} item={i} />)}
        </Shelf>
      )}
      {discover?.trendingAlbums && discover.trendingAlbums.length > 0 && (
        <Shelf title="Trending albums this week" more={{ to: '/lists/music/music-trending-albums', label: 'See all' }}>
          {discover.trendingAlbums.slice(0, 16).map((i) => <MusicCardTile key={i.mbid} item={i} />)}
        </Shelf>
      )}
    </>
  );
}

// ---------- Music List Detail Page (/lists/music/$id) ----------
export function MusicListPage() {
  const { id } = useParams({ from: '/lists/music/$id' });
  const { data: list, error } = useApi<MusicListSummary & { items: MusicListItem[]; builtAt: string }>(`/music/lists/${id}`);
  if (error) return <div className="page"><h1 className="page-title">List not found</h1><p className="empty">{error}</p></div>;
  if (!list) return <div className="page" aria-busy="true"><p className="empty">Loading…</p></div>;
  const owned = list.items.filter((i) => i.inLibrary).length;
  return (
    <div className="page">
      <div className="page-title-block">
        <h1 className="page-title">{list.title}</h1>
      </div>
      <p className="muted">
        From {list.url ? <a href={list.url} target="_blank" rel="noreferrer">{MUSIC_SOURCE[list.source]}</a> : MUSIC_SOURCE[list.source]}
        {list.owner ? `, kept by ${list.owner}` : ''} · {list.items.length} picks · {owned} in your library · updated {new Date(list.builtAt).toLocaleDateString()}
      </p>
      {list.description && <p className="list-description">{list.description}</p>}
      <MusicSubscribe list={list} />
      {list.items.length === 0 ? (
        <div className="empty-card"><LogoMark size={28} /><p className="empty">No artists or albums on this list yet.</p></div>
      ) : (
        <div className="grid grid-square">
          {list.items.map((i, n) => (
            <MusicCardTile
              key={`${i.kind}-${i.mbid}`}
              item={i}
              sub={[`#${n + 1}`, i.artistName, i.year ?? i.releaseDate?.slice(0, 4)].filter(Boolean).join(' · ')}
            />
          ))}
        </div>
      )}
    </div>
  );
}

const ALL_MUSIC_KINDS = ['album', 'artist', 'track'] as const;
type MusicKind = (typeof ALL_MUSIC_KINDS)[number];
const normalizeKinds = (kinds?: MusicKind[]): MusicKind[] | undefined => {
  if (!kinds?.length) return undefined;
  const unique = ALL_MUSIC_KINDS.filter((k) => kinds.includes(k));
  return unique.length === 0 || unique.length === ALL_MUSIC_KINDS.length ? undefined : unique;
};

function MusicSubscribe({ list }: { list: MusicListSummary & { items: MusicListItem[] } }) {
  const me = useMe();
  const { data: subs, reload } = useApi<MusicSubscription[]>(me ? '/music/lists/subscriptions' : null);
  const sub = subs?.find((s) => s.listId === list.id);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<MusicListMode>('add');
  const [o, setO] = useState<MusicListOptions>({});
  const [pre, setPre] = useState<MusicPreview>();
  const normalizedOptions: MusicListOptions = { ...o, kinds: normalizeKinds(o.kinds) };
  const opts = JSON.stringify(normalizedOptions);
  useEffect(() => {
    setPre(undefined);
    if (!open) return;
    let live = true;
    const t = setTimeout(() => {
      void api<MusicPreview>('/music/lists/subscriptions/preview', {
        json: { listId: list.id, mode, options: normalizedOptions, ...(sub?.id ? { subscriptionId: sub.id } : {}) },
      }).then(
        (res) => { if (live) setPre(res); },
        (e: Error) => { if (live) toast(e.message); },
      );
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [open, mode, opts, list.id, sub?.id]);
  if (!me || !subs) return null;

  const start = () => {
    setMode(sub?.mode ?? 'add');
    setO(sub?.options ? { ...sub.options, kinds: normalizeKinds(sub.options.kinds) } : {});
    setOpen(true);
  };
  const run = (fn: () => Promise<unknown>, done: string) => fn().then(() => { toast(done); setOpen(false); reload(); }, (e: Error) => toast(e.message));
  const save = () => run(
    () => sub
      ? api(`/music/lists/subscriptions/${sub.id}`, { method: 'PATCH', json: { mode, options: normalizedOptions } })
      : api('/music/lists/subscriptions', { json: { listId: list.id, mode, options: normalizedOptions } }),
    sub ? 'Subscription saved' : `Subscribed to ${list.title}`,
  );
  const checkNow = async () => {
    if (!sub) return;
    try {
      const r = await api<{ error?: string; playlistError?: string; watchlisted?: number }>(`/music/lists/subscriptions/${sub.id}/sync`, { method: 'POST' });
      reload();
      if (sub.mode === 'watchlist' || (r?.watchlisted ?? 0) > 0) loadMw(me.id, true);
      if (r?.error) toast(`List check failed: ${r.error}`);
      else if (r?.playlistError) toast(`Checked the list, but playlist sync failed: ${r.playlistError}`);
      else toast('Checked the list');
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const num = (k: 'yearFrom' | 'yearTo' | 'perSync') => (e: { target: { value: string } }) => setO({ ...o, [k]: e.target.value === '' ? undefined : Number(e.target.value) });
  const anyKind = !normalizedOptions.kinds;
  const kinds: readonly MusicKind[] = normalizedOptions.kinds ?? ALL_MUSIC_KINDS;
  const toggle = (k: MusicKind, on: boolean) => {
    const next = on ? [...new Set([...kinds, k])] : kinds.filter((x) => x !== k);
    if (next.length === 0) return;
    setO({ ...o, kinds: normalizeKinds(next) });
  };
  const verb = mode === 'watchlist' ? 'be saved to your music wantlist' : 'be added or asked for';

  if (!open) {
    return (
      <div className="toolbar subscribe-bar">
        {sub ? <span className="muted">Subscribed: {MUSIC_LIST_MODES[sub.mode].toLowerCase()}{sub.syncedAt ? `, checked ${ago(sub.syncedAt)}` : ''}{sub.mode !== 'shelf' ? `, ${sub.acted} picks so far` : ''}.</span> : null}
        {sub?.result?.error && <span className="warn">{String(sub.result.error)}</span>}
        {sub?.result?.playlistError && <span className="warn">Playlist: {String(sub.result.playlistError)}</span>}
        <button className="pill pill-glass" onClick={start}>{sub ? 'Change subscription' : 'Subscribe'}</button>
        {sub && (sub.mode !== 'shelf' || sub.options.syncPlaylist) && <button className="pill pill-glass" onClick={() => void checkNow()}>Check now</button>}
        {sub && <button className="pill pill-glass" onClick={() => void run(() => api(`/music/lists/subscriptions/${sub.id}`, { method: 'DELETE' }), 'Unsubscribed')}>Unsubscribe</button>}
      </div>
    );
  }

  return (
    <section className="panel subscribe" aria-label="Subscribe">
      <h2>{sub ? 'Change subscription' : `Subscribe to ${list.title}`}</h2>
      <fieldset className="subscribe-modes">
        <legend>What to do with it</legend>
        {(Object.keys(MUSIC_LIST_MODES) as MusicListMode[]).map((m) => (
          <label key={m} className="switch"><input type="radio" name="music-mode" checked={mode === m} onChange={() => setMode(m)} /> <span>{MUSIC_LIST_MODES[m]}</span></label>
        ))}
        {mode === 'add' && <small className="muted">Picks you can’t add yourself are requested automatically. Anything removed from your library after a list added it is excluded so it won’t be re-added.</small>}
      </fieldset>
      <div className="subscribe-filters">
        <label className="switch">
          <input type="checkbox" checked={anyKind} disabled={anyKind} onChange={(e) => { if (e.target.checked) setO({ ...o, kinds: undefined }); }} />
          <span>Any kind</span>
        </label>
        <label className="switch">
          <input type="checkbox" checked={kinds.includes('album')} disabled={!anyKind && kinds.length === 1 && kinds.includes('album')} onChange={(e) => toggle('album', e.target.checked)} />
          <span>Albums</span>
        </label>
        <label className="switch">
          <input type="checkbox" checked={kinds.includes('artist')} disabled={!anyKind && kinds.length === 1 && kinds.includes('artist')} onChange={(e) => toggle('artist', e.target.checked)} />
          <span>Artists</span>
        </label>
        <label className="switch">
          <input type="checkbox" checked={kinds.includes('track')} disabled={!anyKind && kinds.length === 1 && kinds.includes('track')} onChange={(e) => toggle('track', e.target.checked)} />
          <span>Songs</span>
        </label>
        {list.source === 'listenbrainz' && (
          <label className="switch">
            <input type="checkbox" checked={Boolean(o.addAsSongs)} onChange={(e) => setO({ ...o, addAsSongs: e.target.checked || undefined })} />
            <span>Add individual songs instead of full albums</span>
          </label>
        )}
        {canDo(me, 'admin') && (
          <label className="switch">
            <input type="checkbox" checked={Boolean(o.syncPlaylist)} onChange={(e) => setO({ ...o, syncPlaylist: e.target.checked || undefined })} />
            <span>Sync as a Plex / Jellyfin / Navidrome playlist</span>
          </label>
        )}
        <label>From year <input type="number" min={1900} max={2100} value={o.yearFrom ?? ''} onChange={num('yearFrom')} placeholder="any" /></label>
        <label>To year <input type="number" min={1900} max={2100} value={o.yearTo ?? ''} onChange={num('yearTo')} placeholder="any" /></label>
        {mode !== 'shelf' && <label>At most each check <input type="number" min={1} max={200} value={o.perSync ?? ''} onChange={num('perSync')} placeholder="25" /></label>}
        {mode === 'add' && (
          <label>When a pick leaves the list
            <select value={o.onLeave ?? 'keep'} onChange={(e) => setO({ ...o, onLeave: e.target.value as 'keep' | 'unmonitor' })}>
              <option value="keep">Keep it as it is</option>
              <option value="unmonitor">Stop looking for it</option>
            </select>
          </label>
        )}
      </div>
      {pre && (
        <div className="subscribe-preview" aria-live="polite">
          <p>
            {pre.matching} of {pre.total} picks pass your filters{pre.owned ? `, ${pre.owned} already in the library` : ''}{pre.onWatchlist && mode === 'watchlist' ? `, ${pre.onWatchlist} already saved` : ''}{pre.excluded ? `, ${pre.excluded} excluded` : ''}.
            {mode === 'shelf' ? ' Nothing is added: the list shows on Home & Music.' : pre.toAct ? ` ${pre.toAct} would ${verb}: ${pre.firstSync} now, then up to ${pre.perSync} each check.` : ` Nothing new would ${verb}.`}
          </p>
          {pre.sample.length > 0 && <div className="subscribe-sample">{pre.sample.map((i) => <MusicCardTile key={`${i.kind}-${i.mbid}`} item={i} />)}</div>}
        </div>
      )}
      <div className="toolbar">
        <button className="pill pill-white" onClick={() => void save()}>{sub ? 'Save' : 'Subscribe'}</button>
        <button className="pill pill-glass" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </section>
  );
}

// ---------- Music Hub (/music): Spotify-style 3-column Muse Music Studio ----------
const STUDIO_TABS = new Set<StudioSection>(['home', 'focus', 'liked', 'dj', 'wrapped', 'radio', 'spotify', 'offline', 'discover', 'artists', 'albums', 'songs', 'lists', 'health']);
type Sort = 'added' | 'title' | 'year' | 'size';
type Filters = { status: Status | 'all'; q: string; decade: string; genre?: string; tag?: string; monitored: '' | 'yes' | 'no'; sort: Sort; dir?: 'asc' | 'desc' };
const NO_FILTERS: Filters = { status: 'all', q: '', decade: '', monitored: '', sort: 'added' };
type LibPage = { total: number; items: Entry[]; decades: number[]; genres: string[]; tags?: string[] };
type SavedView = { name: string; type: string; filters: Filters };
const PAGE = 60;

export function MusicHub() {
  const search = useSearch({ strict: false }) as { tab?: string; genre?: string; playlist?: string };
  const [section, setSection] = useState<StudioSection>(() => {
    if (search.tab && STUDIO_TABS.has(search.tab as StudioSection)) return search.tab as StudioSection;
    if (search.genre) return 'artists';
    return 'home';
  });
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [exploreGenre, setExploreGenre] = useState<string | null>(null);

  useEffect(() => {
    if (search.tab && STUDIO_TABS.has(search.tab as StudioSection)) setSection(search.tab as StudioSection);
    else if (search.genre) setSection('artists');
  }, [search.tab, search.genre]);

  const defaultSearchKind = section === 'albums' ? 'album' : section === 'artists' ? 'artist' : 'track';

  return (
    <MusicStudio
      section={section}
      onSelectSection={(s) => {
        setSection(s);
        if (s !== 'playlist') setSelectedPlaylistId(null);
      }}
      selectedPlaylistId={selectedPlaylistId}
      onSelectPlaylist={(id) => {
        setSelectedPlaylistId(id);
        setSection('playlist');
      }}
      addMusicNode={<AddArtist key={defaultSearchKind} defaultKind={defaultSearchKind} />}
      homeExtraShelves={(
        <>
          <FoldSuggestionsBanner />
          <MusicRadarShelf />
          <MusicConcertsShelf />
          <MusicMixesShelf />
          <MusicSubscriptionShelves />
        </>
      )}
      discoverNode={(
        <MusicDiscoverTab
          exploreGenre={exploreGenre}
          onPickGenre={setExploreGenre}
          onJumpLibrary={(g) => {
            setSection('artists');
            setExploreGenre(null);
            window.location.hash = `#/music?tab=artists&genre=${encodeURIComponent(g)}`;
          }}
        />
      )}
      artistsNode={<MusicLibraryGrid kind="artist" initialGenre={search.genre ? String(search.genre) : undefined} />}
      albumsNode={<MusicLibraryGrid kind="album" initialGenre={search.genre ? String(search.genre) : undefined} />}
      songsNode={<MusicLibraryGrid kind="track" initialGenre={search.genre ? String(search.genre) : undefined} />}
      initialGenre={search.genre ? String(search.genre) : undefined}
      listsNode={<MusicListsTab />}
      healthNode={(
        <>
          <MusicHealthTab />
          <MusicMobileAndScrobblePanel />
        </>
      )}
    />
  );
}

const MUSIC_DECADES = ['1960s', '1970s', '1980s', '1990s', '2000s', '2010s', '2020s'] as const;

function MusicDiscoverTab({ exploreGenre, onPickGenre, onJumpLibrary }: { exploreGenre: string | null; onPickGenre: (g: string | null) => void; onJumpLibrary: (g: string) => void }) {
  const me = useMe();
  const [exploreDecade, setExploreDecade] = useState<string | null>(null);
  const { data: discover } = useApi<{ trendingAlbums: MusicCardData[]; trendingArtists: MusicCardData[]; freshReleases: MusicCardData[]; genres: string[]; libraryGenres: string[] }>('/music/discover');
  const { data: popularAlbums } = useApi<{ items: MusicCardData[] }>('/popular/music?kind=album&days=7&limit=16');
  const { data: recs } = useApi<{ forYou: MusicCardData[]; similarGroups: { seed: { mbid: string; name: string; workId: string | null }; artists: MusicCardData[] }[]; rediscover: MusicCardData[]; topGenres: string[] }>('/music/recommended', ['activity']);
  const { data: listsData } = useApi<{ lists: MusicListSummary[] }>('/music/lists');
  const { data: lbLists } = useApi<{ lists: MusicListSummary[] }>(me ? '/me/listenbrainz/lists' : null);
  const { data: recentAlbums } = useApi<LibPage>('/library/page?type=music&kind=album&limit=16', ['activity']);
  const [genreData, setGenreData] = useState<{ genre: string; artists: MusicCardData[]; albums: MusicCardData[] }>();
  const [decadeData, setDecadeData] = useState<{ decade: string; albums: MusicCardData[] }>();
  const [decadeError, setDecadeError] = useState<string>();
  const [decadeRetry, setDecadeRetry] = useState(0);
  useEffect(() => {
    setGenreData(undefined);
    if (!exploreGenre) return;
    let live = true;
    const requested = exploreGenre;
    void api<{ genre: string; artists: MusicCardData[]; albums: MusicCardData[] }>(`/music/genre/${encodeURIComponent(requested)}`)
      .then((d) => { if (live) setGenreData({ ...d, genre: requested }); }, () => undefined);
    return () => { live = false; };
  }, [exploreGenre]);
  useEffect(() => {
    setDecadeData(undefined);
    setDecadeError(undefined);
    if (!exploreDecade) return;
    let live = true;
    const requested = exploreDecade;
    void api<{ decade: string; albums: MusicCardData[] }>(`/music/decades/${encodeURIComponent(requested)}`)
      .then(
        (d) => { if (live) { setDecadeData({ ...d, decade: requested }); setDecadeError(undefined); } },
        (e: Error) => { if (live) setDecadeError(e.message || `Couldn’t load ${requested} albums`); },
      );
    return () => { live = false; };
  }, [exploreDecade, decadeRetry]);
  const activeGenreData = exploreGenre && genreData?.genre === exploreGenre ? genreData : undefined;
  const activeDecadeData = exploreDecade && decadeData?.decade === exploreDecade ? decadeData : undefined;

  return (
    <div className="shelves music-shelves">
      <ListeningNowStrip />
      <FoldSuggestionsBanner />
      <MusicDailyMixesShelf />
      <MusicPlaylistsShelf />
      <MusicRadarShelf />
      <MusicConcertsShelf />
      <MusicMixesShelf />
      <MusicSubscriptionShelves />

      {popularAlbums?.items && popularAlbums.items.length > 0 && (
        <Shelf title="Popular on Muse 360 this week">
          {popularAlbums.items.map((i) => <MusicCardTile key={i.mbid} item={i} />)}
        </Shelf>
      )}

      {recs?.forYou && recs.forYou.length > 0 && (
        <Shelf title="Picked for you">
          {recs.forYou.map((i) => <MusicCardTile key={`${i.kind}-${i.mbid}`} item={i} sub={i.reason} />)}
        </Shelf>
      )}

      {recs?.similarGroups.map((g) => (
        <Shelf key={g.seed.mbid} title={`Similar to ${g.seed.name}`} more={{ to: `/music/artist/${g.seed.mbid}`, label: g.seed.name }}>
          {g.artists.map((a) => <MusicCardTile key={a.mbid} item={a} sub="Artist" />)}
        </Shelf>
      ))}

      {discover?.freshReleases && discover.freshReleases.length > 0 && (
        <Shelf title="Fresh & upcoming releases" more={{ to: '/lists/music/music-fresh-releases', label: 'See all' }}>
          {discover.freshReleases.map((i) => <MusicCardTile key={i.mbid} item={i} sub={[i.artistName, i.releaseDate].filter(Boolean).join(' · ')} />)}
        </Shelf>
      )}

      {discover?.trendingAlbums && discover.trendingAlbums.length > 0 && (
        <Shelf title="Trending albums this week" more={{ to: '/lists/music/music-trending-albums', label: 'See all' }}>
          {discover.trendingAlbums.map((i) => <MusicCardTile key={i.mbid} item={i} />)}
        </Shelf>
      )}

      {recentAlbums && recentAlbums.items.length > 0 && (
        <Shelf title="Recently added albums">
          {recentAlbums.items.map((e) => (
            <MusicCardTile
              key={e.id}
              item={{
                kind: 'album',
                mbid: e.mbid ?? e.id,
                title: e.title,
                artistName: e.artistName,
                year: e.year,
                coverUrl: e.posterPath,
                inLibrary: true,
                workId: e.id,
                status: e.status,
                audioFormat: e.audioFormat,
              }}
            />
          ))}
        </Shelf>
      )}

      {recs?.rediscover && recs.rediscover.length > 0 && (
        <Shelf title="Rediscover from your library">
          {recs.rediscover.map((i) => <MusicCardTile key={i.workId ?? i.mbid} item={i} sub={[i.artistName, i.year].filter(Boolean).join(' · ')} />)}
        </Shelf>
      )}

      {discover?.genres && discover.genres.length > 0 && (
        <section className="shelf" aria-label="Browse music by genre">
          <div className="shelf-head">
            <h2>Browse by genre</h2>
            {exploreGenre && <button className="link-btn" onClick={() => onPickGenre(null)}>Close {exploreGenre}</button>}
          </div>
          <div className="chips" role="group" aria-label="Music genres">
            {discover.genres.map((g) => (
              <button key={g} aria-pressed={exploreGenre === g} onClick={() => onPickGenre(exploreGenre === g ? null : g)}>
                {g}
              </button>
            ))}
          </div>
          {exploreGenre && (
            <div className="panel music-genre-drawer" style={{ marginTop: '1rem' }}>
              <div className="toolbar" style={{ marginBottom: '0.75rem' }}>
                <h3 style={{ margin: 0 }}>{exploreGenre}</h3>
                {discover.libraryGenres.includes(exploreGenre) && (
                  <button className="link-btn" onClick={() => onJumpLibrary(exploreGenre)}>Filter my library by {exploreGenre}</button>
                )}
              </div>
              {!activeGenreData ? <p className="muted">Exploring {exploreGenre} on MusicBrainz…</p> : (
                <>
                  {activeGenreData.albums.length > 0 && (
                    <div style={{ marginBottom: '1rem' }}>
                      <p className="muted" style={{ marginBottom: '0.5rem' }}>Top {exploreGenre} albums</p>
                      <div className="grid grid-square">{activeGenreData.albums.slice(0, 12).map((a) => <MusicCardTile key={a.mbid} item={a} />)}</div>
                    </div>
                  )}
                  {activeGenreData.artists.length > 0 && (
                    <div>
                      <p className="muted" style={{ marginBottom: '0.5rem' }}>Top {exploreGenre} artists</p>
                      <div className="grid grid-square">{activeGenreData.artists.slice(0, 12).map((a) => <MusicCardTile key={a.mbid} item={a} />)}</div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      )}

      <section className="shelf" aria-label="Browse music by decade">
        <div className="shelf-head">
          <h2>Browse by decade</h2>
          {exploreDecade && <button className="link-btn" onClick={() => setExploreDecade(null)}>Close {exploreDecade}</button>}
        </div>
        <div className="chips" role="group" aria-label="Music decades">
          {MUSIC_DECADES.map((d) => (
            <button key={d} aria-pressed={exploreDecade === d} onClick={() => setExploreDecade(exploreDecade === d ? null : d)}>
              {d}
            </button>
          ))}
        </div>
        {exploreDecade && (
          <div className="panel music-genre-drawer" style={{ marginTop: '1rem' }}>
            <h3 style={{ margin: '0 0 0.75rem' }}>Iconic albums of the {exploreDecade}</h3>
            {decadeError ? (
              <div className="toolbar">
                <p className="s-problem" style={{ margin: 0 }}>{decadeError}</p>
                <button type="button" className="pill pill-glass pill-sm" onClick={() => setDecadeRetry((n) => n + 1)}>Try again</button>
              </div>
            ) : !activeDecadeData ? <p className="muted">Loading {exploreDecade} albums…</p> : activeDecadeData.albums.length === 0 ? (
              <p className="muted">No albums returned for the {exploreDecade} yet.</p>
            ) : (
              <div className="grid grid-square">{activeDecadeData.albums.slice(0, 12).map((a) => <MusicCardTile key={a.mbid} item={a} />)}</div>
            )}
          </div>
        )}
      </section>

      {discover?.trendingArtists && discover.trendingArtists.length > 0 && (
        <Shelf title="Trending artists this week" more={{ to: '/lists/music/music-trending-artists', label: 'See all' }}>
          {discover.trendingArtists.map((i) => <MusicCardTile key={i.mbid} item={i} sub="Artist" />)}
        </Shelf>
      )}

      {lbLists?.lists && lbLists.lists.length > 0 && (
        <MusicListCardsShelf title="Your ListenBrainz" lists={lbLists.lists} />
      )}

      {listsData?.lists && listsData.lists.length > 0 && (
        <MusicListCardsShelf title="Music lists & charts" lists={listsData.lists} />
      )}
    </div>
  );
}

function MusicListsTab() {
  const me = useMe();
  const navigate = useNavigate();
  const { data: featured } = useApi<{ lists: MusicListSummary[] }>('/music/lists');
  const { data: mine } = useApi<{ lists: MusicListSummary[] }>(me ? '/me/listenbrainz/lists' : null);
  const { data: lb } = useApi<{ connected: boolean; username: string | null }>(me ? '/me/listenbrainz' : null);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<MusicListSummary[]>();
  const [error, setError] = useState<string>();
  const link = /^https?:\/\//i.test(q.trim());

  useEffect(() => {
    setError(undefined);
    if (link || q.trim().length < 2) return setFound(undefined);
    let live = true;
    const t = setTimeout(() => {
      void api<{ lists: MusicListSummary[] }>(`/music/lists/search?q=${encodeURIComponent(q.trim())}`).then(
        (r) => { if (live) setFound(r.lists); },
        () => { if (live) setFound([]); },
      );
    }, 350);
    return () => { live = false; clearTimeout(t); };
  }, [q, link]);

  const open = async (e: FormEvent) => {
    e.preventDefault();
    if (!link) return;
    try {
      const { id } = await api<{ id: string }>(`/music/lists/resolve?url=${encodeURIComponent(q.trim())}`);
      void navigate({ to: '/lists/music/$id', params: { id } });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const charts = featured?.lists.filter((l) => l.source === 'listenbrainz') ?? [];
  const series = featured?.lists.filter((l) => l.source === 'musicbrainz') ?? [];

  return (
    <div style={{ display: 'grid', gap: '1.5rem' }}>
      <div className="toolbar" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <p className="muted" style={{ margin: 0 }}>
          Subscribe to charts, MusicBrainz Series, or ListenBrainz playlists to auto-add albums or individual songs and sync to Plex / Jellyfin / Navidrome.
          {me && !lb?.connected && <> <Link to="/settings">Connect ListenBrainz</Link> for Weekly Exploration &amp; personal playlists.</>}
        </p>
        <form className="lists-search" onSubmit={(e) => void open(e)}>
          <div className="lists-search-wrap">
            <Icon.search />
            <input type="search" aria-label="Search music lists or paste a link" placeholder="Search MusicBrainz series, or paste a link" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          {link && <button className="pill pill-white">Open list</button>}
        </form>
      </div>
      {(canDo(me, 'admin') || canDo(me, 'request')) && <PlaylistImportPanel />}
      {error && <p className="empty" role="alert">{error}</p>}
      {found ? (
        found.length ? <div className="grid list-grid">{found.map((l) => <MusicListCard key={l.id} list={l} />)}</div>
          : <div className="empty-card"><LogoMark size={28} /><p className="empty">No music lists match “{q.trim()}”.</p></div>
      ) : !featured ? <p className="empty">Loading charts…</p> : (
        <>
          {mine?.lists && mine.lists.length > 0 && (
            <section className="list-section" aria-label="Your ListenBrainz">
              <div className="list-section-head"><h2>Your ListenBrainz</h2><span className="muted">{mine.lists.length} lists</span></div>
              <div className="grid list-grid">{mine.lists.map((l) => <MusicListCard key={l.id} list={l} />)}</div>
            </section>
          )}
          {charts.length > 0 && (
            <section className="list-section" aria-label="ListenBrainz charts">
              <div className="list-section-head"><h2>Charts &amp; fresh releases</h2><span className="muted">{charts.length} lists</span></div>
              <div className="grid list-grid list-grid-featured">{charts.map((l) => <MusicListCard key={l.id} list={l} featured />)}</div>
            </section>
          )}
          {series.length > 0 && (
            <section className="list-section" aria-label="Curated MusicBrainz series">
              <div className="list-section-head"><h2>Essential collections &amp; awards</h2><span className="muted">{series.length} lists</span></div>
              <div className="grid list-grid">{series.map((l) => <MusicListCard key={l.id} list={l} />)}</div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

// ---------- Music Library Grid (Artists, Albums & Songs with Filters, Table View, Saved Views & Bulk Actions) ----------
const STATUS_FILTERS: (Status | 'all')[] = ['all', 'available', 'wanted', 'skipped'];

function MusicLibraryGrid({ kind, initialGenre }: { kind: 'artist' | 'album' | 'track'; initialGenre?: string }) {
  const noun = kind === 'track' ? 'song' : kind;
  const me = useMe();
  const admin = canDo(me, 'admin');
  const viewKey = `music-${kind}`;
  const [f, setF] = useState<Filters>(() => (initialGenre ? { ...NO_FILTERS, genre: initialGenre } : NO_FILTERS));
  useEffect(() => {
    if (initialGenre) setF((prev) => ({ ...prev, genre: initialGenre }));
  }, [initialGenre]);
  const [qDebounced, setQDebounced] = useState(f.q);
  useEffect(() => { const t = setTimeout(() => setQDebounced(f.q), 250); return () => clearTimeout(t); }, [f.q]);

  const { data: views, setData: setViews } = useApi<SavedView[]>('/me/views');
  const [view, setView] = useState<'posters' | 'list'>(() => kind === 'track' ? 'list' : ((localStorage.getItem('muse.view') as 'list') ?? 'posters'));
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [bulkTarget, setBulkTarget] = useState('');
  const [bulkRoot, setBulkRoot] = useState('');
  const [bulkTag, setBulkTag] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const { data: targets } = useApi<{ id: string; name: string }[]>(selecting && admin ? '/quality/targets' : null);
  const { data: roots } = useApi<{ id: string; path: string; kind: string }[]>(selecting && admin ? '/root-folders' : null);

  const qs = new URLSearchParams({
    type: 'music', kind, sort: f.sort, ...(f.dir ? { dir: f.dir } : {}), ...(qDebounced.trim() ? { q: qDebounced.trim() } : {}),
    ...(f.status === 'available' || f.status === 'wanted' || f.status === 'skipped' ? { status: f.status } : {}),
    ...(f.decade ? { decade: f.decade } : {}), ...(f.genre ? { genre: f.genre } : {}), ...(f.tag ? { tag: f.tag } : {}),
    ...(f.monitored ? { monitored: String(f.monitored === 'yes') } : {}),
  }).toString();

  const [page, setPage] = useState<LibPage & { qs: string; loading: boolean; epoch: number }>();
  const [pageError, setPageError] = useState<{ qs: string; message: string }>();
  const [retryTick, setRetryTick] = useState(0);
  const shown = useRef(PAGE);
  const epochRef = useRef(0);
  useEffect(() => {
    let live = true;
    let loadGen = 0;
    shown.current = PAGE;
    setPageError(undefined);

    const fetchRange = async (target: number): Promise<LibPage> => {
      const wanted = Math.max(PAGE, target);
      const items: Entry[] = [];
      const seen = new Set<string>();
      let total = 0;
      let decades: number[] = [];
      let genres: string[] = [];
      let tags: string[] | undefined;
      let offset = 0;
      while (offset < wanted) {
        const limit = Math.min(200, wanted - offset);
        const chunk = await api<LibPage>(`/library/page?${qs}&offset=${offset}&limit=${limit}`);
        if (offset === 0) {
          total = chunk.total;
          decades = chunk.decades;
          genres = chunk.genres;
          tags = chunk.tags;
        } else if (chunk.total > 0) {
          total = chunk.total;
        }
        for (const item of chunk.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            items.push(item);
          }
        }
        offset += chunk.items.length;
        if (chunk.items.length < limit || offset >= total) break;
      }
      return { total, items, decades, genres, tags };
    };

    const load = async (isRefresh = false) => {
      const gen = ++loadGen;
      const target = isRefresh ? Math.max(PAGE, shown.current) : PAGE;
      try {
        const p = await fetchRange(target);
        if (!live || gen !== loadGen) return;
        remember(p.items);
        shown.current = Math.max(PAGE, p.items.length);
        const nextEpoch = ++epochRef.current;
        setPageError(undefined);
        setPage({ ...p, qs, loading: false, epoch: nextEpoch });
      } catch (err) {
        if (!live || gen !== loadGen) return;
        if (!isRefresh) setPageError({ qs, message: (err as Error).message || 'Failed to load library.' });
      }
    };

    void load(false);
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = onLive((ev) => { if (ev === 'activity') { clearTimeout(t); t = setTimeout(() => void load(true), 800); } });
    return () => { live = false; off(); clearTimeout(t); };
  }, [qs, retryTick]);

  const current = page?.qs === qs ? page : undefined;
  const activeError = pageError?.qs === qs ? pageError.message : undefined;
  const more = async () => {
    if (!current || current.loading || current.items.length >= current.total) return;
    const sentQs = qs;
    const sentEpoch = current.epoch;
    const sentPrefix = current.items.map((e) => e.id);
    setPage({ ...current, loading: true });
    const p = await api<LibPage>(`/library/page?${sentQs}&offset=${sentPrefix.length}&limit=${PAGE}`).catch(() => undefined);
    if (p) remember(p.items);
    setPage((s) => {
      if (!s || s.qs !== sentQs) return s;
      const prefixUnchanged = s.epoch === sentEpoch
        && s.items.length === sentPrefix.length
        && s.items.every((item, idx) => item.id === sentPrefix[idx]);
      if (!prefixUnchanged) return s;
      if (!p) return { ...s, loading: false };
      const existing = new Set(sentPrefix);
      const fresh = p.items.filter((item) => !existing.has(item.id));
      const items = [...s.items, ...fresh];
      shown.current = Math.max(PAGE, items.length);
      return { ...s, items, total: p.total || items.length, loading: false };
    });
  };

  const entries = current?.items ?? [];
  const total = current?.total ?? 0;
  const decades = current?.decades ?? [];
  const genres = current?.genres ?? [];
  const tags = current?.tags ?? [];
  const filtered = JSON.stringify(f) !== JSON.stringify(NO_FILTERS);
  const mine = (views ?? []).filter((v) => v.type === viewKey || (kind === 'artist' && v.type === 'music'));
  const pickView = (v: 'posters' | 'list') => { setView(v); localStorage.setItem('muse.view', v); };
  const togglePick = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const saveViews = async (next: SavedView[]) => {
    try {
      await api('/me/views', { method: 'PUT', json: next });
      setViews(next);
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const saveView = () => {
    const name = prompt('Name this view', f.q || f.genre || STATUS_LABEL[f.status as Status] || 'My music view');
    if (name) void saveViews([...(views ?? []).filter((v) => !(v.type === viewKey && v.name === name)), { name, type: viewKey, filters: f }]);
  };

  const BULK_LIMIT = 500;
  const runBulk = async (action: 'monitor' | 'unmonitor' | 'set-target' | 'set-root' | 'search' | 'add-tag' | 'remove-tag', extra: Record<string, unknown> = {}) => {
    if (!picked.size) return;
    setBulkBusy(true);
    const ids = [...picked];
    let updated = 0;
    const failedIds: string[] = [];
    let lastError = '';
    try {
      for (let i = 0; i < ids.length; i += BULK_LIMIT) {
        const batch = ids.slice(i, i + BULK_LIMIT);
        try {
          const r = await api<{ updated: number }>('/works/bulk', { json: { workIds: batch, action, ...extra } });
          updated += r.updated;
        } catch (e) {
          failedIds.push(...batch);
          lastError = (e as Error).message;
        }
      }
      if (failedIds.length === 0) {
        toast(`Updated ${updated} ${updated === 1 ? noun : `${noun}s`}.`);
        setPicked(new Set());
      } else if (updated > 0) {
        toast(`Updated ${updated} ${updated === 1 ? noun : `${noun}s`}, but ${failedIds.length} failed: ${lastError}`);
        setPicked(new Set(failedIds));
      } else {
        toast(lastError || 'Bulk update failed.');
      }
      if (updated > 0) void reloadLibrary();
    } finally { setBulkBusy(false); }
  };

  const sortDir = f.dir ?? (f.sort === 'title' ? 'asc' : 'desc');
  const th = (key: Sort, label: string, cls?: string) => (
    <th className={cls} aria-sort={f.sort === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button onClick={() => setF({ ...f, sort: key, dir: f.sort === key ? (sortDir === 'asc' ? 'desc' : 'asc') : key === 'title' ? 'asc' : 'desc' })}>{label}</button>
    </th>
  );

  return (
    <section className="music-library-section" aria-label={kind === 'artist' ? 'Music artists' : kind === 'track' ? 'Individual songs' : 'Music albums'}>
      {mine.length > 0 && (
        <div className="chips" role="group" aria-label="Saved views">
          {mine.map((v) => (
            <span key={v.name} className="saved-view">
              <button aria-pressed={JSON.stringify(v.filters) === JSON.stringify(f)} onClick={() => setF(v.filters)}>{v.name}</button>
              <button className="saved-x" aria-label={`Delete view ${v.name}`} onClick={() => void saveViews((views ?? []).filter((x) => x !== v))}>×</button>
            </span>
          ))}
        </div>
      )}

      <div className="filters">
        <input type="search" aria-label={`Filter ${noun}s`} placeholder={kind === 'track' ? 'Filter by song, artist, or album' : kind === 'album' ? 'Filter by album or artist' : 'Filter by artist'} value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} />
        <div className="filters-selects">
          <select aria-label="Status" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as Filters['status'] })}>
            {STATUS_FILTERS.map((s) => <option key={s} value={s}>{s === 'all' ? 'Any status' : STATUS_LABEL[s]}</option>)}
          </select>
          {decades.length > 1 && (
            <select aria-label="Decade" value={f.decade} onChange={(e) => setF({ ...f, decade: e.target.value })}>
              <option value="">Any year</option>{decades.map((d) => <option key={d} value={d}>{d}s</option>)}
            </select>
          )}
          {genres.length > 0 && (
            <select aria-label="Genre" value={f.genre ?? ''} onChange={(e) => setF({ ...f, genre: e.target.value || undefined })}>
              <option value="">Any genre</option>{genres.map((g) => <option key={g}>{g}</option>)}
            </select>
          )}
          {tags.length > 0 && (
            <select aria-label="Tag" value={f.tag ?? ''} onChange={(e) => setF({ ...f, tag: e.target.value || undefined })}>
              <option value="">Any tag</option>{tags.map((t) => <option key={t} value={t}>#{t}</option>)}
            </select>
          )}
          <select aria-label="Downloading new releases" value={f.monitored} onChange={(e) => setF({ ...f, monitored: e.target.value as Filters['monitored'] })}>
            <option value="">Downloading or not</option><option value="yes">Downloading new releases</option><option value="no">Not downloading</option>
          </select>
          <select aria-label="Sort" value={f.sort} onChange={(e) => setF({ ...f, sort: e.target.value as Sort, dir: undefined })}>
            <option value="added">Recently added</option><option value="title">Name</option><option value="year">Newest first</option><option value="size">Largest first</option>
          </select>
        </div>
        <div className="filters-meta">
          {filtered && <button className="link-btn" onClick={() => setF(NO_FILTERS)}>Clear</button>}
          {filtered && <button className="link-btn" onClick={saveView}>Save this view</button>}
          {total > 0 && <span className="muted filter-count">{total} {total === 1 ? noun : `${noun}s`}</span>}
          {admin && entries.length > 0 && (
            <button className="pill pill-glass pill-sm" aria-pressed={selecting} onClick={() => { setSelecting((s) => !s); setPicked(new Set()); }}>
              {selecting ? 'Done selecting' : 'Select'}
            </button>
          )}
          {entries.length > 0 && (
            <div className="chips view-toggle" role="group" aria-label="View">
              <button aria-pressed={view === 'posters'} onClick={() => pickView('posters')}>Covers</button>
              <button aria-pressed={view === 'list'} onClick={() => pickView('list')}>List</button>
            </div>
          )}
        </div>
      </div>

      {selecting && admin && entries.length > 0 && (
        <div className="panel bulk-panel" role="region" aria-label="Bulk actions">
          <div className="toolbar">
            <strong>{picked.size} selected</strong>
            <button className="link-btn" onClick={() => setPicked(picked.size === entries.length ? new Set() : new Set(entries.map((e) => e.id)))}>
              {picked.size === entries.length ? 'Clear all' : `Select all ${entries.length}`}
            </button>
            <button className="pill pill-glass pill-sm" disabled={!picked.size || bulkBusy} onClick={() => void runBulk('monitor')}>Monitor</button>
            <button className="pill pill-glass pill-sm" disabled={!picked.size || bulkBusy} onClick={() => void runBulk('unmonitor')}>Unmonitor</button>
            <button className="pill pill-glass pill-sm" disabled={!picked.size || bulkBusy} onClick={() => void runBulk('search')}>Search now</button>
            {targets && targets.length > 0 && (
              <span className="inline-form">
                <select aria-label="Bulk quality target" value={bulkTarget} onChange={(e) => setBulkTarget(e.target.value)}>
                  <option value="">Quality target…</option>{targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
                {bulkTarget && <button className="pill pill-white pill-sm" disabled={!picked.size || bulkBusy} onClick={() => void runBulk('set-target', { targetId: bulkTarget })}>Apply</button>}
              </span>
            )}
            {roots && roots.length > 0 && (
              <span className="inline-form">
                <select aria-label="Bulk root folder" value={bulkRoot} onChange={(e) => setBulkRoot(e.target.value)}>
                  <option value="">Root folder…</option>{roots.map((r) => <option key={r.id} value={r.id}>{r.path}</option>)}
                </select>
                {bulkRoot && <button className="pill pill-white pill-sm" disabled={!picked.size || bulkBusy} onClick={() => void runBulk('set-root', { rootFolderId: bulkRoot })}>Move</button>}
              </span>
            )}
            <span className="inline-form">
              <input aria-label="Bulk tag" placeholder="Tag (e.g. vinyl)" value={bulkTag} onChange={(e) => setBulkTag(e.target.value)} />
              {bulkTag.trim() && (
                <>
                  <button className="pill pill-white pill-sm" disabled={!picked.size || bulkBusy} onClick={() => { const t = bulkTag.trim(); setBulkTag(''); void runBulk('add-tag', { tag: t }); }}>+ Tag</button>
                  <button className="pill pill-glass pill-sm" disabled={!picked.size || bulkBusy} onClick={() => { const t = bulkTag.trim(); setBulkTag(''); void runBulk('remove-tag', { tag: t }); }}>− Tag</button>
                </>
              )}
            </span>
          </div>
        </div>
      )}

      {!current ? (
        activeError ? (
          <div className="empty-card" role="alert">
            <LogoMark size={30} />
            <p className="empty">Couldn’t load {noun}s: {activeError}</p>
            <button className="pill pill-glass" onClick={() => setRetryTick((n) => n + 1)}>Retry</button>
          </div>
        ) : (
          <div className="grid grid-square grid-skeleton" aria-busy="true" aria-label="Loading music">
            {Array.from({ length: 12 }, (_, i) => <div key={i} className="skeleton-card"><div className="skeleton-poster" /><div className="skeleton-line" /><div className="skeleton-line short" /></div>)}
          </div>
        )
      ) : entries.length === 0 ? (
        <div className="empty-card">
          <LogoMark size={30} />
          <p className="empty">{filtered ? 'Nothing matches these filters. Clear them to see everything.' : kind === 'track' ? 'No individual songs in your library yet. Search for any song above, or pick individual tracks from any album page.' : `No ${noun}s in your library yet. Explore the Discover tab, find one above, or import your music folder.`}</p>
          {!filtered && admin && kind !== 'track' && <a className="pill pill-brand" href="#/library-import?kind=music">Import existing music from disk</a>}
        </div>
      ) : view === 'list' ? (
        <div className="lib-table-wrap">
          <table className="lib-table">
            <thead>
              <tr>
                {selecting && <th className="col-check" />}
                <th style={{ width: 38 }} aria-label="Play" />
                {th('title', kind === 'track' ? 'Song' : kind === 'album' ? 'Album' : 'Artist', 'col-title')}
                {(kind === 'album' || kind === 'track') && <th className="col-extra">Artist</th>}
                {kind === 'track' && <th className="col-extra">Album</th>}
                {th('year', 'Year', 'col-year')}
                <th className="col-status">Status</th>
                <th className="col-extra">{kind === 'track' ? 'Length' : kind === 'album' ? 'Tracks' : 'Albums'}</th>
                {th('size', 'On disk', 'col-extra')}
                {th('added', 'Added', 'col-extra')}
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => {
                const link = e.mbid
                  ? { to: kind === 'artist' ? '/music/artist/$mbid' as const : kind === 'track' ? '/music/song/$mbid' as const : '/music/album/$mbid' as const, params: { mbid: e.mbid } }
                  : { to: '/work/$id' as const, params: { id: e.id } };
                return (
                  <tr key={e.id}>
                    {selecting && <td className="col-check"><input type="checkbox" aria-label={`Select ${e.title}`} checked={picked.has(e.id)} onChange={() => togglePick(e.id)} /></td>}
                    <td style={{ width: 38 }}>
                      {e.status === 'available' && (
                        <button
                          type="button"
                          className="queue-icon-btn"
                          aria-label={`Play ${e.title}`}
                          title={`Play ${e.title}`}
                          onClick={() => void playAlbumByWorkId(e.id)}
                        >
                          ▶
                        </button>
                      )}
                    </td>
                    <td className="col-title"><Link {...link}>{e.title}</Link></td>
                    {(kind === 'album' || kind === 'track') && <td className="muted col-extra">{e.artistName ?? ''}</td>}
                    {kind === 'track' && (
                      <td className="muted col-extra">
                        {e.albumTitle && e.albumMbid
                          ? <Link to="/music/album/$mbid" params={{ mbid: e.albumMbid }}>{e.albumTitle}</Link>
                          : (e.albumTitle ?? '')}
                      </td>
                    )}
                    <td className="col-year">{e.year ?? ''}</td>
                    <td className="col-status">
                      <span className="status-inline">
                        <span className={`s-${e.status}`}>{STATUS_LABEL[e.status]}</span>
                        {e.status === 'available' && e.audioFormat && <span className="tag tag-res">{e.audioFormat}</span>}
                      </span>
                    </td>
                    <td className="col-extra">{kind === 'track' ? fmtDuration(e.lengthMs) : kind === 'album' ? (e.tracks ? `${e.tracks.have} of ${e.tracks.total}` : '') : (e.albums ? `${e.albums.have} of ${e.albums.total}` : '')}</td>
                    <td className="col-extra">{e.sizeOnDisk ? bytes(e.sizeOnDisk) : ''}</td>
                    <td className="col-extra">{new Date(e.addedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="grid grid-square">
          {entries.map((e) => {
            const sub = kind === 'track'
              ? [e.artistName, e.albumTitle, fmtDuration(e.lengthMs)].filter(Boolean).join(' · ')
              : kind === 'album'
                ? [e.artistName, e.year, e.tracks?.total ? `${e.tracks.have}/${e.tracks.total} tracks` : null].filter(Boolean).join(' · ')
                : [e.albums?.total ? `${e.albums.have} of ${e.albums.total} albums` : null, e.year].filter(Boolean).join(' · ');
            const canQuickPlay = !selecting && e.status === 'available';
            const card = e.mbid ? (
              <MusicCardTile
                item={{
                  kind,
                  mbid: e.mbid,
                  title: e.title,
                  artistName: e.artistName,
                  albumTitle: e.albumTitle,
                  albumMbid: e.albumMbid,
                  lengthMs: e.lengthMs,
                  year: e.year,
                  coverUrl: e.posterPath,
                  inLibrary: true,
                  workId: e.id,
                  status: e.status,
                  audioFormat: e.audioFormat,
                }}
                sub={sub}
                onPlay={canQuickPlay ? () => void playAlbumByWorkId(e.id) : undefined}
              />
            ) : (
              <div className="music-card-wrap">
                <Link to="/work/$id" params={{ id: e.id }} className="card poster-card square">
                  <div className="card-frame">
                    <Art item={entryToItem(e)} kind="poster" />
                    <Badge status={e.status} resolution={e.audioFormat} compact />
                  </div>
                  <span className="card-title">{e.title}</span>
                  <span className="card-sub">{sub}</span>
                </Link>
                {canQuickPlay && (
                  <button
                    type="button"
                    className="music-card-play"
                    aria-label={`Play ${e.title}`}
                    title={`Play ${e.title}`}
                    onClick={() => void playAlbumByWorkId(e.id)}
                  >
                    ▶
                  </button>
                )}
              </div>
            );
            return selecting ? (
              <div key={e.id} style={{ position: 'relative' }}>
                <input type="checkbox" aria-label={`Select ${e.title}`} checked={picked.has(e.id)} onChange={() => togglePick(e.id)} style={{ position: 'absolute', top: 10, left: 10, zIndex: 4, width: 20, height: 20, cursor: 'pointer' }} />
                <div onClick={(ev) => { ev.preventDefault(); togglePick(e.id); }} style={{ outline: picked.has(e.id) ? '2px solid var(--brand-cyan)' : undefined, borderRadius: 'var(--radius)', cursor: 'pointer' }}>
                  {card}
                </div>
              </div>
            ) : <div key={e.id}>{card}</div>;
          })}
        </div>
      )}

      {current && entries.length < total && (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: '1.5rem' }}>
          <button className="pill pill-glass" disabled={current.loading} onClick={() => void more()}>{current.loading ? 'Loading…' : `Load more (${entries.length} of ${total})`}</button>
        </div>
      )}
    </section>
  );
}

// ---------- Rich Artist Hero Page (/music/artist/$mbid) ----------
type ArtistAlbumRow = {
  mbid: string; title: string; year: number | null; releaseDate: string | null; primaryType: string | null; secondaryTypes: string[];
  disambiguation: string; coverUrl: string; inLibrary: boolean; workId: string | null; monitored: boolean;
  tracks: number; have: number; files: number; audioFormat: string | null; status: Status;
};
type ArtistDetail = {
  mbid: string; name: string; sortName: string; type: string | null; country: string | null; area: string | null;
  disambiguation: string; begin: string | null; end: string | null; genres: string[]; rating: number | null; ratingVotes: number;
  overview: string | null; image: string | null; clearLogo?: string | null; backdrop: string | null; links: { label: string; url: string }[];
  library: {
    workId: string; status: Status; monitored: boolean; monitorAlbums: 'all' | 'future' | 'latest' | 'missing' | 'none';
    sizeOnDisk: number; albums: { have: number; total: number } | null; tags: string[];
    play: { server: string; kind: string; url: string }[];
  } | null;
  topTracks?: MusicCardData[];
  discography: { albums: ArtistAlbumRow[]; eps: ArtistAlbumRow[]; singles: ArtistAlbumRow[]; other: ArtistAlbumRow[] };
  similar: MusicCardData[];
};

export function MusicArtistPage() {
  const { mbid } = useParams({ from: '/music/artist/$mbid' });
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, error, reload } = useApi<ArtistDetail>(`/music/artist/${mbid}`, ['activity']);
  const [discoTab, setDiscoTab] = useState<'albums' | 'eps' | 'singles' | 'other' | 'all'>('albums');
  const [moreBio, setMoreBio] = useState(false);
  const [busy, setBusy] = useState(false);
  const [albumBusy, setAlbumBusy] = useState<string>();
  const [trackBusy, setTrackBusy] = useState<string>();

  if (error) return <div className="page"><h1 className="page-title">Artist not found</h1><p className="empty">{error}</p></div>;
  if (!data) return <div className="hero hero-loading" aria-busy="true" />;

  const lib = data.library;
  const heroItem: Item = {
    id: `artist-${data.mbid}`, mbid: data.mbid, workId: lib?.workId, type: 'music', kind: 'artist', title: data.name,
    overview: data.overview ?? '', poster: data.image ? img(data.image) : undefined, backdrop: data.backdrop ? img(data.backdrop) : undefined,
    status: lib?.status ?? 'none',
  };

  const addOrRequest = async () => {
    setBusy(true);
    try {
      if (admin) {
        await api('/music/artists', { json: { mbid: data.mbid } });
        toast(`Added ${data.name} with their studio albums.`);
      } else {
        const r = await api<{ status: string }>('/requests/music', { json: { type: 'artist', mbid: data.mbid, title: data.name } });
        toast(r.status === 'pending' ? `Asked for ${data.name}. You’ll hear when it’s approved.` : `Added ${data.name} to the library.`);
      }
      void reloadLibrary();
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };

  const removeArtist = async () => {
    if (!lib || !confirm(`Remove ${data.name} from your library? Files on disk are kept.`)) return;
    setBusy(true);
    try {
      await api(`/library/${lib.workId}`, { method: 'DELETE' });
      toast(`Removed ${data.name} from your library.`);
      void reloadLibrary();
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };

  const setStrategy = async (monitorAlbums: 'all' | 'future' | 'latest' | 'missing' | 'none') => {
    if (!lib) return;
    try {
      const r = await api<{ albumsUpdated: number }>(`/music/artists/${lib.workId}/monitor`, { method: 'PATCH', json: { monitorAlbums, applyToExisting: true } });
      toast(`Monitoring set to “${monitorAlbums}” (${r.albumsUpdated} albums updated).`);
      reload();
    } catch (e) { toast((e as Error).message); }
  };

  const searchMissing = async () => {
    if (!lib) return;
    setBusy(true);
    try {
      const r = await api<{ queued: number }>(`/music/artists/${lib.workId}/search-missing`, { method: 'POST' });
      toast(r.queued ? `Searching for ${r.queued} missing ${r.queued === 1 ? 'album' : 'albums'}.` : 'All monitored albums already have files.');
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };

  const refreshDisco = async () => {
    if (!lib) return;
    setBusy(true);
    try {
      await api(`/music/artists/${lib.workId}/refresh`, { method: 'POST' });
      toast(`Refreshed ${data.name} from MusicBrainz.`);
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };

  const quickAlbumAction = async (a: ArtistAlbumRow) => {
    setAlbumBusy(a.mbid);
    try {
      if (a.workId && admin) {
        await api(`/works/${a.workId}`, { method: 'PATCH', json: { monitored: !a.monitored } });
        toast(a.monitored ? `${a.title} won’t be downloaded.` : `Looking for ${a.title}.`);
      } else if (admin) {
        await api('/music/albums', { json: { mbid: a.mbid } });
        toast(`Added ${a.title} and started searching.`);
      } else {
        const r = await api<{ status: string }>('/requests/music', { json: { type: 'album', mbid: a.mbid, title: a.title, artistName: data.name, year: a.year } });
        toast(r.status === 'pending' ? `Asked for ${a.title}.` : `Added ${a.title}.`);
      }
      reload();
    } catch (e) { toast((e as Error).message); } finally { setAlbumBusy(undefined); }
  };

  const activeYears = data.begin ? `${data.begin.slice(0, 4)}–${data.end ? data.end.slice(0, 4) : 'present'}` : undefined;
  const metaParts = [data.type ?? 'Artist', data.area || data.country, activeYears, data.genres.slice(0, 3).join(', '), data.rating ? `★ ${data.rating.toFixed(1)}` : undefined].filter(Boolean);
  const bio = data.overview?.trim() ?? '';
  const longBio = bio.length > 420;
  const allReleases = [...data.discography.albums, ...data.discography.eps, ...data.discography.singles, ...data.discography.other];
  const shownReleases = discoTab === 'all' ? allReleases : data.discography[discoTab];

  return (
    <article className="title-page music-detail-page">
      <div className="title-bg"><Art item={heroItem} kind="backdrop" /></div>
      <div className="title-aura" aria-hidden="true"><Art item={heroItem} kind="poster" /></div>
      <div className="title-scrim" />

      <div className="title-body">
        <div className="title-poster title-poster-square"><Art item={heroItem} kind="poster" /></div>
        <div className="title-info">
          <Badge status={lib?.status ?? 'none'} />
          <HeroTitleLogo title={data.name} clearLogo={data.clearLogo} />
          <ul className="meta">{metaParts.map((p) => <li key={p}>{p}</li>)}</ul>
          {lib && <Watchers workId={lib.workId} movie={false} rate />}
          {bio && (
            <>
              <p className={`overview${longBio && !moreBio ? ' clamped' : ''}`}>{bio}</p>
              {longBio && <button className="link-btn" onClick={() => setMoreBio(!moreBio)}>{moreBio ? 'Show less' : 'Read more'}</button>}
            </>
          )}
          <div className="hero-actions">
            {lib?.play.map((l) => (
              <a key={l.url} className="pill pill-white pill-lg" href={l.url} target="_blank" rel="noreferrer">
                <Icon.play /> Play on {lib.play.length > 1 ? l.server : serverName(l.kind)}
              </a>
            ))}
            {!lib ? (
              (admin || canDo(me, 'request')) && (
                <button className="pill pill-white pill-lg" disabled={busy} onClick={() => void addOrRequest()}>
                  <Icon.plus /> {busy ? 'Working…' : admin ? 'Add artist' : canDo(me, 'auto_approve') ? 'Add artist' : 'Ask for artist'}
                </button>
              )
            ) : admin && (
              <>
                <button className="pill pill-white pill-lg" disabled={busy} onClick={() => void searchMissing()}><Icon.search /> Search missing</button>
                <button className="pill pill-glass pill-lg" disabled={busy} onClick={() => void refreshDisco()}>Refresh</button>
                <button className="pill pill-glass pill-lg" disabled={busy} onClick={() => void removeArtist()}>Remove</button>
              </>
            )}
            <button type="button" className="pill pill-glass pill-lg" onClick={() => void startMusicRadio({ artistMbid: data.mbid, artist: data.name })}>
              Start radio
            </button>
            <MusicWantlistButton kind="artist" mbid={data.mbid} title={data.name} coverUrl={data.image} />
          </div>
        </div>
      </div>

      <ArtistConcertsBand mbid={data.mbid} artistName={data.name} />

      {data.topTracks && data.topTracks.length > 0 && (
        <section className="title-band" aria-labelledby="top-songs-heading">
          <div className="band-head">
            <div className="band-title-group">
              <h2 id="top-songs-heading">Top songs</h2>
            </div>
          </div>
          <div className="tracklist-wrap">
            <ol className="tracklist">
              {data.topTracks.map((t, idx) => (
                <li key={t.mbid} className="track-row">
                  <span className="track-num">{String(idx + 1).padStart(2, '0')}</span>
                  <PreviewButton trackKey={`top-${t.mbid}`} title={t.title} artist={data.name} coverUrl={t.coverUrl} />
                  <span className="track-title">
                    <Link to="/music/song/$mbid" params={{ mbid: t.mbid }}>{t.title}</Link>
                    {t.albumTitle && <span className="muted" style={{ fontWeight: 400 }}> · {t.albumTitle}</span>}
                  </span>
                  {t.lengthMs && <span className="track-dur muted">{fmtDuration(t.lengthMs)}</span>}
                  <button
                    type="button"
                    className="queue-mini-btn"
                    title={`Add “${t.title}” to queue`}
                    aria-label={`Add ${t.title} to queue`}
                    onClick={() => addToMusicQueue({ key: `top-${t.mbid}`, title: t.title, artist: data.name, album: t.albumTitle, coverUrl: t.coverUrl, durationMs: t.lengthMs })}
                  >
                    + Queue
                  </button>
                  {t.inLibrary ? (
                    <Link to="/music/song/$mbid" params={{ mbid: t.mbid }} className={t.status === 'available' ? 's-available track-state' : 's-wanted track-state'}>
                      {t.status === 'available' ? <>{Icon.check()} Have</> : 'Wanted'}
                    </Link>
                  ) : (admin || canDo(me, 'request')) ? (
                    <button
                      className="pill pill-glass pill-sm"
                      disabled={trackBusy === t.mbid}
                      onClick={async () => {
                        setTrackBusy(t.mbid);
                        try {
                          if (admin) {
                            await api('/music/tracks', {
                              json: { mbid: t.mbid, title: t.title, artistName: data.name, artistMbid: data.mbid, albumTitle: t.albumTitle, albumMbid: t.albumMbid, lengthMs: t.lengthMs },
                            });
                            toast(`Added song “${t.title}” to your library.`);
                          } else {
                            await api('/requests/music', {
                              json: { type: 'track', mbid: t.mbid, title: t.title, artistName: data.name, albumTitle: t.albumTitle ?? undefined, albumMbid: t.albumMbid ?? undefined },
                            });
                            toast(`Asked for “${t.title}”.`);
                          }
                          void reloadLibrary();
                          reload();
                        } catch (e) { toast((e as Error).message); } finally { setTrackBusy(undefined); }
                      }}
                    >
                      {trackBusy === t.mbid ? 'Adding…' : admin ? '+ Add song' : 'Ask'}
                    </button>
                  ) : null}
                </li>
              ))}
            </ol>
          </div>
        </section>
      )}

      <section className="title-band" aria-labelledby="discography-heading">
        <div className="band-head">
          <div className="band-title-group">
            <div className="band-title-row">
              <h2 id="discography-heading">Discography</h2>
              {lib?.albums && <span className="band-meta muted">{lib.albums.have} of {lib.albums.total} albums in library{lib.sizeOnDisk > 0 ? ` · ${bytes(lib.sizeOnDisk)}` : ''}</span>}
            </div>
          </div>
          {lib && admin && (
            <label className="select-label">
              <span className="sr-only">Monitor albums</span>
              <select aria-label="Monitor albums" value={lib.monitorAlbums} onChange={(e) => void setStrategy(e.target.value as 'all' | 'future' | 'latest' | 'missing' | 'none')}>
                <option value="all">Monitor all studio albums</option>
                <option value="future">Future albums only</option>
                <option value="latest">Latest album only</option>
                <option value="missing">Missing albums only</option>
                <option value="none">Don’t monitor albums</option>
              </select>
            </label>
          )}
        </div>

        <div className="chips" role="tablist" aria-label="Release type" style={{ marginBottom: '1rem' }}>
          <button role="tab" aria-selected={discoTab === 'albums'} onClick={() => setDiscoTab('albums')}>Studio albums ({data.discography.albums.length})</button>
          {data.discography.eps.length > 0 && <button role="tab" aria-selected={discoTab === 'eps'} onClick={() => setDiscoTab('eps')}>EPs ({data.discography.eps.length})</button>}
          {data.discography.singles.length > 0 && <button role="tab" aria-selected={discoTab === 'singles'} onClick={() => setDiscoTab('singles')}>Singles ({data.discography.singles.length})</button>}
          {data.discography.other.length > 0 && <button role="tab" aria-selected={discoTab === 'other'} onClick={() => setDiscoTab('other')}>Live &amp; compilations ({data.discography.other.length})</button>}
          <button role="tab" aria-selected={discoTab === 'all'} onClick={() => setDiscoTab('all')}>All ({allReleases.length})</button>
        </div>

        {shownReleases.length === 0 ? (
          <p className="empty">No releases in this category.</p>
        ) : (
          <div className="grid grid-square">
            {shownReleases.map((a) => (
              <div key={a.mbid} className="card poster-card square">
                <Link to="/music/album/$mbid" params={{ mbid: a.mbid }} className="card-frame">
                  <img className="art" src={img(a.coverUrl)} alt="" loading="lazy" decoding="async" onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
                  <Badge status={a.status} resolution={a.audioFormat} compact />
                  {a.inLibrary && a.tracks > 0 && (
                    <span className={`badge badge-${a.have >= a.tracks ? 'available' : a.monitored ? 'wanted' : 'off'}`} style={{ position: 'absolute', bottom: 8, left: 8 }}>
                      {a.have >= a.tracks ? 'Complete' : `${a.have}/${a.tracks}`}
                    </span>
                  )}
                </Link>
                <Link to="/music/album/$mbid" params={{ mbid: a.mbid }} className="card-title">{a.title}</Link>
                <span className="card-sub">
                  {[a.year, a.secondaryTypes[0] ?? (a.primaryType !== 'Album' ? a.primaryType : null)].filter(Boolean).join(' · ')}
                  {(admin || (!a.inLibrary && canDo(me, 'request'))) && (
                    <>
                      {' · '}
                      <button className="link-btn" disabled={albumBusy === a.mbid} onClick={() => void quickAlbumAction(a)}>
                        {a.workId && admin ? (a.monitored ? 'Skip' : 'Monitor') : admin ? 'Add' : 'Request'}
                      </button>
                    </>
                  )}
                  {a.workId && admin && (
                    <>
                      {' · '}
                      <button className="link-btn" onClick={() => void triggerWorkSearch(a.workId!, a.title)}>Search</button>
                    </>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {data.similar.length > 0 && (
        <div className="shelves title-shelves">
          <Shelf title="Similar artists">
            {data.similar.map((s) => <MusicCardTile key={s.mbid} item={s} sub="Artist" />)}
          </Shelf>
        </div>
      )}

      <section className="title-section about" aria-labelledby="artist-about-title">
        <div className="band-title-group">
          <h2 id="artist-about-title">About</h2>
        </div>
        <div className="about-bento">
          <dl className="about-facts">
            {data.type && <div><dt>Type</dt><dd>{data.type}</dd></div>}
            {(data.area || data.country) && <div><dt>Origin</dt><dd>{data.area || data.country}</dd></div>}
            {activeYears && <div><dt>Active</dt><dd>{activeYears}</dd></div>}
            {data.genres.length > 0 && <div><dt>Genres</dt><dd>{data.genres.join(', ')}</dd></div>}
            {data.rating != null && <div><dt>MusicBrainz rating</dt><dd>{data.rating.toFixed(1)} / 10 ({data.ratingVotes} votes)</dd></div>}
          </dl>
          {data.links.length > 0 && (
            <div className="about-aside">
              <div className="title-links">
                <h3>Links</h3>
                <ul>{data.links.map((l) => <li key={l.label}><a className="pill pill-glass" href={l.url} target="_blank" rel="noreferrer">{l.label}</a></li>)}</ul>
              </div>
            </div>
          )}
        </div>
      </section>
    </article>
  );
}

// ---------- Rich Album Hero Page (/music/album/$mbid) ----------
type AlbumTrack = {
  id?: string; mbid?: string; disc: number; track: number; title: string; lengthMs: number | null;
  monitored: boolean; hasFile: boolean; fileId?: string | null; recordingMbid: string | null;
  trackWorkId?: string | null; trackStatus?: Status;
};
type AlbumDetail = {
  mbid: string; title: string; artistName: string; artistMbid: string | null; year: number | null; releaseDate: string | null;
  primaryType: string | null; secondaryTypes: string[]; disambiguation: string; genres: string[]; rating: number | null; ratingVotes: number;
  coverUrl: string; customCover?: boolean; overview: string | null; links: { label: string; url: string }[];
  edition: { mbid: string; title: string; date: string | null; country: string | null; format?: string | null; pinned?: boolean } | null;
  tracks: AlbumTrack[];
  library: {
    workId: string; artistWorkId: string | null; status: Status; monitored: boolean; sizeOnDisk: number;
    audioFormat: string | null;
    audioQuality?: {
      tier: 'hires' | 'lossless' | 'high' | 'standard' | 'unknown';
      label: string | null;
      detail: string | null;
      isLossless: boolean;
      upgradeEligible: boolean;
    } | null;
    tracks: { have: number; total: number } | null; tags: string[];
    play: { server: string; kind: string; url: string }[];
  } | null;
  moreByArtist: MusicCardData[];
  similarArtists: MusicCardData[];
};

export function MusicAlbumPage() {
  const { mbid } = useParams({ from: '/music/album/$mbid' });
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, error, reload } = useApi<AlbumDetail>(`/music/album/${mbid}`, ['activity', 'queue']);
  const [choosing, setChoosing] = useState(false);
  const [editionOpen, setEditionOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [trackBusy, setTrackBusy] = useState<string>();

  if (error) return <div className="page"><h1 className="page-title">Album not found</h1><p className="empty">{error}</p></div>;
  if (!data) return <div className="hero hero-loading" aria-busy="true" />;

  const lib = data.library;
  const heroItem: Item = {
    id: `album-${data.mbid}`, mbid: data.mbid, workId: lib?.workId, type: 'music', kind: 'album', title: data.title,
    artistName: data.artistName, year: data.year ?? undefined, overview: data.overview ?? '',
    poster: img(data.coverUrl), backdrop: img(data.coverUrl), status: lib?.status ?? 'none', audioFormat: lib?.audioFormat ?? undefined,
  };

  const addOrRequest = async () => {
    setBusy(true);
    try {
      if (admin) {
        await api('/music/albums', { json: { mbid: data.mbid } });
        toast(`Added ${data.title}. Muse 360 is looking for a download.`);
      } else {
        const r = await api<{ status: string }>('/requests/music', { json: { type: 'album', mbid: data.mbid, title: data.title, artistName: data.artistName, year: data.year } });
        toast(r.status === 'pending' ? `Asked for ${data.title}. You’ll hear when it’s approved.` : `Added ${data.title}.`);
      }
      void reloadLibrary();
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };

  const removeAlbum = async () => {
    if (!lib || !confirm(`Remove ${data.title} from your library? Files on disk are kept.`)) return;
    setBusy(true);
    try {
      await api(`/library/${lib.workId}`, { method: 'DELETE' });
      toast(`Removed ${data.title} from your library.`);
      void reloadLibrary();
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };

  const requestLosslessUpgrade = async () => {
    if (!lib) return;
    setBusy(true);
    try {
      const r = await api<{ mode: 'searching' | 'requested'; targetName?: string | null; alreadyRequested?: boolean }>(
        `/music/albums/${lib.workId}/upgrade-lossless`,
        { method: 'POST' },
      );
      toast(
        r.mode === 'searching'
          ? (r.targetName ? `Searching for a lossless copy using ${r.targetName}.` : `Searching for a lossless copy of ${data.title}.`)
          : r.alreadyRequested
            ? `A lossless upgrade for ${data.title} is already pending.`
            : `Requested a lossless (FLAC) upgrade for ${data.title}.`,
      );
      reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  };

  const toggleTrackMonitor = async (t: AlbumTrack) => {
    if (!t.id) return;
    await api(`/units/${t.id}`, { method: 'PATCH', json: { monitored: !t.monitored } }).catch((e: Error) => toast(e.message));
    reload();
  };

  const addOrRequestTrack = async (t: AlbumTrack) => {
    if (!t.recordingMbid) return;
    setTrackBusy(t.recordingMbid);
    try {
      if (admin) {
        await api('/music/tracks', {
          json: {
            mbid: t.recordingMbid,
            title: t.title,
            artistName: data.artistName,
            artistMbid: data.artistMbid,
            albumTitle: data.title,
            albumMbid: data.mbid,
            year: data.year,
            lengthMs: t.lengthMs,
          },
        });
        toast(`Added song “${t.title}” to your library.`);
      } else {
        const r = await api<{ status: string }>('/requests/music', {
          json: {
            type: 'track',
            mbid: t.recordingMbid,
            title: t.title,
            artistName: data.artistName,
            albumTitle: data.title,
            albumMbid: data.mbid,
            year: data.year,
          },
        });
        toast(r.status === 'pending' ? `Asked for “${t.title}”. You’ll hear when it’s approved.` : `Added “${t.title}”.`);
      }
      void reloadLibrary();
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setTrackBusy(undefined);
    }
  };

  const discs = [...Map.groupBy(data.tracks, (t) => t.disc || 1).entries()].sort((a, b) => a[0] - b[0]);
  const albumPlayQueue: PlayableTrack[] = data.tracks
    .filter((t) => Boolean(t.fileId))
    .map((t) => ({
      key: `alb-${data.mbid}-${t.disc || 1}-${t.track}`,
      title: t.title,
      artist: data.artistName,
      album: data.title,
      coverUrl: data.coverUrl,
      fileId: t.fileId,
      durationMs: t.lengthMs,
    }));
  const totalLen = fmtTotalDuration(data.tracks.map((t) => t.lengthMs));
  const metaParts = [
    data.primaryType ?? 'Album',
    data.year && String(data.year),
    data.tracks.length ? `${data.tracks.length} tracks` : undefined,
    totalLen,
    data.genres.slice(0, 2).join(', '),
    data.rating ? `★ ${data.rating.toFixed(1)}` : undefined,
  ].filter(Boolean);

  return (
    <article className="title-page music-detail-page">
      <div className="title-bg"><Art item={heroItem} kind="backdrop" /></div>
      <div className="title-aura" aria-hidden="true"><Art item={heroItem} kind="poster" /></div>
      <div className="title-scrim" />

      <div className="title-body">
        <div className="title-poster title-poster-square"><Art item={heroItem} kind="poster" /></div>
        <div className="title-info">
          <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
            <Badge status={lib?.status ?? 'none'} resolution={lib?.audioQuality?.label ? undefined : lib?.audioFormat} />
            {lib?.audioQuality?.label && (
              <span
                className={`tag ${lib.audioQuality.tier === 'hires' ? 'tag-hires' : lib.audioQuality.tier === 'lossless' ? 'tag-lossless' : 'tag-res'}`}
                title={lib.audioQuality.detail ?? undefined}
              >
                {lib.audioQuality.label}
              </span>
            )}
          </div>
          <h1>{data.title}</h1>
          <p className="album-byline">
            by {data.artistMbid ? <Link to="/music/artist/$mbid" params={{ mbid: data.artistMbid }}>{data.artistName}</Link> : data.artistName}
          </p>
          <ul className="meta">{metaParts.map((p) => <li key={p}>{p}</li>)}</ul>
          {lib && <Watchers workId={lib.workId} movie={false} rate />}
          {data.overview && <p className="overview">{data.overview}</p>}
          <div className="hero-actions">
            {(albumPlayQueue.length > 0 || lib?.status === 'available') && (
              <>
                <button
                  className="pill pill-white pill-lg"
                  onClick={() => {
                    if (albumPlayQueue.length > 0) void playMusicQueue(albumPlayQueue, 0);
                    else if (lib?.workId) void playAlbumByWorkId(lib.workId);
                  }}
                >
                  <Icon.play /> Play album
                </button>
                {lib?.workId && (
                  <OfflinePinButton
                    kind="album"
                    id={lib.workId}
                    mbid={data.mbid}
                    bundleKey={`album:${data.mbid}`}
                    size="lg"
                  />
                )}
              </>
            )}
            {lib?.play.map((l) => (
              <a key={l.url} className={`pill ${(albumPlayQueue.length > 0 || lib.status === 'available') ? 'pill-glass' : 'pill-white'} pill-lg`} href={l.url} target="_blank" rel="noreferrer">
                <Icon.play /> Play on {lib.play.length > 1 ? l.server : serverName(l.kind)}
              </a>
            ))}
            {!lib ? (
              <>
                {(admin || canDo(me, 'request')) && (
                  <button className="pill pill-white pill-lg" disabled={busy} onClick={() => void addOrRequest()}>
                    <Icon.plus /> {busy ? 'Working…' : admin ? 'Add album' : canDo(me, 'auto_approve') ? 'Add album' : 'Ask for album'}
                  </button>
                )}
                {admin && (
                  <button className="pill pill-glass pill-lg" onClick={() => setChoosing(true)}>
                    <Icon.search /> Interactive search
                  </button>
                )}
              </>
            ) : admin ? (
              <>
                <button className={`pill ${albumPlayQueue.length > 0 ? 'pill-glass' : 'pill-white'} pill-lg`} onClick={() => void triggerWorkSearch(lib.workId, data.title)}><Icon.search /> Search now</button>
                {lib.audioQuality?.upgradeEligible && (
                  <button className="pill pill-glass pill-lg" disabled={busy} onClick={() => void requestLosslessUpgrade()}>
                    Upgrade to lossless
                  </button>
                )}
                <button className="pill pill-glass pill-lg" onClick={() => setChoosing(true)}>Interactive search</button>
                <button className="pill pill-glass pill-lg" onClick={() => setEditionOpen(true)}>Editions &amp; cover</button>
                <button className="pill pill-glass pill-lg" disabled={busy} onClick={() => void removeAlbum()}>Remove</button>
              </>
            ) : lib.audioQuality?.upgradeEligible && canDo(me, 'request') ? (
              <button className="pill pill-glass pill-lg" disabled={busy} onClick={() => void requestLosslessUpgrade()}>
                Request lossless upgrade
              </button>
            ) : null}
            <button type="button" className="pill pill-glass pill-lg" onClick={() => void startMusicRadio({ artistMbid: data.artistMbid, artist: data.artistName, title: data.title })}>
              Start radio
            </button>
            <MusicWantlistButton kind="album" mbid={data.mbid} title={data.title} artistName={data.artistName} year={data.year} coverUrl={data.coverUrl} />
          </div>
        </div>
      </div>

      {choosing && (
        <ReleaseSearch
          workId={lib?.workId}
          preview={!lib ? {
            type: 'album',
            mbid: data.mbid,
            title: data.title,
            artist: data.artistName ?? null,
            year: data.year ?? null,
          } : undefined}
          label={`${data.artistName} – ${data.title}`}
          onClose={() => { setChoosing(false); reload(); }}
        />
      )}
      {editionOpen && lib && <EditionPicker workId={lib.workId} onClose={() => { setEditionOpen(false); reload(); }} />}

      {!lib && (
        <CompleteAlbumBanner
          albumMbid={data.mbid}
          albumTitle={data.title}
          songCount={data.tracks.filter((t) => Boolean(t.trackWorkId)).length}
          onDone={reload}
        />
      )}

      {data.tracks.length > 0 && (
        <section className="title-band" aria-labelledby="tracklist-heading">
          <div className="band-head">
            <div className="band-title-group">
              <div className="band-title-row">
                <h2 id="tracklist-heading">Tracklist</h2>
                {lib?.tracks && lib.tracks.total > 0 && (
                  <span className="band-meta muted">{lib.tracks.have} of {lib.tracks.total} tracks on disk{lib.sizeOnDisk > 0 ? ` · ${bytes(lib.sizeOnDisk)}` : ''}</span>
                )}
              </div>
              {lib?.tracks && lib.tracks.total > 0 && (
                <div className="meter band-meter"><span style={{ width: `${(100 * lib.tracks.have) / lib.tracks.total}%` }} /></div>
              )}
            </div>
            {data.edition && (
              <span className="muted" style={{ fontSize: 13 }}>
                Edition: {data.edition.title}{data.edition.country ? ` (${data.edition.country}` : ''}{data.edition.date ? `${data.edition.country ? ', ' : ' ('}${data.edition.date.slice(0, 4)}` : ''}{data.edition.country || data.edition.date ? ')' : ''}
              </span>
            )}
          </div>

          <div className="tracklist-wrap">
            {discs.map(([discNum, discTracks]) => (
              <div key={discNum} className="tracklist-disc">
                {discs.length > 1 && <h3 className="tracklist-disc-head">Disc {discNum}</h3>}
                <ol className="tracklist">
                  {discTracks.map((t) => (
                    <li key={t.id ?? t.mbid ?? `${discNum}-${t.track}`} className="track-row">
                      <span className="track-num">{String(t.track).padStart(2, '0')}</span>
                      <PreviewButton
                        trackKey={`alb-${data.mbid}-${discNum}-${t.track}`}
                        title={t.title}
                        artist={data.artistName}
                        album={data.title}
                        coverUrl={data.coverUrl}
                        fileId={t.fileId}
                        durationMs={t.lengthMs}
                        queue={t.fileId && albumPlayQueue.length > 1 ? albumPlayQueue : undefined}
                      />
                      <span className="track-title">
                        {t.recordingMbid ? <Link to="/music/song/$mbid" params={{ mbid: t.recordingMbid }}>{t.title}</Link> : t.title}
                      </span>
                      <span className="track-dur muted">{fmtDuration(t.lengthMs)}</span>
                      <button
                        type="button"
                        className="queue-mini-btn"
                        title={`Add “${t.title}” to queue`}
                        aria-label={`Add ${t.title} to queue`}
                        onClick={() => addToMusicQueue({
                          key: `alb-${data.mbid}-${discNum}-${t.track}`,
                          title: t.title,
                          artist: data.artistName,
                          album: data.title,
                          coverUrl: data.coverUrl,
                          fileId: t.fileId,
                          durationMs: t.lengthMs,
                        })}
                      >
                        + Queue
                      </button>
                      <AddToPlaylistButton
                        track={{
                          workId: t.trackWorkId ?? lib?.workId ?? null,
                          fileId: t.fileId,
                          mbid: t.recordingMbid,
                          albumMbid: data.mbid,
                          title: t.title,
                          artistName: data.artistName,
                          albumTitle: data.title,
                          coverUrl: data.coverUrl,
                          durationMs: t.lengthMs,
                        }}
                      />
                      {t.hasFile ? (
                        <span className="s-available track-state">{Icon.check()} Have</span>
                      ) : t.trackWorkId && t.recordingMbid ? (
                        <Link to="/music/song/$mbid" params={{ mbid: t.recordingMbid }} className={t.trackStatus === 'wanted' ? 's-wanted track-state' : 'muted track-state'}>
                          {t.trackStatus === 'wanted' ? 'Song wanted' : 'In library'}
                        </Link>
                      ) : lib ? (
                        <span className={t.monitored ? 's-wanted track-state' : 'muted track-state'}>
                          {t.monitored ? 'Missing' : 'Skipped'}
                        </span>
                      ) : null}
                      {!t.hasFile && !t.trackWorkId && t.recordingMbid && (admin || canDo(me, 'request')) && (
                        <button
                          className="pill pill-glass pill-sm"
                          disabled={trackBusy === t.recordingMbid}
                          onClick={() => void addOrRequestTrack(t)}
                          title={admin ? `Add “${t.title}” as an individual song` : `Ask for “${t.title}”`}
                        >
                          {trackBusy === t.recordingMbid ? 'Adding…' : admin ? '+ Add song' : canDo(me, 'auto_approve') ? '+ Add song' : 'Ask'}
                        </button>
                      )}
                      {lib && admin && t.id && (
                        <input type="checkbox" aria-label={`Monitor track ${t.track}`} checked={t.monitored} onChange={() => void toggleTrackMonitor(t)} />
                      )}
                    </li>
                  ))}
                </ol>
              </div>
            ))}
          </div>
        </section>
      )}

      {lib && <WorkPanel workId={lib.workId} />}

      {data.moreByArtist.length > 0 && (
        <div className="shelves title-shelves">
          <Shelf title={`More from ${data.artistName}`} more={data.artistMbid ? { to: `/music/artist/${data.artistMbid}`, label: 'All releases' } : undefined}>
            {data.moreByArtist.map((a) => <MusicCardTile key={a.mbid} item={a} sub={[a.year, a.primaryType !== 'Album' ? a.primaryType : null].filter(Boolean).join(' · ')} />)}
          </Shelf>
        </div>
      )}

      {data.similarArtists.length > 0 && (
        <div className="shelves title-shelves">
          <Shelf title="Fans also like">
            {data.similarArtists.map((a) => <MusicCardTile key={a.mbid} item={a} sub="Artist" />)}
          </Shelf>
        </div>
      )}

      <section className="title-section about" aria-labelledby="album-about-title">
        <div className="band-title-group">
          <h2 id="album-about-title">About</h2>
        </div>
        <div className="about-bento">
          <dl className="about-facts">
            <div><dt>Artist</dt><dd>{data.artistMbid ? <Link to="/music/artist/$mbid" params={{ mbid: data.artistMbid }}>{data.artistName}</Link> : data.artistName}</dd></div>
            {data.releaseDate && <div><dt>Released</dt><dd>{data.releaseDate}</dd></div>}
            {data.primaryType && <div><dt>Type</dt><dd>{[data.primaryType, ...data.secondaryTypes].join(' · ')}</dd></div>}
            {data.genres.length > 0 && <div><dt>Genres</dt><dd>{data.genres.join(', ')}</dd></div>}
            {data.rating != null && <div><dt>MusicBrainz rating</dt><dd>{data.rating.toFixed(1)} / 10 ({data.ratingVotes} votes)</dd></div>}
          </dl>
          {data.links.length > 0 && (
            <div className="about-aside">
              <div className="title-links">
                <h3>Links</h3>
                <ul>{data.links.map((l) => <li key={l.label}><a className="pill pill-glass" href={l.url} target="_blank" rel="noreferrer">{l.label}</a></li>)}</ul>
              </div>
            </div>
          )}
        </div>
      </section>
    </article>
  );
}

// ---------- Rich Individual Song Hero Page (/music/song/$mbid) ----------
type SongDetail = {
  mbid: string;
  title: string;
  artistName: string;
  artistMbid: string | null;
  albumTitle: string | null;
  albumMbid: string | null;
  year: number | null;
  releaseDate: string | null;
  lengthMs: number | null;
  disambiguation: string;
  genres: string[];
  rating: number | null;
  ratingVotes: number;
  coverUrl: string | null;
  streamFileId?: string | null;
  links: { label: string; url: string }[];
  credits?: { role: string; artistName: string; artistMbid: string }[];
  appearsOn: { mbid: string; title: string; date: string | null; primaryType: string | null; coverUrl: string }[];
  library: {
    workId: string | null;
    albumWorkId: string | null;
    albumTitle?: string | null;
    status: Status;
    monitored: boolean;
    sizeOnDisk: number;
    audioFormat: string | null;
    audioQuality?: {
      tier: 'hires' | 'lossless' | 'high' | 'standard' | 'unknown';
      label: string | null;
      detail: string | null;
      isLossless: boolean;
      upgradeEligible: boolean;
    } | null;
    tags: string[];
    play: { server: string; kind: string; url: string }[];
  } | null;
  moreByArtist: MusicCardData[];
};

export function MusicSongPage() {
  const { mbid } = useParams({ from: '/music/song/$mbid' });
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, error, reload } = useApi<SongDetail>(`/music/track/${mbid}`, ['activity', 'queue']);
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);

  if (error) return <div className="page"><h1 className="page-title">Song not found</h1><p className="empty">{error}</p></div>;
  if (!data) return <div className="hero hero-loading" aria-busy="true" />;

  const lib = data.library;
  const standaloneWorkId = lib?.workId ?? null;
  const heroItem: Item = {
    id: `track-${data.mbid}`,
    mbid: data.mbid,
    workId: standaloneWorkId ?? undefined,
    type: 'music',
    kind: 'track',
    title: data.title,
    artistName: data.artistName,
    albumTitle: data.albumTitle ?? undefined,
    albumMbid: data.albumMbid ?? undefined,
    lengthMs: data.lengthMs ?? undefined,
    year: data.year ?? undefined,
    overview: '',
    poster: data.coverUrl ? img(data.coverUrl) : undefined,
    backdrop: data.coverUrl ? img(data.coverUrl) : undefined,
    status: lib?.status ?? 'none',
    audioFormat: lib?.audioFormat ?? undefined,
  };

  const addOrRequest = async () => {
    setBusy(true);
    try {
      if (admin) {
        await api('/music/tracks', {
          json: {
            mbid: data.mbid,
            title: data.title,
            artistName: data.artistName,
            artistMbid: data.artistMbid,
            albumTitle: data.albumTitle,
            albumMbid: data.albumMbid,
            year: data.year,
            lengthMs: data.lengthMs,
          },
        });
        toast(`Added song “${data.title}”. Muse 360 is looking for a download.`);
      } else {
        const r = await api<{ status: string }>('/requests/music', {
          json: {
            type: 'track',
            mbid: data.mbid,
            title: data.title,
            artistName: data.artistName,
            albumTitle: data.albumTitle ?? undefined,
            albumMbid: data.albumMbid ?? undefined,
            year: data.year,
          },
        });
        toast(r.status === 'pending' ? `Asked for “${data.title}”. You’ll hear when it’s approved.` : `Added “${data.title}”.`);
      }
      void reloadLibrary();
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const removeSong = async () => {
    if (!standaloneWorkId || !confirm(`Remove song “${data.title}” from your library? Files on disk are kept.`)) return;
    setBusy(true);
    try {
      await api(`/library/${standaloneWorkId}`, { method: 'DELETE' });
      toast(`Removed “${data.title}” from your library.`);
      void reloadLibrary();
      reload();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const metaParts = [
    'Song',
    fmtDuration(data.lengthMs) || undefined,
    data.year && String(data.year),
    data.genres.slice(0, 2).join(', '),
    data.rating ? `★ ${data.rating.toFixed(1)}` : undefined,
  ].filter(Boolean);

  return (
    <article className="title-page music-detail-page">
      <div className="title-bg"><Art item={heroItem} kind="backdrop" /></div>
      <div className="title-aura" aria-hidden="true"><Art item={heroItem} kind="poster" /></div>
      <div className="title-scrim" />

      <div className="title-body">
        <div className="title-poster title-poster-square"><Art item={heroItem} kind="poster" /></div>
        <div className="title-info">
          <div className="toolbar" style={{ gap: 8, flexWrap: 'wrap' }}>
            <Badge status={lib?.status ?? 'none'} resolution={lib?.audioQuality?.label ? undefined : lib?.audioFormat} />
            {lib?.audioQuality?.label && (
              <span
                className={`tag ${lib.audioQuality.tier === 'hires' ? 'tag-hires' : lib.audioQuality.tier === 'lossless' ? 'tag-lossless' : 'tag-res'}`}
                title={lib.audioQuality.detail ?? undefined}
              >
                {lib.audioQuality.label}
              </span>
            )}
          </div>
          <h1>{data.title}</h1>
          <p className="album-byline">
            by {data.artistMbid ? <Link to="/music/artist/$mbid" params={{ mbid: data.artistMbid }}>{data.artistName}</Link> : data.artistName}
            {data.albumTitle && (
              <>
                {' · from '}
                {data.albumMbid ? <Link to="/music/album/$mbid" params={{ mbid: data.albumMbid }}>{data.albumTitle}</Link> : data.albumTitle}
              </>
            )}
          </p>
          <ul className="meta">{metaParts.map((p) => <li key={p}>{p}</li>)}</ul>
          {!standaloneWorkId && lib?.albumWorkId && (
            <p className="muted" style={{ marginTop: '0.25rem' }}>
              Included on your album{' '}
              <Link to="/work/$id" params={{ id: lib.albumWorkId }}>{lib.albumTitle ?? data.albumTitle ?? 'in library'}</Link>
            </p>
          )}
          <div className="hero-actions">
            {lib?.play.map((l) => (
              <a key={l.url} className="pill pill-white pill-lg" href={l.url} target="_blank" rel="noreferrer">
                <Icon.play /> Play on {lib.play.length > 1 ? l.server : serverName(l.kind)}
              </a>
            ))}
            {!lib ? (
              <>
                {(admin || canDo(me, 'request')) && (
                  <button className="pill pill-white pill-lg" disabled={busy} onClick={() => void addOrRequest()}>
                    <Icon.plus /> {busy ? 'Working…' : admin ? 'Add song' : canDo(me, 'auto_approve') ? 'Add song' : 'Ask for song'}
                  </button>
                )}
                {admin && (
                  <button className="pill pill-glass pill-lg" onClick={() => setChoosing(true)}>
                    <Icon.search /> Interactive search
                  </button>
                )}
              </>
            ) : standaloneWorkId && admin ? (
              <>
                <button className="pill pill-white pill-lg" onClick={() => void triggerWorkSearch(standaloneWorkId, data.title)}><Icon.search /> Search now</button>
                <button className="pill pill-glass pill-lg" onClick={() => setChoosing(true)}>Interactive search</button>
                <button className="pill pill-glass pill-lg" disabled={busy} onClick={() => void removeSong()}>Remove</button>
              </>
            ) : admin ? (
              <button className="pill pill-glass pill-lg" onClick={() => setChoosing(true)}>
                <Icon.search /> Interactive search
              </button>
            ) : null}
            <PreviewButton
              trackKey={`song-${data.mbid}`}
              title={data.title}
              artist={data.artistName}
              album={data.albumTitle}
              coverUrl={data.coverUrl}
              fileId={data.streamFileId}
              durationMs={data.lengthMs}
              label={data.streamFileId ? 'Play track' : 'Preview 30s'}
            />
            <button
              type="button"
              className="pill pill-glass pill-lg"
              onClick={() => playNextInQueue({
                key: `song-${data.mbid}`,
                title: data.title,
                artist: data.artistName,
                album: data.albumTitle,
                coverUrl: data.coverUrl,
                fileId: data.streamFileId,
                durationMs: data.lengthMs,
              })}
            >
              Play next
            </button>
            <button
              type="button"
              className="pill pill-glass pill-lg"
              onClick={() => void startMusicRadio({ artistMbid: data.artistMbid, artist: data.artistName, title: data.title })}
            >
              Start radio
            </button>
            <AddToPlaylistButton
              compact={false}
              track={{
                workId: standaloneWorkId ?? lib?.albumWorkId ?? null,
                fileId: data.streamFileId,
                mbid: data.mbid,
                albumMbid: data.albumMbid,
                title: data.title,
                artistName: data.artistName,
                albumTitle: data.albumTitle,
                coverUrl: data.coverUrl,
                durationMs: data.lengthMs,
              }}
            />
            <button
              type="button"
              className="pill pill-glass pill-lg"
              onClick={() => addToMusicQueue({
                key: `song-${data.mbid}`,
                title: data.title,
                artist: data.artistName,
                album: data.albumTitle,
                coverUrl: data.coverUrl,
                fileId: data.streamFileId,
                durationMs: data.lengthMs,
              })}
            >
              + Queue
            </button>
            {data.albumMbid && (
              <Link to="/music/album/$mbid" params={{ mbid: data.albumMbid }} className="pill pill-glass pill-lg">Open album</Link>
            )}
            <MusicWantlistButton kind="track" mbid={data.mbid} title={data.title} artistName={data.artistName} year={data.year} coverUrl={data.coverUrl} />
          </div>
        </div>
      </div>

      {choosing && (
        <ReleaseSearch
          workId={standaloneWorkId ?? undefined}
          preview={!standaloneWorkId ? {
            type: 'track',
            mbid: data.mbid,
            title: data.title,
            artist: data.artistName ?? null,
            artistMbid: data.artistMbid ?? null,
            albumTitle: data.albumTitle ?? null,
            albumMbid: data.albumMbid ?? null,
            year: data.year ?? null,
            lengthMs: data.lengthMs ?? null,
          } : undefined}
          label={`${data.artistName} – ${data.title}`}
          onClose={() => { setChoosing(false); reload(); }}
        />
      )}

      <SongLyricsAndCredits
        artistName={data.artistName}
        title={data.title}
        albumTitle={data.albumTitle}
        lengthMs={data.lengthMs}
        credits={data.credits ?? []}
      />

      {standaloneWorkId && <WorkPanel workId={standaloneWorkId} />}

      {data.appearsOn.length > 0 && (
        <div className="shelves title-shelves">
          <Shelf title="Appears on">
            {data.appearsOn.map((rel) => (
              <MusicCardTile
                key={rel.mbid}
                item={{
                  kind: 'album',
                  mbid: rel.mbid,
                  title: rel.title,
                  artistName: data.artistName,
                  year: rel.date ? Number(rel.date.slice(0, 4)) || null : null,
                  primaryType: rel.primaryType,
                  coverUrl: rel.coverUrl,
                }}
                sub={[rel.date ? rel.date.slice(0, 4) : null, rel.primaryType].filter(Boolean).join(' · ')}
              />
            ))}
          </Shelf>
        </div>
      )}

      {data.moreByArtist.length > 0 && (
        <div className="shelves title-shelves">
          <Shelf title={`More from ${data.artistName}`} more={data.artistMbid ? { to: `/music/artist/${data.artistMbid}`, label: 'All releases' } : undefined}>
            {data.moreByArtist.map((a) => <MusicCardTile key={a.mbid} item={a} sub={[a.year, a.primaryType !== 'Album' ? a.primaryType : null].filter(Boolean).join(' · ')} />)}
          </Shelf>
        </div>
      )}

      <section className="title-section about" aria-labelledby="song-about-title">
        <div className="band-title-group">
          <h2 id="song-about-title">About</h2>
        </div>
        <div className="about-bento">
          <dl className="about-facts">
            <div><dt>Artist</dt><dd>{data.artistMbid ? <Link to="/music/artist/$mbid" params={{ mbid: data.artistMbid }}>{data.artistName}</Link> : data.artistName}</dd></div>
            {data.albumTitle && <div><dt>Album</dt><dd>{data.albumMbid ? <Link to="/music/album/$mbid" params={{ mbid: data.albumMbid }}>{data.albumTitle}</Link> : data.albumTitle}</dd></div>}
            {data.lengthMs && <div><dt>Duration</dt><dd>{fmtDuration(data.lengthMs)}</dd></div>}
            {data.releaseDate && <div><dt>Released</dt><dd>{data.releaseDate}</dd></div>}
            {data.genres.length > 0 && <div><dt>Genres</dt><dd>{data.genres.join(', ')}</dd></div>}
            {data.rating != null && <div><dt>MusicBrainz rating</dt><dd>{data.rating.toFixed(1)} / 10 ({data.ratingVotes} votes)</dd></div>}
          </dl>
          {data.links.length > 0 && (
            <div className="about-aside">
              <div className="title-links">
                <h3>Links</h3>
                <ul>{data.links.map((l) => <li key={l.label}><a className="pill pill-glass" href={l.url} target="_blank" rel="noreferrer">{l.label}</a></li>)}</ul>
              </div>
            </div>
          )}
        </div>
      </section>
    </article>
  );
}
