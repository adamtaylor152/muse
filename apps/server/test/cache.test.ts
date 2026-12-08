// Provider responses and images are asked for once, then served from MUSE's own copies.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Tmdb } from '@muse/metadata';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { pruneApiCache, ttlFor } from '../src/cache.ts';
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

test('lists expire within hours; title and person pages never do', () => {
  assert.equal(ttlFor('/trending/all/week'), 6 * 3_600_000);
  assert.equal(ttlFor('/movie/popular'), 6 * 3_600_000);
  assert.equal(ttlFor('/search/multi'), 6 * 3_600_000);
  assert.equal(ttlFor('/movie/550'), null);
  assert.equal(ttlFor('/person/287'), null);
  assert.equal(ttlFor('/tv/1399/recommendations'), null);
});

test('a TMDB page is fetched once, whatever the query order, and kept for good; lists are refreshed', { skip }, async () => {
  const asked: string[] = [];
  const fake = (async (u: string) => {
    asked.push(new URL(u).pathname);
    return new Response(JSON.stringify({ id: 550, title: 'Fight Club', n: asked.length }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const app = buildApp({ db, tmdb: new Tmdb({ apiKey: 'test', fetch: fake }), images });
  const get = (q: string) => app.inject({ url: `/api/tmdb/movie/550?${q}` });
  const [a, b] = await Promise.all([get('append_to_response=credits&language=en-US'), get('language=en-US&append_to_response=credits')]);
  assert.equal(a.json().title, 'Fight Club');
  assert.deepEqual(b.json(), a.json());
  assert.equal((await get('language=en-US&append_to_response=credits')).json().n, 1);
  assert.deepEqual(asked, ['/3/movie/550'], 'one upstream request for three views');

  await app.inject({ url: '/api/tmdb/trending/all/week' });
  assert.equal(asked.length, 2);
  await db.query(`update api_cache set fetched_at = now() - interval '2 years'`);
  assert.equal((await get('language=en-US&append_to_response=credits')).json().n, 1, 'a title page is never fetched again');
  await app.inject({ url: '/api/tmdb/trending/all/week' });
  assert.deepEqual(asked, ['/3/movie/550', '/3/trending/all/week', '/3/trending/all/week'], 'a stale list is fetched again');

  await db.query(`update api_cache set fetched_at = now() - interval '2 years'`);
  await pruneApiCache(db);
  assert.deepEqual((await db.query(`select key from api_cache`)).rows.map((r) => r.key), ['tmdb:/movie/550?append_to_response=credits&language=en-US'], 'cleanup drops old lists only');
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
  await app.close();
});
