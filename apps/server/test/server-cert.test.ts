import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, X509Certificate } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { parseMobilePairingUri } from '@muse/music-protocol';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { acceptTlsOnSamePort } from '../src/local-tls.ts';
import { certificateInfo, selfSigned, serverCert } from '../src/server-cert.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('server_cert')); });
after(async () => { if (url) await drop(); });

const newKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

test('the certificate Muse makes for itself is one any TLS library reads, signed by its own key', () => {
  const key = newKey();
  const pem = selfSigned(key, 'Muse server', new Date('2026-01-01T00:00:00Z'), new Date('2046-01-01T00:00:00Z'));
  const x = new X509Certificate(pem);
  assert.equal(x.subject, 'CN=Muse server');
  assert.equal(x.issuer, 'CN=Muse server');
  assert.ok(x.verify(x.publicKey), 'signed by the key it carries');
  assert.ok(x.checkPrivateKey(createPrivateKey(key)), 'and that key is ours');
  tls.createSecureContext({ key, cert: pem }); // and TLS takes the pair
  assert.deepEqual([new Date(x.validFrom).toISOString(), new Date(x.validTo).toISOString()], ['2026-01-01T00:00:00.000Z', '2046-01-01T00:00:00.000Z']);
  // After 2049 the date is written the long way; it must still read back right.
  assert.equal(new Date(new X509Certificate(selfSigned(key, 'Muse server', new Date('2049-06-01T00:00:00Z'), new Date('2069-06-01T12:30:00Z'))).validTo).toISOString(), '2069-06-01T12:30:00.000Z');
  const info = certificateInfo(pem);
  assert.equal(info.sha256, x.fingerprint256.replaceAll(':', '').toLowerCase());
  assert.equal(info.spkiSha256, createHash('sha256').update(x.publicKey.export({ type: 'spki', format: 'der' })).digest('base64'));
  assert.notEqual(certificateInfo(selfSigned(newKey(), 'Muse server', new Date(), new Date(Date.now() + 1e10))).spkiSha256, info.spkiSha256);
});

test('a server keeps one certificate, hands its fingerprint to a device at pairing, and shows it to a connection by address', { skip }, async () => {
  const own = await serverCert(db);
  const again = await serverCert(db);
  assert.equal(again.info.sha256, own.info.sha256, 'made once, then kept');
  // Read as text: jsonb values are unsealed as they are read (secrets.ts openFields), so this is what is really stored.
  const stored = (await db.query(`select value::text as raw from setting where key = 'serverCert'`)).rows[0].raw as string;
  assert.ok(stored.includes('"v1:') && !stored.includes('PRIVATE KEY'), 'the key is stored sealed');
  assert.ok(Date.parse(own.info.notAfter) - Date.now() > 19 * 365 * 86_400_000);
  // Close to running out: a new certificate around the same key, so what apps pinned still matches.
  await db.query(`update setting set value = jsonb_set(value, '{cert}', to_jsonb($1::text)) where key = 'serverCert'`, [selfSigned(own.key, 'Muse server', new Date(Date.now() - 1e9), new Date(Date.now() + 30 * 86_400_000))]);
  const renewed = await serverCert(db);
  assert.deepEqual([renewed.info.spkiSha256, renewed.info.sha256 === own.info.sha256, Date.parse(renewed.info.notAfter) - Date.now() > 19 * 365 * 86_400_000], [own.info.spkiSha256, false, true]);

  const app = buildApp({ db, serverCert: renewed });
  const pin = { sha256: renewed.info.sha256, spkiSha256: renewed.info.spkiSha256 };

  // Public: a certificate is shown to anyone who connects.
  const served = await app.inject({ url: '/api/v1/auth/server-certificate' });
  assert.equal(served.statusCode, 200);
  assert.deepEqual([served.json().sha256, served.json().spkiSha256, certificateInfo(served.json().pem).sha256], [pin.sha256, pin.spkiSha256, pin.sha256]);
  assert.ok(!served.body.includes('PRIVATE KEY'));

  // A TV signed in by code is told the fingerprint with its token.
  await db.query(`insert into app_user (username, password_hash, roles) values ('amy', $1, '{request}')`, [await hashPassword('a password')]);
  const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'amy', password: 'a password' } })).headers['set-cookie']).split(';')[0]!;
  const started = (await app.inject({ method: 'POST', url: '/api/auth/device/start', payload: { clientDeviceId: 'tv', deviceName: 'TV', platform: 'tvos' } })).json();
  assert.equal((await app.inject({ method: 'POST', url: '/api/devices/sign-in/approve', headers: { cookie }, payload: { userCode: started.userCode } })).statusCode, 200);
  const signedIn = (await app.inject({ method: 'POST', url: '/api/auth/device/poll', payload: { deviceCode: started.deviceCode } })).json();
  assert.deepEqual(signedIn.server, { certificate: pin });

  // A phone pairing by QR code reads it from the code itself, and again from both answers.
  const pair = await app.inject({ method: 'POST', url: '/api/music/mobile/pair', headers: { cookie, host: '192.168.1.20:4000' }, payload: {} });
  assert.equal(pair.statusCode, 201, pair.body);
  assert.deepEqual(pair.json().certificate, pin);
  const scanned = parseMobilePairingUri(pair.json().qrUri)!;
  assert.equal(Buffer.from(scanned.pin!, 'base64url').toString('base64'), pin.spkiSha256);
  const redeemed = await app.inject({ method: 'POST', url: '/api/auth/mobile/pair/redeem', payload: { code: scanned.code, clientDeviceId: 'phone', deviceName: 'Phone', platform: 'ios' } });
  assert.equal(redeemed.statusCode, 200, redeemed.body);
  assert.deepEqual(redeemed.json().certificate, pin);
  assert.equal(parseMobilePairingUri(pair.json().qrUri.replace(/pin=[^&]+/, 'pin=short'))!.pin, undefined, 'a pin that is not a fingerprint is not passed on');

  // On the wire: the same port answers plain HTTP and TLS, and TLS by address shows the pinned certificate.
  await app.listen({ port: 0, host: '127.0.0.1' });
  const lanKey = newKey();
  const lanCert = selfSigned(lanKey, 'local https', new Date(Date.now() - 1e6), new Date(Date.now() + 1e10));
  acceptTlsOnSamePort(app.server, () => tls.createSecureContext({ key: lanKey, cert: lanCert }), renewed, () => 'abc.lan.example');
  const port = (app.server.address() as AddressInfo).port;
  const plain = await new Promise<number>((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: '/api/v1/health', agent: false }, (res) => { res.resume(); resolve(res.statusCode!); }).on('error', reject); });
  assert.equal(plain, 200, 'plain HTTP still answers');
  // An app trusts the connection only when the certificate shown is the one from pairing: nothing else vouches for it.
  const secure = await new Promise<{ shown: string; answer: string }>((resolve, reject) => {
    const sock = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      const shown = sock.getPeerX509Certificate()!.fingerprint256.replaceAll(':', '').toLowerCase();
      if (shown !== pin.sha256) return sock.destroy(new Error('not the server that was paired'));
      let answer = '';
      sock.on('data', (c) => { answer += c; }).on('end', () => resolve({ shown, answer }));
      sock.write('GET /api/v1/health HTTP/1.1\r\nHost: muse\r\nConnection: close\r\n\r\n');
    }).on('error', reject);
  });
  assert.equal(secure.shown, pin.sha256);
  assert.match(secure.answer, /^HTTP\/1\.1 200 /, 'the API answers over the pinned connection');
  // Another server at that address (or someone in between) would show another certificate, with another fingerprint.
  assert.notEqual(certificateInfo(selfSigned(newKey(), 'Muse server', new Date(Date.now() - 1e6), new Date(Date.now() + 1e10))).sha256, secure.shown);
  // Which certificate a client sees goes by the name it asks for: the local HTTPS name gets that certificate; the
  // owner's own domain pointed at this port gets the pinned one, like a connection by address.
  // (Each connection asks for a page and is closed by the server: one dropped mid-handshake is held for ten seconds.)
  const shownTo = (servername: string) => new Promise<string>((resolve, reject) => {
    const sock = tls.connect({ host: '127.0.0.1', port, servername, rejectUnauthorized: false }, () => {
      const shown = sock.getPeerX509Certificate()!.fingerprint256.replaceAll(':', '').toLowerCase();
      sock.on('data', () => undefined).on('end', () => resolve(shown));
      sock.write('GET /api/v1/health HTTP/1.1\r\nHost: muse\r\nConnection: close\r\n\r\n');
    }).on('error', reject);
  });
  assert.deepEqual([await shownTo('home.example.org'), await shownTo('abc.lan.example'), await shownTo('ABC.lan.example')], [pin.sha256, certificateInfo(lanCert).sha256, certificateInfo(lanCert).sha256]);
  await app.close();

});

test('a damaged certificate is signed again around the same key; a key that cannot be opened is kept, not replaced', { skip }, async () => {
  const first = await serverCert(db);
  // A certificate that cannot be read is signed again around the same key: what apps pinned still matches.
  await db.query(`update setting set value = jsonb_set(value, '{cert}', '"not a certificate"') where key = 'serverCert'`);
  const resigned = await serverCert(db);
  assert.equal(resigned.info.spkiSha256, first.info.spkiSha256);
  // The secret key changed (a restore onto another machine): the stored key is not thrown away. The server starts,
  // says so, and shows a certificate apps will refuse, until the old secret is back.
  const kept = (await db.query(`select value::text as raw from setting where key = 'serverCert'`)).rows[0].raw as string;
  await db.query(`update setting set value = jsonb_set(value, '{key}', '"v1:${Buffer.alloc(64, 7).toString('base64')}"') where key = 'serverCert'`);
  const said: string[] = [];
  const temporary = await serverCert(db, (m) => said.push(m));
  assert.notEqual(temporary.info.spkiSha256, first.info.spkiSha256);
  assert.match(said.join(), /could not be opened.*temporary certificate/);
  assert.match((await db.query(`select value::text as raw from setting where key = 'serverCert'`)).rows[0].raw, /"v1:BwcH/, 'nothing was written over');
  await db.query(`update setting set value = $1::jsonb where key = 'serverCert'`, [kept]);
  assert.equal((await serverCert(db)).info.sha256, resigned.info.sha256, 'the old secret back, the pinned certificate back');
});
