import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { allItems, ATTENTION, DOWNLOADS, fromTmdb, MUSIC, STATUS_LABEL, tmdb, UP_NEXT_LABELS, useCatalog, type Item, type Status } from './data.ts';
import { entryToItem, removeFromLibrary, statusOf, toast, useLibrary } from './library.ts';
import { Art, Badge, Icon, PosterCard, PrimaryAction, Shelf, WideCard } from './ui.tsx';

const typeLabel = (i: Item) => (i.type === 'tv' ? 'TV show' : i.type === 'movie' ? 'Movie' : 'Album');

function Meta({ item, extra = [] }: { item: Item; extra?: (string | undefined)[] }) {
  const parts = [typeLabel(item), item.year && String(item.year), ...extra, item.rating ? `★ ${item.rating.toFixed(1)}` : undefined].filter(Boolean);
  return (
    <ul className="meta">
      {parts.map((p) => <li key={p}>{p}</li>)}
    </ul>
  );
}

// ---------- Home ----------
export function Home() {
  const c = useCatalog();
  const lib = useLibrary();
  if (!c) return <div className="hero hero-loading" aria-busy="true" />;

  const heroItems = c.trending.filter((i) => i.backdrop || !c.live).slice(0, 5);
  const tvWithArt = c.tv.filter((i) => i.backdrop || !c.live);
  const library = c.live ? libraryItems(lib) : [...c.movies, ...c.tv].filter((i) => i.status === 'available');

  return (
    <>
      <Hero items={heroItems} />
      <div className="shelves">
        <Shelf title="Up next" more={{ to: '/calendar', label: 'Calendar' }}>
          {tvWithArt.slice(0, 5).map((item, i) => <WideCard key={item.id} item={item} label={UP_NEXT_LABELS[i] ?? ''} />)}
        </Shelf>
        <Shelf title="Downloading" more={{ to: '/activity', label: 'Activity' }}>
          {c.movies.slice(5, 8).map((item, i) => {
            const d = DOWNLOADS[i]!;
            return <WideCard key={item.id} item={item} label={d.label} progress={d.progress} stalled={d.stalled} />;
          })}
        </Shelf>
        <AttentionBanner />
        <Shelf title="Trending this week">{c.trending.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>
        {library.length > 0 && <Shelf title="Recently added" more={{ to: '/movies', label: 'Library' }}>{library.slice(0, 20).map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>}
        <Shelf title="Coming soon">{c.upcoming.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>
        <Shelf title="Music" more={{ to: '/music', label: 'All music' }}>{MUSIC.map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>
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
  const problems = ATTENTION.filter((a) => a.tone === 'problem').length;
  return (
    <Link to="/attention" className="banner">
      <span className="banner-icon"><Icon.bell /></span>
      <span>
        <strong>{problems} things need you</strong>
        <span className="muted"> {ATTENTION.map((a) => a.title).slice(0, 3).join(', ')}</span>
      </span>
      <Icon.right />
    </Link>
  );
}

// ---------- Library grids ----------
const FILTERS: (Status | 'all')[] = ['all', 'available', 'pending', 'wanted', 'problem'];

/** Library entries, newest first, de-duplicated (a merged TMDB ID maps to the same entry twice). */
const libraryItems = (lib: ReturnType<typeof useLibrary>) => [...new Map([...lib.entries.values()].map((e) => [e.id, e])).values()]
  .sort((a, b) => b.addedAt.localeCompare(a.addedAt))
  .map(entryToItem);

export function Library({ type }: { type: 'movie' | 'tv' | 'music' }) {
  const c = useCatalog();
  const lib = useLibrary();
  const [filter, setFilter] = useState<Status | 'all'>('all');
  // ponytail: sample catalog stands in when the server is offline, so the shell still demos.
  const offline = !c?.live || !!lib.error;
  const all = type === 'music' ? MUSIC
    : offline ? (!c ? [] : type === 'movie' ? c.movies : c.tv)
    : libraryItems(lib).filter((i) => i.type === type);
  const shown = filter === 'all' ? all : all.filter((i) => statusOf(i, lib) === filter);
  const title = { movie: 'Movies', tv: 'TV', music: 'Music' }[type];
  const noun = type === 'movie' ? 'movie' : 'TV';
  const emptyText = !c || !lib.loaded ? 'Loading…'
    : all.length ? 'Nothing with that status. Choose another filter.'
    : `Your ${noun} library is empty. Add ${type === 'movie' ? 'films' : 'shows'} from Home or search with ⌘K.`;
  return (
    <div className="page">
      <h1 className="page-title">{title}</h1>
      {lib.error && type !== 'music' && <p className="lede">{lib.error} Showing sample titles.</p>}
      <div className="chips" role="group" aria-label="Filter by status">
        {FILTERS.map((f) => (
          <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f === 'all' ? 'All' : STATUS_LABEL[f]}</button>
        ))}
      </div>
      {shown.length ? (
        <div className={type === 'music' ? 'grid grid-square' : 'grid'}>{shown.map((i) => <PosterCard key={i.id} item={i} />)}</div>
      ) : (
        <p className="empty">{emptyText}</p>
      )}
    </div>
  );
}

// ---------- Title page (Seerr-style) ----------
type Season = { season_number: number; name: string; episode_count: number; air_date: string | null };
type Details = { runtime?: number; genres?: { name: string }[]; tagline?: string; seasons?: Season[]; number_of_seasons?: number; status?: string };

export function Title() {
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
  const seasons = (details?.seasons ?? (item.type === 'tv' ? [1, 2, 3].map((n) => ({ season_number: n, name: `Season ${n}`, episode_count: 10, air_date: null })) : [])).filter((s) => s.season_number > 0);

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
            {entry && <button className="pill pill-glass pill-lg" onClick={remove}>Remove from library</button>}
          </div>
        </div>
      </div>
      {seasons.length > 0 && (
        <section className="seasons" aria-labelledby="seasons-title">
          <h2 id="seasons-title">Seasons</h2>
          <ul>
            {seasons.map((s, i) => {
              // ponytail: per-season state arrives with episode tracking; until then a season follows its show.
              const st: Status = status === 'available' && !entry ? (i < seasons.length - 1 ? 'available' : 'wanted') : status;
              return (
                <li key={s.season_number}>
                  <span className="season-name">{s.name}</span>
                  <span className="muted">{s.episode_count} episodes{s.air_date ? `, ${s.air_date.slice(0, 4)}` : ''}</span>
                  {st === 'none' ? null : <Badge status={st} />}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </article>
  );
}

// ---------- Needs attention ----------
export function Attention() {
  return (
    <div className="page">
      <h1 className="page-title">Needs attention</h1>
      <p className="lede">Things MUSE couldn’t settle on its own. Your files are never deleted to fix these.</p>
      <ul className="issues">
        {ATTENTION.map((a) => (
          <li key={a.title} className={`issue issue-${a.tone}`}>
            <div>
              <h2>{a.title}</h2>
              <p className="muted">{a.detail}</p>
            </div>
            <div className="issue-actions">
              {a.actions.map((label, i) => <button key={label} className={i === 0 ? 'pill pill-white' : 'pill pill-glass'}>{label}</button>)}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Empty({ title, body }: { title: string; body: string }) {
  return (
    <div className="page">
      <h1 className="page-title">{title}</h1>
      <p className="empty">{body}</p>
    </div>
  );
}
