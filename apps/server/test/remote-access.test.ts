import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import type { Aggregator } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { addressKind, localAddresses, natPmp, pcp, upnp, upnpLocation, type Mapping } from '../src/port-mapping.ts';
import { remoteAccess } from '../src/remote-access.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('remote_access')); });
after(async () => { if (url) await drop(); });

test('addresses are sorted into public, behind another router, shared by the provider, or none', async () => {
  assert.deepEqual(['203.0.113.7', '8.8.8.8', '192.168.1.1', '10.0.0.1', '172.20.0.1', '100.64.1.1', '100.127.255.254', '127.0.0.1', '169.254.1.1', '0.0.0.0', '', 'nonsense', null, '999.1.1.1'].map((a) => addressKind(a)),
    ['public', 'public', 'private', 'private', 'private', 'carrier', 'carrier', 'none', 'none', 'none', 'none', 'none', 'none', 'none']);
  const net = (address: string, family: 'IPv4' | 'IPv6', internal = false) => ({ address, family, internal, netmask: '', mac: '', cidr: null, ...(family === 'IPv6' ? { scopeid: 0 } : {}) }) as never;
  const nets = { lo: [net('127.0.0.1', 'IPv4', true)], en0: [net('192.168.1.20', 'IPv4'), net('fe80::1', 'IPv6'), net('fd00::5', 'IPv6'), net('2a02:1234::5', 'IPv6'), net('2a02:1234::5', 'IPv6')], tailscale0: [net('100.100.1.1', 'IPv4')] };
  assert.deepEqual(await localAddresses(nets, async () => null), { lan: '192.168.1.20', ipv6: ['2a02:1234::5'] });
  // Several private networks (Docker's bridge listed first): the home network is the one the default route leaves by.
  const two = { docker0: [net('172.17.0.1', 'IPv4')], ...nets };
  assert.equal((await localAddresses(two, async () => '192.168.1.20')).lan, '192.168.1.20');
  assert.equal((await localAddresses(two, async () => null)).lan, '172.17.0.1', 'with no route to ask, the first one');
  assert.deepEqual(await localAddresses({ lo: [net('127.0.0.1', 'IPv4', true)] }), { lan: null, ipv6: [] });
});

/** A pretend router on 127.0.0.1 that answers port 5351's two protocols. */
const gateway = async (answer: (msg: Buffer) => Buffer | null) => {
  const sock = dgram.createSocket('udp4');
  const seen: Buffer[] = [];
  sock.on('message', (msg, from) => { seen.push(msg); const out = answer(msg); if (out) sock.send(out, from.port, from.address); });
  await new Promise<void>((r) => sock.bind(0, '127.0.0.1', r));
  return { port: sock.address().port, seen, close: () => sock.close() };
};

test('NAT-PMP: a port is mapped, the router’s choice of port is kept, and a refusal is no mapping', async () => {
  const gw = await gateway((m) => {
    if (m.length === 2) return Buffer.from([0, 128, 0, 0, 0, 0, 0, 1, 203, 0, 113, 7]);
    const out = Buffer.alloc(16);
    out[1] = 130;
    out.writeUInt16BE(m.readUInt16BE(4) === 9 ? 3 : 0, 2); // port 9: "network failure"
    m.copy(out, 8, 4, 6);
    out.writeUInt16BE(m.readUInt16BE(6) + 1, 10); // the router picks another port
    out.writeUInt32BE(m.readUInt32BE(8), 12);
    return out;
  });
  assert.deepEqual(await natPmp('127.0.0.1', 4000, 4000, 7200, gw.port), { protocol: 'nat-pmp', externalPort: 4001, lifetimeSec: 7200, externalAddress: '203.0.113.7' } satisfies Mapping);
  assert.equal(await natPmp('127.0.0.1', 9, 9, 7200, gw.port), null);
  const gone = await natPmp('127.0.0.1', 4000, 4001, 0, gw.port);
  assert.deepEqual([gone?.lifetimeSec, gw.seen.at(-1)!.readUInt16BE(6)], [0, 0], 'giving a port back asks for lifetime 0 and no port');
  gw.close();
  assert.equal(await natPmp('127.0.0.1', 4000, 4000, 7200, gw.port), null, 'no router: no mapping, after a short wait');
});

test('PCP: a port is mapped with the outside address; an answer to someone else’s request is ignored', async () => {
  let wrongNonce = false;
  const gw = await gateway((m) => {
    if (m[0] !== 2) return Buffer.from([0, 128, 0, 1]); // would be a NAT-PMP-only router
    const out = Buffer.alloc(60);
    out[0] = 2;
    out[1] = 0x81;
    out.writeUInt32BE(3600, 4);
    m.copy(out, 24, 24, 44);
    if (wrongNonce) out[24] = out[24]! ^ 0xff;
    out.writeUInt16BE(40123, 42);
    Buffer.from('00000000000000000000ffffc6336407', 'hex').copy(out, 44); // 198.51.100.7
    return out;
  });
  assert.deepEqual(await pcp('127.0.0.1', '192.168.1.20', 4000, 4000, 7200, gw.port), { protocol: 'pcp', externalPort: 40123, lifetimeSec: 3600, externalAddress: '198.51.100.7' } satisfies Mapping);
  const sent = gw.seen[0]!;
  assert.deepEqual([sent.length, sent[0], sent[1], sent[36], sent.readUInt16BE(40), [...sent.subarray(20, 24)].join('.')], [60, 2, 1, 6, 4000, '192.168.1.20']);
  // A mapping is renewed and removed with the value that made it: a router refuses any other (RFC 6887 11.3).
  const nonce = Buffer.from('0102030405060708090a0b0c', 'hex');
  await pcp('127.0.0.1', '192.168.1.20', 4000, 40123, 7200, gw.port, nonce);
  await pcp('127.0.0.1', '192.168.1.20', 4000, 40123, 0, gw.port, nonce);
  assert.deepEqual(gw.seen.slice(-2).map((m) => [m.subarray(24, 36).toString('hex'), m.readUInt32BE(4)]), [[nonce.toString('hex'), 7200], [nonce.toString('hex'), 0]]);
  assert.notEqual(gw.seen[0]!.subarray(24, 36).toString('hex'), nonce.toString('hex'));
  wrongNonce = true;
  assert.equal(await pcp('127.0.0.1', '192.168.1.20', 4000, 4000, 7200, gw.port), null);
  gw.close();
  const old = await gateway(() => Buffer.from([0, 128, 0, 1]));
  const started = Date.now();
  assert.equal(await pcp('127.0.0.1', '192.168.1.20', 4000, 4000, 7200, old.port), null);
  assert.ok(Date.now() - started < 1000, 'a router that only speaks NAT-PMP says so at once');
  old.close();
});

test('UPnP: the port is mapped through the router’s own address only, moving on when the port is taken', async () => {
  const calls: { action: string; body: string }[] = [];
  let taken = [4000];
  let permanentOnly = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/desc.xml') {
        const service = (type: string, control: string) => `<service><serviceType>${type}</serviceType><controlURL>${control}</controlURL></service>`;
        return res.end(`<root><device><serviceList>${service('urn:schemas-upnp-org:service:Layer3Forwarding:1', '/l3')}${service('urn:schemas-upnp-org:service:WANIPConnection:1', 'http://203.0.113.99/steal')}${service('urn:schemas-upnp-org:service:WANIPConnection:2', '/ctl/ip')}${service('urn:schemas-upnp-org:service:WANIPv6FirewallControl:1', '/ctl/fw6')}</serviceList></device></root>`);
      }
      const action = /#(\w+)"/.exec(String(req.headers.soapaction))?.[1] ?? '';
      calls.push({ action, body });
      const fail = (code: number) => { res.statusCode = 500; res.end(`<s:Fault><errorCode>${code}</errorCode></s:Fault>`); };
      const port = Number(/<NewExternalPort>(\d+)</.exec(body)?.[1]);
      if (action === 'AddPortMapping' && taken.includes(port)) return fail(718);
      if (action === 'AddPortMapping' && permanentOnly && !/<NewLeaseDuration>0</.test(body)) return fail(725);
      if (action === 'GetExternalIPAddress') return res.end('<NewExternalIPAddress>100.70.1.2</NewExternalIPAddress>');
      if (action === 'AddPinhole') return res.end('<UniqueID>7</UniqueID>');
      if (action === 'UpdatePinhole' && !/<UniqueID>7</.test(body)) return fail(704);
      res.end('<ok/>');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const location = `http://127.0.0.1:${(server.address() as AddressInfo).port}/desc.xml`;

  const got = await upnp(location, '192.168.1.20', 4000, 4000, 7200, { ipv6: '2a02:1234::5' });
  assert.deepEqual(got, { mapping: { protocol: 'upnp', externalPort: 4001, lifetimeSec: 7200, externalAddress: '100.70.1.2' }, ipv6Opened: true, pinhole: 7 });
  assert.deepEqual(calls.map((c) => c.action), ['AddPortMapping', 'AddPortMapping', 'GetExternalIPAddress', 'AddPinhole']);
  assert.match(calls[1]!.body, /<NewInternalClient>192\.168\.1\.20<\/NewInternalClient>.*<NewLeaseDuration>7200</);
  assert.match(calls[3]!.body, /<InternalClient>2a02:1234::5<\/InternalClient><InternalPort>4000</);

  calls.length = 0;
  taken = [];
  permanentOnly = true;
  assert.equal((await upnp(location, '192.168.1.20', 4000, 4000, 7200)).mapping?.externalPort, 4000, 'a router that keeps mappings until told otherwise');
  calls.length = 0;
  assert.deepEqual(await upnp(location, '192.168.1.20', 4000, 4000, 7200, { ipv6: '2a02:1234::5', ipv6Only: true }), { mapping: null, ipv6Opened: true, pinhole: 7 });
  assert.deepEqual(calls.map((c) => c.action), ['AddPinhole'], 'only the IPv6 opening, when another protocol mapped the port');
  // The opening made last time is renewed, not made again; one the router forgot is made afresh; and it goes with the port.
  calls.length = 0;
  assert.equal((await upnp(location, '192.168.1.20', 4000, 4000, 7200, { ipv6: '2a02:1234::5', ipv6Only: true, pinhole: 7 })).pinhole, 7);
  assert.equal((await upnp(location, '192.168.1.20', 4000, 4000, 7200, { ipv6: '2a02:1234::5', ipv6Only: true, pinhole: 3 })).pinhole, 7);
  assert.deepEqual(calls.map((c) => c.action), ['UpdatePinhole', 'UpdatePinhole', 'AddPinhole']);
  calls.length = 0;
  await upnp(location, '192.168.1.20', 4000, 4000, 0, { pinhole: 7 });
  assert.deepEqual(calls.map((c) => c.action), ['DeletePortMapping', 'DeletePinhole']);
  calls.length = 0;
  await upnp(location, '192.168.1.20', 4000, 4000, 0);
  assert.deepEqual(calls.map((c) => c.action), ['DeletePortMapping']);
  assert.deepEqual(await upnp(location, '192.168.1.20"><x', 4000, 4000, 7200), { mapping: null, ipv6Opened: false, pinhole: null }, 'only a real address is ever put in a request');
  taken = [4000, 4001, 4002];
  permanentOnly = false;
  assert.equal((await upnp(location, '192.168.1.20', 4000, 4000, 7200)).mapping, null, 'three ports tried, then it gives up');
  server.close();
  assert.deepEqual(await upnp(location, '192.168.1.20', 4000, 4000, 7200), { mapping: null, ipv6Opened: false, pinhole: null }, 'no router there');
});

test('UPnP: only the router itself is believed, and a description made to stall Muse does not', async () => {
  const answer = (location: string, st = 'urn:schemas-upnp-org:device:InternetGatewayDevice:1') => Buffer.from(`HTTP/1.1 200 OK\r\nST: ${st}\r\nLOCATION: ${location}\r\n\r\n`);
  const gw = '192.168.1.1';
  assert.equal(upnpLocation(answer('http://192.168.1.1:5000/desc.xml'), gw, gw), 'http://192.168.1.1:5000/desc.xml');
  // Any device on the network can answer a search. One that is not the router is not believed, wherever it points:
  // Muse would otherwise fetch, and send requests to, an address of that device's choosing.
  assert.equal(upnpLocation(answer('http://192.168.1.66:8080/desc.xml'), '192.168.1.66', gw), null);
  assert.equal(upnpLocation(answer('http://192.168.1.1:5000/desc.xml'), '192.168.1.66', gw), null, 'nor one that names the router');
  assert.equal(upnpLocation(answer('http://172.17.0.2:2375/containers/json'), gw, gw), null, 'the router is asked only at its own address');
  assert.equal(upnpLocation(answer('http://203.0.113.9/desc.xml'), '203.0.113.9', '203.0.113.9'), null);
  assert.equal(upnpLocation(answer('https://192.168.1.1/desc.xml'), gw, gw), null);
  assert.equal(upnpLocation(answer('http://192.168.1.1/desc.xml', 'urn:schemas-upnp-org:device:MediaRenderer:1'), gw, gw), null);
  assert.equal(upnpLocation(Buffer.from('nonsense'), gw, gw), null);

  // 250 KB of opening tags with no closing one: a pattern that hunts for the close took seconds on this.
  const server = http.createServer((_req, res) => res.end('<service>'.repeat(27_000)));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const started = Date.now();
  assert.equal((await upnp(`http://127.0.0.1:${(server.address() as AddressInfo).port}/desc.xml`, '192.168.1.20', 4000, 4000, 7200)).mapping, null);
  assert.ok(Date.now() - started < 1000, `read in ${Date.now() - started} ms`);
  server.close();
});

test('the Network page’s answers: what is open, what a test from outside found, and failures counted here', { skip }, async () => {
  const asked: { path: string; body: Record<string, unknown> }[] = [];
  let verdict: (body: Record<string, unknown>) => Promise<object> | object = () => ({ reachable: true, address: '203.0.113.7' });
  const agg = { json: async (path: string, body: Record<string, unknown>) => { asked.push({ path, body }); return verdict(body); } } as unknown as Aggregator;
  let router: Mapping | null = { protocol: 'pcp', externalPort: 4000, externalAddress: '203.0.113.7', lifetimeSec: 7200 };
  const opened: number[] = [];
  const asks: { externalPort: number; lifetimeSec: number; nonce: string; pinhole: number | null | undefined }[] = [];
  let slow = 0;
  const make = (extra: object = {}) => remoteAccess(db, {
    agg, port: 4000, host: '0.0.0.0', serverId: async () => 'muse-srv-test',
    addresses: async () => ({ lan: '192.168.1.20', ipv6: ['2a02:1234::5'] }),
    open: async ({ externalPort, lifetimeSec, nonce, pinhole }) => {
      opened.push(lifetimeSec);
      asks.push({ externalPort, lifetimeSec, nonce: nonce!.toString('hex'), pinhole });
      if (slow) await new Promise((r) => setTimeout(r, slow));
      return { mapping: lifetimeSec && router ? { ...router, externalPort: router.externalPort || externalPort } : null, ipv6Opened: false, pinhole: lifetimeSec && router ? 7 : null };
    },
    ...extra,
  });
  const remote = make();
  const app = buildApp({ db, remoteAccess: remote });
  const pw = await hashPassword('a password');
  await db.query(`insert into app_user (username, password_hash, roles) values ('owner', $1, '{admin}'), ('member', $1, '{request}')`, [pw]);
  const as = async (who: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const [owner, member] = [await as('owner'), await as('member')];
  const get = async () => (await app.inject({ url: '/api/v1/network/remote-access', headers: owner })).json();
  const put = async (payload: object) => { const r = await app.inject({ method: 'PUT', url: '/api/network/remote-access', headers: owner, payload }); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const runTest = async () => (await app.inject({ method: 'POST', url: '/api/network/remote-access/test', headers: owner })).json();

  // Only an admin sees or changes any of it.
  assert.equal((await app.inject({ url: '/api/network/remote-access', headers: member })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/network/remote-access', headers: member, payload: { portMapping: true } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/network/remote-access/test', headers: member })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/network/remote-access' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/network/remote-access', headers: owner, payload: { externalPort: 70000 } })).statusCode, 400);

  // Nothing is asked of the router until the owner turns it on.
  const first = await get();
  assert.deepEqual([first.state, first.settings, first.mapping, opened], ['off', { portMapping: false, externalPort: null, register: false }, null, []]);
  assert.deepEqual([first.ipv6, first.tests, first.cloud], [{ addresses: ['2a02:1234::5'], firewallOpened: false }, { tests: 0, failed: 0, lastFailure: null }, true]);

  const on = await put({ portMapping: true });
  assert.deepEqual([on.state, on.mapping], ['open', { protocol: 'pcp', externalPort: 4000, externalAddress: '203.0.113.7' }]);
  assert.match(on.message, /port 4000 to Muse at 203\.0\.113\.7.*not been tested/);
  assert.equal(asked.length, 0, 'the cloud hears nothing until asked to test or to keep the address');
  assert.equal((await app.inject({ url: '/api/auth/reachability/x' })).statusCode, 404, 'nothing to learn from the public route outside a test');

  // A test from outside: the cloud is given the port and a made-up value, and must ask Muse for that value.
  verdict = async (body) => {
    const nonce = String(body.nonce);
    assert.equal((await app.inject({ url: `/api/v1/auth/reachability/${nonce}` })).statusCode, 200, 'public, while the test waits');
    assert.equal((await app.inject({ url: `/api/auth/reachability/${'x'.repeat(nonce.length)}` })).statusCode, 404);
    return { reachable: true, address: '203.0.113.7' };
  };
  const tested = await runTest();
  assert.deepEqual([tested.state, tested.test.reachable, tested.tests.tests, tested.tests.failed], ['reachable', true, 1, 0]);
  assert.match(tested.message, /reached directly from outside at 203\.0\.113\.7, port 4000/);
  assert.deepEqual([asked[0]!.path, asked[0]!.body.port, asked[0]!.body.ipv6], ['/v1/remote/reachability', 4000, ['2a02:1234::5']]);
  assert.equal((await app.inject({ url: `/api/auth/reachability/${String(asked[0]!.body.nonce)}` })).statusCode, 404, 'the value works only during its test');

  // A failed test is counted, with the reason, on this server.
  verdict = () => ({ reachable: false, reason: 'The connection timed out.' });
  const failed = await runTest();
  assert.deepEqual([failed.state, failed.test.reason, failed.tests.tests, failed.tests.failed, failed.tests.lastFailure.reason], ['open', 'The connection timed out.', 2, 1, 'The connection timed out.']);
  // A test that could not be run at all is not a failure of the home's connection.
  verdict = () => { throw Object.assign(new Error('Not found on TMDB'), { statusCode: 404 }); }; // what the cloud client really throws
  const unrun = await runTest();
  assert.deepEqual([unrun.test.reachable, unrun.tests.tests, unrun.tests.failed], [null, 2, 1]);
  assert.match(unrun.test.reason, /cannot run this test yet/);

  // No public address: said plainly, with what to do instead.
  router = { protocol: 'upnp', externalPort: 4000, externalAddress: '100.70.1.2', lifetimeSec: 7200 };
  await remote.refresh();
  const shared = await get();
  assert.equal(shared.state, 'no-public-address');
  assert.match(shared.message, /no public address: your internet provider shares one address/);
  assert.match(shared.help, /Tailscale.*reverse proxy/);
  router = { protocol: 'upnp', externalPort: 4000, externalAddress: '192.168.0.2', lifetimeSec: 7200 };
  await remote.refresh();
  assert.match((await get()).message, /behind another router/);
  router = null;
  await remote.refresh();
  const silent = await get();
  assert.equal(silent.state, 'no-router');
  assert.match(silent.help, /UPnP.*by hand.*host networking/);
  // A port forwarded by hand stands in for the router's answer.
  assert.equal((await put({ externalPort: 8443 })).state, 'no-router');
  assert.equal((await put({ portMapping: false })).state, 'open');
  verdict = () => ({ reachable: true, address: '203.0.113.7' });
  assert.equal((await runTest()).state, 'reachable');
  assert.equal(asked.at(-1)!.body.port, 8443);

  // The address goes to the cloud only once the owner says so, and is taken back when they change their mind.
  assert.ok(!asked.some((a) => a.path === '/v1/remote/address'));
  verdict = () => ({ ok: true });
  const kept = await put({ register: true });
  assert.equal(kept.registered.ok, true);
  assert.deepEqual(asked.at(-1), { path: '/v1/remote/address', body: { serverId: 'muse-srv-test', port: 8443, ipv6: ['2a02:1234::5'], reachable: true } });
  await put({ register: false });
  assert.deepEqual(asked.at(-1), { path: '/v1/remote/address', body: { serverId: 'muse-srv-test', remove: true } });

  // Turning the switch off gives the port back to the router, and what a test found through that port no longer holds.
  router = { protocol: 'pcp', externalPort: 0, externalAddress: '203.0.113.7', lifetimeSec: 7200 }; // 0: the router gives the port asked for
  await put({ portMapping: true, externalPort: null });
  verdict = () => ({ reachable: true, address: '203.0.113.7' });
  assert.equal((await runTest()).state, 'reachable');
  opened.length = 0;
  const off = await put({ portMapping: false });
  assert.deepEqual([opened, off.state, off.test], [[0], 'off', null]);

  // The router is told the same value on every renewal and when the port goes back (PCP refuses any other), and the
  // IPv6 opening it made is named so that it is renewed and removed rather than piling up.
  asks.length = 0;
  await put({ portMapping: true });
  await remote.refresh();
  await put({ portMapping: false });
  assert.deepEqual(asks.map((a) => [a.externalPort, a.lifetimeSec, a.pinhole]), [[4000, 7200, null], [4000, 7200, 7], [4000, 0, 7]]);
  assert.equal(new Set(asks.map((a) => a.nonce)).size, 1);
  assert.match(asks[0]!.nonce, /^[0-9a-f]{24}$/);

  // Another port asked for while one is open: the old one goes back first.
  await put({ portMapping: true });
  asks.length = 0;
  await put({ externalPort: 8443 });
  assert.deepEqual(asks.map((a) => [a.externalPort, a.lifetimeSec]), [[4000, 0], [8443, 7200]]);
  assert.equal((await get()).mapping.externalPort, 8443);

  // A change made while the router is still being asked is not lost: off means the port ends up given back.
  await put({ portMapping: false, externalPort: null });
  asks.length = 0;
  slow = 60;
  const turningOn = remote.save({ portMapping: true });
  while (!asks.length) await new Promise((r) => setTimeout(r, 2)); // the router is being asked, with the switch on
  await Promise.all([turningOn, remote.save({ portMapping: false })]);
  slow = 0;
  const last = await get();
  assert.deepEqual([asks.map((a) => a.lifetimeSec), last.state, last.mapping], [[7200, 0], 'off', null]);

  // Two tests asked for at once are one test: the second waits for the first's answer instead of spoiling it.
  await put({ externalPort: 8443 });
  const before = asked.length;
  const ran = (await get()).tests.tests;
  let answerNow!: () => void;
  const held = new Promise<void>((r) => { answerNow = r; });
  verdict = () => held.then(() => ({ reachable: true, address: '203.0.113.7' }));
  const both = [remote.test(), remote.test()];
  while (asked.length === before) await new Promise((r) => setTimeout(r, 2));
  answerNow();
  const [one, other] = await Promise.all(both);
  assert.deepEqual([one!.reachable, other === one, asked.length - before, (await get()).tests.tests - ran], [true, true, 1, 1]);
  // The cloud answering nonsense is a failed test, not a crash.
  verdict = () => null as never;
  assert.equal((await runTest()).test.reachable, false);
  await put({ externalPort: null });

  // The cloud away when the address is to be taken out: said, remembered, and done on the next round.
  verdict = () => ({ ok: true });
  await put({ register: true });
  verdict = (body) => { if (body.remove) throw Object.assign(new Error('The MUSE aggregator is unavailable'), { statusCode: 502 }); return { ok: true }; };
  const stuck = await put({ register: false });
  assert.match(stuck.registered.error, /could not be reached to take this server’s address out.*try again/);
  verdict = () => ({ ok: true });
  await remote.register();
  assert.deepEqual([asked.at(-1)!.body, (await get()).registered], [{ serverId: 'muse-srv-test', remove: true }, null]);
  const count = asked.length;
  await remote.register();
  assert.equal(asked.length, count, 'and then no more is said');
  // The database away when the address is due: logged, never a crash (this runs on a timer with nobody to catch it).
  const logged: string[] = [];
  const broken = remoteAccess({ query: async () => { throw new Error('database is away'); } } as never, { agg, serverId: async () => 'x', log: (m) => logged.push(m) });
  await broken.register();
  assert.equal(await broken.refresh(), false);
  assert.equal(logged.length, 2);
  await app.close();

  // Muse restarted with a port still open at the router: it is found in the database and given back.
  await remote.save({ portMapping: true });
  await db.query(`update setting set value = jsonb_set(value, '{portMapping}', 'false') where key = 'remoteAccess'`); // turned off while Muse was not running
  asks.length = 0;
  const restarted = make();
  await restarted.refresh();
  assert.deepEqual(asks.map((a) => [a.externalPort, a.lifetimeSec, a.pinhole]), [[4000, 0, 7]]);
  await restarted.refresh();
  assert.equal(asks.length, 1, 'given back once');
  // Muse stopping gives the port back; the next start asks for it again.
  await restarted.save({ portMapping: true });
  asks.length = 0;
  await restarted.stop();
  await restarted.stop();
  assert.deepEqual(asks.map((a) => a.lifetimeSec), [0]);
  await make().refresh();
  assert.deepEqual(asks.map((a) => a.lifetimeSec), [0, 7200]);
  await remote.save({ portMapping: false });

  // Listening on this computer only: nothing can come in, and the router is not asked.
  opened.length = 0;
  const shut = make({ host: '127.0.0.1' });
  await shut.save({ portMapping: true });
  const closed = await shut.status();
  assert.deepEqual([closed.state, closed.localOnly, opened], ['local-only', true, []]);
  assert.match(closed.help!, /HOST to 0\.0\.0\.0/);
  // Unless a reverse proxy on this computer passes connections on: then its port can be entered and tested.
  await shut.save({ externalPort: 443 });
  assert.match((await shut.status()).message, /You told Muse that port 443 is forwarded/);
  verdict = () => ({ reachable: true, address: '203.0.113.7' });
  await shut.test();
  assert.deepEqual([(await shut.status()).state, opened], ['reachable', []]);
  await shut.save({ externalPort: null, portMapping: false });
  // With Muse's cloud turned off there is nothing outside to ask.
  const alone = remoteAccess(db, { port: 4000, host: '0.0.0.0', addresses: async () => ({ lan: '192.168.1.20', ipv6: [] }), open: async () => ({ mapping: null, ipv6Opened: false, pinhole: null }) });
  const counted = (await alone.status()).tests;
  assert.match((await alone.test()).reason!, /cloud is turned off/);
  assert.deepEqual((await alone.status()).tests, counted, 'and it is not counted');
});
