import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { savePlexToken } from '../src/identity.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('watched')); });
after(async () => { if (url) await drop(); });

// plex.tv gives each account its own token for the server M1; the server records who marked what.
const marks: string[] = [];
let pmsDown = false;
const fake = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const token = new Headers(init?.headers).get('x-plex-token');
  if (u.host === 'plex.tv' && u.pathname === '/api/v2/resources') {
    const access = { 'kid-token': 'kid-on-m1' }[token ?? ''];
    return Response.json([{ name: 'Home', provides: 'server', clientIdentifier: 'M1', owned: false, ...(access ? { accessToken: access } : {}), connections: [{ uri: 'http://pms:32400', protocol: 'http', local: true, relay: false }] }]);
  }
  if (u.host === 'pms:32400' && (u.pathname === '/:/scrobble' || u.pathname === '/:/unscrobble')) {
    if (pmsDown) return new Response('no', { status: 503 });
    assert.equal(u.searchParams.get('identifier'), 'com.plexapp.plugins.library');
    marks.push(`${token} ${u.pathname.slice(3)} ${u.searchParams.get('key')}`);
    return new Response(null, { status: 200 });
  }
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

test('marking watched: MUSE shows it, Plex gets it with the person’s own token, unwatched takes it back', { skip }, async () => {
  const app = buildApp({ db, fetch: fake });
  const pw = await hashPassword('a password');
  const { rows: [kid] } = await db.query(`insert into app_user (username, password_hash, roles, plex_id) values ('kid', $1, '{request}', '501') returning id`, [pw]);
  await db.query(`insert into app_user (username, password_hash, roles, plex_id) values ('nosign', $1, '{request}', '502')`, [pw]);
  await db.query(`insert into app_user (username, password_hash, roles) values ('solo', $1, '{request}')`, [pw]);
  await savePlexToken(db, kid.id, 'kid-token');
  const { rows: [srv] } = await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{"url":"http://pms:32400","token":"owner","machineId":"M1"}') returning id`);
  const { rows: [film] } = await db.query(`insert into work (kind, title, year, added_at) values ('movie', 'Dune', 2021, now()) returning id`);
  const { rows: [show] } = await db.query(`insert into work (kind, title, added_at) values ('series', 'Night Harbor', now()) returning id`);
  const { rows: [s1] } = await db.query(`insert into unit (work_id, kind, numbering) values ($1, 'season', '{"aired":{"season":1}}') returning id`, [show.id]);
  const eps = (await db.query(`insert into unit (work_id, parent_id, kind, numbering) select $1, $2, 'episode', jsonb_build_object('aired', jsonb_build_object('season', s, 'episode', e))
     from (values (1, 1), (1, 2), (2, 1)) v(s, e) returning id`, [show.id, s1.id])).rows.map((r) => r.id as string);
  await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, '10', '1', 'movie', 'Dune', $2, 'matched'), ($1, '20', '2', 'show', 'Night Harbor', $3, 'matched')`, [srv.id, film.id, show.id]);
  for (const [i, [s, e]] of [[1, 1], [1, 2], [2, 1]].entries()) {
    await db.query(`insert into media_item (server_id, key, section_key, type, parent_key, title, season, episode, work_id, unit_id, match) values ($1, $2, '2', 'episode', '20', $3, $4, $5, $6, $7, 'matched')`,
      [srv.id, `2${s}${e}`, `Ep ${e}`, s, e, show.id, eps[i]]);
  }
  const login = async (username: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const k = await login('kid');
  const mark = (workId: string, body: object, headers = k) => app.inject({ method: 'PUT', url: `/api/works/${workId}/watched`, headers, payload: body });
  const ringsFor = async (workId: string) => (await app.inject({ url: `/api/works/${workId}/episode-watchers`, headers: k })).json()
    .filter((w: { userId: string }) => w.userId === kid.id).map((w: { unitId: string; finished: boolean }) => [eps.indexOf(w.unitId), w.finished]).sort();

  // A film: marked in MUSE (counts as watched, adds no watch time) and on Plex with the kid's own server token.
  assert.deepEqual((await mark(film.id, { watched: true })).json(), { marked: 1, onPlex: true });
  assert.deepEqual(marks, ['kid-on-m1 scrobble 10']);
  const [w] = (await app.inject({ url: `/api/works/${film.id}/watchers`, headers: k })).json();
  assert.deepEqual([w.userId, w.finished, w.watchedMs], [kid.id, 1, 0]);
  assert.deepEqual((await mark(film.id, { watched: true })).json().marked, 1, 'marking again changes nothing');
  assert.equal((await db.query(`select count(*)::int as n from play_event where work_id = $1`, [film.id])).rows[0].n, 1);

  // One season of a show, then one episode unwatched.
  marks.length = 0;
  assert.equal((await mark(show.id, { watched: true, season: 1 })).json().marked, 2);
  assert.deepEqual(marks.sort(), ['kid-on-m1 scrobble 211', 'kid-on-m1 scrobble 212']);
  assert.deepEqual(await ringsFor(show.id), [[0, true], [1, true]]);
  marks.length = 0;
  assert.deepEqual((await mark(show.id, { watched: false, unitId: eps[1] })).json(), { marked: 1, onPlex: true });
  assert.deepEqual(marks, ['kid-on-m1 unscrobble 212']);
  assert.deepEqual(await ringsFor(show.id), [[0, true]]);

  // Real viewing history stays when you mark something unwatched.
  await db.query(`insert into play_event (server_id, session, item_key, account, media_type, title, work_id, state, position_ms, duration_ms, source) values ($1, 'history:1', '10', '501', 'movie', 'Dune', $2, 'stopped', 9000000, 9000000, 'plex_history')`, [srv.id, film.id]);
  assert.match((await mark(film.id, { watched: false })).json().note, /still counts it as watched/);
  assert.equal((await db.query(`select count(*)::int as n from play_event where work_id = $1`, [film.id])).rows[0].n, 1, 'only the mark went');

  // Plex not answering: MUSE keeps the mark and says so.
  pmsDown = true;
  const down = (await mark(show.id, { watched: true, unitId: eps[2] })).json();
  assert.equal(down.onPlex, false);
  assert.match(down.note, /Plex didn’t take it/);
  assert.deepEqual(await ringsFor(show.id), [[0, true], [2, true]]);
  pmsDown = false;

  // Linked to Plex but never signed in with it: MUSE only. Not linked at all: refused. Not on Plex: nothing to mark.
  const n = await login('nosign');
  assert.deepEqual((await mark(film.id, { watched: true }, n)).json().onPlex, false);
  assert.equal((await mark(film.id, { watched: true }, await login('solo'))).statusCode, 400);
  const { rows: [elsewhere] } = await db.query(`insert into work (kind, title) values ('movie', 'Not on Plex') returning id`);
  assert.equal((await mark(elsewhere.id, { watched: true })).statusCode, 404);
  assert.equal((await app.inject({ method: 'PUT', url: `/api/works/${film.id}/watched`, payload: { watched: true } })).statusCode, 401);
  await app.close();
});
