// The ways into an account that are not a browser session: an API key, a calendar link, an OpenSubsonic app password
// and a phone paired from another app. Each must end when the person says "sign me out everywhere" or changes a
// password, and a paired phone must end with the app that paired it.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword, signOutExpiredDevices } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
before(async () => { if (url) { ({ db, drop } = await testDb('credentials_end')); app = buildApp({ db }); } });
after(async () => { if (url) { await app.close(); await drop(); } });

type Headers = Record<string, string>;
const call = (method: 'GET' | 'POST' | 'DELETE', u: string, headers: Headers = {}, payload?: object) =>
  app.inject({ method, url: u, headers, ...(payload ? { payload } : {}) } as InjectOptions);
const signIn = async (who: string, password = 'a password'): Promise<Headers> =>
  ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password } })).headers['set-cookie']).split(';')[0]! });
const bearer = (t: { accessToken: string }): Headers => ({ authorization: `Bearer ${t.accessToken}` });
/** A phone signed in from a pairing code that `by` (a browser or an app) made. */
const pair = async (by: Headers, clientDeviceId: string) => {
  const made = await call('POST', '/api/music/mobile/pair', by, {});
  assert.equal(made.statusCode, 201, made.body);
  const got = await call('POST', '/api/auth/mobile/pair/redeem', {}, { code: made.json().code, clientDeviceId, deviceName: clientDeviceId, platform: 'ios' });
  assert.equal(got.statusCode, 200, got.body);
  return got.json() as { accessToken: string; refreshToken: string; deviceId: string };
};
const ok = async (h: Headers) => (await call('GET', '/api/me', h)).statusCode;

test('an API key, a calendar link and an app password end with a password change and a sign-out everywhere', { skip }, async () => {
  const pw = await hashPassword('a password');
  const { rows: [amy] } = await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ('amy', $1, '{admin}') returning id`, [pw]);
  await db.query(`insert into app_user (username, password_hash, roles, parent_id) values ('kid', $1, '{request}', $2)`, [pw, amy!.id]);
  await db.query(`insert into app_user (username, password_hash, roles) values ('bob', $1, '{request}')`, [pw]);
  const make = async (who: Headers) => ({
    key: (await call('POST', '/api/me/api-key', who)).json().apiKey as string,
    feed: (await call('POST', '/api/calendar/subscribe-key', who)).json().feeds.all as string,
    rest: (await call('POST', '/api/me/subsonic-credentials', who, {})).json().password as string,
  });
  const works = async (c: { key: string; feed: string; rest: string }, name: string) => [
    await ok({ 'x-api-key': c.key }),
    (await call('GET', c.feed)).statusCode,
    (await call('GET', `/rest/ping.view?u=${name}&p=${encodeURIComponent(c.rest)}&v=1.16.1&c=test&f=json`)).json()['subsonic-response'].status,
  ];
  let [amyCookie, kidCookie, bobCookie] = [await signIn('amy'), await signIn('kid'), await signIn('bob')];
  let [mine, kids, bobs] = [await make(amyCookie), await make(kidCookie), await make(bobCookie)];
  assert.deepEqual(await works(mine, 'amy'), [200, 200, 'ok']);
  assert.deepEqual(await works(kids, 'kid'), [200, 200, 'ok']);

  // A password change: the browser that changed it stays; everything else of the account and its profiles ends.
  assert.equal((await call('POST', '/api/me/password', amyCookie, { current: 'a password', password: 'another password 1' })).statusCode, 200);
  assert.equal(await ok(amyCookie), 200);
  assert.deepEqual(await works(mine, 'amy'), [401, 401, 'failed']);
  assert.deepEqual(await works(kids, 'kid'), [401, 401, 'failed'], 'a profile under the account too');
  assert.deepEqual(await works(bobs, 'bob'), [200, 200, 'ok'], 'nobody else is touched');

  // An admin signing someone out everywhere ends theirs.
  assert.equal((await call('POST', `/api/users/${(await db.query(`select id from app_user where username = 'bob'`)).rows[0].id}/sign-out`, amyCookie)).statusCode, 200);
  assert.deepEqual(await works(bobs, 'bob'), [401, 401, 'failed']);
  assert.equal(await ok(bobCookie), 401);

  // Made again from a browser, they work again; an admin setting someone's password ends theirs, not the admin's.
  mine = await make(amyCookie);
  bobCookie = await signIn('bob');
  bobs = await make(bobCookie);
  kidCookie = await signIn('kid');
  kids = await make(kidCookie);
  const idOf = async (name: string) => (await db.query(`select id from app_user where username = $1`, [name])).rows[0].id as string;
  const patch = (id: string, body: object) => app.inject({ method: 'PATCH', url: `/api/users/${id}`, headers: amyCookie, payload: body });
  assert.equal((await patch(await idOf('bob'), { password: 'a new password for bob' })).statusCode, 200);
  assert.deepEqual(await works(bobs, 'bob'), [401, 401, 'failed']);
  assert.deepEqual(await works(mine, 'amy'), [200, 200, 'ok']);
  // Signing a profile out everywhere ends the profile's, and leaves the account's.
  assert.equal((await call('POST', `/api/users/${await idOf('kid')}/sign-out`, amyCookie)).statusCode, 200);
  assert.deepEqual(await works(kids, 'kid'), [401, 401, 'failed']);
  assert.deepEqual(await works(mine, 'amy'), [200, 200, 'ok']);
});

test('a phone paired from an app ends with that app, however the app ends', { skip }, async () => {
  const amy = await signIn('amy', 'another password 1');
  // Removed on the Devices page: the chain below it goes too; a phone paired from the browser is its own.
  const own = await pair(amy, 'own-phone');
  const first = await pair(amy, 'first-phone');
  const second = await pair(bearer(first), 'second-phone');
  const third = await pair(bearer(second), 'third-phone');
  assert.deepEqual([await ok(bearer(second)), await ok(bearer(third))], [200, 200]);
  assert.equal((await call('DELETE', `/api/devices/${first.deviceId}`, amy)).statusCode, 200);
  assert.deepEqual([await ok(bearer(first)), await ok(bearer(second)), await ok(bearer(third)), await ok(bearer(own))], [401, 401, 401, 200]);
  assert.equal((await call('POST', '/api/auth/mobile/refresh', {}, { refreshToken: third.refreshToken })).statusCode, 401, 'nor can it get a new token');

  // A replayed refresh token (someone else holds the tokens): the device, what it paired, and the person's stream addresses.
  const child = await pair(bearer(own), 'child-phone');
  const fresh = (await call('POST', '/api/auth/mobile/refresh', {}, { refreshToken: own.refreshToken })).json() as { accessToken: string };
  assert.equal(await ok(bearer(fresh)), 200);
  const before = (await db.query<{ at: Date | null }>(`select links_reset_at as at from app_user where username = 'amy'`)).rows[0]!.at;
  assert.equal((await call('POST', '/api/auth/mobile/refresh', {}, { refreshToken: own.refreshToken })).statusCode, 401);
  assert.deepEqual([await ok(bearer(fresh)), await ok(bearer(child))], [401, 401]);
  const reset = (await db.query<{ at: Date | null }>(`select links_reset_at as at from app_user where username = 'amy'`)).rows[0]!.at;
  assert.ok(reset && (!before || reset > before), 'stream addresses made for the person end');

  // An app signing out ends its own device, and only that.
  const [a, b] = [await pair(amy, 'phone-a'), await pair(amy, 'phone-b')];
  const paired = await pair(bearer(a), 'phone-a-child');
  assert.equal((await call('POST', '/api/auth/logout', bearer(a))).statusCode, 200);
  assert.deepEqual([await ok(bearer(a)), await ok(bearer(paired)), await ok(bearer(b)), await ok(amy)], [401, 401, 200, 200]);
  const log = (await db.query<{ kind: string }>(`select kind from auth_event where device = 'phone-a' order by id`)).rows.map((e) => e.kind);
  assert.equal(log.at(-1), 'sign-out');

  assert.equal((await call('POST', '/api/auth/mobile/refresh', {}, { refreshToken: paired.refreshToken })).statusCode, 401);
  assert.equal((await call('POST', '/api/auth/logout', bearer(a))).statusCode, 401, 'a token that is no longer good is told so');

  // A code made by an app that has since ended pairs nothing, however the app ended.
  const redeem = (code: string, clientDeviceId: string) => call('POST', '/api/auth/mobile/pair/redeem', {}, { code, clientDeviceId, deviceName: clientDeviceId, platform: 'ios' });
  const codeFrom = async (t: { accessToken: string }) => (await call('POST', '/api/music/mobile/pair', bearer(t), {})).json().code as string;
  let code = await codeFrom(b);
  assert.equal((await call('DELETE', `/api/devices/${b.deviceId}`, amy)).statusCode, 200);
  assert.equal((await redeem(code, 'late')).statusCode, 401, 'removed on the Devices page');
  const c = await pair(amy, 'phone-c');
  const c2 = (await call('POST', '/api/auth/mobile/refresh', {}, { refreshToken: c.refreshToken })).json() as { accessToken: string };
  code = await codeFrom(c2);
  assert.equal((await call('POST', '/api/auth/mobile/refresh', {}, { refreshToken: c.refreshToken })).statusCode, 401);
  assert.equal((await redeem(code, 'late-2')).statusCode, 401, 'ended by a replayed refresh token');
  // The replay again, now that nothing is left to end, does not reset the person's stream addresses a second time.
  const at = async () => (await db.query<{ at: Date }>(`select links_reset_at as at from app_user where username = 'amy'`)).rows[0]!.at.getTime();
  const was = await at();
  assert.equal((await call('POST', '/api/auth/mobile/refresh', {}, { refreshToken: c.refreshToken })).statusCode, 401);
  assert.equal(await at(), was);

  // An app cannot pair itself again to shed the app it came from: the same device signing in from its own code is refused.
  const d = await pair(amy, 'phone-d');
  const dChild = await pair(bearer(d), 'phone-d-child');
  assert.equal((await redeem(await codeFrom(dChild), 'phone-d-child')).statusCode, 401);
  assert.equal(await ok(bearer(dChild)), 200, 'and it is left as it was');
  const again = await pair(bearer(dChild), 'phone-d-grandchild');
  // An app whose sign-in runs out (deleted without signing out) is signed out for good, with what it paired.
  await db.query(`update mobile_device set refresh_expires_at = now() - interval '1 minute' where id = $1`, [d.deviceId]);
  assert.deepEqual([await ok(bearer(dChild)), await ok(bearer(again))], [200, 200], 'until the daily sweep');
  await signOutExpiredDevices(db);
  assert.deepEqual([await ok(bearer(dChild)), await ok(bearer(again))], [401, 401]);

  // A device row removed outright (its profile deleted) takes what it paired with it.
  const e = await pair(amy, 'phone-e');
  const eChild = await pair(bearer(e), 'phone-e-child');
  const unused = await codeFrom(e);
  await db.query(`delete from mobile_device where id = $1`, [e.deviceId]);
  assert.equal(await ok(bearer(eChild)), 401);
  assert.equal((await redeem(unused, 'late-3')).statusCode, 401);
});
