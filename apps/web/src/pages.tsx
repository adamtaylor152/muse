import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { queueLabel, type AttentionRow, type QueueRow } from './activity.tsx';
import { api, bytes, useApi } from './api.ts';
import { canDo, useMe } from './auth.tsx';
import { allItems, fromTmdb, STATUS_LABEL, tmdb, useCatalog, type Item, type Status } from './data.ts';
import { entryToItem, libraryList, removeFromLibrary, statusOf, toast, useLibrary } from './library.ts';
import { Art, Badge, detailLink, Icon, PosterCard, PrimaryAction, Shelf, WideCard } from './ui.tsx';
import { AddArtist, WorkPanel } from './work.tsx';

const IMG = 'https://image.tmdb.org/t/p';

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
type CalRow = { id: string; workId: string; seriesTitle: string; title: string | null; airDate: string; numbering: { aired?: { season: number; episode: number } }; hasFile: boolean; posterPath: string | null; backdropPath: string | null };

const when = (iso: string) => {
  const d = new Date(`${iso.slice(0, 10)}T12:00`);
  const days = Math.round((d.getTime() - new Date(new Date().toDateString()).getTime() - 12 * 3600000) / 86400000);
  return days <= 0 ? 'today' : days === 1 ? 'tomorrow' : days < 7 ? d.toLocaleDateString(undefined, { weekday: 'long' }) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};

export function Home() {
  const c = useCatalog();
  const lib = useLibrary();
  const admin = canDo(useMe(), 'admin');
  const today = new Date().toISOString().slice(0, 10);
  const { data: calendar } = useApi<CalRow[]>(`/calendar?from=${today}`, ['activity']);
  const { data: queue } = useApi<QueueRow[]>('/queue', ['queue']);
  if (!c) return <div className="hero hero-loading" aria-busy="true" />;

  const heroItems = c.trending.filter((i) => i.backdrop || !c.live).slice(0, 5);
  const library = libraryList(lib);
  const upNext = (calendar ?? []).filter((r) => !r.hasFile).slice(0, 10);
  const downloading = (queue ?? []).filter((q) => ['grabbed', 'downloading', 'importing'].includes(q.status));
  const asItem = (title: string, workId: string, backdrop: string | null): Item => ({ id: workId, workId, type: 'tv', title, overview: '', status: 'wanted', backdrop: backdrop ? `${IMG}/w780${backdrop}` : undefined });

  return (
    <>
      <Hero items={heroItems} />
      <div className="shelves">
        {upNext.length > 0 && (
          <Shelf title="Up next" more={{ to: '/calendar', label: 'Calendar' }}>
            {upNext.map((r) => <WideCard key={r.id} item={asItem(r.seriesTitle, r.workId, r.backdropPath)} label={r.numbering.aired ? `S${r.numbering.aired.season} E${r.numbering.aired.episode}, ${when(r.airDate)}` : `Out ${when(r.airDate)}`} />)}
          </Shelf>
        )}
        {downloading.length > 0 && (
          <Shelf title="Downloading" more={{ to: '/downloads', label: 'All downloads' }}>
            {downloading.map((q) => {
              const e = [...lib.entries.values()].find((x) => x.id === q.workId);
              return <WideCard key={q.id} item={e ? entryToItem(e) : asItem(q.title, q.workId, null)} label={queueLabel(q)} progress={q.progress} stalled={q.state === 'stalled'} />;
            })}
          </Shelf>
        )}
        {admin && <AttentionBanner />}
        <Shelf title="Trending this week">{c.trending.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>
        {library.length > 0 && <Shelf title="Recently added" more={{ to: '/movies', label: 'Library' }}>{library.slice(0, 20).map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>}
        <Shelf title="Coming soon">{c.upcoming.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>
      </div>
    </>
  );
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

  const item = items[index];
  if (!item) return null;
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
          <PrimaryAction item={item} large />
          <Link to="/title/$id" params={{ id: item.id }} className="round-btn" aria-label={`More about ${item.title}`}><Icon.info /></Link>
          <Badge status={statusOf(item, lib)} />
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
  const { data } = useApi<AttentionRow[]>('/attention', ['attention']);
  if (!data?.length) return null;
  const problems = data.filter((a) => a.tone === 'problem').length;
  return (
    <Link to="/attention" className="banner">
      <span className="banner-icon"><Icon.bell /></span>
      <span>
        <strong>{problems ? `${problems} ${problems === 1 ? 'thing needs' : 'things need'} you` : `${data.length} updates`}</strong>
        <span className="muted"> {data.map((a) => a.title).slice(0, 3).join(', ')}</span>
      </span>
      <Icon.right />
    </Link>
  );
}

// ---------- Library grids ----------
const FILTERS: (Status | 'all')[] = ['all', 'available', 'pending', 'wanted', 'problem'];

type Filters = { status: Status | 'all'; q: string; decade: string; monitored: '' | 'yes' | 'no'; sort: 'added' | 'title' | 'year' };
const NO_FILTERS: Filters = { status: 'all', q: '', decade: '', monitored: '', sort: 'added' };
type SavedView = { name: string; type: string; filters: Filters };

export function Library({ type }: { type: 'movie' | 'tv' | 'music' }) {
  const me = useMe();
  const c = useCatalog();
  const lib = useLibrary();
  const [f, setF] = useState<Filters>(NO_FILTERS);
  const { data: views, setData: setViews } = useApi<SavedView[]>('/me/views');
  const [view, setView] = useState<'posters' | 'list'>(() => (localStorage.getItem('muse.view') as 'list') ?? 'posters');
  const pickView = (v: 'posters' | 'list') => { setView(v); localStorage.setItem('muse.view', v); };
  // ponytail: sample catalog stands in when the server is offline, so the shell still demos.
  const offline = !c?.live || !!lib.error;
  const all = offline && type !== 'music' ? (!c ? [] : type === 'movie' ? c.movies : c.tv)
    : libraryList(lib).filter((i) => i.type === type && (type !== 'music' || i.kind === 'artist'));
  const entryOf = (i: Item) => [...lib.entries.values()].find((e) => e.id === i.workId);
  const needle = f.q.trim().toLowerCase();
  const shown = all
    .filter((i) => f.status === 'all' || statusOf(i, lib) === f.status)
    .filter((i) => !needle || i.title.toLowerCase().includes(needle))
    .filter((i) => !f.decade || (i.year !== undefined && Math.floor(i.year / 10) * 10 === Number(f.decade)))
    .filter((i) => !f.monitored || (entryOf(i)?.monitored ?? true) === (f.monitored === 'yes'))
    .sort((a, b) => f.sort === 'title' ? a.title.localeCompare(b.title) : f.sort === 'year' ? (b.year ?? 0) - (a.year ?? 0) : 0);
  const decades = [...new Set(all.map((i) => i.year && Math.floor(i.year / 10) * 10).filter(Boolean))].sort().reverse() as number[];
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
  const emptyText = !c || !lib.loaded ? 'Loading…'
    : all.length ? 'Nothing matches these filters. Clear them to see everything.'
    : type === 'music' ? 'No artists yet. Find one above, or add your music folder in Settings.'
    : `Your ${noun} library is empty. Add ${type === 'movie' ? 'films' : 'shows'} from Home or search with ⌘K.`;
  return (
    <div className="page">
      <h1 className="page-title">{title}</h1>
      {lib.error && type !== 'music' && <p className="lede">{lib.error} Showing sample titles.</p>}
      {type === 'music' && canDo(me, 'admin') && <AddArtist />}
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
        <select aria-label="Status" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as Filters['status'] })}>
          {FILTERS.map((s) => <option key={s} value={s}>{s === 'all' ? 'Any status' : STATUS_LABEL[s]}</option>)}
        </select>
        {decades.length > 1 && (
          <select aria-label="Decade" value={f.decade} onChange={(e) => setF({ ...f, decade: e.target.value })}>
            <option value="">Any year</option>{decades.map((d) => <option key={d} value={d}>{d}s</option>)}
          </select>
        )}
        {!offline && (
          <select aria-label="Downloading new releases" value={f.monitored} onChange={(e) => setF({ ...f, monitored: e.target.value as Filters['monitored'] })}>
            <option value="">Downloading or not</option><option value="yes">Downloading new releases</option><option value="no">Not downloading</option>
          </select>
        )}
        <select aria-label="Sort" value={f.sort} onChange={(e) => setF({ ...f, sort: e.target.value as Filters['sort'] })}>
          <option value="added">Recently added</option><option value="title">Title</option><option value="year">Newest first</option>
        </select>
        {filtered && <button className="link-btn" onClick={() => setF(NO_FILTERS)}>Clear</button>}
        {filtered && !offline && <button className="link-btn" onClick={saveView}>Save this view</button>}
        {!offline && type !== 'music' && shown.length > 0 && (
          <div className="chips view-toggle" role="group" aria-label="View">
            <button aria-pressed={view === 'posters'} onClick={() => pickView('posters')}>Posters</button>
            <button aria-pressed={view === 'list'} onClick={() => pickView('list')}>List</button>
          </div>
        )}
      </div>
      {shown.length && view === 'list' && !offline && type !== 'music' ? (
        <LibraryTable items={shown} />
      ) : shown.length ? (
        <div className={type === 'music' ? 'grid grid-square' : 'grid'}>{shown.map((i) => <PosterCard key={i.id} item={i} />)}</div>
      ) : (
        <p className="empty">{emptyText}</p>
      )}
    </div>
  );
}

/** Dense list for big libraries: sortable by any column. */
function LibraryTable({ items }: { items: Item[] }) {
  const lib = useLibrary();
  const [sort, setSort] = useState<{ key: 'title' | 'year' | 'status' | 'size' | 'added'; dir: 1 | -1 }>({ key: 'title', dir: 1 });
  const rows = items.map((i) => ({ item: i, entry: [...lib.entries.values()].find((e) => e.id === i.workId) }));
  const val = (r: (typeof rows)[number]) => ({ title: r.item.title.toLowerCase(), year: r.item.year ?? 0, status: statusOf(r.item, lib), size: r.entry?.sizeOnDisk ?? 0, added: r.entry?.addedAt ?? '' })[sort.key];
  rows.sort((a, b) => (val(a) < val(b) ? -1 : val(a) > val(b) ? 1 : 0) * sort.dir);
  const th = (key: typeof sort.key, label: string) => (
    <th aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}>
      <button onClick={() => setSort({ key, dir: sort.key === key ? (-sort.dir as 1 | -1) : 1 })}>{label}</button>
    </th>
  );
  return (
    <table className="lib-table">
      <thead><tr>{th('title', 'Title')}{th('year', 'Year')}{th('status', 'Status')}<th>Episodes</th>{th('size', 'On disk')}{th('added', 'Added')}</tr></thead>
      <tbody>
        {rows.map(({ item, entry }) => (
          <tr key={item.id}>
            <td><Link {...detailLink(item)}>{item.title}</Link></td>
            <td>{item.year ?? ''}</td>
            <td><span className={`s-${statusOf(item, lib)}`}>{STATUS_LABEL[statusOf(item, lib)]}</span></td>
            <td>{entry?.episodes ? `${entry.episodes.have} of ${entry.episodes.total}` : ''}</td>
            <td>{entry?.sizeOnDisk ? bytes(entry.sizeOnDisk) : ''}</td>
            <td>{entry ? new Date(entry.addedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ---------- Title page (Seerr-style) ----------
type Season = { season_number: number; name: string; episode_count: number; air_date: string | null };
type Details = { runtime?: number; genres?: { name: string }[]; tagline?: string; seasons?: Season[]; number_of_seasons?: number; status?: string };

export function Title() {
  const me = useMe();
  const { id } = useParams({ from: '/title/$id' });
  const c = useCatalog();
  const lib = useLibrary();
  const [details, setDetails] = useState<Details & Parameters<typeof fromTmdb>[0]>();
  const [type, tmdbId] = id.split('-') as ['movie' | 'tv', string];
  // Titles found through search may not be in the catalog: build them from the details call.
  const entry = lib.entries.get(id);
  const item = (c && allItems(c).find((i) => i.id === id)) ?? (details ? fromTmdb(details, type) : entry && entryToItem(entry));

  useEffect(() => {
    setDetails(undefined);
    if (!c?.live || !/^\d+$/.test(tmdbId ?? '')) return;
    tmdb<NonNullable<typeof details>>(`/${type}/${tmdbId}`).then(setDetails).catch(() => undefined);
  }, [type, tmdbId, c?.live]);

  if (!c || (!item && c.live && !details)) return <div className="hero hero-loading" aria-busy="true" />;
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

  return (
    <article className="title-page">
      <div className="title-bg"><Art item={item} kind="backdrop" /></div>
      <div className="title-scrim" />
      <div className="title-body">
        <div className="title-poster"><Art item={item} kind="poster" /></div>
        <div className="title-info">
          <Badge status={status} />
          <h1>{item.title}</h1>
          <Meta item={item} extra={[genres, runtime]} />
          {details?.tagline && <p className="tagline">{details.tagline}</p>}
          <p className="overview">{item.overview}</p>
          <div className="hero-actions">
            <PrimaryAction item={item} large />
            {entry && canDo(me, 'admin') && <button className="pill pill-glass pill-lg" onClick={remove}>Remove from library</button>}
          </div>
        </div>
      </div>
      {seasons.length > 0 && (
        <section className="seasons" aria-labelledby="seasons-title">
          <h2 id="seasons-title">Seasons</h2>
          <ul>
            {seasons.map((s) => {
              return (
                <li key={s.season_number}>
                  <span className="season-name">{s.name}</span>
                  <span className="muted">{s.episode_count} episodes{s.air_date ? `, ${s.air_date.slice(0, 4)}` : ''}</span>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {entry && <div className="title-library"><WorkPanel workId={entry.id} /></div>}
    </article>
  );
}
