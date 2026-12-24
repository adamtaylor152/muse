// Subscribing to lists (preview, adding or asking under each person's own rules, exclusions, titles leaving) and Trakt
// for each person (sign-in through the aggregator, refreshing tokens, their own lists, the watchlist kept in step).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { aggregator, AGGREGATOR_HEADER } from '@muse/cache';
import { Tmdb } from '@muse/metadata';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { refreshPlays } from '../src/plays.ts';
import { seal, unseal } from '../src/secrets.ts';
import { sendAllTraktHistory, trakt } from '../src/trakt.ts';
import { syncWatchlists } from '../src/watchlist.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('trakt')); });
after(async () => { if (url) await drop(); });

const TITLES: Record<string, Record<string, unknown>> = {
  'movie/862': { id: 862, title: 'Toy Story', release_date: '1995-11-22', vote_average: 8, poster_path: '/toy.jpg', external_ids: {}, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'G' }] }] } },
  'movie/603': { id: 603, title: 'The Matrix', release_date: '1999-03-31', vote_average: 8.2, poster_path: '/matrix.jpg', external_ids: {}, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG-13' }] }] } },
  'movie/13': { id: 13, title: 'Forgettable', release_date: '2001-01-01', vote_average: 5, external_ids: {}, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG-13' }] }] } },
  'tv/1399': { id: 1399, name: 'Game of Thrones', first_air_date: '2011-04-17', vote_average: 8.4, external_ids: {}, content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-MA' }] } },
};
const card = (key: string, rank: number) => {
  const [kind, id] = key.split('/');
  const { external_ids: _, release_dates: __, content_ratings: ___, ...t } = TITLES[key]!;
  return { media_type: kind, ...t, id: Number(id), rank };
};

// A pretend aggregator, Trakt and TMDB.
let listKeys = ['movie/862', 'movie/603', 'tv/1399', 'movie/13'];
let deviceChecks = 0;
let access = 'acc-1';
let refreshWorks = true;
const historyPosts: { movies: { ids: { tmdb: number }; watched_at: string }[]; shows: { ids: { tmdb: number }; seasons: { number: number; episodes: { number: number }[] }[] }[] }[] = [];
const traktWatch = new Map<string, { kind: 'movie' | 'tv'; id: number; title: string }>([['movie:13', { kind: 'movie', id: 13, title: 'Forgettable' }]]);
const f = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...headers } });
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
  if (u.host === 'agg.test') {
    const a = (b: unknown) => json(b, 200, { [AGGREGATOR_HEADER]: '1' });
    if (u.pathname === '/v1/lists/trakt-9') return a({ id: 'trakt-9', source: 'trakt', title: 'Picks', description: '', count: listKeys.length, builtAt: new Date().toISOString(), items: listKeys.map((k, i) => card(k, i + 1)) });
    if (u.pathname === '/v1/trakt/client') return a({ clientId: 'cid' });
    if (u.pathname === '/v1/trakt/device/code') return a({ device_code: 'dev-123', user_code: 'ABCD1234', verification_url: 'https://trakt.tv/activate', expires_in: 600, interval: 5 });
    if (u.pathname === '/v1/trakt/device/token') return a(++deviceChecks === 1 ? { state: 'pending' } : { state: 'ok', access_token: 'acc-1', refresh_token: 'ref-1', expires_in: 86400, created_at: Math.floor(Date.now() / 1000) });
    if (u.pathname === '/v1/trakt/token') {
      if (!refreshWorks || body.refresh_token !== 'ref-1') return a({ state: 'failed' });
      access = 'acc-2';
      return a({ state: 'ok', access_token: 'acc-2', refresh_token: 'ref-2', expires_in: 86400, created_at: Math.floor(Date.now() / 1000) });
    }
    if (u.pathname === '/v1/trakt/revoke') return a({ state: 'ok' });
    const title = /^\/v1\/title\/(movie|tv)\/(\d+)$/.exec(u.pathname);
    if (title && TITLES[`${title[1]}/${title[2]}`]) return a(TITLES[`${title[1]}/${title[2]}`]);
    return json({ error: 'nope' }, 404, { [AGGREGATOR_HEADER]: '1' });
  }
  if (u.host === 'api.trakt.tv') {
    const h = new Headers(init?.headers);
    assert.equal(h.get('trakt-api-key'), 'cid');
    if (!h.get('user-agent')?.startsWith('MUSE')) return new Response('<!DOCTYPE html>', { status: 403 }); // as Trakt does
    if (h.get('authorization') !== `Bearer ${access}`) return json({}, 401);
    const p = u.pathname;
    if (p === '/users/settings') return json({ user: { username: 'Kid', ids: { slug: 'kid' } } });
    if (p === '/sync/watchlist/movies,shows' || p === '/sync/watchlist/movies,shows/rank') return json([...traktWatch.values()].map((w) => (w.kind === 'movie' ? { movie: { title: w.title, ids: { trakt: 1, slug: 's', tmdb: w.id } } } : { show: { title: w.title, ids: { trakt: 1, slug: 's', tmdb: w.id } } })));
    if (p === '/sync/watchlist' || p === '/sync/watchlist/remove') {
      const items = [...((body.movies as { ids: { tmdb: number } }[]) ?? []).map((m) => ['movie', m.ids.tmdb] as const), ...((body.shows as { ids: { tmdb: number } }[]) ?? []).map((s) => ['tv', s.ids.tmdb] as const)];
      for (const [kind, id] of items) {
        if (p === '/sync/watchlist') traktWatch.set(`${kind}:${id}`, { kind, id, title: String(TITLES[`${kind}/${id}`]?.title ?? TITLES[`${kind}/${id}`]?.name) });
        else traktWatch.delete(`${kind}:${id}`);
      }
      return json({});
    }
    if (p === '/sync/history') {
      const sent = body as typeof historyPosts[number];
      historyPosts.push(sent);
      // Film 999 and Breaking Bad S1E2 are unknown to Trakt; it echoes them back as sent.
      const episodes = sent.shows.filter((x) => x.ids.tmdb === 1396).map((x) => ({ ids: x.ids, seasons: x.seasons.map((se) => ({ number: se.number, episodes: se.episodes.filter((e) => se.number === 1 && e.number === 2) })).filter((se) => se.episodes.length) })).filter((x) => x.seasons.length);
      return json({ added: {}, not_found: { movies: sent.movies.filter((m) => m.ids.tmdb === 999).map((m) => ({ ids: m.ids })), shows: [], seasons: [], episodes } }, 201);
    }
    if (p === '/users/me/lists') return json([{ name: 'Mine', description: null, item_count: 1, privacy: 'private', ids: { trakt: 77, slug: 'mine' }, user: { username: 'Kid', ids: { slug: 'kid' } } }]);
    if (p === '/users/likes/lists') return json([{ list: { name: 'Shared with me', item_count: 3, privacy: 'public', ids: { trakt: 9, slug: 'picks' }, user: { username: 'Sam', ids: { slug: 'sam' } } } }]);
    if (p === '/users/me/lists/77') return json({ name: 'Mine', item_count: 1, privacy: 'private', ids: { trakt: 77, slug: 'mine' }, user: { username: 'Kid', ids: { slug: 'kid' } } });
    if (p === '/users/me/lists/77/items/movie,show') return json([{ movie: { title: 'Toy Story', year: 1995, ids: { trakt: 1, slug: 'toy', tmdb: 862 } } }, { movie: { title: 'No TMDB', ids: { trakt: 2, slug: 'x' } } }]);
    if (p === '/recommendations/movies') return json([{ title: 'The Matrix', year: 1999, ids: { trakt: 3, slug: 'm', tmdb: 603 } }]);
    return json({}, 404);
  }
  if (u.host === 'api.themoviedb.org') {
    const t = TITLES[u.pathname.replace(/^\/3\//, '')];
    return t ? json(t) : json({}, 404);
  }
  return json({}, 404);
}) as typeof fetch;
const tmdb = new Tmdb({ apiKey: 'k', fetch: f });

test('subscribing: a preview first, then titles asked for under each person’s rules; exclusions and titles leaving', { skip }, async () => {
  const app = buildApp({ db, tmdb, fetch: f, aggregator: 'http://agg.test', aggregatorToken: 't' });
  await db.query(`insert into app_user (username, password_hash, roles) values ('boss', $1, '{admin}')`, [await hashPassword('boss password')]);
  await db.query(`insert into app_user (username, password_hash, roles, rating_cap) values ('kid', $1, '{request}', 'PG-13')`, [await hashPassword('kid password')]);
  const login = async (username: string, password: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })).headers['set-cookie']).split(';')[0]! });
  const boss = await login('boss', 'boss password');
  const kid = await login('kid', 'kid password');
  const as = (h: { cookie: string }, method: string, u: string, payload?: object) => app.inject({ method: method as 'GET', url: u, headers: h, ...(payload ? { payload } : {}) });

  const pre = (await as(kid, 'POST', '/api/lists/subscriptions/preview', { listId: 'trakt-9', mode: 'add', options: { minRating: 6 } })).json();
  assert.equal(pre.total, 4);
  assert.equal(pre.matching, 3, 'rated 5: held back by the filter');
  assert.equal(pre.toAct, 3);
  assert.deepEqual(pre.sample.map((s: { id: number }) => s.id), [862, 603, 1399]);
  assert.equal((await db.query(`select count(*)::int as n from request`)).rows[0].n, 0, 'a preview does nothing');

  const sub = (await as(kid, 'POST', '/api/lists/subscriptions', { listId: 'trakt-9', mode: 'add', options: { minRating: 6, onLeave: 'unmonitor' } })).json();
  assert.equal(sub.title, 'Picks');
  const r = (await as(kid, 'POST', `/api/lists/subscriptions/${sub.id}/sync`)).json();
  assert.deepEqual([r.requested, r.refused, r.filtered, r.added], [2, 1, 1, 0], 'two asked for (awaiting approval), the TV-MA show is over the kid’s cap');
  assert.equal((await db.query(`select count(*)::int as n from request where status = 'pending'`)).rows[0].n, 2);
  const again = (await as(kid, 'POST', `/api/lists/subscriptions/${sub.id}/sync`)).json();
  assert.equal(again.requested + again.refused, 0, 'each title is dealt with once');

  // The admin's own subscription adds straight away; what's asked for already isn't asked again.
  const mine = (await as(boss, 'POST', '/api/lists/subscriptions', { listId: 'trakt-9', mode: 'add', options: { types: ['tv'] } })).json();
  const b = (await as(boss, 'POST', `/api/lists/subscriptions/${mine.id}/sync`)).json();
  assert.deepEqual([b.added, b.filtered], [1, 3]);
  const { rows: [got] } = await db.query(`select w.id from work w join external_id e on e.work_id = w.id where e.provider = 'tmdb' and e.namespace = 'tv' and e.value = '1399' and w.added_at is not null`);
  assert.ok(got, 'Game of Thrones is in the library');

  // Removed from the library after a list added it: excluded, and no list adds it again.
  assert.equal((await as(boss, 'DELETE', `/api/library/${got.id}`)).statusCode, 204);
  const ex = (await as(boss, 'GET', '/api/lists/exclusions')).json();
  assert.deepEqual(ex.map((e: { type: string; tmdbId: number }) => [e.type, e.tmdbId]), [['tv', 1399]]);
  assert.equal((await as(boss, 'POST', '/api/lists/subscriptions/preview', { listId: 'trakt-9', mode: 'add', options: { types: ['tv'] } })).json().excluded, 1);
  assert.equal((await as(kid, 'DELETE', '/api/lists/exclusions/tv/1399')).statusCode, 403, 'only an admin lifts one');

  // The Matrix leaves the list: marked, and (onLeave: unmonitor) not searched for any more once it's in the library.
  await db.query(`update work w set added_at = now(), monitored = true from external_id e where e.work_id = w.id and e.provider = 'tmdb' and e.value = '603'`);
  listKeys = ['movie/862', 'tv/1399', 'movie/13'];
  assert.equal((await as(kid, 'POST', `/api/lists/subscriptions/${sub.id}/sync`)).json().left, 1);
  assert.equal((await db.query(`select w.monitored from work w join external_id e on e.work_id = w.id where e.provider = 'tmdb' and e.value = '603'`)).rows[0].monitored, false);

  // Watchlist mode, and someone else's subscription can't be touched.
  const wl = (await as(kid, 'PATCH', `/api/lists/subscriptions/${sub.id}`, { mode: 'watchlist' })).json();
  assert.equal(wl.mode, 'watchlist');
  assert.equal((await as(boss, 'DELETE', `/api/lists/subscriptions/${sub.id}`)).statusCode, 404);
  const shelves = (await as(kid, 'GET', '/api/lists/subscriptions?items=1')).json();
  assert.deepEqual(shelves[0].items.map((i: { id: number }) => i.id), [862, 13], 'Home gets each subscribed list’s titles, those within the kid’s cap');
  assert.equal((await as(kid, 'DELETE', `/api/lists/subscriptions/${sub.id}`)).statusCode, 204);
  await app.close();
});

test('Trakt: sign in with a code, their lists and recommendations, tokens refreshed, the watchlist kept in step both ways', { skip }, async () => {
  const app = buildApp({ db, tmdb, fetch: f, aggregator: 'http://agg.test', aggregatorToken: 't' });
  const login = async (username: string, password: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })).headers['set-cookie']).split(';')[0]! });
  const kid = await login('kid', 'kid password');
  const { rows: [{ id: kidId }] } = await db.query(`select id from app_user where username = 'kid'`);
  const as = (method: string, u: string, payload?: object) => app.inject({ method: method as 'GET', url: u, headers: kid, ...(payload ? { payload } : {}) });

  await db.query(`delete from watchlist_item`);
  assert.equal((await as('PUT', '/api/watchlist/movie/862')).statusCode, 200, 'on the watchlist before Trakt is connected');
  assert.deepEqual((await as('GET', '/api/me/trakt')).json(), { available: true, connected: false, username: null, expired: false, history: false });
  const start = (await as('POST', '/api/me/trakt/device')).json();
  assert.deepEqual([start.userCode, start.verificationUrl], ['ABCD1234', 'https://trakt.tv/activate']);
  assert.equal((await as('POST', '/api/me/trakt/device/poll')).json().state, 'pending');
  assert.deepEqual((await as('POST', '/api/me/trakt/device/poll')).json(), { state: 'connected', username: 'Kid' });
  const { rows: [idn] } = await db.query(`select token, refresh_token, username from identity where user_id = $1 and provider = 'trakt'`, [kidId]);
  assert.ok(idn.token.startsWith('v1:') && unseal(idn.token) === 'acc-1', 'tokens are kept sealed');

  // Connecting synced the watchlist: Toy Story went to Trakt, Trakt's Forgettable came here.
  assert.ok(traktWatch.has('movie:862'));
  const wl = (await as('GET', '/api/watchlist')).json() as { tmdbId: number; source: string; onTrakt: boolean }[];
  assert.deepEqual(wl.map((w) => [w.tmdbId, w.source, w.onTrakt]).sort(), [[13, 'trakt', true], [862, 'muse', true]]);

  const lists = (await as('GET', '/api/me/trakt/lists')).json().lists as { id: string }[];
  assert.deepEqual(lists.map((l) => l.id), ['me-watchlist', 'me-recs-movie', 'me-recs-tv', 'me-list-77', 'trakt-9'], 'a public liked list is read through MUSE’s copy');
  const own = (await as('GET', '/api/lists/me-list-77')).json();
  assert.deepEqual(own.items.map((i: { id: number; title: string; poster_path: string }) => [i.id, i.title, i.poster_path]), [[862, 'Toy Story', '/toy.jpg']]);

  // A token about to run out is refreshed before use (the refresh token changes too).
  await db.query(`update identity set expires_at = now() + interval '10 minutes' where user_id = $1 and provider = 'trakt'`, [kidId]);
  const recs = (await as('GET', '/api/lists/me-recs-movie')).json();
  assert.equal(recs.items[0].title, 'The Matrix');
  const { rows: [after1] } = await db.query(`select token, refresh_token from identity where user_id = $1 and provider = 'trakt'`, [kidId]);
  assert.deepEqual([unseal(after1.token), unseal(after1.refresh_token)], ['acc-2', 'ref-2']);
  assert.equal((await app.inject({ url: '/api/lists/me-recs-movie' })).statusCode, 401, 'their lists need them signed in');

  // Removed in MUSE: off Trakt too. Removed on Trakt: gone here at the next sync.
  assert.equal((await as('DELETE', '/api/watchlist/movie/862')).statusCode, 204);
  assert.ok(!traktWatch.has('movie:862'));
  traktWatch.delete('movie:13');
  await syncWatchlists(db, undefined, f, trakt(db, aggregator('http://agg.test', { token: 't', fetch: f }), f));
  assert.equal((await as('GET', '/api/watchlist')).json().length, 0);

  // The refresh token stops working: they're asked to connect again, and nothing breaks meanwhile.
  refreshWorks = false;
  await db.query(`update identity set expires_at = now() where user_id = $1 and provider = 'trakt'`, [kidId]);
  assert.deepEqual((await as('GET', '/api/me/trakt/lists')).json(), { lists: [] });
  assert.equal((await as('GET', '/api/me/trakt')).json().expired, true);
  assert.equal((await db.query(`select count(*)::int as n from attention where dedupe_key = $1 and resolved_at is null`, [`trakt:${kidId}`])).rows[0].n, 1);

  assert.equal((await as('DELETE', '/api/me/trakt')).statusCode, 204);
  assert.equal((await db.query(`select count(*)::int as n from identity where user_id = $1 and provider = 'trakt'`, [kidId])).rows[0].n, 0);
  await app.close();
});

test('Trakt history: opted in, finished plays go to Trakt once each; from now on, or the past too', { skip }, async () => {
  const app = buildApp({ db, tmdb, fetch: f, aggregator: 'http://agg.test', aggregatorToken: 't' });
  const login = async (username: string, password: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })).headers['set-cookie']).split(';')[0]! });
  const kid = await login('kid', 'kid password');
  const as = (method: string, u: string, payload?: object) => app.inject({ method: method as 'GET', url: u, headers: kid, ...(payload ? { payload } : {}) });
  const { rows: [{ id: kidId }] } = await db.query(`update app_user set plex_id = 'p-kid' where username = 'kid' returning id`);
  const t = trakt(db, aggregator('http://agg.test', { token: 't', fetch: f }), f);
  assert.equal((await as('PUT', '/api/me/trakt/history', { enabled: true })).statusCode, 409, 'Trakt first');

  await db.query(`insert into identity (user_id, provider, external_id, username, token, refresh_token, expires_at) values ($1, 'trakt', 'kid', 'Kid', $2, $3, now() + interval '1 day')`, [kidId, seal(access), seal('ref-x')]);
  const server = (await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{}') returning id`)).rows[0].id;
  const work = async (kind: string, title: string, ns: string, tmdbId: string) => {
    const id = (await db.query(`insert into work (kind, title, added_at) values ($1, $2, now()) returning id`, [kind, title])).rows[0].id;
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', $1, $2, $3)`, [ns, tmdbId, id]);
    return id;
  };
  const fight = await work('movie', 'Fight Club', 'movie', '550');
  await db.query(`insert into external_id (provider, namespace, value, work_id, status, redirect_to) values ('tmdb', 'movie', '1', $1, 'redirected', '550')`, [fight]);
  const mystery = await work('movie', 'Home Movie', 'movie', '999');
  const bad = await work('series', 'Breaking Bad', 'tv', '1396');
  const play = (session: string, account: string, type: string, workId: string, at: string, o: { season?: number; episode?: number; position?: number; source?: string } = {}) => db.query(
    `insert into play_event (server_id, session, item_key, account, media_type, title, season, episode, work_id, state, position_ms, duration_ms, source, at)
     values ($1, $2, $2, $3, $4, 'x', $5, $6, $7, 'stopped', $8, 1000, $9, $10)`,
    [server, session, account, type, o.season ?? null, o.episode ?? null, workId, o.position ?? 1000, o.source ?? 'live', at]);

  assert.deepEqual((await as('PUT', '/api/me/trakt/history', { enabled: true })).json(), { history: true });
  assert.equal((await as('GET', '/api/me/trakt')).json().history, true);
  const cutoff = async () => (await db.query(`select history_from from identity where user_id = $1 and provider = 'trakt'`, [kidId])).rows[0].history_from.getTime();
  const first = await cutoff();
  await as('PUT', '/api/me/trakt/history', { enabled: true });
  assert.equal(await cutoff(), first, 'turning it on again keeps the cutoff');
  const soon = new Date(Date.now() + 60_000).toISOString();
  await play('old', 'p-kid', 'movie', fight, '2020-01-01T20:00:00Z', { source: 'plex_history' });
  await play('e1', 'p-kid', 'episode', bad, soon, { season: 1, episode: 1 });
  await play('e2', 'p-kid', 'episode', bad, soon, { season: 1, episode: 2 });
  await play('half', 'p-kid', 'movie', fight, soon, { position: 100 });
  await play('theirs', 'p-other', 'movie', fight, soon);
  await play('mine', 'p-kid', 'movie', mystery, soon);
  await refreshPlays(db);

  await sendAllTraktHistory(db, t);
  assert.equal(historyPosts.length, 1);
  assert.deepEqual(historyPosts[0]!.movies.map((m) => m.ids.tmdb), [999], 'half-watched, someone else’s and from before turning it on: not sent');
  assert.equal((await db.query(`select count(*)::int as n from attention where dedupe_key = $1 and resolved_at is null`, [`trakt-history-missing:${kidId}`])).rows[0].n, 1, 'a title Trakt doesn’t know is reported');
  const marks = (await db.query(`select play_id, found from trakt_history_sent where user_id = $1`, [kidId])).rows as { play_id: string; found: boolean }[];
  assert.deepEqual(marks.map((m) => m.found).sort(), [false, false, true], 'partly accepted: E1 sent; E2 and the unknown film not found');
  assert.match((await db.query(`select title from attention where dedupe_key = $1`, [`trakt-history-missing:${kidId}`])).rows[0].title, /didn’t recognise 2 /);
  assert.deepEqual(historyPosts[0]!.shows.map((s) => [s.ids.tmdb, s.seasons.map((x) => [x.number, x.episodes.map((e) => e.number)])]), [[1396, [[1, [1, 2]]]]]);
  await sendAllTraktHistory(db, t);
  assert.equal(historyPosts.length, 1, 'sent once (and the unknown title isn’t tried again every run)');

  await as('PUT', '/api/me/trakt/history', { enabled: true, past: true });
  await sendAllTraktHistory(db, t);
  assert.deepEqual(historyPosts[1]!.movies, [{ ids: { tmdb: 550 }, watched_at: '2020-01-01T20:00:00.000Z' }], 'the past too, when asked, by its current TMDB ID');

  // A film finished in Muse's own player (no media server) goes too, once.
  await db.query(`insert into play_event (server_id, session, item_key, account, media_type, title, work_id, state, position_ms, duration_ms, source, at)
    values (null, 'native-1', $1::text, $2, 'movie', 'x', $1::uuid, 'stopped', 1000, 1000, 'live', $3)`, [fight, `muse:${kidId}`, new Date(Date.now() + 90_000).toISOString()]);
  await refreshPlays(db);
  await sendAllTraktHistory(db, t);
  assert.deepEqual(historyPosts[2]!.movies.map((m) => m.ids.tmdb), [550]);
  await sendAllTraktHistory(db, t);
  assert.equal(historyPosts.length, 3, 'sent once');

  assert.deepEqual((await as('PUT', '/api/me/trakt/history', { enabled: false })).json(), { history: false });
  await play('later', 'p-kid', 'movie', fight, new Date(Date.now() + 120_000).toISOString(), { source: 'plex_history' });
  await refreshPlays(db);
  await sendAllTraktHistory(db, t);
  assert.equal(historyPosts.length, 3, 'off: nothing more is sent');
  await app.close();
});

test('Trakt PKCE: browser sign-in via callback relay, direct token exchange/refresh/revoke, and fallback', { skip }, async () => {
  const CALLBACK = 'https://api.ajtaylor.net/trakt/callback';
  let pkceState = '';
  let relayStatus: { state: string; code?: string } = { state: 'pending' };
  let capturedChallenge = '';
  let pkceAccess = 'pkce-acc-1';
  let pkceRefresh = 'pkce-ref-1';
  let refreshMode: 'ok' | 'transient' | 'invalid' = 'ok';
  const tokenPosts: Record<string, unknown>[] = [];
  const revokePosts: Record<string, unknown>[] = [];
  let aggTokenCalls = 0;

  const pkceFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const json = (b: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...headers } });
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (u.host === 'agg.pkce.test') {
      const a = (b: unknown) => json(b, 200, { [AGGREGATOR_HEADER]: '1' });
      if (u.pathname === '/v1/trakt/client') return a({ clientId: 'cid-pkce', redirectUri: CALLBACK, pkce: true });
      if (u.pathname === '/v1/trakt/pkce/start') {
        pkceState = `st-${Math.random().toString(36).slice(2, 10)}`;
        relayStatus = { state: 'pending' };
        return a({ state: pkceState, redirectUri: CALLBACK, expiresIn: 600, interval: 2 });
      }
      if (u.pathname === '/v1/trakt/pkce/poll') {
        assert.equal(body.state, pkceState);
        return a(relayStatus);
      }
      if (u.pathname === '/v1/trakt/token' || u.pathname === '/v1/trakt/revoke') {
        aggTokenCalls++;
        return a({ state: 'failed' });
      }
      return json({ error: 'nope' }, 404, { [AGGREGATOR_HEADER]: '1' });
    }
    if (u.host === 'auth.trakt.tv') {
      const h = new Headers(init?.headers);
      assert.ok(h.get('user-agent')?.startsWith('MUSE'), 'Trakt requires a custom User-Agent');
      if (u.pathname === '/oauth/token') {
        tokenPosts.push(body);
        assert.equal(body.client_secret, undefined, 'PKCE must never send a client_secret');
        assert.equal(body.client_id, 'cid-pkce');
        assert.equal(body.redirect_uri, CALLBACK);
        if (body.grant_type === 'authorization_code') {
          assert.equal(body.code, 'auth-code-42');
          const verifier = String(body.code_verifier ?? '');
          assert.ok(verifier.length >= 43 && verifier.length <= 128);
          assert.equal(createHash('sha256').update(verifier).digest('base64url'), capturedChallenge, 'code_verifier matches S256 code_challenge');
          return json({ access_token: pkceAccess, refresh_token: pkceRefresh, expires_in: 86400, created_at: Math.floor(Date.now() / 1000) });
        }
        if (body.grant_type === 'refresh_token') {
          if (refreshMode === 'transient') return json({ error: 'temporarily_unavailable' }, 503);
          if (refreshMode === 'invalid') return json({ error: 'invalid_grant' }, 400);
          assert.equal(body.refresh_token, pkceRefresh);
          pkceAccess = 'pkce-acc-2';
          pkceRefresh = 'pkce-ref-2';
          return json({ access_token: pkceAccess, refresh_token: pkceRefresh, expires_in: 86400, created_at: Math.floor(Date.now() / 1000) });
        }
      }
      if (u.pathname === '/oauth/revoke') {
        revokePosts.push(body);
        assert.equal(body.client_id, 'cid-pkce');
        return json({});
      }
      return json({}, 404);
    }
    if (u.host === 'api.trakt.tv') {
      const h = new Headers(init?.headers);
      assert.equal(h.get('trakt-api-key'), 'cid-pkce');
      if (h.get('authorization') !== `Bearer ${pkceAccess}`) return json({}, 401);
      if (u.pathname === '/users/settings') return json({ user: { username: 'PkceUser', ids: { slug: 'pkce-user' } } });
      if (u.pathname === '/sync/watchlist/movies,shows') return json([]);
      if (u.pathname === '/users/me/lists') return json([]);
      if (u.pathname === '/users/likes/lists') return json([]);
      return json({}, 404);
    }
    return json({}, 404);
  }) as typeof fetch;

  await db.query(`delete from identity where provider = 'trakt'`);
  await db.query(`delete from attention where kind = 'trakt'`);
  const app = buildApp({ db, tmdb, fetch: pkceFetch, aggregator: 'http://agg.pkce.test', aggregatorToken: 't' });
  const login = async (username: string, password: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })).headers['set-cookie']).split(';')[0]! });
  const kid = await login('kid', 'kid password');
  const { rows: [{ id: kidId }] } = await db.query(`select id from app_user where username = 'kid'`);
  const as = (method: string, u: string, payload?: object) => app.inject({ method: method as 'GET', url: u, headers: kid, ...(payload ? { payload } : {}) });

  // 1. Start PKCE sign-in and verify authorize URL parameters.
  const started = (await as('POST', '/api/me/trakt/auth')).json() as { mode: string; authUrl: string; expiresIn: number; interval: number };
  assert.equal(started.mode, 'pkce');
  assert.equal(started.interval, 2);
  const auth = new URL(started.authUrl);
  assert.equal(`${auth.origin}${auth.pathname}`, 'https://auth.trakt.tv/oauth/authorize');
  assert.equal(auth.searchParams.get('response_type'), 'code');
  assert.equal(auth.searchParams.get('client_id'), 'cid-pkce');
  assert.equal(auth.searchParams.get('redirect_uri'), CALLBACK);
  assert.equal(auth.searchParams.get('state'), pkceState);
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  capturedChallenge = auth.searchParams.get('code_challenge') ?? '';
  assert.ok(capturedChallenge.length >= 43);

  // 2. Poll before callback -> pending; after callback -> direct code exchange -> connected.
  assert.deepEqual((await as('POST', '/api/me/trakt/auth/poll')).json(), { state: 'pending' });
  relayStatus = { state: 'ok', code: 'auth-code-42' };
  assert.deepEqual((await as('POST', '/api/me/trakt/auth/poll')).json(), { state: 'connected', username: 'PkceUser' });
  assert.equal(tokenPosts.length, 1);
  assert.equal(aggTokenCalls, 0, 'tokens never pass through the aggregator in PKCE mode');

  const { rows: [idn] } = await db.query(`select token, refresh_token, username from identity where user_id = $1 and provider = 'trakt'`, [kidId]);
  assert.equal(idn.username, 'PkceUser');
  assert.equal(unseal(idn.token), 'pkce-acc-1');
  assert.equal(unseal(idn.refresh_token), 'pkce-ref-1');

  // 3. Token refresh goes directly to auth.trakt.tv/oauth/token; transient 503 preserves stored tokens.
  await db.query(`update identity set expires_at = now() + interval '5 minutes' where user_id = $1 and provider = 'trakt'`, [kidId]);
  refreshMode = 'transient';
  assert.deepEqual((await as('GET', '/api/me/trakt/lists')).json(), { lists: [] });
  assert.equal((await as('GET', '/api/me/trakt')).json().connected, true, 'transient 503 does not wipe refresh token');

  refreshMode = 'ok';
  assert.ok(Array.isArray((await as('GET', '/api/me/trakt/lists')).json().lists));
  const { rows: [refreshed] } = await db.query(`select token, refresh_token from identity where user_id = $1 and provider = 'trakt'`, [kidId]);
  assert.deepEqual([unseal(refreshed.token), unseal(refreshed.refresh_token)], ['pkce-acc-2', 'pkce-ref-2']);
  assert.equal(aggTokenCalls, 0);

  // 4. Invalid/revoked refresh token (400 invalid_grant) clears stored tokens and raises attention.
  refreshMode = 'invalid';
  await db.query(`update identity set expires_at = now() where user_id = $1 and provider = 'trakt'`, [kidId]);
  assert.deepEqual((await as('GET', '/api/me/trakt/lists')).json(), { lists: [] });
  assert.equal((await as('GET', '/api/me/trakt')).json().expired, true);
  assert.equal((await db.query(`select count(*)::int as n from attention where dedupe_key = $1 and resolved_at is null`, [`trakt:${kidId}`])).rows[0].n, 1);

  // 5. Reconnect and verify direct revoke on disconnect.
  refreshMode = 'ok';
  pkceAccess = 'pkce-acc-3';
  pkceRefresh = 'pkce-ref-3';
  const started2 = (await as('POST', '/api/me/trakt/auth')).json() as { mode: string; authUrl: string };
  capturedChallenge = new URL(started2.authUrl).searchParams.get('code_challenge') ?? '';
  relayStatus = { state: 'ok', code: 'auth-code-42' };
  assert.deepEqual((await as('POST', '/api/me/trakt/auth/poll')).json(), { state: 'connected', username: 'PkceUser' });
  assert.equal((await db.query(`select count(*)::int as n from attention where dedupe_key = $1 and resolved_at is null`, [`trakt:${kidId}`])).rows[0].n, 0, 'reconnecting resolves expiry attention');
  assert.equal((await as('DELETE', '/api/me/trakt')).statusCode, 204);
  assert.equal(revokePosts.length, 1);
  assert.equal(revokePosts[0]!.token, 'pkce-acc-3');
  assert.equal(aggTokenCalls, 0);

  // 6. Denied and cancel flows clean up pending state.
  await as('POST', '/api/me/trakt/auth');
  relayStatus = { state: 'denied' };
  assert.deepEqual((await as('POST', '/api/me/trakt/auth/poll')).json(), { state: 'denied' });
  assert.deepEqual((await as('POST', '/api/me/trakt/auth/poll')).json(), { state: 'expired' });

  await as('POST', '/api/me/trakt/auth');
  assert.equal((await as('DELETE', '/api/me/trakt/auth')).statusCode, 204);
  assert.deepEqual((await as('POST', '/api/me/trakt/auth/poll')).json(), { state: 'expired' });
  await app.close();

  // 6. Legacy aggregator without PKCE falls back automatically to device-code flow via /api/me/trakt/auth.
  const legacyApp = buildApp({ db, tmdb, fetch: f, aggregator: 'http://agg.test', aggregatorToken: 't' });
  const legacyKid = await (async () => ({ cookie: String((await legacyApp.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'kid', password: 'kid password' } })).headers['set-cookie']).split(';')[0]! }))();
  const fallback = (await legacyApp.inject({ method: 'POST', url: '/api/me/trakt/auth', headers: legacyKid })).json() as { mode: string; userCode: string };
  assert.equal(fallback.mode, 'device');
  assert.equal(fallback.userCode, 'ABCD1234');
  await legacyApp.close();
});
