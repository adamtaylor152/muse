// The Muse Playback API contract (docs/API.md, "Muse Playback API"), exercised the way a TV app uses it: sign in by
// code, draw the home screen, a library, a show and search, play, report progress, come back and resume. Every
// answer's fields are pinned here. A field removed or renamed breaks apps already installed: if a check in this file
// fails, the change needs a new API version, not a new expectation. Adding a field means adding it here and to the docs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { resolveBin } from '../src/bins.ts';
import { skip, testDb, url } from './db.ts';

const run = promisify(execFile);
process.env.MUSE_HARDWARE_ENCODERS = 'off'; // converting comes out the same on every machine
const hasFfmpeg = await run(resolveBin('ffmpeg'), ['-version']).then(() => true, () => false);

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
let dir: string;
const BYTES = Buffer.alloc(4096, 7); // made here: the routes under test send bytes, they do not decode them
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('playback_api_contract'));
  dir = await mkdtemp(join(tmpdir(), 'muse-contract-'));
  process.env.MUSE_TRANSCODE_DIR = join(dir, 'converted');
  process.env.MUSE_CACHE_DIR = join(dir, 'cache');
  app = buildApp({ db });
});
after(async () => { if (url) { await app.close(); await drop(); await rm(dir, { recursive: true, force: true }); } });

// Answers are read as loose JSON on purpose: this file checks what is really sent, not what a type says.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = Record<string, any>;
const keys = (o: object) => Object.keys(o).sort();
const CARD = ['id', 'images', 'kind', 'rating', 'title', 'year'];
const FILM_CARD = [...CARD, 'progress'].sort();
const PROGRESS = ['durationMs', 'positionMs', 'watched'];
const EPISODE = ['airDate', 'episode', 'id', 'images', 'overview', 'playable', 'progress', 'runtimeMinutes', 'season', 'title'];
const DETAIL = ['addedAt', 'genres', 'id', 'images', 'kind', 'overview', 'play', 'rating', 'runtimeMinutes', 'seasons', 'title', 'year'];

test('a TV app signs in, browses, plays and resumes using only the documented API', { skip }, async () => {
  // ----- a small library: one film, one show with three episodes (two with files) -----
  const one = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0].id as string;
  const pw = await hashPassword('a password');
  await db.query(`insert into app_user (username, password_hash, roles) values ('viewer', $1, '{request}')`, [pw]);
  const films = await one(`insert into library (name, kind) values ('Films', 'movie') returning id`);
  const shows = await one(`insert into library (name, kind) values ('Shows', 'series') returning id`);
  const filmFolder = await one(`insert into root_folder (path, kind, library_id) values ($1, 'movie', $2) returning id`, [join(dir, 'films'), films]);
  const showFolder = await one(`insert into root_folder (path, kind, library_id) values ($1, 'series', $2) returning id`, [join(dir, 'shows'), shows]);
  const file = async (workId: string, name: string, unitId?: string) => {
    await writeFile(join(dir, name), BYTES);
    const id = await one(`insert into file (work_id, unit_ids, path, size, duration_ms) values ($1, $2, $3, $4, 600000) returning id`, [workId, unitId ? [unitId] : [], join(dir, name), BYTES.length]);
    await db.query(`insert into file_stream (file_id, idx, kind, codec, language, is_default, is_forced) values ($1, 0, 'video', 'h264', null, true, false), ($1, 1, 'audio', 'aac', 'eng', true, false)`, [id]);
    return id;
  };
  const film = await one(`insert into work (kind, title, year, root_folder_id, added_at, metadata) values ('movie', 'Paper Lanterns', 2019, $1, now() - interval '1 day', $2) returning id`,
    [filmFolder, JSON.stringify({ poster_path: '/poster.jpg', backdrop_path: '/backdrop.jpg', overview: 'A made-up film.', certification: 'PG' })]);
  const filmFile = await file(film, 'paper-lanterns.mkv');
  await one(`insert into work (kind, title, year, root_folder_id, added_at) values ('movie', 'Not Here Yet', 2024, $1, now()) returning id`, [filmFolder]); // in the library, nothing to play
  const show = await one(`insert into work (kind, title, year, root_folder_id, added_at) values ('series', 'The Tide Clock', 2021, $1, now()) returning id`, [showFolder]);
  const ep = (n: number, title: string) => one(`insert into unit (work_id, kind, title, air_date, numbering, metadata) values ($1, 'episode', $2, '2021-03-0${n}', $3, '{"overview": "Made up.", "runtime": 10}') returning id`,
    [show, title, JSON.stringify({ aired: { season: 1, episode: n } })]);
  const [e1, e2, e3] = [await ep(1, 'Low Water'), await ep(2, 'Slack'), await ep(3, 'Flood')];
  const e1File = await file(show, 'tide-s01e01.mkv', e1);
  await file(show, 'tide-s01e02.mkv', e2);

  // ----- sign in by code -----
  const json = async (r: { statusCode: number; body: string; json: () => unknown }, status = 200) => { assert.equal(r.statusCode, status, r.body); return r.json() as J; };
  const started = await json(await app.inject({ method: 'POST', url: '/api/v1/auth/device/start', payload: { clientDeviceId: 'contract-tv', deviceName: 'Contract TV', platform: 'tvos', appVersion: '1.0' } }), 201);
  assert.deepEqual(keys(started), ['approvePath', 'deviceCode', 'expiresAt', 'pollSeconds', 'userCode']);
  assert.deepEqual(keys(await json(await app.inject({ method: 'POST', url: '/api/v1/auth/device/poll', payload: { deviceCode: started.deviceCode } }), 202)), ['pollSeconds', 'status']);
  const cookie = String((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'viewer', password: 'a password' } })).headers['set-cookie']).split(';')[0]!;
  assert.deepEqual(keys(await json(await app.inject({ method: 'POST', url: '/api/v1/devices/sign-in/check', headers: { cookie }, payload: { userCode: started.userCode } }))), ['address', 'deviceName', 'expiresAt', 'platform']);
  await json(await app.inject({ method: 'POST', url: '/api/v1/devices/sign-in/approve', headers: { cookie }, payload: { userCode: started.userCode } }));
  const signedIn = await json(await app.inject({ method: 'POST', url: '/api/v1/auth/device/poll', payload: { deviceCode: started.deviceCode } }));
  assert.deepEqual(keys(signedIn), ['accessExpiresAt', 'accessToken', 'deviceId', 'refreshExpiresAt', 'refreshToken', 'server', 'status', 'user']);
  assert.deepEqual([keys(signedIn.server), keys(signedIn.server.certificate)], [['certificate'], ['sha256', 'spkiSha256']]);
  assert.deepEqual(keys(signedIn.user), ['avatar', 'id', 'username']);
  const tv = { authorization: `Bearer ${signedIn.accessToken}` };
  const get = async (u: string, status = 200) => json(await app.inject({ url: u, headers: tv }), status);
  const post = async (u: string, payload?: object, status = 200) => json(await app.inject({ method: 'POST', url: u, headers: tv, ...(payload ? { payload } : {}) }), status);
  assert.equal((await app.inject({ url: '/api/v1/playback/home' })).statusCode, 401, 'nothing without signing in');

  // ----- home, libraries, a library page -----
  const home = await get('/api/v1/playback/home');
  assert.deepEqual(keys(home), ['rows']);
  const rows = home.rows as { id: string; title: string; items: J[] }[];
  assert.deepEqual(rows.map((r) => [r.id, r.items.map((i) => i.title)]), [['recent-movies', ['Paper Lanterns']], ['recent-shows', ['The Tide Clock']]], 'only rows with something in them, and only titles with something to play');
  assert.deepEqual(keys(rows[0]!), ['id', 'items', 'title']);
  assert.deepEqual([keys(rows[0]!.items[0]!), keys(rows[1]!.items[0]!)], [FILM_CARD, CARD]);
  assert.deepEqual(keys(rows[0]!.items[0]!.images), ['backdrop', 'poster']);
  assert.deepEqual(keys(rows[0]!.items[0]!.progress), PROGRESS);
  const poster = String(rows[0]!.items[0]!.images.poster);
  assert.ok(poster.startsWith('/api/v1/img?u='), 'images are addresses on this server');

  const libraries = (await get('/api/v1/playback/libraries')).libraries as J[];
  assert.deepEqual(libraries.map((l) => [l.name, l.kind, l.titles]), [['Films', 'movie', 1], ['Shows', 'series', 1]]);
  assert.deepEqual(keys(libraries[0]!), ['id', 'kind', 'name', 'titles']);
  const page = await get(`/api/v1/playback/libraries/${films}/titles?limit=1`);
  assert.deepEqual([keys(page), (page.items as { title: string }[]).map((i) => i.title), page.next], [['items', 'next'], ['Paper Lanterns'], null]);
  await db.query(`insert into work (kind, title, year, root_folder_id, added_at) select 'movie', 'Zebra Crossing', 2001, $1, now() - interval '2 days'`, [filmFolder]);
  await file((await db.query(`select id from work where title = 'Zebra Crossing'`)).rows[0].id, 'zebra.mkv');
  const first = await get(`/api/v1/playback/libraries/${films}/titles?limit=1`);
  assert.ok(first.next, 'more to come');
  const second = await get(`/api/v1/playback/libraries/${films}/titles?limit=1&cursor=${first.next}`);
  assert.deepEqual([(second.items as { title: string }[]).map((i) => i.title), second.next], [['Zebra Crossing'], null]);
  assert.deepEqual(((await get(`/api/v1/playback/libraries/${films}/titles?sort=added`)).items as { title: string }[]).map((i) => i.title), ['Paper Lanterns', 'Zebra Crossing']);
  await get(`/api/v1/playback/libraries/${films}/titles?cursor=nonsense!`, 400);
  await get(`/api/v1/playback/libraries/00000000-0000-4000-8000-000000000000/titles`, 404);

  // ----- a film, a show, a season, an episode, search -----
  const filmPage = await get(`/api/v1/playback/titles/${film}`);
  assert.deepEqual(keys(filmPage), [...DETAIL, 'progress'].sort());
  assert.deepEqual([filmPage.overview, filmPage.rating, filmPage.seasons, filmPage.play], ['A made-up film.', 'PG', [], { episodeId: null, season: null, episode: null, positionMs: 0 }]);
  const showPage = await get(`/api/v1/playback/titles/${show}`);
  assert.deepEqual(keys(showPage), DETAIL);
  assert.deepEqual(showPage.seasons, [{ season: 1, episodes: 3, playable: 2, watched: 0 }]);
  assert.deepEqual(showPage.play, { episodeId: e1, season: 1, episode: 1, positionMs: 0 }, 'Play starts the first episode not seen');
  const season = await get(`/api/v1/playback/titles/${show}/seasons/1`);
  assert.deepEqual(keys(season), ['episodes', 'season', 'title']);
  const episodes = season.episodes as J[];
  assert.deepEqual(episodes.map((e) => [e.episode, e.title, e.playable]), [[1, 'Low Water', true], [2, 'Slack', true], [3, 'Flood', false]]);
  assert.deepEqual([keys(episodes[0]!), keys(episodes[0]!.progress), keys(episodes[0]!.images)], [EPISODE, PROGRESS, ['still']]);
  await get(`/api/v1/playback/titles/${show}/seasons/9`, 404);
  await get(`/api/v1/playback/titles/${film}/seasons/1`, 404);
  const episodePage = await get(`/api/v1/playback/episodes/${e1}`);
  assert.deepEqual([keys(episodePage), keys(episodePage.episode), (episodePage.next as { id: string }).id], [['episode', 'next', 'title'], EPISODE, e2]);
  assert.equal((await get(`/api/v1/playback/episodes/${e2}`)).next, null, 'the episode after has no file');
  const found = await get('/api/v1/playback/search?q=tide');
  assert.deepEqual([keys(found), (found.items as { title: string }[]).map((i) => i.title)], [['items'], ['The Tide Clock']]);
  assert.deepEqual((await get('/api/v1/playback/search?q=%25')).items, [], 'a wildcard is searched for as itself');
  await get('/api/v1/playback/search?q=%00', 400);

  // ----- play the film: plan, stream, subtitles, session -----
  const profile = { containers: ['mkv', 'mp4'], video: [{ codec: 'h264', maxWidth: 3840, maxHeight: 2160 }], audio: [{ codec: 'aac', maxChannels: 6 }], audioTrackSwitching: true };
  const plan = await post('/api/v1/playback/plan', { titleId: film, profile });
  assert.deepEqual(keys(plan), ['decision', 'durationMs', 'episode', 'fileId', 'kind', 'next', 'playable', 'session', 'startPositionMs', 'stream', 'subtitlesUrl', 'title', 'titleId']);
  assert.deepEqual([plan.playable, plan.fileId, plan.startPositionMs, plan.episode, plan.next], [true, filmFile, 0, null, null]);
  assert.deepEqual(keys(plan.stream), ['signedUrl', 'signedUrlExpiresAt', 'type', 'url']);
  assert.equal(plan.stream.type, 'file');
  assert.deepEqual(plan.session, { startUrl: '/api/v1/playback/sessions', fileId: filmFile });
  // The decision is the server's own answer; a client relies on these parts of it and ignores the rest.
  for (const k of ['decision', 'reasons', 'audio', 'subtitles', 'selected']) assert.ok(k in (plan.decision as object), `decision.${k}`);
  const stream = plan.stream as { url: string; signedUrl: string };
  const ranged = await app.inject({ url: stream.url, headers: { ...tv, range: 'bytes=0-99' } });
  assert.deepEqual([ranged.statusCode, ranged.headers['content-range'], ranged.rawPayload.length], [206, `bytes 0-99/${BYTES.length}`, 100], 'the file, with Range, using the token');
  const bare = await app.inject({ url: stream.signedUrl, headers: { range: 'bytes=100-199' } });
  assert.deepEqual([bare.statusCode, bare.rawPayload.length], [206, 100], 'or the signed address with no token at all');
  assert.equal((await app.inject({ url: stream.url })).statusCode, 401);
  assert.ok(Array.isArray(await get(String(plan.subtitlesUrl))), 'subtitle tracks for the file');
  // A real player asks for compressed answers, and a file with many tracks has a long decision: the plan still reads it.
  await db.query(`insert into file_stream (file_id, idx, kind, codec, language, title, is_default, is_forced, is_text) select $1, 2 + n, 'subtitle', 'subrip', 'eng', repeat('Commentary track ', 8) || n, false, false, true from generate_series(1, 30) n`, [filmFile]);
  const zipped = await app.inject({ method: 'POST', url: '/api/v1/playback/plan', headers: { ...tv, 'accept-encoding': 'gzip' }, payload: { titleId: film, profile } });
  assert.deepEqual([zipped.statusCode, zipped.headers['content-encoding']], [200, 'gzip'], zipped.statusCode === 200 ? '' : zipped.body);

  const session = await post(String((plan.session as { startUrl: string }).startUrl), { fileId: filmFile, positionMs: 0 }, 201);
  for (const k of ['id', 'state', 'positionMs', 'durationMs', 'fileId', 'workId']) assert.ok(k in session, `session.${k}`);
  assert.deepEqual([session.device.name, session.device.id, session.device.platform], ['Contract TV', signedIn.deviceId, 'tvos'], 'the device is known from its sign-in');
  await post(`/api/v1/playback/sessions/${session.id}/progress`, { positionMs: 200_000 });
  await post(`/api/v1/playback/sessions/${session.id}/pause`, { positionMs: 240_000 });
  await post(`/api/v1/playback/sessions/${session.id}/heartbeat`);
  await post(`/api/v1/playback/sessions/${session.id}/stop`, { positionMs: 300_000 });
  await post(`/api/v1/playback/sessions/${session.id}/progress`, { positionMs: 310_000 }, 409);

  // ----- come back: the film is on the Continue watching row and resumes where it stopped, on any client -----
  const later = (await get('/api/v1/playback/home')).rows as { id: string; items: J[] }[];
  assert.equal(later[0]!.id, 'continue');
  assert.deepEqual([later[0]!.items[0]!.title, (later[0]!.items[0]!.progress as { positionMs: number }).positionMs], ['Paper Lanterns', 300_000]);
  assert.deepEqual(keys(await get('/api/v1/playback/continue')), ['items']);
  assert.equal((await post('/api/v1/playback/plan', { titleId: film, profile })).startPositionMs, 300_000);
  const onWeb = await json(await app.inject({ url: `/api/v1/works/${film}/watch-state`, headers: { cookie } }));
  assert.ok(JSON.stringify(onWeb).includes('300000'), 'the same place shows in the web app');

  // ----- a show: watch episode one to the end, and episode two is next up -----
  const epPlan = await post('/api/v1/playback/plan', { titleId: show, episodeId: e1, profile });
  assert.deepEqual([epPlan.playable, (epPlan.episode as { id: string }).id, (epPlan.next as { episodeId: string }).episodeId], [true, e1, e2]);
  assert.deepEqual(keys(epPlan.next as object), ['episode', 'episodeId', 'season', 'title']);
  assert.deepEqual(epPlan.session, { startUrl: '/api/v1/playback/sessions', fileId: e1File, unitId: e1 });
  const epSession = await post('/api/v1/playback/sessions', { fileId: e1File, unitId: e1 }, 201);
  await post(`/api/v1/playback/sessions/${epSession.id}/stop`, { positionMs: 598_000 });
  const nextUp = (await get('/api/v1/playback/next-up')).items as J[];
  assert.deepEqual(nextUp.map((i) => [i.title, (i.episode as { id: string; season: number; episode: number }).id]), [['The Tide Clock', e2]]);
  assert.deepEqual(keys(nextUp[0]!.episode), ['episode', 'id', 'season', 'title']);
  assert.equal(((await get(`/api/v1/playback/titles/${show}`)).play as { episodeId: string }).episodeId, e2);
  assert.deepEqual((await get(`/api/v1/playback/titles/${show}`)).seasons, [{ season: 1, episodes: 3, playable: 2, watched: 1 }]);

  // ----- what cannot be played says so, in words, without an address -----
  const none = await post('/api/v1/playback/plan', { titleId: show, episodeId: e3, profile });
  assert.deepEqual([keys(none), none.playable, none.reason], [['episode', 'kind', 'message', 'next', 'playable', 'reason', 'title', 'titleId'], false, 'no-file']);
  const cannot = await post('/api/v1/playback/plan', { titleId: film, profile: { containers: ['mp4'], video: [{ codec: 'vp9' }], audio: [{ codec: 'opus' }] } });
  assert.deepEqual([cannot.playable, cannot.reason, 'stream' in cannot, typeof cannot.message], [false, 'needs-converting', false, 'string']);
  await post('/api/v1/playback/plan', { titleId: '00000000-0000-4000-8000-000000000000', profile }, 404);
  await post('/api/v1/playback/plan', { titleId: film, episodeId: e1, profile }, 404);

  // ----- the rules on the person apply to the device: playing away from home turned off -----
  const viewerId = (await db.query(`select id from app_user where username = 'viewer'`)).rows[0].id as string;
  await db.query(`update app_user set playback = '{"remote": false}' where id = $1`, [viewerId]);
  const away = await app.inject({ method: 'POST', url: '/api/v1/playback/plan', headers: tv, payload: { titleId: film, profile }, remoteAddress: '203.0.113.9' });
  assert.equal(away.statusCode, 403, away.body);
  assert.equal(away.json().code, 'playback-policy');
  assert.equal((await post('/api/v1/playback/plan', { titleId: film, profile })).playable, true, 'at home it still plays');
  // Behind a reverse proxy nobody vouched for, the viewer is away: the forwarding header reaches the decision too.
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/playback/plan', headers: { ...tv, 'x-forwarded-for': '203.0.113.9' }, payload: { titleId: film, profile } })).statusCode, 403);
  await db.query(`update app_user set playback = '{"play": false}' where id = $1`, [viewerId]);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/playback/plan', headers: tv, payload: { titleId: film, profile } })).statusCode, 403, 'playing turned off');
  await db.query(`update app_user set playback = '{"maxStreams": 1}' where id = $1`, [viewerId]);
  await post('/api/v1/playback/sessions', { fileId: filmFile }, 201);
  const tooMany = await app.inject({ method: 'POST', url: '/api/v1/playback/sessions', headers: tv, payload: { fileId: e1File, unitId: e1, device: { id: 'another-screen' } } });
  assert.deepEqual([tooMany.statusCode, tooMany.json().code], [429, 'stream-limit'], tooMany.body);
  await db.query(`update app_user set playback = '{}' where id = $1`, [viewerId]);

  // ----- the token renews, and ends when the device is signed out -----
  const renewed = await json(await app.inject({ method: 'POST', url: '/api/v1/auth/mobile/refresh', payload: { refreshToken: signedIn.refreshToken } }));
  for (const k of ['accessToken', 'accessExpiresAt', 'refreshToken', 'refreshExpiresAt']) assert.ok(k in renewed, `refresh.${k}`);
  await json(await app.inject({ method: 'DELETE', url: `/api/v1/devices/${signedIn.deviceId}`, headers: { cookie } }));
  assert.equal((await app.inject({ url: '/api/v1/playback/home', headers: { authorization: `Bearer ${renewed.accessToken}` } })).statusCode, 401);
  assert.equal((await app.inject({ url: stream.signedUrl })).statusCode, 403, 'and the signed address it held stops working');
});

test('a client that cannot play a file as it is gets a converted stream: start, seek, change quality, stop', { skip: skip || (!hasFfmpeg && 'ffmpeg not installed') }, async () => {
  // ----- two test patterns made here: one whose picture this client cannot play, one where only the sound stands in the way -----
  const lavfi = (seconds: number) => ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=24:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`];
  await run(resolveBin('ffmpeg'), [...lavfi(26), '-c:v', 'mpeg2video', '-b:v', '2000k', '-c:a', 'ac3', join(dir, 'old-picture.mkv')]);
  await run(resolveBin('ffmpeg'), [...lavfi(20), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '55', '-c:a', 'ac3', join(dir, 'old-sound.mkv')]);
  const one = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0].id as string;
  const title = async (name: string, path: string) => {
    const work = await one(`insert into work (kind, title, added_at) values ('movie', $1, now()) returning id`, [name]);
    await db.query(`insert into file (work_id, path, size) values ($1, $2, $3)`, [work, join(dir, path), (await stat(join(dir, path))).size]);
    return work;
  };
  const [oldPicture, oldSound] = [await title('Old Picture', 'old-picture.mkv'), await title('Old Sound', 'old-sound.mkv')];
  await db.query(`insert into app_user (username, password_hash, roles) values ('couch', $1, '{request}')`, [await hashPassword('a password')]);

  // ----- signed in by code, as in the test above -----
  const json = async (r: { statusCode: number; body: string; json: () => unknown }, status = 200) => { assert.equal(r.statusCode, status, r.body); return r.json() as J; };
  const started = await json(await app.inject({ method: 'POST', url: '/api/v1/auth/device/start', payload: { clientDeviceId: 'contract-tv-2', deviceName: 'Bedroom TV', platform: 'androidtv', appVersion: '1.0' } }), 201);
  const cookie = String((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'couch', password: 'a password' } })).headers['set-cookie']).split(';')[0]!;
  await json(await app.inject({ method: 'POST', url: '/api/v1/devices/sign-in/approve', headers: { cookie }, payload: { userCode: started.userCode } }));
  const signedIn = await json(await app.inject({ method: 'POST', url: '/api/v1/auth/device/poll', payload: { deviceCode: started.deviceCode } }));
  const tv = { authorization: `Bearer ${signedIn.accessToken}` };
  const get = (u: string) => app.inject({ url: u, headers: tv });
  const post = async (u: string, payload?: object, status = 200) => json(await app.inject({ method: 'POST', url: u, headers: tv, ...(payload ? { payload } : {}) }), status);
  /** H.264 and AAC in MP4, nothing else: neither file plays as it is. */
  const profile = { containers: ['mp4'], video: [{ codec: 'h264', maxWidth: 1920, maxHeight: 1080 }], audio: [{ codec: 'aac', maxChannels: 2 }] };

  // ----- the plan is a converted stream: an HLS playlist, and the id to name when the session starts -----
  const plan = await post('/api/v1/playback/plan', { titleId: oldPicture, profile });
  assert.deepEqual(keys(plan), ['decision', 'durationMs', 'episode', 'fileId', 'kind', 'next', 'playable', 'session', 'startPositionMs', 'stream', 'subtitlesUrl', 'title', 'titleId']);
  assert.deepEqual(keys(plan.stream), ['audio', 'audioStreamIndex', 'burnSubtitleStreamIndex', 'height', 'how', 'stopUrl', 'transcodeId', 'type', 'url', 'video', 'videoKbps']);
  assert.deepEqual([plan.playable, plan.stream.type, plan.stream.how, plan.stream.video, plan.stream.audio], [true, 'hls', 'transcode', 'h264', 'aac']);
  assert.deepEqual([plan.stream.url, plan.stream.stopUrl], [`/api/v1/video/transcodes/${plan.stream.transcodeId}/index.m3u8`, `/api/v1/video/transcodes/${plan.stream.transcodeId}`]);
  assert.deepEqual(plan.session, { startUrl: '/api/v1/playback/sessions', fileId: plan.fileId, transcodeId: plan.stream.transcodeId });
  assert.equal(plan.decision.decision, 'transcode');

  // The playlist is whole from the start, and names its parts beside itself, so a player resolves them against it.
  const list = await get(plan.stream.url);
  assert.deepEqual([list.statusCode, list.headers['content-type']], [200, 'application/vnd.apple.mpegurl'], list.body.slice(0, 200));
  const parts = [...list.body.matchAll(/^(\d+\.m4s)$/gm)].map((m) => m[1]!);
  assert.ok(parts.length >= 4 && /#EXT-X-MAP:URI="init\.mp4"/.test(list.body) && /#EXT-X-ENDLIST/.test(list.body), list.body);
  const part = (n: string, from = plan.stream.url as string) => get(from.replace('index.m3u8', n));
  const [init, first] = [await part('init.mp4'), await part(parts[0]!)];
  assert.deepEqual([init.statusCode, first.statusCode, first.headers['content-type']], [200, 200, 'video/mp4'], first.body.slice(0, 200));
  assert.ok(first.rawPayload.length > 1000);
  assert.equal((await app.inject({ url: plan.stream.url })).statusCode, 401, 'the stream needs the device token');

  const session = await post(plan.session.startUrl, { fileId: plan.fileId, transcodeId: plan.session.transcodeId, positionMs: 0 }, 201);

  // ----- seeking: the player asks for the part at the new time, wherever converting had got to -----
  const last = await part(parts.at(-1)!);
  assert.deepEqual([last.statusCode, last.rawPayload.length > 1000], [200, true], last.body.slice(0, 200));
  await post(`/api/v1/playback/sessions/${session.id}/progress`, { positionMs: 20_000 });
  // Or, coming back later, a plan that starts converting from that time (the playlist still covers the whole file).
  const resumed = await post('/api/v1/playback/plan', { titleId: oldPicture, profile, startMs: 18_000 });
  assert.equal((await part(parts.at(-1)!, resumed.stream.url)).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: resumed.stream.stopUrl, headers: tv })).statusCode, 204);

  // ----- changing quality: a new plan at the bitrate asked for, named in the next progress report; the old stream ends -----
  const lower = await post('/api/v1/playback/plan', { titleId: oldPicture, profile, maxKbps: 400, startMs: 12_000 });
  assert.notEqual(lower.stream.transcodeId, plan.stream.transcodeId);
  assert.ok(lower.stream.videoKbps <= 400 && lower.stream.videoKbps < plan.stream.videoKbps, `${lower.stream.videoKbps} against ${plan.stream.videoKbps}`);
  await post(`/api/v1/playback/sessions/${session.id}/progress`, { positionMs: 12_000, transcodeId: lower.stream.transcodeId });
  const old = await get(plan.stream.url);
  assert.deepEqual([old.statusCode, old.json().code], [404, 'transcode-gone'], 'one converted stream to a session');
  assert.equal((await part(parts[2]!, lower.stream.url)).statusCode, 200);

  // ----- stopping the session ends its stream -----
  await post(`/api/v1/playback/sessions/${session.id}/stop`, { positionMs: 14_000 });
  assert.equal((await get(lower.stream.url)).statusCode, 404);

  // ----- only the sound stands in the way: the picture is copied -----
  const sound = await post('/api/v1/playback/plan', { titleId: oldSound, profile });
  assert.deepEqual([sound.stream.type, sound.stream.how, sound.stream.video, sound.stream.audio, sound.stream.videoKbps], ['hls', 'transcode audio', 'copy', 'aac', null]);
  assert.equal((await app.inject({ method: 'DELETE', url: sound.stream.stopUrl, headers: tv })).statusCode, 204);
  assert.equal((await get(sound.stream.url)).statusCode, 404);

  // ----- a client that plays the file as it is gets the file, unless it asks for less than the file's bitrate -----
  const plays = { containers: ['mkv'], video: [{ codec: 'h264' }], audio: [{ codec: 'ac3' }] };
  const direct = await post('/api/v1/playback/plan', { titleId: oldSound, profile: plays });
  assert.equal(direct.stream.type, 'file');
  assert.ok(direct.decision.bitrateKbps > 200, `the pattern is ${direct.decision.bitrateKbps} kbps`);
  const less = await post('/api/v1/playback/plan', { titleId: oldSound, profile: plays, maxKbps: 200 });
  assert.deepEqual([less.stream.type, less.stream.how, less.stream.video], ['hls', 'transcode', 'h264']);
  assert.ok(less.stream.videoKbps <= 300, 'the picture is made at the lowest bitrate there is');
  // Somebody else's stream is not there for the asking: the same answer as one that never was.
  await db.query(`insert into app_user (username, password_hash, roles) values ('visitor', $1, '{request}')`, [await hashPassword('a password')]);
  const visitor = String((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'visitor', password: 'a password' } })).headers['set-cookie']).split(';')[0]!;
  assert.equal((await app.inject({ url: less.stream.url, headers: { cookie: visitor } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: less.stream.stopUrl, headers: { cookie: visitor } })).statusCode, 404);
  await app.inject({ method: 'DELETE', url: less.stream.stopUrl, headers: tv });

  // ----- the quality the person saved is the quality of the stream, with nothing asked for in the plan -----
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/v1/me/playback-preferences', headers: tv, payload: { homeQualityKbps: 200, remoteQualityKbps: 200 } })).statusCode, 200);
  const saved = await post('/api/v1/playback/plan', { titleId: oldSound, profile: plays });
  assert.deepEqual([saved.stream.type, saved.stream.how, saved.stream.video], ['hls', 'transcode', 'h264'], 'not a copy at the full bitrate');
  assert.ok(saved.stream.videoKbps <= 300, `made at ${saved.stream.videoKbps} kbps`);
  await app.inject({ method: 'DELETE', url: saved.stream.stopUrl, headers: tv });
  await app.inject({ method: 'PATCH', url: '/api/v1/me/playback-preferences', headers: tv, payload: { homeQualityKbps: null, remoteQualityKbps: null } });

  // ----- converting turned off for the person: the plan says so in words and gives no address -----
  await db.query(`update app_user set playback = '{"transcode": false}' where username = 'couch'`);
  const off = await post('/api/v1/playback/plan', { titleId: oldPicture, profile });
  assert.deepEqual([off.playable, off.reason, 'stream' in off, typeof off.message], [false, 'refused', false, 'string']);
  assert.equal((await post('/api/v1/playback/plan', { titleId: oldSound, profile: plays })).stream.type, 'file', 'what plays as it is still plays');
});
