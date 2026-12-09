// Lists come from the MUSE aggregator: passed through, with plain answers when it's away or a link can't be read.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { AGGREGATOR_HEADER } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('lists')); });
after(async () => { if (url) await drop(); });

test('featured lists, search, links and single lists pass through; IMDb links and missing lists get a plain answer', { skip }, async () => {
  const asked: string[] = [];
  const fake = (async (u: string) => {
    const { pathname, search } = new URL(u);
    asked.push(pathname + search);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { [AGGREGATOR_HEADER]: '1' } });
    if (pathname === '/v1/lists') return json({ lists: [{ id: 'muse-top-movie', source: 'muse', title: 'Top 250 films', count: 250, items: [{ media_type: 'movie', id: 10, rank: 1 }, { media_type: 'movie', id: 11, rank: 2 }] }] });
    if (pathname.startsWith('/v1/title/movie/')) return json({ id: 1, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: pathname.endsWith('/10') ? 'R' : 'G' }] }] } });
    if (pathname === '/v1/lists/search') return json({ lists: [{ id: 'trakt-9', source: 'trakt', title: 'Horror picks', count: 2 }] });
    if (pathname === '/v1/lists/resolve') return search.includes('trakt.tv') ? json({ id: 'trakt-9' }) : json({ error: 'no' }, 404);
    if (pathname === '/v1/lists/trakt-9') return json({ id: 'trakt-9', title: 'Horror picks', items: [{ media_type: 'movie', id: 10, rank: 1 }, { media_type: 'movie', id: 11, rank: 2 }] });
    return json({ error: 'No such list' }, 404);
  }) as typeof fetch;
  const app = buildApp({ db, fetch: fake, aggregator: 'http://agg.test', aggregatorToken: 't' });
  const get = (u: string) => app.inject({ url: u });

  assert.equal((await get('/api/lists')).json().lists[0].id, 'muse-top-movie');
  assert.equal((await get('/api/lists/search?q=horror')).json().lists[0].id, 'trakt-9');
  assert.equal((await get(`/api/lists/resolve?url=${encodeURIComponent('https://trakt.tv/users/sam/lists/horror-picks')}`)).json().id, 'trakt-9');
  assert.equal((await get(`/api/lists/resolve?url=${encodeURIComponent('https://example.com/x')}`)).statusCode, 404);
  const imdb = await get(`/api/lists/resolve?url=${encodeURIComponent('https://www.imdb.com/list/ls055592025/')}`);
  assert.equal(imdb.statusCode, 404);
  assert.match(imdb.json().error, /IMDb/);
  assert.ok(!asked.some((a) => a.includes('imdb')), 'IMDb links aren’t sent on');
  assert.equal((await get('/api/lists/trakt-9')).json().items[0].id, 10);
  assert.equal((await get('/api/lists/trakt-404')).statusCode, 404);
  assert.equal((await get('/api/lists/..%2Fsecret')).statusCode, 400);
  // Someone with a rating cap sees only the titles rated within it.
  await db.query(`insert into app_user (username, password_hash, roles, rating_cap) values ('kid', $1, '{request}', 'PG')`, [await hashPassword('a password')]);
  const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'kid', password: 'a password' } })).headers['set-cookie']).split(';')[0]!;
  const ids = (items: { id: number }[]) => items.map((i) => i.id);
  assert.deepEqual(ids((await app.inject({ url: '/api/lists/trakt-9', headers: { cookie } })).json().items), [11]);
  assert.deepEqual(ids((await app.inject({ url: '/api/lists', headers: { cookie } })).json().lists[0].items), [11]);
  await db.query(`delete from app_user`); // open again for the rest
  await app.close();

  const off = buildApp({ db });
  assert.deepEqual((await off.inject({ url: '/api/lists' })).json(), { lists: [] }, 'no aggregator: no lists, not an error');
  assert.equal((await off.inject({ url: '/api/lists/muse-top-movie' })).statusCode, 503);
  await off.close();
});
