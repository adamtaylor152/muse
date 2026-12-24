// Native watch state: watched, resume and next-up for someone with no Plex or Jellyfin account, and Plex as a sync peer.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { refreshPlays } from '../src/plays.ts';
import { recordProgress, unmarkPeerGone } from '../src/watch-state.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
const users: Record<string, { id: string; headers: { cookie: string } }> = {};
let film: string;
let filmFile: string;
let show: string;
let eps: string[];
let epFiles: string[];

before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('watch_state'));
  app = buildApp({ db });
  for (const [name, plexId] of [['ana', null], ['ben', null], ['pat', '501']] as const) {
    const { rows: [u] } = await db.query(`insert into app_user (username, password_hash, roles, plex_id) values ($1, $2, '{request}', $3) returning id`, [name, await hashPassword('a password'), plexId]);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password: 'a password' } });
    users[name] = { id: u.id, headers: { cookie: String(login.headers['set-cookie']).split(';')[0]! } };
  }
  const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
  film = await one(`insert into work (kind, title) values ('movie', 'Big Buck Bunny') returning id`);
  filmFile = await one(`insert into file (work_id, path, size, duration_ms) values ($1, '/media/Big Buck Bunny (2008)/film.mkv', 1, 600000) returning id`, [film]);
  show = await one(`insert into work (kind, title) values ('series', 'Pioneer One') returning id`);
  eps = [];
  epFiles = [];
  for (let e = 1; e <= 3; e++) {
    const id = await one(`insert into unit (work_id, kind, title, air_date, numbering) values ($1, 'episode', $2, '2010-06-16', jsonb_build_object('aired', jsonb_build_object('season', 1, 'episode', $3::int))) returning id`, [show, `Episode ${e}`, e]);
    eps.push(id);
    epFiles.push(await one(`insert into file (work_id, path, size, duration_ms, unit_ids) values ($1, $2, 1, 1800000, $3) returning id`, [show, `/media/Pioneer One/S01E0${e}.mkv`, [id]]));
  }
  // A special, and an episode that has not aired and has no file: neither is part of "the whole show".
  await one(`insert into unit (work_id, kind, title, air_date, numbering) values ($1, 'episode', 'Behind the scenes', '2010-01-01', '{"aired":{"season":0,"episode":1}}') returning id`, [show]);
  await one(`insert into unit (work_id, kind, title, air_date, numbering) values ($1, 'episode', 'Episode 4', current_date + 30, '{"aired":{"season":1,"episode":4}}') returning id`, [show]);
});
after(async () => {
  if (!url) return;
  await app.close();
  await drop();
});

const as = (who: string) => users[who]!.headers;
const mark = (who: string, workId: string, body: object) => app.inject({ method: 'PUT', url: `/api/works/${workId}/watched`, headers: as(who), payload: body });
const state = async (who: string, workId: string) => (await app.inject({ url: `/api/works/${workId}/watch-state`, headers: as(who) })).json();
const resume = async (who: string) => ((await app.inject({ url: '/api/me/continue', headers: as(who) })).json() as Record<string, unknown>[])
  .map((c) => [c.workId, c.kind, c.unitId, c.episode, c.positionMs]);
const session = (who: string, path: string, payload?: object) => app.inject({ method: 'POST', url: `/api/playback/sessions${path}`, headers: as(who), ...(payload ? { payload } : {}) });

test('with no Plex or Jellyfin anywhere, a person marks watched and unwatched, and it shows in rings and history', { skip }, async () => {
  assert.equal((await db.query(`select count(*)::int as n from media_server`)).rows[0].n, 0);
  assert.deepEqual(await state('ana', film), { workId: film, watched: false, watchedAt: null, positionMs: 0, durationMs: null, units: [] });

  assert.deepEqual((await mark('ana', film, { watched: true })).json(), { marked: 1, onPlex: false });
  assert.equal((await state('ana', film)).watched, true);
  assert.equal((await mark('ana', film, { watched: true })).json().marked, 1, 'marking again changes nothing');
  assert.equal((await db.query(`select count(*)::int as n from play_event where work_id = $1`, [film])).rows[0].n, 1);
  const watchers = (await app.inject({ url: `/api/works/${film}/watchers`, headers: as('ana') })).json();
  assert.deepEqual(watchers.map((w: Record<string, unknown>) => [w.userId, w.finished, w.watchedMs]), [[users.ana!.id, 1, 0]], 'seen, with no watch time added');
  assert.equal((await state('ben', film)).watched, false, 'each person has their own');

  // The whole show: its aired regular episodes. One season, one episode, and taking one back.
  assert.equal((await mark('ana', show, { watched: true })).json().marked, 3);
  assert.deepEqual((await state('ana', show)).units.map((u: Record<string, unknown>) => [u.unitId, u.watched]), eps.map((e) => [e, true]));
  assert.equal((await mark('ana', show, { watched: false, unitId: eps[2] })).json().marked, 1);
  assert.deepEqual((await state('ana', show)).units.map((u: Record<string, unknown>) => u.watched), [true, true, false]);
  const rings = (await app.inject({ url: `/api/works/${show}/episode-watchers`, headers: as('ana') })).json();
  assert.deepEqual(rings.filter((r: { finished: boolean }) => r.finished).map((r: { unitId: string }) => eps.indexOf(r.unitId)).sort(), [0, 1]);
  assert.deepEqual(await resume('ana'), [[show, 'next', eps[2], 3, null]], 'next up: the first episode not watched');
  assert.equal((await mark('ana', show, { watched: false, season: 1 })).json().marked, 3, 'a season: its aired episodes');
  assert.equal((await mark('ana', film, { watched: false })).json().marked, 1);
  assert.equal((await state('ana', film)).watched, false);
  assert.equal((await db.query(`select count(*)::int as n from play_event`)).rows[0].n, 0, 'the marks are gone');
  assert.deepEqual(await resume('ana'), []);

  assert.equal((await mark('ana', crypto.randomUUID(), { watched: true })).statusCode, 404);
  const { rows: [adult] } = await db.query(`insert into work (kind, title, metadata) values ('movie', 'Sintel', '{"certification":"R"}') returning id`);
  await db.query(`update app_user set rating_cap = 'PG' where id = $1`, [users.ben!.id]);
  assert.equal((await mark('ben', adult.id, { watched: true })).statusCode, 404, 'above their rating cap');
  await db.query(`update app_user set rating_cap = null where id = $1`, [users.ben!.id]);
  assert.equal((await app.inject({ url: `/api/works/${film}/watch-state` })).statusCode, 401);
});

test('playing through Muse keeps the resume point, marks watched near the end, and offers the next episode', { skip }, async () => {
  const s = (await session('ben', '', { fileId: filmFile })).json();
  await session('ben', `/${s.id}/progress`, { positionMs: 200_000 });
  assert.deepEqual([(await state('ben', film)).positionMs, (await state('ben', film)).durationMs, (await state('ben', film)).watched], [200_000, 600_000, false]);
  await session('ben', `/${s.id}/heartbeat`);
  await session('ben', `/${s.id}/stop`, { positionMs: 250_000 });
  assert.deepEqual(await resume('ben'), [[film, 'resume', null, null, 250_000]], 'resume where they stopped, before any history refresh');

  // Back later, to the end: watched, nothing to resume, and the peers are told once.
  const again = (await session('ben', '', { fileId: filmFile, positionMs: 250_000 })).json();
  await session('ben', `/${again.id}/progress`, { positionMs: 560_000 });
  await session('ben', `/${again.id}/stop`, { positionMs: 590_000 });
  const done = await state('ben', film);
  assert.deepEqual([done.watched, done.positionMs, typeof done.watchedAt], [true, 0, 'string']);
  assert.deepEqual(await resume('ben'), []);
  assert.equal((await db.query(`select count(*)::int as n from job where kind = 'push-watched' and payload->>'userId' = $1`, [users.ben!.id])).rows[0].n, 1);

  // An episode, finished: the next one is up. Then that one, partway: resume it.
  const e1 = (await session('ben', '', { fileId: epFiles[0] })).json();
  await session('ben', `/${e1.id}/stop`, { positionMs: 1_750_000 });
  assert.deepEqual(await resume('ben'), [[show, 'next', eps[1], 2, null]]);
  const e2 = (await session('ben', '', { fileId: epFiles[1] })).json();
  await session('ben', `/${e2.id}/stop`, { positionMs: 700_000 });
  assert.deepEqual(await resume('ben'), [[show, 'resume', eps[1], 2, 700_000]]);

  // Marking unwatched clears the resume point too, and stays unwatched though the plays are in history.
  await refreshPlays(db);
  await mark('ben', film, { watched: false });
  await refreshPlays(db);
  assert.equal((await state('ben', film)).watched, false);
});

test('Plex is a sync peer: plays there come into the native state, newer state here wins, and a mark Plex took back goes', { skip }, async () => {
  const { rows: [srv] } = await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{"url":"http://pms","token":"t"}') returning id`);
  await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, '10', '1', 'movie', 'Big Buck Bunny', $2, 'matched')`, [srv.id, film]);
  for (const [i, e] of eps.entries()) await db.query(`insert into media_item (server_id, key, section_key, type, title, season, episode, work_id, unit_id, match) values ($1, $2, '2', 'episode', 'e', 1, $3, $4, $5, 'matched')`, [srv.id, `2${i}`, i + 1, show, e]);
  let n = 0;
  const play = (key: string, workId: string, unitId: string | null, ago: string, pos: number, dur: number) => db.query(
    `insert into play_event (server_id, session, item_key, account, media_type, title, work_id, unit_id, state, position_ms, duration_ms, source, at)
     values ($1, $2, $3, '501', $4, 't', $5, $6, 'stopped', $7, $8, 'plex_history', now() - $9::interval)`,
    [srv.id, `plex${n++}`, key, unitId ? 'episode' : 'movie', workId, unitId, pos, dur, ago]);

  await play('20', show, eps[0]!, '2 days', 1_800_000, 1_800_000); // finished on Plex
  await play('21', show, eps[1]!, '1 day', 600_000, 1_800_000); // partway on Plex
  await refreshPlays(db);
  assert.deepEqual((await state('pat', show)).units.map((u: Record<string, unknown>) => [u.unitId, u.watched, u.positionMs]), [[eps[0], true, 0], [eps[1], false, 600_000]]);
  assert.deepEqual(await resume('pat'), [[show, 'resume', eps[1], 2, 600_000]]);
  assert.deepEqual((await state('ana', show)).units.map((u: Record<string, unknown>) => u.watched), [false, false, false], 'only the person whose Plex account it is');

  // Unwatched here, after that play: an old play arriving late does not undo it; a new one does.
  await mark('pat', show, { watched: false, unitId: eps[0] });
  await play('20', show, eps[0]!, '3 days', 1_800_000, 1_800_000);
  await refreshPlays(db);
  assert.equal((await state('pat', show)).units[0].watched, false);
  await db.query(`insert into play_event (server_id, session, item_key, account, media_type, title, work_id, unit_id, state, position_ms, duration_ms, source, at)
    values ($1, 'plex-new', '20', '501', 'episode', 't', $2, $3, 'stopped', 1800000, 1800000, 'plex_history', now() + interval '1 second')`, [srv.id, show, eps[0]]);
  await refreshPlays(db);
  assert.equal((await state('pat', show)).units[0].watched, true);

  // A mark Plex no longer has: unwatched here, unless a finished play is left.
  await mark('pat', film, { watched: true });
  assert.equal((await state('pat', film)).watched, true);
  await db.query(`delete from play_event where server_id = $1 and item_key = '10'`, [srv.id]);
  await refreshPlays(db);
  const gone = (readAt: Date) => unmarkPeerGone(db, [{ userId: users.pat!.id, workId: film, unitId: null, readAt }, { userId: users.pat!.id, workId: show, unitId: eps[0]!, readAt }]);
  assert.equal(await gone(new Date(Date.now() - 60_000)), 0, 'Plex was read before the mark here: the mark here is newer and stays');
  assert.equal(await gone(new Date(Date.now() + 1000)), 1);
  assert.equal((await state('pat', film)).watched, false);
  assert.equal((await state('pat', show)).units[0].watched, true, 'really watched: stays');

  // Plays recorded against a duplicate that was since merged count for the title as it is now, once.
  const { rows: [dup] } = await db.query(`insert into work (kind, title, status, merged_into) values ('series', 'Pioneer One (duplicate)', 'merged', $1) returning id`, [show]);
  await play('22', dup.id, eps[2]!, '5 hours', 1_800_000, 1_800_000);
  await play('22', show, eps[2]!, '4 hours', 1_800_000, 1_800_000);
  await refreshPlays(db);
  const third = (await state('pat', show)).units.find((u: { unitId: string }) => u.unitId === eps[2]);
  assert.equal(third.watched, true);
  assert.equal((await db.query(`select count(*)::int as n from watch_state where work_id = $1`, [dup.id])).rows[0].n, 0);
});

test('a finished play that arrives late, or whose title is only matched later, still counts; rings are one per person and follow watch state', { skip }, async () => {
  const { rows: [lee] } = await db.query(`insert into app_user (username, password_hash, roles, plex_id) values ('lee', $1, '{request}', '777') returning id`, [await hashPassword('a password')]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'lee', password: 'a password' } });
  users.lee = { id: lee.id, headers: { cookie: String(login.headers['set-cookie']).split(';')[0]! } };
  const { rows: [srv] } = await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Den', '{"url":"http://den","token":"t"}') returning id`);
  await db.query(`insert into media_item (server_id, key, section_key, type, title, season, episode, work_id, unit_id, match) values ($1, 'e2', '2', 'episode', 'e', 1, 2, $2, $3, 'matched')`, [srv.id, show, eps[1]]);
  let n = 0;
  const plexPlay = (key: string, type: string, ago: string) => db.query(
    `insert into play_event (server_id, session, item_key, account, media_type, title, state, position_ms, duration_ms, source, at)
     values ($1, $2, $3, '777', $4, 't', 'stopped', 1800000, 1800000, 'plex_history', now() - $5::interval)`, [srv.id, `den${n++}`, key, type, ago]);
  const second = async () => (await state('lee', show)).units.find((u: { unitId: string }) => u.unitId === eps[1]);
  const rings = async (who: string) => ((await app.inject({ url: `/api/works/${show}/episode-watchers`, headers: as(who) })).json() as { unitId: string; userId: string; finished: boolean }[])
    .filter((w) => w.userId === lee.id && w.unitId === eps[1]).map((w) => w.finished);

  // Ten minutes into episode 2 in Muse, now. Then Plex reports a finished play of it from an hour ago.
  const s = (await session('lee', '', { fileId: epFiles[1] })).json();
  await session('lee', `/${s.id}/progress`, { positionMs: 600_000 });
  await session('lee', `/${s.id}/stop`);
  assert.deepEqual([(await second()).watched, (await second()).positionMs], [false, 600_000]);
  await plexPlay('e2', 'episode', '1 hour');
  await refreshPlays(db);
  assert.deepEqual([(await second()).watched, (await second()).positionMs], [true, 600_000], 'watched, and the newer resume point is kept');
  assert.deepEqual(await rings('lee'), [true], 'one ring for the person, not one per place they played it');
  assert.equal(((await app.inject({ url: `/api/works/${show}/watchers`, headers: as('lee') })).json() as { userId: string }[]).filter((w) => w.userId === lee.id).length, 1);

  // Marked unwatched: the ring empties though both plays stay in history, and an older finished play arriving now changes nothing.
  await mark('lee', show, { watched: false, unitId: eps[1] });
  assert.deepEqual(await rings('lee'), [false]);
  await plexPlay('e2', 'episode', '2 hours');
  await refreshPlays(db);
  assert.equal((await second()).watched, false);
  assert.deepEqual(await rings('lee'), [false]);

  // A film Plex has that Muse had not matched when it was played: once it is matched, the play counts.
  const { rows: [film2] } = await db.query(`insert into work (kind, title) values ('movie', 'Elephants Dream') returning id`);
  await db.query(`insert into media_item (server_id, key, section_key, type, title) values ($1, 'm9', '1', 'movie', 'Elephants Dream')`, [srv.id]);
  await plexPlay('m9', 'movie', '3 hours');
  await refreshPlays(db);
  assert.equal((await state('lee', film2.id)).watched, false);
  await db.query(`update media_item set work_id = $2, match = 'manual' where server_id = $1 and key = 'm9'`, [srv.id, film2.id]);
  assert.equal((await db.query(`select count(*)::int as n from watch_state_refold`)).rows[0].n, 1);
  await refreshPlays(db);
  assert.equal((await state('lee', film2.id)).watched, true);
  await refreshPlays(db);
  assert.equal((await db.query(`select count(*)::int as n from watch_state_refold`)).rows[0].n, 0, 'read twice, then done');
});

test('the household sets where watched, resume and Continue watching draw their lines', { skip }, async () => {
  const { rows: [boss] } = await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ('boss', $1, '{admin}') returning id`, [await hashPassword('a password')]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'boss', password: 'a password' } });
  users.boss = { id: boss!.id, headers: { cookie: String(login.headers['set-cookie']).split(';')[0]! } };
  const set = (who: string, payload: object) => app.inject({ method: 'PUT', url: '/api/settings/watching', headers: as(who), payload });
  const mine = async (workId: string) => (await resume('boss')).filter((r) => r[0] === workId).map((r) => [r[1], r[4]]);
  const play = (workId: string, positionMs: number) => recordProgress(db, { userId: boss!.id, workId, unitId: null, positionMs, durationMs: 600_000 });
  const movie = async (title: string) => (await db.query<{ id: string }>(`insert into work (kind, title) values ('movie', $1) returning id`, [title])).rows[0]!.id;

  // As it always was until someone changes it; only an admin sees or changes it, and only within sensible limits.
  assert.deepEqual((await app.inject({ url: '/api/settings/watching', headers: as('boss') })).json(), { watchedPercent: 90, resumeAfterSeconds: 60, continueDays: 60 });
  assert.equal((await app.inject({ url: '/api/settings/watching', headers: as('ana') })).statusCode, 403);
  assert.equal((await set('ana', { continueDays: 7 })).statusCode, 403);
  assert.equal((await set('boss', { watchedPercent: 20 })).statusCode, 400);
  assert.equal((await set('boss', { continueDays: 0 })).statusCode, 400);

  // Resume: 45 seconds in is not worth resuming at the usual minute, and is at half a minute.
  const sintel = await movie('Sintel');
  assert.equal(await play(sintel, 45_000), false);
  assert.deepEqual(await mine(sintel), []);
  assert.deepEqual((await set('boss', { resumeAfterSeconds: 30 })).json(), { watchedPercent: 90, resumeAfterSeconds: 30, continueDays: 60 });
  assert.deepEqual(await mine(sintel), [['resume', 45_000]]);

  // Watched: 80% through is not watched at the usual 90%, and is at 75%.
  assert.equal(await play(sintel, 480_000), false);
  assert.equal((await state('boss', sintel)).watched, false);
  assert.equal((await set('boss', { watchedPercent: 75 })).statusCode, 200);
  assert.equal(await play(sintel, 480_000), true);
  assert.equal((await state('boss', sintel)).watched, true);

  // Continue watching: something stopped ten days ago is there with the usual 60 days, and gone with a week.
  const spring = await movie('Spring');
  await play(spring, 120_000);
  await db.query(`update watch_state set updated_at = now() - interval '10 days' where user_id = $1 and work_id = $2`, [boss!.id, spring]);
  assert.deepEqual(await mine(spring), [['resume', 120_000]]);
  assert.equal((await set('boss', { continueDays: 7 })).statusCode, 200);
  assert.deepEqual(await mine(spring), []);
  // A saved value that is not a whole number in range (a restored or hand-edited row) falls back to its default, line by line.
  assert.equal((await set('boss', { watchedPercent: 100 })).statusCode, 400);
  assert.equal((await set('boss', { continueDays: 7.5 })).statusCode, 400);
  assert.deepEqual((await set('boss', { other: 1 })).json(), { watchedPercent: 75, resumeAfterSeconds: 30, continueDays: 7 }, 'a key that is not one of the three is dropped');
  await db.query(`update setting set value = $1 where key = 'watching'`, [JSON.stringify({ watchedPercent: null, resumeAfterSeconds: 'soon', continueDays: 30 })]);
  assert.deepEqual((await app.inject({ url: '/api/settings/watching', headers: as('boss') })).json(), { watchedPercent: 90, resumeAfterSeconds: 60, continueDays: 30 });
  const cosmos = await movie('Cosmos Laundromat');
  assert.equal(await play(cosmos, 60_000), false, 'a broken watched line does not mark everything watched');
  // Back to the usual lines.
  assert.equal((await set('boss', { watchedPercent: 90, resumeAfterSeconds: 60, continueDays: 60 })).statusCode, 200);
});
