// Signing in a TV or other app without typing a password on it. The device asks for a code and shows it; someone
// signed in to Muse on a phone or computer types the code (or scans the QR that carries it), sees which device is
// asking and approves; the device, which has been asking in the meantime, then collects a token of its own.
//
//   - The device holds a secret (`deviceCode`) the person never sees. Only it can collect the token, and only once.
//   - The code on screen (`userCode`) says nothing by itself: it must be approved by a signed-in person, who is
//     shown the device's name and where it is asking from before they approve.
//   - Codes last ten minutes, are stored hashed, and guesses are limited per person and per address.
//   - The token is the same kind an app gets by QR pairing (music-mobile.ts): it acts as the person who approved it,
//     inside their libraries and limits, shows on the Devices page, and is ended by signing the device out there.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { ServerCert } from './server-cert.ts';
import { authClientIp, authEvents, createAuthRateLimiter, endPairedStreams, hashToken, PRINTABLE, recordAuthEvent, sessionCookie } from './auth.ts';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I: read off a TV across a room
export const CODE_TTL_MINUTES = 10;
const POLL_SECONDS = 3;
const MAX_PENDING = 200;
const MAX_PENDING_PER_ADDRESS = 3;
// The same lifetimes as an app paired by QR, so one refresh route serves both.
const ACCESS_DAYS = 15;
const REFRESH_DAYS = 180;
export const DEVICE_PLATFORMS = ['tvos', 'androidtv', 'firetv', 'ios', 'ipados', 'android', 'other'] as const;

const newUserCode = () => { const b = randomBytes(8); return Array.from(b, (x) => ALPHABET[x % ALPHABET.length]).join(''); };
/** As typed: any case, with or without the dash or spaces. */
const normalize = (raw: string) => raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
const shown = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

const text = (max: number) => ({ type: 'string', minLength: 1, maxLength: max, pattern: '^[^\\u0000-\\u001f\\u007f]+$' }) as const;
const codeBody = { type: 'object', required: ['userCode'], additionalProperties: false, properties: { userCode: { type: 'string', minLength: 8, maxLength: 16 } } } as const;

type Pending = { id: string; deviceName: string; platform: string; address: string | null; expiresAt: string };

export function deviceSignInRoutes(app: FastifyInstance, { db, cert }: { db: pg.Pool; cert?: () => Promise<ServerCert> }) {
  const starts = createAuthRateLimiter(10, 10 * 60_000);   // codes one address may ask for
  const polls = createAuthRateLimiter(400, 10 * 60_000);   // one device asks every few seconds for ten minutes
  const pollsFrom = createAuthRateLimiter(4000, 10 * 60_000); // and several devices can sit behind one address
  // Wrong codes one person, or one address, may try: 10 in 15 minutes. Right ones are not counted.
  const wrong = new Map<string, number[]>();
  const recent = (key: string) => (wrong.get(key) ?? []).filter((t) => t > Date.now() - 15 * 60_000);
  const missed = (key: string) => {
    wrong.set(key, [...recent(key), Date.now()]);
    if (wrong.size > 2000) for (const k of wrong.keys()) if (!recent(k).length) wrong.delete(k);
  };
  const limited = (reply: FastifyReply, rate: { retryAfterSec: number }, error: string) => {
    reply.header('retry-after', String(rate.retryAfterSec));
    return reply.code(429).send({ error });
  };

  /** A device asks to be signed in. Public: it has nothing to sign in with yet. */
  app.post<{ Body: { clientDeviceId: string; deviceName: string; platform: (typeof DEVICE_PLATFORMS)[number]; appVersion?: string } }>('/api/auth/device/start', {
    schema: { body: { type: 'object', required: ['clientDeviceId', 'deviceName', 'platform'], additionalProperties: false, properties: {
      clientDeviceId: text(120), deviceName: { type: 'string', minLength: 1, maxLength: 60, pattern: PRINTABLE }, platform: { enum: DEVICE_PLATFORMS }, appVersion: text(40),
    } } },
  }, async (req, reply) => {
    const rate = starts.check(`device-start:${authClientIp(req)}`);
    if (!rate.allowed) return limited(reply, rate, 'Too many sign-in codes asked for. Wait a few minutes and try again.');
    if (!(await db.query(`select 1 from app_user limit 1`)).rowCount) return reply.code(409).send({ error: 'This server has no accounts yet. Finish setting it up in a browser first.' });
    // The name is shown to the person approving: nothing invisible or direction-changing in it.
    const deviceName = req.body.deviceName.replace(/[\p{Cf}\u2028\u2029]/gu, '').trim();
    if (!deviceName) return reply.code(400).send({ error: 'The device needs a name' });
    const address = authClientIp(req);
    // Room is always made for a new code, so nobody can keep TVs from signing in by asking for codes and leaving them:
    // one address keeps its newest few, and when the server is full the oldest code nobody has decided goes.
    await db.query(
      `delete from device_sign_in where expires_at < now() - interval '1 hour' or id in (
         select id from device_sign_in where address = $1 and decided_at is null order by created_at desc offset $2)
         or id in (select id from device_sign_in where decided_at is null and expires_at > now() order by created_at desc offset $3)`,
      [address, MAX_PENDING_PER_ADDRESS - 1, MAX_PENDING - 1]);
    const [userCode, deviceCode] = [newUserCode(), `muse_dc_${randomBytes(32).toString('base64url')}`];
    const { rows: [row] } = await db.query<{ expiresAt: string }>(
      `insert into device_sign_in (user_code_hash, device_code_hash, client_device_id, device_name, platform, app_version, address, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(mins => $8)) returning expires_at as "expiresAt"`,
      [hashToken(userCode), hashToken(deviceCode), req.body.clientDeviceId, deviceName, req.body.platform, req.body.appVersion?.trim() || null, address, CODE_TTL_MINUTES]);
    return reply.code(201).send({
      userCode: shown(userCode), deviceCode,
      // Where the person approves it, relative to the address they use for Muse. A QR code of this path on that address saves the typing.
      approvePath: `/#/settings?s=devices&code=${shown(userCode)}`,
      expiresAt: new Date(row!.expiresAt).toISOString(), pollSeconds: POLL_SECONDS,
    });
  });

  /**
   * The device asks whether it has been approved. `pending` until someone decides; `approved` once, with the token;
   * after that, and for a refused, used, expired or unknown code, 410: start again.
   */
  app.post<{ Body: { deviceCode: string } }>('/api/auth/device/poll', {
    schema: { body: { type: 'object', required: ['deviceCode'], additionalProperties: false, properties: { deviceCode: { type: 'string', minLength: 20, maxLength: 120 } } } },
  }, async (req, reply) => {
    // The address first: the code is whatever the caller sent, so counting by it for an address already over its
    // limit would let a flood of made-up codes fill the limiter.
    const all = pollsFrom.check(`device-poll:${authClientIp(req)}`);
    const rate = all.allowed ? polls.check(`device-poll:${hashToken(req.body.deviceCode)}`) : all;
    if (!rate.allowed) return limited(reply, rate, 'Asking too often. Wait a few minutes and try again.');
    const c = await db.connect();
    try {
      await c.query('begin');
      const { rows: [row] } = await c.query<{ id: string; approvedBy: string | null; decided: boolean; clientDeviceId: string; deviceName: string; platform: string; appVersion: string | null }>(
        `select id, approved_by as "approvedBy", decided_at is not null as decided, client_device_id as "clientDeviceId", device_name as "deviceName", platform, app_version as "appVersion"
           from device_sign_in where device_code_hash = $1 and redeemed_at is null and expires_at > now() for update`, [hashToken(req.body.deviceCode)]);
      const gone = async () => { await c.query('rollback'); return reply.code(410).send({ error: 'This sign-in code has expired, was refused or has been used. Start again.', code: 'device-code-gone' }); };
      if (!row) return await gone();
      if (!row.decided) { await c.query('rollback'); return reply.code(202).send({ status: 'pending', pollSeconds: POLL_SECONDS }); }
      // Refused, or the person who approved has since been removed (the row goes with them) or signed out everywhere.
      const { rows: [user] } = row.approvedBy
        ? await c.query<{ id: string; username: string; avatar: string | null }>(`select id, username, avatar from app_user where id = $1`, [row.approvedBy]) : { rows: [] };
      if (!user) { await c.query(`update device_sign_in set redeemed_at = now() where id = $1`, [row.id]); await c.query('commit'); return reply.code(410).send({ error: 'This sign-in was refused. Start again.', code: 'device-code-gone' }); }
      // One sign-in per device and household: signing the same device in again, as any profile of the account, replaces its earlier token.
      const { rows: earlier } = await c.query<{ id: string; hash: string }>(
        `update mobile_device set revoked_at = now()
          where client_device_id = $2 and revoked_at is null and (owner_key = $1::text or user_id in (
            select p.id from app_user me join app_user p on coalesce(p.parent_id, p.id) = coalesce(me.parent_id, me.id) where me.id = $1::uuid))
          returning id, access_token_hash as hash`, [user.id, row.clientDeviceId]);
      const [accessToken, refreshToken] = [`muse_ma_${randomBytes(32).toString('base64url')}`, `muse_mr_${randomBytes(32).toString('base64url')}`];
      const { rows: [device] } = await c.query<{ id: string; accessExpiresAt: string; refreshExpiresAt: string }>(
        `insert into mobile_device (user_id, owner_key, client_device_id, device_name, platform, app_version, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at)
         values ($1::uuid, $1::text, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8), now() + make_interval(days => $9))
         returning id, access_expires_at as "accessExpiresAt", refresh_expires_at as "refreshExpiresAt"`,
        [user.id, row.clientDeviceId, row.deviceName, row.platform, row.appVersion, hashToken(accessToken), hashToken(refreshToken), ACCESS_DAYS, REFRESH_DAYS]);
      await c.query(`update device_sign_in set redeemed_at = now() where id = $1`, [row.id]);
      await c.query('commit');
      for (const e of earlier) authEvents.emit('session-revoked', e.hash);
      await endPairedStreams(db, earlier.map((e) => e.id));
      await recordAuthEvent(db, { userId: user.id, kind: 'sign-in', device: row.deviceName, address: authClientIp(req) });
      // The sign-in is already done by now: a certificate that cannot be read costs the device its pin, not its token.
      const pin = (await cert?.().catch(() => undefined))?.info;
      return {
        status: 'approved', deviceId: device!.id,
        accessToken, accessExpiresAt: new Date(device!.accessExpiresAt).toISOString(),
        refreshToken, refreshExpiresAt: new Date(device!.refreshExpiresAt).toISOString(),
        user: { id: user.id, username: user.username, avatar: user.avatar },
        // What the device keeps to recognise this server when it later connects from outside (server-cert.ts).
        ...(pin ? { server: { certificate: { sha256: pin.sha256, spkiSha256: pin.spkiSha256 } } } : {}),
      };
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  });

  /**
   * The code as a signed-in person typed it: the device waiting on it, or undefined (answered already). Only someone
   * signed in with a browser decides: a key or another device's token cannot make itself a second, longer-lived one.
   * Every try counts against the person and their address until it turns out to be right.
   */
  const find = async (req: FastifyRequest, reply: FastifyReply, raw: string, undo = false): Promise<Pending | undefined> => {
    if (!req.user) { reply.code(401).send({ error: 'Sign in to continue' }); return undefined; }
    const cookie = sessionCookie(req);
    if (req.mobileDeviceId || !cookie || req.sessionTokenHash !== hashToken(cookie)) {
      reply.code(403).send({ error: 'Sign a device in from Muse in a browser, signed in with your password, not with a key or from another app.' });
      return undefined;
    }
    const keys = [`u:${req.user.id}`, `a:${authClientIp(req)}`];
    if (keys.some((k) => recent(k).length >= 10)) { limited(reply, { retryAfterSec: 900 }, 'Too many wrong codes. Wait 15 minutes and try again.'); return undefined; }
    keys.forEach(missed); // counted before looking, so tries sent at once cannot all slip under the limit
    // Waiting to be decided; or, to take it back, one this person approved that the device has not collected yet.
    const { rows: [row] } = await db.query<Pending>(
      `select id, device_name as "deviceName", platform, address, expires_at as "expiresAt" from device_sign_in
        where user_code_hash = $1 and expires_at > now() and (decided_at is null or ($3 and approved_by = $2 and redeemed_at is null))`, [hashToken(normalize(raw)), req.user.id, undo]);
    if (!row) { reply.code(404).send({ error: 'That code is not waiting to sign in. Check it against the device, or start again there.' }); return undefined; }
    for (const k of keys) wrong.set(k, recent(k).slice(0, -1)); // it was right: not a wrong try
    return row;
  };

  /** Which device a code belongs to, so the person can see what they are about to sign in. Changes nothing. */
  app.post<{ Body: { userCode: string } }>('/api/devices/sign-in/check', { schema: { body: codeBody } }, async (req, reply) => {
    const row = await find(req, reply, req.body.userCode);
    return row ? { deviceName: row.deviceName, platform: row.platform, address: row.address, expiresAt: new Date(row.expiresAt).toISOString() } : reply;
  });

  /** Sign that device in as the person approving (the profile they are on). */
  app.post<{ Body: { userCode: string } }>('/api/devices/sign-in/approve', { schema: { body: codeBody } }, async (req, reply) => {
    const row = await find(req, reply, req.body.userCode);
    if (!row) return reply;
    const { rowCount } = await db.query(`update device_sign_in set decided_at = now(), approved_by = $2 where id = $1 and decided_at is null and expires_at > now()`, [row.id, req.user!.id]);
    return rowCount ? { ok: true, deviceName: row.deviceName } : reply.code(404).send({ error: 'That code is no longer waiting. Start again on the device.' });
  });

  /** Turn that device away. Also takes back an approval of the caller's own that the device has not collected yet. */
  app.post<{ Body: { userCode: string } }>('/api/devices/sign-in/refuse', { schema: { body: codeBody } }, async (req, reply) => {
    const row = await find(req, reply, req.body.userCode, true);
    if (!row) return reply;
    const { rowCount } = await db.query(
      `update device_sign_in set decided_at = now(), approved_by = null where id = $1 and redeemed_at is null and expires_at > now() and (decided_at is null or approved_by = $2)`, [row.id, req.user!.id]);
    return rowCount ? { ok: true, deviceName: row.deviceName } : reply.code(404).send({ error: 'That code is no longer waiting. Start again on the device.' });
  });
}
