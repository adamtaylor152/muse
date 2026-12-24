import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { InjectOptions } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('profiles')); });
after(async () => { if (url) await drop(); });

test('a household switches between profiles; a PIN guards the adult profile; limits and watch state are per profile', { skip }, async () => {
  const app = buildApp({ db });
  const pw = await hashPassword('a password');
  const { rows: users } = await db.query<{ id: string; username: string }>(
    `insert into app_user (username, password_hash, roles) values ('boss', $1, '{admin}'), ('mum', $1, '{request,create_issues}'), ('neighbour', $1, '{request}') returning id, username`, [pw]);
  const id = (n: string) => users.find((u) => u.username === n)!.id;
  const login = async (who: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const cookieOf = (res: { headers: Record<string, unknown> }) => ({ cookie: [res.headers['set-cookie']].flat().map(String).find((c) => c.startsWith('muse_session='))!.split(';')[0]! });
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', u: string, headers: object, payload?: object) => app.inject({ method, url: u, headers, ...(payload ? { payload } : {}) } as InjectOptions);
  let mum = await login('mum');
  const neighbour = await login('neighbour');

  // ----- creating -----
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'Kid', ratingCap: 'XXX' })).statusCode, 400, 'only a known rating');
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'Kid', pin: '12' })).statusCode, 400, 'a PIN is 4 to 8 digits');
  const made = await call('POST', '/api/profiles', mum, { name: 'Kid', ratingCap: 'PG' });
  assert.equal(made.statusCode, 201);
  const kidId = made.json().id as string;
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'kid' })).statusCode, 409, 'names are unique');
  const kidRow = (await db.query(`select roles, parent_id, password_hash, email, rating_cap from app_user where id = $1`, [kidId])).rows[0];
  assert.deepEqual(kidRow, { roles: ['request', 'create_issues'], parent_id: id('mum'), password_hash: null, email: null, rating_cap: 'PG' });
  assert.deepEqual((await call('GET', '/api/profiles', mum)).json().map((p: { name: string; managed: boolean; hasPin: boolean; current: boolean }) => [p.name, p.managed, p.hasPin, p.current]),
    [['mum', false, false, true], ['Kid', true, false, false]]);
  assert.deepEqual((await call('GET', '/api/profiles', neighbour)).json().map((p: { name: string }) => p.name), ['neighbour'], 'another household sees only its own');
  assert.equal(JSON.stringify((await call('GET', '/api/profiles', mum)).json()).includes('scrypt'), false, 'no hash leaves the server');

  // ----- another household cannot touch or enter it -----
  assert.equal((await call('POST', `/api/profiles/${kidId}/switch`, neighbour)).statusCode, 404);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, neighbour, { ratingCap: null })).statusCode, 404);
  assert.equal((await call('DELETE', `/api/profiles/${kidId}`, neighbour)).statusCode, 404);
  assert.equal((await call('POST', `/api/profiles/${id('mum')}/switch`, neighbour)).statusCode, 404);
  assert.equal((await call('POST', `/api/profiles/${id('boss')}/switch`, mum)).statusCode, 404, 'not a way to become someone else');

  // ----- a PIN on the adult profile -----
  assert.equal((await call('PATCH', `/api/profiles/${id('mum')}`, mum, { pin: '4821' })).statusCode, 200);
  assert.equal((await call('PATCH', `/api/profiles/${id('mum')}`, mum, { name: 'x' })).statusCode, 400);
  const stored = (await db.query(`select pin_hash from app_user where id = $1`, [id('mum')])).rows[0].pin_hash as string;
  assert.ok(stored.startsWith('scrypt$') && !stored.includes('4821'), 'the PIN is stored hashed');

  // ----- switching to the kid: the session becomes the kid's -----
  const toKid = await call('POST', `/api/profiles/${kidId}/switch`, mum);
  assert.equal(toKid.statusCode, 200);
  const kid = cookieOf(toKid);
  assert.equal((await call('GET', '/api/me', mum)).statusCode, 401, 'the old session has ended');
  const me = (await call('GET', '/api/me', kid)).json();
  assert.deepEqual([me.username, me.ratingCap, me.parentId], ['Kid', 'PG', id('mum')]);

  // ----- what a managed profile cannot do -----
  assert.equal((await call('POST', '/api/profiles', kid, { name: 'Another' })).statusCode, 403);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, kid, { ratingCap: null })).statusCode, 403, 'cannot lift its own limit');
  assert.equal((await call('PATCH', `/api/profiles/${id('mum')}`, kid, { pin: null })).statusCode, 403, 'cannot remove the adult PIN');
  assert.equal((await call('DELETE', `/api/profiles/${kidId}`, kid)).statusCode, 403);
  assert.equal((await call('POST', '/api/me/password', kid, { password: 'a new password' })).statusCode, 403);
  assert.equal((await call('GET', '/api/users', kid)).statusCode, 403);
  assert.equal((await call('POST', '/api/auth/login', {}, { username: 'Kid', password: '' })).statusCode, 401, 'no way in but by switching');

  // ----- back to the adult needs the PIN -----
  assert.equal((await call('POST', `/api/profiles/${id('mum')}/switch`, kid)).statusCode, 400);
  assert.equal((await call('POST', `/api/profiles/${id('mum')}/switch`, kid, { pin: '0000' })).statusCode, 403);
  assert.equal((await call('GET', '/api/me', kid)).json().username, 'Kid', 'a wrong PIN changes nothing');
  const back = await call('POST', `/api/profiles/${id('mum')}/switch`, kid, { pin: '4821' });
  assert.equal(back.statusCode, 200);
  mum = cookieOf(back);
  assert.equal((await call('GET', '/api/me', mum)).json().username, 'mum');

  // ----- guessing is rate-limited (10 tries per profile in 15 minutes; 2 used above) -----
  const kid2 = cookieOf(await call('POST', `/api/profiles/${kidId}/switch`, mum));
  const tries: number[] = [];
  for (let i = 0; i < 10; i++) tries.push((await call('POST', `/api/profiles/${id('mum')}/switch`, kid2, { pin: String(1000 + i) })).statusCode);
  assert.deepEqual(tries, [403, 403, 403, 403, 403, 403, 403, 403, 429, 429]);
  assert.equal((await call('POST', `/api/profiles/${id('mum')}/switch`, kid2, { pin: '4821' })).statusCode, 429, 'even the right PIN waits once the limit is hit');
  mum = await login('mum');

  // ----- limits and watch state are the profile's own -----
  const work = (await db.query(`insert into work (kind, title, added_at, metadata) values ('movie', 'Grown-up Film', now(), '{"certification":"R"}') returning id`)).rows[0].id as string;
  const family = (await db.query(`insert into work (kind, title, added_at, metadata) values ('movie', 'Family Film', now(), '{"certification":"G"}') returning id`)).rows[0].id as string;
  assert.equal((await call('GET', `/api/works/${work}`, kid2)).statusCode, 404);
  assert.equal((await call('GET', `/api/works/${work}`, mum)).statusCode, 200);
  assert.equal((await call('PUT', `/api/works/${family}/watched`, kid2, { watched: true })).statusCode, 200);
  const state = async (h: object) => (await call('GET', `/api/works/${family}/watch-state`, h)).json();
  assert.notDeepEqual(await state(kid2), await state(mum), 'the kid watching it does not mark it watched for mum');

  // ----- a managed profile never sees more than its account, and its limit cannot be looser than the holder's -----
  const lib = (await db.query(`insert into library (name, kind) values ('Films', 'movie') returning id`)).rows[0].id as string;
  await db.query(`update app_user set library_access = 'selected' where id = $1`, [id('mum')]);
  assert.deepEqual((await call('GET', '/api/me', kid2)).json().libraryIds, [], 'the account has no libraries, so neither has the profile');
  await db.query(`insert into user_library (user_id, library_id) values ($1, $2)`, [id('mum'), lib]);
  assert.deepEqual((await call('GET', '/api/me', kid2)).json().libraryIds, [lib]);
  await db.query(`update app_user set library_access = 'selected' where id = $1`, [kidId]);
  assert.deepEqual((await call('GET', '/api/me', kid2)).json().libraryIds, [], 'both limited: only what both may see');
  await db.query(`update app_user set library_access = 'all' where id in ($1, $2)`, [id('mum'), kidId]);
  await db.query(`update app_user set rating_cap = 'PG-13' where id = $1`, [id('mum')]);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { ratingCap: 'R' })).statusCode, 400);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { ratingCap: null })).statusCode, 400);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { ratingCap: 'TV-PG', name: 'Kiddo' })).statusCode, 200);

  assert.equal((await call('POST', '/api/profiles', mum, { name: 'Unlimited' })).statusCode, 400, 'a limited holder cannot add an unlimited profile');
  await db.query(`update app_user set rating_cap = null where id = $1`, [id('mum')]);

  // ----- an admin cannot make a managed profile an admin; removing a profile signs it out -----
  const boss = await login('boss');
  assert.equal((await call('PATCH', `/api/users/${kidId}`, boss, { roles: ['admin'] })).statusCode, 400);
  assert.equal((await call('DELETE', `/api/profiles/${id('mum')}`, mum)).statusCode, 404, 'the account itself is not removed here');
  assert.equal((await call('DELETE', `/api/profiles/${kidId}`, mum)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', kid2)).statusCode, 401);
  // An API key is not a device: it cannot switch.
  const key = (await call('POST', '/api/me/api-key', mum)).json().apiKey as string;
  const again = (await call('POST', '/api/profiles', mum, { name: 'Kid' })).json().id as string;
  assert.match(again, /^[0-9a-f-]{36}$/);
  assert.equal((await call('POST', `/api/profiles/${again}/switch`, { 'x-api-key': key })).statusCode, 400);
  // A signed-in app (a device token) switches in place: the same token is now the profile's.
  const { createHash } = await import('node:crypto');
  const sha = (t: string) => createHash('sha256').update(t).digest('hex');
  await db.query(
    `insert into mobile_device (user_id, client_device_id, device_name, platform, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at)
     values ($1, 'tv-1', 'Living room TV', 'ios', $2, $3, now() + interval '1 hour', now() + interval '30 days')`, [id('mum'), sha('device-token'), sha('device-refresh')]);
  const device = { authorization: 'Bearer device-token' };
  assert.equal((await call('GET', '/api/me', device)).json().username, 'mum');
  assert.equal((await call('POST', `/api/profiles/${again}/switch`, device)).statusCode, 200);
  assert.equal((await call('GET', '/api/me', device)).json().username, 'Kid');
  assert.equal((await call('POST', `/api/profiles/${id('mum')}/switch`, device, { pin: '1111' })).statusCode, 429, 'the adult PIN guards the way back on a device too (attempts used up above)');
  // The limit on how many.
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/profiles', mum, { name: `P${i}` })).statusCode, 201);
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'One too many' })).statusCode, 400);
  // Removing the account removes its profiles.
  assert.equal((await call('DELETE', `/api/users/${id('mum')}`, boss)).statusCode, 204);
  assert.equal((await db.query(`select 1 from app_user where parent_id is not null`)).rowCount, 0);
  await app.close();
});
