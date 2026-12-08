import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Tmdb } from '@muse/metadata';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { setSetting } from '../src/jobs.ts';
import { savePlexToken } from '../src/identity.ts';
import { syncWatchlists } from '../src/watchlist.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('watchlist')); });
after(async () => { if (url) await drop(); });

const tmdb = new Tmdb({
  apiKey: 'x',
  fetch: async (input) => {
    const p = new URL(String(input)).pathname;
    if (p.endsWith('/movie/862')) return Response.json({ id: 862, title: 'Toy Story', release_date: '1995-11-22', poster_path: '/toy.jpg', external_ids: {}, release_dates: { results: [] } });
    if (p.endsWith('/movie/603')) return Response.json({ id: 603, title: 'The Matrix', release_date: '1999-03-31', poster_path: '/matrix.jpg', external_ids: {}, release_dates: { results: [] } });
    if (p.endsWith('/tv/1399')) return Response.json({ id: 1399, name: 'Game of Thrones', first_air_date: '2011-04-17', external_ids: {}, content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-MA' }] } });
    return Response.json({}, { status: 404 });
  },
});

// A Plex discover provider with one watchlist per token, that can be added to and taken from.
const lists: Record<string, Map<string, { ratingKey: string; type: string; title: string; Guid?: { id: string }[] }>> = {};
const KEYS: Record<string, string> = { 'tmdb://862': 'a', 'tmdb://1399': 'b', 'tmdb://603': 'm' };
const TITLES: Record<string, [string, string, string]> = { a: ['movie', 'Toy Story', '862'], b: ['show', 'Game of Thrones', '1399'], m: ['movie', 'The Matrix', '603'] };
let plexDown = false;
let reads = 0;
const plex = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  if (u.host !== 'discover.provider.plex.tv') return new Response('not found', { status: 404 });
  if (plexDown) return new Response('unavailable', { status: 503 });
  const token = new Headers(init?.headers).get('x-plex-token')!;
  const list = (lists[token] ??= new Map());
  if (u.pathname === '/library/sections/watchlist/all') {
    reads++;
    return Response.json({ MediaContainer: { totalSize: list.size, Metadata: [...list.values()] } });
  }
  if (u.pathname === '/library/metadata/matches') {
    const rk = KEYS[u.searchParams.get('guid')!];
    return Response.json({ MediaContainer: { Metadata: rk ? [{ ratingKey: rk }] : [] } });
  }
  const rk = u.searchParams.get('ratingKey')!;
  if (u.pathname === '/actions/addToWatchlist') {
    const [type, title, id] = TITLES[rk]!;
    list.set(rk, { ratingKey: rk, type, title, Guid: [{ id: `tmdb://${id}` }] });
    return new Response(null, { status: 200 });
  }
  if (u.pathname === '/actions/removeFromWatchlist') { list.delete(rk); return new Response(null, { status: 200 }); }
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

const titles = async (userId: string) => (await db.query(`select title, source, plex_key is not null as plex from watchlist_item where user_id = $1 and removed_at is null order by title`, [userId])).rows;

test('watchlists: Plex comes in, MUSE adds and removals reach Plex, and what’s added becomes requests under the user’s own rules', { skip }, async () => {
  const app = buildApp({ db, tmdb, fetch: plex });
  const { rows: [kid] } = await db.query(`insert into app_user (username, password_hash, roles, rating_cap, plex_id) values ('kid', $1, '{request}', 'PG-13', '501') returning id`, [await hashPassword('kid password')]);
  const { rows: [off] } = await db.query(`insert into app_user (username, roles, plex_id) values ('off', '{request}', '502') returning id`);
  const { rows: [solo] } = await db.query(`insert into app_user (username, password_hash, roles) values ('solo', $1, '{request}') returning id`, [await hashPassword('solo password')]);
  await savePlexToken(db, kid.id, 'kid-token');
  await savePlexToken(db, off.id, 'off-token');
  lists['kid-token'] = new Map([['a', { ratingKey: 'a', type: 'movie', title: 'Toy Story', Guid: [{ id: 'tmdb://862' }] }], ['b', { ratingKey: 'b', type: 'show', title: 'Game of Thrones', Guid: [{ id: 'tmdb://1399' }] }],
    ['c', { ratingKey: 'c', type: 'movie', title: 'No ids here' }]]);
  await setSetting(db, `watchlist:${kid.id}`, true);
  await setSetting(db, `watchlist.seen:${off.id}`, ['movie:862']); // from the old Plex-only sync

  // Plex → MUSE, for everyone with Plex linked; requests only for people who turned it on.
  await syncWatchlists(db, tmdb, plex);
  assert.equal(reads, 2, 'both linked people are read');
  assert.deepEqual(await titles(kid.id), [{ title: 'Game of Thrones', source: 'plex', plex: true }, { title: 'Toy Story', source: 'plex', plex: true }], 'a title without a TMDB ID stays on Plex');
  assert.deepEqual(await titles(off.id), []);
  const reqs = (await db.query(`select w.title, r.status, r.note from request r join work w on w.id = r.work_id`)).rows;
  assert.deepEqual(reqs, [{ title: 'Toy Story', status: 'pending', note: 'From their watchlist' }], 'TV-MA is above the kid’s rating cap');
  await db.query(`update request set status = 'declined'`);
  await syncWatchlists(db, tmdb, plex);
  assert.equal((await db.query(`select count(*)::int as n from request`)).rows[0].n, 1, 'a declined title isn’t asked for again');

  // Through the API: add in MUSE → on Plex straight away; the list shows artwork.
  const login = async (username: string, password: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })).headers['set-cookie']).split(';')[0]! });
  const k = await login('kid', 'kid password');
  const add = await app.inject({ method: 'PUT', url: '/api/watchlist/movie/603', headers: k });
  assert.deepEqual(add.json(), { type: 'movie', tmdbId: 603, title: 'The Matrix', onPlex: true });
  assert.ok(lists['kid-token']!.has('m'), 'on the Plex watchlist too');
  const mine = (await app.inject({ url: '/api/watchlist', headers: k })).json();
  assert.deepEqual(mine.map((i: { title: string; posterPath: string | null; onPlex: boolean }) => [i.title, i.posterPath, i.onPlex]),
    [['The Matrix', '/matrix.jpg', true], ['Game of Thrones', null, true], ['Toy Story', '/toy.jpg', true]], 'newest first');
  assert.equal((await app.inject({ method: 'PUT', url: '/api/watchlist/movie/999', headers: k })).statusCode, 404, 'an unknown title');

  // Remove in MUSE → off Plex. Remove on Plex → gone from MUSE at the next sync.
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/watchlist/movie/603', headers: k })).statusCode, 204);
  assert.ok(!lists['kid-token']!.has('m'));
  lists['kid-token']!.delete('b');
  await syncWatchlists(db, tmdb, plex);
  assert.deepEqual((await titles(kid.id)).map((r) => r.title), ['Toy Story']);

  // Plex not answering: the removal waits, then reaches Plex at the next sync.
  plexDown = true;
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/watchlist/movie/862', headers: k })).statusCode, 204);
  assert.deepEqual(await titles(kid.id), [], 'gone from the list at once');
  await syncWatchlists(db, tmdb, plex);
  assert.match((await db.query(`select title from attention where kind = 'watchlist' and resolved_at is null`)).rows[0].title, /kid’s Plex watchlist/);
  plexDown = false;
  await syncWatchlists(db, tmdb, plex);
  assert.ok(!lists['kid-token']!.has('a'), 'taken off Plex once it answered');
  assert.equal((await db.query(`select count(*)::int as n from watchlist_item where user_id = $1`, [kid.id])).rows[0].n, 0);

  // Without Plex it's a MUSE-only list; "ask for what I add" works for it too.
  const s = await login('solo', 'solo password');
  await app.inject({ method: 'PUT', url: '/api/me/watchlist', headers: s, payload: { enabled: true } });
  assert.deepEqual((await app.inject({ method: 'PUT', url: '/api/watchlist/movie/603', headers: s })).json().onPlex, false);
  await syncWatchlists(db, tmdb, plex);
  assert.deepEqual((await db.query(`select w.title from request r join work w on w.id = r.work_id join app_user u on u.id = r.user_id where u.username = 'solo'`)).rows, [{ title: 'The Matrix' }]);
  assert.equal((await app.inject({ url: '/api/watchlist' })).statusCode, 401);
  await app.close();
});
