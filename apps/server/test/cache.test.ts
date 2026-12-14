// Provider responses and images are asked for once, then served from MUSE's own copies.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Tmdb } from '@muse/metadata';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { pruneApiCache, throttle, ttlFor } from '@muse/cache';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let images: string;
before(async () => {
  images = await mkdtemp(join(tmpdir(), 'muse-img-'));
  if (url) ({ db, drop } = await testDb('cache'));
});
after(async () => {
  await rm(images, { recursive: true, force: true });
  if (url) await drop();
});

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

test('lists re-check after 6h, airing TV after 14d, recent movies after 30d, and historical records are kept forever', () => {
  const H = 3_600_000, D = 24 * H;
  const recentRelease = new Date(Date.now() - 30 * D).toISOString().slice(0, 10);
  const recentEpDate = new Date(Date.now() - 10 * D).toISOString().slice(0, 10);
  assert.equal(ttlFor('/trending/all/week'), 6 * H);
  assert.equal(ttlFor('/movie/popular'), 6 * H);
  assert.equal(ttlFor('/search/multi'), 6 * H);
  assert.equal(ttlFor('/movie/550', { status: 'Released', release_date: '1999-10-15' }), Number.POSITIVE_INFINITY);
  assert.equal(ttlFor('/movie/999', { status: 'Released', release_date: recentRelease }), 30 * D);
  assert.equal(ttlFor('/movie/998', { status: 'In Production' }), 14 * D);
  assert.equal(ttlFor('/person/287', {}), Number.POSITIVE_INFINITY);
  assert.equal(ttlFor('/collection/10', {}), 30 * D);
  assert.equal(ttlFor('/artwork/movie/550', null), 6 * H);
  assert.equal(ttlFor('/find/tt0137523', { movie_results: [], tv_results: [] }), 24 * H);
  assert.equal(ttlFor('/find/tt0137523', { movie_results: [{ id: 550 }], tv_results: [] }), Number.POSITIVE_INFINITY);
  assert.equal(ttlFor('/tv/1399', { status: 'Ended', in_production: false }), Number.POSITIVE_INFINITY);
  assert.equal(ttlFor('/tv/1399/season/1', { air_date: '2011-04-17', episodes: [{ air_date: '2011-06-19' }] }), Number.POSITIVE_INFINITY);
  assert.equal(ttlFor('/tv/94997/season/2', { air_date: recentEpDate, episodes: [{ air_date: recentEpDate }] }), 7 * D);
  assert.equal(ttlFor('/tv/94997', { status: 'Returning Series', in_production: true }), 14 * D);
  assert.equal(ttlFor('/tv/94998', { status: 'In Production', in_production: true }), 14 * D);
  assert.equal(ttlFor('/movie/550', { status: 'Released', release_date: '1999-10-15', muse: { partial: true } }), 24 * H);
});

test('a TMDB page is fetched once, historical records stay forever, airing shows re-check after 14d, and saved data covers outages & cooldowns', { skip }, async () => {
  const { clearMetadataCooldown, setMetadataCooldown } = await import('../src/jobs.ts');
  clearMetadataCooldown(db);
  const asked: string[] = [];
  let down = false;
  const fake = (async (u: string) => {
    const path = new URL(u).pathname;
    asked.push(path);
    if (down) return new Response('busy', { status: 503 });
    const airing = path === '/3/tv/2';
    return new Response(JSON.stringify({ id: airing ? 2 : 1, n: asked.length, status: airing ? 'Returning Series' : 'Ended', in_production: airing }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const app = buildApp({ db, tmdb: new Tmdb({ apiKey: 'test', fetch: fake }), hasDirectTmdbKey: false, images });
  const get = async (path: string, q = '') => (await app.inject({ url: `/api/tmdb${path}?${q}` })).json().n;
  const age = (days: number) => db.query(`update api_cache set fetched_at = now() - make_interval(days => $1)`, [days]);

  const [a, b] = await Promise.all([get('/tv/1', 'append_to_response=credits&language=en-US'), get('/tv/1', 'language=en-US&append_to_response=credits')]);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(await get('/tv/1', 'language=en-US&append_to_response=credits'), 1);
  assert.deepEqual(asked, ['/3/tv/1'], 'one upstream request for three views');

  await get('/tv/2');
  await age(15);
  assert.equal(await get('/tv/1', 'language=en-US&append_to_response=credits'), 1, 'an ended show is kept forever');
  assert.equal(await get('/tv/2'), 3, 'an airing show is re-checked after 14 days');
  await age(400);
  assert.equal(await get('/tv/1', 'language=en-US&append_to_response=credits'), 1, 'historical ended show is still never re-fetched after 400 days');

  // During an active TMDB cooldown, even a stale airing show serves cached data with zero upstream calls.
  const callsBeforeCooldown = asked.length;
  setMetadataCooldown(db, 60_000);
  assert.equal(await get('/tv/2'), 3, 'cooldown serves stale api_cache immediately without touching TMDB');
  assert.equal(asked.length, callsBeforeCooldown, 'zero upstream calls during cooldown');

  // Even without an api_cache row, saved source_record data is served for /api/title/:kind/:id and /api/tmdb/:kind/:id during cooldown.
  await db.query(
    `insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '550', $1) on conflict do nothing`,
    [JSON.stringify({ id: 550, title: 'Fight Club', poster_path: '/fc.jpg', release_date: '1999-10-15' })],
  );
  const titleFromSource = (await app.inject({ url: '/api/title/movie/550' })).json();
  assert.equal(titleFromSource.title, 'Fight Club');
  const tmdbFromSource = (await app.inject({ url: '/api/tmdb/movie/550' })).json();
  assert.equal(tmdbFromSource.title, 'Fight Club');
  assert.equal(asked.length, callsBeforeCooldown, 'source_record served with zero upstream calls during cooldown');
  clearMetadataCooldown(db);

  await age(31);
  down = true;
  assert.equal(await get('/tv/2'), 3, 'TMDB failing: the old copy is served');
  down = false;
  assert.equal(await get('/tv/2'), asked.length, 'and it is asked again next view'); // after the client's own retries of the 503s

  await get('/trending/all/week');
  await age(400);
  await pruneApiCache(db);
  assert.deepEqual(
    (await db.query(`select key from api_cache order by key`)).rows.map((r) => r.key),
    ['tmdb:/tv/1?append_to_response=credits&language=en-US', 'tmdb:/tv/2?'],
    'cleanup drops old lists only, keeps title records forever, and cooldown source_record fallbacks do not pollute api_cache',
  );
  await app.close();
});

test('images are downloaded once and served from disk; missing ones are remembered; other hosts are refused', { skip }, async () => {
  const asked: string[] = [];
  const fake = (async (u: string) => {
    asked.push(u);
    return u.endsWith('/gone.jpg') ? new Response('nope', { status: 404 }) : new Response(JPEG);
  }) as typeof fetch;
  const app = buildApp({ db, fetch: fake, images });
  const img = (u: string) => app.inject({ url: `/api/img?u=${encodeURIComponent(u)}` });
  const poster = 'https://image.tmdb.org/t/p/w500/abc.jpg';

  const first = await img(poster);
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['content-type'], 'image/jpeg');
  assert.match(String(first.headers['cache-control']), /immutable/);
  assert.deepEqual(first.rawPayload, JPEG);
  assert.deepEqual((await img(poster)).rawPayload, JPEG);
  assert.equal((await img('https://image.tmdb.org/t/p/w500/gone.jpg')).statusCode, 404);
  assert.equal((await img('https://image.tmdb.org/t/p/w500/gone.jpg')).statusCode, 404);
  assert.deepEqual(asked, [poster, 'https://image.tmdb.org/t/p/w500/gone.jpg'], 'each asked for once');

  assert.equal((await img('https://evil.example/x.jpg')).statusCode, 400);
  assert.equal((await img('http://image.tmdb.org/t/p/w500/abc.jpg')).statusCode, 400, 'https only');
  assert.equal((await img('not a url')).statusCode, 400);
  assert.equal(asked.length, 2);
  assert.equal((await img('https://plex.tv/users/u22/avatar?c=1')).statusCode, 200, 'Plex avatars are cached too');
  await app.close();
});

test('provider calls are paced per host, so a burst never hammers one API', async () => {
  const at: Record<string, number[]> = {};
  const start = Date.now();
  const f = throttle((async (u: string) => {
    const host = new URL(u).hostname;
    (at[host] ??= []).push(Date.now() - start);
    return new Response('{}');
  }) as typeof fetch, { 'slow.example': 20 }, 1000);
  await Promise.all([...Array(4)].map((_, i) => f(`https://slow.example/${i}`)).concat([f('https://fast.example/x')]));
  const slow = at['slow.example']!;
  assert.equal(slow.length, 4);
  for (let i = 1; i < slow.length; i++) assert.ok(slow[i]! - slow[i - 1]! >= 45, `spaced ~50ms apart: ${slow}`);
  assert.ok(at['fast.example']![0]! < 30, 'another host isn’t held up');
});
