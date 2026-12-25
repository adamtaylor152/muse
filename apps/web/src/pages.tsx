import { PlayInfo } from './play-info.tsx';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { queueLabel, type QueueRow } from './activity.tsx';
import { ShuffleShow } from './play-queue.tsx';
import { api, bytes, onLive, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { AddToButton } from './collections.tsx';
import { allItems, fromTmdb, img, nextImageFallback, STATUS_LABEL, tmdbImg, useCatalog, type Item, type Status } from './data.ts';
import { entryOf, entryToItem, reloadLibrary, remember, removeFromLibrary, resolutionOf, statusOf, toast, useLibrary, type Entry } from './library.ts';
import { LogoMark } from './logo.tsx';
import { MassEditPanel, useShiftSelection, type QualityTargetOption, type RootFolderOption, type SmartCollectionOption } from './mass-edit.tsx';
import { Art, Badge, detailLink, HeroTitleLogo, Icon, localDay, PosterCard, PrimaryAction, Shelf, WideCard } from './ui.tsx';
import { AddArtist, ReleaseSearch, WorkPanel } from './work.tsx';
import { AddFromServers } from './settings-primitives.tsx';
import { Watchers } from './history.tsx';
import { RatingIcon } from './rating-icons.tsx';
import { WatchlistButton, WatchlistShelf } from './watchlist.tsx';
import { ListCardsShelf, ListShelf, SubscriptionShelves, TraktShelves, useFeaturedLists } from './lists.tsx';
import { MusicHomeShelves } from './music.tsx';
import { FranchisesView, SetupChecklist } from './franchises.tsx';
import { ScanStatus } from './scan-status.tsx';
import { ForYouShelf } from './power-intelligence-panels.tsx';
import { certification, crew, facts, links, scores, trailer, viewerRegion, whereToWatch, withMuse, type About, type Provider } from './title-facts.ts';


const typeLabel = (i: Item) => (i.type === 'tv' ? 'TV show' : i.type === 'movie' ? 'Movie' : i.kind === 'artist' ? 'Artist' : 'Album');

function Meta({ item, extra = [] }: { item: Item; extra?: (string | undefined)[] }) {
  const parts = [typeLabel(item), item.year && String(item.year), ...extra, item.rating ? `★ ${item.rating.toFixed(1)}` : undefined].filter(Boolean);
  return (
    <ul className="meta">
      {parts.map((p) => <li key={p}>{p}</li>)}
    </ul>
  );
}

// ---------- Home ----------
/** Lists Home shows as shelves of their own; the rest appear as cards under "Lists to explore". */
/** GET /me/continue: something you stopped partway through, or the next episode of a show you're watching. */
type Continue = { workId: string; kind: 'resume' | 'next'; unitId: string | null; season: number | null; episode: number | null; episodeTitle: string | null; positionMs: number | null; durationMs: number | null; playable?: boolean };
function continueLabel(c: Continue) {
  const ep = c.season !== null && c.episode !== null ? `S${c.season} E${c.episode}` : null;
  if (c.kind === 'next') return `Next: ${[ep, c.episodeTitle].filter(Boolean).join(' · ')}`;
  const left = c.durationMs && c.positionMs !== null ? Math.max(1, Math.round((c.durationMs - c.positionMs) / 60_000)) : null;
  return [ep, left ? `${left} min left` : 'Pick up where you left off'].filter(Boolean).join(' · ');
}

const ON_HOME = ['muse-trending-movie', 'muse-trending-tv', 'muse-top-movie', 'muse-coming-movie'];
type CalRow = { id: string; workId: string; seriesTitle: string; title: string | null; airDate: string; numbering: { aired?: { season: number; episode: number } }; hasFile: boolean; posterPath: string | null; backdropPath: string | null };

const when = (iso: string) => {
  const d = new Date(`${iso.slice(0, 10)}T12:00`);
  const days = Math.round((d.getTime() - new Date(new Date().toDateString()).getTime() - 12 * 3600000) / 86400000);
  return days <= 0 ? 'today' : days === 1 ? 'tomorrow' : days < 7 ? d.toLocaleDateString(undefined, { weekday: 'long' }) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};

export const HOME_SECTIONS = ['continue', 'upnext', 'foryou', 'downloading', 'watchlist', 'recommended', 'collections', 'discover', 'recent', 'films', 'shows', 'top', 'genres', 'coming'] as const;
export type HomeSection = (typeof HOME_SECTIONS)[number];
/** `hidden` and `shown` hold only what the person switched; every other row is as it usually is. */
export type HomeLayout = { order: HomeSection[]; hidden: HomeSection[]; shown: HomeSection[] };
/** The rows that come from outside the library. Never drawn when an admin has Home built from the library alone. */
export const FROM_OUTSIDE: HomeSection[] = ['discover', 'top', 'coming'];
/** The rows to draw, in order: the person's own choices over the usual Home. A row added to Muse since they saved goes last. */
export function homeLayout(saved: HomeLayout | null | undefined, libraryOnly: boolean): { order: HomeSection[]; isOn: (id: HomeSection) => boolean } {
  const order = (saved?.order ?? []).filter((id) => HOME_SECTIONS.includes(id));
  // Usually off: Collections, and Films and Shows when Home also has the rows from outside the library.
  const usuallyOff: HomeSection[] = libraryOnly ? ['collections'] : ['collections', 'films', 'shows'];
  return {
    order: [...order, ...HOME_SECTIONS.filter((id) => !order.includes(id))],
    isOn: (id) => !(libraryOnly && FROM_OUTSIDE.includes(id)) && !saved?.hidden.includes(id) && (Boolean(saved?.shown.includes(id)) || !usuallyOff.includes(id)),
  };
}

export function Home() {
  const lib = useLibrary();
  const me = useMe();
  const admin = canDo(me, 'admin');
  const today = localDay();
  const { data: cont } = useApi<Continue[]>(me ? '/me/continue' : null, ['activity']);
  const { data: calendar } = useApi<CalRow[]>(`/calendar?from=${today}`, ['activity']);
  const { data: queue } = useApi<QueueRow[]>('/queue', ['queue']);
  const { data: recent, error: recentError } = useApi<Entry[]>('/library/search?shown=home&limit=20', ['activity']);
  // Home from the library (Settings → Libraries): the featured titles and every row come from titles in the library,
  // and Home asks nothing of the catalogue of what is trending elsewhere.
  const { data: home, error: homeError } = useApi<{ libraryOnly: boolean }>('/settings/home');
  const known = Boolean(home || homeError); // if the setting cannot be read, Home is the usual one
  const own = home?.libraryOnly === true;
  // Asked for once the setting is known, so the Films and Shows rows never draw from the one-title page the genre links need.
  const { data: saved, error: savedError } = useApi<HomeLayout | null>('/me/home');
  const layout = homeLayout(saved, own);
  const ready = known && (saved !== undefined || Boolean(savedError)); // a layout that cannot be read is the usual one
  const { data: collections } = useApi<{ id: string; name: string; count: number; posters: string[] }[]>(ready && layout.isOn('collections') ? '/collections' : null);
  // The Films and Shows rows take twenty titles; with those rows off, one title is enough to learn the genres.
  const { data: movieGenres } = useApi<LibPage>(ready ? `/library/page?type=movie&shown=home&limit=${own || layout.isOn('films') ? 20 : 1}` : null);
  const { data: tvGenres } = useApi<LibPage>(ready ? `/library/page?type=tv&shown=home&limit=${own || layout.isOn('shows') ? 20 : 1}` : null);
  const { data: musicGenres } = useApi<LibPage>('/library/page?type=music&shown=home&limit=1');
  // Nothing to show may only mean that every library is kept off Home.
  const { data: anything } = useApi<Entry[]>(own && recent?.length === 0 ? '/library/search?limit=1' : null, ['activity']);
  useEffect(() => { if (recent) remember(recent); }, [recent]);
  if (!ready || (own && !recent && !recentError)) return <div className="hero hero-loading" aria-busy="true" />;

  const library = (recent ?? []).map(entryToItem);
  // Featured from the library: films and shows there is a file for and a backdrop to show, newest first.
  const featured = [...new Map([...(recent ?? []), ...(movieGenres?.items ?? []), ...(tvGenres?.items ?? [])].map((e) => [e.id, e])).values()]
    .filter((e) => e.type !== 'music' && e.status === 'available' && e.backdropPath).slice(0, 5).map(entryToItem);
  const nothingYet = anything?.length === 0;
  // One card per show: its next episode, and how many more are coming after it.
  const upNext = [...Map.groupBy((calendar ?? []).filter((r) => !r.hasFile), (r) => r.workId).values()].slice(0, 10);
  const downloading = (queue ?? []).filter((q) => ['grabbed', 'downloading', 'importing'].includes(q.status));
  const asItem = (title: string, workId: string, backdrop: string | null): Item => ({ id: workId, workId, type: 'tv', title, overview: '', status: 'wanted', backdrop: backdrop ? tmdbImg('w780', backdrop) : undefined });

  // Each row of Home by name; the person's own order and choices (Settings → Home) decide which are drawn and where.
  const rows: Record<HomeSection, ReactNode> = {
    continue: cont?.some((x) => entryOf(x.workId, lib)) && (
          <Shelf title="Continue watching">
            {cont.map((x) => {
              const e = entryOf(x.workId, lib);
              // A title Muse has a file for opens straight in the player; one that only a media server has opens its page.
              return e && <WideCard key={x.workId} item={entryToItem(e)} label={continueLabel(x)} progress={x.positionMs !== null && x.durationMs ? x.positionMs / x.durationMs : undefined} play={x.playable ? { id: x.workId, unit: x.unitId ?? undefined } : undefined} />;
            })}
          </Shelf>
        ),
    upnext: upNext.length > 0 && (
          <Shelf title="Up next" more={{ to: '/calendar', label: 'Calendar' }}>
            {upNext.map(([r, ...rest]) => {
              const next = r!.numbering.aired ? `S${r!.numbering.aired.season} E${r!.numbering.aired.episode}, ${when(r!.airDate)}` : `Out ${when(r!.airDate)}`;
              return <WideCard key={r!.id} item={asItem(r!.seriesTitle, r!.workId, r!.backdropPath)} label={rest.length ? `${next}, then ${rest.length} more` : next} />;
            })}
          </Shelf>
        ),
    foryou: <ForYouShelf libraryOnly={own} />,
    downloading: downloading.length > 0 && (
          <Shelf title="Downloading" more={{ to: '/downloads', label: 'All downloads' }}>
            {downloading.map((q) => {
              const e = entryOf(q.workId, lib);
              return <WideCard key={q.id} item={e ? entryToItem(e) : asItem(q.title, q.workId, null)} label={queueLabel(q)} progress={q.progress} stalled={q.state === 'stalled'} />;
            })}
          </Shelf>
        ),
    watchlist: <WatchlistShelf libraryOnly={own} />,
    recommended: me && <RecommendedShelf />,
    collections: (collections?.length ?? 0) > 0 && (
      <Shelf title="Collections" more={{ to: '/collections', label: 'All collections' }}>
        {collections!.filter((c) => c.count > 0).map((c) => (
          <Link key={c.id} to="/collections/$id" params={{ id: c.id }} className="home-collection">
            <span className="home-collection-art" aria-hidden="true">{c.posters.slice(0, 3).map((p) => <img key={p} src={tmdbImg('w154', p)} alt="" loading="lazy" />)}</span>
            <span className="home-collection-name">{c.name}</span>
            <span className="muted">{c.count === 1 ? '1 title' : `${c.count} titles`}</span>
          </Link>
        ))}
      </Shelf>
    ),
    recent: library.length > 0 && <Shelf title="Recently added" more={{ to: '/movies', label: 'Library' }}>{library.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>,
    films: (movieGenres?.items.length ?? 0) > 0 && <Shelf title="Films" more={{ to: '/movies', label: 'All films' }}>{movieGenres!.items.map((e) => <PosterCard key={e.id} item={entryToItem(e)} />)}</Shelf>,
    shows: (tvGenres?.items.length ?? 0) > 0 && <Shelf title="Shows" more={{ to: '/tv', label: 'All shows' }}>{tvGenres!.items.map((e) => <PosterCard key={e.id} item={entryToItem(e)} />)}</Shelf>,
    discover: <TrendingShelves />,
    top: <TopShelf />,
    genres: <GenreChips movie={movieGenres?.genres ?? []} tv={tvGenres?.genres ?? []} music={musicGenres?.genres ?? []} />,
    coming: <ComingShelves />,
  };

  return (
    <>
      {own ? <Hero items={featured} /> : <CatalogHero />}
      <div className={own && !featured.length ? 'shelves shelves-plain' : 'shelves'}>
        <SetupChecklist />
        <ScanStatus />
        {nothingYet && (admin
          ? <p className="muted home-empty">Nothing is in the library yet. <Link to="/settings" search={{ s: 'folders' }}>Add a folder</Link> of films, shows or music and Muse scans it, matches each title and plays the files.</p>
          : <p className="muted home-empty">Nothing is in the library yet. Films and shows appear here as they are added.</p>)}
        {layout.order.map((id) => (
          <Fragment key={id}>
            {layout.isOn(id) && rows[id]}
            {id === 'downloading' && admin && <AttentionBanner />}
          </Fragment>
        ))}
      </div>
    </>
  );
}

/** The featured titles from what is trending this week. Not used when Home is built from the library. */
function CatalogHero() {
  const c = useCatalog();
  if (!c) return <div className="hero hero-loading" aria-busy="true" />;
  return <Hero items={c.trending.filter((i) => i.backdrop || !c.live).slice(0, 5)} />;
}

const listIn = (lists: ReturnType<typeof useFeaturedLists>, id: string) => lists?.find((l) => l.id === id && l.items?.length);

/** From outside the library: followed lists, and what is trending and popular. */
function TrendingShelves() {
  const c = useCatalog();
  const lists = useFeaturedLists();
  const list = (id: string) => listIn(lists, id);
  if (!c) return null;
  return (
    <>
      <SubscriptionShelves skip={ON_HOME} />
      <MusicHomeShelves />
      <TraktShelves />
      {list('muse-trending-movie') ? <><ListShelf list={list('muse-trending-movie')!} />{list('muse-trending-tv') && <ListShelf list={list('muse-trending-tv')!} />}</>
        : <Shelf title="Trending this week">{c.trending.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>}
      {c.popular.length > 0 && <Shelf title="Popular on Muse 360 this week">{c.popular.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>}
    </>
  );
}

function TopShelf() {
  const list = listIn(useFeaturedLists(), 'muse-top-movie');
  return list ? <ListShelf list={list} /> : null;
}

function ComingShelves() {
  const c = useCatalog();
  const lists = useFeaturedLists();
  const coming = listIn(lists, 'muse-coming-movie');
  if (!c) return null;
  return (
    <>
      {coming ? <ListShelf list={coming} title="Coming soon" />
        : <Shelf title="Coming soon">{c.upcoming.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>}
      <ListCardsShelf title="Lists to explore" lists={(lists ?? []).filter((l) => !ON_HOME.includes(l.id))} />
    </>
  );
}

/** Personalized library recommendations driven by the signed-in user's ratings, watch history, and watchlist. */
function RecommendedShelf() {
  const { data } = useApi<{ workId: string; type: 'movie' | 'tv'; tmdbId: string | null; title: string; year: number | null; posterPath: string | null; backdropPath: string | null; rating: number | null; reason: string }[]>('/me/recommended', ['activity', 'watched']);
  if (!data?.length) return null;
  // Home already has a "Picked for you" row (from what you watch); this one is the library's unwatched titles.
  return (
    <Shelf title="Not watched yet">
      {data.map((r) => (
        <PosterCard
          key={r.workId}
          sub={r.reason}
          item={{
            id: r.tmdbId ? `${r.type}-${r.tmdbId}` : r.workId,
            workId: r.workId,
            tmdbId: r.tmdbId ? Number(r.tmdbId) : undefined,
            type: r.type,
            title: r.title,
            year: r.year ?? undefined,
            rating: r.rating ?? undefined,
            overview: '',
            status: 'available',
            poster: r.posterPath ? tmdbImg('w342', r.posterPath) : undefined,
            backdrop: r.backdropPath ? tmdbImg('w780', r.backdropPath) : undefined,
          }}
        />
      ))}
    </Shelf>
  );
}

/** The genres in the library, each opening its tab already filtered. Movies, TV and music apart. */
function GenreChips({ movie, tv, music }: { movie: string[]; tv: string[]; music: string[] }) {
  if (!movie.length && !tv.length && !music.length) return null;
  const row = (label: string, path: string, genres: string[]) => genres.length > 0 && (
    <div className="genre-row">
      <span className="muted">{label}</span>
      <div className="chips">{genres.map((g) => <a key={g} href={`#${path}${path.includes('?') ? '&' : '?'}genre=${encodeURIComponent(g)}`}>{g}</a>)}</div>
    </div>
  );
  return (
    <section className="shelf" aria-label="Browse by genre">
      <div className="shelf-head"><h2>Browse by genre</h2></div>
      {row('Movies', '/movies', movie)}
      {row('TV', '/tv', tv)}
      {row('Music', '/music?tab=artists', music)}
    </section>
  );
}

const serverName = (k: string) => (k === 'plex' ? 'Plex' : k === 'emby' ? 'Emby' : 'Jellyfin');

/** Play from Home: the person's own first choice of player, as the title page offers it. */
function HeroPlay({ workId, item }: { workId: string; item: Item }) {
  const { data: play } = useApi<{ kind: string; url: string }[]>(`/works/${workId}/play`);
  const first = play?.[0];
  if (!play) return null;
  if (!first) return <PrimaryAction item={item} large />;
  return first.kind === 'muse'
    ? <Link className="pill pill-white pill-lg" to="/play/$id" params={{ id: workId }}><Icon.play /> Play</Link>
    : <a className="pill pill-white pill-lg" href={first.url} target="_blank" rel="noreferrer"><Icon.play /> Play on {serverName(first.kind)}</a>;
}

function Hero({ items }: { items: Item[] }) {
  const lib = useLibrary();
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || items.length < 2 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const t = setTimeout(() => setIndex((i) => (i + 1) % items.length), 8000);
    return () => clearTimeout(t);
  }, [index, paused, items.length]);

  const item = items[Math.min(index, items.length - 1)]; // the list can shrink under a high index
  if (!item) return null;
  const heroEntry = item.tmdbId ? entryOf(item.id, lib) : null;
  return (
    <section className="hero" aria-roledescription="carousel" aria-label="Featured" onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)} onFocus={() => setPaused(true)} onBlur={() => setPaused(false)}>
      {items.map((it, i) => (
        <div key={it.id} className={i === index ? 'hero-bg on' : 'hero-bg'} aria-hidden={i !== index}>
          <Art item={it} kind="backdrop" />
        </div>
      ))}
      <div className="hero-scrim" />
      <div className="hero-content" aria-live="polite">
        <h1 className="hero-title">{item.title}</h1>
        <Meta item={item} />
        <p className="hero-overview">{item.overview}</p>
        <div className="hero-actions">
          {/* A title with its files here plays from Home; anything else gets its library action. */}
          {heroEntry?.status === 'available' && item.type !== 'music'
            ? <HeroPlay workId={heroEntry.id} item={item} />
            : <PrimaryAction item={item} large />}
          <Link {...detailLink(item)} className="round-btn" aria-label={`More about ${item.title}`}><Icon.info /></Link>
          <Badge status={statusOf(item, lib)} resolution={resolutionOf(item, lib)} />
        </div>
      </div>
      <div className="hero-dots" role="tablist" aria-label="Featured titles">
        {items.map((it, i) => (
          <button key={it.id} role="tab" aria-selected={i === index} aria-label={it.title} onClick={() => setIndex(i)} />
        ))}
      </div>
    </section>
  );
}

function AttentionBanner() {
  const admin = canDo(useMe(), 'admin');
  const { data } = useApi<{ total: number; problems: number; preview: { title: string }[] }>(admin ? '/attention/summary' : null, ['attention']);
  if (!data?.total) return null;
  const problems = data.problems;
  return (
    <Link to="/attention" className="banner">
      <span className="banner-icon"><Icon.bell /></span>
      <span>
        <strong>{problems ? `${problems.toLocaleString()} ${problems === 1 ? 'thing needs' : 'things need'} you` : `${data.total.toLocaleString()} updates`}</strong>
        <span className="muted"> {data.preview.map((a) => a.title).slice(0, 3).join(', ')}</span>
      </span>
      <Icon.right />
    </Link>
  );
}

// ---------- Library grids ----------
const FILTERS: (Status | 'all')[] = ['all', 'available', 'wanted', 'skipped'];
const OFFLINE_FILTERS: (Status | 'all')[] = ['all', 'available', 'pending', 'wanted', 'problem'];

type Sort = 'added' | 'title' | 'year' | 'size';
type Filters = { status: Status | 'all'; q: string; decade: string; genre?: string; tag?: string; monitored: '' | 'yes' | 'no'; targetId?: string; rootFolderId?: string; sort: Sort; dir?: 'asc' | 'desc' };
const NO_FILTERS: Filters = { status: 'all', q: '', decade: '', monitored: '', sort: 'added' };
type SavedView = { name: string; type: string; filters: Filters };
type LibPage = { total: number; items: Entry[]; decades: number[]; genres: string[]; tags?: string[] };
const PAGE = 60;

/** Pages of one library tab from the server; more load as the end of the grid scrolls into view. */
function useLibraryPages(type: 'movie' | 'tv' | 'music', f: Filters, enabled: boolean) {
  const [q, setQ] = useState(f.q);
  useEffect(() => { const t = setTimeout(() => setQ(f.q), 250); return () => clearTimeout(t); }, [f.q]);
  const qs = new URLSearchParams({
    type, sort: f.sort, ...(f.dir ? { dir: f.dir } : {}), ...(q.trim() ? { q: q.trim() } : {}),
    ...(f.status === 'available' || f.status === 'wanted' || f.status === 'skipped' ? { status: f.status } : {}),
    ...(f.decade ? { decade: f.decade } : {}), ...(f.genre ? { genre: f.genre } : {}), ...(f.tag ? { tag: f.tag } : {}), ...(f.monitored ? { monitored: String(f.monitored === 'yes') } : {}),
    ...(f.targetId ? { targetId: f.targetId } : {}), ...(f.rootFolderId ? { rootFolderId: f.rootFolderId } : {}),
  }).toString();
  const [page, setPage] = useState<LibPage & { qs: string; loading: boolean }>();
  const shown = useRef(PAGE);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    shown.current = PAGE;
    const load = () => api<LibPage>(`/library/page?${qs}&limit=${Math.min(200, shown.current)}`)
      .then((p) => { remember(p.items); if (live) setPage({ ...p, qs, loading: false }); })
      .catch(() => undefined);
    void load();
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = onLive((kind) => { if (kind === 'activity') { clearTimeout(t); t = setTimeout(load, 800); } });
    return () => { live = false; off(); clearTimeout(t); };
  }, [qs, enabled]);
  const current = page?.qs === qs ? page : undefined;
  const more = async () => {
    if (!current || current.loading || current.items.length >= current.total) return;
    setPage({ ...current, loading: true });
    const p = await api<LibPage>(`/library/page?${qs}&offset=${current.items.length}&limit=${PAGE}`).catch(() => undefined);
    if (p) remember(p.items);
    setPage((s) => (s?.qs === qs ? { ...s, items: p ? [...s.items, ...p.items] : s.items, total: p?.total ?? s.total, loading: false } : s));
    shown.current = current.items.length + PAGE;
  };
  return { page: current, more, qs };
}

/** Calls onVisible whenever it scrolls near the viewport. */
function LoadMore({ onVisible }: { onVisible: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const cb = useRef(onVisible);
  cb.current = onVisible;
  useEffect(() => {
    const io = new IntersectionObserver((e) => e[0]?.isIntersecting && cb.current(), { rootMargin: '800px' });
    if (ref.current) io.observe(ref.current);
    return () => io.disconnect();
  }, []);
  return <div ref={ref} className="load-more" aria-hidden="true" />;
}

export function Library({ type }: { type: 'movie' | 'tv' | 'music' }) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const c = useCatalog();
  const lib = useLibrary();
  const navigate = useNavigate();
  const { genre, tag } = useSearch({ strict: false }) as { genre?: unknown; tag?: unknown };
  const routeTag = tag ? String(tag) : undefined;
  const routeGenre = genre ? String(genre) : undefined;
  const [f, setF] = useState<Filters>(() => ({
    ...NO_FILTERS,
    ...(routeGenre ? { genre: routeGenre } : {}),
    ...(routeTag ? { tag: routeTag } : {}),
  }));
  useEffect(() => {
    setF((prev) => (prev.tag === routeTag && prev.genre === routeGenre ? prev : { ...prev, tag: routeTag, genre: routeGenre }));
  }, [routeTag, routeGenre]);
  const setTagFilter = (nextTag?: string) => {
    setF((prev) => ({ ...prev, tag: nextTag }));
    void navigate({ search: (prev: Record<string, unknown>) => { const { tag: _old, ...rest } = prev; return nextTag ? { ...rest, tag: nextTag } : rest; }, replace: true } as never);
  };
  const clearFilters = () => {
    setF(NO_FILTERS);
    if (routeTag || routeGenre) {
      void navigate({ search: {} as never, replace: true } as never);
    }
  };
  const { data: views, setData: setViews } = useApi<SavedView[]>('/me/views');
  const [view, setView] = useState<'posters' | 'list'>(() => (localStorage.getItem('muse.view') as 'list') ?? 'posters');
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [movieTab, setMovieTab] = useState<'all' | 'franchises'>('all');
  const { data: targets } = useApi<QualityTargetOption[]>(admin ? '/quality/targets' : null);
  const { data: roots } = useApi<RootFolderOption[]>(admin ? '/root-folders' : null);
  const { data: smartCols } = useApi<SmartCollectionOption[]>(selecting && admin ? '/smart-collections' : null);
  const pickView = (v: 'posters' | 'list') => { setView(v); localStorage.setItem('muse.view', v); };
  // Sample titles only when the MUSE server can't be reached; a server without a TMDB key still shows the real library.
  const offline = !!lib.error;
  const { page, more, qs: filterQs } = useLibraryPages(type, f, !offline || type === 'music');
  const needle = f.q.trim().toLowerCase();
  const sample = offline && type !== 'music' ? (!c ? [] : type === 'movie' ? c.movies : c.tv)
    .filter((i) => f.status === 'all' || statusOf(i, lib) === f.status)
    .filter((i) => !needle || i.title.toLowerCase().includes(needle))
    .filter((i) => !f.decade || (i.year !== undefined && Math.floor(i.year / 10) * 10 === Number(f.decade)))
    .sort((a, b) => f.sort === 'title' ? a.title.localeCompare(b.title) : f.sort === 'year' ? (b.year ?? 0) - (a.year ?? 0) : 0) : undefined;
  const entries = page?.items ?? [];
  const { togglePick, resetAnchor } = useShiftSelection(entries, setPicked);
  const expectedRootKind = type === 'tv' ? 'series' : type;
  const kindRoots = (roots ?? []).filter((r) => r.kind === expectedRootKind);
  const filterRoots = kindRoots.length > 0 ? kindRoots : (roots ?? []);
  const targetNames = new Map((targets ?? []).map((t) => [t.id, t.name]));
  const rootPaths = new Map((roots ?? []).map((r) => [r.id, r.path]));
  const count = sample ? sample.length : entries.length;
  const total = sample ? sample.length : page?.total ?? 0;
  const decades = sample ? [...new Set(sample.map((i) => i.year && Math.floor(i.year / 10) * 10).filter(Boolean))].sort().reverse() as number[] : page?.decades ?? [];
  const genres = sample ? [] : page?.genres ?? [];
  const tags = sample ? [] : page?.tags ?? [];
  const mine = (views ?? []).filter((v) => v.type === type);
  const saveViews = async (next: SavedView[]) => {
    setViews(next);
    await api('/me/views', { method: 'PUT', json: next }).catch((e: Error) => toast(e.message));
  };
  const saveView = () => {
    const name = prompt('Name this view', f.q || STATUS_LABEL[f.status as Status] || 'My view');
    if (name) void saveViews([...(views ?? []).filter((v) => !(v.type === type && v.name === name)), { name, type, filters: f }]);
  };
  const filtered = JSON.stringify(f) !== JSON.stringify(NO_FILTERS);
  const title = { movie: 'Movies', tv: 'TV', music: 'Music' }[type];
  const noun = type === 'movie' ? 'movie' : type === 'music' ? 'music' : 'TV';
  const loading = !offline && (!c || (!sample && !page));
  const emptyText = filtered ? 'Nothing matches these filters. Clear them to see everything.'
    : type === 'music' ? 'No artists yet. Find one above, or add your music folder in Settings.'
    : canDo(me, 'admin') ? `Your ${noun} library is empty. Add the folder your ${type === 'movie' ? 'films' : 'shows'} are in and Muse scans it, matches each title and plays the files.`
    : `No ${type === 'movie' ? 'films' : 'shows'} here yet. They appear as they are added to the library.`;
  return (
    <div className="page">
      <div className="page-head">
        <div className="page-title-block">
          <h1 className="page-title">{title}</h1>
        </div>
        {type === 'movie' && !offline && (
          <div className="chips" role="tablist" aria-label="Movies view">
            <button role="tab" aria-selected={movieTab === 'all'} onClick={() => setMovieTab('all')}>All movies</button>
            <button role="tab" aria-selected={movieTab === 'franchises'} onClick={() => setMovieTab('franchises')}>Franchises</button>
          </div>
        )}
      </div>
      {type === 'movie' && movieTab === 'franchises' && !offline ? <FranchisesView /> : <>
      {lib.error && type !== 'music' && <p className="lede">{lib.error} Showing sample titles.</p>}
      {type === 'music' && (canDo(me, 'admin') || canDo(me, 'request')) && <AddArtist />}
      {mine.length > 0 && (
        <div className="chips" role="group" aria-label="Saved views">
          {mine.map((v) => (
            <span key={v.name} className="saved-view">
              <button aria-pressed={JSON.stringify(v.filters) === JSON.stringify(f)} onClick={() => setF(v.filters)}>{v.name}</button>
              <button className="saved-x" aria-label={`Delete view ${v.name}`} onClick={() => saveViews((views ?? []).filter((x) => x !== v))}>×</button>
            </span>
          ))}
        </div>
      )}
      <div className="filters">
        <input type="search" aria-label={`Filter ${title.toLowerCase()}`} placeholder="Filter by title" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} />
        <div className="filters-selects">
          <select aria-label="Status" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as Filters['status'] })}>
            {(offline ? OFFLINE_FILTERS : FILTERS).map((s) => <option key={s} value={s}>{s === 'all' ? 'Any status' : STATUS_LABEL[s]}</option>)}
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
            <select aria-label="Tag" value={f.tag ?? ''} onChange={(e) => setTagFilter(e.target.value || undefined)}>
              <option value="">Any tag</option>{tags.map((t) => <option key={t} value={t}>#{t}</option>)}
            </select>
          )}
          {!offline && (
            <select aria-label="Downloading new releases" value={f.monitored} onChange={(e) => setF({ ...f, monitored: e.target.value as Filters['monitored'] })}>
              <option value="">Downloading or not</option><option value="yes">Downloading new releases</option><option value="no">Not downloading</option>
            </select>
          )}
          {!offline && admin && targets && targets.length > 0 && (
            <select aria-label="Quality profile" value={f.targetId ?? ''} onChange={(e) => setF({ ...f, targetId: e.target.value || undefined })}>
              <option value="">Any quality</option>
              <option value="default">Default profile</option>
              {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          )}
          {!offline && admin && filterRoots.length > 0 && (
            <select aria-label="Root folder" value={f.rootFolderId ?? ''} onChange={(e) => setF({ ...f, rootFolderId: e.target.value || undefined })}>
              <option value="">Any folder</option>
              <option value="none">No root folder</option>
              {filterRoots.map((r) => <option key={r.id} value={r.id}>{r.path}</option>)}
            </select>
          )}
          <select aria-label="Sort" value={f.sort} onChange={(e) => setF({ ...f, sort: e.target.value as Sort, dir: undefined })}>
            <option value="added">Recently added</option><option value="title">Title</option><option value="year">Newest first</option>
            {!offline && <option value="size">Largest first</option>}
          </select>
        </div>
        <div className="filters-meta">
          {filtered && <button className="link-btn" onClick={clearFilters}>Clear</button>}
          {filtered && !offline && <button className="link-btn" onClick={saveView}>Save this view</button>}
          {!offline && total > 0 && <span className="muted filter-count">{total} {total === 1 ? 'title' : 'titles'}</span>}
          {!offline && admin && count > 0 && (
            <button
              className="pill pill-glass pill-sm"
              aria-pressed={selecting}
              onClick={() => { setSelecting((s) => !s); setPicked(new Set()); resetAnchor(); }}
            >
              {selecting ? 'Done editing' : 'Mass edit'}
            </button>
          )}
          {!offline && type !== 'music' && count > 0 && (
            <div className="chips view-toggle" role="group" aria-label="View">
              <button aria-pressed={view === 'posters'} onClick={() => pickView('posters')}>Posters</button>
              <button aria-pressed={view === 'list'} onClick={() => pickView('list')}>List</button>
            </div>
          )}
        </div>
      </div>
      {selecting && admin && count > 0 && (
        <MassEditPanel
          mediaType={type}
          noun={type === 'movie' ? 'movie' : type === 'tv' ? 'show' : 'title'}
          entries={entries}
          total={total}
          filterQs={filterQs}
          picked={picked}
          setPicked={setPicked}
          onDone={() => { setSelecting(false); setPicked(new Set()); resetAnchor(); }}
          targets={targets}
          roots={roots}
          smartCols={smartCols}
        />
      )}
      {loading && !count ? (
        <div className={type === 'music' ? 'grid grid-square grid-skeleton' : 'grid grid-skeleton'} aria-busy="true" aria-label="Loading library">
          {Array.from({ length: 12 }, (_, i) => <div key={i} className="skeleton-card"><div className="skeleton-poster" /><div className="skeleton-line" /><div className="skeleton-line short" /></div>)}
        </div>
      ) : !count ? (
        <>
          <div className="empty-card">
            <LogoMark size={30} />
            <p className="empty">{emptyText}</p>
            {!filtered && canDo(me, 'admin') && (
              <div className="toolbar">
                <Link className="pill pill-brand" to="/settings" search={{ s: 'folders' }}>Add a folder</Link>
                <a className="pill pill-glass" href={`#/library-import?kind=${type === 'tv' ? 'series' : type}`}>Review matches as it scans</a>
              </div>
            )}
            {!filtered && <ScanStatus kind={type === 'tv' ? 'series' : type} />}
          </div>
          {page && !filtered && type !== 'music' && canDo(me, 'admin') && <AddFromServers kinds={[type === 'movie' ? 'movie' : 'show']} />}
        </>
      ) : sample ? (
        <div className="grid">{sample.map((i) => <PosterCard key={i.id} item={i} />)}</div>
      ) : view === 'list' && type !== 'music' ? (
        <LibraryTable
          entries={entries}
          sort={f.sort}
          dir={f.dir}
          onSort={(sort, dir) => setF({ ...f, sort, dir })}
          selecting={selecting}
          picked={picked}
          onToggle={togglePick}
          onToggleAll={() => setPicked(entries.every((e) => picked.has(e.id)) ? new Set() : new Set(entries.map((e) => e.id)))}
          targetNames={targetNames}
          rootPaths={rootPaths}
          showAdminCols={admin}
        />
      ) : (
        <div className={type === 'music' ? 'grid grid-square' : 'grid'}>
          {entries.map((e) => selecting ? (
            <div key={e.id} style={{ position: 'relative' }}>
              <input
                type="checkbox"
                aria-label={`Select ${e.title}`}
                checked={picked.has(e.id)}
                onClick={(ev) => { ev.stopPropagation(); togglePick(e.id, ev.shiftKey); }}
                onChange={() => undefined}
                style={{ position: 'absolute', top: 10, left: 10, zIndex: 4, width: 20, height: 20, cursor: 'pointer' }}
              />
              <div onClick={(ev) => { ev.preventDefault(); togglePick(e.id, ev.shiftKey); }} style={{ outline: picked.has(e.id) ? '2px solid var(--brand-cyan)' : undefined, borderRadius: 'var(--radius)', cursor: 'pointer' }}>
                <PosterCard item={entryToItem(e)} />
              </div>
            </div>
          ) : <PosterCard key={e.id} item={entryToItem(e)} />)}
        </div>
      )}
      {!sample && page && count < total && <LoadMore onVisible={() => void more()} />}
      </>}
    </div>
  );
}

/** Dense list for big libraries; sorting happens on the server. */
function LibraryTable({
  entries,
  sort,
  dir,
  onSort,
  selecting = false,
  picked,
  onToggle,
  onToggleAll,
  targetNames,
  rootPaths,
  showAdminCols = false,
}: {
  entries: Entry[];
  sort: Sort;
  dir?: 'asc' | 'desc';
  onSort: (s: Sort, d: 'asc' | 'desc') => void;
  selecting?: boolean;
  picked?: ReadonlySet<string>;
  onToggle?: (id: string, shiftKey?: boolean) => void;
  onToggleAll?: () => void;
  targetNames?: Map<string, string>;
  rootPaths?: Map<string, string>;
  showAdminCols?: boolean;
}) {
  const current = dir ?? (sort === 'title' ? 'asc' : 'desc');
  const allChecked = entries.length > 0 && entries.every((e) => picked?.has(e.id));
  const th = (key: Sort, label: string, cls?: string) => (
    <th className={cls} aria-sort={sort === key ? (current === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button onClick={() => onSort(key, sort === key ? (current === 'asc' ? 'desc' : 'asc') : key === 'title' ? 'asc' : 'desc')}>{label}</button>
    </th>
  );
  return (
    <div className="lib-table-wrap">
      <table className="lib-table">
        <thead>
          <tr>
            {selecting && (
              <th className="col-check">
                <input type="checkbox" aria-label="Select all visible" checked={allChecked} onChange={() => onToggleAll?.()} />
              </th>
            )}
            {th('title', 'Title', 'col-title')}
            {th('year', 'Year', 'col-year')}
            <th className="col-status">Status</th>
            {showAdminCols && <th className="col-extra">Monitored</th>}
            {showAdminCols && <th className="col-extra">Quality</th>}
            {showAdminCols && <th className="col-extra">Folder</th>}
            <th className="col-extra">Episodes</th>
            {th('size', 'On disk', 'col-extra')}
            {th('added', 'Added', 'col-extra')}
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => {
            const profileLabel = e.targetId ? (targetNames?.get(e.targetId) ?? 'Custom') : 'Default';
            const rootLabel = (e.rootFolderId && rootPaths?.get(e.rootFolderId)) || e.path || '';
            return (
              <tr key={e.id} className={selecting && picked?.has(e.id) ? 'is-selected' : undefined}>
                {selecting && (
                  <td className="col-check">
                    <input
                      type="checkbox"
                      aria-label={`Select ${e.title}`}
                      checked={Boolean(picked?.has(e.id))}
                      onClick={(ev) => onToggle?.(e.id, ev.shiftKey)}
                      onChange={() => undefined}
                    />
                  </td>
                )}
                <td className="col-title">
                  <Link {...detailLink(entryToItem(e))}>{e.title}</Link>
                  {e.tags && e.tags.length > 0 && (
                    <span className="lib-table-tags">
                      {e.tags.slice(0, 3).map((t) => <span key={t} className="tag">#{t}</span>)}
                      {e.tags.length > 3 && <span className="muted">+{e.tags.length - 3}</span>}
                    </span>
                  )}
                </td>
                <td className="col-year">{e.year ?? ''}</td>
                <td className="col-status">
                  <span className="status-inline">
                    <span className={`s-${e.status}`}>{STATUS_LABEL[e.status]}</span>
                    {e.status === 'available' && e.resolution && <span className="tag tag-res">{e.resolution === '2160p' ? '4K' : e.resolution}</span>}
                  </span>
                </td>
                {showAdminCols && <td className="col-extra muted">{e.monitored ? 'Monitored' : 'Unmonitored'}</td>}
                {showAdminCols && <td className="col-extra muted">{profileLabel}</td>}
                {showAdminCols && <td className="col-extra muted col-path" title={e.path ?? rootLabel}>{rootLabel ? rootLabel.split('/').slice(-2).join('/') : '—'}</td>}
                <td className="col-extra">{e.episodes ? `${e.episodes.have} of ${e.episodes.total}` : ''}</td>
                <td className="col-extra">{e.sizeOnDisk ? bytes(e.sizeOnDisk) : ''}</td>
                <td className="col-extra">{new Date(e.addedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------- Title page (Seerr-style) ----------
function ResilientImg({ src: initial, className, fallback = null }: { src: string; className?: string; fallback?: ReactNode }) {
  const [src, setSrc] = useState(initial);
  const [broken, setBroken] = useState(false);
  useEffect(() => { setSrc(initial); setBroken(false); }, [initial]);
  if (broken) return <>{fallback}</>;
  return (
    <img
      className={className}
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

function PersonCard({ person: p }: { person: CastMember }) {
  const role = p.character ?? p.roles?.map((r) => r.character).filter(Boolean).slice(0, 2).join(', ');
  const initials = <div className="art person-initials" aria-hidden="true">{p.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('')}</div>;
  return (
    <Link to="/person/$id" params={{ id: String(p.id) }} className="card person-card">
      <div className="card-frame">
        {p.profile_path
          ? <ResilientImg className="art" src={tmdbImg('w185', p.profile_path)} fallback={initials} />
          : initials}
      </div>
      <span className="card-title">{p.name}</span>
      {role && <span className="card-sub" title={role}>{role}</span>}
    </Link>
  );
}

type Season = { season_number: number; name: string; episode_count: number; air_date: string | null };
type CastMember = { id: number; name: string; profile_path: string | null; character?: string; roles?: { character: string }[] };
type Details = {
  runtime?: number; genres?: { name: string }[]; tagline?: string; seasons?: Season[]; number_of_seasons?: number; status?: string;
  original_language?: string; origin_country?: string[];
  external_ids?: { tvdb_id?: number | null; imdb_id?: string | null };
  credits?: { cast: CastMember[] }; aggregate_credits?: { cast: CastMember[] }; // movies / TV (every season's cast)
  recommendations?: { results: Parameters<typeof fromTmdb>[0][] }; similar?: { results: Parameters<typeof fromTmdb>[0][] };
};

type ReleaseDatesData = {
  tmdbId: number;
  region: string;
  premiere: string | null;
  theatrical: string | null;
  digital: string | null;
  physical: string | null;
  tv: string | null;
  bestAvailableDate: string | null;
  releasedDigitally: boolean;
  certification: string | null;
  streamingProviders: { id: number; name: string; logoPath: string | null }[];
};

type AnimeWatchEntry = {
  relationType: string;
  anilistId: number;
  malId: number | null;
  title: string;
  format: string | null;
  status: string | null;
  year: number | null;
  episodes: number | null;
  coverImage: string | null;
  tmdbId: number | null;
  mediaType: 'movie' | 'tv';
  inLibrary: boolean;
  workId: string | null;
  libraryStatus: Status;
};

type AnimeRelationsData = {
  found: boolean;
  anilistId?: number;
  malId?: number | null;
  title?: string;
  format?: string | null;
  status?: string | null;
  episodes?: number | null;
  score?: number | null;
  studios?: string[];
  nextAiringEpisode?: { episode: number; airingAt: number; timeUntilAiring: number } | null;
  watchOrder?: AnimeWatchEntry[];
};

const RELATION_LABELS: Record<string, string> = {
  PREQUEL: 'Prequel',
  SEQUEL: 'Sequel',
  PARENT: 'Main story',
  SIDE_STORY: 'Side story',
  SPIN_OFF: 'Spin-off',
  ALTERNATIVE: 'Alternative',
  SUMMARY: 'Summary',
  CHARACTER: 'Related',
};

function fmtStreetDate(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso.length === 10 ? `${iso}T12:00:00Z` : iso);
  if (!Number.isFinite(parsed)) return iso.slice(0, 10);
  return new Date(parsed).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function fmtCountdown(sec: number): string {
  if (sec <= 0) return 'airing now';
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return `in ${days}d ${hours}h`;
  if (hours > 0) return `in ${hours}h ${mins}m`;
  return `in ${Math.max(1, mins)}m`;
}

function MovieReleaseDatesBar({ dates }: { dates?: ReleaseDatesData }) {
  if (!dates) return null;
  const rows = [
    dates.theatrical && { label: 'Theatrical', value: fmtStreetDate(dates.theatrical) },
    dates.digital && { label: 'Digital', value: fmtStreetDate(dates.digital) },
    dates.physical && { label: 'Blu-ray', value: fmtStreetDate(dates.physical) },
  ].filter((x): x is { label: string; value: string } => Boolean(x && x.value));
  const providers = (dates.streamingProviders ?? []).slice(0, 4);
  if (!rows.length && !providers.length) return null;
  return (
    <div className="release-dates-bar" aria-label="Release dates and streaming availability">
      {rows.map((r) => (
        <span key={r.label} className="release-chip">
          <span className="release-chip-label">{r.label}</span>
          <strong>{r.value}</strong>
        </span>
      ))}
      {providers.length > 0 && (
        <span className="release-chip release-chip-stream">
          <span className="release-chip-label">Streaming</span>
          <span className="release-providers">
            {providers.map((p) => (
              <span key={p.id} className="release-provider" title={p.name}>
                {p.logoPath && <img src={tmdbImg('w92', p.logoPath)} alt="" loading="lazy" />}
                <span>{p.name}</span>
              </span>
            ))}
          </span>
        </span>
      )}
    </div>
  );
}

function AnimeWatchOrderSection({ data, onChanged }: { data?: AnimeRelationsData; onChanged: () => void }) {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const canReq = Boolean(admin || canDo(me, 'request') || canDo(me, 'request_tv'));
  const [busyId, setBusyId] = useState<number>();
  if (!data?.found) return null;
  const entries = data.watchOrder ?? [];
  const hasMeta = Boolean(data.score || data.studios?.length || data.nextAiringEpisode);
  if (!hasMeta && !entries.length) return null;

  const quickAdd = async (e: AnimeWatchEntry) => {
    if (!e.tmdbId) return;
    setBusyId(e.anilistId);
    try {
      if (admin) {
        await api('/library', { json: { type: e.mediaType, tmdbId: e.tmdbId } });
        toast(`Added ${e.title} to your library.`);
      } else {
        const r = await api<{ status: string }>('/requests', { json: { type: e.mediaType, tmdbId: e.tmdbId } });
        toast(r.status === 'pending' ? `Asked for ${e.title}. You’ll hear when it’s approved.` : `Added ${e.title} to your library.`);
      }
      void reloadLibrary();
      onChanged();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusyId(undefined);
    }
  };

  return (
    <section className="title-band anime-band" aria-labelledby="anime-order-heading">
      <div className="band-head">
        <div className="band-title-group">
          <h2 id="anime-order-heading">Watch order and AniList</h2>
        </div>
        {hasMeta && (
          <div className="anime-meta-strip">
            {data.score != null && <span className="release-chip"><span className="release-chip-label">AniList</span><strong>★ {data.score}%</strong></span>}
            {data.studios && data.studios.length > 0 && <span className="release-chip"><span className="release-chip-label">Studio</span><strong>{data.studios.slice(0, 2).join(', ')}</strong></span>}
            {data.nextAiringEpisode && (
              <span className="release-chip release-chip-live">
                <span className="release-chip-label">Next</span>
                <strong>Ep {data.nextAiringEpisode.episode} airs {fmtCountdown(data.nextAiringEpisode.timeUntilAiring)}</strong>
              </span>
            )}
          </div>
        )}
      </div>
      {entries.length > 0 && (
        <div className="shelves title-shelves" style={{ marginTop: '0.5rem' }}>
          <Shelf title="Related entries">
            {entries.map((e) => {
              const relLabel = RELATION_LABELS[e.relationType] ?? e.relationType.replace(/_/g, ' ').toLowerCase();
              const sub = [relLabel, e.year, e.format === 'MOVIE' ? 'Movie' : e.episodes ? `${e.episodes} ep` : e.format].filter(Boolean).join(' · ');
              const cardBody = (
                <>
                  <div className="card-frame">
                    {e.coverImage ? (
                      <img className="art" src={img(e.coverImage, { w: 342 })} alt="" loading="lazy" decoding="async" />
                    ) : (
                      <div className="art art-fallback art-poster" aria-hidden="true"><span>{e.title}</span></div>
                    )}
                    <span className="anime-rel-pill">{relLabel}</span>
                    <Badge status={e.libraryStatus} compact />
                  </div>
                  <span className="card-title">{e.title}</span>
                  <span className="card-sub" title={sub}>{sub}</span>
                </>
              );
              return (
                <div key={`${e.relationType}-${e.anilistId}`} className="card poster-card anime-order-card">
                  {e.tmdbId ? (
                    <Link to="/title/$id" params={{ id: `${e.mediaType}-${e.tmdbId}` }} className="anime-card-link">
                      {cardBody}
                    </Link>
                  ) : (
                    <a href={`https://anilist.co/anime/${e.anilistId}`} target="_blank" rel="noreferrer" className="anime-card-link">
                      {cardBody}
                    </a>
                  )}
                  {e.tmdbId && !e.inLibrary && canReq && (
                    <button
                      type="button"
                      className="pill pill-glass pill-sm anime-add-btn"
                      disabled={busyId === e.anilistId}
                      onClick={() => void quickAdd(e)}
                    >
                      {busyId === e.anilistId ? 'Adding…' : admin ? '+ Add' : 'Ask'}
                    </button>
                  )}
                </div>
              );
            })}
          </Shelf>
        </div>
      )}
    </section>
  );
}

export function Title() {
  const me = useMe();
  const { id } = useParams({ from: '/title/$id' });
  const c = useCatalog();
  const lib = useLibrary();
  const region = viewerRegion();
  const lang = navigator.language.slice(0, 2);
  const [details, setDetails] = useState<Details & About & Parameters<typeof fromTmdb>[0]>();
  const [detailsDone, setDetailsDone] = useState(false);
  const [refused, setRefused] = useState<string>(); // over this profile's rating limit
  const [choosing, setChoosing] = useState(false);
  const [watching, setWatching] = useState(false);
  const [type, tmdbId] = id.split('-') as ['movie' | 'tv', string];
  // Titles found through search may not be in the catalog: build them from the details call.
  const entry = entryOf(id, lib) ?? undefined;
  const shown = (c && allItems(c).find((i) => i.id === id)) ?? (details ? fromTmdb(details, type) : entry && entryToItem(entry));
  // What an admin typed for this title (Edit details) is shown in place of the catalogue's.
  const own = entry?.custom;
  const item = shown && own ? { ...shown, ...(own.title ? { title: own.title } : {}), ...(own.year ? { year: own.year } : {}), ...(own.overview ? { overview: own.overview } : {}),
    ...(own.poster_path ? { poster: tmdbImg('w500', own.poster_path) } : {}), ...(own.backdrop_path ? { backdrop: tmdbImg('w1280', own.backdrop_path) } : {}) } : shown;
  const validTmdb = /^\d+$/.test(tmdbId ?? '');

  useEffect(() => {
    setDetails(undefined);
    setDetailsDone(false);
    setRefused(undefined);
    if (!validTmdb) { setDetailsDone(true); return; }
    let live = true; // a slower answer for the previous title must not land on this one
    // One call: the title assembled from every provider (TMDB details, cast, related titles, IDs, trailers, age ratings,
    // streaming services, plus IMDb / Rotten Tomatoes / Metacritic scores and TVDB's facts). Never gated on Home catalog
    // discovery so a transient shelf rate limit never blanks out title pages or ratings.
    api<NonNullable<typeof details>>(`/title/${type}/${tmdbId}?include_video_language=${lang},en,null`)
      .then((d) => { if (live) { setDetails(withMuse(d)); setDetailsDone(true); } })
      .catch((e: Error) => {
        if (!live) return;
        if (/limit of/.test(e.message)) setRefused(e.message);
        setDetailsDone(true);
      });
    return () => { live = false; };
  }, [type, tmdbId, validTmdb, lang]);

  const { data: play } = useApi<{ server: string; kind: string; url: string }[]>(entry ? `/works/${entry.id}/play` : null);
  // In Muse's own player: what Play would start, to say "Resume" or which episode.
  const inMuse = play?.some((l) => l.kind === 'muse');
  const { data: target } = useApi<{ unit: { season: number; episode: number } | null; positionMs: number }>(entry && inMuse ? `/video/play/${entry.id}` : null, ['activity']);
  const playLabel = `${target && target.positionMs > 0 ? 'Resume' : 'Play'}${target?.unit ? ` S${target.unit.season} · E${target.unit.episode}` : ''}`;
  const servers = play?.filter((l) => l.kind !== 'muse').length ?? 0;
  const artworkPath = !validTmdb
    ? null
    : type === 'movie'
      ? `/artwork/movie/${tmdbId}`
      : details
        ? `/artwork/tv/${details.external_ids?.tvdb_id || tmdbId}?tmdb=${tmdbId}`
        : null;
  const { data: artwork } = useApi<{ clearLogo: string | null }>(artworkPath);
  const { data: releaseDates } = useApi<ReleaseDatesData>(validTmdb && type === 'movie' ? `/releases/dates/${tmdbId}?region=${encodeURIComponent(region)}` : null);
  const isAnime = Boolean(
    validTmdb
    && details?.genres?.some((g) => g.name.toLowerCase() === 'animation')
    && (details?.original_language === 'ja' || details?.origin_country?.includes('JP')),
  );
  const { data: animeRel, reload: reloadAnimeRel } = useApi<AnimeRelationsData>(isAnime ? `/anime/relations/tmdb/${tmdbId}` : null, ['activity']);

  if (refused) return <div className="page"><h1 className="page-title">Not available</h1><p className="empty">{refused}.</p></div>;
  if (!item && (!c || (validTmdb && !detailsDone))) return <div className="hero hero-loading" aria-busy="true" />;
  if (!item) return <div className="page"><h1 className="page-title">Not found</h1><p className="empty">This title isn’t in the catalog any more. Search for it with ⌘K.</p></div>;

  const status = statusOf(item, lib);
  const remove = async () => {
    if (!confirm(`Remove ${item.title} from your library? Files on disk are kept.`)) return;
    try {
      await removeFromLibrary(item);
      toast(`Removed ${item.title} from your library.`);
    } catch (e) {
      toast(e instanceof Error ? e.message : `Couldn’t remove ${item.title}.`);
    }
  };
  const genres = details?.genres?.map((g) => g.name).slice(0, 2).join(', ');
  const runtime = details?.runtime ? `${Math.floor(details.runtime / 60)} hr ${details.runtime % 60} min` : details?.number_of_seasons ? `${details.number_of_seasons} seasons` : undefined;
  const seasons = entry ? [] : (details?.seasons ?? []).filter((s) => s.season_number > 0);
  const cast = (details?.aggregate_credits ?? details?.credits)?.cast.slice(0, 20) ?? [];
  const about = details && {
    facts: facts(details, type, region), scores: scores(details, details.muse?.scores ?? entry?.scores ?? undefined), crew: crew(details, type),
    trailer: trailer(details, lang), watch: whereToWatch(details, region), links: links(details, type, tmdbId),
  };
  const heroScores = about
    ? about.scores
    : entry
      ? scores({ vote_average: entry.rating ?? undefined, vote_count: entry.rating ? 1 : 0 }, entry.scores ?? undefined)
      : [];
  const heroCert = (details && certification(details, region)) || entry?.contentRating || undefined;
  const showAbout = Boolean(about && (about.facts.length > 0 || about.watch));
  const related = (details?.recommendations?.results.length ? details.recommendations.results : details?.similar?.results ?? [])
    .map((r) => fromTmdb(r, (r.media_type as 'movie' | 'tv' | undefined) ?? type)).slice(0, 20);

  // Reference facts sit in About at the foot of the page. Where to watch leads only while there is nothing here to play.
  const info = about && showAbout ? about : undefined;
  const logo = (p: Provider) => p.logo_path && <ResilientImg src={tmdbImg('w92', p.logo_path)} />;
  // The first service that includes the title, offered next to the other actions while no media server here can play it.
  const stream = !play?.length && info?.watch?.link ? info.watch.services[0] : undefined;
  const watch = (H: 'h2' | 'h3') => info?.watch && (
    <section className="watch" aria-label="Where to watch">
      <H>Where to watch</H>
      {info.watch.services.length > 0 && (
        <ul className="providers">
          {info.watch.services.map((p) => (
            <li key={p.provider_id}>
              {info.watch!.link
                ? <a href={info.watch!.link} target="_blank" rel="noreferrer" title={`Watch on ${p.provider_name}`}>{logo(p)}<span>{p.provider_name}</span></a>
                : <>{logo(p)}<span>{p.provider_name}</span></>}
            </li>
          ))}
        </ul>
      )}
      <p className="muted fine">{info.watch.services.length ? 'Included with these services. ' : ''}{info.watch.link && <a href={info.watch.link} target="_blank" rel="noreferrer">Rent or buy</a>} Streaming data from JustWatch.</p>
    </section>
  );

  return (
    <article className="title-page">
      <div className="title-bg"><Art item={item} kind="backdrop" /></div>
      <div className="title-aura" aria-hidden="true"><Art item={item} kind="poster" /></div>
      <div className="title-scrim" />
      <div className="title-body">
        <div className="title-poster"><Art item={item} kind="poster" /></div>
        <div className="title-info">
          <Badge status={status} resolution={resolutionOf(item, lib)} />
          <HeroTitleLogo title={item.title} clearLogo={artwork?.clearLogo} />
          <Meta item={item} extra={[heroCert, genres, runtime]} />
          {type === 'movie' && <MovieReleaseDatesBar dates={releaseDates} />}
          {entry && <Watchers workId={entry.id} movie={type === 'movie'} rate={type === 'movie' || type === 'tv'} />}
          {heroScores.length > 0 && (
            <ul className="hero-scores" aria-label="Ratings">{heroScores.map((r) => <li key={r.label} title={`${r.label}: ${r.value}`}><RatingIcon score={r} /><strong>{r.value}</strong><span className="sr-only"> on {r.label}</span></li>)}</ul>
          )}
          {details?.tagline && <p className="tagline">{details.tagline}</p>}
          <p className="overview">{item.overview}</p>
          {about?.crew.map((g) => (
            <p key={g.label} className="crew">
              {g.label}{' '}
              {g.people.map((p, i) => <span key={p.id ?? p.name}>{i > 0 && ', '}{p.id ? <Link to="/person/$id" params={{ id: String(p.id) }}>{p.name}</Link> : p.name}</span>)}
            </p>
          ))}
          <div className="hero-actions">
            {/* The first is the person's own choice of player (Settings → Player); the rest stay beside it. */}
            {entry && play?.map((l, i) => l.kind === 'muse'
              ? <Link key={l.url} className={`pill ${i ? 'pill-glass' : 'pill-white'} pill-lg`} to="/play/$id" params={{ id: entry.id }}><Icon.play /> {playLabel}</Link>
              : <a key={l.url} className={`pill ${i ? 'pill-glass' : 'pill-white'} pill-lg`} href={l.url} target="_blank" rel="noreferrer"><Icon.play /> Play on {servers > 1 ? l.server : serverName(l.kind)}</a>)}
            {stream && <a className="pill pill-white pill-lg" href={info!.watch!.link} target="_blank" rel="noreferrer"><Icon.play /> Watch on {stream.provider_name}</a>}
            {/* Play says "ready to watch" by itself; the plain label is for a title no media server has. */}
            {status === 'available' && entry ? play && !play.length && <PrimaryAction item={item} large /> : <PrimaryAction item={item} large />}
            {entry && inMuse && type === 'tv' && <ShuffleShow workId={entry.id} name={entry.title} className="pill pill-glass pill-lg" />}
            <WatchlistButton item={item} />
            {entry && <AddToButton workId={entry.id} />}
            {about?.trailer && <button className="pill pill-glass pill-lg" onClick={() => setWatching(true)}><Icon.play /> Watch trailer</button>}
            {(entry || validTmdb) && canDo(me, 'admin') && (
              <button className="pill pill-glass pill-lg" onClick={() => setChoosing(true)}>
                <Icon.search /> Interactive search
              </button>
            )}
            {entry && canDo(me, 'admin') && <button className="pill pill-glass pill-lg" onClick={remove} title="Remove from library">Remove</button>}
          </div>
          {entry && inMuse && <PlayInfo key={entry.id} workId={entry.id} />}
        </div>
      </div>
      {watching && about?.trailer && (
        <dialog ref={(d) => { if (d && !d.open) d.showModal(); }} className="trailer" aria-label={`${item.title} trailer`} onClose={() => setWatching(false)} onClick={(e) => e.target === e.currentTarget && setWatching(false)}>
          <button className="trailer-close" onClick={() => setWatching(false)} aria-label="Close trailer">×</button>
          <iframe src={about.trailer} title={`${item.title} trailer`} allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen />
        </dialog>
      )}
      {choosing && (entry || validTmdb) && (
        <ReleaseSearch
          workId={entry?.id}
          isSeries={type === 'tv'}
          preview={!entry && validTmdb ? {
            type,
            tmdbId: Number(tmdbId),
            title: item.title,
            year: item.year ?? null,
            imdbId: details?.external_ids?.imdb_id ?? details?.muse?.ids?.imdb ?? null,
            tvdbId: details?.external_ids?.tvdb_id ?? details?.muse?.ids?.tvdb ?? null,
          } : undefined}
          seasons={!entry && type === 'tv'
            ? (details?.seasons ?? [])
                .filter((s) => s.season_number >= 0)
                .map((s) => ({ number: s.season_number, episodeCount: s.episode_count }))
            : undefined}
          label={item.title}
          onClose={() => setChoosing(false)}
        />
      )}
      {(() => {
        const castShelf = cast.length > 0 ? <div className="shelves title-shelves"><Shelf title="Cast">{cast.map((p) => <PersonCard key={p.id} person={p} />)}</Shelf></div> : null;
        if (entry) {
          return type === 'tv'
            ? <WorkPanel workId={entry.id} between={castShelf} />
            : <>{castShelf}<WorkPanel workId={entry.id} /></>;
        }
        return (
          <>
            {seasons.length > 0 && (
              <SeasonPicker tmdbId={Number(tmdbId)} title={item.title} seasons={seasons} canRequest={Boolean(canDo(me, 'request') || canDo(me, 'request_tv') || canDo(me, 'admin'))} can4k={Boolean(canDo(me, 'request_4k') || canDo(me, 'admin'))} />
            )}
            {castShelf}
          </>
        );
      })()}
      <AnimeWatchOrderSection data={animeRel} onChanged={reloadAnimeRel} />
      {related.length > 0 && (
        <div className="shelves title-shelves">
          <Shelf title="More like this">{related.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>
        </div>
      )}
      {info && (
        <section className="title-section about" aria-labelledby="about-title">
          <div className="band-title-group">
            <h2 id="about-title">About</h2>
          </div>
          <div className={info.watch || info.links.length > 0 ? 'about-bento' : 'about-bento about-bento-single'}>
            {/* Runtime and age rating are in the header already. */}
            <dl className="about-facts">{info.facts.filter((f) => f.label !== 'Runtime' && f.label !== 'Age rating').map((f) => <div key={f.label}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>
            {(info.watch || info.links.length > 0) && (
              <div className="about-aside">
                {watch('h3')}
                {info.links.length > 0 && (
                  <div className="title-links">
                    <h3>Links</h3>
                    <ul>{info.links.map((l) => <li key={l.label}><a className="pill pill-glass" href={l.url} target="_blank" rel="noreferrer">{l.label}</a></li>)}</ul>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      )}
    </article>
  );
}

type TmdbSeasonSummary = { season_number: number; name: string; episode_count: number; air_date?: string | null };
type TmdbEpisode = { episode_number: number; name: string; air_date?: string | null };

/** Seasons list on an unowned TV show page: expands to pick individual episodes or whole seasons to request. */
function SeasonPicker({ tmdbId, title, seasons, canRequest, can4k }: { tmdbId: number; title: string; seasons: TmdbSeasonSummary[]; canRequest: boolean; can4k: boolean }) {
  const [expanded, setExpanded] = useState<number>();
  const [epCache, setEpCache] = useState<Record<number, TmdbEpisode[]>>({});
  const [loading, setLoading] = useState<number>();
  const [pickedSeasons, setPickedSeasons] = useState<Set<number>>(() => new Set());
  const [pickedEps, setPickedEps] = useState<Record<number, Set<number>>>({});
  const [is4k, setIs4k] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const toggleExpand = async (n: number) => {
    if (expanded === n) { setExpanded(undefined); return; }
    setExpanded(n);
    if (epCache[n]) return;
    setLoading(n);
    try {
      const res = await api<{ episodes?: TmdbEpisode[] }>(`/tmdb/tv/${tmdbId}/season/${n}`);
      setEpCache((c) => ({ ...c, [n]: res.episodes ?? [] }));
    } catch {
      setEpCache((c) => ({ ...c, [n]: [] }));
    } finally {
      setLoading(undefined);
    }
  };

  const toggleSeason = (n: number) => {
    setPickedSeasons((prev) => {
      const next = new Set(prev);
      if (next.has(n)) next.delete(n); else next.add(n);
      return next;
    });
    setPickedEps((prev) => { const next = { ...prev }; delete next[n]; return next; });
  };

  const toggleEp = (s: number, ep: number) => {
    setPickedSeasons((prev) => { const next = new Set(prev); next.delete(s); return next; });
    setPickedEps((prev) => {
      const cur = new Set(prev[s] ?? []);
      if (cur.has(ep)) cur.delete(ep); else cur.add(ep);
      const next = { ...prev };
      if (cur.size) next[s] = cur; else delete next[s];
      return next;
    });
  };

  const epCount = Object.values(pickedEps).reduce((n, s) => n + s.size, 0);
  const totalSelected = pickedSeasons.size + epCount;

  const submit = async () => {
    setBusy(true);
    try {
      const episodes: Record<string, number[]> = {};
      for (const [s, set] of Object.entries(pickedEps)) episodes[s] = [...set].sort((a, b) => a - b);
      const seasonList = [...new Set([...pickedSeasons, ...Object.keys(episodes).map(Number)])].sort((a, b) => a - b);
      const r = await api<{ status: string }>('/requests', {
        json: { type: 'tv', tmdbId, seasons: seasonList, episodes, is4k, ...(note.trim() ? { note: note.trim() } : {}) },
      });
      toast(r.status === 'pending' ? `Asked for ${title}. You’ll hear when it’s approved.` : `Added ${title}. Muse 360 is searching for the selected episodes.`);
      setPickedSeasons(new Set());
      setPickedEps({});
      setNote('');
      void reloadLibrary();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="title-section seasons" aria-labelledby="seasons-title">
      <h2 id="seasons-title">Seasons</h2>
      <ul>
        {seasons.map((s) => {
          const isOpen = expanded === s.season_number;
          const sChecked = pickedSeasons.has(s.season_number);
          const eps = epCache[s.season_number];
          const chosenHere = pickedEps[s.season_number];
          return (
            <li key={s.season_number} style={{ flexDirection: 'column', alignItems: 'stretch', gap: '0.5rem' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  {canRequest && (
                    <input type="checkbox" aria-label={`Select ${s.name}`} checked={sChecked} onChange={() => toggleSeason(s.season_number)} />
                  )}
                  <span className="season-name">{s.name}</span>
                  <span className="muted">
                    {s.episode_count} episodes{s.air_date ? `, ${s.air_date.slice(0, 4)}` : ''}
                    {chosenHere?.size ? ` · ${chosenHere.size} selected` : ''}
                  </span>
                </div>
                {canRequest && (
                  <button type="button" className="link-btn" aria-expanded={isOpen} onClick={() => void toggleExpand(s.season_number)}>
                    {isOpen ? 'Hide episodes' : 'Pick episodes'}
                  </button>
                )}
              </div>
              {isOpen && (
                <div style={{ paddingLeft: '1.5rem' }}>
                  {loading === s.season_number ? (
                    <small className="muted">Loading episodes…</small>
                  ) : !eps?.length ? (
                    <small className="muted">Episode list unavailable.</small>
                  ) : (
                    <div className="chips" role="group" aria-label={`${s.name} episodes`}>
                      {eps.map((ep) => {
                        const active = sChecked || Boolean(chosenHere?.has(ep.episode_number));
                        return (
                          <button key={ep.episode_number} type="button" aria-pressed={active} onClick={() => toggleEp(s.season_number, ep.episode_number)}>
                            E{ep.episode_number}{ep.name ? ` · ${ep.name}` : ''}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {canRequest && totalSelected > 0 && (
        <div className="inline-form" style={{ marginTop: '0.85rem' }}>
          <input aria-label="Request note" placeholder="Optional note…" value={note} onChange={(e) => setNote(e.target.value)} className="grow" />
          {can4k && (
            <label className="switch small"><input type="checkbox" checked={is4k} onChange={(e) => setIs4k(e.target.checked)} /> <span>4K</span></label>
          )}
          <button type="button" className="pill pill-white" disabled={busy} onClick={() => void submit()}>
            {busy ? 'Sending…' : `Request selected (${pickedSeasons.size ? `${pickedSeasons.size} season${pickedSeasons.size > 1 ? 's' : ''}` : ''}${pickedSeasons.size && epCount ? ', ' : ''}${epCount ? `${epCount} episode${epCount > 1 ? 's' : ''}` : ''})`}
          </button>
        </div>
      )}
    </section>
  );
}
