// Signing in a TV by a short code: the device asks, a signed-in person approves, the device collects its token once.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { createAuthRateLimiter, hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
before(async () => { if (url) { ({ db, drop } = await testDb('device_sign_in')); app = buildApp({ db }); } });
after(async () => { if (url) { await app.close(); await drop(); } });

type Headers = Record<string, string>;
const on = (a: FastifyInstance) => (method: 'GET' | 'POST' | 'DELETE', u: string, headers: Headers = {}, payload?: object) => a.inject({ method, url: u, headers, ...(payload ? { payload } : {}) } as InjectOptions);
const TV = { clientDeviceId: 'tv-1', deviceName: 'Living room TV', platform: 'tvos', appVersion: '1.0' };
const signIn = async (a: FastifyInstance, who: string): Promise<Headers> =>
  ({ cookie: String((await a.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });

test('a TV signs in by code: asked for, approved by a signed-in person, collected once', { skip }, async () => {
  const call = on(app);
  assert.equal((await call('POST', '/api/v1/auth/device/start', {}, TV)).statusCode, 409, 'a server with no accounts has nobody to approve');
  const pw = await hashPassword('a password');
  for (const name of ['amy', 'bob']) await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, '{request}')`, [name, pw]);
  const [amy, bob] = [await signIn(app, 'amy'), await signIn(app, 'bob')];

  assert.equal((await call('POST', '/api/v1/auth/device/start', {}, { ...TV, platform: 'toaster' })).statusCode, 400);
  for (const deviceName of ['   ', '\u200b\u202e', 'TV\u0007']) assert.equal((await call('POST', '/api/v1/auth/device/start', {}, { ...TV, deviceName })).statusCode, 400, 'a name with nothing to read is refused');
  const sly = (await call('POST', '/api/v1/auth/device/start', {}, { ...TV, clientDeviceId: 'sly', deviceName: 'Kitchen\u202e TV\u200b' })).json() as { userCode: string };
  const started = await call('POST', '/api/v1/auth/device/start', {}, TV);
  assert.equal(started.statusCode, 201);
  const { userCode, deviceCode, approvePath, pollSeconds, expiresAt } = started.json() as { userCode: string; deviceCode: string; approvePath: string; pollSeconds: number; expiresAt: string };
  assert.match(userCode, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.ok(approvePath.endsWith(userCode) && pollSeconds > 0);
  const minutes = (new Date(expiresAt).getTime() - Date.now()) / 60_000;
  assert.ok(minutes > 9 && minutes <= 10, 'codes last ten minutes');
  const stored = JSON.stringify((await db.query(`select * from device_sign_in`)).rows);
  assert.ok(!stored.includes(deviceCode) && !stored.includes(userCode.replace('-', '')), 'neither code is kept as it is');

  const poll = (code = deviceCode) => call('POST', '/api/v1/auth/device/poll', {}, { deviceCode: code });
  assert.deepEqual([(await poll()).statusCode, (await poll()).json().status], [202, 'pending']);
  assert.equal((await poll(`muse_dc_${userCode}-padding-to-length`)).statusCode, 410, 'the code on screen collects nothing');

  // Only a signed-in person can look a code up or decide it, and they are shown the device first.
  assert.equal((await call('POST', '/api/devices/sign-in/check', {}, { userCode })).statusCode, 401);
  assert.equal((await call('POST', '/api/devices/sign-in/approve', {}, { userCode })).statusCode, 401);
  assert.equal((await call('POST', '/api/devices/sign-in/check', bob, { userCode: 'AAAA-AAAA' })).statusCode, 404);
  const seen = (await call('POST', '/api/devices/sign-in/check', amy, { userCode: userCode.toLowerCase().replace('-', ' ') })).json();
  assert.deepEqual([seen.deviceName, seen.platform], ['Living room TV', 'tvos'], 'typed in any case, with or without the dash');
  assert.equal((await poll()).statusCode, 202, 'looking is not approving');
  assert.equal((await call('POST', '/api/devices/sign-in/check', amy, { userCode: sly.userCode })).json().deviceName, 'Kitchen TV', 'nothing invisible or direction-changing reaches the person approving');
  assert.equal((await call('POST', '/api/devices/sign-in/approve', amy, { userCode })).statusCode, 200);
  assert.equal((await call('POST', '/api/devices/sign-in/approve', bob, { userCode })).statusCode, 404, 'a code is decided once');

  const got = await poll();
  assert.equal(got.statusCode, 200);
  const token = got.json() as { status: string; deviceId: string; accessToken: string; refreshToken: string; user: { username: string } };
  assert.deepEqual([token.status, token.user.username], ['approved', 'amy']);
  assert.equal((await poll()).statusCode, 410, 'the token is handed over once');
  assert.equal((await call('POST', '/api/devices/sign-in/refuse', amy, { userCode })).statusCode, 404, 'and cannot be taken back once collected: sign the device out instead');
  assert.ok(!JSON.stringify((await db.query(`select * from mobile_device`)).rows).includes(token.accessToken), 'tokens are kept hashed');

  // The token is the device's own: it acts as amy, shows on her Devices page, refreshes, and ends when signed out there.
  const tv = { authorization: `Bearer ${token.accessToken}` };
  assert.equal((await call('GET', '/api/v1/me', tv)).json().username, 'amy');
  // Only a browser session approves: not a device's own token, and not an API key.
  const second = (await call('POST', '/api/auth/device/start', {}, { ...TV, clientDeviceId: 'tv-2' })).json() as { userCode: string; deviceCode: string };
  assert.equal((await call('POST', '/api/devices/sign-in/approve', tv, { userCode: second.userCode })).statusCode, 403, 'a device cannot sign another in');
  let key = (await call('POST', '/api/me/api-key', amy)).json().apiKey as string;
  assert.ok(key);
  assert.equal((await call('POST', '/api/devices/sign-in/approve', { 'x-api-key': key }, { userCode: second.userCode })).statusCode, 403, 'nor can an API key');
  assert.equal((await call('POST', '/api/devices/sign-in/check', { 'x-api-key': key, ...amy }, { userCode: second.userCode })).statusCode, 403, 'even with a cookie beside it');
  assert.equal((await poll(second.deviceCode)).statusCode, 202);
  // Nor can a key make something that outlives it: a pairing code for a phone. (A signed-in app may pair another.)
  assert.equal((await call('POST', '/api/music/mobile/pair', { 'x-api-key': key }, {})).statusCode, 403);
  assert.equal((await call('POST', '/api/music/mobile/pair', amy, {})).statusCode, 201);
  const listed = (await call('GET', '/api/devices', amy)).json() as { id: string; kind: string; name: string; platform: string | null }[];
  assert.deepEqual(listed.filter((d) => d.kind === 'app').map((d) => [d.id, d.name, d.platform]), [[token.deviceId, 'Living room TV', 'tvos']]);
  assert.ok(!(await call('GET', '/api/devices', bob)).json().some((d: { id: string }) => d.id === token.deviceId));
  const fresh = await call('POST', '/api/v1/auth/mobile/refresh', {}, { refreshToken: token.refreshToken });
  assert.equal(fresh.statusCode, 200, fresh.body);
  assert.equal((await call('GET', '/api/me', tv)).statusCode, 401, 'refreshing replaces the old token');
  const tv2 = { authorization: `Bearer ${fresh.json().accessToken}` };
  assert.equal((await call('GET', '/api/me', tv2)).json().username, 'amy');
  assert.equal((await call('DELETE', `/api/devices/${token.deviceId}`, bob)).statusCode, 404, 'not someone else’s to sign out');
  assert.equal((await call('DELETE', `/api/devices/${token.deviceId}`, amy)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', tv2)).statusCode, 401, 'signed out on the Devices page');
  const log = (await db.query<{ kind: string; device: string }>(`select kind, device from auth_event where device = 'Living room TV' order by id`)).rows.map((e) => e.kind);
  assert.deepEqual(log, ['sign-in', 'signed-out']);
  // A first password has no current one to prove who asks: not with a key, only from the person's browser.
  const { rows: [was] } = await db.query<{ hash: string }>(`select password_hash as hash from app_user where username = 'amy'`);
  await db.query(`update app_user set password_hash = null where username = 'amy'`);
  assert.equal((await call('POST', '/api/me/password', { 'x-api-key': key }, { password: 'a-first-password-1' })).statusCode, 403);
  assert.equal((await call('POST', '/api/me/password', amy, { password: 'a-first-password-1' })).statusCode, 200);
  // A password set or changed ends the keys made before it; a new one is made from the browser.
  assert.equal((await call('GET', '/api/me', { 'x-api-key': key })).statusCode, 401);
  key = (await call('POST', '/api/me/api-key', amy)).json().apiKey as string;
  assert.equal((await call('GET', '/api/me', { 'x-api-key': key })).statusCode, 200);
  // Nor can a key add another way in as the person: a linked Plex or Jellyfin account, a Plex Home switch (which
  // hands back a browser session), a second key, an app password for /rest or a calendar link.
  for (const [path, body] of [['/api/me/plex', undefined], ['/api/me/plex/1', undefined], ['/api/me/jellyfin', { username: 'amy', password: 'x' }],
    ['/api/me/plex-home/1', {}], ['/api/me/api-key', undefined], ['/api/me/subsonic-credentials', {}], ['/api/calendar/subscribe-key', undefined]] as const) {
    const refused = await call('POST', path, { 'x-api-key': key }, body);
    assert.equal(refused.statusCode, 403, `${path} ${refused.body}`);
    assert.match(refused.json().error, /in a browser/);
  }
  assert.equal((await call('GET', '/api/me', { 'x-api-key': key })).statusCode, 200, 'and the key was not replaced');
  assert.equal((await call('POST', '/api/calendar/subscribe-key', amy)).statusCode, 200, 'the person themself still can');
  // A key can end itself, and the person can end it from their browser.
  assert.equal((await call('DELETE', '/api/me/api-key', { 'x-api-key': key })).statusCode, 200);
  assert.equal((await call('GET', '/api/me', { 'x-api-key': key })).statusCode, 401);
  const secondKey = (await call('POST', '/api/me/api-key', amy)).json().apiKey as string;
  assert.equal((await call('GET', '/api/me', { 'x-api-key': secondKey })).statusCode, 200);
  assert.equal((await call('DELETE', '/api/me/api-key', amy)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', { 'x-api-key': secondKey })).statusCode, 401);
  assert.equal((await call('GET', '/api/me', { 'x-api-key': key })).statusCode, 401);
  // Signing out ends the stream addresses signed for the person (they are tied to this time, video.ts).
  const reset = async () => (await db.query(`select links_reset_at from app_user where username = 'amy'`)).rows[0].links_reset_at as Date | null;
  const before = await reset();
  const again = await call('POST', '/api/auth/login', {}, { username: 'amy', password: 'a-first-password-1' });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal((await call('POST', '/api/auth/logout', { cookie: String(again.headers['set-cookie']).split(';')[0]! })).statusCode, 200);
  assert.ok((await reset()) && (await reset())?.getTime() !== before?.getTime());
  await db.query(`update app_user set password_hash = $1 where username = 'amy'`, [was!.hash]); // as the tests below expect
});

test('a refused, expired or abandoned code signs nothing in', { skip }, async () => {
  const a = buildApp({ db }); // its own limits
  const call = on(a);
  const amy = await signIn(a, 'amy');
  const start = async (id: string) => (await call('POST', '/api/auth/device/start', {}, { ...TV, clientDeviceId: id })).json() as { userCode: string; deviceCode: string };
  const poll = (deviceCode: string) => call('POST', '/api/auth/device/poll', {}, { deviceCode });

  const refused = await start('tv-refused');
  assert.equal((await call('POST', '/api/devices/sign-in/refuse', amy, { userCode: refused.userCode })).statusCode, 200);
  assert.equal((await poll(refused.deviceCode)).statusCode, 410);
  assert.equal((await call('POST', '/api/devices/sign-in/approve', amy, { userCode: refused.userCode })).statusCode, 404, 'a refusal stands');

  const late = await start('tv-late');
  await db.query(`update device_sign_in set expires_at = now() - interval '1 second' where client_device_id = 'tv-late'`);
  assert.equal((await call('POST', '/api/devices/sign-in/approve', amy, { userCode: late.userCode })).statusCode, 404);
  assert.equal((await poll(late.deviceCode)).statusCode, 410);

  // Approved by mistake: the same person can take it back until the device collects.
  const oops = await start('tv-oops');
  assert.equal((await call('POST', '/api/devices/sign-in/approve', amy, { userCode: oops.userCode })).statusCode, 200);
  assert.equal((await call('POST', '/api/devices/sign-in/refuse', await signIn(a, 'bob'), { userCode: oops.userCode })).statusCode, 404, 'not someone else’s approval to take back');
  assert.equal((await call('POST', '/api/devices/sign-in/refuse', amy, { userCode: oops.userCode })).statusCode, 200);
  assert.equal((await poll(oops.deviceCode)).statusCode, 410);

  // Approved but never collected: it expires like any other code.
  const stale = await start('tv-stale');
  assert.equal((await call('POST', '/api/devices/sign-in/approve', amy, { userCode: stale.userCode })).statusCode, 200);
  await db.query(`update device_sign_in set expires_at = now() - interval '1 second' where client_device_id = 'tv-stale'`);
  assert.equal((await poll(stale.deviceCode)).statusCode, 410);

  // The same device signing in again replaces its earlier token.
  const tokens: string[] = [];
  for (let i = 0; i < 2; i++) {
    const again = await start('tv-again');
    assert.equal((await call('POST', '/api/devices/sign-in/approve', amy, { userCode: again.userCode })).statusCode, 200);
    tokens.push((await poll(again.deviceCode)).json().accessToken);
  }
  assert.deepEqual([(await call('GET', '/api/me', { authorization: `Bearer ${tokens[0]}` })).statusCode, (await call('GET', '/api/me', { authorization: `Bearer ${tokens[1]}` })).statusCode], [401, 200]);

  // Approved, but the person signs out everywhere before the device collects: nothing is left to collect.
  const left = await start('tv-left');
  assert.equal((await call('POST', '/api/devices/sign-in/approve', amy, { userCode: left.userCode })).statusCode, 200);
  const root = (await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ('root', $1, '{admin}') returning id`, [await hashPassword('a password')])).rows[0]!.id;
  const amyId = (await db.query<{ id: string }>(`select id from app_user where username = 'amy'`)).rows[0]!.id;
  assert.equal((await call('POST', `/api/users/${amyId}/sign-out`, await signIn(a, 'root'))).statusCode, 200);
  assert.equal((await poll(left.deviceCode)).statusCode, 410);
  assert.equal((await db.query(`select 1 from mobile_device where client_device_id in ('tv-refused', 'tv-late', 'tv-left', 'tv-oops', 'tv-stale')`)).rowCount, 0);
  assert.ok(root);
  await a.close();
});

test('codes cannot be guessed or flooded', { skip }, async () => {
  const a = buildApp({ db });
  const call = on(a);
  const bob = await signIn(a, 'bob');
  const real = (await call('POST', '/api/auth/device/start', {}, { ...TV, clientDeviceId: 'tv-guess' })).json() as { userCode: string };
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/devices/sign-in/check', bob, { userCode: `ZZZZ-ZZZ${'23456789AB'[i]}` })).statusCode, 404);
  const blocked = await call('POST', '/api/devices/sign-in/approve', bob, { userCode: real.userCode });
  assert.deepEqual([blocked.statusCode, blocked.headers['retry-after']], [429, '900'], 'after ten wrong codes even the right one waits');
  assert.equal((await db.query(`select 1 from device_sign_in where client_device_id = 'tv-guess' and decided_at is not null`)).rowCount, 0);

  for (let i = 0; i < 9; i++) assert.equal((await call('POST', '/api/auth/device/start', {}, { ...TV, clientDeviceId: `tv-${i}` })).statusCode, 201);
  const waiting = (await db.query<{ id: string }>(`select client_device_id as id from device_sign_in where decided_at is null and expires_at > now() and address = '127.0.0.1' order by created_at`)).rows.map((r) => r.id);
  assert.deepEqual(waiting, ['tv-6', 'tv-7', 'tv-8'], 'one address keeps its newest three: codes left waiting cannot crowd out a real TV');
  assert.equal((await call('POST', '/api/auth/device/start', {}, { ...TV, clientDeviceId: 'tv-too-many' })).statusCode, 429, 'ten codes per address in ten minutes');
  // A forwarding header anyone can send does not move the count to another address...
  const from = { 'x-forwarded-for': '198.51.100.7', 'cf-ray': 'made-up', 'cf-connecting-ip': '198.51.100.8' };
  assert.equal((await call('POST', '/api/auth/device/start', from, { ...TV, clientDeviceId: 'tv-spoofed' })).statusCode, 429, 'a forwarding header from nobody in particular is not believed');
  // ...unless it comes from a reverse proxy the owner named.
  process.env.MUSE_TRUSTED_PROXIES = '127.0.0.1';
  try {
    assert.equal((await call('POST', '/api/auth/device/start', from, { ...TV, clientDeviceId: 'tv-proxied' })).statusCode, 201, 'the named proxy says who is asking');
    assert.equal((await db.query(`select address from device_sign_in where client_device_id = 'tv-proxied'`)).rows[0].address, '198.51.100.7');
  } finally { delete process.env.MUSE_TRUSTED_PROXIES; }
  // A limiter remembers a bounded number of keys however many made-up ones arrive, and a key over its limit stays over.
  const small = createAuthRateLimiter(2, 60_000);
  small.check('made-up-0', 1000); small.check('made-up-0', 1000);
  assert.equal(small.check('made-up-0', 1000).allowed, false);
  for (let i = 1; i < 25_000; i++) small.check(`made-up-${i}`, 1000);
  assert.deepEqual([small.check('made-up-24999', 1000).allowed, small.check('made-up-24999', 1000).allowed], [true, false]);
  assert.equal(small.check('made-up-0', 1000).allowed, true, 'the oldest keys were forgotten, not kept for ever');
  // Setup, once done, answers before any password is hashed; an invite that does not exist says nothing about names.
  assert.equal((await call('POST', '/api/auth/setup', {}, { username: 'x', password: 'long enough' })).statusCode, 409);
  assert.equal((await call('POST', '/api/auth/invite/not-a-real-invite', {}, { username: 'bob', password: 'long enough' })).statusCode, 410, 'not 409: bob exists, and that is not said');
  // Starting a sign-in (Plex, Jellyfin, single sign-on) is limited per address: 30 in ten minutes.
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await call('GET', '/api/auth/oidc/start', {})).statusCode;
  assert.equal(last, 429);
  await a.close();
});
