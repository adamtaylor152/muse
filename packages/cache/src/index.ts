// Ask each provider once: TMDB responses are kept in Postgres, images on disk.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** Minimal structural SQL client so `@muse/cache` stays decoupled from `pg.Pool`. */
export type SqlClient = {
  query<T = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const HISTORICAL_DAYS = 180;
const LIST = /^\/(trending|discover|search|lists|charts|fresh|radar)\/|\/(popular|upcoming|now_playing|top_rated|airing_today|on_the_air|changes|discover|fresh-releases|radar)$/;

const isHistoricalDate = (iso?: string | null, minDays = HISTORICAL_DAYS): boolean => {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return false;
  const ts = Date.parse(iso.slice(0, 10));
  return Number.isFinite(ts) && Date.now() - ts >= minDays * DAY;
};

/**
 * How long a cached copy is used before re-checking upstream:
 * - Ephemeral lists/searches: 6 hours
 * - Partial records (secondary provider was down): 24 hours
 * - Airing / in-production TV shows: 14 days (change feed pushes real-time updates in between)
 * - Recent / upcoming movies (< 180 days since release): 30 days
 * - Recent / ongoing TV seasons (< 180 days old or with recent/future episodes): 7 days
 * - Historical records (older movies, ended/canceled TV shows, past seasons, people, collections, /find): kept forever.
 */
export const ttlFor = (path: string, body?: unknown) => {
  if (LIST.test(path)) return 6 * HOUR;
  // Negative / null results must stay retryable so transient failures or newly-added upstream records recover.
  if (body === null || body === undefined) return 6 * HOUR;
  const b = body as {
    in_production?: boolean;
    status?: string;
    release_date?: string | null;
    air_date?: string | null;
    episodes?: { air_date?: string | null }[];
    movie_results?: unknown[];
    tv_results?: unknown[];
    muse?: { partial?: boolean };
  } | undefined;
  if (b?.muse?.partial) return 24 * HOUR; // assembled while a secondary provider was down: retry once a day
  if (/^\/find\//.test(path)) {
    const hasHit = (Array.isArray(b?.movie_results) && b.movie_results.length > 0)
      || (Array.isArray(b?.tv_results) && b.tv_results.length > 0);
    return hasHit ? Number.POSITIVE_INFINITY : 24 * HOUR;
  }
  if (/^\/collection\/\d+$/.test(path)) {
    // Recheck collections monthly so unmonitored franchises still pick up newly-announced sequels (stale copy covers outages).
    return 30 * DAY;
  }
  if (/^\/tv\/\d+$/.test(path)) {
    if (b?.in_production || b?.status === 'Returning Series' || b?.status === 'In Production' || b?.status === 'Planned' || b?.status === 'Pilot') {
      return 14 * DAY;
    }
    // Ended / Canceled / historical TV series: keep forever (feed-sync pushes edits if anything changes).
    return Number.POSITIVE_INFINITY;
  }
  if (/^\/tv\/\d+\/season\/\d+$/.test(path)) {
    const eps = Array.isArray(b?.episodes) ? b.episodes : [];
    const hasRecentOrFutureEp = eps.some((e) => !e.air_date || !isHistoricalDate(e.air_date, 60));
    if (hasRecentOrFutureEp || (!eps.length && !isHistoricalDate(b?.air_date, HISTORICAL_DAYS))) {
      return 7 * DAY;
    }
    return Number.POSITIVE_INFINITY;
  }
  if (/^\/movie\/\d+$/.test(path)) {
    if (b?.status && b.status !== 'Released') return 14 * DAY;
    if (isHistoricalDate(b?.release_date, HISTORICAL_DAYS)) return Number.POSITIVE_INFINITY;
    return 30 * DAY;
  }
  // Historical/reference endpoints (/person, /alternative_titles, positive /artwork, /releases, etc.): keep forever.
  return Number.POSITIVE_INFINITY;
};

/** Drops list copies long past their 6 hours (run daily). Title, season, person, collection, and find records are kept forever. */
export const pruneApiCache = (db: SqlClient) =>
  db.query(`delete from api_cache where fetched_at < now() - interval '1 day'
            and (key ~ '^(tmdb|musicbrainz):/(trending|discover|search)/' or key ~ '/(popular|upcoming|now_playing|top_rated|airing_today|on_the_air)\\?')`);

// Concurrent asks for the same thing share one upstream request (per database: a MUSE and an aggregator in one process stay apart).
const dbIds = new WeakMap<object, number>();
let dbCount = 0;
const dbId = (db: object) => dbIds.get(db) ?? (dbIds.set(db, ++dbCount), dbCount);
const inflight = new Map<string, Promise<unknown>>();
const once = <T>(key: string, run: () => Promise<T>): Promise<T> => {
  let p = inflight.get(key) as Promise<T> | undefined;
  if (!p) {
    p = run().finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
};

export function cachedJson<T>(
  db: SqlClient,
  path: string,
  query: Record<string, string>,
  fetchIt: () => Promise<T>,
  provider = 'tmdb',
  opts?: { preferStale?: boolean; forceRefresh?: boolean },
): Promise<T> {
  const key = `${provider}:${path}?${new URLSearchParams(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)))}`;
  return once(`${dbId(db)}|${key}`, async () => {
    const { rows: [hit] } = await db.query<{ body: T; age: number }>(`select body, extract(epoch from now() - fetched_at)::float8 * 1000 as age from api_cache where key = $1`, [key]);
    if (hit && !opts?.forceRefresh && (opts?.preferStale || hit.age < ttlFor(path, hit.body))) return hit.body;
    let body: T;
    try {
      body = await fetchIt();
    } catch (err) {
      if (hit) return hit.body; // Upstream down or rate-limiting: always serve the saved copy
      throw err;
    }
    if (body === null && hit && hit.body !== null) return hit.body;
    try {
      await db.query(`insert into api_cache (key, body) values ($1, $2) on conflict (key) do update set body = excluded.body, fetched_at = now()`, [key, JSON.stringify(body)]);
    } catch {
      // Cache persistence is best-effort; never fail a successful upstream fetch if api_cache write fails.
    }
    return body;
  });
}

/** Art hosts backed by the shared aggregator & R2 edge CDN (excludes private per-user hosts like plex.tv). */
export const AGGREGATOR_IMAGE_HOSTS = new Set([
  'image.tmdb.org',
  'artworks.thetvdb.com',
  'coverartarchive.org',
  'upload.wikimedia.org',
  'thumb.wikimedia.org',
  'assets.fanart.tv',
  's4.anilist.co',
]);

/** Only the art hosts MUSE links to; anything else would turn the endpoint into an open proxy. */
const IMAGE_HOSTS = new Set([
  ...AGGREGATOR_IMAGE_HOSTS,
  'plex.tv', // plex.tv: people's avatars
]);
const defaultCacheDir = () => {
  if (process.env.MUSE_CACHE_DIR) return process.env.MUSE_CACHE_DIR;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'Muse 360');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Muse360', 'cache');
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'muse');
};
export const imageDir = () => join(defaultCacheDir(), 'images');

/** True when `raw` is an HTTPS artwork URL eligible for direct aggregator / R2 edge CDN delivery. */
export function isAggregatorImageUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && AGGREGATOR_IMAGE_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/** Builds a direct aggregator `/v1/img` edge URL (which 302s to R2 public CDN when mirrored), applying native width rewriting. */
export function aggregatorImageUrl(aggregatorBase: string, raw: string, width?: number): string {
  const effective = rewriteImageWidth(raw, width);
  return `${aggregatorBase.replace(/\/+$/, '')}/v1/img?u=${encodeURIComponent(effective)}`;
}

const sniff = (b: Buffer) =>
  b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG' ? 'image/png'
  : b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp'
  : b.toString('latin1', 0, 3) === 'GIF' ? 'image/gif'
  : b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp' && /^(?:avif|avis|mif1)$/.test(b.toString('latin1', 8, 12)) ? 'image/avif'
  : null;

export type Image = { status: 200; type: string; body: Buffer } | { status: 400 | 404 | 502 };

export type CachedImageOpts = { fallbackUrl?: string; width?: number };

/** Maps an optional requested pixel width to the provider's native thumbnail size (no transcoding binary required). */
export function rewriteImageWidth(url: string, width?: number): string {
  if (!width || !Number.isFinite(width) || width <= 0) return url;
  let u: URL;
  try { u = new URL(url); } catch { return url; }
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
  return url;
}

const isAllowedImageUrl = (raw: string): URL | null => {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && IMAGE_HOSTS.has(u.hostname) ? u : null;
  } catch {
    return null;
  }
};

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 30_000;

async function readBoundedBody(res: Response, maxBytes: number): Promise<Buffer | null> {
  const lenHeader = Number(res.headers.get('content-length'));
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length <= maxBytes ? buf : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** The image at `url`, downloaded the first time and served from disk after. A missing image is remembered as an empty file (re-checked after 24h). */
export async function cachedImage(dir: string, url: string, fetchImpl: typeof fetch, opts?: CachedImageOpts): Promise<Image> {
  const effectiveUrl = rewriteImageWidth(url, opts?.width);
  const u = isAllowedImageUrl(effectiveUrl);
  if (!u) return { status: 400 };

  const candidates: string[] = [u.href];
  const caaSpecific = /^https:\/\/coverartarchive\.org\/release\/([0-9a-f-]+)\/\d+(?:-(250|500|1200))?\.jpg$/i.exec(u.href);
  if (caaSpecific) {
    const autoFb = `https://coverartarchive.org/release/${caaSpecific[1]}/front-${caaSpecific[2] ?? '500'}`;
    if (!candidates.includes(autoFb)) candidates.push(autoFb);
  }
  if (opts?.fallbackUrl) {
    const fb = isAllowedImageUrl(rewriteImageWidth(opts.fallbackUrl, opts.width));
    if (fb && !candidates.includes(fb.href)) candidates.push(fb.href);
  }

  const serve = (body: Buffer): Image => {
    const type = body.length ? sniff(body) : null;
    return type ? { status: 200, type, body } : { status: 404 };
  };

  const fetchAndCacheOne = (href: string): Promise<Image> => {
    const hash = createHash('sha256').update(href).digest('hex');
    const file = join(dir, hash.slice(0, 2), hash);
    return once(file, async () => {
      const hit = await readFile(file).catch(() => null);
      if (hit) {
        // Valid artwork is kept forever; a 0-byte 404 marker is re-checked after 24 hours so newly uploaded covers appear.
        if (hit.length > 0) {
          // Marks it as used, for the size limit (pruneImageCache): many disks do not keep the time a file was last read.
          void utimes(file, new Date(), new Date()).catch(() => undefined);
          return serve(hit);
        }
        const st = await stat(file).catch(() => null);
        if (st && Date.now() - st.mtimeMs < DAY) return serve(hit);
      }
      let result: { kind: 'ok'; body: Buffer } | { kind: 'miss' } | { kind: 'err' };
      try {
        const res = await fetchImpl(href, { redirect: 'follow', signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) });
        if (res.status === 404) {
          result = { kind: 'miss' };
        } else if (!res.ok) {
          result = { kind: 'err' };
        } else {
          const body = await readBoundedBody(res, MAX_IMAGE_BYTES);
          result = body && body.length && sniff(body) ? { kind: 'ok', body } : { kind: 'err' };
        }
      } catch {
        result = { kind: 'err' };
      }
      if (result.kind === 'err') return { status: 502 } as const; // not remembered: may work next time
      const body = result.kind === 'ok' ? result.body : Buffer.alloc(0);
      const part = `${file}.${process.pid}.${Date.now()}.part`;
      try {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(part, body);
        await rename(part, file);
      } catch {
        // Disk full or unwritable cache dir: clean up any partial file and still serve the downloaded bytes.
        await unlink(part).catch(() => undefined);
      }
      return serve(body);
    });
  };

  let hadTransientError = false;
  for (const candidate of candidates) {
    const img = await fetchAndCacheOne(candidate);
    if (img.status === 200) return img;
    if (img.status !== 404) hadTransientError = true;
  }
  return hadTransientError ? { status: 502 } : { status: 404 };
}

/**
 * Keeps the image cache under `maxBytes` (run daily): when it is over, the images not read for longest go until it is
 * a tenth under. An image removed is downloaded again the next time it is shown. Returns what was removed.
 */
export async function pruneImageCache(dir: string, maxBytes: number): Promise<{ files: number; bytes: number }> {
  const all: { path: string; size: number; used: number }[] = [];
  // Walked by hand: a link is neither followed nor removed, so nothing outside the folder can be reached through one.
  const walk = async (folder: string): Promise<void> => {
    for (const e of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const path = join(folder, e.name);
      if (e.isDirectory()) { await walk(path); continue; }
      // A hit marks the file (above); a `.part` still being written is left alone.
      const st = e.isFile() && !e.name.endsWith('.part') ? await stat(path).catch(() => null) : null;
      if (st) all.push({ path, size: st.size, used: Math.max(st.atimeMs, st.mtimeMs) });
    }
  };
  await walk(dir);
  let total = all.reduce((n, f) => n + f.size, 0);
  const gone = { files: 0, bytes: 0 };
  if (total <= maxBytes) return gone;
  for (const f of all.sort((a, b) => a.used - b.used)) {
    if (total <= maxBytes * 0.9) break;
    if (await unlink(f.path).then(() => true, () => false)) { total -= f.size; gone.files++; gone.bytes += f.size; }
  }
  return gone;
}

export type Omdb = { Response?: string; imdbRating?: string; imdbVotes?: string; Metascore?: string; Ratings?: { Source: string; Value: string }[] };
const n = (v: string | undefined) => (v && v !== 'N/A' && Number.isFinite(Number(v.replace(/[,%]/g, ''))) ? Number(v.replace(/[,%]/g, '')) : undefined);
/** OMDb's strings ("8.8", "1,234,567", "79%", "N/A") as numbers; missing scores are left out. */
export function parseOmdb(o: Omdb): { imdb?: number; imdbVotes?: number; rottenTomatoes?: number; metacritic?: number } {
  if (o.Response !== 'True') return {};
  const r = { imdb: n(o.imdbRating), imdbVotes: n(o.imdbVotes), rottenTomatoes: n(o.Ratings?.find((x) => x.Source === 'Rotten Tomatoes')?.Value), metacritic: n(o.Metascore) };
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined));
}

/** Every aggregator answer carries this, so MUSE only trusts the real thing. */
export const AGGREGATOR_HEADER = 'x-muse-aggregator';

export type Aggregator = ReturnType<typeof aggregator>;
/** Where an install keeps the token the aggregator issued it. */
export type TokenStore = { get(): Promise<string | null | undefined>; set(token: string | null): Promise<void> };

const RADIO_BROWSER_HOSTS = new Set([
  'de1.api.radio-browser.info',
  'de2.api.radio-browser.info',
  'nl1.api.radio-browser.info',
  'fi1.api.radio-browser.info',
  'at1.api.radio-browser.info',
  'all.api.radio-browser.info',
]);

/** Maps a public music-provider GET URL to its path under the aggregator's `/v1/music/*` namespace, or null if not proxied. */
export function musicAggregatorPath(u: URL): string | null {
  if (u.hostname === 'musicbrainz.org' && u.pathname.startsWith('/ws/2/')) return `/v1/music/mb${u.pathname.slice(5)}${u.search}`;
  if (u.hostname === 'api.listenbrainz.org' && u.pathname.startsWith('/1/')) return `/v1/music/lb${u.pathname.slice(2)}${u.search}`;
  if (u.hostname === 'labs.api.listenbrainz.org') return `/v1/music/lb-labs${u.pathname}${u.search}`;
  if (u.hostname === 'lrclib.net' && u.pathname.startsWith('/api/')) return `/v1/music/lrclib${u.pathname.slice(4)}${u.search}`;
  if (u.hostname === 'en.wikipedia.org' && u.pathname.startsWith('/api/rest_v1/')) return `/v1/music/wiki${u.pathname.slice(12)}${u.search}`;
  if (u.hostname === 'www.wikidata.org' && u.pathname.startsWith('/wiki/Special:EntityData/')) return `/v1/music/wikidata${u.pathname.slice(24)}${u.search}`;
  if (u.hostname === 'itunes.apple.com' && u.pathname === '/search') return `/v1/music/preview${u.search}`;
  if (RADIO_BROWSER_HOSTS.has(u.hostname) && u.pathname.startsWith('/json/')) return `/v1/music/radio-browser${u.pathname.slice(5)}${u.search}`;
  return null;
}

const getHeaderValue = (headers: HeadersInit | undefined, name: string): string | undefined => {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) {
    const hit = headers.find(([k]) => k.toLowerCase() === target);
    return hit?.[1];
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
};

const hasAuthHeader = (headers?: HeadersInit) => getHeaderValue(headers, 'authorization') !== undefined;

export type TvdbSearchHit = {
  tvdb_id?: string | number;
  id?: string;
  name?: string;
  year?: string;
  country?: string;
  translations?: Record<string, string>;
  aliases?: string[];
  remote_ids?: { id: string; sourceName?: string }[];
};

export type AggregatorArtwork = {
  kind: 'movie' | 'tv' | 'artist' | 'album';
  id: string;
  source: 'fanart' | 'tmdb' | 'caa' | 'none';
  clearLogo: string | null;
  clearArt: string | null;
  banner: string | null;
  thumb: string | null;
  backdrop: string | null;
  discArt: string | null;
  posters: string[];
};

export type AnimeRelationEntry = {
  relationType: string;
  anilistId: number;
  malId: number | null;
  title: string;
  format: string | null;
  status: string | null;
  year: number | null;
  episodes: number | null;
  coverImage: string | null;
};

export type AnimeRelations = {
  anilistId: number;
  malId: number | null;
  title: string;
  nativeTitle: string | null;
  format: string | null;
  status: string | null;
  episodes: number | null;
  durationMin: number | null;
  season: string | null;
  seasonYear: number | null;
  score: number | null;
  popularity: number | null;
  studios: string[];
  bannerImage: string | null;
  coverImage: string | null;
  nextAiringEpisode: { episode: number; airingAt: number; timeUntilAiring: number } | null;
  watchOrder: AnimeRelationEntry[];
};

export type MovieReleaseDates = {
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

export type ArtistEvent = {
  mbid: string;
  name: string;
  type: string | null;
  date: string | null;
  endDate: string | null;
  time: string | null;
  cancelled: boolean;
  venue: string | null;
  address: string | null;
  city: string | null;
  coordinates: { lat: number; lon: number } | null;
  upcoming: boolean;
};

export type ArtistEvents = {
  artistMbid: string;
  upcomingCount: number;
  upcoming: ArtistEvent[];
  past: ArtistEvent[];
};

/** Detects an unimplemented `/v1/*` route on an older aggregator (Fastify's 404 route message or 501) vs a real upstream 404. */
async function isRouteMissing(res: Response): Promise<boolean> {
  if (res.status === 501) return true;
  if (res.status !== 404) return false;
  const ct = res.headers.get('content-type') ?? '';
  if (!ct.includes('application/json')) return false;
  try {
    const body = (await res.clone().json()) as { message?: string };
    return typeof body?.message === 'string' && /^Route [A-Z]+:\/v1\//.test(body.message);
  } catch {
    return false;
  }
}

export type MuseEntityKind = 'movie' | 'series' | 'artist' | 'album' | 'track';

export type MuseEntityCanonical = {
  museId: string;
  kind: MuseEntityKind;
  title: string;
  originalTitle?: string | null;
  year: number | null;
  releaseDate?: string | null;
  firstAirDate?: string | null;
  overview?: string | null;
  runtime?: number | null;
  status?: string | null;
  inProduction?: boolean | null;
  network?: string | null;
  certification?: string | null;
  originalLanguage?: string | null;
  collection?: { id?: number; name: string; posterPath?: string | null; backdropPath?: string | null } | null;
  credits?: unknown;
  /** Production details (studios, networks, countries, budget…), from MuseID compiler 2 on. */
  production?: unknown;
  /** Which version of the aggregator's compiler built this record; 2 added full credits and `production`. */
  compiler?: number;
  genres?: string[];
  posterPath?: string | null;
  backdropPath?: string | null;
  clearLogo?: string | null;
  coverUrl?: string | null;
  voteAverage?: number | null;
  scores?: Record<string, number>;
  ids: {
    muse: string;
    tmdb?: number | null;
    tvdb?: number | null;
    imdb?: string | null;
    tvmaze?: number | null;
    wikidata?: string | null;
    musicbrainz?: string | null;
  };
  seasons?: { season_number: number; name?: string; air_date?: string | null; episode_count?: number; poster_path?: string | null; overview?: string }[];
  revision: number;
};

export type MuseEntityRecord = {
  museId: string;
  kind: MuseEntityKind;
  title: string;
  year: number | null;
  status: 'active' | 'merged' | 'deleted';
  mergedInto: string | null;
  canonical: MuseEntityCanonical;
  revision: number;
};

export type MuseUnitRecord = {
  museId: string;
  entityMuseId: string;
  parentMuseId: string | null;
  kind: 'season' | 'episode' | 'disc' | 'track';
  title: string | null;
  airDate: string | null;
  numbering: Record<string, unknown>;
  canonical: Record<string, unknown>;
  status: 'active' | 'orphaned' | 'merged';
  revision: number;
};

export type CompactMuseUnit = {
  museId: string;
  parentMuseId: string | null;
  kind: 'season' | 'episode' | 'disc' | 'track';
  title: string | null;
  airDate: string | null;
  season: number | null;
  episode: number | null;
  disc: number | null;
  track: number | null;
  tvdbId: number | null;
  tmdbId: number | null;
};

/** Parses Retry-After + cooldownUntil metadata from an aggregator 429/403 response into a typed Error. */
async function buildAggregatorRateLimitError(res: Response, url: string, label: string): Promise<Error> {
  const after = Number(res.headers.get('retry-after'));
  const bodyText = await res.text().catch(() => '');
  const coolMatch = /cooling down until\s+(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2}))/i.exec(bodyText)
    ?? /"cooldownUntil"\s*:\s*"(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2}))"/i.exec(bodyText);
  const parsedUntil = coolMatch ? Date.parse(coolMatch[1]!) : NaN;
  const cooldownUntilMs = Number.isFinite(parsedUntil) && parsedUntil > Date.now()
    ? Math.min(parsedUntil, Date.now() + 24 * 60 * 60_000)
    : undefined;
  const headerRetryAfter = Number.isFinite(after) && after > 0 ? after : undefined;
  const retryAfterSec = cooldownUntilMs !== undefined
    ? Math.max(headerRetryAfter ?? 0, Math.ceil((cooldownUntilMs - Date.now()) / 1000))
    : headerRetryAfter;
  const detail = bodyText.trim() ? `: ${bodyText.slice(0, 200)}` : '';
  return Object.assign(
    new Error(`${label} (${url})${detail}`),
    {
      statusCode: res.status,
      ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
    },
  );
}

/**
 * MUSE's shared cloud cache (the aggregator). Calls time out quickly so a slow or missing aggregator costs little;
 * callers then go to the provider themselves, and for a minute after a failure don't wait on it at all.
 * A 404 is an answer ("gone upstream"), not a failure.
 * With a `store` (and no fixed `token`), the install registers once for its own token and keeps it.
 */
export function aggregator(base: string, opts: { token?: string; store?: TokenStore; fetch?: typeof fetch; fallbackFetch?: typeof fetch; timeoutMs?: number } = {}) {
  const f = opts.fetch ?? fetch;
  const fallback = opts.fallbackFetch ?? f;
  const timeout = (ms = opts.timeoutMs ?? 8000) => AbortSignal.timeout(ms);
  const root = base.replace(/\/+$/, '');
  const store = opts.token ? undefined : opts.store;
  let downUntil = 0;
  // Scope missing-route cooldowns per endpoint family (e.g. /v1/music/artist-art vs /v1/music/acoustid).
  const endpointUnsupportedUntil = new Map<string, number>();
  const endpointKey = (path: string) => {
    const clean = path.split('?')[0] ?? path;
    const parts = clean.split('/').filter(Boolean);
    return `/${parts.slice(0, 3).join('/')}`;
  };
  let token: Promise<string | undefined> | undefined;
  let registerAfter = 0;
  /** This install's token: the fixed one, the kept one, or a new one (then kept). Undefined: ask anonymously. */
  const currentToken = (): Promise<string | undefined> => {
    if (!store) return Promise.resolve(opts.token);
    if (!token && Date.now() >= registerAfter) {
      token = (async () => {
        const kept = await store.get();
        if (kept) return kept;
        const res = await f(`${root}/v1/register`, { method: 'POST', signal: timeout() });
        if (!res.ok || !res.headers.has(AGGREGATOR_HEADER)) throw new Error(`register answered ${res.status}`);
        const issued = ((await res.json()) as { token: string }).token;
        await store.set(issued);
        return issued;
      })().catch(() => {
        registerAfter = Date.now() + 600_000; // anonymous for ten minutes, then try again
        token = undefined;
        return undefined;
      });
    }
    return token ?? Promise.resolve(undefined);
  };
  /** The aggregator's answer, or undefined when it's away (unreachable, an impostor, an error, refusing us): the caller goes direct. */
  const ask = async (
    url: string,
    body?: object,
    askOpts: {
      timeoutMs?: number;
      tripOnTimeout?: boolean;
      tripBreaker?: boolean;
      tripOn429?: boolean;
      tripOn403?: boolean;
      return429?: boolean;
      return403?: boolean;
      return5xx?: boolean;
      allow501?: boolean;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response | undefined> => {
    askOpts.signal?.throwIfAborted();
    const tripBreaker = askOpts.tripBreaker !== false;
    if (tripBreaker && Date.now() < downUntil) return undefined;
    try {
      const t = await currentToken();
      askOpts.signal?.throwIfAborted();
      const headers: Record<string, string> = {
        ...(askOpts.headers ?? {}),
        ...(t ? { authorization: `Bearer ${t}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      };
      const aggTimeout = timeout(askOpts.timeoutMs);
      const signal = askOpts.signal ? AbortSignal.any([askOpts.signal, aggTimeout]) : aggTimeout;
      const res = await f(url, { signal, headers, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
      if (res.headers.has(AGGREGATOR_HEADER)) {
        if (res.status === 401 && store) {
          // The aggregator no longer knows this token (its secret changed): drop it and register again.
          await store.set(null);
          token = undefined;
          return undefined;
        }
        if (res.status === 429) {
          if (tripBreaker && askOpts.tripOn429 !== false) {
            const after = Number(res.headers.get('retry-after'));
            const waitMs = Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 60_000) : 60_000;
            downUntil = Date.now() + waitMs;
          }
          return askOpts.return429 ? res : undefined;
        }
        if (res.status === 403) {
          if (tripBreaker && askOpts.tripOn403 !== false) downUntil = Date.now() + 3_600_000;
          return askOpts.return403 ? res : undefined;
        }
        if (res.status < 500 || (askOpts.allow501 && res.status === 501)) return res;
        if (askOpts.return5xx && res.status >= 500) {
          if (tripBreaker) downUntil = Date.now() + 60_000;
          return res;
        }
      }
    } catch (err) {
      if (askOpts.signal?.aborted) throw askOpts.signal.reason ?? err;
      // A single slow image redirect timing out must not knock out the aggregator for all JSON/TMDB requests.
      if (askOpts.tripOnTimeout === false && (err as { name?: string })?.name === 'TimeoutError') return undefined;
    }
    if (tripBreaker) downUntil = Date.now() + 60_000;
    return undefined;
  };
  return {
    /** Base URL of the aggregator (no trailing slash). */
    url: root,
    /** A GET, or with `body` a POST of it as JSON. Throws (with a statusCode) when the aggregator is away or answers an error. */
    async json<T>(path: string, body?: object, jsonOpts?: { headers?: Record<string, string>; timeoutMs?: number; tripBreaker?: boolean }): Promise<T> {
      const res = await ask(`${root}${path}`, body, {
        headers: jsonOpts?.headers,
        // A long call (a certificate order) mustn't knock the aggregator out for everything else if it runs over.
        ...(jsonOpts?.timeoutMs ? { timeoutMs: jsonOpts.timeoutMs, tripOnTimeout: false } : {}),
        // A side feature's call (a reachability test) can opt out: its failure says nothing about metadata.
        ...(jsonOpts?.tripBreaker === false ? { tripBreaker: false } : {}),
        tripOn429: false,
        tripOn403: false,
        return429: true,
        return403: true,
      });
      if (!res) throw Object.assign(new Error('The MUSE aggregator is unavailable'), { statusCode: 502 });
      if (res.status === 429) {
        const after = Number(res.headers.get('retry-after'));
        const retryAfterSec = Number.isFinite(after) && after > 0 ? after : undefined;
        throw Object.assign(
          new Error('Metadata search is temporarily rate limited. Please wait a moment and try again, or add your own TMDB API key in Settings → Media.'),
          { statusCode: 429, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) },
        );
      }
      if (res.status === 403) {
        throw Object.assign(
          new Error('Metadata service access is temporarily blocked. Check System → Aggregator or add your own TMDB API key in Settings → Media.'),
          { statusCode: 403 },
        );
      }
      if (!res.ok) throw Object.assign(new Error(res.status === 404 ? 'Not found on TMDB' : `Aggregator answered ${res.status}`), { statusCode: res.status === 404 ? 404 : 502 });
      return (await res.json()) as T;
    },
    /**
     * Fetches an assembled `/v1/music/*` JSON endpoint from the aggregator. Returns `undefined` if the aggregator is
     * away or hasn't deployed that music endpoint yet (without tripping the main circuit breaker), so the caller
     * falls back cleanly to `musicFetch` + local Postgres cache.
     */
    async musicJson<T>(path: string, musicOpts?: { throwOnRateLimit?: boolean }): Promise<T | undefined> {
      const key = endpointKey(path);
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const url = `${root}${path}`;
      const res = await ask(url, undefined, {
        allow501: true,
        timeoutMs: Math.max(opts.timeoutMs ?? 8000, 20_000),
        tripBreaker: false,
        tripOnTimeout: false,
        tripOn429: false,
        tripOn403: false,
        return429: Boolean(musicOpts?.throwOnRateLimit),
      });
      if (!res) return undefined;
      if (res.status === 429 && musicOpts?.throwOnRateLimit) {
        throw await buildAggregatorRateLimitError(res, url, 'Music metadata endpoint is temporarily rate limited');
      }
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (res.status === 404) throw Object.assign(new Error('Not found'), { statusCode: 404 });
      if (!res.ok) return undefined;
      return (await res.json()) as T;
    },
    /** Posts to a `/v1/music/*` aggregator endpoint (such as artist-art or acoustid); returns undefined if unavailable/unimplemented. */
    async musicPost<T>(path: string, body: object): Promise<T | undefined> {
      const key = endpointKey(path);
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${path}`, body, {
        allow501: true,
        timeoutMs: Math.max(opts.timeoutMs ?? 8000, 20_000),
        tripBreaker: false,
        tripOnTimeout: false,
        tripOn429: false,
        tripOn403: false,
      });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as T;
    },
    /** Fetches TVDB v4 series record through the aggregator's TVDB key & permanent per-provider store. */
    async tvdbSeries(seriesId: number): Promise<Record<string, unknown> | undefined> {
      const key = '/v1/tvdb/series';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const url = `${root}/v1/tvdb/series/${seriesId}`;
      const res = await ask(url, undefined, {
        allow501: true,
        tripBreaker: false,
        tripOnTimeout: false,
        tripOn429: false,
        tripOn403: false,
        return429: true,
      });
      if (!res) return undefined;
      if (res.status === 429) throw Object.assign(await buildAggregatorRateLimitError(res, url, 'TVDB series lookup is temporarily rate limited'), { provider: 'tvdb' });
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as Record<string, unknown>;
    },
    /** Fetches TVDB v4 episode orderings through the aggregator's TVDB key without ever tripping the shared circuit breaker. */
    async tvdbEpisodes(seriesId: number, order = 'default', page = 0): Promise<{ episodes: Record<string, unknown>[]; hasMore: boolean } | undefined> {
      const url = `${root}/v1/tvdb/series/${seriesId}/episodes/${encodeURIComponent(order)}?page=${page}`;
      const res = await ask(url, undefined, {
        allow501: true,
        tripBreaker: false,
        tripOnTimeout: false,
        tripOn429: false,
        tripOn403: false,
        return429: true,
      });
      if (!res) return undefined;
      if (res.status === 429) throw Object.assign(await buildAggregatorRateLimitError(res, url, 'TVDB episode lookup is temporarily rate limited'), { provider: 'tvdb' });
      if (!res.ok) return undefined;
      return (await res.json()) as { episodes: Record<string, unknown>[]; hasMore: boolean };
    },
    /** Batch-resolves external IDs (TMDB/TVDB/IMDb/MBID/MuseID) into canonical MuseID entities (up to 200 cacheOnly, 50 live). */
    async museResolve(
      items: { provider: string; namespace?: string; value: string; kind?: MuseEntityKind }[],
      resolveOpts: { cacheOnly?: boolean; throwOnRateLimit?: boolean; headers?: Record<string, string> } = {},
    ): Promise<{ requested: number; hydrated: number; cacheHits: number; items: Record<string, MuseEntityRecord | null> } | undefined> {
      const key = '/v1/muse/resolve';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const url = `${root}${key}`;
      const cacheOnly = Boolean(resolveOpts.cacheOnly);
      const maxBatch = cacheOnly ? 200 : 50;
      const slice = items.slice(0, maxBatch);
      const sendOne = async (batch: typeof items) => {
        const res = await ask(url, { items: batch, cacheOnly }, {
          allow501: true,
          timeoutMs: Math.max(opts.timeoutMs ?? 8000, 20_000),
          headers: resolveOpts.headers,
          tripBreaker: false,
          tripOn429: false,
          tripOn403: false,
          return429: true,
          return403: true,
        });
        if (!res) return { status: 0 as const, data: undefined };
        if (res.status === 429 || res.status === 403) {
          if (resolveOpts.throwOnRateLimit) throw await buildAggregatorRateLimitError(res, url, 'MuseID batch resolution is temporarily rate limited');
          return { status: res.status, data: undefined };
        }
        if (await isRouteMissing(res)) {
          endpointUnsupportedUntil.set(key, Date.now() + 300_000);
          return { status: 404 as const, data: undefined };
        }
        if (res.status === 400) return { status: 400 as const, data: undefined };
        if (!res.ok) return { status: res.status, data: undefined };
        const raw = (await res.json()) as { requested?: number; hydrated?: number; cacheHits?: number; items?: Record<string, MuseEntityRecord | null> };
        if (!raw || typeof raw !== 'object' || !raw.items) return { status: 200 as const, data: undefined };
        return {
          status: 200 as const,
          data: {
            requested: typeof raw.requested === 'number' ? raw.requested : batch.length,
            hydrated: typeof raw.hydrated === 'number' ? raw.hydrated : 0,
            cacheHits: typeof raw.cacheHits === 'number' ? raw.cacheHits : 0,
            items: raw.items,
          },
        };
      };

      const first = await sendOne(slice);
      if (first.data) return first.data;
      // Backward compatibility: older aggregators enforce maxItems=50 on /v1/muse/resolve even when cacheOnly=true.
      if (first.status === 400 && slice.length > 50) {
        const mergedItems: Record<string, MuseEntityRecord | null> = {};
        let requested = 0;
        let hydrated = 0;
        let cacheHits = 0;
        for (let i = 0; i < slice.length; i += 50) {
          const part = await sendOne(slice.slice(i, i + 50));
          if (!part.data) return undefined;
          requested += part.data.requested;
          hydrated += part.data.hydrated;
          cacheHits += part.data.cacheHits;
          Object.assign(mergedItems, part.data.items);
        }
        return { requested, hydrated, cacheHits, items: mergedItems };
      }
      return undefined;
    },
    /** Fetches a single canonical MuseID entity (follows merges automatically). */
    async museEntity(museId: string, entityOpts: { units?: boolean; hydrateUnits?: boolean; throwOnRateLimit?: boolean } = {}): Promise<(MuseEntityRecord & { units?: MuseUnitRecord[] }) | undefined> {
      const key = '/v1/muse';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const qs = new URLSearchParams();
      if (entityOpts.units) qs.set('units', '1');
      if (entityOpts.hydrateUnits) qs.set('hydrateUnits', '1');
      const url = `${root}/v1/muse/${encodeURIComponent(museId)}${qs.size ? `?${qs}` : ''}`;
      const res = await ask(url, undefined, {
        allow501: true,
        tripBreaker: false,
        tripOn429: false,
        tripOn403: false,
        return429: true,
        return403: true,
      });
      if (!res) return undefined;
      if (res.status === 429 || res.status === 403) {
        if (entityOpts.throwOnRateLimit !== false && res.status === 429) {
          throw await buildAggregatorRateLimitError(res, url, 'MuseID entity lookup is temporarily rate limited');
        }
        if (entityOpts.throwOnRateLimit && res.status === 403) {
          throw await buildAggregatorRateLimitError(res, url, 'MuseID entity lookup is temporarily blocked');
        }
        return undefined;
      }
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as MuseEntityRecord & { units?: MuseUnitRecord[] };
    },
    /** Fetches canonical child units (seasons/episodes or tracks) for a MuseID. */
    async museUnits(museId: string, unitOpts: { hydrate?: boolean; cacheOnly?: boolean; force?: boolean } = {}): Promise<{ museId: string; kind: MuseEntityKind; count: number; units: MuseUnitRecord[] } | undefined> {
      const key = '/v1/muse/units';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const qs = new URLSearchParams();
      if (unitOpts.hydrate === false) qs.set('hydrate', '0');
      if (unitOpts.cacheOnly) qs.set('cacheOnly', '1');
      if (unitOpts.force) qs.set('force', '1');
      const url = `${root}/v1/muse/${encodeURIComponent(museId)}/units${qs.size ? `?${qs}` : ''}`;
      const res = await ask(url, undefined, {
        allow501: true,
        tripBreaker: false,
        tripOn429: false,
        tripOn403: false,
        return429: true,
      });
      if (!res) return undefined;
      if (res.status === 429) throw await buildAggregatorRateLimitError(res, url, 'MuseID unit lookup is temporarily rate limited');
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as { museId: string; kind: MuseEntityKind; count: number; units: MuseUnitRecord[] };
    },
    /** Batch-fetches compact canonical unit MuseIDs (episodes/seasons/tracks) for up to 50 entities in 1 SQL call (zero upstream quota). */
    async museUnitsBatch(
      museIds: string[],
      batchOpts: { kind?: 'season' | 'episode' | 'disc' | 'track' } = {},
    ): Promise<{ requested: number; matchedEntities: number; items: Record<string, CompactMuseUnit[]>; unsupported?: boolean } | undefined> {
      const key = '/v1/muse/units/batch';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) {
        return { requested: 0, matchedEntities: 0, items: {}, unsupported: true };
      }
      const slice = museIds.slice(0, 50);
      if (!slice.length) return { requested: 0, matchedEntities: 0, items: {} };
      const url = `${root}${key}`;
      const res = await ask(url, { museIds: slice, ...(batchOpts.kind ? { kind: batchOpts.kind } : {}) }, {
        allow501: true,
        timeoutMs: Math.max(opts.timeoutMs ?? 8000, 20_000),
        tripBreaker: false,
        tripOn429: false,
        tripOn403: false,
        return429: true,
        return403: true,
      });
      if (!res) return undefined;
      if (res.status === 429 || res.status === 403) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return { requested: 0, matchedEntities: 0, items: {}, unsupported: true };
      }
      if (!res.ok) return undefined;
      const raw = (await res.json()) as { requested?: number; matchedEntities?: number; items?: Record<string, CompactMuseUnit[]> };
      if (!raw || typeof raw !== 'object' || !raw.items) return undefined;
      return {
        requested: typeof raw.requested === 'number' ? raw.requested : slice.length,
        matchedEntities: typeof raw.matchedEntities === 'number' ? raw.matchedEntities : 0,
        items: raw.items,
      };
    },
    /** Searches TheTVDB v4 through the aggregator's TVDB key & shared cache (no local TVDB_API_KEY needed). */
    async tvdbSearch(
      query: string,
      searchOpts: { type?: 'series' | 'movie'; year?: number; limit?: number } = {},
    ): Promise<TvdbSearchHit[] | undefined> {
      const key = '/v1/tvdb/search';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const clean = query.trim();
      if (!clean) return [];
      const qs = new URLSearchParams({ query: clean });
      if (searchOpts.type) qs.set('type', searchOpts.type);
      if (searchOpts.year) qs.set('year', String(searchOpts.year));
      if (searchOpts.limit) qs.set('limit', String(searchOpts.limit));
      const res = await ask(`${root}${key}?${qs.toString()}`, undefined, {
        allow501: true,
        tripBreaker: false,
        tripOnTimeout: false,
        tripOn429: false,
        tripOn403: false,
      });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      try {
        const parsed = (await res.json()) as { results?: unknown };
        return Array.isArray(parsed?.results) ? (parsed.results as TvdbSearchHit[]) : undefined;
      } catch {
        return undefined;
      }
    },
    /** Looks up Anime ID crosswalk mappings (AniDB ↔ TVDB ↔ TMDB ↔ MAL ↔ AniList ↔ Kitsu ↔ IMDb). */
    async animeMap(provider: string, id: string): Promise<{ matches: Record<string, unknown>[] } | undefined> {
      const res = await ask(`${root}/v1/anime/map/${encodeURIComponent(provider)}/${encodeURIComponent(id)}`);
      if (!res || !res.ok) return undefined;
      return (await res.json()) as { matches: Record<string, unknown>[] };
    },
    /** Fetches transparent ClearLogos, Fanart.tv backdrops/banners, and HD artist portraits. */
    async artwork(kind: 'movie' | 'tv' | 'artist' | 'album', id: string | number, tmdbId?: number): Promise<AggregatorArtwork | undefined> {
      const key = '/v1/artwork';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const qs = tmdbId ? `?tmdb=${encodeURIComponent(String(tmdbId))}` : '';
      const res = await ask(`${root}/v1/artwork/${encodeURIComponent(kind)}/${encodeURIComponent(String(id))}${qs}`, undefined, { allow501: true, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as AggregatorArtwork;
    },
    /** Fetches AniList community score, studios, next airing episode, and Prequel/Sequel/Movie/OVA watch order. */
    async animeRelations(provider: string, id: string | number): Promise<AnimeRelations | undefined> {
      const key = '/v1/anime/relations';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}/v1/anime/relations/${encodeURIComponent(provider)}/${encodeURIComponent(String(id))}`, undefined, { allow501: true, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as AnimeRelations;
    },
    /** Fetches normalized Theatrical, Digital, and Physical (Blu-ray) street dates + streaming providers for a movie. */
    async releaseDates(tmdbId: number, region = 'US'): Promise<MovieReleaseDates | undefined> {
      const key = '/v1/releases/dates';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}/v1/releases/dates/${encodeURIComponent(String(tmdbId))}?region=${encodeURIComponent(region)}`, undefined, { allow501: true, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as MovieReleaseDates;
    },
    /** Fetches upcoming and recent live concerts & tours for an artist by MusicBrainz ID. */
    async artistEvents(mbid: string): Promise<ArtistEvents | undefined> {
      const key = '/v1/music/artist/events';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}/v1/music/artist/${encodeURIComponent(mbid)}/events`, undefined, { allow501: true, tripBreaker: false, tripOnTimeout: false, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as ArtistEvents;
    },
    /** 1-call batch hydration for up to 50 movie/TV titles from the aggregator. */
    async titlesBatch<T = Record<string, unknown>>(
      items: { kind: 'movie' | 'tv'; id: number }[],
      batchOpts: { cacheOnly?: boolean; language?: string; throwOnRateLimit?: boolean; headers?: Record<string, string> } = {},
    ): Promise<{ requested: number; hydrated: number; cacheHits: number; items: Record<string, T | null> } | undefined> {
      const key = '/v1/titles/batch';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const { throwOnRateLimit, headers, ...payloadOpts } = batchOpts;
      const res = await ask(`${root}${key}`, { items: items.slice(0, 50), ...payloadOpts }, {
        allow501: true,
        timeoutMs: Math.max(opts.timeoutMs ?? 8000, 20_000),
        headers,
        tripBreaker: false,
        tripOn429: false,
        tripOn403: false,
        return429: true,
        return403: true,
      });
      if (!res) return undefined;
      if (res.status === 429 || res.status === 403) {
        if (throwOnRateLimit) {
          const after = Number(res.headers.get('retry-after'));
          const bodyText = await res.text().catch(() => '');
          const coolMatch = /cooling down until\s+(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2}))/i.exec(bodyText)
            ?? /"cooldownUntil"\s*:\s*"(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2}))"/i.exec(bodyText);
          const parsedUntil = coolMatch ? Date.parse(coolMatch[1]!) : NaN;
          const cooldownUntilMs = Number.isFinite(parsedUntil) && parsedUntil > Date.now()
            ? Math.min(parsedUntil, Date.now() + 24 * 60 * 60_000)
            : undefined;
          const headerRetryAfter = Number.isFinite(after) && after > 0 ? after : undefined;
          const retryAfterSec = cooldownUntilMs !== undefined
            ? Math.max(headerRetryAfter ?? 0, Math.ceil((cooldownUntilMs - Date.now()) / 1000))
            : headerRetryAfter;
          const detail = bodyText.trim() ? `: ${bodyText.slice(0, 200)}` : '';
          throw Object.assign(
            new Error(`${res.status === 429 ? 'Metadata batch hydration is temporarily rate limited' : 'Metadata batch hydration is temporarily blocked'} (${root}${key})${detail}`),
            {
              statusCode: res.status,
              ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
              ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
            },
          );
        }
        return undefined;
      }
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      const raw = (await res.json()) as {
        requested?: number;
        hydrated?: number;
        cacheHits?: number;
        items?: Record<string, T | null> | (T & { kind?: unknown; id?: unknown })[];
      };
      if (!raw || typeof raw !== 'object' || !raw.items) return undefined;
      let normalized: Record<string, T | null>;
      if (Array.isArray(raw.items)) {
        normalized = {};
        for (const entry of raw.items) {
          if (!entry || typeof entry !== 'object') continue;
          const kind = (entry as { kind?: unknown }).kind;
          const id = (entry as { id?: unknown }).id;
          const requestedId = (entry as { requestedId?: unknown }).requestedId;
          if ((kind === 'movie' || kind === 'tv') && typeof id === 'number' && Number.isFinite(id)) {
            normalized[`${kind}:${id}`] = entry;
          }
          if ((kind === 'movie' || kind === 'tv') && typeof requestedId === 'number' && Number.isFinite(requestedId)) {
            normalized[`${kind}:${requestedId}`] = entry;
          }
        }
      } else if (typeof raw.items === 'object') {
        normalized = raw.items;
      } else {
        return undefined;
      }
      return {
        requested: typeof raw.requested === 'number' ? raw.requested : items.length,
        hydrated: typeof raw.hydrated === 'number' ? raw.hydrated : Object.values(normalized).filter(Boolean).length,
        cacheHits: typeof raw.cacheHits === 'number' ? raw.cacheHits : 0,
        items: normalized,
      };
    },
    /** 1-call batch hydration for up to 50 music artists/albums from the aggregator. */
    async musicBatch<T = Record<string, unknown>>(
      items: { kind: 'artist' | 'album'; mbid: string }[],
    ): Promise<{ requested: number; items: Record<string, T | null> } | undefined> {
      const key = '/v1/music/batch';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${key}`, { items: items.slice(0, 50) }, { allow501: true, timeoutMs: Math.max(opts.timeoutMs ?? 8000, 15_000), tripBreaker: false, tripOnTimeout: false, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as { requested: number; items: Record<string, T | null> };
    },
    /** Fetches collaborative similar artists (ListenBrainz/Last.fm) cached on the shared aggregator. */
    async musicSimilarArtists(
      mbid: string,
      limit = 20,
    ): Promise<{ artistMbid: string; similar: { mbid: string; name: string; score: number; comment?: string | null }[] } | undefined> {
      const key = '/v1/music/similar/artists';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${key}/${encodeURIComponent(mbid)}?limit=${Math.max(1, Math.min(50, limit))}`, undefined, { allow501: true, tripBreaker: false, tripOnTimeout: false, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      try {
        const parsed = (await res.json()) as { artistMbid?: unknown; similar?: unknown };
        if (!parsed || !Array.isArray(parsed.similar)) return undefined;
        return parsed as { artistMbid: string; similar: { mbid: string; name: string; score: number; comment?: string | null }[] };
      } catch {
        return undefined;
      }
    },
    /** Fetches collaborative similar recordings cached on the shared aggregator. */
    async musicSimilarRecordings(
      mbid: string,
      limit = 20,
    ): Promise<{ recordingMbid: string; similar: { mbid: string; title: string; artist: string; artistMbid?: string | null; score: number }[] } | undefined> {
      const key = '/v1/music/similar/recordings';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${key}/${encodeURIComponent(mbid)}?limit=${Math.max(1, Math.min(50, limit))}`, undefined, { allow501: true, tripBreaker: false, tripOnTimeout: false, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      try {
        const parsed = (await res.json()) as { recordingMbid?: unknown; similar?: unknown };
        if (!parsed || !Array.isArray(parsed.similar)) return undefined;
        return parsed as { recordingMbid: string; similar: { mbid: string; title: string; artist: string; artistMbid?: string | null; score: number }[] };
      } catch {
        return undefined;
      }
    },
    /** Searches the live Internet Radio directory through the shared aggregator cache. */
    async musicRadioDirectory<T = { stations: Record<string, unknown>[] }>(params: {
      q?: string;
      tag?: string;
      country?: string;
      limit?: number;
    }): Promise<T | undefined> {
      const key = '/v1/music/radio/directory';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const qs = new URLSearchParams();
      if (params.q) qs.set('q', params.q);
      if (params.tag) qs.set('tag', params.tag);
      if (params.country) qs.set('country', params.country);
      if (params.limit) qs.set('limit', String(params.limit));
      const res = await ask(`${root}${key}${qs.toString() ? `?${qs.toString()}` : ''}`, undefined, { allow501: true, tripBreaker: false, tripOnTimeout: false, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      try {
        const parsed = (await res.json()) as { stations?: unknown };
        if (!parsed || !Array.isArray(parsed.stations)) return undefined;
        return parsed as T;
      } catch {
        return undefined;
      }
    },
    /** Fetches synced/plain lyrics (including word-level ELRC) through the shared aggregator LRCLIB cache. */
    async musicLyrics(params: {
      artist: string;
      title: string;
      album?: string;
      duration?: number;
    }): Promise<{ found?: boolean; syncedLyrics: string | null; plainLyrics: string | null; instrumental?: boolean; hasWordTiming?: boolean } | undefined> {
      const key = '/v1/music/lyrics';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const qs = new URLSearchParams({ artist: params.artist, track: params.title, title: params.title });
      if (params.album) qs.set('album', params.album);
      if (params.duration) qs.set('duration', String(Math.round(params.duration)));
      const res = await ask(`${root}${key}?${qs.toString()}`, undefined, { allow501: true, tripBreaker: false, tripOnTimeout: false, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      try {
        const parsed = (await res.json()) as { syncedLyrics?: unknown; plainLyrics?: unknown };
        if (!parsed || typeof parsed !== 'object') return undefined;
        return parsed as { found?: boolean; syncedLyrics: string | null; plainLyrics: string | null; instrumental?: boolean; hasWordTiming?: boolean };
      } catch {
        return undefined;
      }
    },
    /** Fetches store-once audio features (BPM, musical key, scale, loudness, ReplayGain) from the aggregator. */
    async musicFeatures(mbid: string): Promise<{ mbid: string; found: boolean; bpm: number | null; key: string | null; scale: string | null; replayGainDb: number | null; loudnessDb: number | null } | undefined> {
      const key = '/v1/music/features';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${key}/${encodeURIComponent(mbid)}`, undefined, { allow501: true, tripBreaker: false, tripOnTimeout: false, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      try {
        return (await res.json()) as { mbid: string; found: boolean; bpm: number | null; key: string | null; scale: string | null; replayGainDb: number | null; loudnessDb: number | null };
      } catch {
        return undefined;
      }
    },
    /** Fetches store-once HD artist banners, backgrounds, logos & thumbnails (R2-resolved) from the aggregator. */
    async musicBanners(mbid: string): Promise<{ mbid: string; banner: string | null; background: string | null; logo: string | null; thumb: string | null; backgrounds: string[] } | undefined> {
      const key = '/v1/music/banners';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${key}/${encodeURIComponent(mbid)}`, undefined, { allow501: true, tripBreaker: false, tripOnTimeout: false, tripOn429: false, tripOn403: false });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      try {
        return (await res.json()) as { mbid: string; banner: string | null; background: string | null; logo: string | null; thumb: string | null; backgrounds: string[] };
      } catch {
        return undefined;
      }
    },
    /** Lists available subtitle providers from the aggregator; returns undefined if unavailable or not deployed yet. */
    async subtitlesProviders(): Promise<{ providers: { name: string; configured: boolean; available: boolean; cooldownRemainingSec: number }[] } | undefined> {
      const key = '/v1/subtitles/providers';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${key}`, undefined, { allow501: true });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as { providers: { name: string; configured: boolean; available: boolean; cooldownRemainingSec: number }[] };
    },
    /** Searches multi-provider subtitles through the aggregator's shared cache (zero local API key needed). */
    async subtitlesSearch<T = { language: string; providersQueried: string[]; results: Record<string, unknown>[] }>(params: Record<string, string>): Promise<T | undefined> {
      const key = '/v1/subtitles/search';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const qs = new URLSearchParams(params).toString();
      const res = await ask(`${root}${key}?${qs}`, undefined, { allow501: true, timeoutMs: Math.max(opts.timeoutMs ?? 8000, 12_000) });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as T;
    },
    /** Downloads a subtitle candidate through the aggregator (cached once in Postgres for all installs). */
    async subtitlesDownload(id: string, format: 'srt' | 'ass' | 'vtt' = 'srt'): Promise<{ id: string; provider: string; format: 'srt' | 'ass' | 'vtt'; content: string; cached?: boolean } | undefined> {
      const key = '/v1/subtitles/download';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${key}`, { id, format }, { allow501: true, timeoutMs: Math.max(opts.timeoutMs ?? 8000, 15_000) });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as { id: string; provider: string; format: 'srt' | 'ass' | 'vtt'; content: string; cached?: boolean };
    },
    /** Fetches versioned TRaSH-aligned community quality rule packs from the aggregator. */
    async qualityPacks<T = { version: string; packs: Record<string, unknown>[] }>(): Promise<T | undefined> {
      const key = '/v1/quality-packs';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${key}`, undefined, { allow501: true });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as T;
    },
    /** Fetches cached XEM scene-to-TVDB season/episode range mappings from the aggregator. */
    async xemMap<T = { tvdbId: number; source: 'xem' | 'builtin' | 'none'; rules: Record<string, unknown>[] }>(tvdbId: number, origin: 'tvdb' | 'scene' | 'anidb' = 'tvdb'): Promise<T | undefined> {
      const key = '/v1/xem/map';
      if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) return undefined;
      const res = await ask(`${root}${key}?tvdb=${encodeURIComponent(String(tvdbId))}&origin=${encodeURIComponent(origin)}`, undefined, { allow501: true });
      if (!res) return undefined;
      if (await isRouteMissing(res)) {
        endpointUnsupportedUntil.set(key, Date.now() + 300_000);
        return undefined;
      }
      if (!res.ok) return undefined;
      return (await res.json()) as T;
    },
    /** Reads public non-secret upstream quota telemetry from GET /v1/quotas without tripping the metadata breaker. */
    async quotas<T = { day: string; buckets: Record<string, unknown>[] }>(): Promise<T | undefined> {
      const res = await ask(`${root}/v1/quotas`, undefined, { allow501: true, tripBreaker: false });
      if (!res || !res.ok) return undefined;
      return (await res.json()) as T;
    },
    /** Reads protected operational telemetry from GET /v1/admin/stats using the operator's ADMIN_TOKEN. */
    async adminStats<T = Record<string, unknown>>(adminToken: string): Promise<T> {
      const res = await f(`${root}/v1/admin/stats`, { headers: { authorization: `Bearer ${adminToken}` }, signal: timeout() });
      if (!res.ok) throw Object.assign(new Error(`Aggregator admin stats answered ${res.status}`), { statusCode: res.status === 401 || res.status === 404 ? res.status : 502 });
      return (await res.json()) as T;
    },
    /** Triggers an on-demand aggregator refresh via POST /v1/admin/refresh using the operator's ADMIN_TOKEN. */
    async adminRefresh<T = Record<string, unknown>>(
      adminToken: string,
      target: 'all' | 'music' | 'lists' | 'anime' | 'imdb' | 'packs' | 'hygiene' | 'r2' | 'art' | 'evict' | 'digest' = 'all',
    ): Promise<T> {
      const res = await f(`${root}/v1/admin/refresh`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ target }),
        signal: timeout(60_000),
      });
      if (!res.ok) throw Object.assign(new Error(`Aggregator refresh answered ${res.status}`), { statusCode: res.status === 401 || res.status === 404 ? res.status : 502 });
      return (await res.json()) as T;
    },
    /** Lists flagged and revoked installs from GET /v1/admin/installs. */
    async adminInstalls<T = { flagged: { id: string; reason: string; revoked: boolean; flaggedAt: string }[]; revoked: { id: string; reason: string; revokedAt: string }[] }>(
      adminToken: string,
    ): Promise<T> {
      const res = await f(`${root}/v1/admin/installs`, { headers: { authorization: `Bearer ${adminToken}` }, signal: timeout() });
      if (!res.ok) throw Object.assign(new Error(`Aggregator installs answered ${res.status}`), { statusCode: res.status === 401 || res.status === 404 ? res.status : 502 });
      return (await res.json()) as T;
    },
    /** Unflags (and unrevokes) an install via POST /v1/admin/installs/:id/unflag. */
    async adminUnflagInstall<T = { ok: boolean; id: string }>(adminToken: string, id: string): Promise<T> {
      const res = await f(`${root}/v1/admin/installs/${encodeURIComponent(id)}/unflag`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        signal: timeout(),
      });
      if (!res.ok) throw Object.assign(new Error(`Aggregator unflag answered ${res.status}`), { statusCode: res.status === 401 || res.status === 404 ? res.status : 502 });
      return (await res.json()) as T;
    },
    /** Revokes an install via POST /v1/admin/installs/:id/revoke. */
    async adminRevokeInstall<T = { ok: boolean; id: string }>(adminToken: string, id: string, reason?: string): Promise<T> {
      const res = await f(`${root}/v1/admin/installs/${encodeURIComponent(id)}/revoke`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(reason ? { reason } : {}),
        signal: timeout(),
      });
      if (!res.ok) throw Object.assign(new Error(`Aggregator revoke answered ${res.status}`), { statusCode: res.status === 401 || res.status === 404 ? res.status : 502 });
      return (await res.json()) as T;
    },
    /** Sends or previews the Discord ops digest via POST /v1/admin/digest. */
    async adminDigest<T = { ok: boolean; sent: boolean; content: string }>(adminToken: string, dryRun = false): Promise<T> {
      const res = await f(`${root}/v1/admin/digest${dryRun ? '?dryRun=1' : ''}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}` },
        signal: timeout(15_000),
      });
      if (!res.ok) throw Object.assign(new Error(`Aggregator digest answered ${res.status}`), { statusCode: res.status === 401 || res.status === 404 ? res.status : 502 });
      return (await res.json()) as T;
    },
    /** A fetch for provider images: through the aggregator (15s timeout for slow archive.org redirects), else straight from the image host. */
    imageFetch: (async (url: string | URL | Request, fallbackInit?: RequestInit) => {
      const signal = fallbackInit?.signal ?? (url instanceof Request ? url.signal : undefined);
      const res = await ask(`${root}/v1/img?direct=1&u=${encodeURIComponent(String(url))}`, undefined, {
        timeoutMs: Math.max(opts.timeoutMs ?? 8000, 15_000),
        tripOnTimeout: false,
        tripOn429: false,
        tripOn403: false,
        signal: signal ?? undefined,
      });
      return res && res.ok ? res : fallback(url, fallbackInit);
    }) as typeof fetch,
    /**
     * A fetch for the TMDB client: its reads go to the aggregator, and to TMDB itself (with this install's key, through
     * `direct`) only when the aggregator is away or won't serve that path AND this install has its own TMDB key.
     */
    tmdbFetch: (direct: typeof fetch, tmdbOpts?: { hasDirectKey?: boolean }): typeof fetch => (async (input: string | URL | Request, reqInit?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input));
      if (u.hostname === 'api.themoviedb.org' && u.pathname.startsWith('/3/') && (reqInit?.method ?? 'GET') === 'GET') {
        const hasDirectKey = tmdbOpts?.hasDirectKey ?? true;
        u.searchParams.delete('api_key');
        const signal = reqInit?.signal ?? (input instanceof Request ? input.signal : undefined);
        const reqHeaders = reqInit?.headers ?? (input instanceof Request ? input.headers : undefined);
        const purpose = getHeaderValue(reqHeaders, 'x-muse-purpose');
        const aggUrl = `${root}/v1/tmdb${u.pathname.slice(2)}${u.search}`;
        const annotate = async (r: Response, noRetry: boolean) => {
          const h = new Headers(r.headers);
          if (!h.has('x-muse-routed-url')) h.set('x-muse-routed-url', aggUrl);
          if (noRetry) h.set('x-muse-no-retry', '1');
          return new Response(await r.arrayBuffer(), { status: r.status, statusText: r.statusText, headers: h });
        };
        const res = await ask(aggUrl, undefined, {
          signal: signal ?? undefined,
          headers: purpose ? { 'x-muse-purpose': purpose } : undefined,
          timeoutMs: Math.max(opts.timeoutMs ?? 8000, 15_000),
          tripOn429: hasDirectKey,
          tripOn403: hasDirectKey,
          return429: !hasDirectKey,
          return403: !hasDirectKey,
          return5xx: !hasDirectKey,
        });
        if (res && res.ok) return res;
        if (res && res.status === 404) {
          // Only pass through genuine JSON TMDB/aggregator not-found responses; ignore Fastify missing-route 404s or HTML/proxy 404s.
          const ct = res.headers.get('content-type') ?? '';
          if (ct.includes('application/json') && !(await isRouteMissing(res))) return annotate(res, false);
        }
        if (res && !hasDirectKey && (res.status === 429 || res.status === 403 || res.status >= 500)) {
          return annotate(res, res.status >= 500);
        }
        if (!hasDirectKey) {
          return new Response(
            JSON.stringify({ status_message: 'Metadata service is temporarily unavailable via the aggregator. Try again shortly or add your own TMDB API key in Settings → Media.' }),
            { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '60', 'x-muse-no-retry': '1', 'x-muse-routed-url': aggUrl } },
          );
        }
      }
      return direct(input, reqInit);
    }) as typeof fetch,
    /**
     * A fetch for music metadata providers (MusicBrainz, ListenBrainz, LRCLIB, Wikipedia/Wikidata, iTunes previews,
     * Radio Browser): public GET reads always go through the aggregator's `/v1/music/*` cache. By default
     * (`allowDirectFallback: false`), outages, 429/403 rate limits, or upstream 5xx responses never silently bypass
     * the aggregator to hammer upstream providers directly, and never trip the shared TMDB circuit breaker.
     */
    musicFetch: (direct: typeof fetch, musicOpts?: { allowDirectFallback?: boolean }): typeof fetch => (async (input: string | URL | Request, reqInit?: RequestInit) => {
      const method = (reqInit?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const headers = reqInit?.headers ?? (input instanceof Request ? input.headers : undefined);
      const signal = reqInit?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (method === 'GET' && !hasAuthHeader(headers)) {
        const u = new URL(input instanceof Request ? input.url : String(input));
        const aggPath = musicAggregatorPath(u);
        if (aggPath) {
          const allowDirectFallback = musicOpts?.allowDirectFallback ?? false;
          const aggUrl = `${root}${aggPath}`;
          const key = endpointKey(aggPath);
          if (Date.now() < (endpointUnsupportedUntil.get(key) ?? 0)) {
            if (allowDirectFallback) return direct(input, reqInit);
            return new Response(
              JSON.stringify({ error: 'Music metadata endpoint is temporarily unavailable via the aggregator. Try again shortly.' }),
              { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '60', 'x-muse-no-retry': '1', 'x-muse-routed-url': aggUrl } },
            );
          }
          const res = await ask(aggUrl, undefined, {
            allow501: true,
            timeoutMs: Math.max(opts.timeoutMs ?? 8000, 20_000),
            tripBreaker: false,
            tripOnTimeout: false,
            tripOn429: false,
            tripOn403: false,
            return429: true,
            return403: true,
            return5xx: !allowDirectFallback,
            signal: signal ?? undefined,
          });
          if (res) {
            if (await isRouteMissing(res)) {
              endpointUnsupportedUntil.set(key, Date.now() + 300_000);
              if (allowDirectFallback) return direct(input, reqInit);
              return new Response(
                JSON.stringify({ error: 'Music metadata endpoint is temporarily unavailable via the aggregator. Try again shortly.' }),
                { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '60', 'x-muse-no-retry': '1', 'x-muse-routed-url': aggUrl } },
              );
            }
            if (res.ok) return res;
            if (res.status === 404 || res.status === 429 || res.status === 403 || (!allowDirectFallback && res.status >= 500)) {
              const h = new Headers(res.headers);
              if (!h.has('x-muse-routed-url')) h.set('x-muse-routed-url', aggUrl);
              if (res.status >= 500) h.set('x-muse-no-retry', '1');
              return new Response(await res.arrayBuffer(), { status: res.status, statusText: res.statusText, headers: h });
            }
          }
          if (allowDirectFallback) return direct(input, reqInit);
          return new Response(
            JSON.stringify({ error: 'Music metadata service is temporarily unavailable via the aggregator. Try again shortly.' }),
            { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '60', 'x-muse-no-retry': '1', 'x-muse-routed-url': aggUrl } },
          );
        }
      }
      return direct(input, reqInit);
    }) as typeof fetch,
  };
}

/**
 * Paces requests per host, at most `perSecond[host]` (else `fallback`) a second, queueing the rest: the providers'
 * licences ask us not to hammer their APIs. Shared by everything that uses the returned fetch in this process.
 */
export function throttle(f: typeof fetch, perSecond: Record<string, number>, fallback = 10): typeof fetch {
  const next = new Map<string, number>();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
    const gap = 1000 / (perSecond[host] ?? fallback);
    const now = Date.now();
    const at = Math.max(now, next.get(host) ?? 0);
    next.set(host, at + gap);
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
    return f(input, init);
  }) as typeof fetch;
}

/** How fast MUSE and the aggregator may call each provider (requests a second). Well under each one's published limit. */
export const PROVIDER_RATES: Record<string, number> = {
  'api.themoviedb.org': 10,
  'image.tmdb.org': 20,
  'www.omdbapi.com': 2,
  'api4.thetvdb.com': 5,
  'artworks.thetvdb.com': 10,
  'musicbrainz.org': 1,
  'coverartarchive.org': 5,
  'api.listenbrainz.org': 2,
  'labs.api.listenbrainz.org': 2,
  'en.wikipedia.org': 5,
  'upload.wikimedia.org': 10,
  'thumb.wikimedia.org': 10,
  'www.wikidata.org': 1,
  'lrclib.net': 5,
  'itunes.apple.com': 4,
  'api.tvmaze.com': 2,
  'query.wikidata.org': 1,
  'api.trakt.tv': 3,
  'auth.trakt.tv': 3,
  'api.opensubtitles.com': 4,
  'api.subdl.com': 4,
  'www.podnapisi.net': 2,
  'feed.animetosho.org': 2,
  'assets.fanart.tv': 10,
  's4.anilist.co': 10,
  'de1.api.radio-browser.info': 5,
  'de2.api.radio-browser.info': 5,
  'nl1.api.radio-browser.info': 5,
  'fi1.api.radio-browser.info': 5,
  'at1.api.radio-browser.info': 5,
  'all.api.radio-browser.info': 5,
};

export { assembleTitle, normTitle, sameTitle, type ImdbTitle, type Match, type Resolve, type Sources } from './title.ts';
