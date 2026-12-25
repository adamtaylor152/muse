// The Muse Playback API contract (docs/API.md) for offline downloads and the event stream, beside
// playback-api-contract.test.ts. Every answer's fields are pinned here: a field removed or renamed breaks apps already
// installed. The second half is the security of both: who may download what, when a download stops, and that an event
// never tells a person about a title they cannot see or about somebody else.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword, hashToken } from '../src/auth.ts';
import { resolveBin } from '../src/bins.ts';
import { tellClients, tellProgress } from '../src/client-events.ts';
import { logActivity } from '../src/jobs.ts';
import { skip, testDb, url } from './db.ts';

const run = promisify(execFile);
process.env.MUSE_HARDWARE_ENCODERS = 'off';
const hasFfmpeg = await run(resolveBin('ffmpeg'), ['-version']).then(() => true, () => false);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = Record<string, any>;
type Headers = Record<string, string>;
const keys = (o: object) => Object.keys(o).sort();
const DOWNLOAD = ['contentType', 'conversionUrl', 'createdAt', 'durationMs', 'episodeId', 'expiresAt', 'fileId', 'fileUrl', 'id', 'maxKbps', 'quality', 'sizeBytes', 'titleId'];
const NOBODY = '00000000-0000-4000-8000-000000000000';
// Made here: the routes under test send bytes, they do not decode them. Each byte differs, so a Range is checked exactly.
const BYTES = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
let base: string;
let dir: string;
// The library: a PG film and an R film in Films, a show with one episode in Shows.
let films: string, shows: string, film: string, filmFile: string, grownUp: string, show: string, e1: string;
// People: an admin, two ordinary people, a rating-limited one, one limited to the Films library, and a managed profile.
const id: Record<string, string> = {};
const cookie: Record<string, string> = {};

const one = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0].id as string;
let made = 0;
/** A device signed in as this person, the way existing device tests make one: its row, with a token of its own. */
const deviceOf = async (who: string, name = `${who}-${++made}`) => {
  const token = `muse_ma_test-${name}`;
  const deviceId = await one(
    `insert into mobile_device (user_id, owner_key, client_device_id, device_name, platform, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at)
     values ($1::uuid, $1::text, $2, $2, 'tvos', $3, $4, now() + interval '1 day', now() + interval '30 days') returning id`,
    [id[who], name, hashToken(token), hashToken(`muse_mr_test-${name}`)]);
  return { deviceId, headers: { authorization: `Bearer ${token}` } as Headers };
};
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD', path: string, headers: Headers = {}, payload?: object, remoteAddress?: string) =>
  app.inject({ method, url: `/api/v1${path}`, headers, ...(payload ? { payload } : {}), ...(remoteAddress ? { remoteAddress } : {}) });
const json = async (r: { statusCode: number; body: string; json: () => unknown }, status = 200) => { assert.equal(r.statusCode, status, r.body); return r.json() as J; };
const AWAY = '203.0.113.9';

before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('playback_api_downloads'));
  dir = await mkdtemp(join(tmpdir(), 'muse-downloads-'));
  process.env.MUSE_TRANSCODE_DIR = join(dir, 'converted');
  process.env.MUSE_CACHE_DIR = join(dir, 'cache');
  app = buildApp({ db });
  // The event stream is read over a real connection: it never ends by itself, which `inject` waits for.
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  films = await one(`insert into library (name, kind) values ('Films', 'movie') returning id`);
  shows = await one(`insert into library (name, kind) values ('Shows', 'series') returning id`);
  const filmFolder = await one(`insert into root_folder (path, kind, library_id) values ($1, 'movie', $2) returning id`, [join(dir, 'films'), films]);
  const showFolder = await one(`insert into root_folder (path, kind, library_id) values ($1, 'series', $2) returning id`, [join(dir, 'shows'), shows]);
  const file = async (workId: string, name: string, unitId?: string) => {
    await writeFile(join(dir, name), BYTES);
    return one(`insert into file (work_id, unit_ids, path, size, duration_ms) values ($1, $2, $3, $4, 600000) returning id`, [workId, unitId ? [unitId] : [], join(dir, name), BYTES.length]);
  };
  const movie = (title: string, rating: string) => one(`insert into work (kind, title, year, root_folder_id, added_at, metadata) values ('movie', $1, 2019, $2, now(), $3) returning id`, [title, filmFolder, JSON.stringify({ certification: rating })]);
  film = await movie('Paper Lanterns', 'PG');
  filmFile = await file(film, 'paper-lanterns.mkv');
  grownUp = await movie('The Long Night', 'R');
  await file(grownUp, 'the-long-night.mkv');
  show = await one(`insert into work (kind, title, year, root_folder_id, added_at, metadata) values ('series', 'The Tide Clock', 2021, $1, now(), '{"certification": "TV-G"}') returning id`, [showFolder]);
  e1 = await one(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Low Water', '{"aired": {"season": 1, "episode": 1}}') returning id`, [show]);
  await file(show, 'tide-s01e01.mkv', e1);

  const pw = await hashPassword('a password');
  const person = (username: string, roles: string, extra = '') => one(`insert into app_user (username, password_hash, roles ${extra ? `, ${extra.split('=')[0]}` : ''}) values ($1, $2, $3 ${extra ? `, ${extra.split('=')[1]}` : ''}) returning id`, [username, pw, roles]);
  id.root = await person('root', '{admin}');
  id.viewer = await person('viewer', '{request}');
  id.other = await person('other', '{request}');
  id.kid = await person('kid', '{}', `rating_cap='PG'`);
  id.guest = await person('guest', '{}', `library_access='selected'`);
  await db.query(`insert into user_library (user_id, library_id) values ($1, $2)`, [id.guest, shows]);
  id.child = await one(`insert into app_user (username, roles, parent_id, rating_cap) values ('child', '{}', $1, 'PG') returning id`, [id.viewer]);
  for (const who of ['root', 'viewer', 'other']) {
    cookie[who] = String((await call('POST', '/auth/login', {}, { username: who, password: 'a password' })).headers['set-cookie']).split(';')[0]!;
  }
});
after(async () => { if (url) { await app.close(); await drop(); await rm(dir, { recursive: true, force: true }); } });

type Event = { type: string; data: J };
/** An open event stream: what has arrived, a wait for something to arrive, and whether the server has ended it. */
async function listen(headers: Headers) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/v1/playback/events`, { headers, signal: ctrl.signal });
  const got: Event[] = [];
  let comments = 0;
  let ended = false;
  const done = (async () => {
    let text = '';
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        text += Buffer.from(chunk).toString();
        for (let i = text.indexOf('\n\n'); i >= 0; i = text.indexOf('\n\n')) {
          const block = text.slice(0, i);
          text = text.slice(i + 2);
          if (block.startsWith(':')) { comments++; continue; }
          got.push({ type: /^event: (.*)$/m.exec(block)![1]!, data: JSON.parse(/^data: (.*)$/m.exec(block)![1]!) as J });
        }
      }
      ended = true;
    } catch { /* closed from this side */ }
  })();
  const until = async (ok: () => boolean, what: string) => {
    for (let n = 0; n < 100 && !ok(); n++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(ok(), `${what}; got ${JSON.stringify(got)}`);
  };
  return {
    status: res.status, contentType: res.headers.get('content-type'), got,
    comments: () => comments, ended: () => ended, until,
    /** Waits for an event of this type, and hands it over. */
    next: async (type: string) => { await until(() => got.some((e) => e.type === type), `no ${type} event`); return got.splice(got.findIndex((e) => e.type === type), 1)[0]!; },
    /** Long enough for anything on its way to have arrived. */
    settle: () => new Promise((r) => setTimeout(r, 700)),
    /** Forgets what has arrived and was not asked about. */
    drain: () => { got.length = 0; },
    close: async () => { ctrl.abort(); await done; },
  };
}

test('a TV app keeps a film and an episode for offline use: ask, list, fetch with Range, renew, remove', { skip }, async () => {
  // ----- signed in by code, as an app is -----
  const started = await json(await call('POST', '/auth/device/start', {}, { clientDeviceId: 'downloads-tv', deviceName: 'Downloads TV', platform: 'ios', appVersion: '1.0' }), 201);
  await json(await call('POST', '/devices/sign-in/approve', { cookie: cookie.viewer! }, { userCode: started.userCode }));
  const signedIn = await json(await call('POST', '/auth/device/poll', {}, { deviceCode: started.deviceCode }));
  const tv: Headers = { authorization: `Bearer ${signedIn.accessToken}` };
  const events = await listen(tv);

  assert.deepEqual(await json(await call('GET', '/playback/downloads', tv)), { downloads: [] });

  // ----- a film, as it is -----
  const d = await json(await call('POST', '/playback/downloads', tv, { titleId: film }), 201);
  assert.deepEqual(keys(d), DOWNLOAD);
  assert.deepEqual([d.titleId, d.episodeId, d.fileId, d.quality, d.maxKbps, d.sizeBytes, d.durationMs, d.contentType], [film, null, filmFile, 'original', null, BYTES.length, 600000, 'video/x-matroska']);
  assert.deepEqual([d.fileUrl, d.conversionUrl], [`/api/v1/playback/downloads/${d.id}/file`, null]);
  const days = (Date.parse(d.expiresAt) - Date.parse(d.createdAt)) / 86_400_000;
  assert.ok(Math.abs(days - 30) < 0.01, 'thirty days unless the admin says otherwise');
  assert.deepEqual(await json(await call('GET', `/playback/downloads/${d.id}`, tv)), d);
  assert.deepEqual(await json(await call('GET', '/playback/downloads', tv)), { downloads: [d] });

  // ----- its bytes: the whole file, a part of it, and the headers alone -----
  const whole = await app.inject({ url: d.fileUrl, headers: tv });
  assert.deepEqual([whole.statusCode, whole.headers['accept-ranges'], whole.headers['content-type'], whole.headers['cache-control'], whole.rawPayload.equals(BYTES)], [200, 'bytes', 'video/x-matroska', 'private, no-store', true]);
  const part = await app.inject({ url: d.fileUrl, headers: { ...tv, range: 'bytes=1000-1999' } });
  assert.deepEqual([part.statusCode, part.headers['content-range'], part.rawPayload.equals(BYTES.subarray(1000, 2000))], [206, `bytes 1000-1999/${BYTES.length}`, true], 'an interrupted download carries on where it stopped');
  const head = await call('HEAD', `/playback/downloads/${d.id}/file`, tv);
  assert.deepEqual([head.statusCode, head.headers['content-length'], head.body], [200, String(BYTES.length), '']);
  assert.equal((await app.inject({ url: d.fileUrl })).statusCode, 401, 'the address is nothing without the device\'s token');
  assert.equal((await json(await call('POST', `/playback/downloads/${d.id}/conversion`, tv, { profile: { containers: ['mp4'], video: [{ codec: 'h264' }], audio: [{ codec: 'aac' }] } }), 409)).code, 'download-original');

  // ----- asking again for the same file is the same download, renewed; renewing gives it another full term -----
  await db.query(`update download_grant set expires_at = now() + interval '1 day' where id = $1`, [d.id]);
  const again = await json(await call('POST', '/playback/downloads', tv, { titleId: film }), 200);
  assert.deepEqual([again.id, again.expiresAt > d.expiresAt], [d.id, true]);
  await db.query(`update download_grant set expires_at = now() + interval '1 day' where id = $1`, [d.id]);
  const renewed = await json(await call('POST', `/playback/downloads/${d.id}/renew`, tv));
  assert.deepEqual([keys(renewed), renewed.id, renewed.expiresAt > again.expiresAt], [DOWNLOAD, d.id, true]);

  // ----- an episode is named; a show alone is not something to download -----
  assert.match((await json(await call('POST', '/playback/downloads', tv, { titleId: show }), 400)).error, /which episode/);
  const ep = await json(await call('POST', '/playback/downloads', tv, { titleId: show, episodeId: e1 }), 201);
  assert.deepEqual([keys(ep), ep.titleId, ep.episodeId], [DOWNLOAD, show, e1]);
  assert.deepEqual((await json(await call('GET', '/playback/downloads', tv))).downloads.map((x: J) => x.id).sort(), [d.id, ep.id].sort());
  await json(await call('POST', '/playback/downloads', tv, { titleId: film, episodeId: e1 }), 404); // another title's episode
  assert.deepEqual(await json(await call('POST', '/playback/downloads', tv, { titleId: NOBODY }), 404), { error: 'Title not found' });
  // A quality the file is already within (it is tiny) is the file itself.
  assert.equal((await json(await call('POST', '/playback/downloads', tv, { titleId: film, maxKbps: 8000 }), 200)).quality, 'original');

  // ----- removing one: gone from the list, 404 from then on, and the device's stream hears of it -----
  assert.equal((await call('DELETE', `/playback/downloads/${ep.id}`, tv)).statusCode, 204);
  assert.deepEqual((await events.next('download.ended')).data, { downloadId: ep.id, reason: 'removed' });
  assert.deepEqual(await json(await call('GET', `/playback/downloads/${ep.id}`, tv), 404), { error: 'Download not found' });
  assert.equal((await call('DELETE', `/playback/downloads/${ep.id}`, tv)).statusCode, 404);
  assert.deepEqual((await json(await call('GET', '/playback/downloads', tv))).downloads.map((x: J) => x.id), [d.id]);

  // ----- the admin's settings: how long, and how many -----
  const root = { cookie: cookie.root! };
  assert.deepEqual(await json(await call('GET', '/settings/downloads', root)), { days: 30, perDevice: 100, perPerson: 300 });
  assert.equal((await call('GET', '/settings/downloads', tv)).statusCode, 403);
  assert.equal((await call('PUT', '/settings/downloads', tv, { days: 1 })).statusCode, 403);
  assert.deepEqual(await json(await call('PUT', '/settings/downloads', root, { days: 7, perDevice: 1 })), { days: 7, perDevice: 1, perPerson: 300 });
  const full = await json(await call('POST', '/playback/downloads', tv, { titleId: show, episodeId: e1 }), 429);
  assert.deepEqual([keys(full), full.code], [['code', 'error'], 'download-limit']);
  const week = await json(await call('POST', `/playback/downloads/${d.id}/renew`, tv)); // the one it holds can still be renewed
  assert.ok(Math.abs((Date.parse(week.expiresAt) - Date.now()) / 86_400_000 - 7) < 0.01);
  await json(await call('PUT', '/settings/downloads', root, { perDevice: 100, perPerson: 1 }));
  const second = await deviceOf('viewer');
  assert.equal((await json(await call('POST', '/playback/downloads', second.headers, { titleId: show, episodeId: e1 }), 429)).code, 'download-limit', 'counted across the person\'s devices');
  await json(await call('PUT', '/settings/downloads', root, { days: 30, perPerson: 300 }));

  // ----- a download takes none of the person's streams at once -----
  await json(await call('PATCH', `/users/${id.viewer}`, root, { playback: { maxStreams: 1 } }));
  await json(await call('POST', '/playback/sessions', second.headers, { fileId: filmFile }), 201);
  assert.equal((await app.inject({ url: d.fileUrl, headers: tv })).statusCode, 200);
  await json(await call('PATCH', `/users/${id.viewer}`, root, { playback: { maxStreams: null } }));
  await events.close();
});

test('only a device signed in as itself holds downloads: not an API key, not a browser', { skip }, async () => {
  const { apiKey } = await json(await call('POST', '/me/api-key', { cookie: cookie.other! }));
  const mine = await deviceOf('other');
  const d = await json(await call('POST', '/playback/downloads', mine.headers, { titleId: film }), 201);
  for (const headers of [{ 'x-api-key': apiKey as string }, { cookie: cookie.other! }, { cookie: cookie.root! }] as Headers[]) {
    const refused = await json(await call('POST', '/playback/downloads', headers, { titleId: film }), 403);
    assert.deepEqual([keys(refused), refused.code], [['code', 'error'], 'device-required']);
    for (const [method, path] of [['GET', ''], ['GET', `/${d.id}`], ['GET', `/${d.id}/file`], ['POST', `/${d.id}/renew`], ['DELETE', `/${d.id}`]] as const) {
      assert.equal((await call(method, `/playback/downloads${path}`, headers)).statusCode, 403, `${method} ${path}`);
    }
  }
  assert.equal((await db.query(`select count(*)::int as n from download_grant where user_id = $1`, [id.other])).rows[0].n, 1, 'nothing made, nothing removed');
  assert.equal((await call('POST', '/playback/downloads', {}, { titleId: film })).statusCode, 401);
});

test('a download is refused where the person\'s playback rules do not allow it, and stops when a rule changes', { skip }, async () => {
  const root = { cookie: cookie.root! };
  const set = async (playback: object) => { await json(await call('PATCH', `/users/${id.other}`, root, { playback })); };
  const tv = await deviceOf('other');
  const d = await json(await call('POST', '/playback/downloads', tv.headers, { titleId: grownUp }), 201);
  const events = await listen(tv.headers);

  // ----- at home only: nothing is fetched from elsewhere, and the download is still there when they are home -----
  await set({ remote: false });
  const away = await json(await call('GET', `/playback/downloads/${d.id}/file`, tv.headers, undefined, AWAY), 403);
  assert.deepEqual([keys(away), away.code], [['code', 'error'], 'playback-policy']);
  assert.equal((await call('POST', '/playback/downloads', tv.headers, { titleId: film }, AWAY)).statusCode, 403);
  assert.equal((await json(await call('GET', '/playback/downloads', tv.headers, undefined, AWAY))).downloads.length, 1, 'the list still answers: the download has not ended');
  assert.equal((await call('GET', `/playback/downloads/${d.id}/file`, tv.headers)).statusCode, 200);
  // ----- a bitrate limit away from home holds the file as it is to it (this file's length is known, so its bitrate is) -----
  await set({ remote: true, maxRemoteBitrateKbps: 200 });
  await db.query(`update file set size = 600000000 where work_id = $1`, [grownUp]); // 8 Mbps over ten minutes
  assert.match((await json(await call('GET', `/playback/downloads/${d.id}/file`, tv.headers, undefined, AWAY), 403)).error, /limit on your account/);
  assert.equal((await call('POST', `/playback/downloads/${d.id}/renew`, tv.headers, undefined, AWAY)).statusCode, 403);
  await db.query(`update file set size = $2 where work_id = $1`, [grownUp, BYTES.length]);
  await set({ maxRemoteBitrateKbps: null });
  // ----- outside their hours nothing is fetched -----
  const day = new Date().getDay();
  await set({ schedule: [{ days: [(day + 3) % 7], from: '03:00', to: '03:01' }] });
  assert.match((await json(await call('GET', `/playback/downloads/${d.id}/file`, tv.headers), 403)).error, /time of day/);
  await set({ schedule: null });
  // ----- a converted copy needs converting to be allowed -----
  await set({ transcode: false });
  await db.query(`update file set size = 600000000 where work_id = $1`, [film]);
  assert.match((await json(await call('POST', '/playback/downloads', tv.headers, { titleId: film, maxKbps: 400 }), 403)).error, /converting is turned off/);
  await db.query(`update file set size = $2 where work_id = $1`, [film, BYTES.length]);
  await set({ transcode: true });

  // ----- downloads turned off: refused, and the ones held are over -----
  assert.equal((await db.query(`select count(*)::int as n from download_grant where id = $1`, [d.id])).rows[0].n, 1, 'none of the above ended the download');
  await events.until(() => events.ended(), 'a change to someone\'s playback rules ends their open streams, so apps connect again under the new ones');
  await set({ download: false });
  const after = await listen(tv.headers);
  const off = await json(await call('POST', '/playback/downloads', tv.headers, { titleId: film }), 403);
  assert.deepEqual([off.code, off.error], ['playback-policy', 'Downloads are turned off for your account.']);
  assert.equal((await call('GET', `/playback/downloads/${d.id}/file`, tv.headers)).statusCode, 403, 'not another byte');
  assert.deepEqual(await json(await call('GET', '/playback/downloads', tv.headers)), { downloads: [] }, 'the app is told they are gone, and deletes them');
  assert.deepEqual((await after.next('download.ended')).data, { downloadId: d.id, reason: 'not-allowed' });
  assert.equal((await call('GET', `/playback/downloads/${d.id}`, tv.headers)).statusCode, 404);
  await after.close();
  await set({ download: true });
  assert.deepEqual(await json(await call('GET', '/playback/downloads', tv.headers)), { downloads: [] }, 'turning the rule back on does not bring them back');
  // ----- a managed profile is held to its account's rule as well as its own -----
  await json(await call('PATCH', `/users/${id.viewer}`, root, { playback: { download: false } }));
  const childTv = await deviceOf('child');
  assert.equal((await json(await call('POST', '/playback/downloads', childTv.headers, { titleId: film }), 403)).code, 'playback-policy');
  await json(await call('PATCH', `/users/${id.viewer}`, root, { playback: { download: true } }));
  assert.equal((await call('POST', '/playback/downloads', childTv.headers, { titleId: film })).statusCode, 201);
  await events.close();
});

test('a limited person cannot download, or learn of, a title they may not see: the same answer as for an unknown id', { skip }, async () => {
  for (const [who, hidden] of [['kid', grownUp], ['child', grownUp], ['guest', film], ['guest', grownUp]] as const) {
    const tv = await deviceOf(who);
    const unknown = await call('POST', '/playback/downloads', tv.headers, { titleId: NOBODY });
    const refused = await call('POST', '/playback/downloads', tv.headers, { titleId: hidden });
    assert.deepEqual([refused.statusCode, refused.body], [404, unknown.body], `${who}: hidden and unknown answer alike`);
    assert.deepEqual(await json(await call('GET', '/playback/downloads', tv.headers)), { downloads: [] });
  }
  // What each of them may see, they may keep (the guard lets a limited person reach these routes).
  const kid = await deviceOf('kid');
  const allowed = await json(await call('POST', '/playback/downloads', kid.headers, { titleId: film }), 201);
  assert.equal((await call('GET', `/playback/downloads/${allowed.id}/file`, kid.headers)).statusCode, 200);
  const guest = await deviceOf('guest');
  const episode = await json(await call('POST', '/playback/downloads', guest.headers, { titleId: show, episodeId: e1 }), 201);
  assert.equal((await call('GET', `/playback/downloads/${episode.id}/file`, guest.headers)).statusCode, 200);
  assert.equal((await call('POST', `/playback/downloads/${episode.id}/renew`, guest.headers)).statusCode, 200);

  // ----- a title hidden later: the download made while it could be seen stops, and looks like one that never was -----
  const events = await listen(kid.headers);
  await db.query(`update work set metadata = metadata || '{"certification": "R"}' where id = $1`, [film]);
  const unknown = await call('GET', `/playback/downloads/${NOBODY}`, kid.headers);
  for (const [method, path] of [['GET', `/${allowed.id}/file`], ['GET', `/${allowed.id}`], ['POST', `/${allowed.id}/renew`], ['DELETE', `/${allowed.id}`]] as const) {
    const r = await call(method, `/playback/downloads${path}`, kid.headers);
    assert.deepEqual([r.statusCode, r.body], [404, unknown.body], `${method} ${path}`);
  }
  assert.deepEqual(await json(await call('GET', '/playback/downloads', kid.headers)), { downloads: [] });
  const told = await events.next('download.ended');
  assert.deepEqual(told.data, { downloadId: allowed.id, reason: 'not-allowed' }, 'an id the device already had, and nothing about the title');
  await db.query(`update work set metadata = metadata || '{"certification": "PG"}' where id = $1`, [film]);
  // ----- a library taken away later does the same -----
  await db.query(`delete from user_library where user_id = $1`, [id.guest]);
  assert.equal((await call('GET', `/playback/downloads/${episode.id}/file`, guest.headers)).statusCode, 404);
  assert.deepEqual(await json(await call('GET', '/playback/downloads', guest.headers)), { downloads: [] });
  await db.query(`insert into user_library (user_id, library_id) values ($1, $2)`, [id.guest, shows]);
  await events.close();
});

test('a download belongs to one person on one device, and ends with the device, its term, or the profile it was made on', { skip }, async () => {
  const mine = await deviceOf('viewer');
  const d = await json(await call('POST', '/playback/downloads', mine.headers, { titleId: film }), 201);
  const unknown = await call('GET', `/playback/downloads/${NOBODY}`, mine.headers);

  // ----- another person's device, and the same person's other device: a 404, as for an id that never was -----
  for (const who of ['other', 'viewer', 'root']) {
    const theirs = await deviceOf(who);
    for (const [method, path] of [['GET', `/${d.id}`], ['GET', `/${d.id}/file`], ['POST', `/${d.id}/renew`], ['DELETE', `/${d.id}`]] as const) {
      const r = await call(method, `/playback/downloads${path}`, theirs.headers);
      assert.deepEqual([r.statusCode, r.body], [404, unknown.body], `${who} ${method} ${path}`);
    }
    assert.equal((await json(await call('GET', '/playback/downloads', theirs.headers))).downloads.length, 0);
  }
  assert.equal((await call('GET', `/playback/downloads/${d.id}/file`, mine.headers)).statusCode, 200, 'still there for its own device');

  // ----- its term runs out: not another byte -----
  const events = await listen(mine.headers);
  await db.query(`update download_grant set expires_at = now() - interval '1 second' where id = $1`, [d.id]);
  assert.equal((await call('GET', `/playback/downloads/${d.id}/file`, mine.headers)).statusCode, 404);
  assert.deepEqual((await events.next('download.ended')).data, { downloadId: d.id, reason: 'expired' });
  assert.equal((await call('GET', `/playback/downloads/${d.id}`, mine.headers)).statusCode, 404);
  assert.equal((await call('POST', `/playback/downloads/${d.id}/renew`, mine.headers)).statusCode, 404, 'one that has run out is asked for again, not renewed');
  assert.deepEqual(await json(await call('GET', '/playback/downloads', mine.headers)), { downloads: [] });

  // ----- the device is removed: its downloads stop at once, its stream ends, and what it was playing ends -----
  const again = await json(await call('POST', '/playback/downloads', mine.headers, { titleId: film }), 201);
  const laptop = await listen({ cookie: cookie.viewer! });
  const session = await json(await call('POST', '/playback/sessions', mine.headers, { fileId: filmFile }), 201);
  assert.equal(session.device.id, mine.deviceId);
  await laptop.next('session.started');
  assert.equal((await call('DELETE', `/devices/${mine.deviceId}`, { cookie: cookie.viewer! })).statusCode, 200);
  assert.equal((await call('GET', `/playback/downloads/${again.id}/file`, mine.headers)).statusCode, 401, 'not another byte');
  assert.equal((await call('GET', '/playback/downloads', mine.headers)).statusCode, 401);
  await events.until(() => events.ended(), 'the removed device\'s stream did not end');
  assert.deepEqual((await laptop.next('session.ended')).data, { sessionId: session.id, reason: 'device-removed', message: 'This device was signed out.' });
  await laptop.close();
  assert.equal((await db.query(`select count(*)::int as n from download_grant where device_id = $1`, [mine.deviceId])).rows[0].n, 0, 'its grants go with its sign-in');
  // Signed in again, the same device is a new sign-in with nothing kept: what it still holds on disk, it deletes.
  const back = await deviceOf('viewer');
  assert.deepEqual(await json(await call('GET', '/playback/downloads', back.headers)), { downloads: [] });
  await json(await call('POST', '/playback/downloads', back.headers, { titleId: film }), 201);
  assert.equal((await db.query(`select count(*)::int as n from download_grant where device_id = $1`, [mine.deviceId])).rows[0].n, 0, 'the removed device\'s grants are cleared away');

  // ----- signing the account out everywhere ends them too -----
  const kept = await json(await call('GET', '/playback/downloads', back.headers));
  assert.equal(kept.downloads.length, 1);
  assert.equal((await call('POST', `/users/${id.viewer}/sign-out`, { cookie: cookie.root! })).statusCode, 200);
  assert.equal((await call('GET', kept.downloads[0].fileUrl.replace('/api/v1', ''), back.headers)).statusCode, 401);
  assert.equal((await db.query(`select count(*)::int as n from download_grant where device_id = $1`, [back.deviceId])).rows[0].n, 0);
  cookie.viewer = String((await call('POST', '/auth/login', {}, { username: 'viewer', password: 'a password' })).headers['set-cookie']).split(';')[0]!;

  // ----- a device moved to another profile: the downloads made on the first are over (they were that person's to watch) -----
  const shared = await deviceOf('viewer');
  const parents = await json(await call('POST', '/playback/downloads', shared.headers, { titleId: grownUp }), 201);
  await db.query(`update mobile_device set user_id = $2 where id = $1`, [shared.deviceId, id.child]);
  const asChild = await listen(shared.headers);
  assert.equal((await call('GET', `/playback/downloads/${parents.id}/file`, shared.headers)).statusCode, 404);
  await asChild.settle();
  assert.deepEqual(asChild.got.filter((e) => e.type !== 'ready'), [], 'the profile now on the device hears nothing of the other one\'s downloads');
  await asChild.close();
  assert.deepEqual(await json(await call('GET', '/playback/downloads', shared.headers)), { downloads: [] });
  await db.query(`update mobile_device set user_id = $2 where id = $1`, [shared.deviceId, id.viewer]);
  assert.deepEqual(await json(await call('GET', '/playback/downloads', shared.headers)), { downloads: [] }, 'and moving back does not bring them back');

  // ----- a person removed: their grants go with them -----
  id.leaver = await one(`insert into app_user (username, roles) values ('leaver', '{}') returning id`);
  const leaving = await deviceOf('leaver');
  const theirs = await json(await call('POST', '/playback/downloads', leaving.headers, { titleId: film }), 201);
  assert.equal((await call('DELETE', `/users/${id.leaver}`, { cookie: cookie.root! })).statusCode, 204);
  assert.equal((await call('GET', `/playback/downloads/${theirs.id}/file`, leaving.headers)).statusCode, 401);
  assert.equal((await db.query(`select count(*)::int as n from download_grant where id = $1`, [theirs.id])).rows[0].n, 0);
  await events.close();
});

test('the event stream: sessions, progress and titles by id, to the right person only, and never a title they cannot see', { skip }, async () => {
  assert.equal((await fetch(`${base}/api/v1/playback/events`)).status, 401);
  const [mine, kids, others] = [await deviceOf('viewer'), await deviceOf('kid'), await deviceOf('other')];
  const [me, kid, other, guest] = [await listen(mine.headers), await listen(kids.headers), await listen(others.headers), await listen((await deviceOf('guest')).headers)];
  assert.deepEqual([me.status, me.contentType], [200, 'text/event-stream']);
  const ready = await me.next('ready');
  assert.deepEqual(ready, { type: 'ready', data: { keepAliveSeconds: 25 } });
  for (const s of [kid, other, guest]) await s.next('ready');

  // ----- a title changes: told to those who may see it, by id -----
  await logActivity(db, { kind: 'imported', workId: grownUp, message: 'Imported The Long Night' });
  await logActivity(db, { kind: 'imported', workId: show, message: 'Imported an episode of The Tide Clock' });
  assert.deepEqual((await me.next('title.changed')).data, { titleId: grownUp });
  assert.deepEqual((await me.next('title.changed')).data, { titleId: show });
  assert.deepEqual((await kid.next('title.changed')).data, { titleId: show }, 'the rating-limited person hears only of the one within their limit');
  assert.deepEqual((await guest.next('title.changed')).data, { titleId: show }, 'the library-limited person only of the one in their library');
  await logActivity(db, { kind: 'removed', workId: film, message: 'Removed Paper Lanterns from the library' });
  assert.deepEqual((await kid.next('title.changed')).data, { titleId: film });
  await logActivity(db, { kind: 'search', message: 'Nothing about a title' });
  await logActivity(db, { kind: 'imported', workId: NOBODY, message: 'A title that is not there' }).catch(() => undefined);
  await Promise.all([me, kid, guest].map((s) => s.settle()));
  assert.deepEqual([kid.got, guest.got], [[], []], 'nothing about the R film reached either of them');
  assert.ok(!JSON.stringify([me.got, other.got]).includes(NOBODY), 'a title that is not there is not named to anyone');
  // A limit set after the stream was opened applies to the very next event: each is checked as it is sent.
  await db.query(`update app_user set rating_cap = 'G' where id = $1`, [id.kid]);
  await logActivity(db, { kind: 'imported', workId: show, message: 'Imported an episode of The Tide Clock' });
  await me.next('title.changed');
  await Promise.all([kid, other].map((s) => s.settle()));
  assert.deepEqual(kid.got, []);
  await db.query(`update app_user set rating_cap = 'PG' where id = $1`, [id.kid]);
  me.drain();
  other.drain(); // the titles above: this person sees everything

  // ----- playback sessions: starting, ending, and ended by the server with the reason -----
  const session = await json(await call('POST', '/playback/sessions', mine.headers, { fileId: filmFile }), 201);
  assert.deepEqual(await me.next('session.started'), { type: 'session.started', data: { sessionId: session.id } });
  await json(await call('POST', `/playback/sessions/${session.id}/progress`, mine.headers, { positionMs: 60_000 }));
  assert.deepEqual(await me.next('progress.changed'), { type: 'progress.changed', data: { titleId: film, episodeId: null } });
  await json(await call('POST', `/playback/sessions/${session.id}/stop`, mine.headers));
  assert.deepEqual(await me.next('session.ended'), { type: 'session.ended', data: { sessionId: session.id, reason: 'stopped', message: null } });
  const ended = await json(await call('POST', '/playback/sessions', mine.headers, { fileId: filmFile }), 201);
  await json(await call('POST', `/playback/sessions/${ended.id}/stop`, { cookie: cookie.root! }, { message: 'Time for bed.' }));
  await me.next('session.started');
  assert.deepEqual((await me.next('session.ended')).data, { sessionId: ended.id, reason: 'ended-by-admin', message: 'Time for bed.' });
  // Marked watched from a browser: the person's devices hear of it.
  await json(await call('PUT', `/works/${show}/watched`, { cookie: cookie.viewer! }, { watched: true, unitId: e1 }));
  assert.deepEqual((await me.next('progress.changed')).data, { titleId: show, episodeId: e1 });
  // The other person had a download removed on their own device: only that device hears.
  const theirs = await json(await call('POST', '/playback/downloads', others.headers, { titleId: film }), 201);
  await call('DELETE', `/playback/downloads/${theirs.id}`, others.headers);
  assert.deepEqual((await other.next('download.ended')).data, { downloadId: theirs.id, reason: 'removed' });

  await Promise.all([me, kid, other].map((s) => s.settle()));
  assert.deepEqual([me.got, kid.got, other.got], [[], [], []], 'nobody heard of anyone else\'s sessions, progress or downloads');

  // ----- a managed profile and its account holder are two people: neither hears the other's sessions or progress -----
  const childTv = await deviceOf('child');
  const child = await listen(childTv.headers);
  await child.next('ready');
  const parents = await json(await call('POST', '/playback/sessions', mine.headers, { fileId: filmFile }), 201);
  await json(await call('POST', `/playback/sessions/${parents.id}/stop`, mine.headers, { positionMs: 120_000 }));
  await me.next('session.ended');
  const childs = await json(await call('POST', '/playback/sessions', childTv.headers, { fileId: filmFile }), 201);
  assert.deepEqual((await child.next('session.started')).data, { sessionId: childs.id });
  await json(await call('POST', `/playback/sessions/${childs.id}/stop`, childTv.headers, { positionMs: 90_000 }));
  assert.deepEqual((await child.next('session.ended')).data.sessionId, childs.id);
  await Promise.all([me, child].map((s) => s.settle()));
  assert.ok(!JSON.stringify(child.got).includes(parents.id) && child.got.every((e) => e.type === 'progress.changed'), 'the child heard only of its own');
  assert.ok(!JSON.stringify(me.got).includes(childs.id) && me.got.filter((e) => e.type.startsWith('session.')).every((e) => e.data.sessionId === parents.id), 'the account holder only of their own');
  me.drain();
  child.drain();
  // ----- a person's own progress in a title since hidden from them is not sent to them -----
  tellProgress({ userId: id.child!, workId: grownUp, unitId: null }, true);
  tellProgress({ userId: id.child!, workId: show, unitId: e1 }, true);
  assert.deepEqual((await child.next('progress.changed')).data, { titleId: show, episodeId: e1 });
  await child.settle();
  assert.deepEqual(child.got, [], 'nothing about the R film, though the progress is the child\'s own');
  await child.close();

  // ----- far too much at once is also one "look again", and the stream holds no more than that -----
  for (let n = 0; n < 2000; n++) tellClients({ type: 'progress.changed', userId: id.viewer!, workId: grownUp, unitId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` });
  for (let n = 0; n < 2000; n++) tellClients({ type: 'title.changed', workId: grownUp }); // the same title over and over is one event
  assert.deepEqual((await me.next('library.changed')).data, {});
  assert.deepEqual((await other.next('title.changed')).data, { titleId: grownUp });
  await Promise.all([me, kid, other].map((s) => s.settle()));
  assert.deepEqual([me.got, kid.got], [[], []]);
  other.drain();

  // ----- many titles at once is one "look again" -----
  const extra = await Promise.all(Array.from({ length: 60 }, (_, n) => one(`insert into work (kind, title, added_at, root_folder_id) select 'movie', $1, now(), root_folder_id from work where id = $2 returning id`, [`Batch ${n}`, grownUp])));
  for (const workId of extra) tellClients({ type: 'title.changed', workId }); // all in one moment, as a large import lands
  assert.deepEqual(await me.next('library.changed'), { type: 'library.changed', data: {} });
  await Promise.all([me, kid, other].map((s) => s.settle()));
  other.drain();
  assert.deepEqual([me.got, kid.got], [[], []], 'and none of it for someone who can see none of them (unrated titles are hidden under a limit)');

  // ----- the stream ends with the sign-in it was opened on -----
  await db.query(`update mobile_device set revoked_at = now() where id = $1`, [others.deviceId]); // ended without a word: noticed with the next event
  await json(await call('POST', '/playback/sessions', (await deviceOf('other')).headers, { fileId: filmFile }), 201);
  await other.until(() => other.ended(), 'a stream on a revoked token was not ended');
  assert.deepEqual(other.got, [], 'and it was sent nothing first');
  assert.equal((await call('DELETE', `/devices/${kids.deviceId}`, { cookie: cookie.root! })).statusCode, 200);
  await kid.until(() => kid.ended(), 'a removed device\'s stream did not end');
  // An API key may follow events too, as its person; it hears nothing once the key is replaced.
  const { apiKey } = await json(await call('POST', '/me/api-key', { cookie: cookie.viewer! }));
  const script = await listen({ 'x-api-key': apiKey as string });
  await script.next('ready');
  await json(await call('POST', '/me/api-key', { cookie: cookie.viewer! }));
  await logActivity(db, { kind: 'imported', workId: show, message: 'Imported an episode of The Tide Clock' });
  await script.until(() => script.ended(), 'a stream on a replaced key was not ended');
  assert.deepEqual(script.got, []);

  // ----- nothing in any event but ids and reasons: no token, no address -----
  await logActivity(db, { kind: 'imported', workId: show, message: 'https://example.invalid/secret?token=muse_ma_leak' });
  const last = await me.next('title.changed');
  assert.deepEqual(keys(last.data), ['titleId'], 'the activity\'s own words do not travel');

  // ----- no more than ten streams a person -----
  const many = await Promise.all(Array.from({ length: 9 }, () => listen(mine.headers)));
  assert.deepEqual(many.map((s) => s.status), Array(9).fill(200));
  assert.equal((await fetch(`${base}/api/v1/playback/events`, { headers: mine.headers })).status, 429);
  await Promise.all([me, guest, ...many].map((s) => s.close()));
});

test('a converted copy is the converted stream, fetched part by part under the download', { skip: skip || (!hasFfmpeg && 'ffmpeg not installed') }, async () => {
  // A test pattern made here, in a picture format the device below cannot play.
  await run(resolveBin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=100', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=100', '-c:v', 'mpeg2video', '-b:v', '2000k', '-c:a', 'ac3', join(dir, 'old-picture.mkv')]);
  const work = await one(`insert into work (kind, title, added_at) values ('movie', 'Old Picture', now()) returning id`);
  const size = (await stat(join(dir, 'old-picture.mkv'))).size;
  await db.query(`insert into file (work_id, path, size, duration_ms) values ($1, $2, $3, 100000)`, [work, join(dir, 'old-picture.mkv'), size]);
  const tv = await deviceOf('other');
  const profile = { containers: ['mp4'], video: [{ codec: 'h264', maxWidth: 1920, maxHeight: 1080 }], audio: [{ codec: 'aac', maxChannels: 2 }] };

  const d = await json(await call('POST', '/playback/downloads', tv.headers, { titleId: work, maxKbps: 400 }), 201);
  assert.deepEqual(keys(d), DOWNLOAD);
  assert.deepEqual([d.quality, d.maxKbps, d.sizeBytes, d.contentType, d.fileUrl, d.conversionUrl], ['converted', 400, null, 'application/vnd.apple.mpegurl', null, `/api/v1/playback/downloads/${d.id}/conversion`]);
  assert.equal((await json(await call('GET', `/playback/downloads/${d.id}/file`, tv.headers), 409)).code, 'download-converted');

  const c = await json(await call('POST', `/playback/downloads/${d.id}/conversion`, tv.headers, { profile }), 201);
  assert.deepEqual(keys(c), ['audio', 'audioStreamIndex', 'burnSubtitleStreamIndex', 'downloadId', 'durationMs', 'height', 'id', 'playlistUrl', 'stopUrl', 'video', 'videoKbps']);
  assert.deepEqual([c.downloadId, c.playlistUrl, c.stopUrl, c.video, c.audio], [d.id, `/api/v1/playback/downloads/${d.id}/conversion/${c.id}/index.m3u8`, `/api/v1/video/transcodes/${c.id}`, 'h264', 'aac']);
  assert.ok(c.videoKbps <= 400, 'at the quality the download asked for');
  const at = (name: string) => `/playback/downloads/${d.id}/conversion/${c.id}/${name}`;
  const playlist = await call('GET', at('index.m3u8'), tv.headers);
  assert.equal(playlist.statusCode, 200);
  const parts = playlist.body.split('\n').filter((l) => /^\d+\.m4s$/.test(l));
  assert.ok(parts.length >= 14 && playlist.body.includes('init.mp4'), 'the whole film, in parts named beside the playlist');
  assert.equal((await call('GET', at('init.mp4'), tv.headers)).statusCode, 200);
  // Every part, with no playback session: a stream being played stops after twelve without one.
  for (const name of parts) assert.equal((await call('GET', at(name), tv.headers)).statusCode, 200, name);
  assert.equal((await db.query(`select count(*)::int as n from playback_session where user_id = $1 and stopped_at is null and file_id = (select id from file where work_id = $2)`, [id.other, work])).rows[0].n, 0);

  // ----- the parts are this download's on this device, and nobody else's -----
  const elsewhere = await deviceOf('other');
  assert.equal((await call('GET', at('index.m3u8'), elsewhere.headers)).statusCode, 404);
  assert.equal((await call('GET', at('index.m3u8'), (await deviceOf('viewer')).headers)).statusCode, 404);
  assert.equal((await call('GET', at('index.m3u8'), { cookie: cookie.other! })).statusCode, 403);
  const second = await json(await call('POST', '/playback/downloads', tv.headers, { titleId: film }), 201);
  assert.equal((await call('GET', `/playback/downloads/${second.id}/conversion/${c.id}/index.m3u8`, tv.headers)).statusCode, 404, 'a stream is not reached through another download');

  assert.equal((await call('GET', `/video/transcodes/${c.id}/index.m3u8`, tv.headers)).statusCode, 200, 'still converting');
  for (const headers of [{ 'x-api-key': (await json(await call('POST', '/me/api-key', { cookie: cookie.other! }))).apiKey as string }, { cookie: cookie.root! }] as Headers[]) {
    assert.equal((await json(await call('POST', `/playback/downloads/${d.id}/conversion`, headers, { profile }), 403)).code, 'device-required');
    assert.equal((await json(await call('GET', at('0.m4s'), headers), 403)).code, 'device-required');
  }

  // ----- the parts are held to the person's rules on every request (set here without an admin's change, which would end the conversion) -----
  const rule = (playback: object) => db.query(`update app_user set playback = $2 where id = $1`, [id.other, JSON.stringify(playback)]);
  await rule({ play: false });
  assert.match((await json(await call('GET', at('1.m4s'), tv.headers), 403)).error, /turned off/);
  await rule({ schedule: [{ days: [(new Date().getDay() + 3) % 7], from: '03:00', to: '03:01' }] });
  assert.match((await json(await call('GET', at('1.m4s'), tv.headers), 403)).error, /time of day/);
  await rule({ remote: false });
  assert.equal((await json(await call('GET', at('1.m4s'), tv.headers, undefined, AWAY), 403)).code, 'playback-policy');
  assert.equal((await call('GET', at('1.m4s'), tv.headers)).statusCode, 200, 'at home it carries on');
  // A bitrate limit away from home below what the copy was made at: it does not follow them out, and is ended.
  await rule({ maxRemoteBitrateKbps: 250 });
  assert.equal((await json(await call('GET', at('1.m4s'), tv.headers, undefined, AWAY), 404)).code, 'transcode-gone');
  assert.equal((await call('GET', `/video/transcodes/${c.id}/index.m3u8`, tv.headers)).statusCode, 404);
  await rule({});

  // ----- two requests at once start one conversion; one household converts one download at a time -----
  const both = await Promise.all([1, 2].map(() => call('POST', `/playback/downloads/${d.id}/conversion`, tv.headers, { profile })));
  // The second is refused while the first is being started, or, arriving after that, takes its place. Either way one is left.
  const left: J[] = [];
  for (const r of both) {
    if (r.statusCode === 429) assert.deepEqual([r.json().code, Number(r.headers['retry-after']) > 0], ['download-busy', true]);
    else {
      assert.equal(r.statusCode, 201);
      if ((await call('GET', `/video/transcodes/${r.json().id}/index.m3u8`, tv.headers)).statusCode === 200) left.push(r.json() as J);
    }
  }
  assert.equal(left.length, 1);
  const running = left[0]!;
  await db.query(`update work set metadata = '{"certification": "PG"}' where id = $1`, [work]);
  const [parentTv, childTv] = [await deviceOf('viewer'), await deviceOf('child')];
  const [pd, cd] = [await json(await call('POST', '/playback/downloads', parentTv.headers, { titleId: work, maxKbps: 400 }), 201), await json(await call('POST', '/playback/downloads', childTv.headers, { titleId: work, maxKbps: 400 }), 201)];
  await json(await call('PUT', '/settings/transcoder', { cookie: cookie.root! }, { maxConcurrent: 2 }));
  const noSlot = await call('POST', `/playback/downloads/${pd.id}/conversion`, parentTv.headers, { profile });
  assert.deepEqual([noSlot.statusCode, noSlot.json().code, Number(noSlot.headers['retry-after']) > 0], [503, 'transcode-busy', true], 'a download never takes the last free slot');
  await json(await call('PUT', '/settings/transcoder', { cookie: cookie.root! }, { maxConcurrent: 4 }));
  const pc = await json(await call('POST', `/playback/downloads/${pd.id}/conversion`, parentTv.headers, { profile }), 201);
  const held = await call('POST', `/playback/downloads/${cd.id}/conversion`, childTv.headers, { profile });
  assert.deepEqual([held.statusCode, held.json().code, Number(held.headers['retry-after']) > 0], [429, 'download-busy', true], 'the account\'s profiles share one');
  assert.equal((await call('DELETE', `/video/transcodes/${pc.id}`, parentTv.headers)).statusCode, 204);
  const cc = await json(await call('POST', `/playback/downloads/${cd.id}/conversion`, childTv.headers, { profile }), 201);
  // ----- a download that ends takes its conversion with it: run out (the sweep), and its device removed -----
  await db.query(`update download_grant set expires_at = now() - interval '1 second' where id = $1`, [cd.id]);
  assert.deepEqual(await json(await call('GET', '/playback/downloads', childTv.headers)), { downloads: [] });
  assert.equal((await call('GET', `/video/transcodes/${cc.id}/index.m3u8`, childTv.headers)).statusCode, 404, 'nothing left converting for a download that ran out');
  const pc2 = await json(await call('POST', `/playback/downloads/${pd.id}/conversion`, parentTv.headers, { profile }), 201);
  const spare = await deviceOf('viewer');
  assert.equal((await call('DELETE', `/devices/${parentTv.deviceId}`, { cookie: cookie.viewer! })).statusCode, 200);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await db.query(`select count(*)::int as n from download_grant where id = $1`, [pd.id])).rows[0].n, 0);
  // (Asked as the same person from another device: the old route would still find a stream of theirs, were it there.)
  assert.equal((await call('GET', `/video/transcodes/${pc2.id}/index.m3u8`, spare.headers)).statusCode, 404, 'nor for a removed device');
  await json(await call('PUT', '/settings/transcoder', { cookie: cookie.root! }, { maxConcurrent: 3 }));
  assert.equal((await call('GET', `/video/transcodes/${running.id}/index.m3u8`, tv.headers)).statusCode, 200, 'and somebody else\'s is untouched');
  const again = async () => json(await call('POST', `/playback/downloads/${d.id}/conversion`, tv.headers, { profile }), 201);
  const at2 = (cid: string, name: string) => `/playback/downloads/${d.id}/conversion/${cid}/${name}`;

  // ----- converting turned off while it downloads: it stops, and the stream is ended -----
  const live = await again();
  await json(await call('PATCH', `/users/${id.other}`, { cookie: cookie.root! }, { playback: { transcode: false } }));
  assert.equal((await json(await call('GET', at2(live.id, '0.m4s'), tv.headers), 404)).code, 'transcode-gone');
  assert.equal((await json(await call('POST', `/playback/downloads/${d.id}/conversion`, tv.headers, { profile }), 403)).code, 'playback-policy');
  await json(await call('PATCH', `/users/${id.other}`, { cookie: cookie.root! }, { playback: { transcode: true } }));
  // ----- asking again starts a fresh one and ends the one before; removing the download ends its converting -----
  const c2 = await json(await call('POST', `/playback/downloads/${d.id}/conversion`, tv.headers, { profile }), 201);
  const c3 = await json(await call('POST', `/playback/downloads/${d.id}/conversion`, tv.headers, { profile }), 201);
  assert.equal((await call('GET', `/playback/downloads/${d.id}/conversion/${c2.id}/index.m3u8`, tv.headers)).statusCode, 404);
  assert.equal((await call('DELETE', `/playback/downloads/${d.id}`, tv.headers)).statusCode, 204);
  assert.equal((await call('GET', `/video/transcodes/${c3.id}/index.m3u8`, tv.headers)).statusCode, 404, 'nothing left converting');
});

test('a file being sent is cut off the moment its device is signed out', { skip }, async () => {
  // Big enough that it cannot all be on its way before the device is removed.
  const big = Buffer.alloc(96 * 1024 * 1024, 3);
  await writeFile(join(dir, 'long-film.mkv'), big);
  const work = await one(`insert into work (kind, title, added_at) values ('movie', 'Long Film', now()) returning id`);
  await db.query(`insert into file (work_id, path, size, duration_ms) values ($1, $2, $3, 6000000)`, [work, join(dir, 'long-film.mkv'), big.length]);
  const tv = await deviceOf('viewer');
  const d = await json(await call('POST', '/playback/downloads', tv.headers, { titleId: work }), 201);
  const res = await fetch(`${base}${d.fileUrl}`, { headers: tv.headers });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  let got = (await reader.read()).value!.length;
  assert.equal((await call('DELETE', `/devices/${tv.deviceId}`, { cookie: cookie.viewer! })).statusCode, 200);
  let cut = false;
  try {
    for (;;) { const { done, value } = await reader.read(); if (done) break; got += value.length; }
  } catch { cut = true; }
  assert.ok(cut && got < big.length, `the rest was not sent (${got} of ${big.length} bytes arrived)`);

  // The same when the download itself ends while it is being fetched (removed from another request of the device).
  const tv2 = await deviceOf('viewer');
  const d2 = await json(await call('POST', '/playback/downloads', tv2.headers, { titleId: work }), 201);
  const res2 = await fetch(`${base}${d2.fileUrl}`, { headers: tv2.headers });
  const reader2 = res2.body!.getReader();
  let got2 = (await reader2.read()).value!.length;
  assert.equal((await call('DELETE', `/playback/downloads/${d2.id}`, tv2.headers)).statusCode, 204);
  let cut2 = false;
  try {
    for (;;) { const { done, value } = await reader2.read(); if (done) break; got2 += value.length; }
  } catch { cut2 = true; }
  assert.ok(cut2 && got2 < big.length);
});
