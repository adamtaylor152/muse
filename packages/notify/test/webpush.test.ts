import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { encryptPayload, generateVapidKeys, send, testChannel, vapidJwt, type FetchFn } from '../src/index.ts';

const hkdf = (salt: Buffer, ikm: Buffer, info: string | Buffer, len: number) => Buffer.from(hkdfSync('sha256', ikm, salt, info, len));

/** Receiver-side RFC 8291 decryption, written independently of the sender. */
function decrypt(body: Buffer, ua: ReturnType<typeof createECDH>, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  assert.equal(rs, 4096);
  assert.equal(idlen, 65);
  const ecdhSecret = ua.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]);
  const ikm = hkdf(auth, ecdhSecret, info, 32);
  const cek = hkdf(salt, ikm, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdf(salt, ikm, 'Content-Encoding: nonce\0', 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  const end = plain.lastIndexOf(2);
  assert.ok(plain.subarray(end + 1).every((b) => b === 0), 'padding is zeros');
  return plain.subarray(0, end).toString('utf8');
}

function browser() {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = randomBytes(16);
  return { ua, auth, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
}

function verifyJwt(jwt: string, publicKey: string) {
  const [h, p, s] = jwt.split('.');
  const pub = Buffer.from(publicKey, 'base64url');
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  const ok = verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url'));
  return { ok, header: JSON.parse(Buffer.from(h!, 'base64url').toString()), payload: JSON.parse(Buffer.from(p!, 'base64url').toString()) };
}

test('generateVapidKeys returns raw P-256 keys', () => {
  const k = generateVapidKeys();
  assert.equal(Buffer.from(k.publicKey, 'base64url').length, 65);
  assert.equal(Buffer.from(k.privateKey, 'base64url').length, 32);
});

test('encrypted payload decrypts with the receiver-side derivation', () => {
  const b = browser();
  const msg = JSON.stringify({ title: 'Héllo', body: 'x'.repeat(500) });
  assert.equal(decrypt(encryptPayload(Buffer.from(msg), b.keys), b.ua, b.auth), msg);
});

test('VAPID JWT verifies with the public key', () => {
  const k = generateVapidKeys();
  const now = new Date('2026-12-07T00:00:00Z');
  const v = verifyJwt(vapidJwt('https://push.example', 'mailto:admin@example.com', k, now), k.publicKey);
  assert.equal(v.ok, true);
  assert.deepEqual(v.header, { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(v.payload, { aud: 'https://push.example', exp: now.getTime() / 1000 + 43200, sub: 'mailto:admin@example.com' });
});

test('webpush channel posts encrypted body with VAPID headers', async () => {
  const b = browser();
  const vapid = { ...generateVapidKeys(), subject: 'mailto:admin@example.com' };
  let seen: { url: string; init: RequestInit } | undefined;
  const fetch = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response(null, { status: 201 }); }) as unknown as FetchFn;
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: b.keys };
  await send({ type: 'webpush', subscription: sub, vapid, urgency: 'high' }, { title: 'T', body: 'B' },
    { type: 'imported', title: 'X', url: 'http://muse/x', imageUrl: 'http://img' }, { fetch });
  const h = seen!.init.headers as Record<string, string>;
  assert.equal(seen!.url, sub.endpoint);
  assert.equal(h['content-encoding'], 'aes128gcm');
  assert.equal(h.ttl, '86400');
  assert.equal(h.urgency, 'high');
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(h.authorization!);
  assert.equal(m![2], vapid.publicKey);
  const v = verifyJwt(m![1]!, vapid.publicKey);
  assert.equal(v.ok, true);
  assert.equal(v.payload.aud, 'https://fcm.googleapis.com');
  const payload = JSON.parse(decrypt(Buffer.from(seen!.init.body as Uint8Array), b.ua, b.auth));
  assert.deepEqual(payload, { type: 'imported', title: 'T', body: 'B', url: 'http://muse/x', image: 'http://img' });
});

test('expired subscription reports a plain error', async () => {
  const fetch = (async () => new Response(null, { status: 410 })) as unknown as FetchFn;
  const r = await testChannel({ type: 'webpush', subscription: { endpoint: 'https://push.example/x', keys: browser().keys }, vapid: { ...generateVapidKeys(), subject: 'mailto:a@b.c' } }, { fetch });
  assert.deepEqual(r, { ok: false, error: 'This browser subscription has expired. Turn notifications on again in that browser.' });
});
