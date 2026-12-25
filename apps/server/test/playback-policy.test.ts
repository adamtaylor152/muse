// Playback rules per person: play, away from home, converting, downloads, streams at once, bitrate away from home;
// invitations that carry libraries and rules; the `delete` role.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { applyPolicy, policyOf, UNCOUNTED_MS, uncountedStreamRefusal } from '../src/playback-policy.ts';
import type { PlaybackDecision } from '../src/playback-decision.ts';
import { resolveBin } from '../src/bins.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
let dir: string;
let pw: string;
let fileId: string;
let workId: string;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('playback_policy'));
  app = buildApp({ db });
  pw = await hashPassword('a password');
  dir = await mkdtemp(join(tmpdir(), 'muse-policy-'));
  await writeFile(join(dir, 'Film.mp4'), Buffer.alloc(1000));
  await writeFile(join(dir, 'Unmeasured.mp4'), Buffer.alloc(1000));
  workId = (await db.query(`insert into work (kind, title, added_at) values ('movie', 'Film', now()) returning id`)).rows[0].id;
  // 10 MB over 10 seconds: about 8 Mbps.
  fileId = (await db.query(`insert into file (work_id, path, size, duration_ms) values ($1, $2, 10000000, 10000) returning id`, [workId, join(dir, 'Film.mp4')])).rows[0].id;
  await db.query(
    `insert into file_stream (file_id, idx, kind, codec, width, height, bit_depth, channels, is_default)
     values ($1, 0, 'video', 'h264', 1920, 1080, 8, null, true), ($1, 1, 'audio', 'aac', null, null, null, 2, true)`, [fileId]);
});
after(async () => { if (url) { await app.close(); await drop(); await rm(dir, { recursive: true, force: true }); } });

type Headers = Record<string, string>;
const AWAY = '203.0.113.9';
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'HEAD', u: string, headers: Headers, payload?: object, remoteAddress?: string) =>
  app.inject({ method, url: u, headers, ...(payload ? { payload } : {}), ...(remoteAddress ? { remoteAddress } : {}) } as InjectOptions);
const cookieOf = (res: { headers: Record<string, unknown> }): Headers => ({ cookie: [res.headers['set-cookie']].flat().map(String).find((c) => c.startsWith('muse_session='))!.split(';')[0]! });
const login = async (who: string) => cookieOf(await call('POST', '/api/auth/login', {}, { username: who, password: 'a password' }));
const person = async (name: string, roles = '{request}') =>
  (await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ($1, $2, $3) returning id`, [name, pw, roles])).rows[0]!.id;
const chrome = { containers: ['mp4'], video: [{ codec: 'h264', maxWidth: 4096, maxHeight: 2304 }], audio: [{ codec: 'aac' }] };
const start = (h: Headers, device: string) => call('POST', '/api/playback/sessions', h, { fileId, device: { id: device } });

test('the rules, merged: a managed profile gets the stricter of its own and its account’s; admins have none', () => {
  const open = { play: true, remote: true, transcode: true, download: true, maxStreams: null, maxRemoteBitrateKbps: null, schedules: [] };
  assert.deepEqual(policyOf(undefined), open);
  assert.deepEqual(policyOf({ roles: ['request'] }), open, 'nothing stored: everything allowed, as before');
  assert.deepEqual(policyOf({ roles: ['admin'], playback: { play: false, maxStreams: 1 } }), open);
  assert.deepEqual(policyOf({ roles: [], playback: { remote: false, maxStreams: 3 }, accountPlayback: { download: false, maxStreams: 2, maxRemoteBitrateKbps: 4000 } }),
    { play: true, remote: false, transcode: true, download: false, maxStreams: 2, maxRemoteBitrateKbps: 4000, schedules: [] });

  const direct = { decision: 'direct play', reasons: [], needs: null, canEncode: true } as unknown as PlaybackDecision;
  const capped = { ...open, maxRemoteBitrateKbps: 4000 };
  assert.equal(applyPolicy(direct, capped, { remote: false, kbps: 8000 }).decision, 'direct play', 'the limit is for away from home');
  assert.equal(applyPolicy(direct, capped, { remote: true, kbps: 3000 }).decision, 'direct play');
  const over = applyPolicy(direct, capped, { remote: true, kbps: 8000 });
  assert.deepEqual([over.decision, over.needs, over.reasons.map((r) => r.code), over.refusal], ['transcode', 'video', ['bitrate-limit'], null]);
  assert.match(applyPolicy(direct, { ...capped, transcode: false }, { remote: true, kbps: 8000 }).refusal!, /converting is turned off/);
  assert.equal(applyPolicy(direct, { ...open, transcode: false }, { remote: true, kbps: 8000 }).refusal, null, 'direct play needs no converting');
});

test('each rule is enforced on every play route, with a reason the viewer can read', { skip }, async () => {
  const annId = await person('ann');
  await person('root', '{admin}');
  const ann = await login('ann');
  const root = await login('root');
  const set = (id: string, playback: object) => call('PATCH', `/api/users/${id}`, root, { playback });
  const playRoutes = (h: Headers, from?: string) => Promise.all([
    call('GET', `/api/video/files/${fileId}/stream`, h, undefined, from),
    call('HEAD', `/api/video/files/${fileId}/stream`, h, undefined, from),
    call('POST', `/api/video/files/${fileId}/stream-url`, h, undefined, from),
    call('GET', `/api/video/files/${fileId}/subtitles`, h, undefined, from),
    call('POST', '/api/playback/decision', h, { fileId, profile: chrome }, from),
    call('POST', '/api/playback/sessions', h, { fileId, device: { id: 'sweep' } }, from),
  ]).then((rs) => rs.map((r) => r.statusCode));

  // Nothing set: as before.
  assert.deepEqual(await playRoutes(ann), [200, 200, 200, 200, 200, 201]);
  assert.deepEqual(await playRoutes(ann, AWAY), [200, 200, 200, 200, 200, 201]);
  const me = (await call('GET', '/api/me', ann)).json();
  assert.deepEqual(me.playback, { play: true, remote: true, transcode: true, download: true, maxStreams: null, maxRemoteBitrateKbps: null, schedules: [] });
  const signed = (await call('POST', `/api/video/files/${fileId}/stream-url`, ann)).json().url as string;

  // Only an admin sets them, and only with known keys and sane values.
  assert.equal((await call('PATCH', `/api/users/${annId}`, ann, { playback: { play: true } })).statusCode, 403);
  for (const bad of [{ maxStreams: 0 }, { maxStreams: '' }, { maxStreams: 2.5 }, { Play: false }, { play: 'no' }, { maxRemoteBitrateKbps: 5 }]) {
    assert.equal((await set(annId, bad)).statusCode, 400, `${JSON.stringify(bad)} is refused, not dropped or converted`);
  }
  assert.equal((await call('POST', '/api/users', root, { username: 'typo', playback: { remot: false } })).statusCode, 400);
  assert.deepEqual((await db.query(`select playback from app_user where id = $1`, [annId])).rows[0].playback, {});

  // Playback off: every play route, and a link made earlier.
  assert.equal((await set(annId, { play: false })).statusCode, 200);
  assert.deepEqual(await playRoutes(ann), [403, 403, 403, 403, 403, 403]);
  const off = await call('GET', `/api/video/files/${fileId}/stream`, ann);
  assert.deepEqual([off.json().code, /turned off for your account/.test(off.json().error)], ['playback-policy', true]);
  assert.equal((await call('GET', signed, {})).statusCode, 403, 'a signed link follows the rules as they are now');
  assert.equal((await call('GET', '/api/library', ann)).statusCode, 200, 'browsing is not playback');
  // Speakers and other hardware players, OpenSubsonic apps, and no way around through a Plex Home profile.
  const command = async (action: string) => (await call('POST', '/api/music/players/no-such-speaker/command', ann, { action })).statusCode;
  const jam = await call('POST', '/api/music/jam', ann, { queue: [] });
  assert.equal(jam.statusCode < 300, true, jam.body);
  const jamDo = async (action: string) => (await call('POST', `/api/music/jam/${jam.json().code}/control`, ann, { action })).statusCode;
  assert.deepEqual([await jamDo('play'), await jamDo('next'), await jamDo('prev'), await jamDo('seek'), await jamDo('pause')], [403, 403, 403, 403, 200], 'nor through a Jam');
  for (const op of ['jump', 'remove']) assert.equal((await call('POST', `/api/music/jam/${jam.json().code}/queue`, ann, { op, index: 0 })).statusCode, 403, `a Jam's ${op}`);
  for (const u of ['/api/music/radio/relay?url=http://radio.invalid/live.mp3', '/api/v1/music/radio/relay?url=http://radio.invalid/live.mp3', '/api/music/radio/proxy/00000000-0000-4000-8000-000000000000']) {
    const r = await call('GET', u, ann);
    assert.deepEqual([r.statusCode, r.json().code], [403, 'playback-policy'], u);
  }
  const preset = await call('POST', '/api/smart-home/presets/none/run', ann, {});
  assert.deepEqual([preset.statusCode, preset.json().code], [403, 'playback-policy'], 'nor by a room preset');
  assert.deepEqual([await command('play'), await command('resume'), await command('stop'), await command('pause')], [403, 403, 404, 404], 'stopping and pausing are never refused by the rules');
  assert.equal((await call('POST', '/api/me/plex-home/1', ann)).statusCode, 403);
  // The same for a signed-in app and for an API key, not only a browser.
  await db.query(
    `insert into mobile_device (user_id, client_device_id, device_name, platform, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at)
     values ($1, 'tv-1', 'TV', 'ios', encode(sha256('app-token'), 'hex'), encode(sha256('app-refresh'), 'hex'), now() + interval '1 hour', now() + interval '30 days')`, [annId]);
  const key = (await call('POST', '/api/me/api-key', ann)).json().apiKey as string;
  assert.deepEqual(await playRoutes({ authorization: 'Bearer app-token' }), [403, 403, 403, 403, 403, 403]);
  assert.deepEqual(await playRoutes({ 'x-api-key': key }), [403, 403, 403, 403, 403, 403]);
  for (const op of ['stream', 'download']) {
    const sub = (await call('GET', `/rest/${op}.view?f=json&apiKey=${key}&id=${fileId}`, {})).json()['subsonic-response'];
    assert.deepEqual([sub.status, sub.error.code, /turned off/.test(sub.error.message)], ['failed', 50, true], `OpenSubsonic ${op}`);
  }
  assert.deepEqual(await playRoutes(root), [200, 200, 200, 200, 200, 201], 'admins are not limited');

  // At home only.
  await set(annId, { play: true, remote: false });
  assert.deepEqual(await playRoutes(ann), [200, 200, 200, 200, 200, 201]);
  assert.deepEqual(await playRoutes(ann, AWAY), [403, 403, 403, 403, 403, 403]);
  assert.match((await call('GET', `/api/video/files/${fileId}/stream`, ann, undefined, AWAY)).json().error, /only play at home/);
  assert.equal((await call('GET', signed, {}, undefined, AWAY)).statusCode, 403);
  assert.equal((await call('GET', signed, {})).statusCode, 200);
  // No header a viewer can send makes them look at home. Without a trusted proxy, anything forwarded counts as away.
  const from = async (headers: Headers, peer?: string) => (await call('GET', `/api/video/files/${fileId}/stream`, { ...ann, ...headers }, undefined, peer)).statusCode;
  assert.deepEqual([
    await from({ 'x-forwarded-for': AWAY }), await from({ 'x-forwarded-for': '192.168.1.20' }), await from({ 'x-forwarded-for': '192.168.1.20' }, AWAY),
    await from({ 'cf-ray': 'x', 'cf-connecting-ip': '192.168.1.10' }), await from({ 'cf-ray': 'x', 'cf-connecting-ip': '192.168.1.10' }, AWAY), await from({ 'x-real-ip': '10.0.0.5' }),
  ], [403, 403, 403, 403, 403, 403]);
  // Which addresses are home: private networks and this machine; not carrier or overlay ranges, not public IPv6.
  assert.deepEqual([await from({}, '192.168.1.20'), await from({}, '10.1.2.3'), await from({}, 'fd00::1'), await from({}, '::ffff:192.168.1.20')], [200, 200, 200, 200]);
  assert.deepEqual([await from({}, '100.64.1.2'), await from({}, '2001:db8::1'), await from({}, '::ffff:203.0.113.9'), await from({}, 'fc::1'), await from({}, 'fd7a:115c:a1e0::12')], [403, 403, 403, 403, 403]);
  // Behind a reverse proxy named in MUSE_TRUSTED_PROXIES: the viewer is the last forwarded address that is not the proxy.
  process.env.MUSE_TRUSTED_PROXIES = '127.0.0.1, 172.18.0.0/16';
  try {
    assert.deepEqual([
      await from({ 'x-forwarded-for': '192.168.1.20' }), await from({ 'x-forwarded-for': '192.168.1.20, 172.18.0.5' }),
      await from({ 'x-forwarded-for': `192.168.1.20, ${AWAY}` }), await from({ 'x-forwarded-for': AWAY }, '172.18.0.5'),
      await from({}), await from({ 'x-forwarded-for': '192.168.1.20' }, '192.168.1.99'),
    ], [200, 200, 403, 403, 403, 403], 'a made-up first hop, a proxy that says nothing, and a forwarder we were not told about all count as away');
  } finally {
    delete process.env.MUSE_TRUSTED_PROXIES;
  }

  // A bitrate limit away from home: the file is about 8 Mbps.
  await set(annId, { remote: true, maxRemoteBitrateKbps: 4000 });
  assert.equal((await call('GET', `/api/video/files/${fileId}/stream`, ann)).statusCode, 200, 'no limit at home');
  const tooFast = await call('GET', `/api/video/files/${fileId}/stream`, ann, undefined, AWAY);
  assert.equal(tooFast.statusCode, 403);
  assert.match(tooFast.json().error, /about 8\.0 Mbps, over the 4\.0 Mbps limit/);
  assert.equal((await call('GET', signed, {}, undefined, AWAY)).statusCode, 403);
  const decided = (await call('POST', '/api/playback/decision', ann, { fileId, profile: chrome }, AWAY)).json();
  assert.deepEqual([decided.decision, decided.needs, decided.reasons.map((r: { code: string }) => r.code), decided.refusal], ['transcode', 'video', ['bitrate-limit'], null]);
  assert.equal((await call('POST', '/api/playback/decision', ann, { fileId, profile: chrome })).json().decision, 'direct play');
  // With a quality of her own for away from home, the lower of the two holds: her choice under the limit, the limit under her choice.
  const chosen = async (kbps: number | null) => {
    assert.equal((await call('PATCH', '/api/me/playback-preferences', ann, { remoteQualityKbps: kbps })).statusCode, 200);
    const d = (await call('POST', '/api/playback/decision', ann, { fileId, profile: chrome }, AWAY)).json();
    return [d.reasons.map((r: { code: string }) => r.code), d.convert.videoKbps];
  };
  assert.deepEqual(await chosen(2000), [['bitrate-limit', 'quality'], 1808]);
  assert.deepEqual(await chosen(6000), [['bitrate-limit'], 3808]);
  assert.deepEqual(await chosen(null), [['bitrate-limit'], 3808]);
  // A file Muse has not measured cannot pass a limit it cannot check.
  const unmeasured = (await db.query(`insert into file (work_id, path, size) values ($1, $2, 10000000) returning id`, [workId, join(dir, 'Unmeasured.mp4')])).rows[0].id as string;
  const unknown = await call('GET', `/api/video/files/${unmeasured}/stream`, ann, undefined, AWAY);
  assert.deepEqual([unknown.statusCode, /not measured/.test(unknown.json().error)], [403, true]);
  assert.equal((await call('GET', `/api/video/files/${unmeasured}/stream`, ann)).statusCode, 200);
  await db.query(`delete from file where id = $1`, [unmeasured]);
  await set(annId, { maxRemoteBitrateKbps: 20000 });
  assert.equal((await call('GET', `/api/video/files/${fileId}/stream`, ann, undefined, AWAY)).statusCode, 200);

  // Converting off: the decision says so when the file cannot play as it is.
  await set(annId, { maxRemoteBitrateKbps: null, transcode: false });
  assert.equal((await call('POST', '/api/playback/decision', ann, { fileId, profile: chrome })).json().refusal, null);
  const needsWork = (await call('POST', '/api/playback/decision', ann, { fileId, profile: { ...chrome, containers: ['webm'] } })).json();
  assert.deepEqual([needsWork.decision, /converting is turned off/.test(needsWork.refusal)], ['remux', true]);
  assert.deepEqual((await db.query(`select playback from app_user where id = $1`, [annId])).rows[0].playback, { play: true, remote: true, transcode: false }, 'a null limit is removed, not stored');
  await set(annId, { transcode: null });
  assert.deepEqual((await db.query(`select playback from app_user where id = $1`, [annId])).rows[0].playback, { play: true, remote: true }, 'null puts a rule back to its default');
});

test('music away from home is converted to fit the bitrate limit, and refused only where converting is off', { skip }, async () => {
  const zoeId = await person('zoe');
  const zoe = await login('zoe');
  const song = join(dir, 'Song.flac');
  execFileSync(resolveBin('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=4:r=48000', '-ac', '2', '-c:a', 'flac', song]); // noise: about 1.4 Mbps
  const album = (await db.query(`insert into work (kind, title, status, added_at) values ('album', 'Noise', 'active', now()) returning id`)).rows[0].id;
  const add = async (ms: number | null) => (await db.query(`insert into file (work_id, path, size, duration_ms) values ($1, $2, 1, $3) returning id`, [album, ms ? song : `${dir}/./Song.flac`, ms])).rows[0].id as string;
  const measured = await add(4000);
  const rule = (playback: object) => db.query(`update app_user set playback = $2 where id = $1`, [zoeId, JSON.stringify(playback)]);
  const get = async (id: string, query = '', from?: string) => { const r = await call('GET', `/api/music/stream/${id}${query}`, zoe, undefined, from); return [r.statusCode, r.headers['x-muse-stream-mode'] ?? r.json().code]; };
  await rule({ maxRemoteBitrateKbps: 400 });
  assert.deepEqual(await get(measured), [200, 'direct'], 'no limit at home');
  assert.deepEqual(await get(measured, '', AWAY), [200, 'transcode:opus:256']);
  assert.deepEqual(await get(measured, '?format=flac', AWAY), [200, 'transcode:opus:256']);
  assert.deepEqual(await get(measured, '?profile=low', AWAY), [200, 'transcode:opus:96'], 'less than the limit is theirs to ask for');
  assert.deepEqual(await get(await add(null), '', AWAY), [200, 'transcode:opus:256'], 'not measured: not taken on trust');
  await rule({ maxRemoteBitrateKbps: 200 });
  assert.deepEqual(await get(measured, '?format=mp3&bitrate=320', AWAY), [200, 'transcode:opus:160']);
  await rule({ maxRemoteBitrateKbps: 20_000 });
  assert.deepEqual(await get(measured, '', AWAY), [200, 'direct']);
  await rule({ maxRemoteBitrateKbps: 400, transcode: false });
  assert.deepEqual(await get(measured, '', AWAY), [403, 'playback-policy']);
  assert.deepEqual(await get(measured), [200, 'direct']);
});

test('streams at once: a person’s own limit, and an account’s limit across its profiles', { skip }, async () => {
  const benId = await person('ben');
  await person('boss', '{admin}');
  const boss = await login('boss');
  let ben = await login('ben');
  await call('PATCH', `/api/users/${benId}`, boss, { playback: { maxStreams: 2 } });
  assert.equal((await start(ben, 'tv')).statusCode, 201);
  assert.equal((await start(ben, 'tv')).statusCode, 201, 'the same player starting again replaces its own session');
  const second = await start(ben, 'phone');
  assert.equal(second.statusCode, 201);
  const third = await start(ben, 'tablet');
  assert.deepEqual([third.statusCode, third.json().code], [429, 'stream-limit']);
  assert.match(third.json().error, /2 streams are already playing on this account/);
  assert.equal((await start(ben, 'phone')).statusCode, 201, 'a player already counted may start again at the limit');
  assert.equal((await call('GET', '/api/playback/sessions', ben)).json().length, 2, 'the refused start ended nothing');
  const phone = (await call('GET', '/api/playback/sessions', ben)).json().find((s: { device: { id: string } }) => s.device.id === 'phone');
  assert.equal((await call('POST', `/api/playback/sessions/${phone.id}/stop`, ben)).statusCode, 200);
  assert.equal((await start(ben, 'tablet')).statusCode, 201, 'stopping one frees a place');

  // Starts in the same instant cannot both slip under the limit, and a player with no id is counted each time.
  await db.query(`update playback_session set stopped_at = now() where user_id = $1`, [benId]);
  const burst = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((dev) => start(ben, dev)));
  assert.deepEqual(burst.map((r) => r.statusCode).sort(), [201, 201, 429, 429, 429]);
  await db.query(`update playback_session set stopped_at = now() where user_id = $1`, [benId]);
  const anon = () => call('POST', '/api/playback/sessions', ben, { fileId, device: { id: '' } });
  assert.deepEqual([(await anon()).statusCode, (await anon()).statusCode, (await anon()).statusCode], [201, 201, 429]);
  await db.query(`update playback_session set stopped_at = now() where user_id = $1`, [benId]);
  await start(ben, 'tv');
  await start(ben, 'tablet');

  // A managed profile's streams count against the account, and the profile can have a lower limit of its own.
  const kidId = (await call('POST', '/api/profiles', ben, { name: 'Kid' })).json().id as string;
  await call('PATCH', `/api/users/${kidId}`, boss, { playback: { maxStreams: 1 } });
  const kid = cookieOf(await call('POST', `/api/profiles/${kidId}/switch`, ben));
  assert.equal((await start(kid, 'kid-tv')).statusCode, 429, 'the account is already at its two');
  await db.query(`update playback_session set stopped_at = now() where user_id = $1`, [benId]);
  assert.equal((await start(kid, 'kid-tv')).statusCode, 201);
  const more = await start(kid, 'kid-phone');
  assert.equal(more.statusCode, 429);
  assert.match(more.json().error, /the most this profile allows/);
  ben = await login('ben');
  assert.equal((await start(ben, 'tv')).statusCode, 201, 'one of two left for the account');
  assert.equal((await start(ben, 'phone')).statusCode, 429);
  // The account's rules bind its profiles too.
  await call('PATCH', `/api/users/${benId}`, boss, { playback: { play: false } });
  assert.equal((await call('POST', '/api/playback/decision', kid, { fileId, profile: chrome })).statusCode, 403);
  assert.equal((await call('GET', '/api/me', kid)).json().playback.play, false);
  // Rules stored on an account that is later made an admin stop binding its profiles: admins are not limited.
  await call('PATCH', `/api/users/${benId}`, boss, { roles: ['admin'] });
  assert.equal((await call('GET', '/api/me', kid)).json().playback.play, true);
});

test('a person with a limit on streams cannot keep reading a file with no session playing it', { skip }, async () => {
  const caraId = await person('cara');
  const dan = await person('dan');
  const chief = await login('boss');
  await call('PATCH', `/api/users/${caraId}`, chief, { playback: { maxStreams: 1 } });
  const cara = await login('cara');
  const bytes = async (h: Headers) => { const r = await call('GET', `/api/video/files/${fileId}/stream`, { ...h, range: 'bytes=0-9' }); return [r.statusCode, r.statusCode === 409 ? r.json().code : null]; };
  const longAgo = Date.now() - UNCOUNTED_MS - 1000;
  const limited = { id: caraId, roles: ['request'], playback: { maxStreams: 1 } };
  const film = { id: fileId, workId };

  assert.deepEqual(await bytes(cara), [206, null], 'a player fills its buffer before a session starts');
  // The same reading, as if it had begun more than the allowed time ago.
  assert.equal(await uncountedStreamRefusal(db, { ...limited, id: dan }, film, longAgo), undefined);
  assert.equal(await uncountedStreamRefusal(db, { id: dan, roles: ['request'] }, film), undefined, 'no limit, no need for a session');
  assert.equal(await uncountedStreamRefusal(db, { ...limited, roles: ['admin'] }, film), undefined, 'admins have no limit');
  await db.query(`delete from playback_session where user_id = $1`, [caraId]);
  assert.equal((await uncountedStreamRefusal(db, limited, film, Date.now() + UNCOUNTED_MS + 1000))?.code, 'no-session');

  // The time is the household's and the title's: another profile, or another copy of the film, does not start it again.
  const copy = { id: (await db.query(`insert into file (work_id, path, size, duration_ms) values ($1, $2, 1000, 10000) returning id`, [workId, join(dir, 'Unmeasured.mp4')])).rows[0].id as string, workId };
  assert.equal((await uncountedStreamRefusal(db, limited, copy, Date.now() + UNCOUNTED_MS + 2000))?.code, 'no-session');
  assert.equal((await uncountedStreamRefusal(db, { ...limited, id: dan, parentId: caraId }, film, Date.now() + UNCOUNTED_MS + 3000))?.code, 'no-session');
  await db.query(`delete from file where id = $1`, [copy.id]);

  // Through the routes: a reading that began long ago, by cookie and by signed address.
  const eve = await person('eve');
  await call('PATCH', `/api/users/${eve}`, chief, { playback: { maxStreams: 1 } });
  const eveCookie = await login('eve');
  const signed = (await call('POST', `/api/video/files/${fileId}/stream-url`, eveCookie)).json().url as string;
  await uncountedStreamRefusal(db, { ...limited, id: eve }, film, longAgo);
  assert.deepEqual(await bytes(eveCookie), [409, 'no-session']);
  assert.equal((await call('GET', signed, { range: 'bytes=0-9' })).statusCode, 409);
  assert.equal((await call('HEAD', `/api/video/files/${fileId}/stream`, eveCookie)).statusCode, 200, 'asking about the file sends none of it');
  const s = await start(eveCookie, 'tv');
  assert.equal(s.statusCode, 201);
  assert.deepEqual(await bytes(eveCookie), [206, null], 'with a session playing the file, the bytes flow');
  assert.equal((await call('GET', signed, { range: 'bytes=0-9' })).statusCode, 206);
  await call('POST', `/api/playback/sessions/${s.json().id}/stop`, eveCookie);
  assert.deepEqual(await bytes(eveCookie), [409, 'no-session'], 'and stop when it ends');
});

test('an invitation carries libraries and playback rules to the account it makes, once', { skip }, async () => {
  await person('host', '{admin}');
  const host = await login('host');
  const lib = async (name: string) => (await db.query(`insert into library (name, kind) values ($1, 'movie') returning id`, [name])).rows[0].id as string;
  const [films, other] = [await lib('Films'), await lib('Other')];

  assert.equal((await call('POST', '/api/invites', host, { libraryIds: ['7b1f4b0e-0000-4000-8000-000000000000'] })).statusCode, 400, 'only libraries that exist');
  assert.equal((await call('POST', '/api/invites', host, { libraryIds: [films], roles: ['admin'] })).statusCode, 400);
  assert.equal((await call('POST', '/api/invites', host, { playback: { maxStreams: 99 } })).statusCode, 400);
  assert.equal((await call('POST', '/api/invites', host, { playback: { downlaod: false } })).statusCode, 400, 'a misspelt rule is refused, not dropped');
  const inv = (await call('POST', '/api/invites', host, { libraryIds: [films, other], playback: { maxStreams: 1, download: false } })).json();
  const listed = (await call('GET', '/api/invites', host)).json()[0];
  assert.deepEqual([listed.libraryIds.sort(), listed.playback], [[films, other].sort(), { maxStreams: 1, download: false }]);
  await db.query(`delete from library where id = $1`, [other]); // gone before the invitation is used: fewer libraries, never more

  const accepted = await call('POST', `/api/auth/invite/${inv.token}`, {}, { username: 'guest', password: 'a long password' });
  assert.equal(accepted.statusCode, 201);
  const guest = (await call('GET', '/api/me', cookieOf(accepted))).json();
  assert.deepEqual([guest.libraryIds, guest.playback.maxStreams, guest.playback.download], [[films], 1, false]);
  assert.equal((await call('POST', `/api/auth/invite/${inv.token}`, {}, { username: 'guest2', password: 'a long password' })).statusCode, 410, 'single use');
  assert.equal((await call('GET', `/api/works/${workId}`, cookieOf(accepted))).statusCode, 404, 'a title outside the invited libraries');

  // An invitation with no libraries named gives every library, as before; a revoked or expired one gives nothing.
  const plain = (await call('POST', '/api/invites', host, {})).json();
  const p = await call('POST', `/api/auth/invite/${plain.token}`, {}, { username: 'plain', password: 'a long password' });
  assert.deepEqual([(await call('GET', '/api/me', cookieOf(p))).json().libraryIds, (await call('GET', '/api/me', cookieOf(p))).json().playback.maxStreams], [null, null]);
  const none = (await call('POST', '/api/invites', host, { libraryIds: [] })).json();
  const n = await call('POST', `/api/auth/invite/${none.token}`, {}, { username: 'nolibs', password: 'a long password' });
  assert.deepEqual((await call('GET', '/api/me', cookieOf(n))).json().libraryIds, [], 'an empty list means no libraries, not all');
  const revoked = (await call('POST', '/api/invites', host, { libraryIds: [films] })).json();
  assert.equal((await call('DELETE', `/api/invites/${revoked.id}`, host)).statusCode, 204);
  assert.equal((await call('POST', `/api/auth/invite/${revoked.token}`, {}, { username: 'late', password: 'a long password' })).statusCode, 410);
  const stale = (await call('POST', '/api/invites', host, { libraryIds: [films] })).json();
  await db.query(`update invite set expires_at = now() - interval '1 minute' where id = $1`, [stale.id]);
  assert.equal((await call('POST', `/api/auth/invite/${stale.token}`, {}, { username: 'later', password: 'a long password' })).statusCode, 410);
  assert.equal((await call('POST', '/api/invites', cookieOf(accepted), {})).statusCode, 403, 'only an admin invites');
});

test('removing a title: admins, and members given the delete role, for titles they may see', { skip }, async () => {
  const calId = await person('cal');
  await person('chief', '{admin}');
  const cal = await login('cal');
  const chief = await login('chief');
  const film = async (cert: string) => (await db.query(`insert into work (kind, title, added_at, metadata) values ('movie', 'To go', now(), $1) returning id`, [{ certification: cert }])).rows[0].id as string;
  const [g, r] = [await film('G'), await film('R')];
  assert.equal((await call('DELETE', `/api/library/${g}`, cal)).statusCode, 403);
  await call('PATCH', `/api/users/${calId}`, chief, { roles: ['request', 'delete'], ratingCap: 'PG' });
  assert.equal((await call('DELETE', `/api/library/${r}`, cal)).statusCode, 404, 'not one they may see');
  assert.equal((await call('DELETE', `/api/library/${g}`, cal)).statusCode, 204);
  assert.equal((await call('DELETE', `/api/users/${calId}`, cal)).statusCode, 403, 'the role removes titles, nothing else');
  assert.equal((await call('DELETE', `/api/library/${r}`, chief)).statusCode, 204);
});
