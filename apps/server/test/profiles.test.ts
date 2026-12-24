import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
let pw: string;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('profiles'));
  app = buildApp({ db });
  pw = await hashPassword('a password');
});
after(async () => { if (url) { await app.close(); await drop(); } });

type Headers = Record<string, string>;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', u: string, headers: Headers, payload?: object) =>
  app.inject({ method, url: u, headers, ...(payload ? { payload } : {}) } as InjectOptions);
const cookieOf = (res: { headers: Record<string, unknown> }): Headers => ({ cookie: [res.headers['set-cookie']].flat().map(String).find((c) => c.startsWith('muse_session='))!.split(';')[0]! });
const login = async (who: string, password = 'a password') => cookieOf(await call('POST', '/api/auth/login', {}, { username: who, password }));
const person = async (name: string, roles = '{request,create_issues}') =>
  (await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ($1, $2, $3) returning id`, [name, pw, roles])).rows[0]!.id;
const profile = async (holder: Headers, body: object) => (await call('POST', '/api/profiles', holder, body)).json().id as string;
const switchTo = (id: string, as: Headers, body?: object) => call('POST', `/api/profiles/${id}/switch`, as, body);
const sha = (t: string) => createHash('sha256').update(t).digest('hex');

test('a household adds profiles and switches between them; other households cannot see or enter', { skip }, async () => {
  const mumId = await person('mum');
  const bossId = await person('boss', '{admin}');
  await person('neighbour');
  const mum = await login('mum');
  const neighbour = await login('neighbour');

  assert.equal((await call('POST', '/api/profiles', mum, { name: 'Kid', ratingCap: 'XXX' })).statusCode, 400, 'only a known rating');
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'Kid', pin: '12' })).statusCode, 400, 'a PIN is 4 to 8 digits');
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'Kid', avatar: 'https://example.com/a.png' })).statusCode, 400, 'a picture is uploaded, not linked');
  const made = await call('POST', '/api/profiles', mum, { name: 'Kid', ratingCap: 'PG' });
  assert.equal(made.statusCode, 201);
  const kidId = made.json().id as string;
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'kid' })).statusCode, 409, 'names are unique, ignoring case');
  const row = (await db.query(`select roles, parent_id, password_hash, email, rating_cap from app_user where id = $1`, [kidId])).rows[0];
  assert.deepEqual(row, { roles: ['request', 'create_issues'], parent_id: mumId, password_hash: null, email: null, rating_cap: 'PG' });
  assert.deepEqual((await call('GET', '/api/profiles', mum)).json().map((p: { name: string; managed: boolean; hasPin: boolean; current: boolean }) => [p.name, p.managed, p.hasPin, p.current]),
    [['mum', false, false, true], ['Kid', true, false, false]]);
  assert.deepEqual((await call('GET', '/api/profiles', neighbour)).json().map((p: { name: string }) => p.name), ['neighbour'], 'another household sees only its own');

  // Another household cannot touch or enter it, and switching is not a way to become someone else.
  assert.equal((await switchTo(kidId, neighbour)).statusCode, 404);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, neighbour, { ratingCap: null })).statusCode, 404);
  assert.equal((await call('DELETE', `/api/profiles/${kidId}`, neighbour)).statusCode, 404);
  assert.equal((await switchTo(mumId, neighbour)).statusCode, 404);
  assert.equal((await switchTo(bossId, mum)).statusCode, 404);

  // Switching: the session becomes the profile's, and the old one ends.
  const kid = cookieOf(await switchTo(kidId, mum));
  assert.equal((await call('GET', '/api/me', mum)).statusCode, 401);
  const me = (await call('GET', '/api/me', kid)).json();
  assert.deepEqual([me.username, me.ratingCap, me.parentId], ['Kid', 'PG', mumId]);

  // What a managed profile cannot do.
  assert.equal((await call('POST', '/api/profiles', kid, { name: 'Another' })).statusCode, 403);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, kid, { ratingCap: null })).statusCode, 403, 'cannot lift its own limit');
  assert.equal((await call('PATCH', `/api/profiles/${mumId}`, kid, { pin: '1234' })).statusCode, 403, 'cannot set or remove the adult PIN');
  assert.equal((await call('DELETE', `/api/profiles/${kidId}`, kid)).statusCode, 403);
  assert.equal((await call('GET', '/api/users', kid)).statusCode, 403);
  // No sign-in of its own: no password, no linked account, no direct login.
  assert.equal((await call('POST', '/api/me/password', kid, { password: 'a new password' })).statusCode, 403);
  assert.equal((await call('POST', '/api/me/plex', kid)).statusCode, 403);
  assert.equal((await call('POST', '/api/me/plex/1', kid)).statusCode, 403);
  assert.equal((await call('POST', '/api/me/jellyfin', kid, { username: 'x', password: 'y' })).statusCode, 403);
  assert.equal((await call('POST', '/api/me/plex-home/1', kid)).statusCode, 403);
  assert.equal((await call('POST', '/api/auth/login', {}, { username: 'Kid', password: '' })).statusCode, 401);

  // Limits and watch state are the profile's own.
  const grown = (await db.query(`insert into work (kind, title, added_at, metadata) values ('movie', 'Grown-up Film', now(), '{"certification":"R"}') returning id`)).rows[0].id as string;
  const family = (await db.query(`insert into work (kind, title, added_at, metadata) values ('movie', 'Family Film', now(), '{"certification":"G"}') returning id`)).rows[0].id as string;
  const mum2 = await login('mum');
  assert.equal((await call('GET', `/api/works/${grown}`, kid)).statusCode, 404);
  assert.equal((await call('GET', `/api/works/${grown}`, mum2)).statusCode, 200);
  assert.equal((await call('PUT', `/api/works/${family}/watched`, kid, { watched: true })).statusCode, 200);
  const state = async (h: Headers) => (await call('GET', `/api/works/${family}/watch-state`, h)).json();
  assert.notDeepEqual(await state(kid), await state(mum2), 'the kid watching it does not mark it watched for mum');

  // No response carries a PIN hash.
  await call('PATCH', `/api/profiles/${kidId}`, mum2, { pin: '9999' });
  const boss = await login('boss');
  for (const [u, h] of [['/api/profiles', mum2], ['/api/me', mum2], ['/api/users', boss]] as const) {
    const body = (await call('GET', u, h)).body;
    assert.ok(!/pin_hash|pinHash|scrypt\$/.test(body), `${u} carries no hash`);
  }
  assert.ok(!(await db.query(`select pin_hash from app_user where id = $1`, [kidId])).rows[0].pin_hash.includes('9999'), 'stored hashed');
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum2, { pin: null })).statusCode, 200);
  assert.equal((await call('GET', '/api/profiles', mum2)).json()[1].hasPin, false);

  // An admin cannot make a managed profile an admin; the account itself is not removed through profiles.
  assert.equal((await call('PATCH', `/api/users/${kidId}`, boss, { roles: ['admin'] })).statusCode, 400);
  assert.equal((await call('DELETE', `/api/profiles/${mumId}`, mum2)).statusCode, 404);
  // Removing a profile signs it out; removing the account removes its profiles and signs them out.
  assert.equal((await call('DELETE', `/api/profiles/${kidId}`, mum2)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', kid)).statusCode, 401);
  const kid2 = cookieOf(await switchTo(await profile(mum2, { name: 'Kid Two' }), mum2));
  assert.equal((await call('DELETE', `/api/users/${mumId}`, boss)).statusCode, 204);
  assert.equal((await call('GET', '/api/me', kid2)).statusCode, 401);
  assert.equal((await db.query(`select 1 from app_user where parent_id = $1`, [mumId])).rowCount, 0);
});

test('leaving a managed profile for the account needs its PIN, or its password when it has none; wrong tries lock', { skip }, async () => {
  const dadId = await person('dad');
  let dad = await login('dad');
  const kidId = await profile(dad, { name: 'Junior' });
  const sisId = await profile(dad, { name: 'Sis', pin: '2468' });

  // No PIN on the account: the way back needs the account password.
  let kid = cookieOf(await switchTo(kidId, dad));
  const bare = await switchTo(dadId, kid);
  assert.deepEqual([bare.statusCode, bare.json().needs], [400, 'password']);
  assert.equal((await switchTo(dadId, kid, { password: 'not it' })).statusCode, 403);
  assert.equal((await call('GET', '/api/me', kid)).json().username, 'Junior', 'a wrong password changes nothing');
  dad = cookieOf(await switchTo(dadId, kid, { password: 'a password' }));
  assert.equal((await call('GET', '/api/me', dad)).json().username, 'dad');
  assert.equal((await db.query(`select pin_failures from app_user where id = $1`, [dadId])).rows[0].pin_failures, 0, 'getting in clears the count');

  // Between managed profiles: free without a PIN, the PIN when there is one.
  kid = cookieOf(await switchTo(kidId, dad));
  assert.deepEqual([(await switchTo(sisId, kid)).statusCode, (await switchTo(sisId, kid, { pin: '0000' })).statusCode], [400, 403]);
  const sis = cookieOf(await switchTo(sisId, kid, { pin: '2468' }));
  kid = cookieOf(await switchTo(kidId, sis));
  assert.equal((await call('GET', '/api/me', kid)).json().username, 'Junior');

  // With a PIN on the account, the PIN is what is asked for.
  dad = await login('dad');
  assert.equal((await call('PATCH', `/api/profiles/${dadId}`, dad, { pin: '4821' })).statusCode, 200);
  assert.equal((await call('PATCH', `/api/profiles/${dadId}`, dad, { name: 'x' })).statusCode, 400, 'only the PIN of your own profile');
  assert.equal((await switchTo(dadId, kid)).json().needs, 'pin');
  assert.equal((await switchTo(dadId, kid, { password: 'a password' })).statusCode, 400, 'the password does not stand in for a PIN that is set');

  // Five wrong tries: a wait, even for the right PIN. The count is on the profile, so another device is held too.
  const tries: number[] = [];
  for (let i = 0; i < 6; i++) tries.push((await switchTo(dadId, kid, { pin: String(1000 + i) })).statusCode);
  assert.deepEqual(tries, [403, 403, 403, 403, 403, 429]);
  assert.equal((await switchTo(dadId, kid, { pin: '4821' })).statusCode, 429);
  const elsewhere = cookieOf(await switchTo(kidId, await login('dad')));
  assert.equal((await db.query(`select pin_failures from app_user where id = $1`, [dadId])).rows[0].pin_failures, 0, 'signing in with the password clears the count');
  // Ten wrong tries in a row (across waits): locked until the holder signs in again.
  await db.query(`update app_user set pin_failures = 9, pin_locked_until = null where id = $1`, [dadId]);
  assert.equal((await switchTo(dadId, elsewhere, { pin: '0000' })).statusCode, 403);
  await db.query(`update app_user set pin_locked_until = null where id = $1`, [dadId]);
  const locked = await switchTo(dadId, elsewhere, { pin: '4821' });
  assert.equal(locked.statusCode, 429);
  assert.match(locked.json().error, /locked/);
  dad = await login('dad');
  assert.equal((await switchTo(dadId, cookieOf(await switchTo(kidId, dad)), { pin: '4821' })).statusCode, 200, 'unlocked by signing in');
  // A locked managed profile is unlocked by the holder setting a new PIN.
  await db.query(`update app_user set pin_failures = 10 where id = $1`, [sisId]);
  dad = await login('dad');
  assert.equal((await switchTo(sisId, dad, { pin: '2468' })).statusCode, 429);
  assert.equal((await call('PATCH', `/api/profiles/${sisId}`, dad, { pin: '1357' })).statusCode, 200);
  assert.equal((await switchTo(sisId, dad, { pin: '1357' })).statusCode, 200);

  // An account with neither PIN nor password (it signs in with Plex, say) is reached by signing in, not by switching.
  await db.query(`update app_user set pin_hash = null, password_hash = null where id = $1`, [dadId]);
  assert.equal((await switchTo(dadId, elsewhere)).statusCode, 403);
  await db.query(`update app_user set password_hash = $2 where id = $1`, [dadId, pw]);
});

test('devices, API keys and password changes', { skip }, async () => {
  const granId = await person('gran');
  let gran = await login('gran');
  const kidId = await profile(gran, { name: 'Grandkid' });
  await call('PATCH', `/api/profiles/${granId}`, gran, { pin: '5555' });

  // An API key is not a device: it cannot switch, even with a stray cookie next to it.
  const key = (await call('POST', '/api/me/api-key', gran)).json().apiKey as string;
  assert.equal((await switchTo(kidId, { 'x-api-key': key })).statusCode, 400);
  assert.equal((await switchTo(kidId, { 'x-api-key': key, cookie: 'muse_session=junk' })).statusCode, 400);

  // A signed-in app switches in place: the same token is now the profile's, and the PIN guards the way back.
  await db.query(
    `insert into mobile_device (user_id, client_device_id, device_name, platform, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at)
     values ($1, 'tv-1', 'Living room TV', 'ios', $2, $3, now() + interval '1 hour', now() + interval '30 days')`, [granId, sha('device-token'), sha('device-refresh')]);
  const device = { authorization: 'Bearer device-token' };
  assert.equal((await call('GET', '/api/me', device)).json().username, 'gran');
  const linksReset = async () => (await db.query(`select links_reset_at from app_user where id = $1`, [granId])).rows[0].links_reset_at as Date | null;
  const before = await linksReset();
  assert.equal((await switchTo(kidId, device)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', device)).json().username, 'Grandkid');
  // Addresses signed for gran stop working (they are tied to this time, video.ts): the TV is the child's now.
  const after = await linksReset();
  assert.ok(after && (!before || after > before), 'the links of the person left are reset');
  assert.deepEqual([(await switchTo(granId, device)).statusCode, (await switchTo(granId, device, { pin: '0000' })).statusCode], [400, 403]);
  assert.equal((await db.query(`select links_reset_at from app_user where id = $1`, [kidId])).rows[0].links_reset_at, null, 'a switch that is refused resets nothing');
  assert.equal((await call('GET', '/api/me', device)).json().username, 'Grandkid');
  assert.equal((await switchTo(granId, device, { pin: '5555' })).statusCode, 200);
  assert.equal((await call('GET', '/api/me', device)).json().username, 'gran');
  await switchTo(kidId, device);

  // Changing the account password signs out everything on its profiles too (a lost tablet left on a child's profile).
  const kid = cookieOf(await switchTo(kidId, gran));
  gran = await login('gran');
  assert.equal((await call('POST', '/api/me/password', gran, { password: 'another password', current: 'a password' })).statusCode, 200);
  assert.equal((await call('GET', '/api/me', kid)).statusCode, 401);
  assert.equal((await call('GET', '/api/me', device)).statusCode, 401);
  assert.equal((await call('GET', '/api/me', gran)).statusCode, 200, 'the browser that changed it stays signed in');
});

test('a managed profile never has more than its account: libraries, rating limit, request quota, how many', { skip }, async () => {
  const popId = await person('pop');
  await person('chief', '{admin}');
  const pop = await login('pop');
  const chief = await login('chief');
  const kidId = await profile(pop, { name: 'Sprout', ratingCap: 'PG' });
  const kid = cookieOf(await switchTo(kidId, pop));
  const libs = async () => (await call('GET', '/api/me', kid)).json().libraryIds as string[] | null;
  const lib = async (name: string) => (await db.query(`insert into library (name, kind) values ($1, 'movie') returning id`, [name])).rows[0].id as string;
  const [a, b] = [await lib('A'), await lib('B')];
  const grant = (who: string, access: string, ids: string[]) => call('PATCH', `/api/users/${who}`, chief, { libraryAccess: access, libraryIds: ids });

  assert.equal(await libs(), null, 'neither limited');
  await grant(popId, 'selected', []);
  assert.deepEqual(await libs(), [], 'the account has no libraries, so neither has the profile');
  await grant(popId, 'selected', [a, b]);
  assert.deepEqual((await libs())!.sort(), [a, b].sort());
  await grant(kidId, 'selected', [b]);
  assert.deepEqual(await libs(), [b], 'both limited: what both may see');
  await grant(popId, 'selected', [a]);
  assert.deepEqual(await libs(), []);
  await call('PATCH', `/api/users/${popId}`, chief, { libraryAccess: 'all' });
  assert.deepEqual(await libs(), [b], 'only the profile limited');
  await call('PATCH', `/api/users/${kidId}`, chief, { libraryAccess: 'all' });

  // The rating limit: no looser than the holder's, when they have one, and it follows the holder down.
  await call('PATCH', `/api/users/${popId}`, chief, { ratingCap: 'PG-13' });
  const cap = async () => (await db.query(`select rating_cap from app_user where id = $1`, [kidId])).rows[0].rating_cap as string | null;
  assert.equal(await cap(), 'PG', 'already within it: untouched');
  const popNow = await login('pop');
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, popNow, { ratingCap: 'R' })).statusCode, 400);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, popNow, { ratingCap: null })).statusCode, 400);
  assert.equal((await call('POST', '/api/profiles', popNow, { name: 'Unlimited' })).statusCode, 400);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, popNow, { ratingCap: 'TV-PG', name: 'Sprout Two' })).statusCode, 200);
  await call('PATCH', `/api/users/${popId}`, chief, { ratingCap: 'G' });
  assert.equal(await cap(), 'G', 'tightening the account tightens its profiles');
  await call('PATCH', `/api/users/${popId}`, chief, { ratingCap: null });

  // Requests by the household count against the account's quota.
  const { quotaLeft } = await import('../src/routes-people.ts');
  await call('PATCH', `/api/users/${popId}`, chief, { quota: { movie: { limit: 2, days: 7 } } });
  const film = (await db.query(`insert into work (kind, title) values ('movie', 'Requested') returning id`)).rows[0].id as string;
  await db.query(`insert into request (work_id, user_id) values ($1, $2), ($1, $3)`, [film, popId, kidId]);
  const kidUser = (await call('GET', '/api/me', cookieOf(await switchTo(kidId, await login('pop'))))).json();
  assert.deepEqual(await quotaLeft(db, kidUser, 'movie'), { left: 0, limit: 2, days: 7 });

  // Up to 12 profiles in a household.
  const more = await login('pop');
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/profiles', more, { name: `P${i}` })).statusCode, 201);
  assert.equal((await call('POST', '/api/profiles', more, { name: 'One too many' })).statusCode, 400);
});
