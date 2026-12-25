// What the server refuses because of where a request came from: a name that is not the server's during first-run
// setup, a password over plain HTTP from the internet, and a change sent by a page on another site.
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, symlink, utimes, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type pg from 'pg';
import { pruneImageCache } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { isLocalHostName } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
before(async () => { if (url) { ({ db, drop } = await testDb('outside_hardening')); app = buildApp({ db }); } });
after(async () => { if (url) { await app.close(); await drop(); } });

type Headers = Record<string, string>;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', u: string, headers: Headers = {}, payload?: object, remoteAddress?: string) =>
  app.inject({ method, url: u, headers, ...(payload ? { payload } : {}), ...(remoteAddress ? { remoteAddress } : {}) } as InjectOptions);

test('names a home network uses for the server, and names it does not', () => {
  for (const ok of ['localhost', 'localhost:4000', '192.168.1.20:4000', '[::1]:4000', '[fd00::5]', 'nas', 'nas:4000', 'muse.local', 'tower.lan', 'box.home.arpa', 'MUSE.Local.'])
    assert.equal(isLocalHostName(ok), true, ok);
  for (const no of [undefined, '', 'evil.example.com', 'rebind.example.net:4000', '192.168.1.20.example.com', 'localhost.example.com', 'x.local.example.org'])
    assert.equal(isLocalHostName(no), false, String(no));
  process.env.MUSE_PUBLIC_URL = 'https://muse.example.org';
  try { assert.equal(isLocalHostName('muse.example.org'), true); assert.equal(isLocalHostName('other.example.org'), false); } finally { delete process.env.MUSE_PUBLIC_URL; }
});

test('first-run setup answers only to a name of the server on this network', { skip }, async () => {
  const evil = { host: 'rebind.example.net:4000' };
  const lan = { host: '192.168.1.20:4000' };
  assert.equal((await call('GET', '/api/health', evil)).statusCode, 200, 'health is for anyone');
  const refused = await call('GET', '/api/library', evil);
  assert.deepEqual([refused.statusCode, refused.json().code], [403, 'setup-host']);
  assert.equal((await call('POST', '/api/auth/setup', evil, { username: 'intruder', password: 'a long password' })).statusCode, 403, 'a page elsewhere cannot make itself the owner');
  assert.equal((await call('POST', '/api/auth/setup', { host: 'muse:4000', 'x-forwarded-host': 'rebind.example.net' }, { username: 'intruder', password: 'a long password' })).statusCode, 403, 'the name the browser used, behind a proxy');
  assert.equal((await db.query(`select 1 from app_user`)).rowCount, 0);
  assert.equal((await call('GET', '/api/library', lan)).statusCode, 200, 'setup is open on the network');
  const made = await call('POST', '/api/auth/setup', lan, { username: 'owner', password: 'a long password' });
  assert.equal(made.statusCode, 201, made.body);
  // Set up: the name no longer matters, the account does.
  assert.equal((await call('GET', '/api/library', evil)).statusCode, 401);
  assert.equal((await call('POST', '/api/auth/login', evil, { username: 'owner', password: 'a long password' })).statusCode, 200);
});

test('a password is not taken over plain HTTP from the internet', { skip }, async () => {
  const body = { username: 'owner', password: 'a long password' };
  const login = (remote?: string, headers: Headers = {}) => call('POST', '/api/auth/login', headers, body, remote);
  assert.equal((await login('192.168.1.7')).statusCode, 200, 'at home');
  const outside = await login('203.0.113.9');
  assert.deepEqual([outside.statusCode, outside.json().code], [403, 'needs-https']);
  assert.equal(outside.headers['set-cookie'], undefined);
  for (const path of ['/api/auth/mobile/login', '/api/auth/setup', '/api/auth/jellyfin', '/api/auth/invite/abc', '/api/me/password', '/api/profiles/00000000-0000-0000-0000-000000000000/switch'])
    assert.equal((await call('POST', path, {}, body, '203.0.113.9')).json().code, 'needs-https', path);
  assert.notEqual((await call('GET', '/api/auth/status', {}, undefined, '203.0.113.9')).statusCode, 403, 'reading is not refused');
  for (const [method, path] of [['POST', '/api/users'], ['PATCH', '/api/users/00000000-0000-0000-0000-000000000000'], ['POST', '/api/profiles'], ['POST', '/api/auth/mobile/refresh'], ['POST', '/api/auth/mobile/pair/redeem']] as const)
    assert.equal((await call(method, path, {}, body, '203.0.113.9')).json().code, 'needs-https', path);
  assert.equal((await login('100.101.102.103')).statusCode, 200, 'Tailscale is somewhere else, but encrypted');
  // A reverse proxy the owner named: believed about the scheme and about who asked.
  process.env.MUSE_TRUSTED_PROXIES = '10.0.0.2';
  try {
    const via = (proto: string, who: string) => login('10.0.0.2', { 'x-forwarded-for': who, 'x-forwarded-proto': proto });
    assert.equal((await via('https', '203.0.113.9')).statusCode, 200);
    assert.equal((await via('http', '203.0.113.9')).statusCode, 403);
    assert.equal((await via('http', '192.168.1.7')).statusCode, 200, 'plain HTTP at home is as before');
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: body, remoteAddress: '10.0.0.2', headers: { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'http', 'x-forwarded-ssl': 'on' } } as InjectOptions)).statusCode, 403);
    assert.equal((await login('10.0.0.2', { 'x-forwarded-for': '203.0.113.9' })).statusCode, 200, 'a proxy that does not say is not second-guessed');
  } finally { delete process.env.MUSE_TRUSTED_PROXIES; }
  // A proxy nobody named cannot be told apart from a viewer at home; and a header alone does not make a request safe.
  assert.equal((await login('203.0.113.9', { 'x-forwarded-proto': 'https' })).statusCode, 403);
  process.env.MUSE_PLAIN_HTTP_SIGN_IN = 'allow';
  try { assert.equal((await login('203.0.113.9')).statusCode, 200, 'the owner can turn the rule off'); } finally { delete process.env.MUSE_PLAIN_HTTP_SIGN_IN; }
});

test('a change sent by a page on another site is refused, whatever cookie came with it', { skip }, async () => {
  const cookie = String((await call('POST', '/api/auth/login', {}, { username: 'owner', password: 'a long password' })).headers['set-cookie']).split(';')[0]!;
  const key = (await call('POST', '/api/me/api-key', { cookie })).json().apiKey as string;
  const from = (site: string, extra: Headers = { cookie }) => call('POST', '/api/calendar/subscribe-key', { 'sec-fetch-site': site, ...extra });
  assert.equal((await from('same-origin')).statusCode, 200);
  assert.equal((await from('none')).statusCode, 200, 'typed into the address bar or a bookmark');
  for (const site of ['cross-site', 'same-site']) {
    const r = await from(site);
    assert.deepEqual([r.statusCode, r.json().code], [403, 'cross-site'], site);
  }
  assert.equal((await call('POST', '/api/auth/logout', { 'sec-fetch-site': 'cross-site', cookie })).statusCode, 403, 'nor sign the person out');
  assert.equal((await call('GET', '/api/me', { 'sec-fetch-site': 'cross-site', cookie })).statusCode, 200, 'reading follows the cookie rules as before');
  assert.equal((await call('POST', '/api/me/api-key', { 'sec-fetch-site': 'cross-site', 'x-api-key': key })).statusCode, 403, 'a key is still held to its own rule (browser only)');
  assert.equal((await call('DELETE', '/api/me/api-key', { 'sec-fetch-site': 'cross-site', 'x-api-key': key })).statusCode, 200, 'a request that carries its own key is not riding on a cookie');
});

test('the image cache is kept under its limit, oldest read first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-images-'));
  try {
    assert.deepEqual(await pruneImageCache(join(dir, 'missing'), 100), { files: 0, bytes: 0 });
    for (const [name, age] of [['aa/old', 5], ['aa/mid', 3], ['bb/new', 1], ['bb/writing.part', 9]] as const) {
      await mkdir(join(dir, name.split('/')[0]!), { recursive: true });
      await writeFile(join(dir, name), Buffer.alloc(400));
      const when = new Date(Date.now() - age * 86_400_000);
      await utimes(join(dir, name), when, when);
    }
    // A folder and a file that are links to somewhere else: neither followed nor removed.
    const outside = await mkdtemp(join(tmpdir(), 'muse-not-images-'));
    await writeFile(join(outside, 'keep'), Buffer.alloc(5000));
    await symlink(outside, join(dir, 'cc'));
    await symlink(join(outside, 'keep'), join(dir, 'aa', 'linked'));
    assert.deepEqual(await pruneImageCache(dir, 5000), { files: 0, bytes: 0 }, 'under the limit: nothing goes');
    assert.deepEqual(await pruneImageCache(dir, 700), { files: 2, bytes: 800 }, 'down to a tenth under the limit');
    const left = async (n: string) => stat(join(dir, n)).then(() => true, () => false);
    assert.deepEqual([await left('aa/old'), await left('aa/mid'), await left('bb/new'), await left('bb/writing.part')], [false, false, true, true]);
    assert.equal((await stat(join(outside, 'keep'))).size, 5000, 'what a link points at is not the cache’s to remove');
    await rm(outside, { recursive: true, force: true });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
