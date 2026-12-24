import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { savePlexToken } from '../src/identity.ts';
import { PUSH_GIVE_UP_MS, pushWatchedJob, syncPlexWatched } from '../src/watched.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('watched')); });
after(async () => { if (url) await drop(); });

// plex.tv gives each account its own token for the server M1; the server records who marked what.
const marks: string[] = [];
let pmsDown = false;
let pmsSlow = false;
// What the kid's own Plex account says they've watched: rating key → lastViewedAt (seconds).
const onPlex = new Map<string, number>();
const reads: string[] = [];
const fake = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const token = new Headers(init?.headers).get('x-plex-token');
  if (u.host === 'plex.tv' && u.pathname === '/api/v2/resources') {
    const access = { 'kid-token': 'kid-on-m1' }[token ?? ''];
    return Response.json([{ name: 'Home', provides: 'server', clientIdentifier: 'M1', owned: false, ...(access ? { accessToken: access } : {}), connections: [{ uri: 'http://pms:32400', protocol: 'http', local: true, relay: false }] }]);
  }
  if (u.host === 'pms:32400' && (u.pathname === '/:/scrobble' || u.pathname === '/:/unscrobble')) {
    if (pmsSlow) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    if (pmsDown) return new Response('no', { status: 503 });
    assert.equal(u.searchParams.get('identifier'), 'com.plexapp.plugins.library');
    marks.push(`${token} ${u.pathname.slice(3)} ${u.searchParams.get('key')}`);
    return new Response(null, { status: 200 });
  }
  if (u.host === 'pms:32400' && u.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '1', type: 'movie', title: 'Films' }, { key: '2', type: 'show', title: 'TV' }, { key: '3', type: 'artist', title: 'Music' }] } });
  const sec = /^\/library\/sections\/(\d)\/all$/.exec(u.pathname);
  if (u.host === 'pms:32400' && sec) {
    reads.push(`${token} ${sec[1]} type=${u.searchParams.get('type')} unwatched=${u.searchParams.get('unwatched')}`);
    const movies = sec[1] === '1';
    const list = [...onPlex].filter(([k]) => movies ? k === '10' : k !== '10').map(([k, at]) => ({ ratingKey: k, type: movies ? 'movie' : 'episode', title: k, viewCount: 1, lastViewedAt: at }));
    return Response.json({ MediaContainer: { totalSize: list.length, size: list.length, Metadata: list } });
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
  assert.match((await mark(film.id, { watched: false })).json().note, /really watched it stay in your history/);
  assert.equal((await db.query(`select count(*)::int as n from play_event where work_id = $1`, [film.id])).rows[0].n, 1, 'only the mark went');

  // Plex not answering: MUSE keeps the mark and says so.
  pmsDown = true;
  const down = (await mark(show.id, { watched: true, unitId: eps[2] })).json();
  assert.equal(down.onPlex, false);
  assert.match(down.note, /Plex didn’t take it.*try again/);
  assert.deepEqual(await ringsFor(show.id), [[0, true], [2, true]]);
  // It is queued, and the job fails (so the queue tries again) for as long as Plex is away.
  const queued = async () => (await db.query(`select payload from job where kind = 'push-watched' and status = 'queued'`)).rows.map((r) => r.payload as Record<string, unknown>);
  const bare = ({ since: _since, ...p }: Record<string, unknown>) => p;
  assert.deepEqual((await queued()).map(bare), [{ userId: kid.id, workId: show.id, unitId: eps[2] }]);
  await assert.rejects(pushWatchedJob(db, fake, (await queued())[0]), /tried again/);
  // A server that does not answer in time is away too, not an error of MUSE's.
  pmsSlow = true;
  await assert.rejects(pushWatchedJob(db, fake, (await queued())[0]), /tried again/);
  pmsSlow = false;
  // Out of quick tries: hourly from then on, until a day has passed since the mark.
  const last = { attempts: 5, maxAttempts: 5 };
  assert.deepEqual(await pushWatchedJob(db, fake, (await queued())[0], last), { rescheduleAfterMs: 3_600_000 });
  await assert.rejects(pushWatchedJob(db, fake, { ...(await queued())[0], since: Date.now() - PUSH_GIVE_UP_MS - 1 }, last), /tried again/);
  // Meanwhile Plex can be read, and does not list episode 3 as watched: the sync does not take that as "unmarked on Plex".
  onPlex.set('211', Math.floor(Date.now() / 1000));
  await syncPlexWatched(db, fake);
  assert.deepEqual(await ringsFor(show.id), [[0, true], [2, true]], 'a mark still on its way is not taken back');
  onPlex.clear();
  reads.length = 0;
  // An unwatch that did not get through is queued the same way; by the time Plex is back the person has changed
  // their mind about one of the two, and Plex is told what holds now, not what was asked then.
  marks.length = 0;
  assert.match((await mark(show.id, { watched: false, season: 1 })).json().note, /try again/);
  const unwatch = (await queued()).find((p) => p.season === 1)!;
  assert.deepEqual(bare(unwatch), { userId: kid.id, workId: show.id, season: 1 });
  await mark(show.id, { watched: true, unitId: eps[0] });
  pmsDown = false;
  assert.deepEqual(marks, []);
  await pushWatchedJob(db, fake, unwatch);
  assert.deepEqual(marks.sort(), ['kid-on-m1 scrobble 211', 'kid-on-m1 unscrobble 212']);
  await pushWatchedJob(db, fake, (await queued())[0]);
  assert.equal(marks.at(-1), 'kid-on-m1 scrobble 221');
  await db.query(`delete from job where kind = 'push-watched'`);

  // Linked to Plex but never signed in with it, not linked at all, or not on Plex: MUSE keeps it itself.
  const n = await login('nosign');
  assert.deepEqual((await mark(film.id, { watched: true }, n)).json().onPlex, false);
  const solo = await login('solo');
  assert.deepEqual((await mark(film.id, { watched: true }, solo)).json(), { marked: 1, onPlex: false });
  assert.equal((await app.inject({ url: `/api/works/${film.id}/watch-state`, headers: solo })).json().watched, true);
  const { rows: [elsewhere] } = await db.query(`insert into work (kind, title) values ('movie', 'Not on Plex') returning id`);
  assert.deepEqual((await mark(elsewhere.id, { watched: true })).json(), { marked: 1, onPlex: false });
  assert.equal((await db.query(`select account from play_event where work_id = $1`, [elsewhere.id])).rows[0].account, `muse:${kid.id}`, 'kept under their MUSE account');
  await mark(elsewhere.id, { watched: false });
  assert.equal((await mark(crypto.randomUUID(), { watched: true })).statusCode, 404);
  assert.equal((await app.inject({ method: 'PUT', url: `/api/works/${film.id}/watched`, payload: { watched: true } })).statusCode, 401);
  await app.close();
});

// Runs after the test above, on what it left: the film unmarked (a real play stays), episodes 1 and 3 marked, episode 2 not.
test('what people mark on Plex comes into MUSE, as them; marks Plex dropped go; real plays stay', { skip }, async () => {
  const { rows: [kid] } = await db.query(`select id from app_user where username = 'kid'`);
  const eps = (await db.query(`select unit_id as id from media_item where type = 'episode' order by key`)).rows.map((r) => r.id as string);
  onPlex.set('10', 1_700_000_000).set('211', 1_700_000_100).set('212', 1_700_000_200); // episode 3 (221) isn't watched on Plex any more
  await syncPlexWatched(db, fake);
  assert.deepEqual(reads.sort(), ['kid-on-m1 1 type=1 unwatched=0', 'kid-on-m1 2 type=4 unwatched=0'], 'their own token, watched only, films and episodes, no music (ratings are off for them)');
  const marked = (await db.query(`select item_key, extract(epoch from at)::int as at from play_event where session like 'manual:' || $1 || ':%' order by item_key`, [kid.id])).rows;
  assert.deepEqual(marked.map((m) => m.item_key), ['211', '212'], 'episode 1 stays marked, episode 2 came in, episode 3 went; the film has a real play so needs no mark');
  assert.equal(marked[1].at, 1_700_000_200, 'at the time Plex has');
  assert.equal((await db.query(`select count(*)::int as n from play_event where item_key = '10' and session not like 'manual:%'`)).rows[0].n, 1, 'the real play stays');
  const rings = (await db.query(`select unit_id from play_history where account = '501' and complete and unit_id is not null`)).rows.map((r) => eps.indexOf(r.unit_id)).sort();
  assert.deepEqual(rings, [0, 1]);

  // Nothing new: nothing changes. Not watched on Plex at all: their marks go, their real plays don't.
  await syncPlexWatched(db, fake);
  assert.equal((await db.query(`select count(*)::int as n from play_event where session like 'manual:' || $1 || ':%'`, [kid.id])).rows[0].n, 2);
  const native = async () => (await db.query(`select ws.watched from watch_state ws where ws.user_id = $1 and ws.unit_id = $2`, [kid.id, eps[0]])).rows[0].watched;
  assert.equal(await native(), true, 'their own state in MUSE agrees');
  onPlex.clear();
  await syncPlexWatched(db, fake);
  assert.equal(await native(), false, 'unmarked on Plex: unmarked in MUSE');
  assert.equal((await db.query(`select count(*)::int as n from play_event where session like 'manual:' || $1 || ':%'`, [kid.id])).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int as n from play_history where account = '501' and complete`)).rows[0].n, 1);

  // A second server that answers with an error: the healthy one is still read, and the person gets a warning.
  await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Cabin', '{"url":"http://cabin:32400","token":"owner","machineId":"M1"}')`);
  onPlex.set('212', 1_700_000_300);
  await syncPlexWatched(db, fake);
  assert.equal((await db.query(`select count(*)::int as n from play_event where session = 'manual:' || $1 || ':212'`, [kid.id])).rows[0].n, 1);
  const { rows: [warn] } = await db.query(`select title from attention where dedupe_key = 'plex-watched:' || $1`, [kid.id]);
  assert.equal(warn?.title, 'Can’t read what kid watched on Cabin');
});
