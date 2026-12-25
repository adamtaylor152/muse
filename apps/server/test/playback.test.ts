// Native playback sessions: any client reports progress to Muse itself, with no Plex or Jellyfin server connected,
// and the session shows up in Now Playing and in history.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { applyDownloadThrottle } from '../src/acquire.ts';
import { activeRemoteStreamCount } from '../src/backlog-hunter.ts';
import { getSetting, setSetting } from '../src/jobs.ts';
import { enforcePlaybackPolicy, MAX_OPEN_SESSIONS, reapStalePlayback, STALE_AFTER_SEC, throttleForStreams } from '../src/playback.ts';
import { refreshPlays } from '../src/plays.ts';
import { coreHandlers } from '../src/worker.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let movieFile: string;
let episodeFile: string;
let movieId: string;
let showId: string;
let ep2: string;
const users: Record<string, { id: string; headers: { cookie: string } }> = {};

before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('playback'));
  app = buildApp({ db });
  for (const [name, roles, cap] of [['owner', '{admin}', null], ['ana', '{request}', null], ['ben', '{request}', null], ['kid', '{request}', 'PG']] as const) {
    const { rows: [u] } = await db.query(`insert into app_user (username, password_hash, roles, rating_cap) values ($1, $2, $3, $4) returning id`, [name, await hashPassword('a password'), roles, cap]);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password: 'a password' } });
    users[name] = { id: u.id, headers: { cookie: String(login.headers['set-cookie']).split(';')[0]! } };
  }
  const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
  movieId = await one(`insert into work (kind, title, metadata) values ('movie', 'Sintel', '{"certification":"R"}') returning id`);
  movieFile = await one(`insert into file (work_id, path, size, duration_ms) values ($1, '/media/Sintel (2010)/Sintel.mkv', 1, 888000) returning id`, [movieId]);
  showId = await one(`insert into work (kind, title) values ('series', 'Pioneer One') returning id`);
  const { rows: eps } = await db.query<{ id: string }>(
    `insert into unit (work_id, kind, title, numbering) select $1, 'episode', 'Episode ' || e, jsonb_build_object('aired', jsonb_build_object('season', 1, 'episode', e)) from generate_series(1, 2) e returning id`, [showId]);
  ep2 = eps[1]!.id;
  episodeFile = await one(`insert into file (work_id, path, size, unit_ids) values ($1, '/media/Pioneer One/S01E01-E02.mkv', 1, $2) returning id`, [showId, eps.map((e) => e.id)]);
});
after(async () => {
  if (!url) return;
  await app.close();
  await drop();
});

const post = (path: string, who: string, payload?: object) => app.inject({ method: 'POST', url: `/api/playback/sessions${path}`, headers: users[who]!.headers, ...(payload ? { payload } : {}) });
const events = async (session: string) => (await db.query(`select state, position_ms as pos, account, server_id, source, media_type, title, show_title, season, episode, item_key, player from play_event where session = $1 order by id`, [session])).rows;

test('start, progress, pause, resume, heartbeat, stop: one session, visible in Now Playing and history', { skip }, async () => {
  assert.equal((await db.query(`select count(*)::int as n from media_server`)).rows[0].n, 0, 'no Plex or Jellyfin server anywhere');

  const started = await post('', 'ana', { fileId: movieFile, device: { id: 'tv-1', name: 'Living room TV', platform: 'tvOS', app: 'Muse for TV', version: '1.0' }, audioStreamIndex: 1 });
  assert.equal(started.statusCode, 201);
  const s = started.json();
  assert.deepEqual(
    [s.userId, s.fileId, s.workId, s.unitId, s.state, s.positionMs, s.durationMs, s.decision, s.audioStreamIndex, s.subtitleStreamIndex, s.stoppedAt],
    [users.ana!.id, movieFile, movieId, null, 'playing', 0, 888000, 'direct play', 1, null, null],
    'the length comes from the scanned file',
  );
  assert.deepEqual(s.device, { id: 'tv-1', name: 'Living room TV', platform: 'tvOS', app: 'Muse for TV', version: '1.0' });

  const now = (await app.inject({ url: '/api/now-playing', headers: users.owner!.headers })).json();
  assert.deepEqual(now.map((n: Record<string, unknown>) => [n.id, n.serverKind, n.serverName, n.name, n.title, n.state]), [[s.id, 'muse', 'Muse', 'ana', 'Sintel', 'playing']]);

  // Frequent reports move the session but do not each become a play_event.
  for (const positionMs of [5000, 10000, 15000]) {
    const r = await post(`/${s.id}/progress`, 'ana', { positionMs });
    assert.deepEqual([r.statusCode, r.json().positionMs], [200, positionMs]);
  }
  assert.equal((await events(s.id)).length, 1);
  // Thirty seconds on, the next report is recorded.
  await db.query(`update playback_session set event_at = now() - interval '31 seconds' where id = $1`, [s.id]);
  await post(`/${s.id}/progress`, 'ana', { positionMs: 45000, subtitleStreamIndex: 3 });

  const paused = await post(`/${s.id}/pause`, 'ana', { positionMs: 46000 });
  assert.deepEqual([paused.json().state, paused.json().positionMs, paused.json().subtitleStreamIndex], ['paused', 46000, 3]);
  assert.equal((await post(`/${s.id}/heartbeat`, 'ana')).json().state, 'paused');
  assert.equal((await post(`/${s.id}/heartbeat`, 'ana', { state: 'stopped' })).json().state, 'paused', 'a heartbeat changes nothing');
  const resumed = await post(`/${s.id}/progress`, 'ana', { positionMs: 46000, state: 'playing', subtitleStreamIndex: null, decision: 'transcode' });
  assert.deepEqual([resumed.json().state, resumed.json().subtitleStreamIndex, resumed.json().decision], ['playing', null, 'transcode']);
  assert.equal((await post(`/${s.id}/progress`, 'ana', { positionMs: 999_999_999 })).json().positionMs, 888000, 'never past the end');

  const mine = (await app.inject({ url: '/api/playback/sessions', headers: users.ana!.headers })).json();
  assert.deepEqual(mine.map((x: { id: string }) => x.id), [s.id]);

  const stopped = await post(`/${s.id}/stop`, 'ana', { positionMs: 870000 });
  assert.deepEqual([stopped.statusCode, stopped.json().state, stopped.json().positionMs, typeof stopped.json().stoppedAt], [200, 'stopped', 870000, 'string']);
  assert.equal((await post(`/${s.id}/stop`, 'ana')).statusCode, 200, 'stopping twice is fine');
  assert.equal((await post(`/${s.id}/progress`, 'ana', { positionMs: 1 })).statusCode, 409);
  assert.equal((await post(`/${s.id}/heartbeat`, 'ana')).statusCode, 409);
  assert.deepEqual((await app.inject({ url: '/api/playback/sessions', headers: users.ana!.headers })).json(), []);
  assert.deepEqual((await app.inject({ url: '/api/now-playing', headers: users.owner!.headers })).json(), []);

  const ev = await events(s.id);
  assert.deepEqual(ev.map((e) => [e.state, e.pos]), [['playing', 0], ['playing', 45000], ['paused', 46000], ['playing', 46000], ['stopped', 870000]]);
  assert.deepEqual(
    [ev[0].account, ev[0].server_id, ev[0].source, ev[0].media_type, ev[0].title, ev[0].item_key, ev[0].player.title, ev[0].player.product],
    [`muse:${users.ana!.id}`, null, 'live', 'movie', 'Sintel', movieId, 'Living room TV', 'Muse for TV'],
  );

  // History: the same views Plex and Jellyfin plays go through.
  await refreshPlays(db);
  const history = (await app.inject({ url: `/api/history?workId=${movieId}`, headers: users.ana!.headers })).json();
  assert.deepEqual(history.map((h: Record<string, unknown>) => [h.userId, h.username, h.title, h.mediaType, h.complete, h.positionMs, h.durationMs, h.decision, h.serverId, Number(h.watchedMs) > 0]),
    [[users.ana!.id, 'ana', 'Sintel', 'movie', true, 870000, 888000, 'transcode', null, true]]);
  const watchers = (await app.inject({ url: `/api/works/${movieId}/watchers`, headers: users.owner!.headers })).json();
  assert.deepEqual(watchers.map((w: Record<string, unknown>) => [w.userId, w.plays, w.finished]), [[users.ana!.id, 1, 1]]);
});

test('an episode session carries show, season and episode; a multi-episode file can name which one', { skip }, async () => {
  const first = (await post('', 'ben', { fileId: episodeFile, state: 'paused', positionMs: 1000, durationMs: 1_500_000 })).json();
  assert.deepEqual([first.state, first.positionMs, first.durationMs], ['paused', 1000, 1_500_000]);
  const second = (await post('', 'ben', { fileId: episodeFile, unitId: ep2 })).json();
  assert.equal(second.unitId, ep2);
  const [e] = await events(second.id);
  assert.deepEqual([e.media_type, e.title, e.show_title, e.season, e.episode, e.item_key], ['episode', 'Episode 2', 'Pioneer One', 1, 2, ep2]);
  assert.equal((await post('', 'ben', { fileId: episodeFile, unitId: crypto.randomUUID() })).statusCode, 400);
  await post(`/${first.id}/stop`, 'ben');
  // Stopped part-way through: it is ben's to resume, with no Plex or Jellyfin account linked.
  await post(`/${second.id}/stop`, 'ben', { positionMs: 400_000, durationMs: 1_500_000 });
  await refreshPlays(db);
  const resume = (await app.inject({ url: '/api/me/continue', headers: users.ben!.headers })).json();
  assert.deepEqual(resume.map((c: Record<string, unknown>) => [c.workId, c.kind, c.unitId, c.episode, c.positionMs]), [[showId, 'resume', ep2, 2, 400_000]]);
  assert.deepEqual((await app.inject({ url: '/api/me/continue', headers: users.ana!.headers })).json().filter((c: { workId: string }) => c.workId === showId), []);
});

test('a player that starts again replaces its own session; open sessions are capped; the scanned length wins', { skip }, async () => {
  const device = { id: 'phone-1', name: 'Phone' };
  const a = (await post('', 'ben', { fileId: movieFile, device, durationMs: 5 })).json();
  assert.equal(a.durationMs, 888000, 'a client cannot shorten a film it knows the length of');
  assert.equal((await post(`/${a.id}/progress`, 'ben', { positionMs: 500_000, durationMs: 5 })).json().positionMs, 500_000);
  const b = (await post('', 'ben', { fileId: movieFile, device })).json();
  assert.deepEqual((await app.inject({ url: '/api/playback/sessions', headers: users.ben!.headers })).json().map((x: { id: string }) => x.id), [b.id]);
  assert.deepEqual((await events(a.id)).map((e) => e.state), ['playing', 'stopped']);

  const ids = [b.id];
  while (ids.length < MAX_OPEN_SESSIONS) ids.push((await post('', 'ben', { fileId: movieFile, device: { id: `d${ids.length}` } })).json().id);
  assert.equal((await post('', 'ben', { fileId: movieFile })).statusCode, 429);
  const anas = await post('', 'ana', { fileId: movieFile, device: { id: 'phone-1' } });
  assert.equal(anas.statusCode, 201, 'the cap and the device are per person');
  for (const id of ids) await post(`/${id}/stop`, 'ben');
  const again = await post('', 'ben', { fileId: movieFile });
  assert.equal(again.statusCode, 201);
  await post(`/${again.json().id}/stop`, 'ben');
  await post(`/${anas.json().id}/stop`, 'ana');
});

test('sessions belong to their user; admins can see and stop them; rating caps and sign-in apply', { skip }, async () => {
  const s = (await post('', 'ana', { fileId: movieFile })).json();
  assert.equal((await post(`/${s.id}/progress`, 'ben', { positionMs: 5 })).statusCode, 404);
  assert.equal((await post(`/${s.id}/stop`, 'ben')).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/playback/sessions/${s.id}`, headers: users.ben!.headers })).statusCode, 404);
  assert.deepEqual((await app.inject({ url: '/api/playback/sessions?all=true', headers: users.ben!.headers })).json(), [], 'all is for admins');
  assert.deepEqual((await app.inject({ url: '/api/playback/sessions?all=true', headers: users.owner!.headers })).json().map((x: { id: string }) => x.id), [s.id]);
  // Each carries the file's own bitrate, for the dashboard.
  assert.ok('kbps' in (await app.inject({ url: '/api/playback/sessions?all=true', headers: users.owner!.headers })).json()[0]);
  assert.equal((await app.inject({ url: `/api/playback/sessions/${s.id}`, headers: users.owner!.headers })).json().id, s.id);
  assert.equal((await post(`/${s.id}/progress`, 'owner', { positionMs: 5 })).statusCode, 404, 'an admin cannot report for someone else');
  assert.equal((await post(`/${s.id}/stop`, 'owner')).json().state, 'stopped');

  assert.equal((await post('', 'kid', { fileId: movieFile })).statusCode, 404, 'an R film under a PG cap');
  assert.equal((await post('', 'ana', { fileId: crypto.randomUUID() })).statusCode, 404);
  assert.equal((await post('', 'ana', { fileId: movieFile, state: 'stopped' })).statusCode, 400);
  assert.equal((await post('', 'ana', { fileId: movieFile, positionMs: -1 })).statusCode, 400);
  assert.equal((await post(`/${s.id}/progress`, 'ana', {})).statusCode, 400, 'progress needs a position');
  assert.equal((await app.inject({ method: 'POST', url: '/api/playback/sessions', payload: { fileId: movieFile } })).statusCode, 401);
});

test('a session whose player goes quiet is ended as of its last report', { skip }, async () => {
  const s = (await post('', 'ana', { fileId: movieFile, positionMs: 60000 })).json();
  assert.equal(await reapStalePlayback(db), 0);
  await db.query(`update playback_session set updated_at = now() - make_interval(secs => $2) where id = $1`, [s.id, STALE_AFTER_SEC + 5]);
  assert.equal(await reapStalePlayback(db), 1);
  const got = (await app.inject({ url: `/api/playback/sessions/${s.id}`, headers: users.ana!.headers })).json();
  assert.deepEqual([got.state, got.stoppedAt, got.positionMs], ['stopped', got.updatedAt, 60000]);
  assert.deepEqual((await events(s.id)).map((e) => e.state), ['playing', 'stopped']);
  assert.equal((await post(`/${s.id}/progress`, 'ana', { positionMs: 61000 })).statusCode, 409);
});

test('playback rules cover Muse’s own streams: paused too long, dry run, exemptions, and the reason the player is given', { skip }, async () => {
  await db.query(`update playback_session set state = 'stopped', stopped_at = now() where stopped_at is null`);
  const policyLog = async () => (await db.query(`select message from activity where kind = 'playback-policy' order by at, id`)).rows.map((r) => r.message as string);
  const longPause = (id: string) => db.query(`update playback_session set paused_at = now() - interval '20 minutes' where id = $1`, [id]);
  const get = async (id: string, who: string) => (await app.inject({ url: `/api/playback/sessions/${id}`, headers: users[who]!.headers })).json();

  // Paused too long, in dry run (the default): nothing ends, and it is written down once per pause.
  await setSetting(db, 'playback.policy', { autoStopPausedMinutes: 10, pausedMessage: 'Paused for a while, so the stream was closed.' });
  const s = (await post('', 'ana', { fileId: movieFile, device: { id: 'tv' } })).json();
  assert.equal(s.endMessage, null);
  await post(`/${s.id}/pause`, 'ana', { positionMs: 60_000 });
  assert.equal(await enforcePlaybackPolicy(db), 0, 'only just paused');
  await longPause(s.id);
  assert.equal(await enforcePlaybackPolicy(db), 0);
  await enforcePlaybackPolicy(db);
  assert.deepEqual(await policyLog(), ['[Dry run] Would stop ana’s stream of Sintel (paused > 10 min)']);
  assert.equal((await get(s.id, 'ana')).state, 'paused');
  // Playing again starts the count over; a heartbeat while paused does not.
  await post(`/${s.id}/progress`, 'ana', { positionMs: 61_000, state: 'playing' });
  await post(`/${s.id}/pause`, 'ana');
  await post(`/${s.id}/heartbeat`, 'ana');
  assert.equal((await db.query(`select paused_at > now() - interval '1 minute' as fresh, policy_previewed_at from playback_session where id = $1`, [s.id])).rows[0].fresh, true);

  // For real: the session ends with the rule's message, and the player's next report is told why.
  await setSetting(db, 'playback.policy', { autoStopPausedMinutes: 10, pausedMessage: 'Paused for a while, so the stream was closed.', dryRun: false, exemptUserIds: [users.ben!.id] });
  const exempt = (await post('', 'ben', { fileId: movieFile, state: 'paused' })).json();
  await post(`/${exempt.id}/heartbeat`, 'ben');
  await longPause(s.id);
  await longPause(exempt.id);
  await post(`/${s.id}/heartbeat`, 'ana');
  assert.equal(await enforcePlaybackPolicy(db), 1);
  assert.equal((await get(exempt.id, 'ben')).state, 'paused', 'exempt from the rules');
  const ended = await get(s.id, 'ana');
  assert.deepEqual([ended.state, ended.endMessage], ['stopped', 'Paused for a while, so the stream was closed.']);
  const told = await post(`/${s.id}/progress`, 'ana', { positionMs: 62_000 });
  assert.equal(told.statusCode, 409);
  assert.deepEqual([told.json().error, told.json().session.endMessage], ['Paused for a while, so the stream was closed.', 'Paused for a while, so the stream was closed.']);
  assert.equal((await policyLog()).at(-1), 'Auto-stopped ana’s stream of Sintel (paused > 10 min)');
  assert.deepEqual((await events(s.id)).at(-1)!.state, 'stopped', 'and it leaves Now Playing');
  await post(`/${exempt.id}/stop`, 'ben');

  await setSetting(db, 'playback.policy', {});
});

test('reaching the credits counts as watched, where Muse knows where they start', { skip }, async () => {
  const watched = async () => (await db.query<{ watched: boolean }>(`select watched from watch_state where user_id = $1 and work_id = $2`, [users.ana!.id, movieId])).rows[0]?.watched ?? false;
  const play = async (positionMs: number) => {
    const s = (await post('', 'ana', { fileId: movieFile })).json();
    // (An odd length: half of it is not a whole number of milliseconds, which the marker's column would refuse.)
    assert.equal((await post(`/${s.id}/stop`, 'ana', { positionMs, durationMs: 888_001 })).statusCode, 200);
  };
  await db.query(`delete from watch_state where user_id = $1 and work_id = $2`, [users.ana!.id, movieId]); // the tests above finished it
  // Credits marked in the first half are not where the story ends.
  await db.query(`insert into file_marker (file_id, kind, start_ms, end_ms, source) values ($1, 'credits', 100000, 160000, 'manual')`, [movieFile]);
  await play(710_000); // 80% of the way
  assert.equal(await watched(), false);
  await db.query(`update file_marker set start_ms = 700000, end_ms = 888000 where file_id = $1`, [movieFile]);
  await play(690_000);
  assert.equal(await watched(), false, 'not there yet');
  await play(710_000);
  assert.equal(await watched(), true);
});

test('a stream Muse plays slows downloads down, and holds back background searches when it is away from home', { skip }, async () => {
  await db.query(`update playback_session set stopped_at = now(), state = 'stopped' where stopped_at is null`);
  await db.query(`delete from play_event`);
  await db.query(`insert into download_client (name, implementation, settings, enabled) values ('SAB', 'sabnzbd', '{"url":"http://sab.local","apiKey":"k"}', true)`);
  const fake = (async () => Response.json({ status: true })) as unknown as typeof fetch;
  const limited = async () => { await throttleForStreams(db, fake); return (await getSetting<{ limited: boolean }>(db, 'downloads.throttleState'))?.limited ?? false; };
  await setSetting(db, 'config.downloads', { throttleWhileStreaming: true, throttleRemoteOnly: false, throttleLimitKbps: 500 });

  const told = async () => (await db.query(`delete from job where kind = 'reap-playback'`)).rowCount;
  await told();
  const home = (await post('', 'ana', { fileId: movieFile, device: { id: 'home' } })).json();
  assert.equal(await told(), 1, 'the worker is told at once');
  assert.equal(await limited(), true);
  assert.equal(await activeRemoteStreamCount(db), 0);
  await setSetting(db, 'config.downloads', { throttleWhileStreaming: true, throttleRemoteOnly: true, throttleLimitKbps: 500 });
  assert.equal(await limited(), false, 'a stream at home leaves downloads alone when only remote ones count');
  await post(`/${home.id}/stop`, 'ana');
  assert.equal(await told(), 1, 'and again when it stops');

  const away = (await app.inject({ method: 'POST', url: '/api/playback/sessions', headers: users.ana!.headers, remoteAddress: '203.0.113.9', payload: { fileId: movieFile, device: { id: 'away' } } })).json();
  assert.equal(await limited(), true);
  assert.equal(await activeRemoteStreamCount(db), 1);
  await post(`/${away.id}/stop`, 'ana');
  // The job itself does it, along with ending what went quiet.
  await coreHandlers(db, undefined, fake)['reap-playback']!({}, {} as never);
  assert.equal((await getSetting<{ limited: boolean }>(db, 'downloads.throttleState'))!.limited, false);
  // A limit an admin set by hand is not lifted because nobody is streaming.
  await applyDownloadThrottle(db, true, { limitKbps: 300, manual: true, fetch: fake });
  assert.equal(await limited(), true);
  await applyDownloadThrottle(db, false, { manual: true, fetch: fake });
  assert.equal(await limited(), false);
  assert.equal(await activeRemoteStreamCount(db), 0);
});

test('music in Muse’s own player: a session like any other, seen in Now Playing, with no play of its own and no place in the limits', { skip }, async () => {
  const album = (await db.query(`insert into work (kind, title, metadata, status, added_at) values ('album', 'Field Recordings', '{"artistName":"The Open Works"}', 'active', now()) returning id`)).rows[0].id as string;
  const track = (await db.query(`insert into unit (work_id, kind, title) values ($1, 'track', 'Rain on Tin') returning id`, [album])).rows[0].id as string;
  const song = (await db.query(`insert into file (work_id, path, size, unit_ids) values ($1, '/media/Rain.flac', 1000, $2) returning id`, [album, [track]])).rows[0].id as string;
  await db.query(`update playback_session set stopped_at = now(), state = 'stopped' where stopped_at is null`);
  await db.query(`update app_user set playback = '{"maxStreams":1}' where id = $1`, [users.ben!.id]);
  const events = async () => (await db.query(`select count(*)::int as n from play_event where work_id = $1`, [album])).rows[0].n as number;
  const now = async () => ((await app.inject({ url: '/api/now-playing', headers: users.owner!.headers })).json() as { id: string; title: string; showTitle: string; albumTitle: string; mediaType: string; state: string; positionMs: number; name: string; player: { title: string } }[]);
  try {
    const s = (await post('', 'ben', { fileId: song, recordPlay: false, durationMs: 200_000, device: { id: 'music-1', name: 'Web browser' } })).json() as { id: string };
    await post(`/${s.id}/progress`, 'ben', { positionMs: 30_000, state: 'playing' });
    const [seen] = (await now()).filter((x) => x.id === s.id);
    assert.deepEqual([seen!.title, seen!.showTitle, seen!.albumTitle, seen!.mediaType, seen!.state, seen!.positionMs, seen!.name, seen!.player.title],
      ['Rain on Tin', 'The Open Works', 'Field Recordings', 'track', 'playing', 30_000, 'ben', 'Web browser']);
    assert.equal(await events(), 0);
    // One stream at once is about films and episodes: the music takes no place, and is never refused for one.
    assert.equal((await post('', 'ben', { fileId: movieFile, device: { id: 'tv' } })).statusCode, 201);
    assert.equal((await post('', 'ben', { fileId: movieFile, device: { id: 'phone' } })).statusCode, 429);
    assert.equal((await post('', 'ben', { fileId: song, recordPlay: false, device: { id: 'music-2' } })).statusCode, 201);
    // An admin ends it, and the player hears why with its next report.
    await post(`/${s.id}/stop`, 'owner', { message: 'Quiet hours' });
    const told = await post(`/${s.id}/progress`, 'ben', { positionMs: 31_000 });
    assert.deepEqual([told.statusCode, told.json().session.endMessage], [409, 'Quiet hours']);
    assert.equal((await now()).some((x) => x.id === s.id), false);
    assert.equal(await events(), 0);
    // An app that does not hand in plays has its session count as one, as before; and a film's play cannot be left out.
    await post('', 'ben', { fileId: song, device: { id: 'app' } });
    assert.equal(await events(), 1);
    const film = (await post('', 'ana', { fileId: movieFile, recordPlay: false, device: { id: 'x' } })).json() as { id: string };
    assert.equal((await db.query(`select count(*)::int as n from play_event where session = $1`, [film.id])).rows[0].n, 1);
  } finally {
    await db.query(`update playback_session set stopped_at = now(), state = 'stopped' where stopped_at is null`);
    await db.query(`update app_user set playback = '{}' where id = $1`, [users.ben!.id]);
  }
});
