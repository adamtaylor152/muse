// Lists: MUSE's own charts (top rated, trending, coming soon…) and copies of public Trakt and TMDB lists, all served by
// the MUSE aggregator. Shelves on Home, a page to browse and search them, and a page for each list.
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { ago, api, safeHttpUrl, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { fromTmdb, hue, tmdbImg, type Item, type TmdbResult } from './data.ts';
import { statusOf, toast, useLibrary } from './library.ts';
import { LogoMark } from './logo.tsx';
import { MusicListCard, type MusicListSummary } from './music.tsx';
import { SmartCollectionsPanel } from './smart-collections.tsx';
import { Icon, PosterCard, Shelf } from './ui.tsx';

type ListTitle = TmdbResult & { media_type: 'movie' | 'tv'; rank: number };
export type ListSummary = { id: string; source: 'muse' | 'trakt' | 'tmdb'; title: string; description: string; url?: string | null; owner?: string | null; count?: number; items?: ListTitle[] };
type Mode = 'shelf' | 'watchlist' | 'add';
type Options = { types?: ('movie' | 'tv')[]; minRating?: number; yearFrom?: number; yearTo?: number; perSync?: number; onLeave?: 'keep' | 'unmonitor'; plexCollection?: boolean };
export type Subscription = { id: string; listId: string; title: string; mode: Mode; options: Options; syncedAt: string | null; acted: number; result: Record<string, number | string> | null; items?: ListTitle[] };
type Preview = { total: number; matching: number; owned: number; excluded: number; onWatchlist: number; toAct: number; firstSync: number; perSync: number; sample: ListTitle[] };
export const MODES: Record<Mode, string> = { shelf: 'Show it on Home', watchlist: 'Put new titles on my watchlist', add: 'Add new titles to the library' };
type FullList = ListSummary & { items: ListTitle[]; builtAt: string };

const SOURCE = { muse: 'Muse 360', trakt: 'Trakt', tmdb: 'TMDB' } as const;
export const listItems = (l: { items?: ListTitle[] }): Item[] => (l.items ?? []).map((t) => fromTmdb(t, t.media_type));

/** The featured lists, our charts first (undefined while loading). */
export function useFeaturedLists() {
  return useApi<{ lists: ListSummary[] }>('/lists').data?.lists;
}

export function ListShelf({ list, title = list.title }: { list: ListSummary; title?: string }) {
  if (!list.items?.length) return null;
  return <Shelf title={title} more={{ to: `/lists/${list.id}`, label: 'See all' }}>{listItems(list).map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>;
}

const cleanTitle = (s: string) => s.replace(/\bMUSE\b/g, 'Muse 360');
const cleanDesc = (s?: string | null) =>
  (s ?? '')
    .replace(/^>\s*/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\(\s*https?:\/\/[^\s)]+\s*\)/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_#`~]+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\bMUSE\b/g, 'Muse 360')
    .trim();

/** A list as an editorial card: poster contact sheet, title, description, source and count. */
function ListCard({ list, featured = false }: { list: ListSummary; featured?: boolean }) {
  const slots = featured ? 5 : 4;
  const [failed, setFailed] = useState<ReadonlySet<number>>(() => new Set());
  const candidates = (list.items ?? []).filter((t) => t.poster_path).slice(0, slots + 4);
  const art = candidates.filter((t) => !failed.has(t.id)).slice(0, slots);
  const emptySlots = Math.max(0, slots - art.length);
  const desc = cleanDesc(list.description);
  const onFail = (id: number) => setFailed((prev) => {
    if (prev.has(id)) return prev;
    const next = new Set(prev);
    next.add(id);
    return next;
  });
  return (
    <Link to="/lists/$id" params={{ id: list.id }} className={featured ? 'list-card list-card-featured' : 'list-card'}>
      <div className="list-mosaic" data-slots={slots} style={{ '--hue': hue(list.title) } as CSSProperties}>
        {art.length === 0 ? (
          <div className="list-mosaic-empty" aria-hidden="true">
            <LogoMark size={24} />
            <span>{SOURCE[list.source]}</span>
          </div>
        ) : (
          <>
            {art.map((t) => <img key={t.id} className="art" src={tmdbImg('w185', t.poster_path!)} alt="" loading="lazy" decoding="async" onError={() => onFail(t.id)} />)}
            {Array.from({ length: emptySlots }, (_, i) => <span key={i} className="list-mosaic-slot" aria-hidden="true" />)}
          </>
        )}
      </div>
      <div className="list-card-body">
        <span className="list-card-title">{cleanTitle(list.title)}</span>
        {desc && <p className="list-card-desc">{desc}</p>}
        <div className="list-card-meta">
          <span className="list-card-source">
            <span className="list-source-name" data-source={list.source}>{SOURCE[list.source]}</span>
            {list.owner ? ` · ${list.owner}` : ''}
          </span>
          {list.count != null && <span className="list-card-count">{list.count.toLocaleString()} titles</span>}
        </div>
      </div>
    </Link>
  );
}

export function ListCardsShelf({ title, lists }: { title: string; lists: ListSummary[] }) {
  if (!lists.length) return null;
  return <Shelf title={title} more={{ to: '/lists', label: 'All lists' }}>{lists.map((l) => <ListCard key={l.id} list={l} />)}</Shelf>;
}

function ListSection({ title, lists, featured = false }: { title: string; lists: ListSummary[]; featured?: boolean }) {
  if (!lists.length) return null;
  return (
    <section className="list-section" aria-label={title}>
      <div className="list-section-head">
        <h2>{title}</h2>
        <span className="muted">{lists.length} {lists.length === 1 ? 'list' : 'lists'}</span>
      </div>
      <div className={featured ? 'grid list-grid list-grid-featured' : 'grid list-grid'}>
        {lists.map((l) => <ListCard key={l.id} list={l} featured={featured} />)}
      </div>
    </section>
  );
}

export function ListsPage() {
  const featured = useFeaturedLists();
  const me = useMe();
  const mine = useApi<{ lists: ListSummary[] }>(me ? '/me/trakt/lists' : null).data?.lists ?? [];
  const musicFeatured = useApi<{ lists: MusicListSummary[] }>('/music/lists').data?.lists;
  const musicMine = useApi<{ lists: MusicListSummary[] }>(me ? '/me/listenbrainz/lists' : null).data?.lists ?? [];
  const navigate = useNavigate();
  const [tab, setTab] = useState<'lists' | 'music' | 'smart'>('lists');
  const [q, setQ] = useState('');
  const [found, setFound] = useState<ListSummary[]>();
  const [foundMusic, setFoundMusic] = useState<MusicListSummary[]>();
  const [error, setError] = useState<string>();
  const link = /^https?:\/\//i.test(q.trim());

  // Typing searches (after a pause); a pasted link opens that list (Trakt, TMDB, MusicBrainz, or ListenBrainz).
  useEffect(() => {
    setError(undefined);
    if (link || q.trim().length < 2) { setFound(undefined); setFoundMusic(undefined); return; }
    let live = true;
    const t = setTimeout(() => {
      if (tab === 'music') {
        void api<{ lists: MusicListSummary[] }>(`/music/lists/search?q=${encodeURIComponent(q.trim())}`).then(
          (r) => { if (live) setFoundMusic(r.lists); },
          () => { if (live) setFoundMusic([]); },
        );
      } else {
        void Promise.all([
          api<{ lists: ListSummary[] }>(`/lists/search?q=${encodeURIComponent(q.trim())}`).then((r) => r.lists, () => [] as ListSummary[]),
          api<{ lists: MusicListSummary[] }>(`/music/lists/search?q=${encodeURIComponent(q.trim())}`).then((r) => r.lists, () => [] as MusicListSummary[]),
        ]).then(([v, m]) => { if (live) { setFound(v); setFoundMusic(m); } });
      }
    }, 350);
    return () => { live = false; clearTimeout(t); };
  }, [q, link, tab]);
  const open = async (e: FormEvent) => {
    e.preventDefault();
    if (!link) return;
    const raw = q.trim();
    if (/musicbrainz\.org|listenbrainz\.org/i.test(raw)) {
      try {
        const { id } = await api<{ id: string }>(`/music/lists/resolve?url=${encodeURIComponent(raw)}`);
        void navigate({ to: '/lists/music/$id', params: { id } });
      } catch (err) { setError((err as Error).message); }
      return;
    }
    try {
      const { id } = await api<{ id: string }>(`/lists/resolve?url=${encodeURIComponent(raw)}`);
      void navigate({ to: '/lists/$id', params: { id } });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const charts = featured?.filter((l) => l.source === 'muse') ?? [];
  const spotlight = charts.slice(0, 4);
  const moreCharts = charts.slice(4);
  const others = featured?.filter((l) => l.source !== 'muse') ?? [];
  const musicCharts = musicFeatured?.filter((l) => l.source === 'listenbrainz') ?? [];
  const musicSeries = musicFeatured?.filter((l) => l.source === 'musicbrainz') ?? [];
  return (
    <div className="page">
      <div className="page-head lists-head">
        <div>
          <div className="page-title-block">
            <span className={`page-kicker${tab === 'music' ? ' kicker-music' : ''}`}>{tab === 'music' ? 'Music · Charts & Series' : 'Discover · Curated'}</span>
            <h1 className="page-title">{tab === 'smart' ? 'Smart collections' : tab === 'music' ? 'Music lists' : 'Lists'}</h1>
          </div>
          <p className="lede">
            {tab === 'smart'
              ? 'Rule-based collections with optional seasonal windows that sync automatically to Plex Collections and Jellyfin/Emby BoxSets.'
              : tab === 'music'
                ? 'ListenBrainz charts, fresh album drops, MusicBrainz Series, and your personal ListenBrainz playlists.'
                : 'Charts Muse 360 updates every few hours, curated Trakt, TMDB & MusicBrainz lists, and ListenBrainz charts.'}
          </p>
        </div>
        <div className="lists-head-controls">
          <div className="chips chips-scroll" role="tablist" aria-label="Collections view">
            <button role="tab" aria-selected={tab === 'lists'} aria-pressed={tab === 'lists'} onClick={() => setTab('lists')}>Movies &amp; TV</button>
            <button role="tab" aria-selected={tab === 'music'} aria-pressed={tab === 'music'} onClick={() => setTab('music')}>Music</button>
            <button role="tab" aria-selected={tab === 'smart'} aria-pressed={tab === 'smart'} onClick={() => setTab('smart')}>Smart collections</button>
          </div>
          {tab !== 'smart' && (
            <form className="lists-search" onSubmit={(e) => void open(e)}>
              <div className="lists-search-wrap">
                <Icon.search />
                <input
                  type="search"
                  aria-label="Search lists or paste a link"
                  placeholder={tab === 'music' ? 'Search MusicBrainz series, or paste a link' : 'Search lists, or paste a Trakt, TMDB, or MusicBrainz link'}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
              </div>
              {link && <button className="pill pill-white">Open list</button>}
            </form>
          )}
        </div>
      </div>
      {tab === 'smart' ? <SmartCollectionsPanel /> : tab === 'music' ? (
        <>
          {error && <p className="empty" role="alert">{error}</p>}
          {foundMusic ? (
            foundMusic.length ? <div className="grid list-grid">{foundMusic.map((l) => <MusicListCard key={l.id} list={l} />)}</div> : (
              <div className="empty-card"><LogoMark size={28} /><p className="empty">No music lists match “{q.trim()}”.</p></div>
            )
          ) : !musicFeatured ? <p className="empty">Loading…</p> : (
            <>
              {musicMine.length > 0 && (
                <section className="list-section" aria-label="Your ListenBrainz">
                  <div className="list-section-head"><h2>Your ListenBrainz</h2><span className="muted">{musicMine.length} lists</span></div>
                  <div className="grid list-grid">{musicMine.map((l) => <MusicListCard key={l.id} list={l} />)}</div>
                </section>
              )}
              {musicCharts.length > 0 && (
                <section className="list-section" aria-label="ListenBrainz charts">
                  <div className="list-section-head"><h2>Charts &amp; fresh releases</h2><span className="muted">{musicCharts.length} lists</span></div>
                  <div className="grid list-grid list-grid-featured">{musicCharts.map((l) => <MusicListCard key={l.id} list={l} featured />)}</div>
                </section>
              )}
              {musicSeries.length > 0 && (
                <section className="list-section" aria-label="MusicBrainz series">
                  <div className="list-section-head"><h2>Essential collections &amp; awards</h2><span className="muted">{musicSeries.length} lists</span></div>
                  <div className="grid list-grid">{musicSeries.map((l) => <MusicListCard key={l.id} list={l} />)}</div>
                </section>
              )}
            </>
          )}
        </>
      ) : (
        <>
      {error && <p className="empty" role="alert">{error}</p>}
      {found ? (
        (found.length || foundMusic?.length) ? (
          <>
            {found.length > 0 && <div className="grid list-grid">{found.map((l) => <ListCard key={l.id} list={l} />)}</div>}
            {foundMusic && foundMusic.length > 0 && (
              <section className="list-section" aria-label="Matching music lists">
                <div className="list-section-head"><h2>Music lists</h2><span className="muted">{foundMusic.length} lists</span></div>
                <div className="grid list-grid">{foundMusic.map((l) => <MusicListCard key={l.id} list={l} />)}</div>
              </section>
            )}
          </>
        ) : (
          <div className="empty-card">
            <LogoMark size={28} />
            <p className="empty">No lists match “{q.trim()}”.</p>
          </div>
        )
      ) : !featured ? <p className="empty">Loading…</p>
        : !featured.length ? (
          <>
            <div className="empty-card">
              <LogoMark size={28} />
              <p className="empty">No movie or TV lists yet. They come from the Muse 360 aggregator; music charts are always available under the Music tab.</p>
            </div>
            {musicCharts.length > 0 && (
              <section className="list-section" aria-label="Music charts">
                <div className="list-section-head"><h2>Music charts</h2><span className="muted">{musicCharts.length} lists</span></div>
                <div className="grid list-grid">{musicCharts.map((l) => <MusicListCard key={l.id} list={l} />)}</div>
              </section>
            )}
          </>
        )
        : (
          <>
            <ListSection title="Your Trakt" lists={mine} />
            <ListSection title="Muse 360 charts" lists={spotlight} featured />
            <ListSection title="More charts" lists={moreCharts} />
            <ListSection title="Popular on Trakt" lists={others} />
            {musicCharts.length > 0 && (
              <section className="list-section" aria-label="Music charts">
                <div className="list-section-head"><h2>Music charts &amp; releases</h2><button className="link-btn" onClick={() => setTab('music')}>All music lists</button></div>
                <div className="grid list-grid">{musicCharts.slice(0, 4).map((l) => <MusicListCard key={l.id} list={l} />)}</div>
              </section>
            )}
          </>
        )}
        </>
      )}
    </div>
  );
}

export function ListPage() {
  const { id } = useParams({ from: '/lists/$id' });
  const { data: list, error } = useApi<FullList>(`/lists/${id}`);
  const lib = useLibrary();
  if (error) return <div className="page"><h1 className="page-title">List not found</h1><p className="empty">{error}</p></div>;
  if (!list) return <div className="page" aria-busy="true"><p className="empty">Loading…</p></div>;
  const items = listItems(list);
  const owned = items.filter((i) => statusOf(i, lib) === 'available').length;
  const safeListUrl = safeHttpUrl(list.url);
  return (
    <div className="page">
      <div className="page-title-block">
        <span className="page-kicker">Discover · {SOURCE[list.source]}</span>
        <h1 className="page-title">{cleanTitle(list.title)}</h1>
      </div>
      <p className="muted">
        {list.source === 'muse' ? 'A Muse 360 chart' : <>From {safeListUrl ? <a href={safeListUrl} target="_blank" rel="noreferrer">{SOURCE[list.source]}</a> : SOURCE[list.source]}{list.owner ? `, kept by ${list.owner}` : ''}</>}
        {' · '}{list.count} titles · {owned} in your library · updated {new Date(list.builtAt).toLocaleDateString()}
      </p>
      {list.description && <p className="list-description">{list.description}</p>}
      <Subscribe list={list} />
      <div className="grid">{items.map((i, n) => <PosterCard key={i.id} item={i} sub={`${n + 1}${i.year ? ` · ${i.year}` : ''}`} />)}</div>
    </div>
  );
}

/** Subscribing: what to do with the list's titles, filters, and a preview of what would happen before anything does. */
function Subscribe({ list }: { list: FullList }) {
  const me = useMe();
  const { data: subs, reload } = useApi<Subscription[]>(me ? '/lists/subscriptions' : null);
  const sub = subs?.find((s) => s.listId === list.id);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('add');
  const [o, setO] = useState<Options>({});
  const [pre, setPre] = useState<Preview>();
  const opts = JSON.stringify(o);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => void api<Preview>('/lists/subscriptions/preview', { json: { listId: list.id, mode, options: o } }).then(setPre, (e: Error) => toast(e.message)), 250);
    return () => clearTimeout(t);
  }, [open, mode, opts]);
  if (!me || !subs) return null;

  const start = () => { setMode(sub?.mode ?? 'add'); setO(sub?.options ?? {}); setOpen(true); };
  const run = (fn: () => Promise<unknown>, done: string) => fn().then(() => { toast(done); setOpen(false); reload(); }, (e: Error) => toast(e.message));
  const save = () => run(() => sub ? api(`/lists/subscriptions/${sub.id}`, { method: 'PATCH', json: { mode, options: o } }) : api('/lists/subscriptions', { json: { listId: list.id, mode, options: o } }), sub ? 'Subscription saved' : `Subscribed to ${list.title}`);
  const num = (k: 'minRating' | 'yearFrom' | 'yearTo' | 'perSync') => (e: { target: { value: string } }) => setO({ ...o, [k]: e.target.value === '' ? undefined : Number(e.target.value) });
  const types = o.types ?? ['movie', 'tv'];
  const toggle = (t: 'movie' | 'tv', on: boolean) => { const next = on ? [...new Set([...types, t])] : types.filter((x) => x !== t); setO({ ...o, types: next.length === 2 ? undefined : next }); };
  const verb = mode === 'watchlist' ? 'go on your watchlist' : 'be added or asked for';

  if (!open) {
    return (
      <div className="toolbar subscribe-bar">
        {sub ? <span className="muted">Subscribed: {MODES[sub.mode].toLowerCase()}{sub.options.plexCollection ? ', kept as a Plex collection' : ''}{sub.syncedAt ? `, checked ${ago(sub.syncedAt)}` : ''}{sub.mode !== 'shelf' ? `, ${sub.acted} titles so far` : ''}.</span> : null}
        {sub?.result?.plex && <span className="warn">Plex: {sub.result.plex}</span>}
        <button className="pill pill-glass" onClick={start}>{sub ? 'Change subscription' : 'Subscribe'}</button>
        {sub && (sub.mode !== 'shelf' || sub.options.plexCollection) && <button className="pill pill-glass" onClick={() => void run(() => api(`/lists/subscriptions/${sub.id}/sync`, { method: 'POST' }), 'Checked the list')}>Check now</button>}
        {sub && <button className="pill pill-glass" onClick={() => void run(() => api(`/lists/subscriptions/${sub.id}`, { method: 'DELETE' }), 'Unsubscribed')}>Unsubscribe</button>}
      </div>
    );
  }
  return (
    <section className="panel subscribe" aria-label="Subscribe">
      <h2>{sub ? 'Change subscription' : `Subscribe to ${list.title}`}</h2>
      <fieldset className="subscribe-modes">
        <legend>What to do with it</legend>
        {(Object.keys(MODES) as Mode[]).map((m) => <label key={m} className="switch"><input type="radio" name="mode" checked={mode === m} onChange={() => setMode(m)} /> <span>{MODES[m]}</span></label>)}
        {canDo(me, 'admin') && (
          <label className="switch"><input type="checkbox" checked={!!o.plexCollection} onChange={(e) => setO({ ...o, plexCollection: e.target.checked || undefined })} /> <span>Also keep it as a collection on Plex, on everyone’s Home</span></label>
        )}
        {mode === 'add' && <small className="muted">Titles you can’t add yourself are asked for, with your usual approval and limits. Anything removed from the library after a list added it is never added again by a list.</small>}
      </fieldset>
      <div className="subscribe-filters">
        <label className="switch"><input type="checkbox" checked={types.includes('movie')} onChange={(e) => toggle('movie', e.target.checked)} /> <span>Films</span></label>
        <label className="switch"><input type="checkbox" checked={types.includes('tv')} onChange={(e) => toggle('tv', e.target.checked)} /> <span>Shows</span></label>
        <label>Rated at least <input type="number" min={0} max={10} step={0.5} value={o.minRating ?? ''} onChange={num('minRating')} placeholder="any" /></label>
        <label>From year <input type="number" min={1900} max={2100} value={o.yearFrom ?? ''} onChange={num('yearFrom')} placeholder="any" /></label>
        <label>To year <input type="number" min={1900} max={2100} value={o.yearTo ?? ''} onChange={num('yearTo')} placeholder="any" /></label>
        {mode !== 'shelf' && <label>At most each check <input type="number" min={1} max={200} value={o.perSync ?? ''} onChange={num('perSync')} placeholder="25" /></label>}
        {mode === 'add' && (
          <label>When a title leaves the list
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
            {pre.matching} of {pre.total} titles pass your filters{pre.owned ? `, ${pre.owned} already in the library` : ''}{pre.onWatchlist && mode === 'watchlist' ? `, ${pre.onWatchlist} on your watchlist` : ''}{pre.excluded ? `, ${pre.excluded} excluded` : ''}.
            {mode === 'shelf' ? ' Nothing is added: the list shows on Home.' : pre.toAct ? ` ${pre.toAct} would ${verb}: ${pre.firstSync} now, then up to ${pre.perSync} each check (every few hours).` : ` Nothing new would ${verb}.`}
          </p>
          {pre.sample.length > 0 && <div className="subscribe-sample">{listItems({ items: pre.sample }).map((i) => <PosterCard key={i.id} item={i} />)}</div>}
        </div>
      )}
      <div className="toolbar">
        <button className="pill pill-white" onClick={() => void save()}>{sub ? 'Save' : 'Subscribe'}</button>
        <button className="pill pill-glass" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </section>
  );
}

/** Home: a shelf for each list someone subscribed to. */
export function SubscriptionShelves({ skip = [] }: { skip?: string[] }) {
  const me = useMe();
  const subs = (useApi<Subscription[]>(me ? '/lists/subscriptions?items=1' : null).data ?? []).filter((s) => !skip.includes(s.listId));
  return <>{subs.map((s) => <ListShelf key={s.id} list={{ id: s.listId, source: 'trakt', title: s.title, description: '', items: s.items }} />)}</>;
}

/** Home: what Trakt recommends, once someone has connected Trakt. */
export function TraktShelves() {
  const me = useMe();
  const connected = useApi<{ connected: boolean }>(me ? '/me/trakt' : null).data?.connected;
  const movies = useApi<FullList>(connected ? '/lists/me-recs-movie' : null).data;
  const shows = useApi<FullList>(connected ? '/lists/me-recs-tv' : null).data;
  return <>{movies && <ListShelf list={movies} title="Trakt recommends: films" />}{shows && <ListShelf list={shows} title="Trakt recommends: shows" />}</>;
}
