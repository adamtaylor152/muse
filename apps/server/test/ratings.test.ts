// Ratings: yours in MUSE, sent to your own Plex account; what you rate on Plex comes in, and clearing it there clears it here.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { savePlexToken } from '../src/identity.ts';
import { applyPlexRatings } from '../src/ratings.ts';
import { syncPlexWatched } from '../src/watched.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('ratings')); });
after(async () => { if (url) await drop(); });

test('ratings both ways: MUSE → Plex as you, Plex → MUSE, cleared on Plex clears in MUSE; a server away clears nothing', { skip }, async () => {
  const sent: string[] = [];
  const onPlex = new Map<string, number>(); // the kid's Plex ratings: rating key → 1–10
  let down = false;
  const gone = new Set<string>(); // keys Plex no longer returns
  const fake = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const token = new Headers(init?.headers).get('x-plex-token');
    if (u.host === 'plex.tv' && u.pathname === '/api/v2/resources') {
      return Response.json([{ name: 'Home', provides: 'server', clientIdentifier: 'M1', owned: false, ...(token === 'kid-token' ? { accessToken: 'kid-on-m1' } : {}), connections: [{ uri: 'http://pms:32400', protocol: 'http', local: true, relay: false }] }]);
    }
    if (u.host !== 'pms:32400') return new Response('not found', { status: 404 });
    if (down) return new Response('no', { status: 503 });
    if (u.pathname === '/:/rate') {
      assert.equal(init?.method, 'PUT');
      assert.equal(u.searchParams.get('identifier'), 'com.plexapp.plugins.library');
      sent.push(`${token} ${u.searchParams.get('key')}=${u.searchParams.get('rating')}`);
      return new Response(null, { status: 200 });
    }
    if (u.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '1', type: 'movie', title: 'Films' }, { key: '2', type: 'show', title: 'TV' }] } });
    const sec = /^\/library\/sections\/(\d)\/all$/.exec(u.pathname);
    if (sec && !u.searchParams.has('unwatched')) {
      const keys = (sec[1] === '1' ? ['10', '11'] : ['20']).filter((k) => !gone.has(k));
      const list = keys.map((k) => ({ ratingKey: k, type: sec[1] === '1' ? 'movie' : 'show', title: k, ...(onPlex.has(k) ? { userRating: onPlex.get(k) } : {}) }));
      return Response.json({ MediaContainer: { totalSize: list.length, size: list.length, Metadata: list } });
    }
    if (sec) return Response.json({ MediaContainer: { totalSize: 0, size: 0, Metadata: [] } });
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  const app = buildApp({ db, fetch: fake });
  const pw = await hashPassword('a password');
  const { rows: [kid] } = await db.query(`insert into app_user (username, password_hash, roles, plex_id) values ('kid', $1, '{request}', '501') returning id`, [pw]);
  await db.query(`insert into app_user (username, password_hash, roles) values ('solo', $1, '{request}')`, [pw]);
  await savePlexToken(db, kid.id, 'kid-token');
  const { rows: [srv] } = await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{"url":"http://pms:32400","token":"owner","machineId":"M1"}') returning id`);
  const work = async (kind: string, title: string, key: string | null, section = '1', type = 'movie') => {
    const { rows: [w] } = await db.query(`insert into work (kind, title, added_at) values ($1, $2, now()) returning id`, [kind, title]);
    if (key) await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, $2, $3, $4, $5, $6, 'matched')`, [srv.id, key, section, type, title, w.id]);
    return w.id as string;
  };
  const dune = await work('movie', 'Dune', '10');
  const alien = await work('movie', 'Alien', '11');
  const bear = await work('series', 'The Bear', '20', '2', 'show');
  const offPlex = await work('movie', 'Not on Plex', null);
  const login = async (username: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const k = await login('kid');
  const rate = (id: string, rating: number | null, headers = k) => app.inject({ method: 'PUT', url: `/api/works/${id}/rating`, headers, payload: { rating } });
  const mine = async () => Object.fromEntries((await db.query(`select w.title, r.rating from user_rating r join work w on w.id = r.work_id where r.user_id = $1 and r.rating is not null`, [kid.id])).rows.map((r) => [r.title, r.rating]));

  // MUSE → Plex, with the kid's own server token.
  assert.deepEqual((await rate(dune, 8)).json(), { rating: 8, onPlex: true });
  assert.deepEqual((await rate(bear, 9)).json(), { rating: 9, onPlex: true });
  assert.deepEqual((await app.inject({ url: `/api/works/${dune}/rating`, headers: k })).json(), { rating: 8 });
  assert.deepEqual(sent, ['kid-on-m1 10=8', 'kid-on-m1 20=9']);
  assert.deepEqual((await rate(offPlex, 6)).json(), { rating: 6, onPlex: false }, 'not on Plex: MUSE only');
  assert.equal((await rate(dune, 11)).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: `/api/works/${dune}/rating`, payload: { rating: 5 } })).statusCode, 401);
  assert.match((await rate(dune, 4, await login('solo'))).json().note, /Sign in with Plex/);

  // Plex → MUSE is off until they turn it on.
  onPlex.set('10', 6).set('11', 10);
  await syncPlexWatched(db, fake);
  assert.deepEqual(await mine(), { Dune: 8, 'The Bear': 9, 'Not on Plex': 6 }, 'nothing comes in while it’s off');
  assert.deepEqual((await app.inject({ url: '/api/me/plex-ratings', headers: k })).json(), { in: false, plex: true });
  assert.deepEqual((await app.inject({ method: 'PUT', url: '/api/me/plex-ratings', headers: k, payload: { in: true } })).json(), { in: true });

  // Turning it on reads their Plex straight away: Dune re-rated there, Alien rated there, The Bear cleared there.
  for (let i = 0; i < 50 && (await mine()).Alien !== 10; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await mine(), { Dune: 6, Alien: 10, 'Not on Plex': 6 }, 'brought in by the read turning it on started');
  await syncPlexWatched(db, fake); // and the scheduled read agrees
  assert.deepEqual(await mine(), { Dune: 6, Alien: 10, 'Not on Plex': 6 });

  // A decimal rating is a tool's score (Kometa and the like), not theirs: ignored, and it doesn't clear theirs either.
  onPlex.set('10', 7.4);
  await syncPlexWatched(db, fake);
  assert.equal((await mine()).Dune, 6);
  onPlex.set('10', 6);

  // Two copies of Dune, one with a tool's decimal score and one unrated: the unrated copy doesn't clear it.
  await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, '12', '1', 'movie', 'Dune', $2, 'matched')`, [srv.id, dune]);
  const later = new Date(Date.now() + 60_000);
  await applyPlexRatings(db, kid.id, [{ serverId: srv.id, key: '10', rating: 7.4 }, { serverId: srv.id, key: '12' }], later);
  assert.equal((await mine()).Dune, 6);
  // Turned off since the read began: what was read changes nothing.
  await db.query(`update app_user set plex_ratings_in = false where id = $1`, [kid.id]);
  await applyPlexRatings(db, kid.id, [{ serverId: srv.id, key: '10', rating: 2 }, { serverId: srv.id, key: '11' }], later);
  assert.deepEqual([(await mine()).Dune, (await mine()).Alien], [6, 10]);
  await db.query(`update app_user set plex_ratings_in = true where id = $1`, [kid.id]);
  await db.query(`delete from media_item where server_id = $1 and key = '12'`, [srv.id]);

  // Plex away: nothing is cleared.
  down = true;
  onPlex.clear();
  await syncPlexWatched(db, fake);
  assert.deepEqual(await mine(), { Dune: 6, Alien: 10, 'Not on Plex': 6 });
  down = false;

  // Clearing in MUSE clears on Plex.
  sent.length = 0;
  onPlex.set('10', 6).set('11', 10);
  assert.deepEqual((await rate(alien, null)).json(), { rating: null, onPlex: true });
  assert.deepEqual(sent, ['kid-on-m1 11=-1']);
  onPlex.delete('11');

  // A title Plex no longer returns (gone before the library sync noticed) keeps its rating.
  await rate(bear, 9);
  gone.add('20');
  await syncPlexWatched(db, fake);
  assert.equal((await mine())['The Bear'], 9);
  gone.clear();
  onPlex.set('20', 9);

  // A rating changed in MUSE after a read began isn't overwritten or cleared by that read.
  await applyPlexRatings(db, kid.id, [{ serverId: srv.id, key: '10', rating: 2 }, { serverId: srv.id, key: '20' }], new Date(Date.now() - 3_600_000));
  assert.deepEqual([(await mine()).Dune, (await mine())['The Bear']], [6, 9]);
  // Nor is one cleared in MUSE after it began brought back by it.
  await rate(bear, null);
  await applyPlexRatings(db, kid.id, [{ serverId: srv.id, key: '20', rating: 9 }], new Date(Date.now() - 3_600_000));
  assert.equal((await mine())['The Bear'], undefined);
  assert.deepEqual((await app.inject({ url: `/api/works/${bear}/rating`, headers: k })).json(), { rating: null });
  // A read that began after the clear does bring in a rating made on Plex since.
  await applyPlexRatings(db, kid.id, [{ serverId: srv.id, key: '20', rating: 8 }], new Date(Date.now() + 1000));
  assert.equal((await mine())['The Bear'], 8);

  // Two servers have it and one fails: the other still gets it, and the answer says which didn't.
  const { rows: [cabin] } = await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Cabin', '{"url":"http://cabin:32400","token":"owner","machineId":"M1"}') returning id`);
  await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, '10', '1', 'movie', 'Dune', $2, 'matched')`, [cabin.id, dune]);
  sent.length = 0;
  const both = (await rate(dune, 7)).json();
  assert.deepEqual(sent, ['kid-on-m1 10=7']);
  assert.equal(both.onPlex, true);
  assert.match(both.note, /Cabin didn’t take it/);
  // A server MUSE has no machine ID for is reported as that, not as unshared.
  await db.query(`update media_server set settings = settings - 'machineId', name = 'Attic' where id = $1`, [cabin.id]);
  const attic = (await rate(dune, 6)).json();
  assert.match(attic.note, /can’t tell which Plex server Attic is/);
  assert.doesNotMatch(attic.note, /isn’t shared/);
  await app.close();
});
