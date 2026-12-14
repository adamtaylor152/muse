import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';
import { NotifyError, request, type FetchFn } from './http.ts';
import type { PushSubscription, VapidKeys } from './types.ts';

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const fromB64u = (s: string) => Buffer.from(s, 'base64url');
const hkdf = (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) => Buffer.from(hkdfSync('sha256', ikm, salt, info, len));

/** New VAPID key pair: P-256, base64url raw keys (65-byte uncompressed public, 32-byte private). */
export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(pad32(ecdh.getPrivateKey())) };
}

// getPrivateKey() drops leading zero bytes (1 key in 256); keys are stored and signed at the full 32 bytes JWK specifies.
const pad32 = (b: Buffer) => (b.length >= 32 ? b : Buffer.concat([Buffer.alloc(32 - b.length), b]));

/**
 * RFC 8291 message encryption with the RFC 8188 aes128gcm content coding (single record).
 * `asKeys`/`salt` are injectable for tests only.
 */
export function encryptPayload(
  payload: Uint8Array,
  sub: PushSubscription['keys'],
  opts: { salt?: Uint8Array; asPrivateKey?: Uint8Array } = {},
): Buffer {
  const uaPublic = fromB64u(sub.p256dh);
  const authSecret = fromB64u(sub.auth);
  const as = createECDH('prime256v1');
  if (opts.asPrivateKey) as.setPrivateKey(opts.asPrivateKey);
  else as.generateKeys();
  const asPublic = as.getPublicKey();
  const ecdhSecret = as.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const salt = Buffer.from(opts.salt ?? randomBytes(16));
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const rs = 4096;
  if (payload.length + 1 + 16 > rs - 86) throw new NotifyError('The push message is too large.', 'too_large');
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

/** RFC 8292 VAPID ES256 JWT for the push service origin. */
export function vapidJwt(audience: string, subject: string, keys: VapidKeys, now: Date = new Date()): string {
  const pub = fromB64u(keys.publicKey);
  const key = createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: b64u(pad32(fromB64u(keys.privateKey))), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
  const enc = (o: unknown) => b64u(Buffer.from(JSON.stringify(o)));
  const exp = Math.floor(now.getTime() / 1000) + 12 * 3600;
  const input = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: audience, exp, sub: subject })}`;
  return `${input}.${b64u(sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }))}`;
}

export interface WebPushOptions {
  subscription: PushSubscription;
  vapid: VapidKeys & { subject: string };
  payload: string;
  ttl?: number;
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
  fetch?: FetchFn;
  now?: Date;
}

export async function sendWebPush(o: WebPushOptions): Promise<void> {
  let audience: string;
  try {
    audience = new URL(o.subscription.endpoint).origin;
  } catch {
    throw new NotifyError('The browser subscription has an invalid address.', 'invalid');
  }
  const body = encryptPayload(Buffer.from(o.payload, 'utf8'), o.subscription.keys);
  const headers: Record<string, string> = {
    'content-encoding': 'aes128gcm',
    'content-type': 'application/octet-stream',
    ttl: String(o.ttl ?? 86_400),
    authorization: `vapid t=${vapidJwt(audience, o.vapid.subject, o.vapid, o.now)}, k=${o.vapid.publicKey}`,
  };
  if (o.urgency) headers.urgency = o.urgency;
  try {
    await request(o.fetch ?? fetch, 'The browser push service', o.subscription.endpoint, { method: 'POST', headers, body: new Uint8Array(body), redirect: 'error' });
  } catch (err) {
    if (err instanceof NotifyError && (err.code === 'http_404' || err.code === 'http_410')) {
      throw new NotifyError('This browser subscription has expired. Turn notifications on again in that browser.', 'gone');
    }
    throw err;
  }
}
