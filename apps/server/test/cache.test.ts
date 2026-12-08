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

test('lists are re-checked after 6 hours, an airing show weekly, everything else monthly', () => {
  const H = 3_600_000, D = 24 * H;
  assert.equal(ttlFor('/trending/all/week'), 6 * H);
  assert.equal(ttlFor('/movie/popular'), 6 * H);
  assert.equal(ttlFor('/search/multi'), 6 * H);
  assert.equal(ttlFor('/movie/550', { status: 'Released' }), 30 * D);
  assert.equal(ttlFor('/person/287', {}), 30 * D);
  assert.equal(ttlFor('/tv/1399', { status: 'Ended', in_production: false }), 30 * D);
  assert.equal(ttlFor('/tv/94997', { status: 'Returning Series', in_production: true }), 7 * D);
  assert.equal(ttlFor('/tv/94998', { status: 'In Production', in_production: true }), 7 * D);
});

test('a TMDB page is fetched once whatever the query order, re-checked when due, and an old copy covers a TMDB outage', { skip }, async () => {
  const asked: string[] = [];
  let down = false;
  const fake = (async (u: string) => {
    const path = new URL(u).pathname;
    asked.push(path);
    if (down) return new Response('busy', { status: 503 });
    const airing = path === '/3/tv/2';
    return new Response(JSON.stringify({ id: 1, n: asked.length, status: airing ? 'Returning Series' : 'Ended', in_production: airing }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const app = buildApp({ db, tmdb: new Tmdb({ apiKey: 'test', fetch: fake }), images });
  const get = async (path: string, q = '') => (await app.inject({ url: `/api/tmdb${path}?${q}` })).json().n;
  const age = (days: number) => db.query(`update api_cache set fetched_at = now() - make_interval(days => $1)`, [days]);

  const [a, b] = await Promise.all([get('/tv/1', 'append_to_response=credits&language=en-US'), get('/tv/1', 'language=en-US&append_to_response=credits')]);
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(await get('/tv/1', 'language=en-US&append_to_response=credits'), 1);
  assert.deepEqual(asked, ['/3/tv/1'], 'one upstream request for three views');

  await get('/tv/2');
  await age(8);
  assert.equal(await get('/tv/1', 'language=en-US&append_to_response=credits'), 1, 'an ended show is kept past a week');
  assert.equal(await get('/tv/2'), 3, 'an airing show is re-checked after a week');
  await age(31);
  assert.equal(await get('/tv/1', 'language=en-US&append_to_response=credits'), 4, 'everything is re-checked after a month');

  await age(31);
  down = true;
  assert.equal(await get('/tv/2'), 3, 'TMDB failing: the old copy is served');
  down = false;
  assert.equal(await get('/tv/2'), asked.length, 'and it is asked again next view'); // after the client's own retries of the 503s

  await get('/trending/all/week');
  await age(400);
  await pruneApiCache(db);
  assert.deepEqual((await db.query(`select key from api_cache order by key`)).rows.map((r) => r.key), ['tmdb:/tv/1?append_to_response=credits&language=en-US', 'tmdb:/tv/2?'], 'cleanup drops old lists only');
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
