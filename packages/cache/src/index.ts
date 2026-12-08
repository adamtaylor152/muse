// Ask each provider once: TMDB responses are kept in Postgres, images on disk.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type pg from 'pg';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LIST = /^\/(trending|discover|search)\/|\/(popular|upcoming|now_playing|top_rated|airing_today|on_the_air|changes)$/;
/** How long a copy is used before TMDB is asked again: lists 6 hours, a show still airing a week, anything else a month. */
export const ttlFor = (path: string, body?: unknown) => {
  if (LIST.test(path)) return 6 * HOUR;
  const b = body as { in_production?: boolean; status?: string; muse?: { partial?: boolean } } | undefined;
  if (b?.muse?.partial) return HOUR; // assembled while a provider was down: try again soon
  if (/^\/tv\/\d+$/.test(path) && (b?.in_production || b?.status === 'Returning Series')) return 7 * DAY;
  return 30 * DAY;
};

/** Drops list copies long past their 6 hours (run daily). Title and person pages stay: a month-old copy is re-checked on view. */
export const pruneApiCache = (db: pg.Pool) =>
  db.query(`delete from api_cache where fetched_at < now() - interval '1 day'
            and (key ~ '^tmdb:/(trending|discover|search)/' or key ~ '/(popular|upcoming|now_playing|top_rated|airing_today|on_the_air)\\?')`);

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

export function cachedJson<T>(db: pg.Pool, path: string, query: Record<string, string>, fetchIt: () => Promise<T>, provider = 'tmdb'): Promise<T> {
  const key = `${provider}:${path}?${new URLSearchParams(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)))}`;
  return once(`${dbId(db)}|${key}`, async () => {
    const { rows: [hit] } = await db.query<{ body: T; age: number }>(`select body, extract(epoch from now() - fetched_at)::float8 * 1000 as age from api_cache where key = $1`, [key]);
    if (hit && hit.age < ttlFor(path, hit.body)) return hit.body;
    let body: T;
    try {
      body = await fetchIt();
    } catch (err) {
      if (hit) return hit.body; // TMDB down or rate-limiting: the old copy beats an error page; asked again next view
      throw err;
    }
    await db.query(`insert into api_cache (key, body) values ($1, $2) on conflict (key) do update set body = excluded.body, fetched_at = now()`, [key, JSON.stringify(body)]);
    return body;
  });
}

/** Only the art hosts MUSE links to; anything else would turn the endpoint into an open proxy. */
const IMAGE_HOSTS = new Set(['image.tmdb.org', 'artworks.thetvdb.com', 'coverartarchive.org', 'plex.tv']); // plex.tv: people's avatars
export const imageDir = () => join(process.env.MUSE_CACHE_DIR ?? join(homedir(), '.cache', 'muse'), 'images');

const sniff = (b: Buffer) =>
  b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg'
  : b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG' ? 'image/png'
  : b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp'
  : b.toString('latin1', 0, 3) === 'GIF' ? 'image/gif'
  : null;

export type Image = { status: 200; type: string; body: Buffer } | { status: 400 | 404 | 502 };

/** The image at `url`, downloaded the first time and served from disk after. A missing image is remembered as an empty file. */
export function cachedImage(dir: string, url: string, fetchImpl: typeof fetch): Promise<Image> {
  let u: URL;
  try { u = new URL(url); } catch { return Promise.resolve({ status: 400 }); }
  if (u.protocol !== 'https:' || !IMAGE_HOSTS.has(u.hostname)) return Promise.resolve({ status: 400 });
  const hash = createHash('sha256').update(u.href).digest('hex');
  const file = join(dir, hash.slice(0, 2), hash);
  const serve = (body: Buffer): Image => {
    const type = body.length ? sniff(body) : null;
    return type ? { status: 200, type, body } : { status: 404 };
  };
  return once(file, async () => {
    const hit = await readFile(file).catch(() => null);
    if (hit) return serve(hit);
    const res = await fetchImpl(u.href, { redirect: 'follow' }).catch(() => null);
    if (!res || (!res.ok && res.status !== 404)) return { status: 502 } as const; // not remembered: may work next time
    const body = res.ok ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0);
    if (body.length && !sniff(body)) return { status: 502 } as const;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.part`, body);
    await rename(`${file}.part`, file);
    return serve(body);
  });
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

/**
 * MUSE's shared cloud cache (the aggregator). Calls time out quickly so a slow or missing aggregator costs little;
 * callers then go to the provider themselves, and for a minute after a failure don't wait on it at all.
 * A 404 is an answer ("gone upstream"), not a failure.
 * With a `store` (and no fixed `token`), the install registers once for its own token and keeps it.
 */
export function aggregator(base: string, opts: { token?: string; store?: TokenStore; fetch?: typeof fetch; timeoutMs?: number } = {}) {
  const f = opts.fetch ?? fetch;
  const timeout = () => AbortSignal.timeout(opts.timeoutMs ?? 8000);
  const root = base.replace(/\/+$/, '');
  const store = opts.token ? undefined : opts.store;
  let downUntil = 0;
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
  const ask = async (url: string, body?: object): Promise<Response | undefined> => {
    if (Date.now() < downUntil) return undefined;
    try {
      const t = await currentToken();
      const headers: Record<string, string> = { ...(t ? { authorization: `Bearer ${t}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) };
      const res = await f(url, { signal: timeout(), headers, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
      if (res.headers.has(AGGREGATOR_HEADER)) {
        if (res.status === 401 && store) {
          // The aggregator no longer knows this token (its secret changed): drop it and register again.
          await store.set(null);
          token = undefined;
          return undefined;
        }
        if (res.status === 429 || res.status === 403) {
          downUntil = Date.now() + (res.status === 403 ? 3_600_000 : 60_000);
          return undefined;
        }
        if (res.status < 500) return res;
      }
    } catch { /* unreachable */ }
    downUntil = Date.now() + 60_000;
    return undefined;
  };
  return {
    /** A GET, or with `body` a POST of it as JSON. Throws (with a statusCode) when the aggregator is away or answers an error. */
    async json<T>(path: string, body?: object): Promise<T> {
      const res = await ask(`${root}${path}`, body);
      if (!res) throw Object.assign(new Error('The MUSE aggregator is unavailable'), { statusCode: 502 });
      if (!res.ok) throw Object.assign(new Error(res.status === 404 ? 'Not found on TMDB' : `Aggregator answered ${res.status}`), { statusCode: res.status === 404 ? 404 : 502 });
      return (await res.json()) as T;
    },
    /** A fetch for provider images: through the aggregator, else straight from the image host. */
    imageFetch: (async (url: string | URL | Request, fallbackInit?: RequestInit) => {
      const res = await ask(`${root}/v1/img?u=${encodeURIComponent(String(url))}`);
      return res && (res.ok || res.status === 404) ? res : f(url, fallbackInit);
    }) as typeof fetch,
    /**
     * A fetch for the TMDB client: its reads go to the aggregator, and to TMDB itself (with this install's key, through
     * `direct`) only when the aggregator is away or won't serve that path.
     */
    tmdbFetch: (direct: typeof fetch): typeof fetch => (async (input: string | URL | Request, reqInit?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input));
      if (u.hostname === 'api.themoviedb.org' && u.pathname.startsWith('/3/') && (reqInit?.method ?? 'GET') === 'GET') {
        u.searchParams.delete('api_key');
        const res = await ask(`${root}/v1/tmdb${u.pathname.slice(2)}${u.search}`);
        if (res && (res.ok || res.status === 404)) return res;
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
  'coverartarchive.org': 5,
  'api.tvmaze.com': 2,
  'query.wikidata.org': 1,
  'api.trakt.tv': 3,
};

export { assembleTitle, normTitle, sameTitle, type ImdbTitle, type Match, type Resolve, type Sources } from './title.ts';
