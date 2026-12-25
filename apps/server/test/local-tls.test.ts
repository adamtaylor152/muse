import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import * as tls from 'node:tls';
import type { Aggregator } from '@muse/cache';
import Fastify from 'fastify';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { acceptTlsOnSamePort, isPrivateIpv4, localTls, makeCsr } from '../src/local-tls.ts';
import { skip, testDb } from './db.ts';

const HOST = 'abcdefghijklmnopqrst.lan.muse360.tv';
const dir = mkdtempSync(join(tmpdir(), 'muse-lan-tls-'));
const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
// A throwaway CA standing in for Let's Encrypt: signs whatever CSR the install sends.
openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-subj', '/CN=Test CA', '-days', '2');
const signCsr = (csr: string, days = 90) => {
  writeFileSync(join(dir, 'req.csr'), csr);
  openssl('x509', '-req', '-in', 'req.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', String(days), '-copy_extensions', 'copy', '-out', 'cert.pem');
  return readFileSync(join(dir, 'cert.pem'), 'utf8');
};
after(() => rmSync(dir, { recursive: true, force: true }));

test('private LAN addresses only', () => {
  for (const ip of ['10.1.2.3', '172.20.0.1', '192.168.0.10', '100.100.1.1']) assert.equal(isPrivateIpv4(ip), true, ip);
  for (const ip of ['1.1.1.1', '127.0.0.1', '172.15.0.1', '169.254.1.1', '999.1.1.1', 'nas.local']) assert.equal(isPrivateIpv4(ip), false, ip);
});

test('the CSR is valid, self-signed by our key, for exactly the one name', () => {
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  writeFileSync(join(dir, 'check.csr'), makeCsr(HOST, key));
  const out = execFileSync('openssl', ['req', '-in', 'check.csr', '-noout', '-verify', '-text'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, new RegExp(`Subject: CN ?= ?${HOST.replace(/\./g, '\\.')}`));
  assert.match(out, new RegExp(`DNS:${HOST.replace(/\./g, '\\.')}`));
});

test('one port answers both HTTP and HTTPS; HTTPS requests see protocol https', async () => {
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const ctx = tls.createSecureContext({ key, cert: signCsr(makeCsr(HOST, key)) });
  const app = Fastify();
  app.get('/proto', async (req) => ({ protocol: req.protocol }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  acceptTlsOnSamePort(app.server, () => ctx);
  const { port } = app.server.address() as AddressInfo;
  try {
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/proto`)).json(), { protocol: 'http' });
    const viaTls = await new Promise<string>((resolve, reject) => {
      const req = httpsRequest({ host: '127.0.0.1', port, path: '/proto', servername: HOST, ca: readFileSync(join(dir, 'ca.pem')), checkServerIdentity: () => undefined }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve(body));
      });
      req.on('error', reject);
      req.end();
    });
    assert.deepEqual(JSON.parse(viaTls), { protocol: 'https' });
  } finally {
    await app.close();
  }
});

let db: Awaited<ReturnType<typeof testDb>> | undefined;
before(async () => { if (!skip) db = await testDb('localtls'); });
after(async () => { await db?.drop(); });

test('the address: set by an admin only, the first one too, and two at once end on the one the name points at', { skip }, async () => {
  const own = await testDb('localtlsaddress');
  let pointed = '', hold: Promise<void> | undefined;
  const agg = {
    async json(path: string, body: { ip?: string }) {
      if (path !== '/v1/local-tls/address') throw new Error('no certificate here');
      pointed = body.ip!;
      const wait = hold;
      hold = undefined;
      await wait;
      return { host: HOST };
    },
  } as unknown as Aggregator;
  const lt = localTls(own.db, agg, { log: () => undefined });
  const app = buildApp({ db: own.db, localTls: lt });
  try {
    const cookieOf = (r: { headers: Record<string, unknown> }) => String(r.headers['set-cookie']).split(';')[0]!;
    const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } }));
    await own.db.query(`insert into app_user (username, password_hash, roles) values ('ana', $1, '{request}')`, [await hashPassword('password123')]);
    const member = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'ana', password: 'password123' } }));
    const report = (cookie: string, ip: string) => app.inject({ method: 'POST', url: '/api/me/local-https', headers: { cookie }, payload: { ip } });
    const saved = async () => (await own.db.query<{ ip: string }>(`select value->>'ip' as ip from setting where key = 'localTls'`)).rows[0]?.ip;

    assert.equal((await report(member, '192.168.1.66')).statusCode, 403, 'a member is not the one to say where the server is');
    assert.deepEqual([pointed, await saved()], ['', undefined]);

    // Two at once, the cloud slow to answer the first.
    let release!: () => void;
    hold = new Promise((r) => { release = r; });
    const both = [report(admin, '192.168.1.50'), report(admin, '192.168.1.51')];
    setTimeout(release, 300);
    assert.deepEqual((await Promise.all(both)).map((r) => r.statusCode), [200, 200]);
    assert.equal(await saved(), pointed, 'what is saved is where the name points');

    assert.equal((await report(member, pointed)).statusCode, 200, 'a member at that address is moved over as before');
    assert.equal((await report(member, '192.168.1.66')).statusCode, 403);
  } finally {
    await app.close();
    await own.drop();
  }
});

test('a name that changes while its certificate is being made gets one of its own', { skip }, async () => {
  const own = await testDb('localtlsrename');
  let host = 'old.lan.muse360.tv', release!: () => void;
  const slow = new Promise<void>((r) => { release = r; });
  let orders = 0;
  const agg = {
    async json(path: string, body: { csr?: string }) {
      if (path === '/v1/local-tls/address') return { host };
      const cert = signCsr(body.csr!);
      if (++orders === 1) await slow;
      return { host, cert, expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString() };
    },
  } as unknown as Aggregator;
  try {
    const lt = localTls(own.db, agg, { log: () => undefined });
    const first = lt.report('192.168.1.50', true);
    while (!orders) await new Promise((r) => setTimeout(r, 20));
    host = HOST;
    const second = lt.report('192.168.1.51', true);
    while (lt.status().host !== HOST) await new Promise((r) => setTimeout(r, 20));
    release();
    await Promise.all([first, second]);
    assert.deepEqual([orders, lt.status()], [2, { host: HOST, ready: true }], 'the old name’s certificate is thrown away and one is ordered for the new name');
  } finally { await own.drop(); }
});

test('report → name and certificate from the aggregator; the hand-off code signs the browser in once', { skip }, async () => {
  const asked: { path: string; body: unknown }[] = [];
  const agg = {
    async json(path: string, body: { ip?: string; csr?: string }) {
      asked.push({ path, body });
      if (path === '/v1/local-tls/address') return { host: HOST };
      if (path === '/v1/local-tls/cert') return { host: HOST, cert: signCsr(body.csr!), expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString() };
      throw new Error(path);
    },
  } as unknown as Aggregator;
  const lt = localTls(db!.db, agg, { log: () => undefined });
  const app = buildApp({ db: db!.db, localTls: lt });
  try {
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const cookie = String(setup.headers['set-cookie']).split(';')[0]!;

    assert.equal((await app.inject({ method: 'POST', url: '/api/me/local-https', headers: { cookie }, payload: { ip: '8.8.8.8' } })).statusCode, 400);
    const r = await app.inject({ method: 'POST', url: '/api/me/local-https', headers: { cookie }, payload: { ip: '192.168.1.50' } });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(r.json(), { host: HOST, ready: true });
    assert.ok(lt.secureContext());
    // Same address again: no calls to the aggregator (the certificate is good for months).
    await app.inject({ method: 'POST', url: '/api/me/local-https', headers: { cookie }, payload: { ip: '192.168.1.50' } });
    assert.deepEqual(asked.map((a) => a.path), ['/v1/local-tls/address', '/v1/local-tls/cert']);
    // The key stays here: what went out was a CSR, and what's stored is sealed.
    assert.doesNotMatch(JSON.stringify(asked), /PRIVATE KEY/);
    // Read as text: the pool unseals jsonb on the way out.
    const stored = (await db!.db.query<{ raw: string }>(`select value::text as raw from setting where key = 'localTls'`)).rows[0]!.raw;
    assert.doesNotMatch(stored, /PRIVATE KEY/);
    assert.match(stored, /"key": ?"v1:/);

    // Restarting picks the stored certificate back up.
    const again = localTls(db!.db, agg, { log: () => undefined });
    await again.ready;
    assert.deepEqual(again.status(), { host: HOST, ready: true });

    // Hand-off: only over HTTPS, only once.
    // Carrying the session across is for a browser session: an API key cannot be turned into one.
    const { apiKey } = (await app.inject({ method: 'POST', url: '/api/me/api-key', headers: { cookie } })).json() as { apiKey: string };
    assert.equal((await app.inject({ method: 'POST', url: '/api/me/local-https/handoff', headers: { 'x-api-key': apiKey } })).statusCode, 403);
    const { code } = (await app.inject({ method: 'POST', url: '/api/me/local-https/handoff', headers: { cookie } })).json() as { code: string };
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/local-https/claim', payload: { code } })).statusCode, 400, 'plain HTTP refused');
    // Over the real HTTPS listener with the certificate we just got: the code becomes a session cookie, once.
    await app.listen({ port: 0, host: '127.0.0.1' });
    acceptTlsOnSamePort(app.server, lt.secureContext);
    const { port } = app.server.address() as AddressInfo;
    const claim = (c: string) => new Promise<{ status: number; cookie: string }>((resolve, reject) => {
      const req = httpsRequest({ host: '127.0.0.1', port, method: 'POST', path: '/api/auth/local-https/claim', servername: HOST, ca: readFileSync(join(dir, 'ca.pem')), checkServerIdentity: () => undefined, headers: { 'content-type': 'application/json' } }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode!, cookie: String(res.headers['set-cookie'] ?? '') }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ code: c }));
    });
    const first = await claim(code);
    assert.equal(first.status, 200);
    assert.match(first.cookie, /muse_session=.*Secure/);
    assert.equal((await claim(code)).status, 400, 'single use');

    const ping = await app.inject({ url: '/api/auth/local-https/ping' });
    assert.equal(ping.headers['access-control-allow-origin'], '*');
  } finally {
    await app.close();
  }
});

test('a stop also closes connections that have said nothing yet, or stopped part way through a handshake', async () => {
  const server = createServer();
  acceptTlsOnSamePort(server, () => undefined);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const silent = connect(port, '127.0.0.1');
  const half = connect(port, '127.0.0.1', () => half.write(Buffer.from([0x16, 3, 1, 2, 0])));
  for (const s of [silent, half]) s.on('error', () => undefined);
  await new Promise((r) => setTimeout(r, 200));
  const started = Date.now();
  const closed = new Promise((r) => server.close(r));
  server.closeAllConnections();
  await closed;
  assert.ok(Date.now() - started < 2000);
});
