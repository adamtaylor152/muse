// Ask each provider once: TMDB responses are kept in Postgres, images on disk.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type pg from 'pg';

const HOUR = 3_600_000;
const LIST = /^\/(trending|discover|search)\/|\/(popular|upcoming|now_playing|top_rated|airing_today|on_the_air)$/;
/** Lists move daily, so they're kept for 6 hours. Title and person pages are fetched once and kept for good. */
export const ttlFor = (path: string) => (LIST.test(path) ? 6 * HOUR : null);

/** Drops list copies long past their 6 hours (run daily). Title and person pages are never dropped. */
export const pruneApiCache = (db: pg.Pool) =>
  db.query(`delete from api_cache where fetched_at < now() - interval '1 day'
            and (key ~ '^tmdb:/(trending|discover|search)/' or key ~ '/(popular|upcoming|now_playing|top_rated|airing_today|on_the_air)\\?')`);

// Concurrent asks for the same thing share one upstream request.
const inflight = new Map<string, Promise<unknown>>();
const once = <T>(key: string, run: () => Promise<T>): Promise<T> => {
  let p = inflight.get(key) as Promise<T> | undefined;
  if (!p) {
    p = run().finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
};

export function cachedJson<T>(db: pg.Pool, path: string, query: Record<string, string>, fetchIt: () => Promise<T>): Promise<T> {
  const key = `tmdb:${path}?${new URLSearchParams(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)))}`;
  return once(key, async () => {
    const ttl = ttlFor(path);
    const { rows } = await db.query<{ body: T }>(`select body from api_cache where key = $1 and ($2::float8 is null or fetched_at > now() - make_interval(secs => $2))`, [key, ttl && ttl / 1000]);
    if (rows[0]) return rows[0].body;
    const body = await fetchIt(); // errors aren't cached: the next view asks again
    await db.query(`insert into api_cache (key, body) values ($1, $2) on conflict (key) do update set body = excluded.body, fetched_at = now()`, [key, JSON.stringify(body)]);
    return body;
  });
}

/** Only the art hosts MUSE links to; anything else would turn the endpoint into an open proxy. */
const IMAGE_HOSTS = new Set(['image.tmdb.org', 'artworks.thetvdb.com', 'coverartarchive.org']);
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
