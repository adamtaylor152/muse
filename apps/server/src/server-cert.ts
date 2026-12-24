// The server's own certificate, so an app that paired at home can recognise the same server from outside without a
// domain name or a public certificate. The app learns the fingerprint when it pairs (in the QR code, or in the answer
// to an approved sign-in code) and from then on trusts only a connection that shows that certificate.
//
// It is self-signed on purpose: nothing vouches for it except having been seen at pairing. A browser cannot pin a
// certificate, so this does nothing for the web app away from home; that still needs a domain or Tailscale.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { getSetting, setSetting } from './jobs.ts';
import { ALG_ECDSA_SHA256, OID_CN, seq, tlv } from './local-tls.ts';
import { seal, unseal } from './secrets.ts';

const YEARS = 20; // pinned by apps, so replacing it means pairing every device again: make it last
const DAY = 86_400_000;

/** A self-signed X.509 certificate for an EC P-256 key (DER by hand, like the CSR in local-tls.ts: Node cannot make one). */
export function selfSigned(keyPem: string, name: string, notBefore: Date, notAfter: Date): string {
  const key = createPrivateKey(keyPem);
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
  // Dates up to 2049 are written with a two-digit year, later ones with four (RFC 5280).
  const time = (d: Date) => {
    const s = `${d.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`;
    return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(s.slice(2))) : tlv(0x18, Buffer.from(s));
  };
  const serial = randomBytes(9);
  serial[0] = (serial[0]! & 0x7f) | 0x01; // a positive number with no leading zero
  const who = seq(tlv(0x31, seq(OID_CN, tlv(0x0c, Buffer.from(name)))));
  const tbs = seq(tlv(0xa0, Buffer.from([0x02, 0x01, 0x02])), tlv(0x02, serial), ALG_ECDSA_SHA256, who, seq(time(notBefore), time(notAfter)), who, spki);
  const der = seq(tbs, ALG_ECDSA_SHA256, tlv(0x03, Buffer.from([0]), sign('sha256', tbs, key)));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`;
}

/** What an app keeps from pairing: either value identifies the certificate; the key's survives a renewed certificate. */
export type CertificateInfo = {
  /** SHA-256 of the certificate, lower-case hex. */
  sha256: string;
  /** SHA-256 of the certificate's public key (SubjectPublicKeyInfo), base64: the usual form for pinning. */
  spkiSha256: string;
  notAfter: string;
};
export const certificateInfo = (pem: string): CertificateInfo => {
  const x = new X509Certificate(pem);
  return {
    sha256: createHash('sha256').update(x.raw).digest('hex'),
    spkiSha256: createHash('sha256').update(x.publicKey.export({ type: 'spki', format: 'der' })).digest('base64'),
    notAfter: new Date(x.validTo).toISOString(),
  };
};

type Stored = { key?: string; cert?: string };
export type ServerCert = Awaited<ReturnType<typeof serverCert>>;

/**
 * This server's key and certificate (settings key `serverCert`, the key sealed), made the first time they are asked
 * for. The key is the server's identity to every paired app, so it is only ever replaced when there is none.
 */
export async function serverCert(db: pg.Pool, log: (msg: string) => void = console.error) {
  // Read as text and opened here: the database layer opens sealed values as it reads them (secrets.ts), and one it
  // cannot open would fail the read, and with it the start of the server.
  const raw = (await db.query<{ raw: string }>(`select value::text as raw from setting where key = 'serverCert'`)).rows[0]?.raw;
  const stored: Stored = raw ? JSON.parse(raw) : {};
  const newKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const around = (key: string) => {
    const cert = selfSigned(key, 'Muse server', new Date(Date.now() - DAY), new Date(Date.now() + YEARS * 365 * DAY));
    return { key, cert, info: certificateInfo(cert) };
  };
  let key: string | undefined;
  if (stored.key) {
    try {
      key = unseal(stored.key);
      createPrivateKey(key);
    } catch {
      // The secret that sealed it is not the one in use (a restore onto another machine, a wrong MUSE_SECRET_KEY).
      // The stored key is left alone: with the right secret back, the same certificate is back. Until then this run
      // gets a certificate of its own, which paired apps will rightly refuse.
      log('The server certificate’s key could not be opened: the secret key (MUSE_SECRET_KEY or secret.key) is not the one that sealed it. Using a temporary certificate for this run; apps that paired before will not connect from outside until the old secret key is put back, or they pair again after the stored certificate is removed.');
      return around(newKey());
    }
  }
  if (key && stored.cert) {
    try {
      const info = certificateInfo(stored.cert);
      // A year before it runs out, apps are still holding the old one: keep the key (its fingerprint stays) and renew around it.
      if (Date.parse(info.notAfter) - Date.now() > 365 * DAY) return { key, cert: stored.cert, info };
    } catch { /* the certificate is unreadable but the key is fine: sign a new one around it, and pins still match */ }
  }
  const made = around(key ?? newKey());
  await setSetting(db, 'serverCert', { key: seal(made.key), cert: made.cert } satisfies Stored);
  return made;
}

export function serverCertRoutes(app: FastifyInstance, { cert }: { cert: () => Promise<ServerCert> }) {
  /**
   * The certificate this server shows to an app that connects by address. Public: a certificate is shown to anyone
   * who connects. An app should take the fingerprint from pairing, done at home, not from here over an untrusted network.
   */
  app.get('/api/auth/server-certificate', async (_req, reply) => {
    const { cert: pem, info } = await cert();
    return reply.header('cache-control', 'no-store').send({ ...info, pem });
  });
}
