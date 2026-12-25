// Local HTTPS without setup: the MUSE aggregator gives this install its own name (<id>.lan.muse360.tv) pointing at the
// LAN address people's browsers already reach it on, plus a Let's Encrypt certificate for that name. Browsers then talk
// to this server directly over HTTPS on the home network (nothing goes through the cloud), which unlocks the browser
// features that need a secure page (the Picture-in-Picture mini player and others). The private key never leaves
// here: the aggregator only sees a CSR.
//
// HTTP and HTTPS share the one port (the first byte of a connection tells them apart), so Docker users don't have to
// publish another port. http://<ip>:4000 keeps working as the fallback when a router blocks the name (DNS rebinding
// protection).
import type { Aggregator } from '@muse/cache';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import * as tls from 'node:tls';
import type pg from 'pg';
import { can, isBrowserSession, startSession } from './auth.ts';
import { getSetting, setSetting } from './jobs.ts';
import { seal, unseal } from './secrets.ts';

const DAY = 86_400_000;
const RENEW_BEFORE_MS = 30 * DAY;

type Stored = { host?: string; ip?: string; key?: string; csr?: string; cert?: string; expiresAt?: string };

/** Private LAN IPv4 (RFC 1918 and CGNAT), the only addresses the aggregator will point a name at. */
export function isPrivateIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number) as [number, number, number, number];
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

// ---------- A PKCS#10 CSR for an EC P-256 key and one DNS name (DER by hand: Node has no CSR API) ----------
const len = (n: number) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
export const tlv = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
export const seq = (...p: Buffer[]) => tlv(0x30, ...p);
export const OID_CN = Buffer.from('0603550403', 'hex');
const OID_SAN = Buffer.from('0603551d11', 'hex');
const OID_EXT_REQ = Buffer.from('06092a864886f70d01090e', 'hex');
export const ALG_ECDSA_SHA256 = seq(Buffer.from('06082a8648ce3d040302', 'hex'));

export function makeCsr(host: string, keyPem: string): string {
  const key = createPrivateKey(keyPem);
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
  const name = seq(tlv(0x31, seq(OID_CN, tlv(0x0c, Buffer.from(host)))));
  const san = seq(OID_SAN, tlv(0x04, seq(tlv(0x82, Buffer.from(host)))));
  const attrs = tlv(0xa0, seq(OID_EXT_REQ, tlv(0x31, seq(san))));
  const info = seq(Buffer.from([0x02, 0x01, 0x00]), name, spki, attrs);
  const sig = sign('sha256', info, key); // DER-encoded ECDSA signature
  const der = seq(info, ALG_ECDSA_SHA256, tlv(0x03, Buffer.from([0]), sig));
  return `-----BEGIN CERTIFICATE REQUEST-----\n${der.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n$/, '')}\n-----END CERTIFICATE REQUEST-----\n`;
}

export type LocalTls = ReturnType<typeof localTls>;

/** Keeps this install's local HTTPS name and certificate (settings key `localTls`), renewing through the aggregator. */
export function localTls(db: pg.Pool, agg: Aggregator | undefined, { log = console.error }: { log?: (msg: string) => void } = {}) {
  let state: Stored = {};
  let ctx: tls.SecureContext | undefined;
  let busy: Promise<void> | undefined;
  let moving: Promise<unknown> = Promise.resolve(); // the latest change of address, done or not

  const load = async () => {
    state = (await getSetting<Stored>(db, 'localTls')) ?? {};
    ctx = undefined;
    if (state.key && state.cert) {
      try { ctx = tls.createSecureContext({ key: unseal(state.key), cert: state.cert }); } catch (err) { log(`Local HTTPS: stored certificate unusable (${(err as Error).message})`); }
    }
  };
  /** One change at a time, each made to what the last one left, and only believed once it is stored. */
  let saving: Promise<unknown> = Promise.resolve();
  const save = (change: (s: Stored) => Stored) => {
    const done = saving.then(async () => {
      const next = change(state);
      if (next === state) return;
      await setSetting(db, 'localTls', next);
      state = next;
    });
    saving = done.catch(() => undefined);
    return done;
  };

  /** Fetches or renews the certificate when there's a name and it's missing or due. */
  const ensureCert = () => (busy ??= (async () => {
    // Again when the name changed while its certificate was being made: that one is for a name that is no longer ours.
    for (let i = 0; i < 3 && !(await orderCert()); i++);
  })().catch((err) => log(`Local HTTPS: certificate not renewed (${(err as Error).message})`)).finally(() => { busy = undefined; }));
  /** True when there is nothing more to do. */
  const orderCert = async (): Promise<boolean> => {
    const { host } = state;
    const still = (change: Partial<Stored>) => save((s) => (s.host === host ? { ...s, ...change } : s));
    if (!agg || !host) return true;
    if (ctx && state.expiresAt && Date.parse(state.expiresAt) - Date.now() > RENEW_BEFORE_MS) return true;
    let keyPem = state.key ? unseal(state.key) : undefined;
    if (!keyPem) {
      keyPem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      await still({ key: seal(keyPem) });
    }
    // Keep the CSR: ECDSA signatures differ every time, and the aggregator serves its stored certificate only for the same CSR.
    let csr = state.csr;
    if (!csr) {
      csr = makeCsr(host, keyPem);
      await still({ csr });
    }
    // Let's Encrypt's DNS-01 check takes a while: give this one call two minutes.
    const res = await agg.json<{ host: string; cert: string; expiresAt: string }>('/v1/local-tls/cert', { csr }, { timeoutMs: 120_000 });
    const made = tls.createSecureContext({ key: keyPem, cert: res.cert });
    await still({ cert: res.cert, expiresAt: res.expiresAt });
    if (state.host !== host) return false;
    ctx = made;
    return true;
  };

  const ready = load().then(ensureCert);
  // Twice a day is plenty: certificates last 90 days and we renew with 30 left.
  setInterval(() => void ensureCert(), DAY / 2).unref();

  return {
    ready,
    enabled: Boolean(agg),
    status: () => ({ host: state.host ?? null, ready: Boolean(ctx) }),
    secureContext: () => ctx,
    /**
     * A signed-in browser reached us on `ip`: point our name there (first time: get a name) and make sure we have a
     * certificate. Only an admin (`mayMove`) sets the address, the first one included: anyone else could point
     * everybody's HTTPS name at another machine on the network.
     */
    async report(ip: string, mayMove: boolean) {
      if (!agg) throw Object.assign(new Error('Local HTTPS needs the MUSE aggregator'), { statusCode: 501 });
      if (!isPrivateIpv4(ip)) throw Object.assign(new Error('Only private (LAN) IPv4 addresses can be used'), { statusCode: 400 });
      await ready;
      // One at a time, each looking at what the one before it left: of two at once, the address saved here is then
      // also the one the name was pointed at last, and nobody is let through on an address that has just changed.
      const move = moving.then(async () => {
        if (state.ip === ip && state.host) return;
        if (!mayMove) throw Object.assign(new Error('Only an admin can set the address this server is reached on'), { statusCode: 403 });
        const { host } = await agg.json<{ host: string }>('/v1/local-tls/address', { ip });
        const renamed = host !== state.host;
        await save((s) => (renamed ? { key: s.key, host, ip } : { ...s, ip })); // new name: new CSR and certificate
        if (renamed) ctx = undefined;
      });
      moving = move.catch(() => undefined);
      await move;
      await ensureCert();
      return { host: state.host!, ready: Boolean(ctx) };
    },
  };
}

/**
 * Lets `server` (Fastify's, already listening) answer TLS on the same port: connections whose first byte is a TLS
 * handshake (0x16) are decrypted with the current certificate, then handed to the HTTP server like any other.
 * A client that names a server (a browser on the local HTTPS name) gets `secureContext`'s certificate; one that
 * connects by address, or when there is none, gets `own` (the server's own certificate, which apps pin).
 */
export function acceptTlsOnSamePort(server: Server, secureContext: () => tls.SecureContext | undefined, own?: { key: string; cert: string }, lanHost?: () => string | null | undefined) {
  const plain = server.listeners('connection') as ((s: Socket) => void)[];
  server.removeAllListeners('connection');
  const toHttp = (s: Socket) => { for (const l of plain) l.call(server, s); };
  // A client that walks away mid-handshake (it does not trust the certificate, or it is a scanner) says nothing more:
  // ten seconds, not Node's two minutes, before its socket is closed.
  // With `lanHost`, the local HTTPS certificate goes only to a client that asked for that name. Any other name (the
  // owner's own domain or a dynamic-DNS name pointed at the port) and no name at all get `own`: an app that pinned
  // the server's certificate at pairing must see that one however it found its way here.
  const forName = (name: string) => (!lanHost || name.toLowerCase() === lanHost()?.toLowerCase() ? secureContext() : undefined);
  const tlsServer = tls.createServer({ key: own?.key, cert: own?.cert, handshakeTimeout: 10_000, SNICallback: (name, cb) => cb(null, forName(name)) }, toHttp);
  tlsServer.on('tlsClientError', (_err, s) => s.destroy());
  // The HTTP server knows only the connections handed to it. One that has said nothing yet, or is part way through its
  // TLS handshake, would hold up a stop for as long as its own time limit: closing all connections closes those too.
  const open = new Set<Socket>();
  const closeHttp = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => { closeHttp(); for (const s of open) s.destroy(); };
  server.on('connection', (sock: Socket) => {
    open.add(sock);
    sock.once('close', () => open.delete(sock));
    // A socket that never says anything shouldn't sit here forever.
    sock.setTimeout(30_000, () => sock.destroy());
    sock.once('data', (buf: Buffer) => {
      sock.setTimeout(0);
      sock.pause();
      sock.unshift(buf);
      if (buf[0] === 0x16) tlsServer.emit('connection', sock);
      else toHttp(sock);
      process.nextTick(() => sock.resume());
    });
  });
}

// ---------- Session hand-off: the HTTPS name is a different origin, so cookies don't follow; a one-time code does ----------
// ponytail: in memory, so a code dies with a restart; fine for a 60-second hop.
const handoffs = new Map<string, { userId: string; exp: number }>();
export function issueHandoff(userId: string) {
  const now = Date.now();
  for (const [k, v] of handoffs) if (v.exp < now) handoffs.delete(k);
  const code = randomBytes(24).toString('base64url');
  handoffs.set(code, { userId, exp: now + 60_000 });
  return code;
}
export function claimHandoff(code: string) {
  const h = handoffs.get(code);
  handoffs.delete(code);
  return h && h.exp > Date.now() ? h.userId : undefined;
}

/** The web app's side: report the LAN address it reached us on, hop to the HTTPS name, carry the session across. */
export function localTlsRoutes(app: FastifyInstance, { db, tls: lt }: { db: pg.Pool; tls?: LocalTls }) {
  const off = (reply: FastifyReply) => reply.code(501).send({ error: 'Local HTTPS is off on this server' });

  app.get('/api/me/local-https', async () => (lt?.enabled ? { enabled: true, ...lt.status() } : { enabled: false, host: null, ready: false }));

  app.post<{ Body: { ip: string } }>('/api/me/local-https', {
    schema: { body: { type: 'object', required: ['ip'], additionalProperties: false, properties: { ip: { type: 'string', maxLength: 15 } } } },
  }, async (req, reply) => {
    if (!lt?.enabled) return off(reply);
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    return lt.report(req.body.ip, can(req.user, 'admin'));
  });

  app.post('/api/me/local-https/handoff', async (req, reply) => {
    if (!lt?.enabled) return off(reply);
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    // The code becomes a browser session at the HTTPS name: only a browser session may ask for one.
    if (!isBrowserSession(req)) return reply.code(403).send({ error: 'Only from Muse in a browser, signed in as yourself' });
    return { code: issueHandoff(req.user.id) };
  });

  // The web app checks the HTTPS name actually reaches us (a router may block it) before moving over.
  app.get('/api/auth/local-https/ping', async (_req, reply) => reply.header('access-control-allow-origin', '*').header('cache-control', 'no-store').send({ ok: true }));

  app.post<{ Body: { code: string } }>('/api/auth/local-https/claim', {
    schema: { body: { type: 'object', required: ['code'], additionalProperties: false, properties: { code: { type: 'string', maxLength: 64 } } } },
  }, async (req, reply) => {
    if (req.protocol !== 'https') return reply.code(400).send({ error: 'Only over HTTPS' });
    const userId = claimHandoff(req.body.code);
    if (!userId) return reply.code(400).send({ error: 'That link has expired; sign in instead' });
    await startSession(db, reply, userId, req);
    return { ok: true };
  });
}
