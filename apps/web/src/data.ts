// Discovery catalog. With the MUSE server running and TMDB_API_KEY set, titles and artwork
// come from TMDB through /api/tmdb; otherwise a built-in sample set is shown.
import { useEffect, useState } from 'react';

export type MediaType = 'movie' | 'tv' | 'music';
export type Status = 'none' | 'available' | 'pending' | 'wanted' | 'skipped' | 'problem';

export type Item = {
  id: string; // "movie-550", "tv-1399", "artist-<mbid>", "album-<mbid>", "track-<mbid>"
  tmdbId?: number;
  mbid?: string;
  workId?: string; // library work, when it is in the library
  kind?: string; // artist | album | track for music
  type: MediaType;
  title: string;
  artistName?: string;
  albumTitle?: string;
  albumMbid?: string;
  lengthMs?: number;
  year?: number;
  overview: string;
  rating?: number;
  contentRating?: string;
  scores?: { imdb?: number; rottenTomatoes?: number; metacritic?: number };
  audioFormat?: string;
  poster?: string; // full URL
  backdrop?: string; // full URL
  status: Status;
};

export const STATUS_LABEL: Record<Status, string> = {
  none: 'Not in library',
  available: 'In library',
  pending: 'Awaiting approval',
  wanted: 'Wanted',
  skipped: 'Not wanted',
  problem: 'Needs attention',
};

const IMG = 'https://image.tmdb.org/t/p';
const CDN_IMAGE_HOSTS = new Set([
  'image.tmdb.org',
  'artworks.thetvdb.com',
  'coverartarchive.org',
  'upload.wikimedia.org',
  'thumb.wikimedia.org',
  'assets.fanart.tv',
  's4.anilist.co',
]);

type ImageCdnConfig = { enabled: boolean; aggregatorUrl: string | null };
let imageCdn: ImageCdnConfig = { enabled: false, aggregatorUrl: null };

export function configureImageCdn(cfg?: ImageCdnConfig | null) {
  imageCdn = cfg?.enabled && cfg.aggregatorUrl
    ? { enabled: true, aggregatorUrl: cfg.aggregatorUrl.replace(/\/+$/, '') }
    : { enabled: false, aggregatorUrl: null };
}

export const getImageCdn = (): ImageCdnConfig => imageCdn;

function rewriteCdnWidth(url: string, width?: number): string {
  if (!width || !Number.isFinite(width) || width <= 0) return url;
  try {
    const u = new URL(url);
    if (u.hostname === 'image.tmdb.org' && /^\/t\/p\/(w\d+|original)\//.test(u.pathname)) {
      const bucket = width <= 185 ? 'w185' : width <= 342 ? 'w342' : width <= 500 ? 'w500' : width <= 780 ? 'w780' : 'original';
      u.pathname = u.pathname.replace(/^\/t\/p\/(w\d+|original)\//, `/t/p/${bucket}/`);
      return u.href;
    }
    if (u.hostname === 'coverartarchive.org') {
      const bucket = width <= 250 ? '250' : width <= 600 ? '500' : '1200';
      u.pathname = u.pathname.replace(/-(250|500|1200)(\.jpg)?$/i, `-${bucket}$2`);
      return u.href;
    }
    if (u.hostname === 'assets.fanart.tv' && width <= 500 && u.pathname.startsWith('/fanart/')) {
      u.pathname = u.pathname.replace(/^\/fanart\//, '/preview/');
      return u.href;
    }
  } catch { /* keep original */ }
  return url;
}

const PROXY_IMAGE_HOSTS = new Set([
  ...CDN_IMAGE_HOSTS,
  'plex.tv',
]);

function isDirectCdnEligible(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && CDN_IMAGE_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function isServerImageHost(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && PROXY_IMAGE_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/** Provider art: served directly from the aggregator / R2 edge CDN when enabled, otherwise cached on the MUSE server disk. */
export const img = (url: string, opts?: { w?: number; fallback?: string | null }) => {
  const trimmed = url.trim();
  if (trimmed.startsWith('/api/')) return trimmed.slice(1);
  if (trimmed.startsWith('api/')) return trimmed;
  if (imageCdn.enabled && imageCdn.aggregatorUrl && !opts?.fallback && isDirectCdnEligible(trimmed)) {
    return `${imageCdn.aggregatorUrl}/v1/img?u=${encodeURIComponent(rewriteCdnWidth(trimmed, opts?.w))}`;
  }
  if (!isServerImageHost(trimmed) && /^https?:\/\//i.test(trimmed)) {
    return `api/music/radio/art?url=${encodeURIComponent(trimmed)}`;
  }
  const params = new URLSearchParams({ u: trimmed });
  if (opts?.w) params.set('w', String(opts.w));
  if (opts?.fallback && opts.fallback !== trimmed) params.set('fallback', opts.fallback);
  return `api/img?${params}`;
};

/** Tracks whether an artwork `src` failed to load, automatically resetting when `src` changes. */
export function useImageFailed(src: string | null | undefined): [boolean, () => void] {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  useEffect(() => {
    setFailedSrc((prev) => (prev && prev !== src ? null : prev));
  }, [src]);
  const failed = Boolean(src && failedSrc === src);
  const onError = () => {
    if (src) setFailedSrc(src);
  };
  return [failed, onError];
}
export const tmdbImg = (size: string, path: string) =>
  path.startsWith('http://') || path.startsWith('https://') ? img(path) : img(`${IMG}/${size}${path}`);

/**
 * Progressive fallback when an image URL fails in the browser:
 * 1. Direct aggregator CDN URL (`https://<agg>/v1/img?u=...`) -> local server proxy (`api/img?proxy=1&u=...`)
 * 2. Local server proxy for public TMDB CDN (`api/img?...u=https://image.tmdb.org/...`) -> direct `https://image.tmdb.org/...`
 */
export function nextImageFallback(src: string): string | null {
  try {
    const base = typeof window !== 'undefined' ? window.location.href : 'http://localhost/';
    const u = new URL(src, base);
    if (u.pathname.endsWith('/v1/img')) {
      const target = u.searchParams.get('u');
      if (target) return `api/img?proxy=1&u=${encodeURIComponent(target)}`;
    }
    if (u.pathname.endsWith('/api/img')) {
      const target = u.searchParams.get('u');
      if (target && target.startsWith('https://image.tmdb.org/t/p/')) return target;
    }
  } catch { /* ignore malformed URL */ }
  return null;
}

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

export type TmdbResult = {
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
    poster: r.poster_path ? tmdbImg('w500', r.poster_path) : undefined,
    backdrop: r.backdrop_path ? tmdbImg('w1280', r.backdrop_path) : undefined,
    status: 'none', // real status comes from the library (library.ts statusOf)
  };
}

export async function tmdb<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`api/tmdb${path}${path.includes('?') ? '&' : '?'}language=en-US`, init);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new Error(body.error ?? body.message ?? `TMDB ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export type Catalog = { live: boolean; trending: Item[]; movies: Item[]; tv: Item[]; upcoming: Item[]; popular: Item[] };

/** What MUSE installs read most this week (from the aggregator), movies and shows together, most installs first. Empty when it can't say. */
async function loadPopular(): Promise<Item[]> {
  type Popular = { titles: (TmdbResult & { installs: number })[] };
  const get = (kind: 'movie' | 'tv') => fetch(`api/popular?kind=${kind}`).then((r) => (r.ok ? (r.json() as Promise<Popular>) : { titles: [] })).catch(() => ({ titles: [] }));
  const [movies, tv] = await Promise.all([get('movie'), get('tv')]);
  return [...movies.titles.map((t) => ({ t, type: 'movie' as const })), ...tv.titles.map((t) => ({ t, type: 'tv' as const }))]
    .filter(({ t }) => t.title || t.name)
    .sort((a, b) => b.t.installs - a.t.installs)
    .slice(0, 20)
    .map(({ t, type }) => fromTmdb(t, type));
}

async function loadCatalog(): Promise<Catalog> {
  type Page = { results: TmdbResult[] };
  const [tr, mv, tv, up, pop] = await Promise.allSettled([
    tmdb<Page>('/trending/all/week'),
    tmdb<Page>('/movie/popular'),
    tmdb<Page>('/tv/popular'),
    tmdb<Page>('/movie/upcoming'),
    loadPopular(),
  ]);
  const ok = (r: PromiseSettledResult<Page>): Page | null => (r.status === 'fulfilled' && Array.isArray(r.value?.results) ? r.value : null);
  const trending = ok(tr);
  const movies = ok(mv);
  const shows = ok(tv);
  const upcoming = ok(up);
  const popular = pop.status === 'fulfilled' ? pop.value : [];
  const typed = (p: Page | null, t?: 'movie' | 'tv') =>
    (p?.results ?? []).filter((r) => t || r.media_type === 'movie' || r.media_type === 'tv').map((r) => fromTmdb(r, t ?? (r.media_type as 'movie' | 'tv')));
  if (trending || movies || shows || upcoming || popular.length) {
    return { live: true, trending: typed(trending), movies: typed(movies, 'movie'), tv: typed(shows, 'tv'), upcoming: typed(upcoming, 'movie'), popular };
  }
  const items = SAMPLE.map((s) => ({ ...s, status: simulatedStatus(s.id) }));
  return {
    live: false,
    trending: items,
    movies: items.filter((i) => i.type === 'movie'),
    tv: items.filter((i) => i.type === 'tv'),
    upcoming: items.slice().reverse(),
    popular: [],
  };
}

let cache: Promise<Catalog> | undefined;

/** What is trending, popular and coming soon. `wanted` false puts off asking until it turns true. */
export function useCatalog(wanted = true): Catalog | undefined {
  const [catalog, setCatalog] = useState<Catalog>();
  useEffect(() => {
    if (!wanted) return;
    let alive = true;
    const req = (cache ??= loadCatalog().then((c) => {
      // Never lock the entire browser session into offline sample mode after a transient startup 429/503.
      if (!c.live) setTimeout(() => { if (cache === req) cache = undefined; }, 15_000);
      return c;
    }));
    req.then((c) => alive && setCatalog(c));
    return () => {
      alive = false;
    };
  }, [wanted]);
  return catalog;
}

export const allItems = (c: Catalog) => {
  const seen = new Map<string, Item>();
  for (const i of [...c.trending, ...c.popular, ...c.movies, ...c.tv, ...c.upcoming]) if (!seen.has(i.id)) seen.set(i.id, i);
  return [...seen.values()];
};
