import { createHash, createPublicKey, randomBytes, scrypt as scryptCb, timingSafeEqual, verify as verifySig, type JsonWebKey } from 'node:crypto';
import { isIP } from 'node:net';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { checkPin, createPin, HttpError, JellyfinServer, plexFriends, plexHomeSwitch, plexHomeUsers, plexUser, type PlexHomeUser } from '@muse/mediaserver';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { sendMail, type MailOptions } from '@muse/notify';
import { enqueue, getSetting, setSetting } from './jobs.ts';
import { accountToken, plexClientId as installClientId, saveJellyfinToken, savePlexToken, setAccountToken, userPlexToken } from './identity.ts';
import { connect } from './routes-mediaserver.ts';
import { disableJellyfinUser, removeJellyfinUser, setPlexLibraries, SharingError, unsharePlex } from './plex-sharing.ts';
import { sealFields } from './secrets.ts';
import { cleanPolicy, clientAddress, plainFromOutside, playbackRefusal, policyKindOf, policyOf, policySchema, type StoredPolicy } from './playback-policy.ts';
import { canAccessFile, canAccessWork, canUseMusic, capLabel, cleanParental, closedByLimits, closedPages, idCheckFor, isLibraryRestricted, isRatingLimit, overCap, scopeFor, type Parental } from './access.ts';

type MailConfig = Omit<MailOptions, 'subject' | 'text' | 'to'>;
/** The rows of Home a person can reorder or turn off. What each one shows is the web app's business. */
export const HOME_SECTIONS = ['continue', 'upnext', 'foryou', 'downloading', 'watchlist', 'recommended', 'collections', 'discover', 'recent', 'films', 'shows', 'top', 'genres', 'coming'] as const;

/** How invites are emailed (tests swap it). */
export const mail = { send: (o: MailOptions) => sendMail(o) };

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
type Fetch = typeof fetch;

export type User = { id: string; username: string; email: string | null; roles: string[]; avatar: string | null; ratingCap: string | null; quota: Record<string, { limit: number; days: number }>;
  /** The libraries this person is limited to; null = every library. See access.ts. */
  libraryIds: string[] | null;
  /** For a managed profile: the account it lives under (profiles.ts). */
  parentId?: string | null;
  /** Playback rules as stored for this person, and for a managed profile its account's. Read them through policyOf (playback-policy.ts). */
  playback?: StoredPolicy; accountPlayback?: StoredPolicy | null;
  /** Parental settings as stored (unrated titles, tags), and for a managed profile its account's. Read them through scopeFor (access.ts). */
  parental?: Parental; accountParental?: (Parental & { cap?: string | null }) | null };

/** Emits session/user authorization invalidations so long-lived SSE streams terminate immediately on logout or role changes. */
export const authEvents = new EventEmitter();
authEvents.setMaxListeners(0);

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
    sessionTokenHash?: string;
    mobileDeviceId?: string;
  }
}

export const can = (u: User | undefined, role: string) => !u || u.roles.includes('admin') || u.roles.includes(role);

export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scrypt(pw, salt, 32)).toString('base64')}`;
}
export async function checkPassword(pw: string, stored: string | null) {
  const [, salt, hash] = stored?.split('$') ?? [];
  if (!salt || !hash) return false;
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), 32);
  return timingSafeEqual(got, Buffer.from(hash, 'base64'));
}

const SESSION_DAYS = 30;
const COOKIE = 'muse_session';
const PLEX_PIN_COOKIE = 'muse_plex_pin';
const OIDC_COOKIE = 'muse_oidc_nonce';
const readCookie = (req: FastifyRequest, name: string) =>
  req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
export const sessionCookie = (req: FastifyRequest) => readCookie(req, COOKIE);
/**
 * Signed in by this browser's own session: not an API key, a calendar link or an app's token. Anything that hands out
 * a new long-lived sign-in (pairing a phone, carrying the session to another address, a first password) asks for this,
 * so a leaked key cannot be turned into something that outlives it.
 */
/** What a route that makes a new way in (a linked account, a key, an app password) answers to an API key or an app's token. */
export const BROWSER_ONLY = 'Do this from Muse in a browser, signed in as yourself, not with an API key or an app.';
export const isBrowserSession = (req: FastifyRequest): boolean => {
  const cookie = sessionCookie(req);
  return !req.mobileDeviceId && !!cookie && req.sessionTokenHash === hashToken(cookie);
};
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

function shouldSetSecureCookie(req?: FastifyRequest): boolean {
  if (process.env.COOKIE_SECURE === 'true') return true;
  if (!req) return false;
  if (req.protocol === 'https') return true;
  const xfProto = typeof req.headers['x-forwarded-proto'] === 'string'
    ? req.headers['x-forwarded-proto'].split(',')[0]?.trim().toLowerCase()
    : '';
  return xfProto === 'https';
}

function appendSetCookie(reply: FastifyReply, cookie: string) {
  const prev = reply.getHeader('set-cookie');
  if (!prev) {
    reply.header('set-cookie', cookie);
  } else if (Array.isArray(prev)) {
    reply.header('set-cookie', [...prev, cookie]);
  } else {
    reply.header('set-cookie', [String(prev), cookie]);
  }
}

function hashEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Keys one limiter remembers. Past this the oldest are forgotten: a flood of made-up keys cannot grow it without end. */
const LIMITER_KEYS = 20_000;
export function createAuthRateLimiter(maxAttempts: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  let swept = 0;
  return {
    /** Seconds until `key` may try again, 0 when it may now. Counts nothing. */
    blocked(key: string, now = Date.now()): number {
      const arr = (hits.get(key) ?? []).filter((ts) => ts > now - windowMs);
      return arr.length >= maxAttempts ? Math.max(1, Math.ceil(((arr[0] ?? now) + windowMs - now) / 1000)) : 0;
    },
    check(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
      const cutoff = now - windowMs;
      const arr = (hits.get(key) ?? []).filter((ts) => ts > cutoff);
      // Put back at the end, so the keys forgotten first are the ones unused longest, never one being hammered now.
      hits.delete(key);
      if (arr.length >= maxAttempts) {
        const oldest = arr[0] ?? now;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
        hits.set(key, arr);
        return { allowed: false, retryAfterSec };
      }
      arr.push(now);
      hits.set(key, arr);
      // Swept at most every ten seconds: walking every key on every request is itself a way to stall the server.
      if (hits.size > 2000 && now - swept > 10_000) {
        swept = now;
        for (const [k, v] of hits) {
          if (v.every((ts) => ts <= cutoff)) hits.delete(k);
        }
      }
      for (const k of hits.keys()) { if (hits.size <= LIMITER_KEYS) break; hits.delete(k); }
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}

export const authClientIp = (req: FastifyRequest): string => clientAddress(req);

/**
 * Signs out an account everywhere but `keepTokenHash`: its browsers and apps, its API key, calendar link and
 * OpenSubsonic app password, and those of the managed profiles under it (a lost tablet left on a child's profile must
 * not outlive the account's password).
 */
export async function revokeHousehold(pool: pg.Pool, accountId: string, keepTokenHash: string) {
  const { rows } = await pool.query<{ id: string }>(`select id from app_user where id = $1 or parent_id = $1`, [accountId]);
  const ids = rows.map((r) => r.id);
  // All of it or none: sessions ended with a key left working is the state this exists to prevent.
  const db = await pool.connect();
  try {
    await db.query('begin');
    // Leftovers first: a TV sign-in approved but not collected must be gone before the tokens are swept, or one collected in between would survive.
    await revokeLeftovers(db, ids);
    await db.query(`delete from session where user_id = any ($1::uuid[]) and token <> $2`, [ids, keepTokenHash]);
    await db.query(`update mobile_device set revoked_at = now() where user_id = any ($1::uuid[]) and revoked_at is null and access_token_hash <> $2`, [ids, keepTokenHash]);
    await endedDeviceDownloads(db);
    // The ways in that are not a session: an API key, a calendar link and an OpenSubsonic app password. Each is made
    // again from Muse in a browser. Someone who changes a password because it leaked expects all of them to stop.
    await db.query(`update app_user set api_key = null, calendar_token_hash = null where id = any ($1::uuid[])`, [ids]);
    await db.query(`delete from setting where key = any ($1::text[])`, [ids.map((id) => `subsonic-cred:${id}`)]);
    await db.query('commit');
  } catch (e) {
    await db.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    db.release();
  }
  for (const id of ids) authEvents.emit('user-revoked', id);
}

/**
 * Removes the downloads (downloads.ts) of every device that has been signed out, the devices it paired included (the
 * database revokes those, migration 0073). They were already unreachable, since a grant is only good with its
 * device's token; this takes the rows away with the sign-in instead of leaving them for later.
 */
export const endedDeviceDownloads = (db: Q) =>
  db.query(`delete from download_grant g using mobile_device m where m.id = g.device_id and m.revoked_at is not null`);

/**
 * Devices paired from `deviceIds` are revoked with them by the database (migration 0073); this closes the event
 * streams those devices hold open, which the database cannot.
 */
export async function endPairedStreams(db: Q, deviceIds: string[]) {
  const { rows } = await db.query<{ hash: string }>(
    `with recursive fam as (
       select id, access_token_hash from mobile_device where paired_by = any ($1::uuid[])
       union select m.id, m.access_token_hash from mobile_device m join fam on m.paired_by = fam.id)
     select access_token_hash as hash from fam`, [deviceIds]);
  for (const r of rows) authEvents.emit('session-revoked', r.hash);
}

/** An app whose sign-in has run out is signed out for good, which ends what it paired (migration 0073). Run daily. */
export const signOutExpiredDevices = async (db: Q) => {
  const r = await db.query(`update mobile_device set revoked_at = now() where revoked_at is null and refresh_expires_at <= now()`);
  await endedDeviceDownloads(db); // and whatever else was revoked without passing a route that clears them
  return r;
};

/**
 * What a signed-out device could still use to get back in or keep playing: app pairing codes its person made but
 * nobody has used, and signed stream links (they are tied to the person, not the device, so all of theirs end).
 */
export async function revokeLeftovers(db: Q, userIds: string[]) {
  await db.query(`delete from mobile_pairing_code where user_id = any ($1::uuid[]) and redeemed_at is null`, [userIds]);
  await db.query(`delete from device_sign_in where approved_by = any ($1::uuid[]) and redeemed_at is null`, [userIds]); // a TV they approved that has not collected its token yet
  await db.query(`update app_user set links_reset_at = now() where id = any ($1::uuid[])`, [userIds]);
}

/** Some text, with no control characters (Postgres refuses a NUL, and the rest have no place in a name). */
export const PRINTABLE = '^[^\\u0000-\\u001f\\u007f]*[^\\s\\u0000-\\u001f\\u007f][^\\u0000-\\u001f\\u007f]*$';

/** A browser by name, from its user agent: "Chrome on Mac". */
export function describeAgent(ua: string | null | undefined): string {
  if (!ua) return 'Browser';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

/**
 * One line in the sign-in log (devices.ts). Never the reason a request fails: a log that cannot be written is skipped.
 * Give it the pool, never a client inside a transaction: a failed write there would spoil the transaction.
 */
export async function recordAuthEvent(db: pg.Pool, e: { userId: string | null; kind: 'sign-in' | 'sign-in-failed' | 'sign-out' | 'signed-out'; device: string | null; address: string | null }) {
  // Failed sign-ins need no account, so anyone can cause them: past 30 a minute they are no longer written down.
  await db.query(
    `with old as (delete from auth_event where at < now() - interval '90 days')
     insert into auth_event (user_id, kind, device, address)
     select $1::uuid, $2::text, $3::text, $4::text
      where $2::text <> 'sign-in-failed'
         or (select count(*) from auth_event where kind = 'sign-in-failed' and at > now() - interval '1 minute') < 30`,
    [e.userId, e.kind, e.device?.slice(0, 120) ?? null, e.address],
  ).catch(() => undefined);
}

export async function startSession(db: pg.Pool, reply: FastifyReply, userId: string, req?: FastifyRequest) {
  const token = randomBytes(32).toString('base64url');
  const agent = typeof req?.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null;
  const address = req ? authClientIp(req) : null;
  await db.query(`insert into session (token, user_id, expires_at, user_agent, address) values ($1, $2, now() + make_interval(days => $3), $4, $5)`, [hashToken(token), userId, SESSION_DAYS, agent, address]);
  await recordAuthEvent(db, { userId, kind: 'sign-in', device: describeAgent(agent), address });
  // Signing in as someone proves who they are, so earlier wrong tries at their profile PIN are forgotten (profiles.ts).
  await db.query(`update app_user set pin_failures = 0, pin_locked_until = null where id = $1 and pin_failures > 0`, [userId]);
  appendSetCookie(reply, `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${shouldSetSecureCookie(req) ? '; Secure' : ''}`);
}

const userCount = async (db: Q) => (await db.query<{ n: number }>(`select count(*)::int as n from app_user`)).rows[0]!.n;

type Q = Pick<pg.PoolClient, 'query'>;
/** Setting: `{ libraryIds?: uuid[], playback?: {...} }`, what an account made by signing in starts with. No `libraryIds` = every library. */
export const SIGN_IN_DEFAULTS = 'sign-in-defaults';
const INVITE_GONE = 'This invite link has expired or was already used. Ask for a new one.';

/** Creates an account. Plex usernames may clash with local ones, so those get a number added instead of taking over the other account. */
export async function addUser(db: Q, u: { username: string; email: string | null; roles: string[]; plexId?: string; jellyfinId?: string; oidcSub?: string; avatar?: string | null; passwordHash?: string; exactUsername?: boolean; ratingCap?: string | null; uninvited?: boolean; noLibraries?: boolean; parental?: Parental }) {
  let name = u.username;
  for (let i = 2; !u.exactUsername && (await db.query(`select 1 from app_user where lower(username) = lower($1)`, [name])).rowCount; i++) name = `${u.username}${i}`;
  // An account nobody invited (a Plex share, a Jellyfin or single sign-on account signing in for the first time, or
  // one an admin brings in from Plex, Jellyfin or a request manager in bulk) starts with what the admin chose for such accounts
  // (SIGN_IN_DEFAULTS), in the one statement that makes it: there is no moment at which it has more. `noLibraries`
  // (someone the other server limits to chosen folders) starts with none, whatever the choice. A stored value that
  // is not what the route writes gives fewer, never more: anything but an absent `libraryIds` is "chosen libraries".
  if (u.uninvited && !u.roles.includes('admin')) {
    const { rows: [made] } = await db.query<{ id: string }>(
      `with d as (select coalesce((select value from setting where key = '${SIGN_IN_DEFAULTS}'), '{}'::jsonb) as v),
       made as (
         insert into app_user (username, email, plex_id, jellyfin_id, oidc_sub, avatar, password_hash, roles, rating_cap, parental, playback, library_access)
         select $1, $2, $3, $4, $5, $6, $7, $8, $9, $11::jsonb, case when jsonb_typeof(d.v->'playback') = 'object' then jsonb_strip_nulls(d.v->'playback') else '{}'::jsonb end,
                case when $10::boolean or coalesce(jsonb_typeof(d.v->'libraryIds'), 'null') <> 'null' then 'selected' else 'all' end from d
         returning id),
       libs as (
         insert into user_library (user_id, library_id)
         select made.id, l.id from made, library l
         where not $10::boolean and l.id::text in (select lower(x) from d, jsonb_array_elements_text(case when jsonb_typeof(d.v->'libraryIds') = 'array' then d.v->'libraryIds' else '[]'::jsonb end) x))
       select id from made`,
      [name, u.email, u.plexId ?? null, u.jellyfinId ?? null, u.oidcSub ?? null, u.avatar ?? null, u.passwordHash ?? null, u.roles, u.ratingCap ?? null, !!u.noLibraries, JSON.stringify(u.parental ?? {})],
    );
    return made!.id;
  }
  const { rows: [r] } = await db.query<{ id: string }>(
    `insert into app_user (username, email, plex_id, jellyfin_id, oidc_sub, avatar, password_hash, roles, rating_cap) values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [name, u.email, u.plexId ?? null, u.jellyfinId ?? null, u.oidcSub ?? null, u.avatar ?? null, u.passwordHash ?? null, u.roles, u.ratingCap ?? null],
  );
  return r!.id;
}

/** Links a Plex account to the existing account with the same email (Plex emails are verified). Returns its id, if any. */
async function linkByEmail(db: Q, p: { id: number; email?: string; thumb?: string }) {
  if (!p.email) return undefined;
  const { rows: [r] } = await db.query<{ id: string }>(
    `update app_user set plex_id = $2, avatar = coalesce(avatar, $3) where id = (select id from app_user where lower(email) = lower($1) and plex_id is null limit 1) returning id`,
    [p.email, String(p.id), p.thumb ?? null],
  );
  return r?.id;
}

/** Uses an invite once: locks it, creates the account with `create`, marks it used. Undefined if the invite is expired or used. */
async function redeemInvite(db: pg.Pool, token: string, create: (c: Q, inv: { email: string | null; roles: string[]; accessDays: number | null; note: string | null }) => Promise<string>) {
  const c = await db.connect();
  try {
    await c.query('begin');
    const { rows: [inv] } = await c.query<{
      id: string; email: string | null; roles: string[]; accessDays: number | null;
      plexLibraries: string[]; plexAccessExpiresAt: Date | null; plexAccessRevokedAt: Date | null; note: string | null;
      libraryIds: string[] | null; playback: StoredPolicy;
    }>(
      `select id, email, roles, access_days as "accessDays", plex_libraries as "plexLibraries", library_ids as "libraryIds", playback,
              plex_access_expires_at as "plexAccessExpiresAt", plex_access_revoked_at as "plexAccessRevokedAt", note
       from invite where token_hash = $1 and used_at is null and expires_at > now() for update`,
      [hashToken(token)],
    );
    if (!inv) { await c.query('rollback'); return undefined; }
    const id = await create(c, inv);
    await c.query(`update invite set used_at = now(), used_by = $2 where id = $1`, [inv.id, id]);
    // The invitation's libraries and playback rules go to the account it made. An account that was already here
    // (the invite only linked a sign-in to it) keeps what it had: `created_at = now()` is true only inside this transaction.
    const { rowCount: isNew } = await c.query(`update app_user set playback = $2 where id = $1 and created_at = now() and not ('admin' = any (roles))`, [id, JSON.stringify(inv.playback ?? {})]);
    if (isNew && inv.libraryIds) {
      // Libraries removed since the invitation was written are skipped: fewer libraries, never more.
      const { rows } = await c.query<{ id: string }>(`select id from library where id = any ($1::uuid[])`, [inv.libraryIds]);
      const saved = await setLibraryAccess(c, id, 'selected', rows.map((r) => r.id));
      if (saved !== 'ok') throw new Error(`The invitation's libraries could not be applied: ${saved}`); // rolls back: never an account with more than it was invited to
    }
    if ((inv.accessDays && inv.accessDays > 0) || inv.plexAccessExpiresAt) {
      const targetEmail = inv.plexLibraries.length > 0 ? inv.email : null;
      await c.query(
        `insert into plex_share_expiry (user_id, expires_at, note, target_email, revoked_at)
         values ($1, coalesce($2::timestamptz, now() + make_interval(days => $3)), $4, $5, $6::timestamptz)
         on conflict (user_id) do update
           set expires_at = excluded.expires_at,
               note = excluded.note,
               target_email = excluded.target_email,
               revoked_at = excluded.revoked_at`,
        [id, inv.plexAccessExpiresAt, inv.accessDays ?? 0, inv.note ?? `${inv.accessDays ?? 0}-day guest access`, targetEmail, inv.plexAccessRevokedAt],
      );
    }
    await c.query('commit');
    return id;
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}

/** A managed Plex Home profile's restriction, as MUSE's highest rating (Plex's presets: little kid, older kid, teen). Undefined for anything else. */
export const plexRatingCap = (p: Partial<PlexHomeUser>) => ({ little_kid: 'G', older_kid: 'PG', teen: 'PG-13' } as Record<string, string>)[p.restrictionProfile ?? ''];

/** Maps Jellyfin/Emby numeric `Policy.MaxParentalRating` (US scale) to MUSE's rating cap. `0` is strictest (G); TV-14 (8) stays PG-13. */
export function jellyfinRatingCap(maxRating?: number): string | undefined {
  if (typeof maxRating !== 'number' || !Number.isFinite(maxRating) || maxRating < 0) return undefined;
  if (maxRating <= 1) return 'G';
  if (maxRating <= 5) return 'PG';
  if (maxRating <= 8) return 'PG-13';
  if (maxRating <= 9) return 'R';
  return undefined;
}

/**
 * The tags a Jellyfin or Emby account is limited by, as Muse's own settings for a new person, or undefined for none.
 * Both compare tags ignoring case, and Muse stores them in lower case (cleanParental); the text is otherwise kept.
 * "Block unrated" needs nothing stored: under a rating limit Muse hides unrated titles unless told otherwise.
 */
export function jellyfinParental(ju: { blockedTags?: string[]; allowedTags?: string[] }): Parental | undefined {
  const fit = (t?: string[]) => t?.map((x) => x.trim().slice(0, 60)).filter(Boolean).slice(0, 100);
  const p = cleanParental({ blockedTags: fit(ju.blockedTags) ?? null, allowedTags: fit(ju.allowedTags) ?? null });
  if (typeof p === 'string') return undefined;
  const kept = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null)) as Parental;
  return Object.keys(kept).length ? kept : undefined;
}

/**
 * A managed profile's limit is never looser than its account's: after the account's limit is set to `cap`, by an admin
 * or by a limit brought over from Plex or Jellyfin, its profiles are brought down to it, and their open pages are told.
 * The central check already holds a profile to its account's limit; this keeps what is stored, and shown, in step.
 */
async function clampProfiles(q: Q, accountId: string, cap: string | null | undefined, emit = true): Promise<string[]> {
  if (!cap) return [];
  const clamped: string[] = [];
  for (const p of (await q.query<{ id: string; cap: string | null }>(`select id, rating_cap as cap from app_user where parent_id = $1`, [accountId])).rows) {
    if (p.cap && !overCap(p.cap, cap)) continue;
    await q.query(`update app_user set rating_cap = $2 where id = $1`, [p.id, cap]);
    clamped.push(p.id);
  }
  if (emit) for (const id of clamped) authEvents.emit('user-revoked', id);
  return clamped;
}

/** Returns the stricter of an existing cap and a newly observed server cap (never silently loosens an admin cap). */
function stricterCap(existing: string | null | undefined, incoming: string | undefined): string | null {
  if (!existing) return incoming ?? null;
  if (!incoming) return existing;
  if (!isRatingLimit(existing)) return incoming; // a stored value nobody recognises limits nothing
  if (existing.includes(':')) return existing; // a limit an admin set in another country's system is not swapped for a US one
  return overCap(existing, incoming) ? incoming : existing;
}

/** Downloads a Jellyfin/Emby user's avatar as a compact data URL suitable for `app_user.avatar`, or null if absent/invalid/too large. */
async function fetchJellyfinAvatarDataUrl(jf: JellyfinServer, userId: string): Promise<string | null> {
  try {
    const img = await jf.downloadUserAvatar(userId);
    if (!img || !img.bytes.length) return null;
    const b = img.bytes;
    let mime: string | null = null;
    if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) mime = 'image/png';
    else if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) mime = 'image/jpeg';
    else if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) mime = 'image/webp';
    if (!mime) return null;
    const dataUrl = `data:${mime};base64,${Buffer.from(b).toString('base64')}`;
    return dataUrl.length <= 195_000 ? dataUrl : null;
  } catch {
    return null;
  }
}

/** The libraries a 'selected' account may see ([] when none are granted), null for 'all'. `u` is the app_user alias, with its dot. */
// A managed profile never sees more than its account: when either is limited, the result is the libraries both may see.
const limitsSql = (u = 'app_user.') => `(case when ${u}library_access = 'selected' or exists (select 1 from app_user pa where pa.id = ${u}parent_id and pa.library_access = 'selected')
  then coalesce((select array_agg(l.id::text) from library l where not exists (
    select 1 from app_user lim where lim.id in (${u}id, ${u}parent_id) and lim.library_access = 'selected'
      and not exists (select 1 from user_library ul where ul.user_id = lim.id and ul.library_id = l.id))), '{}') end) as "libraryIds", ${u}parent_id as "parentId",
  ${u}playback, (select pa.playback from app_user pa where pa.id = ${u}parent_id and not ('admin' = any (pa.roles))) as "accountPlayback",
  ${u}parental, (select pa.parental || jsonb_build_object('cap', pa.rating_cap) from app_user pa where pa.id = ${u}parent_id and not ('admin' = any (pa.roles))) as "accountParental"`;
export const USER_COLS =`id, username, email, roles, avatar, rating_cap as "ratingCap", quota, ${limitsSql()}`;

async function userFor(db: pg.Pool, req: FastifyRequest): Promise<User | undefined> {
  // 1. Mobile Bearer device token (`Authorization: Bearer <accessToken>`).
  //    Never fall through to cookies when an explicit Bearer header is invalid or revoked.
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^bearer\s+/i.test(authHeader)) {
    const bearer = authHeader.replace(/^bearer\s+/i, '').trim();
    if (!bearer) return undefined;
    const tokenHash = hashToken(bearer);
    const { rows: [row] } = await db.query<{
      deviceId: string;
      userId: string | null;
      username: string | null;
      email: string | null;
      roles: string[] | null;
      avatar: string | null;
      ratingCap: string | null;
      quota: Record<string, { limit: number; days: number }> | null;
      libraryIds: string[] | null;
      parentId: string | null;
      playback: StoredPolicy | null;
      accountPlayback: StoredPolicy | null;
      parental: Parental | null;
      accountParental: User['accountParental'];
    }>(
      `select d.id as "deviceId", d.user_id as "userId",
              u.username, u.email, u.roles, u.avatar, u.rating_cap as "ratingCap", u.quota, ${limitsSql('u.')}
         from mobile_device d
         left join app_user u on u.id = d.user_id
        where d.access_token_hash = $1
          and d.revoked_at is null
          and d.access_expires_at > now()`,
      [tokenHash],
    );
    if (!row) return undefined;
    req.sessionTokenHash = tokenHash;
    req.mobileDeviceId = row.deviceId;
    void db.query(
      `update mobile_device set last_seen_at = now()
        where id = $1 and last_seen_at < now() - interval '5 minutes'`,
      [row.deviceId],
    ).catch(() => undefined);
    if (!row.userId || !row.username) return undefined;
    return {
      id: row.userId,
      username: row.username,
      email: row.email,
      roles: row.roles ?? [],
      avatar: row.avatar,
      ratingCap: row.ratingCap,
      quota: row.quota ?? {},
      libraryIds: row.libraryIds,
      parentId: row.parentId,
      playback: row.playback ?? {},
      accountPlayback: row.accountPlayback,
      parental: row.parental ?? {},
      accountParental: row.accountParental,
    };
  }

  // 2. Calendar apps can't send headers (GET ?key=), and *arr compat clients (nzb360, LunaSea, Homepage) may send ?apikey=.
  let apiKey: string | string[] | undefined = req.headers['x-api-key'];
  let calendarKey: string | undefined;
  if (!apiKey && req.url.includes('?')) {
    const qs = new URLSearchParams(req.url.split('?')[1]);
    if (req.method === 'GET' && req.url.startsWith('/api/calendar.ics?')) {
      calendarKey = qs.get('key') ?? undefined;
    } else if (req.url.startsWith('/api/compat/')) {
      apiKey = qs.get('apikey') ?? qs.get('apiKey') ?? undefined;
    }
  }
  if (calendarKey) {
    const h = hashToken(calendarKey);
    return (await db.query<User>(`select ${USER_COLS} from app_user where calendar_token_hash = $1 or api_key = $1`, [h])).rows[0];
  }
  if (typeof apiKey === 'string' && apiKey) return (await db.query<User>(`select ${USER_COLS} from app_user where api_key = $1`, [hashToken(apiKey)])).rows[0];
  const cookie = sessionCookie(req);
  if (!cookie) return undefined;
  const tokenHash = hashToken(cookie);
  const u = (await db.query<User>(`select u.id, u.username, u.email, u.roles, u.avatar, u.rating_cap as "ratingCap", u.quota, ${limitsSql('u.')} from session s join app_user u on u.id = s.user_id where s.token = $1 and s.expires_at > now()`, [tokenHash])).rows[0];
  if (u) {
    req.sessionTokenHash = tokenHash;
    void db.query(`update session set last_seen_at = now(), address = $2 where token = $1 and last_seen_at < now() - interval '5 minutes'`, [tokenHash, authClientIp(req)]).catch(() => undefined);
  }
  return u;
}

/**
 * Sets which libraries a person may see: 'all', or 'selected' with exactly `libraryIds` (replacing any earlier list).
 * Sending only `libraryIds` implies 'selected'. Returns 'ok', 'no user', or the reason it was refused. Runs on the caller's
 * transaction: roll it back unless the answer is 'ok'.
 */
export async function setLibraryAccess(c: Q, userId: string, mode: 'all' | 'selected' | undefined, libraryIds: string[] | undefined, rolesAfter?: string[]): Promise<string> {
  const access = mode ?? 'selected';
  if (access === 'selected' && !libraryIds) return 'Send libraryIds with the libraries this person may see';
  const { rows: [u] } = await c.query<{ roles: string[] }>(`select roles from app_user where id = $1 for update`, [userId]);
  if (!u) return 'no user';
  if (access === 'selected' && (rolesAfter ?? u.roles).includes('admin')) return 'Admins always see every library';
  await c.query(`update app_user set library_access = $2 where id = $1`, [userId, access]);
  await c.query(`delete from user_library where user_id = $1`, [userId]);
  // Someone moving in had still to set (migration.ts) is settled by this: a later run leaves what was chosen here.
  await c.query(`update setting set value = value - $1::text where key = 'migration.access' and value->>$1 = 'waiting'`, [userId]);
  if (access === 'selected' && libraryIds!.length) {
    const r = await c.query(`insert into user_library (user_id, library_id) select $1, id from library where id = any ($2::uuid[])`, [userId, libraryIds]);
    if (r.rowCount !== libraryIds!.length) return 'One of those libraries does not exist';
  }
  return 'ok';
}

/** Paths reachable without signing in. */
const PUBLIC = [/^\/api\/auth\//, /^\/api\/health$/, /^\/api\/webhooks\/media/, /^\/api\/smart-home\/webhook\//, /^\/api\/music\/(?:mobile\/)?discovery$/, /^\/api\/music\/spotify\/callback$/, /^\/api\/music\/players\/stream\/[a-f0-9]{48,64}(?:\.[a-z0-9]{2,5})?$/, /^\/api\/music\/alexa\/webhook\/[a-f0-9]{32,64}$/, /^\/api\/music\/alexa\/stream\/[A-Za-z0-9_.-]+$/, /^\/api\/video\/signed\/[0-9a-fA-F-]{36}$/, /^\/api\/video\/cast\/[\w.-]+\//];
/** Paths a non-admin may write to (requests, issues, their own profile, watchlist, list subscriptions, what they’ve watched and their ratings). The rest of the write API is admin-only. */
const MEMBER_WRITES = [/^\/api\/video\/transcodes(\/[\w-]+)?$/, /^\/api\/video\/cast$/, /^\/api\/playlists(\/|$)/, /^\/api\/profiles(\/|$)/, /^\/api\/devices\/[^/]+$/, /^\/api\/devices\/sign-in\/(check|approve|refuse)$/, /^\/api\/requests/, /^\/api\/smart-home\/presets\/[^/]+\/run$/, /^\/api\/franchises\/\d+\/request-missing$/, /^\/api\/calendar\/subscribe-key$/, /^\/api\/works\/[\w-]+\/(watched|rating|playback-choice)$/, /^\/api\/watchlist/, /^\/api\/music\/watchlist/, /^\/api\/music\/likes(\/|$)/, /^\/api\/music\/spotify\/(auth\/(start|poll)|account|import\/(oauth|files)|playlists\/[^/]+\/sync)$/, /^\/api\/music\/listening$/, /^\/api\/music\/scrobble-play(\/batch)?$/, /^\/api\/music\/scrobble\//, /^\/api\/music\/lyrics\/offset\//, /^\/api\/music\/daily-mixes\//, /^\/api\/music\/connect(\/|$)/, /^\/api\/music\/players\/discover$/, /^\/api\/music\/players\/[^/]+\/(command|announce)$/, /^\/api\/music\/jam(\/|$)/, /^\/api\/music\/radio(\/|$)/, /^\/api\/music\/mobile\/(pair|devices)(\/|$)/, /^\/api\/music\/offline\/manifest\/batch$/, /^\/api\/lists\/subscriptions/, /^\/api\/music\/lists\/subscriptions/, /^\/api\/issues/, /^\/api\/me(\/|$)/, /^\/api\/push\//, /^\/api\/movie-night\//, /^\/api\/playback\/sessions(\/|$)/, /^\/api\/playback\/(decision|plan)$/, /^\/api\/playback\/downloads(\/|$)/, /^\/api\/video\/files\/[\w-]+\/stream-url$/];

/** Routes whose body is a password or PIN: not accepted over plain HTTP from the internet, where anyone on the way reads it. */
const SECRET_IN_BODY = new Set(['/api/auth/setup', '/api/auth/login', '/api/auth/mobile/login', '/api/auth/mobile/refresh', '/api/auth/mobile/pair/redeem',
  '/api/auth/invite/:token', '/api/auth/jellyfin', '/api/auth/jellyfin/quick-connect/check', '/api/me/password', '/api/me/jellyfin', '/api/me/plex-home/:id',
  '/api/users', '/api/users/:id', '/api/users/:id/jellyfin-provision', '/api/profiles', '/api/profiles/:id', '/api/profiles/:id/switch']);

/**
 * Is `host` (a Host header) a name only this network would use for the server: an address, `localhost`, a bare
 * machine name, a name under a home-network suffix, or the one the owner configured? During first-run setup the API
 * is open, and a web page on any site can aim a name of its own at the server's address (DNS rebinding) and talk to it
 * from the visitor's browser; such a name is never one of these.
 */
export function isLocalHostName(host: string | undefined): boolean {
  const name = (host ?? '').trim().toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
  if (!name) return false;
  if (isIP(name) || name === 'localhost' || !name.includes('.')) return true;
  if (/\.(localhost|local|lan|home|internal|home\.arpa|test|ts\.net)$/.test(name)) return true;
  return [process.env.MUSE_PUBLIC_URL, process.env.MUSE_LAN_URL].some((u) => {
    try { return !!u && new URL(u).hostname.toLowerCase() === name; } catch { return false; }
  });
}

/** Until the first account exists MUSE runs open (setup mode); after that every API call needs a session or API key. */
export function authGuard(app: FastifyInstance, db: pg.Pool) {
  // Asked each time: a restore can put back a database with no account in it while the server runs.
  const inSetup = async () => (await userCount(db)) === 0;
  app.addHook('onRequest', async (req, reply) => {
    // The router percent-decodes the path before matching, so decide on the decoded path and the matched route:
    // a raw-prefix test would let /%61pi/users through unauthenticated.
    const raw = req.url.split('?')[0]!;
    let path = raw;
    try { path = decodeURI(raw); } catch { /* the router answers a malformed path itself */ }
    if (!path.startsWith('/api/') && !req.routeOptions.url?.startsWith('/api/')) return;
    const changes = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
    // A browser says where a request came from. One that changes something and was sent by a page on another site
    // (or a sibling of this one) is not the person's own doing, whatever cookie came with it. Apps and scripts send
    // no such header, and a request that carries its own key or token is not riding on a cookie.
    const site = req.headers['sec-fetch-site'];
    const ownCredential = /^bearer\s+\S/i.test(req.headers.authorization ?? '') || !!String(req.headers['x-api-key'] ?? '').trim();
    if (changes && (site === 'cross-site' || site === 'same-site') && !ownCredential) {
      return reply.code(403).send({ error: 'This request came from another site and was not accepted.', code: 'cross-site' });
    }
    if (changes && SECRET_IN_BODY.has(req.routeOptions.url ?? '') && process.env.MUSE_PLAIN_HTTP_SIGN_IN !== 'allow' && plainFromOutside(req)) {
      return reply.code(403).send({ error: 'This connection is not encrypted, so a password sent over it could be read on the way. Open Muse with https:// instead of http:// and try again.', code: 'needs-https' });
    }
    req.user = await userFor(db, req);
    // First-run setup: the API is open, so it answers only to a name this network would use for the server.
    if (!req.user && path !== '/api/health' && await inSetup()) {
      // A proxy in front may put its own name in Host; the name the browser used is then in X-Forwarded-Host.
      const forwarded = String(req.headers['x-forwarded-host'] ?? '').split(',')[0]!.trim();
      if (!isLocalHostName(req.headers.host) || (forwarded && !isLocalHostName(forwarded))) {
        return reply.code(403).send({ error: 'Set Muse up from its address on your network (for example http://192.168.1.20:4000), or set MUSE_PUBLIC_URL to the address you are using.', code: 'setup-host' });
      }
      if (!PUBLIC.some((p) => p.test(path))) return;
    }
    if (PUBLIC.some((p) => p.test(path))) return;
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.user.roles.includes('admin')) {
      const memberOk = MEMBER_WRITES.some((p) => p.test(path))
        || (req.method === 'PUT' && /^\/api\/music\/lists\/exclusions\/[^/]+\/[^/]+$/.test(path))
        || (/^\/api\/music\/playlists(\/|$)/.test(path) && path !== '/api/music/playlists/import')
        || (req.method === 'POST' && /^\/api\/music\/albums\/[^/]+\/upgrade-lossless$/.test(path) && can(req.user, 'request'))
        || (req.method === 'POST' && path === '/api/music/playlists/import' && can(req.user, 'request'))
        || (req.method === 'POST' && /^\/api\/music\/(autoplay\/next|dj\/(session|smart-shuffle)|sonic\/(adventure|vibe))$/.test(path))
        || (req.method === 'DELETE' && req.routeOptions.url === '/api/library/:id' && can(req.user, 'delete')); // the handler checks they may see the title
      if (!memberOk) return reply.code(403).send({ error: 'Only an admin can change this' });
    }
    // Someone limited to chosen libraries reaches only the routes access.ts lists; anyone with a limit, only those that apply it.
    if (await closedByLimits(db, req.user, req.method, req.routeOptions.url ?? path)) {
      return reply.code(403).send({ error: 'Your account does not have access to this' });
    }
    // Playback rules (playback-policy.ts): every route that plays or downloads is held to them here.
    const kind = policyKindOf(req.method, req.routeOptions.url ?? path);
    const refusal = kind && playbackRefusal(req, req.user, { kind });
    if (refusal) return reply.code(403).send({ error: refusal, code: 'playback-policy' });
    // A title or file named in the path is checked here for anyone with a limit (libraries or rating), before any
    // handler runs. Unknown and forbidden ids answer alike (404).
    if (scopeFor(req.user)) {
      const check = idCheckFor(req.routeOptions.url ?? path);
      const id = (req.params as { id?: string } | undefined)?.id ?? '';
      if (check === 'work' && !(await canAccessWork(db, req.user, id))) return reply.code(404).send({ error: 'Not found' });
      if (check === 'file' && !(await canAccessFile(db, req.user, id))) return reply.code(404).send({ error: 'File not found' });
    }
  });
}

// ---------- OIDC (authorization code + PKCE) ----------
type OidcConfig = { issuer: string; clientId: string; clientSecret?: string; autoCreate?: boolean; defaultRoles?: string[] };
type Discovery = { authorization_endpoint: string; token_endpoint: string; jwks_uri: string; issuer: string };

const b64url = (b: Buffer) => b.toString('base64url');

async function discover(cfg: OidcConfig, f: Fetch): Promise<Discovery> {
  const r = await f(`${cfg.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
  if (!r.ok) throw new Error(`OIDC discovery failed (${r.status})`);
  return (await r.json()) as Discovery;
}

/** Verifies an ID token's signature (RS256/ES256 via JWKS), issuer, audience, expiry and nonce. */
export async function verifyIdToken(token: string, cfg: OidcConfig, d: Discovery, nonce: string, f: Fetch): Promise<Record<string, unknown>> {
  const [h, p, s] = token.split('.');
  if (!h || !p || !s) throw new Error('Malformed ID token');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { alg: string; kid?: string };
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
  const jwksUrl = new URL(d.jwks_uri);
  const issuerUrl = new URL(d.issuer);
  if (jwksUrl.protocol !== 'https:' && jwksUrl.origin !== issuerUrl.origin) {
    throw new Error('OIDC JWKS endpoint must use HTTPS or match the issuer origin');
  }
  const jwksRes = await f(jwksUrl.href);
  if (!jwksRes.ok) throw new Error(`OIDC JWKS fetch failed (${jwksRes.status})`);
  const jwks = (await jwksRes.json()) as { keys: (JsonWebKey & { kid?: string })[] };
  if (!Array.isArray(jwks.keys) || jwks.keys.length === 0) throw new Error('No matching signing key');
  if (jwks.keys.length > 1 && !header.kid) throw new Error('ID token missing key identifier (kid)');
  const jwk = header.kid
    ? jwks.keys.find((k) => k.kid === header.kid)
    : jwks.keys[0];
  if (!jwk) throw new Error('No matching signing key');
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  const data = Buffer.from(`${h}.${p}`);
  const sig = Buffer.from(s, 'base64url');
  const ok = header.alg === 'RS256' ? verifySig('sha256', data, key, sig)
    : header.alg === 'ES256' ? verifySig('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig)
    : false;
  if (!ok) throw new Error('Bad ID token signature');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== d.issuer || !aud.includes(cfg.clientId)) throw new Error('ID token is for another app');
  if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now() - 60_000) throw new Error('ID token expired');
  if (claims.nonce !== nonce) throw new Error('ID token nonce mismatch');
  return claims;
}

/** Everyone the owner shares Plex with: friends and Plex Home, managed users too. */
const plexPeopleOf = async (ownerToken: string, f: Fetch) => {
  const [friends, home] = await Promise.all([plexFriends(ownerToken, { fetch: f }), plexHomeUsers(ownerToken, { fetch: f })]);
  return [...friends, ...home.filter((h) => !friends.some((fr) => fr.id === h.id))];
};

/** What bringing a person in did, or with `dryRun` would do: a new account, a link to one that is already here, or nothing. */
// `clash`: a Muse account has the name and is not linked; nothing is changed. `limited`: the old server limited
// which libraries they saw, so they start with none here until an admin chooses. `limits`: the old server's blocked
// or allowed tags, or its hiding of unrated titles under a rating limit, came with them.
export type PersonImport = { name: string; action: 'add' | 'link' | 'keep' | 'clash'; limited?: boolean; limits?: boolean; /** The new account, once it is made. */ id?: string };

/**
 * Adds everyone the owner shares Plex with. Matching emails link to existing accounts. With `dryRun` nothing is
 * written and `people` says what would happen. `noLibraries`: a new person starts with none, as the caller goes on to
 * set theirs from what Plex shares. Undefined when Plex is not connected.
 */
export async function importPlexPeople(db: pg.Pool, f: Fetch, dryRun = false, noLibraries = false): Promise<{ added: number; linked: number; people: PersonImport[] } | undefined> {
  const ownerToken = await accountToken(db);
  if (!ownerToken) return undefined;
  const owner = await plexUser(ownerToken, { fetch: f });
  const people: PersonImport[] = [];
  for (const p of await plexPeopleOf(ownerToken, f)) {
    if (p.id === owner.id) continue;
    const act = (action: PersonImport['action'], id?: string) => people.push({ name: p.username, action, ...(id ? { id } : {}) });
    if ((await db.query(`select 1 from app_user where plex_id = $1`, [String(p.id)])).rowCount) { act('keep'); continue; }
    if (dryRun) {
      const byEmail = p.email ? (await db.query(`select 1 from app_user where lower(email) = lower($1) and plex_id is null limit 1`, [p.email])).rowCount : 0;
      act(byEmail ? 'link' : 'add');
      continue;
    }
    if (await linkByEmail(db, p)) { act('link'); continue; }
    act('add', await addUser(db, { username: p.username, email: p.email ?? null, plexId: String(p.id), avatar: p.thumb ?? null, roles: ['request', 'create_issues'], ratingCap: plexRatingCap(p), uninvited: true, noLibraries }));
  }
  return { added: people.filter((x) => x.action === 'add').length, linked: people.filter((x) => x.action === 'link').length, people };
}

/** A connected Jellyfin or Emby server (the first, or the one named), as a client that can list its users. */
const jellyfinServerOf = async (db: pg.Pool, f: Fetch, serverId?: string) => {
  const { rows: [srv] } = await db.query<Parameters<typeof connect>[0]>(
    `select id, kind, name, settings from media_server where kind in ('jellyfin', 'emby') and ($1::uuid is null or id = $1) order by created_at limit 1`, [serverId ?? null]);
  return srv ? { kind: srv.kind as 'jellyfin' | 'emby', client: connect(srv, f) as JellyfinServer } : undefined;
};

/**
 * Adds everyone with an account on the Jellyfin or Emby server. With `dryRun` nothing is written. Undefined when there
 * is no such server. A name is not proof of who someone is: a Muse account with the same username is linked only when
 * both are admins (the owner bringing their own server over). Any other match is left alone and reported, since an
 * invited person could have picked that name to receive someone else's sign-in. Someone the old server limited to
 * chosen libraries starts with none here: Muse's libraries are not the old server's, so an admin chooses.
 */
export async function importJellyfinPeople(db: pg.Pool, f: Fetch, o: { dryRun?: boolean; serverId?: string; /** A client for that server that is already signed in, to save signing in again. */ client?: JellyfinServer } = {}): Promise<{ added: number; linked: number; kind: 'jellyfin' | 'emby'; people: PersonImport[] } | undefined> {
  const srv = await jellyfinServerOf(db, f, o.serverId);
  if (!srv) return undefined;
  const people: PersonImport[] = [];
  for (const ju of await (o.client ?? srv.client).users()) {
    const limited = !ju.isAdmin && ju.enableAllFolders === false;
    const cap = jellyfinRatingCap(ju.maxParentalRating);
    // Only for a new person: one already in Muse keeps the limits an admin gave them here.
    const parental = jellyfinParental(ju);
    const limits = !!parental || (!!ju.blockUnrated && !!cap);
    const act = (action: PersonImport['action'], id?: string) => people.push({ name: ju.name, action, ...(id ? { id } : {}), ...(action === 'add' && limited ? { limited } : {}), ...(action === 'add' && limits ? { limits } : {}) });
    if ((await db.query(`select 1 from app_user where jellyfin_id = $1`, [ju.id])).rowCount) { act('keep'); continue; }
    const { rows: [same] } = await db.query<{ id: string; admin: boolean }>(`select id, 'admin' = any (roles) as admin from app_user where lower(username) = lower($1) and jellyfin_id is null and parent_id is null limit 1`, [ju.name]);
    if (same && !(same.admin && ju.isAdmin)) { act('clash'); continue; }
    if (o.dryRun) { act(same ? 'link' : 'add'); continue; }
    const avatarData = ju.hasAvatar ? await fetchJellyfinAvatarDataUrl(srv.client, ju.id) : null;
    const r = await db.query(
      `update app_user set jellyfin_id = $2, rating_cap = coalesce(rating_cap, $3), avatar = coalesce(avatar, $4)
       where id = $1 and jellyfin_id is null
       returning id, rating_cap as cap`,
      [same?.id ?? null, ju.id, cap ?? null, avatarData],
    );
    if (r.rowCount) { await clampProfiles(db, r.rows[0].id, r.rows[0].cap); act('link'); continue; }
    act('add', await addUser(db, { username: ju.name, email: null, jellyfinId: ju.id, avatar: avatarData, roles: ['request', 'create_issues'], ratingCap: cap, uninvited: true, noLibraries: limited, parental }));
  }
  return { added: people.filter((x) => x.action === 'add').length, linked: people.filter((x) => x.action === 'link').length, kind: srv.kind, people };
}

export function authRoutes(app: FastifyInstance, { db, fetch: fx, aggregatorUrl }: { db: pg.Pool; fetch?: Fetch; aggregatorUrl?: string | null }) {
  const f = fx ?? fetch;
  authGuard(app, db);
  const loginLimiter = createAuthRateLimiter(20, 15 * 60_000);
  // Starting a sign-in with Plex, Jellyfin or single sign-on needs no account and makes Muse call another service:
  // 30 starts per address in ten minutes, so nobody can queue calls to it without end.
  const startLimiter = createAuthRateLimiter(30, 10 * 60_000);
  // Asking how a started sign-in is going also reaches the other service, and a waiting page asks every second or two.
  const askLimiter = createAuthRateLimiter(600, 10 * 60_000);
  const tooManyStarts = (req: FastifyRequest, reply: FastifyReply, limiter = startLimiter): boolean => {
    const rate = limiter.check(`start:${authClientIp(req)}`);
    if (rate.allowed) return false;
    void reply.header('retry-after', String(rate.retryAfterSec)).code(429).send({ error: 'Too many sign-in attempts. Please try again later.' });
    return true;
  };
  const pinLimiter = createAuthRateLimiter(10, 15 * 60_000);
  const authPinNonces = new Map<number, { nonceHash: string; expiresAt: number }>();
  const mePinOwners = new Map<number, { userId: string; expiresAt: number }>();
  const prunePins = (now = Date.now()) => {
    for (const [k, v] of authPinNonces) if (v.expiresAt <= now) authPinNonces.delete(k);
    for (const [k, v] of mePinOwners) if (v.expiresAt <= now) mePinOwners.delete(k);
  };

  app.get('/api/auth/status', async (req) => {
    const n = await userCount(db);
    const oidc = await getSetting<OidcConfig>(db, 'oidc');
    const jellyfin = (await db.query(`select 1 from media_server where kind in ('jellyfin', 'emby') limit 1`)).rowCount;
    const savedDirect = await getSetting<boolean>(db, 'cache.directImages');
    const directEnabled = Boolean(aggregatorUrl) && (savedDirect ?? (process.env.MUSE_DIRECT_IMAGES === '1'));
    return {
      setup: n === 0,
      user: req.user ?? null,
      closedPages: await closedPages(db, req.user), // menu entries the guard would refuse this person
      methods: { local: true, plex: true, jellyfin: Boolean(jellyfin), oidc: Boolean(oidc?.issuer) },
      imageCdn: { enabled: directEnabled, aggregatorUrl: directEnabled ? (aggregatorUrl ?? null) : null },
    };
  });

  /** Initializes the guided first-run wizard state once when the owner account is first created. */
  const initWizardIfNew = async () => {
    const existing = await getSetting(db, 'onboarding.wizard');
    if (!existing) {
      await setSetting(db, 'onboarding.wizard', {
        status: 'in_progress',
        path: null,
        step: 'start',
        media: ['movie', 'tv', 'music'],
        updatedAt: new Date().toISOString(),
      });
    }
  };

  /** First run: the first account is the admin. */
  app.post<{ Body: { username: string; password: string } }>('/api/auth/setup', {
    schema: { body: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string', minLength: 1 }, password: { type: 'string', minLength: 8 } } } },
  }, async (req, reply) => {
    // Checked before the password is hashed: once Muse is set up this route is a cheap "no", not free work for anyone who asks.
    if ((await userCount(db)) > 0) return reply.code(409).send({ error: 'MUSE is already set up. Sign in instead.' });
    const pwHash = await hashPassword(req.body.password);
    const c = await db.connect();
    let userId: string | undefined;
    try {
      await c.query('begin');
      await c.query(`select pg_advisory_xact_lock(72819401)`);
      if ((await userCount(c)) > 0) {
        await c.query('rollback');
        return reply.code(409).send({ error: 'MUSE is already set up. Sign in instead.' });
      }
      const { rows: [u] } = await c.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ($1, $2, '{admin}') returning id`, [req.body.username, pwHash]);
      await c.query('commit');
      userId = u!.id;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
    await initWizardIfNew();
    authEvents.emit('setup-complete');
    await startSession(db, reply, userId, req);
    return reply.code(201).send({ ok: true });
  });

  app.post<{ Body: { username: string; password: string } }>('/api/auth/login', {
    schema: { body: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string' }, password: { type: 'string' } } } },
  }, async (req, reply) => {
    const rate = loginLimiter.check(`login:${authClientIp(req)}`);
    if (!rate.allowed) {
      reply.header('retry-after', String(rate.retryAfterSec));
      return reply.code(429).send({ error: 'Too many sign-in attempts. Please try again later.' });
    }
    const { rows: [u] } = await db.query<{ id: string; password_hash: string | null }>(
      // Emails aren't unique (a linked Plex account can share one): take an account that has a password, the username match first.
      `select id, password_hash from app_user where (lower(username) = lower($1) or lower(email) = lower($1)) and password_hash is not null
       order by (lower(username) = lower($1)) desc, created_at limit 1`, [req.body.username]);
    if (!u || !(await checkPassword(req.body.password, u.password_hash))) {
      // Logged against the account when there is one; the name that was typed is not kept (people type passwords there).
      await recordAuthEvent(db, { userId: u?.id ?? null, kind: 'sign-in-failed', device: describeAgent(req.headers['user-agent']), address: authClientIp(req) });
      return reply.code(401).send({ error: 'Wrong username or password' });
    }
    await startSession(db, reply, u.id, req);
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const cookie = sessionCookie(req);
    if (cookie) {
      const tokenHash = hashToken(cookie);
      // Signed stream addresses made for this person stop with the sign-out (a shared computer keeps none that work),
      // in the same statement that ends the session: one cannot happen without the other, so a sign-out that failed
      // can be tried again.
      // ponytail: this ends the person's links on their other devices too; players ask for a new plan. Per-device links if that hurts.
      const { rows: [gone] } = await db.query<{ userId: string; name: string | null; agent: string | null }>(
        `with gone as (delete from session where token = $1 returning user_id, name, user_agent),
              reset as (update app_user set links_reset_at = now() where id in (select user_id from gone))
         select user_id as "userId", name, user_agent as agent from gone`, [tokenHash]);
      authEvents.emit('session-revoked', tokenHash);
      if (gone) await recordAuthEvent(db, { userId: gone.userId, kind: 'sign-out', device: gone.name ?? describeAgent(gone.agent), address: authClientIp(req) });
    }
    // An app's token that is no longer good (run out, or already signed out) ends nothing here: say so, so the app
    // gets a new one and asks again instead of believing it signed out.
    if (!cookie && /^bearer /i.test(req.headers.authorization ?? '') && !req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    if (req.mobileDeviceId) {
      // An app signing out ends its own device (and what it paired), as removing it on the Devices page does.
      const { rows: [gone] } = await db.query<{ hash: string; userId: string | null; name: string }>(
        `update mobile_device set revoked_at = now() where id = $1 and revoked_at is null
         returning access_token_hash as hash, user_id as "userId", device_name as name`, [req.mobileDeviceId]);
      if (gone) {
        authEvents.emit('session-revoked', gone.hash);
        await endPairedStreams(db, [req.mobileDeviceId]);
        if (gone.userId) {
          await revokeLeftovers(db, [gone.userId]);
          await recordAuthEvent(db, { userId: gone.userId, kind: 'sign-out', device: gone.name, address: authClientIp(req) });
        }
      }
    }
    appendSetCookie(reply, `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${shouldSetSecureCookie(req) ? '; Secure' : ''}`);
    return { ok: true };
  });

  // Plex sign-in: the owner becomes admin on first run; afterwards, people the owner shares their server with can sign in.
  const plexClientId = () => installClientId(db);
  app.post('/api/auth/plex', async (req, reply) => {
    if (tooManyStarts(req, reply)) return reply;
    prunePins();
    const pin = await createPin({ clientId: await plexClientId(), product: 'MUSE', fetch: f });
    const pinNonce = b64url(randomBytes(24));
    authPinNonces.set(pin.id, { nonceHash: hashToken(pinNonce), expiresAt: Date.now() + 10 * 60_000 });
    appendSetCookie(
      reply,
      `${PLEX_PIN_COOKIE}=${pinNonce}; Path=/api/auth/plex; HttpOnly; SameSite=Lax; Max-Age=600${shouldSetSecureCookie(req) ? '; Secure' : ''}`,
    );
    return { id: pin.id, authUrl: pin.authUrl };
  });
  /** People the owner shares Plex with: friends plus Plex Home members. */
  const plexPeople = (ownerToken: string) => plexPeopleOf(ownerToken, f);
  app.post<{ Params: { id: string }; Querystring: { invite?: string } }>('/api/auth/plex/:id', async (req, reply) => {
    if (tooManyStarts(req, reply, askLimiter)) return reply;
    prunePins();
    const pinId = Number(req.params.id);
    const pinEntry = Number.isInteger(pinId) ? authPinNonces.get(pinId) : undefined;
    const pinCookie = readCookie(req, PLEX_PIN_COOKIE);
    if (!pinEntry || !pinCookie || !hashEqual(hashToken(pinCookie), pinEntry.nonceHash)) {
      return reply.code(403).send({ error: 'Plex sign-in session expired or did not start in this browser. Try signing in again.' });
    }
    const token = await checkPin(pinId, { clientId: await plexClientId(), fetch: f });
    if (!token) return { done: false };
    authPinNonces.delete(pinId);
    appendSetCookie(reply, `${PLEX_PIN_COOKIE}=; Path=/api/auth/plex; HttpOnly; SameSite=Lax; Max-Age=0${shouldSetSecureCookie(req) ? '; Secure' : ''}`);
    const pu = await plexUser(token, { fetch: f });
    let id = (await db.query<{ id: string }>(`select id from app_user where plex_id = $1`, [String(pu.id)])).rows[0]?.id;
    let firstRunCreated = false;
    if (!id) {
      const plexAccount = { username: pu.username, email: pu.email ?? null, plexId: String(pu.id), avatar: pu.thumb ?? null };
      const c = await db.connect();
      try {
        await c.query('begin');
        await c.query(`select pg_advisory_xact_lock(72819401)`);
        const found = (await c.query<{ id: string }>(`select id from app_user where plex_id = $1`, [String(pu.id)])).rows[0];
        if (found) {
          id = found.id;
          await c.query('commit');
        } else if ((await userCount(c)) === 0) {
          id = await addUser(c, { ...plexAccount, roles: ['admin'] });
          await c.query('commit');
          firstRunCreated = true;
        } else {
          await c.query('commit');
        }
      } catch (e) {
        await c.query('rollback').catch(() => undefined);
        throw e;
      } finally {
        c.release();
      }
      if (firstRunCreated) {
        await setAccountToken(db, token);
        await initWizardIfNew();
        authEvents.emit('setup-complete');
      } else if (!id && req.query.invite) {
        id = await redeemInvite(db, req.query.invite, (c, inv) => addUser(c, { ...plexAccount, email: plexAccount.email ?? inv.email, roles: inv.roles }));
        if (!id) return reply.code(410).send({ error: INVITE_GONE });
      } else if (!id) {
        const ownerToken = await accountToken(db);
        const shared = ownerToken ? (await plexPeople(ownerToken)).some((p) => p.id === pu.id) : false;
        if (!shared) return reply.code(403).send({ error: 'This Plex account doesn’t have access to the server. Ask the owner to share it with you, or for an invite link.' });
        id = (await linkByEmail(db, pu)) ?? (await addUser(db, { ...plexAccount, roles: ['request', 'create_issues'], uninvited: true }));
      }
    }
    if (!id) return reply.code(500).send({ error: 'Could not resolve Plex account' });
    // Kept server-side, encrypted, for watchlist sync (never returned to the browser); refreshed on every Plex sign-in.
    await savePlexToken(db, id, token, pu);
    await startSession(db, reply, id, req);
    return { done: true };
  });

  // ---------- Invites ----------
  const adminOnly = (req: FastifyRequest, reply: FastifyReply) => (can(req.user, 'admin') ? undefined : reply.code(403).send({ error: 'Only an admin can change this' }));
  app.get('/api/invites', async (req, reply) => adminOnly(req, reply) ?? (await db.query(
    `select i.id, i.email, i.note, i.roles, i.library_ids as "libraryIds", i.playback, i.plex_libraries as "plexLibraries", i.access_days as "accessDays", i.expires_at as "expiresAt", i.used_at as "usedAt", u.username as "usedBy", i.created_at as "createdAt"
       from invite i left join app_user u on u.id = i.used_by order by i.created_at desc`,
  )).rows);
  app.post<{ Body: { email?: string; note?: string; roles?: string[]; days?: number; accessDays?: number; send?: boolean; baseUrl?: string; plexLibraries?: string[]; libraryIds?: string[]; playback?: StoredPolicy } }>('/api/invites', {
    schema: { body: { type: 'object', additionalProperties: false, properties: {
      email: { type: 'string', maxLength: 200 }, note: { type: 'string', maxLength: 200 }, roles: { type: 'array', items: { type: 'string' } }, days: { type: 'integer', minimum: 1, maximum: 90 },
      accessDays: { type: 'integer', minimum: 1, maximum: 365 },
      send: { type: 'boolean' }, baseUrl: { type: 'string', maxLength: 500, pattern: '^https?://' },
      plexLibraries: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 20 } },
      // What the new account starts with: the libraries it may see (left out = every library) and its playback rules.
      libraryIds: { type: 'array', maxItems: 500, uniqueItems: true, items: { type: 'string', format: 'uuid' } }, playback: policySchema,
    } } },
  }, async (req, reply) => {
    // Emailing it goes through an email channel set up under Notifications.
    const mailer = req.body.send ? (await db.query<{ config: MailConfig }>(`select config from notification_channel where kind = 'email' and enabled and user_id is null order by name limit 1`)).rows[0]?.config : undefined;
    if (req.body.send && !req.body.email) return reply.code(400).send({ error: 'Add their email address to send the invite.' });
    if (req.body.send && !mailer) return reply.code(400).send({ error: 'Set up an email channel under Notifications first, so MUSE can send email.' });
    const plexLibraries = [...new Set(req.body.plexLibraries ?? [])];
    if (plexLibraries.length && !req.body.email) return reply.code(400).send({ error: 'Add their email address: Plex sends its invite there.' });
    const libraryIds = req.body.libraryIds ?? null;
    const rules = cleanPolicy(req.body.playback ?? {});
    if (typeof rules === 'string') return reply.code(400).send({ error: rules });
    if (libraryIds && (req.body.roles ?? []).includes('admin')) return reply.code(400).send({ error: 'Admins always see every library' });
    if (libraryIds?.length && (await db.query(`select 1 from library where id = any ($1::uuid[])`, [libraryIds])).rowCount !== libraryIds.length) {
      return reply.code(400).send({ error: 'One of those libraries does not exist' });
    }
    const token = randomBytes(24).toString('base64url');
    const accessDays = req.body.accessDays ?? null;
    const grantExpiryDays = plexLibraries.length > 0 && accessDays && accessDays > 0 ? accessDays : null;
    const { rows: [inv] } = await db.query<{ id: string; expiresAt: string }>(
      `insert into invite (token_hash, email, note, roles, plex_libraries, access_days, plex_access_expires_at, created_by, expires_at, library_ids, playback)
       values ($1, $2, $3, $4, $5, $6, case when $9::int is not null then now() + make_interval(days => $9) else null end, $7, now() + make_interval(days => $8), $10, jsonb_strip_nulls($11::jsonb))
       returning id, expires_at as "expiresAt"`,
      [hashToken(token), req.body.email || null, req.body.note || null, req.body.roles ?? ['request', 'create_issues'], plexLibraries, accessDays, req.user?.id ?? null, req.body.days ?? 7, grantExpiryDays, libraryIds, JSON.stringify(rules)],
    );
    // Plex access with the invite: plex.tv emails them its own invite to the server, for these libraries.
    if (plexLibraries.length) {
      try {
        await setPlexLibraries(db, fx, { plexId: null, email: req.body.email! }, plexLibraries);
      } catch (e) {
        await db.query(`delete from invite where id = $1`, [inv!.id]);
        if (e instanceof SharingError) return reply.code(e.code).send({ error: e.message });
        throw e;
      }
    }
    if (mailer) {
      const base = ((await getSetting<string>(db, 'publicUrl')) || req.body.baseUrl || '').replace(/\/+$/, '').replace(/#.*$/, '');
      const link = `${base}/#/invite/${token}`;
      const until = new Date(inv!.expiresAt).toLocaleDateString('en', { month: 'long', day: 'numeric' });
      try {
        await mail.send({ ...mailer, to: [req.body.email!], subject: 'You’re invited to MUSE',
          text: `${req.user?.username ?? 'Someone'} invited you to MUSE, where you can ask for movies and shows and see what’s on.\n\nOpen this link to make your account (or sign in with Plex):\n${link}\n\nIt works once, until ${until}.` });
      } catch (e) {
        await db.query(`delete from invite where id = $1`, [inv!.id]);
        if (plexLibraries.length && req.body.email) {
          await unsharePlex(db, fx, { plexId: null, email: req.body.email }).catch(() => undefined);
        }
        return reply.code(502).send({ error: `The invite couldn’t be emailed: ${(e as Error).message}` });
      }
      return reply.code(201).send({ ...inv, emailed: true });
    }
    // The token is only ever shown here; the browser turns it into a link.
    return reply.code(201).send({ ...inv, token });
  });
  app.delete<{ Params: { id: string } }>('/api/invites/:id', async (req, reply) => {
    const r = await db.query(`delete from invite where id = $1`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Invite not found' });
  });
  /** Public: what an invite link is for, so the page can greet the person. */
  app.get<{ Params: { token: string } }>('/api/auth/invite/:token', async (req, reply) => {
    const { rows: [inv] } = await db.query(`select email, expires_at as "expiresAt" from invite where token_hash = $1 and used_at is null and expires_at > now()`, [hashToken(req.params.token)]);
    return inv ?? reply.code(410).send({ error: INVITE_GONE });
  });
  /** Accept an invite with a new username and password (no Plex needed). */
  app.post<{ Params: { token: string }; Body: { username: string; password: string } }>('/api/auth/invite/:token', {
    schema: { body: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string', minLength: 1, maxLength: 60 }, password: { type: 'string', minLength: 8 } } } },
  }, async (req, reply) => {
    // The invite first: without a valid one this route says nothing about which usernames exist.
    if (!(await db.query(`select 1 from invite where token_hash = $1 and used_at is null and expires_at > now()`, [hashToken(req.params.token)])).rowCount) return reply.code(410).send({ error: INVITE_GONE });
    const taken = (await db.query(`select 1 from app_user where lower(username) = lower($1)`, [req.body.username])).rowCount;
    if (taken) return reply.code(409).send({ error: 'That username is taken. Pick another.' });
    const id = await redeemInvite(db, req.params.token, async (c, inv) =>
      addUser(c, { username: req.body.username, email: inv.email, passwordHash: await hashPassword(req.body.password), roles: inv.roles, exactUsername: true }));
    if (!id) return reply.code(410).send({ error: INVITE_GONE });
    await startSession(db, reply, id, req);
    return reply.code(201).send({ ok: true });
  });

  // ---------- Linking Plex to an existing account ----------
  // A linked Plex or Jellyfin account signs in as this person from then on, so linking is done from the person's own
  // browser session: a leaked API key or app token must not be able to add a sign-in that outlives it.
  app.post('/api/me/plex', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    if (!isBrowserSession(req)) return reply.code(403).send({ error: BROWSER_ONLY });
    if (req.user.parentId) return reply.code(403).send({ error: 'A managed profile cannot be linked to another account' });
    prunePins();
    const pin = await createPin({ clientId: await plexClientId(), product: 'MUSE', fetch: f });
    mePinOwners.set(pin.id, { userId: req.user.id, expiresAt: Date.now() + 10 * 60_000 });
    return { id: pin.id, authUrl: pin.authUrl };
  });
  app.post<{ Params: { id: string } }>('/api/me/plex/:id', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    if (!isBrowserSession(req)) return reply.code(403).send({ error: BROWSER_ONLY });
    if (req.user.parentId) return reply.code(403).send({ error: 'A managed profile cannot be linked to another account' });
    prunePins();
    const pinId = Number(req.params.id);
    const owner = Number.isInteger(pinId) ? mePinOwners.get(pinId) : undefined;
    if (!owner || owner.userId !== req.user.id) {
      return reply.code(403).send({ error: 'That Plex link request did not belong to your session. Start linking again.' });
    }
    const token = await checkPin(pinId, { clientId: await plexClientId(), fetch: f });
    if (!token) return { done: false };
    mePinOwners.delete(pinId);
    const pu = await plexUser(token, { fetch: f });
    const other = (await db.query(`select 1 from app_user where plex_id = $1 and id <> $2`, [String(pu.id), req.user.id])).rowCount;
    if (other) return reply.code(409).send({ error: 'That Plex account is already linked to someone else’s MUSE account.' });
    await db.query(`update app_user set plex_id = $2, avatar = coalesce(avatar, $3), email = coalesce(email, $4) where id = $1`, [req.user.id, String(pu.id), pu.thumb ?? null, pu.email ?? null]);
    await savePlexToken(db, req.user.id, token, pu);
    return { done: true, username: pu.username };
  });
  app.delete('/api/me/plex', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    const { rows: [u] } = await db.query<{ other: boolean }>(`select (password_hash is not null or jellyfin_id is not null or oidc_sub is not null) as other from app_user where id = $1`, [req.user.id]);
    if (!u?.other) return reply.code(400).send({ error: 'Set a password first, so you can still sign in without Plex.' });
    await db.query(`update app_user set plex_id = null where id = $1`, [req.user.id]); // its identity row and token go with it
    await db.query(`delete from setting where key = $1`, [`watchlist.etag:${req.user.id}`]);
    return { ok: true };
  });

  // ---------- Linking Jellyfin/Emby to an existing account ----------
  app.post<{ Body: { username?: string; password?: string; quickConnectSecret?: string } }>('/api/me/jellyfin', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          username: { type: 'string', minLength: 1, maxLength: 120 },
          password: { type: 'string', maxLength: 200 },
          quickConnectSecret: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    if (!isBrowserSession(req)) return reply.code(403).send({ error: BROWSER_ONLY });
    if (req.user.parentId) return reply.code(403).send({ error: 'A managed profile cannot be linked to another account' });
    const { rows: [srv] } = await db.query<{ kind: 'jellyfin' | 'emby'; settings: { url: string } }>(
      `select kind, settings from media_server where kind in ('jellyfin', 'emby') order by created_at limit 1`,
    );
    if (!srv) return reply.code(400).send({ error: 'No Jellyfin or Emby server is connected' });
    const jf = new JellyfinServer({ url: srv.settings.url, flavor: srv.kind, fetch: f });
    const isQuickConnect = Boolean(req.body.quickConnectSecret);
    let auth;
    try {
      if (isQuickConnect) {
        if (srv.kind !== 'jellyfin') return reply.code(400).send({ error: 'Quick Connect is only supported on Jellyfin' });
        auth = await jf.authenticateWithQuickConnect(req.body.quickConnectSecret!);
      } else if (req.body.username) {
        auth = await jf.authenticateByName(req.body.username, req.body.password ?? '');
      } else {
        return reply.code(400).send({ error: 'Enter your username and password, or provide a Quick Connect secret.' });
      }
    } catch (e) {
      if (e instanceof HttpError) {
        if (isQuickConnect && e.status === 404) return reply.code(410).send({ error: 'Quick Connect code expired. Request a new code.' });
        if (e.status === 400 || e.status === 401 || e.status === 403) {
          return reply.code(401).send({ error: isQuickConnect ? 'Quick Connect authorization was not approved.' : 'Wrong username or password' });
        }
        return reply.code(502).send({ error: 'Could not reach the Jellyfin/Emby server. Try again.' });
      }
      if (e instanceof TypeError) {
        return reply.code(502).send({ error: 'Could not reach the Jellyfin/Emby server. Try again.' });
      }
      throw e;
    }
    if (!auth.user?.id) return reply.code(401).send({ error: 'Authentication failed' });
    const avatarData = auth.user.hasAvatar ? await fetchJellyfinAvatarDataUrl(jf, auth.user.id) : null;
    const cap = jellyfinRatingCap(auth.user.maxParentalRating);
    const { rows: [cur] } = await db.query<{ roles: string[]; rating_cap: string | null }>(
      `select roles, rating_cap from app_user where id = $1`,
      [req.user.id],
    );
    const nextCap = cur && !cur.roles.includes('admin') && cap
      ? stricterCap(cur.rating_cap, cap)
      : cur?.rating_cap ?? null;
    try {
      await db.query(
        `update app_user set jellyfin_id = $2, avatar = coalesce(avatar, $3), rating_cap = $4 where id = $1`,
        [req.user.id, auth.user.id, avatarData, nextCap],
      );
      await clampProfiles(db, req.user.id, nextCap);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') {
        return reply.code(409).send({ error: 'That Jellyfin/Emby account is already linked to someone else’s MUSE account.' });
      }
      throw e;
    }
    if (auth.token) await saveJellyfinToken(db, req.user.id, auth.token, { username: auth.user.name || req.body.username });
    await enqueue(db, 'sync-plex-watched', { jellyfinOnly: true }, { dedupeKey: 'sync-jf-watched' });
    return { ok: true, username: auth.user.name || req.body.username || '' };
  });

  app.delete('/api/me/jellyfin', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    const r = await db.query(
      `update app_user set jellyfin_id = null
       where id = $1 and (password_hash is not null or plex_id is not null or oidc_sub is not null)
       returning id`,
      [req.user.id],
    );
    if (!r.rowCount) return reply.code(400).send({ error: 'Set a password first, so you can still sign in without Jellyfin/Emby.' });
    return { ok: true };
  });
  // ---------- Plex Home profiles ----------
  // Switching works as in Plex's own apps: from a signed-in Home member's token, to another profile (plex.tv checks its PIN).
  // The profile's own token is kept like any Plex sign-in, so its watchlist, history and marks are its own.
  const homeOf = async (userId: string): Promise<PlexHomeUser[]> => {
    const token = await userPlexToken(db, userId);
    if (!token) return [];
    try {
      return await plexHomeUsers(token, { fetch: f });
    } catch (e) {
      if (e instanceof HttpError) return []; // not in a Plex Home, or plex.tv is away
      throw e;
    }
  };
  app.get('/api/me/plex-home', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    const { rows: [me] } = await db.query<{ plex_id: string | null }>(`select plex_id from app_user where id = $1`, [req.user.id]);
    const home = await homeOf(req.user.id);
    return home.length < 2 ? [] : home.map((h) => ({ id: String(h.id), name: h.username, thumb: h.thumb ?? null, pin: h.pin, managed: h.managed, admin: h.admin, ratingCap: plexRatingCap(h) ?? null, current: String(h.id) === me?.plex_id }));
  });
  app.post<{ Params: { id: string }; Body: { pin?: string } }>('/api/me/plex-home/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: '^\\d{1,12}$' } } }, body: { type: ['object', 'null'], additionalProperties: false, properties: { pin: { type: 'string', pattern: '^\\d{4}$' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    if (!isBrowserSession(req)) return reply.code(403).send({ error: BROWSER_ONLY });
    if (req.user.parentId) return reply.code(403).send({ error: 'A managed profile cannot be linked to another account' });
    // A Plex Home profile is a separate account here, without this person's playback rules: not a way around them.
    if (Object.keys(req.user.playback ?? {}).length) return reply.code(403).send({ error: 'Your account has playback limits, so it cannot switch to a Plex Home profile here.' });
    // The person's own count first: once it is spent, no further address is remembered for them.
    const userRate = pinLimiter.check(`plex-home-user:${req.user.id}`);
    const rate = userRate.allowed ? pinLimiter.check(`plex-home:${req.user.id}:${authClientIp(req)}`) : { allowed: true, retryAfterSec: 0 };
    if (!rate.allowed || !userRate.allowed) {
      reply.header('retry-after', String(Math.max(rate.retryAfterSec, userRate.retryAfterSec)));
      return reply.code(429).send({ error: 'Too many PIN attempts. Please wait a few minutes.' });
    }
    const profile = (await homeOf(req.user.id)).find((h) => String(h.id) === req.params.id);
    if (!profile) return reply.code(404).send({ error: 'That profile isn’t in your Plex Home.' });
    // Someone with limits here gets out of them only past a PIN: a profile without one would be an open door to
    // whatever that profile may see. Moving to a profile Plex limits at least as tightly opens nothing, so that is
    // allowed (one child to another). A limit in another country's system has no exact equal in Plex's, so it needs
    // the PIN. Someone limited by tags or chosen libraries never gets here (the guard refuses them this route); they
    // are named below so that stays true if the guard changes.
    const scope = scopeFor(req.user);
    const theirs = plexRatingCap(profile);
    const mine = req.user.ratingCap;
    const opensMore = !!scope && (!theirs || !mine || mine.includes(':') || overCap(theirs, mine) || !!(scope.libraries || scope.blockedTags || scope.allowedTags || scope.account));
    if (!profile.pin && opensMore) return reply.code(403).send({ error: `Your account has limits, so it can only switch to a profile that has a PIN. ${profile.username} has none.` });
    if (profile.pin && !req.body?.pin) return reply.code(400).send({ error: `Enter ${profile.username}’s PIN.` });
    let token: string;
    try {
      token = await plexHomeSwitch((await userPlexToken(db, req.user.id))!, profile.id, profile.pin ? req.body!.pin : undefined, { fetch: f });
    } catch (e) {
      if (e instanceof HttpError && (e.status === 401 || e.status === 403)) return reply.code(403).send({ error: 'Wrong PIN. Try again.' }); // not 401: they're still signed in
      throw e;
    }
    const pu = await plexUser(token, { fetch: f });
    const cap = plexRatingCap(profile);
    let id = (await db.query<{ id: string }>(`select id from app_user where plex_id = $1`, [String(pu.id)])).rows[0]?.id;
    id ??= (await linkByEmail(db, pu)) ?? (await addUser(db, { username: pu.username || profile.username, email: pu.email ?? null, plexId: String(pu.id), avatar: pu.thumb ?? profile.thumb ?? null, roles: ['request', 'create_issues'], ratingCap: cap, uninvited: true }));
    // Plex's restriction tightens the limit here and never loosens it: a limit an admin set in Muse stays, or a
    // child could raise their own by switching to themselves with their own PIN.
    const { rows: [target] } = await db.query<{ roles: string[]; cap: string | null; parental: Parental | null }>(`select roles, rating_cap as cap, parental from app_user where id = $1`, [id]);
    const nextCap = target!.roles.includes('admin') ? target!.cap : stricterCap(target!.cap, cap);
    // Without a PIN, the account behind the profile must not allow more than the caller has either: Plex's limit says
    // nothing about what Muse lets that account see (an admin, unrated titles, a looser limit kept from before).
    if (!profile.pin && scope && (target!.roles.includes('admin') || !nextCap || overCap(nextCap, mine!) || (!!target!.parental?.allowUnrated && !req.user.parental?.allowUnrated))) {
      return reply.code(403).send({ error: `Your account has limits, so it can only switch to a profile that has a PIN. ${profile.username} has none.` });
    }
    if (nextCap !== target!.cap) await db.query(`update app_user set rating_cap = $2 where id = $1`, [id, nextCap]);
    await clampProfiles(db, id, nextCap);
    await savePlexToken(db, id, token, pu);
    // The browser's session becomes the profile's: the old one ends.
    // As when switching Muse's own profiles, stream addresses made as the person left stop here, in the statement
    // that ends their session.
    const oldHash = hashToken(sessionCookie(req) ?? '');
    await db.query(`with gone as (delete from session where token = $1) update app_user set links_reset_at = now() where id = $2`, [oldHash, req.user.id]);
    authEvents.emit('session-revoked', oldHash);
    await startSession(db, reply, id, req);
    return { ok: true, username: pu.username || profile.username };
  });

  /** How the signed-in person can sign in, for their account page. */
  app.get('/api/me/logins', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    return (await db.query(`select plex_id is not null as plex, password_hash is not null as password, jellyfin_id is not null as jellyfin, oidc_sub is not null as sso from app_user where id = $1`, [req.user.id])).rows[0];
  });
  app.post<{ Body: { password: string; current?: string } }>('/api/me/password', {
    schema: { body: { type: 'object', required: ['password'], properties: { password: { type: 'string', minLength: 8 }, current: { type: 'string' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    if (req.user.parentId) return reply.code(403).send({ error: 'A managed profile has no password. Use a PIN.' });
    const rate = loginLimiter.check(`me-pw:${req.user.id}:${authClientIp(req)}`);
    if (!rate.allowed) {
      reply.header('retry-after', String(rate.retryAfterSec));
      return reply.code(429).send({ error: 'Too many password attempts. Please try again later.' });
    }
    const { rows: [u] } = await db.query<{ password_hash: string | null }>(`select password_hash from app_user where id = $1`, [req.user.id]);
    if (u?.password_hash && !(await checkPassword(req.body.current ?? '', u.password_hash))) return reply.code(401).send({ error: 'Your current password is wrong' });
    // A first password has no current one to prove who is asking, so it is set only from the person's own browser session.
    if (!u?.password_hash && !isBrowserSession(req)) return reply.code(403).send({ error: 'Set your first password from Muse in a browser, signed in as yourself.' });
    await db.query(`update app_user set password_hash = $2 where id = $1`, [req.user.id, await hashPassword(req.body.password)]);
    // Revoke all other browser sessions and mobile device tokens on password change.
    const currentHash = req.sessionTokenHash ?? '';
    await revokeHousehold(db, req.user.id, currentHash);
    await recordAuthEvent(db, { userId: req.user.id, kind: 'signed-out', device: 'Every other device (password changed)', address: authClientIp(req) });
    return { ok: true };
  });

  /** Adds everyone the owner shares Plex with (friends and Plex Home, managed users too). Matching emails link to existing accounts. */
  app.post('/api/users/import-plex', async (_req, reply) => {
    const done = await importPlexPeople(db, f);
    return done ? { added: done.added, linked: done.linked } : reply.code(400).send({ error: 'Connect Plex first (Settings → Servers).' });
  });

  const jellyfinServer = () => jellyfinServerOf(db, f);

  /** Adds everyone with an account on the Jellyfin or Emby server (importJellyfinPeople says who is linked and who is left alone). */
  app.post('/api/users/import-jellyfin', async (_req, reply) => {
    const done = await importJellyfinPeople(db, f);
    if (!done) return reply.code(400).send({ error: 'Connect Jellyfin or Emby first (Settings → Plex and Jellyfin).' });
    // `notLinked`: a Muse account has the name and is not linked (left alone; link it by hand). `limited`: added with no libraries.
    // `limitsCarried`: added with the old server's tag limits, or its hiding of unrated titles.
    const names = (which: (p: PersonImport) => unknown) => done.people.filter(which).map((p) => p.name);
    return { added: done.added, linked: done.linked, kind: done.kind, notLinked: names((p) => p.action === 'clash'), limited: names((p) => p.limited), limitsCarried: names((p) => p.limits) };
  });

  /** Accounts on Plex and on Jellyfin or Emby that a MUSE account can be linked to, for the People page. */
  app.get('/api/users/accounts', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can see this' });
    const ownerToken = await accountToken(db);
    const srv = await jellyfinServer();
    const [plex, jellyfin] = await Promise.all([
      ownerToken ? Promise.all([plexUser(ownerToken, { fetch: f }), plexPeople(ownerToken)]).then(([o, ps]) => [o, ...ps.filter((p) => p.id !== o.id)].map((p) => ({ id: String(p.id), name: p.username, thumb: p.thumb ?? null }))).catch(() => null) : null,
      srv ? srv.client.users().then((us) => us.map((u) => ({ id: u.id, name: u.name, thumb: null }))).catch(() => null) : null,
    ]);
    return { plex, jellyfin, jellyfinKind: srv?.kind ?? null };
  });

  /** Shared completion flow for Jellyfin/Emby password login and Quick Connect login. */
  const completeJellyfinSignIn = async (
    req: FastifyRequest,
    reply: FastifyReply,
    srv: { kind: 'jellyfin' | 'emby'; settings: { url: string } },
    jfClient: JellyfinServer,
    auth: { token: string; user: { id: string; name: string; isAdmin: boolean; maxParentalRating?: number; hasAvatar?: boolean; enableAllFolders?: boolean; blockedTags?: string[]; allowedTags?: string[] } },
    fallbackUsername: string,
    invite?: string,
  ): Promise<{ ok: true } | { done: true } | ReturnType<FastifyReply['send']>> => {
    if (!auth.user?.id) return reply.code(401).send({ error: 'Wrong username or password' });
    const cap = jellyfinRatingCap(auth.user.maxParentalRating);
    const avatarData = auth.user.hasAvatar ? await fetchJellyfinAvatarDataUrl(jfClient, auth.user.id) : null;
    const existing = (await db.query<{ id: string; roles: string[]; rating_cap: string | null }>(
      `select id, roles, rating_cap from app_user where jellyfin_id = $1`,
      [auth.user.id],
    )).rows[0];
    let id = existing?.id;
    let firstRunCreated = false;
    if (!id) {
      const displayName = auth.user.name || fallbackUsername;
      const tryCreate = async (): Promise<string | 'forbidden-first-run' | 'invite-gone'> => {
        // Serialize first-run setup with an advisory lock so concurrent requests cannot race into double admins.
        const c = await db.connect();
        try {
          await c.query('begin');
          await c.query(`select pg_advisory_xact_lock(72819401)`);
          const found = (await c.query<{ id: string }>(`select id from app_user where jellyfin_id = $1`, [auth.user.id])).rows[0];
          if (found) {
            await c.query('commit');
            return found.id;
          }
          const n = await userCount(c);
          if (n === 0) {
            if (!auth.user.isAdmin) {
              await c.query('rollback');
              return 'forbidden-first-run';
            }
            const created = await addUser(c, { username: displayName, email: null, jellyfinId: auth.user.id, avatar: avatarData, roles: ['admin'], ratingCap: null });
            await c.query('commit');
            firstRunCreated = true;
            return created;
          }
          await c.query('commit');
        } catch (e) {
          await c.query('rollback').catch(() => {});
          throw e;
        } finally {
          c.release();
        }
        if (invite) {
          const redeemed = await redeemInvite(db, invite, (c, inv) =>
            addUser(c, { username: displayName, email: inv.email, jellyfinId: auth.user.id, avatar: avatarData, roles: inv.roles, ratingCap: cap }));
          return redeemed ?? 'invite-gone';
        }
        try {
          const id = await addUser(db, { username: displayName, email: null, jellyfinId: auth.user.id, avatar: avatarData, roles: ['request', 'create_issues'], ratingCap: cap, uninvited: true,
            // As on import: someone the server limits to chosen libraries starts with none here, until an admin chooses
            // (whatever the admin's choice for new accounts gives: fewer, never more).
            noLibraries: !auth.user.isAdmin && auth.user.enableAllFolders === false,
            parental: jellyfinParental(auth.user) });
          return id;
        } catch (e) {
          if ((e as { code?: string }).code === '23505') {
            const race = (await db.query<{ id: string }>(`select id from app_user where jellyfin_id = $1`, [auth.user.id])).rows[0];
            if (race) return race.id;
          }
          throw e;
        }
      };
      const outcome = await tryCreate();
      if (outcome === 'forbidden-first-run') {
        return reply.code(403).send({ error: `Sign in with a ${srv.kind === 'emby' ? 'Emby' : 'Jellyfin'} administrator account to finish initial setup.` });
      }
      if (outcome === 'invite-gone') return reply.code(410).send({ error: INVITE_GONE });
      id = outcome;
      if (firstRunCreated) {
        await initWizardIfNew();
        authEvents.emit('setup-complete');
      }
    } else if (existing) {
      if (!existing.roles.includes('admin') && cap) {
        const nextCap = stricterCap(existing.rating_cap, cap);
        if (nextCap !== existing.rating_cap) {
          await db.query(`update app_user set rating_cap = $2 where id = $1`, [id, nextCap]);
          await clampProfiles(db, id, nextCap);
        }
      }
      if (avatarData) {
        await db.query(`update app_user set avatar = coalesce(avatar, $2) where id = $1`, [id, avatarData]);
      }
    }
    if (auth.token) await saveJellyfinToken(db, id, auth.token, { username: auth.user.name || fallbackUsername });
    await startSession(db, reply, id, req);
    return { ok: true };
  };

  app.post<{ Body: { username: string; password: string }; Querystring: { invite?: string } }>('/api/auth/jellyfin', {
    schema: { body: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string', minLength: 1 }, password: { type: 'string' } } } },
  }, async (req, reply) => {
    const rate = loginLimiter.check(`jf:${authClientIp(req)}`);
    if (!rate.allowed) {
      reply.header('retry-after', String(rate.retryAfterSec));
      return reply.code(429).send({ error: 'Too many sign-in attempts. Please try again later.' });
    }
    const { rows: [srv] } = await db.query<{ kind: 'jellyfin' | 'emby'; settings: { url: string } }>(`select kind, settings from media_server where kind in ('jellyfin', 'emby') order by created_at limit 1`);
    if (!srv) return reply.code(400).send({ error: 'No Jellyfin or Emby server is connected' });
    const jfClient = new JellyfinServer({ url: srv.settings.url, flavor: srv.kind, username: req.body.username, password: req.body.password, fetch: f });
    let auth;
    try {
      auth = await jfClient.authenticateByName(req.body.username, req.body.password);
    } catch {
      return reply.code(401).send({ error: 'Wrong username or password' });
    }
    return completeJellyfinSignIn(req, reply, srv, jfClient, auth, req.body.username, req.query.invite);
  });

  // ---------- Jellyfin Quick Connect sign-in ----------
  app.get('/api/auth/jellyfin/quick-connect', async (req, reply) => {
    if (tooManyStarts(req, reply, askLimiter)) return reply;
    const { rows: [srv] } = await db.query<{ kind: 'jellyfin' | 'emby'; name: string; settings: { url: string } }>(
      `select kind, name, settings from media_server where kind = 'jellyfin' order by created_at limit 1`,
    );
    if (!srv) return { enabled: false };
    const jf = new JellyfinServer({ url: srv.settings.url, flavor: 'jellyfin', fetch: f });
    const enabled = await jf.quickConnectEnabled().catch(() => false);
    return { enabled, ...(enabled ? { serverName: srv.name } : {}) };
  });

  app.post('/api/auth/jellyfin/quick-connect', async (req, reply) => {
    if (tooManyStarts(req, reply)) return reply;
    const { rows: [srv] } = await db.query<{ kind: 'jellyfin'; name: string; settings: { url: string } }>(
      `select kind, name, settings from media_server where kind = 'jellyfin' order by created_at limit 1`,
    );
    if (!srv) return reply.code(400).send({ error: 'No Jellyfin server is connected' });
    const jf = new JellyfinServer({ url: srv.settings.url, flavor: 'jellyfin', fetch: f });
    try {
      const initiated = await jf.quickConnectInitiate();
      return { secret: initiated.secret, code: initiated.code, serverName: srv.name };
    } catch (e) {
      if (e instanceof HttpError || e instanceof TypeError) {
        return reply.code(502).send({ error: 'Quick Connect is currently unavailable.' });
      }
      throw e;
    }
  });

  app.post<{ Body: { secret: string; invite?: string } }>('/api/auth/jellyfin/quick-connect/check', {
    schema: {
      body: {
        type: 'object',
        required: ['secret'],
        additionalProperties: false,
        properties: {
          secret: { type: 'string', minLength: 1, maxLength: 200 },
          invite: { type: 'string', maxLength: 200 },
        },
      },
    },
  }, async (req, reply) => {
    if (tooManyStarts(req, reply, askLimiter)) return reply;
    const { rows: [srv] } = await db.query<{ kind: 'jellyfin'; settings: { url: string } }>(
      `select kind, settings from media_server where kind = 'jellyfin' order by created_at limit 1`,
    );
    if (!srv) return reply.code(400).send({ error: 'No Jellyfin server is connected' });
    const jf = new JellyfinServer({ url: srv.settings.url, flavor: 'jellyfin', fetch: f });
    try {
      const check = await jf.quickConnectCheck(req.body.secret);
      if (!check.authenticated) return { done: false };
      const auth = await jf.authenticateWithQuickConnect(req.body.secret);
      const res = await completeJellyfinSignIn(req, reply, srv, jf, auth, auth.user.name || 'jellyfin', req.body.invite);
      if (res && typeof res === 'object' && 'ok' in res) return { done: true };
      return res;
    } catch (e) {
      if (e instanceof HttpError && (e.status === 401 || e.status === 404)) {
        return reply.code(410).send({ error: 'Quick Connect code expired. Request a new code.' });
      }
      if (e instanceof HttpError || e instanceof TypeError) {
        return reply.code(502).send({ error: 'Quick Connect sign-in failed. Try again.' });
      }
      throw e;
    }
  });

  app.get('/api/auth/oidc/start', async (req, reply) => {
    if (tooManyStarts(req, reply)) return reply;
    const cfg = await getSetting<OidcConfig>(db, 'oidc');
    if (!cfg?.issuer) return reply.code(400).send({ error: 'Single sign-on isn’t set up' });
    // A sign-in that was started and never finished leaves its state behind: gone after ten minutes, as its cookie is.
    await db.query(`delete from setting where key like 'oidc:state:%' and jsonb_typeof(value->'at') = 'number' and (value->>'at')::bigint < $1`, [Date.now() - 10 * 60_000]);
    const d = await discover(cfg, f);
    const state = b64url(randomBytes(16));
    const nonce = b64url(randomBytes(16));
    const verifier = b64url(randomBytes(32));
    const browserToken = b64url(randomBytes(24));
    await setSetting(db, `oidc:state:${state}`, { nonce, verifier, browserHash: hashToken(browserToken), at: Date.now() });
    appendSetCookie(
      reply,
      `${OIDC_COOKIE}=${browserToken}; Path=/api/auth/oidc/callback; HttpOnly; SameSite=Lax; Max-Age=600${shouldSetSecureCookie(req) ? '; Secure' : ''}`,
    );
    const redirect = `${(await getSetting<string>(db, 'publicUrl')) ?? ''}/api/auth/oidc/callback`;
    const q = new URLSearchParams({ response_type: 'code', client_id: cfg.clientId, redirect_uri: redirect, scope: 'openid profile email', state, nonce, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' });
    return reply.redirect(`${d.authorization_endpoint}?${q}`);
  });

  app.get<{ Querystring: { code?: string; state?: string } }>('/api/auth/oidc/callback', async (req, reply) => {
    const cfg = await getSetting<OidcConfig>(db, 'oidc');
    const st = req.query.state
      ? (await db.query<{ value: { nonce: string; verifier: string; browserHash?: string; at: number } }>(
        `delete from setting where key = $1 returning value`,
        [`oidc:state:${req.query.state}`],
      )).rows[0]?.value
      : undefined;
    const browserCookie = readCookie(req, OIDC_COOKIE);
    appendSetCookie(reply, `${OIDC_COOKIE}=; Path=/api/auth/oidc/callback; HttpOnly; SameSite=Lax; Max-Age=0${shouldSetSecureCookie(req) ? '; Secure' : ''}`);
    if (
      !cfg || !st || !req.query.code || Date.now() - st.at > 10 * 60_000
      || !st.browserHash || !browserCookie || !hashEqual(hashToken(browserCookie), st.browserHash)
    ) {
      return reply.code(400).send({ error: 'Sign-in expired. Try again.' });
    }
    const d = await discover(cfg, f);
    const redirect = `${(await getSetting<string>(db, 'publicUrl')) ?? ''}/api/auth/oidc/callback`;
    const res = await f(d.token_endpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: req.query.code, redirect_uri: redirect, client_id: cfg.clientId, code_verifier: st.verifier, ...(cfg.clientSecret ? { client_secret: cfg.clientSecret } : {}) }),
    });
    if (!res.ok) return reply.code(401).send({ error: 'The sign-in provider refused the login' });
    const { id_token } = (await res.json()) as { id_token: string };
    const claims = await verifyIdToken(id_token, cfg, d, st.nonce, f);
    let { rows: [u] } = await db.query<{ id: string }>(`select id from app_user where oidc_sub = $1`, [claims.sub]);
    if (!u) {
      if (!cfg.autoCreate) return reply.code(403).send({ error: 'No MUSE account is linked to this login. Ask an admin to invite you.' });
      const createdId = await addUser(db, {
        username: String(claims.preferred_username ?? claims.email ?? claims.sub),
        email: typeof claims.email === 'string' ? claims.email : null,
        oidcSub: String(claims.sub),
        roles: cfg.defaultRoles ?? ['request', 'create_issues'],
        uninvited: true,
      });
      u = { id: createdId };
    }
    await startSession(db, reply, u!.id, req);
    return reply.redirect(`${(await getSetting<string>(db, 'publicUrl')) ?? ''}/`);
  });

  // ---------- Profile and users ----------
  // `playback` here is what applies to them now (a managed profile's is already merged with its account's).
  app.get('/api/me', async (req) => (req.user ? { ...req.user, playback: policyOf(req.user), accountPlayback: undefined, accountParental: undefined } : null));
  /** A fresh personal API key, shown once. */
  app.post('/api/me/api-key', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    if (!isBrowserSession(req)) return reply.code(403).send({ error: BROWSER_ONLY });
    const key = randomBytes(24).toString('base64url');
    await db.query(`update app_user set api_key = $2 where id = $1`, [req.user.id, hashToken(key)]);
    return { apiKey: key };
  });

  /** Ends the caller's API key (a new one is made with POST). */
  app.delete('/api/me/api-key', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    // A key ends itself, not the one made since: a request it sent just before it was replaced leaves the new key be.
    const sent = req.headers['x-api-key'];
    await db.query(`update app_user set api_key = null where id = $1 and ($2::text is null or api_key = $2)`, [req.user.id, typeof sent === 'string' ? hashToken(sent) : null]);
    return { ok: true };
  });

  /**
   * What an account starts with when nobody invited it: someone the Plex owner shares with, or a Jellyfin or single
   * sign-on account, signing in for the first time. An invitation carries its own libraries and rules instead.
   */
  app.get('/api/settings/sign-in-defaults', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can see this' });
    const d = await getSetting<{ libraryIds?: string[]; playback?: StoredPolicy }>(db, SIGN_IN_DEFAULTS);
    // Libraries removed since are left out, as they are when an account is made, so what is read can be sent back.
    const libraryIds = Array.isArray(d?.libraryIds) ? (await db.query<{ id: string }>(`select id from library where id::text = any ($1::text[]) order by id`, [d.libraryIds])).rows.map((r) => r.id) : null;
    return { libraryIds, playback: d?.playback ?? {} };
  });
  // Both are named every time: the whole choice is replaced, and one left out by mistake would open every library.
  app.put<{ Body: { libraryIds: string[] | null; playback: StoredPolicy } }>('/api/settings/sign-in-defaults', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['libraryIds', 'playback'], properties: {
      libraryIds: { type: ['array', 'null'], maxItems: 500, items: { type: 'string', pattern: '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' } }, playback: policySchema,
    } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can change this' });
    const cleaned = cleanPolicy(req.body.playback);
    if (typeof cleaned === 'string') return reply.code(400).send({ error: cleaned });
    // A rule sent as null is "no such rule": nothing is stored for it, so no rules is always `{}`.
    const rules = Object.fromEntries(Object.entries(cleaned).filter(([, v]) => v !== null));
    let libraryIds: string[] | null = null;
    if (req.body.libraryIds) {
      const asked = new Set(req.body.libraryIds.map((id) => id.toLowerCase()));
      // Stored as the database writes them, which is what they are compared with when an account is made.
      libraryIds = (await db.query<{ id: string }>(`select id from library where id = any ($1::uuid[]) order by id`, [[...asked]])).rows.map((r) => r.id);
      if (libraryIds.length !== asked.size) return reply.code(400).send({ error: 'One of those libraries does not exist' });
    }
    await setSetting(db, SIGN_IN_DEFAULTS, { ...(libraryIds ? { libraryIds } : {}), playback: rules });
    return { libraryIds, playback: rules };
  });

  /** Saved library views (filters + sort), per person. */
  app.get('/api/me/views', async (req) => (await getSetting(db, `views:${req.user?.id ?? 'setup'}`)) ?? []);
  app.put<{ Body: unknown[] }>('/api/me/views', { schema: { body: { type: 'array', maxItems: 50, items: { type: 'object', required: ['name', 'filters'], properties: { name: { type: 'string', minLength: 1, maxLength: 60 }, type: { type: 'string' }, filters: { type: 'object' } } } } } }, async (req) => {
    await setSetting(db, `views:${req.user?.id ?? 'setup'}`, req.body);
    return { ok: true };
  });

  /** This person's Home: the rows in their order, and the ones they turned off. Null until they change something, so Home is the usual one. */
  app.get('/api/me/home', async (req) => (await getSetting(db, `home:${req.user?.id ?? 'setup'}`)) ?? null);
  app.put<{ Body: { order: string[]; hidden: string[]; shown: string[] } }>('/api/me/home', { schema: { body: { type: 'object', required: ['order', 'hidden', 'shown'], additionalProperties: false, properties: {
    order: { type: 'array', maxItems: HOME_SECTIONS.length, uniqueItems: true, items: { enum: [...HOME_SECTIONS] } },
    hidden: { type: 'array', maxItems: HOME_SECTIONS.length, uniqueItems: true, items: { enum: [...HOME_SECTIONS] } },
    shown: { type: 'array', maxItems: HOME_SECTIONS.length, uniqueItems: true, items: { enum: [...HOME_SECTIONS] } },
  } } } }, async (req) => {
    await setSetting(db, `home:${req.user?.id ?? 'setup'}`, req.body);
    return req.body;
  });
  app.delete('/api/me/home', async (req) => {
    await db.query(`delete from setting where key = $1`, [`home:${req.user?.id ?? 'setup'}`]);
    return { ok: true };
  });

  app.get('/api/users', async (req, reply) => adminOnly(req, reply) ?? (await db.query(
    `select ${USER_COLS}, plex_id as "plexId", jellyfin_id as "jellyfinId", plex_id is not null as plex, jellyfin_id is not null as jellyfin, oidc_sub is not null as sso, password_hash is not null as password, created_at as "createdAt", library_access as "libraryAccess",
            (select count(*) from request r where r.user_id = app_user.id)::int as requests from app_user order by created_at`,
  )).rows);

  const UNKNOWN_CAP = 'That is not a rating Muse 360 knows. Use a US rating such as PG-13, or a country and rating such as GB:12.';
  const userBody = { type: 'object', additionalProperties: false, properties: { username: { type: 'string', minLength: 1 }, email: { type: ['string', 'null'] }, password: { type: 'string', minLength: 8 }, roles: { type: 'array', items: { type: 'string' } }, ratingCap: { type: ['string', 'null'] }, quota: { type: 'object' }, playback: policySchema, parental: { type: 'object' } } } as const;
  // Profile pictures: an image the browser has already shrunk (a data URL), or a web address. Linked accounts: their ID there, or null to unlink.
  const avatar = { type: ['string', 'null'], maxLength: 200_000, pattern: '^(data:image/(png|jpeg|webp);base64,|https://)' } as const;
  // Library access: 'all' (every library, including ones added later) or 'selected' with the list in libraryIds.
  const libraryAccess = { libraryAccess: { enum: ['all', 'selected'] }, libraryIds: { type: 'array', maxItems: 500, uniqueItems: true, items: { type: 'string', format: 'uuid' } } } as const;
  const patchBody = { ...userBody, properties: { ...userBody.properties, ...libraryAccess, avatar, plexId: { type: ['string', 'null'], maxLength: 40 }, jellyfinId: { type: ['string', 'null'], maxLength: 64 } } } as const;
  app.post<{ Body: { username: string; email?: string; password?: string; roles?: string[]; ratingCap?: string; quota?: object; playback?: StoredPolicy; parental?: object } }>('/api/users', { schema: { body: { ...userBody, required: ['username'] } } }, async (req, reply) => {
    const b = req.body;
    const rules = cleanPolicy(b.playback ?? {});
    if (typeof rules === 'string') return reply.code(400).send({ error: rules });
    const parental = cleanParental(b.parental ?? {});
    if (typeof parental === 'string') return reply.code(400).send({ error: parental });
    if (b.ratingCap != null && !isRatingLimit(b.ratingCap)) return reply.code(400).send({ error: UNKNOWN_CAP });
    try {
      const { rows: [u] } = await db.query(`insert into app_user (username, email, password_hash, roles, rating_cap, quota, playback, parental) values ($1, $2, $3, $4, $5, $6, jsonb_strip_nulls($7::jsonb), jsonb_strip_nulls($8::jsonb)) returning id`,
        [b.username, b.email ?? null, b.password ? await hashPassword(b.password) : null, b.roles ?? ['request', 'create_issues'], b.ratingCap ?? null, b.quota ?? {}, JSON.stringify(rules), JSON.stringify(parental)]);
      return reply.code(201).send(u);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return reply.code(409).send({ error: 'That username is taken.' });
      throw e;
    }
  });
  type UserPatch = { parental?: object; playback?: StoredPolicy; libraryAccess?: 'all' | 'selected'; libraryIds?: string[]; username?: string; email?: string | null; password?: string; roles?: string[]; ratingCap?: string | null; quota?: object; avatar?: string | null; plexId?: string | null; jellyfinId?: string | null };
  app.patch<{ Params: { id: string }; Body: UserPatch }>('/api/users/:id', { schema: { body: patchBody } }, async (req, reply) => {
    const b = req.body;
    const rules = b.playback === undefined ? null : cleanPolicy(b.playback);
    if (typeof rules === 'string') return reply.code(400).send({ error: rules });
    const parental = b.parental === undefined ? null : cleanParental(b.parental);
    if (typeof parental === 'string') return reply.code(400).send({ error: parental });
    // A limit nobody recognises would limit nothing: refuse it rather than store it.
    if (b.ratingCap != null && !isRatingLimit(b.ratingCap)) return reply.code(400).send({ error: UNKNOWN_CAP });
    if (b.ratingCap !== undefined) {
      // A managed profile's limit is never looser than its account's, whoever sets it.
      const { rows: [acct] } = await db.query<{ cap: string | null }>(`select pa.rating_cap as cap from app_user u join app_user pa on pa.id = u.parent_id where u.id = $1 and not ('admin' = any (pa.roles))`, [req.params.id]);
      if (acct?.cap && (!b.ratingCap || overCap(b.ratingCap, acct.cap))) return reply.code(400).send({ error: `This profile’s account is limited to ${capLabel(acct.cap)}. Choose that or lower.` });
    }
    if (b.roles && !b.roles.includes('admin') && req.user?.id === req.params.id) return reply.code(400).send({ error: 'You can’t remove your own admin role' });
    if (b.plexId === null || b.jellyfinId === null) {
      const { rows: [u] } = await db.query<{ n: number }>(
        `select (password_hash is not null)::int + (oidc_sub is not null)::int + (plex_id is not null and not $2)::int + (jellyfin_id is not null and not $3)::int as n from app_user where id = $1`,
        [req.params.id, b.plexId === null, b.jellyfinId === null]);
      if (req.user?.id === req.params.id && u && u.n === 0) return reply.code(400).send({ error: 'Set a password first, so you can still sign in.' });
    }
    // One transaction: a change that fails on any field (a taken username, an unknown library) changes nothing.
    const accessChange = b.libraryAccess !== undefined || b.libraryIds !== undefined;
    const c = await db.connect();
    try {
      await c.query('begin');
      if (accessChange) {
        const saved = await setLibraryAccess(c, req.params.id, b.libraryAccess, b.libraryIds, b.roles);
        if (saved !== 'ok') {
          await c.query('rollback');
          return reply.code(saved === 'no user' ? 404 : 400).send({ error: saved === 'no user' ? 'User not found' : saved });
        }
      }
      const r = await c.query(
        `update app_user set username = coalesce($2, username), email = case when $3 then $4 else email end, password_hash = coalesce($5, password_hash),
           roles = coalesce($6, roles), rating_cap = case when $7 then $8 else rating_cap end, quota = coalesce($9, quota),
           avatar = case when $10 then $11 else avatar end, plex_id = case when $12 then $13 else plex_id end, jellyfin_id = case when $14 then $15 else jellyfin_id end,
           playback = case when $16::jsonb is null then playback else jsonb_strip_nulls(playback || $16::jsonb) end,
           parental = case when $17::jsonb is null then parental else jsonb_strip_nulls(parental || $17::jsonb) end
         where id = $1`,
        [req.params.id, b.username ?? null, b.email !== undefined, b.email ?? null, b.password ? await hashPassword(b.password) : null, b.roles ?? null, b.ratingCap !== undefined, b.ratingCap ?? null, b.quota ?? null,
          b.avatar !== undefined, b.avatar ?? null, b.plexId !== undefined, b.plexId ?? null, b.jellyfinId !== undefined, b.jellyfinId ?? null, rules ? JSON.stringify(rules) : null, parental ? JSON.stringify(parental) : null],
      );
      // A managed profile's limit is never looser than its account's: tightening the account tightens them too.
      const clamped = await clampProfiles(c, req.params.id, b.ratingCap, false); // told once the change is committed
      await c.query('commit');
      for (const id of clamped) authEvents.emit('user-revoked', id);
      if (r.rowCount && b.password) {
        const keepHash = req.user?.id === req.params.id ? (req.sessionTokenHash ?? '') : '';
        await revokeHousehold(db, req.params.id, keepHash);
      } else if (r.rowCount && (b.roles !== undefined || accessChange || b.ratingCap !== undefined || parental || rules)) {
        authEvents.emit('user-revoked', req.params.id); // open event streams reconnect under the new roles, access or playback rules
      }
      return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'User not found' });
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      if ((e as { code?: string }).code === '23505') return reply.code(409).send({ error: (e as { constraint?: string }).constraint?.includes('username') ? 'That username is taken.' : 'That account is already linked to someone else.' });
      if ((e as { constraint?: string }).constraint === 'app_user_managed') return reply.code(400).send({ error: 'A managed profile cannot be an admin' });
      throw e;
    } finally {
      c.release();
    }
  });
  /** `?plex=unshare` takes away Plex access; `?jellyfin=disable|delete` disables or deletes their Jellyfin/Emby account. */
  app.delete<{ Params: { id: string }; Querystring: { plex?: 'unshare'; jellyfin?: 'disable' | 'delete' } }>('/api/users/:id', async (req, reply) => {
    if (req.user?.id === req.params.id) return reply.code(400).send({ error: 'You can’t delete your own account' });
    if (req.query.plex === 'unshare' || req.query.jellyfin === 'disable' || req.query.jellyfin === 'delete') {
      const { rows: [u] } = await db.query<{ plexId: string | null; jellyfinId: string | null; email: string | null }>(
        `select plex_id as "plexId", jellyfin_id as "jellyfinId", email from app_user where id = $1`,
        [req.params.id],
      );
      if (!u) return reply.code(404).send({ error: 'User not found' });
      try {
        if (req.query.plex === 'unshare') await unsharePlex(db, fx, u);
        if (u.jellyfinId && req.query.jellyfin === 'disable') await disableJellyfinUser(db, fx, u.jellyfinId, true);
        else if (u.jellyfinId && req.query.jellyfin === 'delete') await removeJellyfinUser(db, fx, u.jellyfinId);
      } catch (e) {
        if (e instanceof SharingError) return reply.code(e.code).send({ error: e.message });
        throw e;
      }
    }
    const profiles = (await db.query<{ id: string }>(`select id from app_user where parent_id = $1`, [req.params.id])).rows;
    const r = await db.query(`delete from app_user where id = $1`, [req.params.id]);
    if (r.rowCount) for (const id of [req.params.id, ...profiles.map((p) => p.id)]) authEvents.emit('user-revoked', id);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'User not found' });
  });

  app.get('/api/settings/auth', async (req, reply) => {
    const deny = adminOnly(req, reply);
    if (deny) return deny;
    const oidc = await getSetting<OidcConfig>(db, 'oidc');
    return { publicUrl: (await getSetting<string>(db, 'publicUrl')) ?? '', oidc: oidc ? { ...oidc, clientSecret: oidc.clientSecret ? { set: true } : undefined } : null };
  });
  app.put<{ Body: { publicUrl?: string; oidc?: OidcConfig | null } }>('/api/settings/auth', async (req) => {
    if (req.body.publicUrl !== undefined) await setSetting(db, 'publicUrl', req.body.publicUrl.replace(/\/+$/, ''));
    if (req.body.oidc !== undefined) {
      const prev = await getSetting<OidcConfig>(db, 'oidc');
      const next = req.body.oidc
        ? sealFields({ ...req.body.oidc, clientSecret: typeof req.body.oidc.clientSecret === 'string' && req.body.oidc.clientSecret ? req.body.oidc.clientSecret : prev?.clientSecret })
        : null;
      await setSetting(db, 'oidc', next);
    }
    return { ok: true };
  });
}
