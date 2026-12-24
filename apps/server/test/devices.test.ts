// Devices (browsers and apps), signing them out, ending someone's playback with a message, and the sign-in log.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { describeAgent, hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
let pw: string;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('devices'));
  app = buildApp({ db });
  pw = await hashPassword('a password');
});
after(async () => { if (url) { await app.close(); await drop(); } });

type Headers = Record<string, string>;
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', u: string, headers: Headers, payload?: object) =>
  app.inject({ method, url: u, headers, ...(payload ? { payload } : {}) } as InjectOptions);
const cookieOf = (res: { headers: Record<string, unknown> }): Headers => ({ cookie: [res.headers['set-cookie']].flat().map(String).find((c) => c.startsWith('muse_session='))!.split(';')[0]! });
const login = async (who: string, agent = CHROME) => cookieOf(await call('POST', '/api/auth/login', { 'user-agent': agent }, { username: who, password: 'a password' }));
const person = async (name: string, roles = '{request}') =>
  (await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ($1, $2, $3) returning id`, [name, pw, roles])).rows[0]!.id;
type Device = { id: string; kind: string; name: string; username: string; current: boolean; userId: string };
const devices = async (h: Headers, all = false) => (await call('GET', `/api/devices${all ? '?all=true' : ''}`, h)).json() as Device[];

test('a browser is named from what it says it is', () => {
  assert.deepEqual([describeAgent(CHROME), describeAgent(SAFARI), describeAgent('curl/8'), describeAgent(null)], ['Chrome on Mac', 'Safari on iPhone', 'Browser', 'Browser']);
});

test('people see and sign out their own devices; a holder their profiles’; an admin everyone’s', { skip }, async () => {
  const amyId = await person('amy');
  await person('bob');
  await person('root', '{admin}');
  await db.query(`insert into work (kind, title, added_at) values ('movie', 'Signed', now())`);
  const laptop = await login('amy');
  const phone = await login('amy', SAFARI);
  const bob = await login('bob');
  const root = await login('root');
  await db.query(
    `insert into mobile_device (user_id, owner_key, client_device_id, device_name, platform, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at)
     values ($1::uuid, $1::text, 'tv-1', 'Living room TV', 'ios', encode(sha256('tv-token'), 'hex'), encode(sha256('muse_mr_tv-refresh-token-long-enough-to-pass'), 'hex'), now() + interval '1 hour', now() + interval '30 days')`, [amyId]);
  const tv = { authorization: 'Bearer tv-token' };

  const mine = await devices(laptop);
  assert.deepEqual(mine.map((d) => [d.kind, d.name, d.current]).sort(), [['app', 'Living room TV', false], ['browser', 'Chrome on Mac', true], ['browser', 'Safari on iPhone', false]]);
  assert.equal((await devices(tv)).find((d) => d.current)!.name, 'Living room TV', 'an app knows which one it is');
  assert.ok(!JSON.stringify(mine).match(/token|hash/i), 'no tokens in the list');
  assert.deepEqual((await devices(bob)).map((d) => d.username), ['bob'], 'not other people’s');
  assert.deepEqual((await devices(bob, true)).map((d) => d.username), ['bob'], '?all is for admins');
  assert.equal((await devices(root, true)).length, 5);
  assert.equal((await devices(root)).length, 1);
  assert.equal((await call('GET', '/api/devices', {})).statusCode, 401);

  // Rename.
  const phoneId = mine.find((d) => d.name === 'Safari on iPhone')!.id;
  const tvId = mine.find((d) => d.kind === 'app')!.id;
  assert.equal((await call('PATCH', `/api/devices/${phoneId}`, laptop, { name: '  Amy’s phone ' })).statusCode, 200);
  assert.equal((await call('PATCH', `/api/devices/${tvId}`, laptop, { name: 'Den TV' })).statusCode, 200);
  assert.deepEqual((await devices(laptop)).map((d) => d.name).sort(), ['Amy’s phone', 'Chrome on Mac', 'Den TV']);
  assert.equal((await call('PATCH', `/api/devices/${phoneId}`, laptop, { name: '   ' })).statusCode, 400);
  assert.equal((await call('PATCH', `/api/devices/${phoneId}`, laptop, { name: 'a\u0000b' })).statusCode, 400, 'no control characters');
  // Someone else cannot rename or sign out a device, or learn that it exists.
  assert.equal((await call('PATCH', `/api/devices/${phoneId}`, bob, { name: 'Mine now' })).statusCode, 404);
  assert.equal((await call('DELETE', `/api/devices/${phoneId}`, bob)).statusCode, 404);
  assert.equal((await call('DELETE', `/api/devices/${tvId}`, bob)).statusCode, 404);
  assert.equal((await call('GET', '/api/me', phone)).statusCode, 200);

  // Sign a browser and an app out: each must sign in again. What the signed-out device could have kept goes too:
  // a pairing code it made for another app, and stream links it was given.
  const code = (await call('POST', '/api/music/mobile/pair', phone, {})).json().code as string;
  const fileId = (await db.query(`insert into file (work_id, path, size) values ((select id from work limit 1), '/m/Signed.mkv', 1) returning id`)).rows[0]?.id as string;
  const link = (await call('POST', `/api/video/files/${fileId}/stream-url`, phone)).json().url as string;
  assert.ok(code && link);
  assert.equal((await call('DELETE', `/api/devices/${phoneId}`, laptop)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', phone)).statusCode, 401);
  assert.equal((await call('POST', '/api/auth/mobile/pair/redeem', {}, { code, clientDeviceId: 'sneaky', deviceName: 'Sneaky', platform: 'ios' })).statusCode, 401, 'its pairing code is gone');
  assert.equal((await call('GET', link, {})).statusCode, 403, 'its stream links are dead');
  assert.equal((await call('DELETE', `/api/devices/${tvId}`, laptop)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', tv)).statusCode, 401);
  assert.equal((await call('POST', '/api/auth/mobile/refresh', {}, { refreshToken: 'muse_mr_tv-refresh-token-long-enough-to-pass' })).statusCode, 401, 'a signed-out app cannot refresh its way back');
  assert.equal((await call('DELETE', `/api/devices/${tvId}`, laptop)).statusCode, 404, 'already signed out');
  assert.deepEqual((await devices(laptop)).map((d) => d.name), ['Chrome on Mac']);

  // A managed profile's devices: the holder sees and signs them out; the profile sees only its own.
  const kidId = (await call('POST', '/api/profiles', laptop, { name: 'Kid' })).json().id as string;
  const amy2 = await login('amy');
  const kid = cookieOf(await call('POST', `/api/profiles/${kidId}/switch`, amy2));
  assert.deepEqual((await devices(kid)).map((d) => d.username), ['Kid']);
  const household = await devices(laptop);
  assert.deepEqual(household.map((d) => d.username).sort(), ['Kid', 'amy']);
  assert.equal((await call('DELETE', `/api/devices/${household.find((d) => d.username === 'amy')!.id}`, kid)).statusCode, 404, 'a profile cannot sign its account out');
  assert.equal((await call('PATCH', `/api/devices/${household.find((d) => d.username === 'amy')!.id}`, kid, { name: 'Kid was here' })).statusCode, 404);
  assert.deepEqual((await devices(kid, true)).map((d) => d.username), ['Kid']);
  assert.equal((await call('DELETE', `/api/devices/${household.find((d) => d.username === 'Kid')!.id}`, laptop)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', kid)).statusCode, 401);

  // An admin signs out one of anyone's devices, or a person everywhere.
  const bobDevice = (await devices(root, true)).find((d) => d.username === 'bob')!;
  assert.equal((await call('DELETE', `/api/devices/${bobDevice.id}`, root)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', bob)).statusCode, 401);
  const amy3 = await login('amy');
  assert.equal((await call('POST', `/api/users/${amyId}/sign-out`, amy3)).statusCode, 403);
  assert.equal((await call('POST', `/api/users/${amyId}/sign-out`, root)).statusCode, 200);
  assert.deepEqual([(await call('GET', '/api/me', laptop)).statusCode, (await call('GET', '/api/me', amy3)).statusCode], [401, 401]);
  assert.equal((await call('POST', '/api/users/7b1f4b0e-0000-4000-8000-000000000000/sign-out', root)).statusCode, 404);
  const rootId = (await call('GET', '/api/me', root)).json().id as string;
  const root2 = await login('root');
  assert.equal((await call('POST', `/api/users/${rootId}/sign-out`, root)).statusCode, 200);
  assert.deepEqual([(await call('GET', '/api/me', root)).statusCode, (await call('GET', '/api/me', root2)).statusCode], [200, 401], 'signing yourself out everywhere keeps this browser');

  // The sign-in log: admins only; sign-ins, a failed one, sign-outs; nothing secret in it.
  await call('POST', '/api/auth/login', { 'user-agent': CHROME }, { username: 'amy', password: 'not the password' });
  await call('POST', '/api/auth/login', { 'user-agent': CHROME }, { username: 'hunter2-typed-in-the-wrong-box', password: 'x' });
  await call('POST', '/api/auth/logout', await login('bob'));
  assert.equal((await call('GET', '/api/activity/sign-ins', await login('bob'))).statusCode, 403);
  const log = (await call('GET', '/api/activity/sign-ins', root)).json() as { kind: string; username: string | null; device: string | null }[];
  const kinds = (who: string | null) => log.filter((e) => e.username === who).map((e) => e.kind);
  assert.ok(kinds('amy').includes('sign-in') && kinds('amy').includes('sign-in-failed') && kinds('amy').includes('signed-out'));
  assert.ok(kinds('bob').includes('sign-out'));
  assert.deepEqual(kinds(null), ['sign-in-failed'], 'a failed sign-in for no known account is logged without the name that was typed');
  assert.ok(!JSON.stringify(log).includes('hunter2'));
  assert.equal(log.find((e) => e.kind === 'sign-in')!.device, 'Chrome on Mac');
  // Anyone can cause failed sign-ins, so only so many a minute are written down.
  await db.query(`insert into auth_event (kind) select 'sign-in-failed' from generate_series(1, 30)`);
  const before = (await db.query(`select count(*)::int as n from auth_event`)).rows[0].n;
  await call('POST', '/api/auth/login', { 'user-agent': CHROME }, { username: 'amy', password: 'nope' });
  assert.equal((await db.query(`select count(*)::int as n from auth_event`)).rows[0].n, before);
  assert.equal((await call('GET', `/api/activity/sign-ins?userId=${amyId}&limit=2`, root)).json().length, 2);
});

test('an admin ends someone’s playback with a message the viewer’s player receives', { skip }, async () => {
  const viewerId = await person('viewer');
  await person('other');
  await person('chief', '{admin}');
  const viewer = await login('viewer');
  const other = await login('other');
  const chief = await login('chief');
  const work = (await db.query(`insert into work (kind, title, added_at) values ('movie', 'Film', now()) returning id`)).rows[0].id;
  const fileId = (await db.query(`insert into file (work_id, path, size, duration_ms) values ($1, '/m/Film.mkv', 1, 600000) returning id`, [work])).rows[0].id as string;
  const session = (await call('POST', '/api/playback/sessions', viewer, { fileId, device: { id: 'tv', name: 'TV' } })).json();

  assert.deepEqual((await call('GET', '/api/playback/sessions?all=true', chief)).json().map((s: { userId: string; device: { name: string } }) => [s.userId, s.device.name]), [[viewerId, 'TV']], 'who is playing on which device');
  assert.equal((await call('POST', `/api/playback/sessions/${session.id}/stop`, other, { message: 'Go to bed' })).statusCode, 404, 'not someone else’s');
  const ended = await call('POST', `/api/playback/sessions/${session.id}/stop`, chief, { message: ' The server is restarting for an update. ' });
  assert.deepEqual([ended.statusCode, ended.json().endMessage], [200, 'The server is restarting for an update.']);
  const next = await call('POST', `/api/playback/sessions/${session.id}/progress`, viewer, { positionMs: 5000 });
  assert.deepEqual([next.statusCode, next.json().code, next.json().error], [409, 'session-ended', 'The server is restarting for an update.']);
  assert.equal((await call('POST', `/api/playback/sessions/${session.id}/heartbeat`, viewer)).statusCode, 409);
  assert.equal((await call('GET', `/api/playback/sessions/${session.id}`, other)).statusCode, 404, 'the message is for the viewer only');

  // Signing someone out everywhere ends what they are playing.
  const playing = (await call('POST', '/api/playback/sessions', viewer, { fileId, device: { id: 'tv' } })).json();
  assert.equal((await call('POST', `/api/playback/sessions/${playing.id}/stop`, chief, { message: 'a\u0000b' })).statusCode, 400);
  assert.equal((await call('POST', `/api/users/${viewerId}/sign-out`, chief)).statusCode, 200);
  assert.equal((await call('GET', '/api/playback/sessions?all=true', chief)).json().length, 0);
  const viewer2 = await login('viewer');

  // Stopping your own session carries no message, even if one is sent.
  const own = (await call('POST', '/api/playback/sessions', viewer2, { fileId, device: { id: 'tv' } })).json();
  assert.equal((await call('POST', `/api/playback/sessions/${own.id}/stop`, viewer2, { message: 'x' })).json().endMessage, null);
  assert.equal((await call('POST', `/api/playback/sessions/${own.id}/progress`, viewer2, { positionMs: 1 })).json().error, 'This playback session has ended. Start a new one.');
});
