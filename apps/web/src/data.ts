// Discovery catalog. With the MUSE server running and TMDB_API_KEY set, titles and artwork
// come from TMDB through /api/tmdb; otherwise a built-in sample set is shown.
import { useEffect, useState } from 'react';

export type MediaType = 'movie' | 'tv' | 'music';
export type Status = 'none' | 'available' | 'pending' | 'wanted' | 'problem';

export type Item = {
  id: string; // "movie-550", "tv-1399", "music-1"
  tmdbId?: number;
  type: MediaType;
  title: string;
  year?: number;
  overview: string;
  rating?: number;
  poster?: string; // full URL
  backdrop?: string; // full URL
  status: Status;
};

export const STATUS_LABEL: Record<Status, string> = {
  none: 'Not in library',
  available: 'In library',
  pending: 'Awaiting approval',
  wanted: 'Wanted',
  problem: 'Needs attention',
};

const IMG = 'https://image.tmdb.org/t/p';

function hash(s: string): number {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
  return h >>> 0;
}

export const hue = (title: string) => Math.round((hash(title) % 997) * 137.508) % 360;

// ponytail: simulated state for the offline sample set only; TMDB titles use the real library.
function simulatedStatus(id: string): Status {
  const n = hash(id) % 20;
  return n < 7 ? 'available' : n < 10 ? 'pending' : n < 12 ? 'wanted' : n < 13 ? 'problem' : 'none';
}

const SAMPLE: Omit<Item, 'status'>[] = [
  { id: 'tv-s1', type: 'tv', title: 'Night Harbor', year: 2024, overview: 'A harbour pilot uncovers a smuggling ring that reaches into her own family.', rating: 8.1 },
  { id: 'movie-s2', type: 'movie', title: 'Iron Meridian', year: 2019, overview: 'Two rival engineers race to finish a railway across a frozen continent.', rating: 7.4 },
  { id: 'tv-s3', type: 'tv', title: 'Ocean Depths', year: 2021, overview: 'A research crew spends a year on the sea floor, and not everyone wants to come back up.', rating: 8.6 },
  { id: 'movie-s4', type: 'movie', title: 'Glass Tower', year: 2022, overview: 'An architect is trapped inside the skyscraper she designed during a city-wide blackout.', rating: 6.9 },
  { id: 'tv-s5', type: 'tv', title: 'Starlight Academy', year: 2023, overview: 'Students at an orbital flight school learn the stars keep their own secrets.', rating: 8.3 },
  { id: 'movie-s6', type: 'movie', title: 'Quiet Field', year: 2021, overview: 'A farming town goes silent overnight, and one family has to work out why.', rating: 7.1 },
  { id: 'movie-s7', type: 'movie', title: 'Blade Hunter', year: 1982, overview: 'In a rain-soaked city, a tired detective tracks four fugitives who want more life.', rating: 8.0 },
  { id: 'tv-s8', type: 'tv', title: 'The Last Frontier', year: 2016, overview: 'Settlers on a remote planet build a town from nothing and fight over who runs it.', rating: 7.8 },
  { id: 'movie-s9', type: 'movie', title: 'Paper Moon Run', year: 2024, overview: 'A courier with one night to cross the city gets a package she should not open.', rating: 7.2 },
  { id: 'tv-s10', type: 'tv', title: 'Dark Matter Show', year: 2025, overview: 'A late-night science show becomes the only source of truth in a strange new world.', rating: 7.6 },
];

export const MUSIC: Item[] = [
  { id: 'music-1', type: 'music', title: 'Paper Lanterns', year: 2018, overview: 'FLAC, 11 tracks', status: 'available' },
  { id: 'music-2', type: 'music', title: 'Low Tide Choir', year: 2023, overview: 'Out 12 December', status: 'wanted' },
  { id: 'music-3', type: 'music', title: 'Northern Static', year: 2020, overview: 'ALAC, 9 tracks', status: 'available' },
  { id: 'music-4', type: 'music', title: 'Glasshouse', year: 2021, overview: 'FLAC, 24-bit', status: 'pending' },
];

type TmdbResult = {
  id: number;
  media_type?: string;
  title?: string;
  name?: string;
  overview: string;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  poster_path?: string | null;
  backdrop_path?: string | null;
};

export function fromTmdb(r: TmdbResult, type: 'movie' | 'tv'): Item {
  const id = `${type}-${r.id}`;
  const date = r.release_date || r.first_air_date;
  return {
    id,
    tmdbId: r.id,
    type,
    title: r.title ?? r.name ?? 'Untitled',
    year: date ? Number(date.slice(0, 4)) : undefined,
    overview: r.overview,
    rating: r.vote_average,
    poster: r.poster_path ? `${IMG}/w500${r.poster_path}` : undefined,
    backdrop: r.backdrop_path ? `${IMG}/w1280${r.backdrop_path}` : undefined,
    status: 'none', // real status comes from the library (library.ts statusOf)
  };
}

export async function tmdb<T>(path: string): Promise<T> {
  const res = await fetch(`/api/tmdb${path}${path.includes('?') ? '&' : '?'}language=en-US`);
  if (!res.ok) throw new Error(`TMDB ${res.status}`);
  return res.json() as Promise<T>;
}

export type Catalog = { live: boolean; trending: Item[]; movies: Item[]; tv: Item[]; upcoming: Item[] };

async function loadCatalog(): Promise<Catalog> {
  try {
    type Page = { results: TmdbResult[] };
    const [trending, movies, tv, upcoming] = await Promise.all([
      tmdb<Page>('/trending/all/week'),
      tmdb<Page>('/movie/popular'),
      tmdb<Page>('/tv/popular'),
      tmdb<Page>('/movie/upcoming'),
    ]);
    const typed = (p: Page, t?: 'movie' | 'tv') =>
      p.results.filter((r) => t || r.media_type === 'movie' || r.media_type === 'tv').map((r) => fromTmdb(r, t ?? (r.media_type as 'movie' | 'tv')));
    return { live: true, trending: typed(trending), movies: typed(movies, 'movie'), tv: typed(tv, 'tv'), upcoming: typed(upcoming, 'movie') };
  } catch {
    const items = SAMPLE.map((s) => ({ ...s, status: simulatedStatus(s.id) }));
    return {
      live: false,
      trending: items,
      movies: items.filter((i) => i.type === 'movie'),
      tv: items.filter((i) => i.type === 'tv'),
      upcoming: items.slice().reverse(),
    };
  }
}

let cache: Promise<Catalog> | undefined;

export function useCatalog(): Catalog | undefined {
  const [catalog, setCatalog] = useState<Catalog>();
  useEffect(() => {
    let alive = true;
    (cache ??= loadCatalog()).then((c) => alive && setCatalog(c));
    return () => {
      alive = false;
    };
  }, []);
  return catalog;
}

export const allItems = (c: Catalog) => {
  const seen = new Map<string, Item>();
  for (const i of [...c.trending, ...c.movies, ...c.tv, ...c.upcoming, ...MUSIC]) if (!seen.has(i.id)) seen.set(i.id, i);
  return [...seen.values()];
};

// Activity that only the server will know about; attached to real titles for the demo.
export const UP_NEXT_LABELS = ['S2 E6, tonight at 9:00 PM', 'New episode tomorrow', 'Season premiere Wednesday', 'Out on digital Thursday', 'Finale on Sunday'];
export const DOWNLOADS = [
  { progress: 0.62, label: '2160p Dolby Vision, 14 min left', stalled: false },
  { progress: 0.91, label: '1080p WEB-DL, 2 min left', stalled: false },
  { progress: 0.18, label: 'Stalled 40 min, trying another release', stalled: true },
];

export const ATTENTION = [
  { title: 'Removed from TheTVDB', detail: 'Your 62 files are untouched. Two listings look like the same show.', actions: ['Review matches', 'Keep as is'], tone: 'problem' as const },
  { title: 'Merged on TMDB', detail: 'Two listings were combined. Your files and request history moved to the surviving one.', actions: ['Undo', 'Dismiss'], tone: 'info' as const },
  { title: 'Import failed', detail: 'The downloaded file says S02E05, but it was grabbed for episode 4.', actions: ['Match by hand', 'Search again'], tone: 'problem' as const },
  { title: 'Indexer not responding', detail: 'Nyaa hasn’t answered for 3 hours. Other indexers are covering searches.', actions: ['Test connection', 'Pause indexer'], tone: 'problem' as const },
];
