// Lists: MUSE's own charts (top rated, trending, coming soon…) and copies of public Trakt and TMDB lists, all served by
// the MUSE aggregator. Shelves on Home, a page to browse and search them, and a page for each list.
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { api, useApi } from './api.ts';
import { fromTmdb, hue, tmdbImg, type Item, type TmdbResult } from './data.ts';
import { statusOf, useLibrary } from './library.ts';
import { PosterCard, Shelf } from './ui.tsx';

type ListTitle = TmdbResult & { media_type: 'movie' | 'tv'; rank: number };
export type ListSummary = { id: string; source: 'muse' | 'trakt' | 'tmdb'; title: string; description: string; url?: string | null; owner?: string | null; count: number; items?: ListTitle[] };
type FullList = ListSummary & { items: ListTitle[]; builtAt: string };

const SOURCE = { muse: 'MUSE', trakt: 'Trakt', tmdb: 'TMDB' } as const;
export const listItems = (l: { items?: ListTitle[] }): Item[] => (l.items ?? []).map((t) => fromTmdb(t, t.media_type));

/** The featured lists, our charts first (undefined while loading). */
export function useFeaturedLists() {
  return useApi<{ lists: ListSummary[] }>('/lists').data?.lists;
}

export function ListShelf({ list, title = list.title }: { list: ListSummary; title?: string }) {
  if (!list.items?.length) return null;
  return <Shelf title={title} more={{ to: `/lists/${list.id}`, label: 'See all' }}>{listItems(list).map((i) => <PosterCard key={i.id} item={i} />)}</Shelf>;
}

/** A list as a card: four posters, its name, where it comes from and how many titles it has. */
function ListCard({ list }: { list: ListSummary }) {
  const art = (list.items ?? []).filter((t) => t.poster_path).slice(0, 4);
  return (
    <Link to="/lists/$id" params={{ id: list.id }} className="card list-card">
      <div className="card-frame list-mosaic" style={{ '--hue': hue(list.title) } as CSSProperties}>
        {art.map((t) => <img key={t.id} className="art" src={tmdbImg('w185', t.poster_path!)} alt="" loading="lazy" decoding="async" />)}
      </div>
      <span className="card-title">{list.title}</span>
      <span className="card-sub">{SOURCE[list.source]}{list.owner ? ` · ${list.owner}` : ''} · {list.count} titles</span>
    </Link>
  );
}

export function ListCardsShelf({ title, lists }: { title: string; lists: ListSummary[] }) {
  if (!lists.length) return null;
  return <Shelf title={title} more={{ to: '/lists', label: 'All lists' }}>{lists.map((l) => <ListCard key={l.id} list={l} />)}</Shelf>;
}

function ListSection({ title, lists }: { title: string; lists: ListSummary[] }) {
  if (!lists.length) return null;
  return (
    <section className="list-section" aria-label={title}>
      <h2>{title}</h2>
      <div className="grid list-grid">{lists.map((l) => <ListCard key={l.id} list={l} />)}</div>
    </section>
  );
}

export function ListsPage() {
  const featured = useFeaturedLists();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<ListSummary[]>();
  const [error, setError] = useState<string>();
  const link = /^https?:\/\//i.test(q.trim());

  // Typing searches (after a pause); a pasted link opens that list.
  useEffect(() => {
    setError(undefined);
    if (link || q.trim().length < 2) return setFound(undefined);
    const t = setTimeout(() => void api<{ lists: ListSummary[] }>(`/lists/search?q=${encodeURIComponent(q.trim())}`).then((r) => setFound(r.lists), () => setFound([])), 350);
    return () => clearTimeout(t);
  }, [q, link]);
  const open = async (e: FormEvent) => {
    e.preventDefault();
    if (!link) return;
    try {
      const { id } = await api<{ id: string }>(`/lists/resolve?url=${encodeURIComponent(q.trim())}`);
      void navigate({ to: '/lists/$id', params: { id } });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const charts = featured?.filter((l) => l.source === 'muse') ?? [];
  const others = featured?.filter((l) => l.source !== 'muse') ?? [];
  return (
    <div className="page">
      <h1 className="page-title">Lists</h1>
      <p className="muted">Charts MUSE works out every few hours, and lists people keep on Trakt and TMDB. Search, or paste a link to a Trakt or TMDB list.</p>
      <form className="filters lists-search" onSubmit={open}>
        <input type="search" aria-label="Search lists or paste a link" placeholder="Search lists, or paste a Trakt or TMDB link" value={q} onChange={(e) => setQ(e.target.value)} />
        {link && <button className="pill pill-glass">Open list</button>}
      </form>
      {error && <p className="empty" role="alert">{error}</p>}
      {found ? (
        found.length ? <div className="grid list-grid">{found.map((l) => <ListCard key={l.id} list={l} />)}</div> : <p className="empty">No lists match “{q.trim()}”.</p>
      ) : !featured ? <p className="empty">Loading…</p>
        : !featured.length ? <p className="empty">No lists yet. Lists come from the MUSE aggregator; they show up once this install can reach it.</p>
        : (
          <>
            <ListSection title="MUSE charts" lists={charts} />
            <ListSection title="Popular on Trakt" lists={others} />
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
  return (
    <div className="page">
      <h1 className="page-title">{list.title}</h1>
      <p className="muted">
        {list.source === 'muse' ? 'A MUSE chart' : <>From {list.url ? <a href={list.url} target="_blank" rel="noreferrer">{SOURCE[list.source]}</a> : SOURCE[list.source]}{list.owner ? `, kept by ${list.owner}` : ''}</>}
        {' · '}{list.count} titles · {owned} in your library · updated {new Date(list.builtAt).toLocaleDateString()}
      </p>
      {list.description && <p className="list-description">{list.description}</p>}
      <div className="grid">{items.map((i, n) => <PosterCard key={i.id} item={i} sub={`${n + 1}${i.year ? ` · ${i.year}` : ''}`} />)}</div>
    </div>
  );
}
