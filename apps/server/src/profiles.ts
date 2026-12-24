// Household profiles. An account can have managed profiles under it (kids, a guest): people with no email or
// password who are reached by switching to them from the account's session. Each profile is an app_user row, so it
// has its own watch state, ratings and limits, and every access check applies to it like to anyone else.
// A profile can have a PIN. The PIN guards switching *to* that profile: set one on the adult profiles so a child
// cannot switch to them. PINs are stored hashed, attempts are rate-limited, and they are never logged.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { overCap, RATING_LIMITS } from './access.ts';
import { authClientIp, authEvents, checkPassword, createAuthRateLimiter, hashPassword, hashToken, sessionCookie, startSession, type User } from './auth.ts';

const MAX_PROFILES = 12;
const pin = { type: 'string', pattern: '^\\d{4,8}$' } as const;
const name = { type: 'string', minLength: 1, maxLength: 40, pattern: '\\S' } as const;
const avatar = { type: ['string', 'null'], maxLength: 200_000, pattern: '^(data:image/(png|jpeg|webp);base64,|https://)' } as const;
const ratingCap = { enum: [...RATING_LIMITS, null] } as const;
const idParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

type Profile = { id: string; name: string; avatar: string | null; hasPin: boolean; managed: boolean; ratingCap: string | null };

/** The account a person belongs to: their own, or the one a managed profile lives under. */
export const accountOf = (u: Pick<User, 'id' | 'parentId'>) => u.parentId ?? u.id;

export function profileRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const pinLimiter = createAuthRateLimiter(10, 15 * 60_000);
  const household = async (accountId: string) => (await db.query<Profile>(
    `select id, username as name, avatar, pin_hash is not null as "hasPin", parent_id is not null as managed, rating_cap as "ratingCap"
       from app_user where id = $1 or parent_id = $1 order by parent_id is not null, created_at, username`, [accountId])).rows;
  const signedIn = (req: FastifyRequest, reply: FastifyReply): User | undefined => {
    if (!req.user) void reply.code(401).send({ error: 'Sign in to continue' });
    return req.user;
  };
  /** Only the account holder manages its profiles: not a managed profile, and not someone from another household. */
  const holder = (req: FastifyRequest, reply: FastifyReply): User | undefined => {
    const me = signedIn(req, reply);
    if (me?.parentId) { void reply.code(403).send({ error: 'Switch to the account holder’s profile to manage profiles' }); return undefined; }
    return me;
  };
  /** Names are compared without case, as sign-in does. */
  const nameTaken = async (n: string | undefined, exceptId?: string) =>
    !!n && !!(await db.query(`select 1 from app_user where lower(username) = lower($1) and id is distinct from $2`, [n.trim(), exceptId ?? null])).rowCount;
  const TAKEN = { error: 'That name is taken. Choose another.' };
  /** A managed profile's limit may not be looser than the account holder's own. */
  const capProblem = (me: User, cap: string | null | undefined) =>
    me.ratingCap && (!cap || overCap(cap, me.ratingCap)) ? `Choose a rating limit of ${me.ratingCap} or lower` : null;

  /** The profiles someone on this device can switch between. */
  app.get('/api/profiles', async (req, reply) => {
    const me = signedIn(req, reply);
    if (!me) return reply;
    return (await household(accountOf(me))).map((p) => ({ ...p, current: p.id === me.id }));
  });

  /** Switch this device to another profile in the household. Needs the profile's PIN when it has one. */
  app.post<{ Params: { id: string }; Body: { pin?: string } | null }>('/api/profiles/:id/switch', {
    schema: { params: idParam, body: { type: ['object', 'null'], additionalProperties: false, properties: { pin } } },
  }, async (req, reply) => {
    const me = signedIn(req, reply);
    if (!me) return reply;
    const cookie = sessionCookie(req);
    if (!cookie && !req.mobileDeviceId) return reply.code(400).send({ error: 'Switch profiles from a signed-in app or browser, not with an API key' });
    const { rows: [target] } = await db.query<{ id: string; pin_hash: string | null }>(
      `select id, pin_hash from app_user where id = $1 and (id = $2 or parent_id = $2)`, [req.params.id, accountOf(me)]);
    if (!target) return reply.code(404).send({ error: 'That profile isn’t in your household' });
    if (target.id === me.id) return { ok: true };
    if (target.pin_hash) {
      if (!req.body?.pin) return reply.code(400).send({ error: 'Enter the PIN for this profile' });
      // Counted per profile and per profile-and-address, so guessing from many devices is slowed too.
      const a = pinLimiter.check(`pin:${target.id}:${authClientIp(req)}`);
      const b = pinLimiter.check(`pin:${target.id}`);
      if (!a.allowed || !b.allowed) {
        reply.header('retry-after', String(Math.max(a.retryAfterSec, b.retryAfterSec)));
        return reply.code(429).send({ error: 'Too many PIN attempts. Wait a few minutes and try again.' });
      }
      if (!(await checkPassword(req.body.pin, target.pin_hash))) return reply.code(403).send({ error: 'Wrong PIN. Try again.' }); // not 401: they are still signed in
    }
    if (req.mobileDeviceId) {
      await db.query(`update mobile_device set user_id = $2 where id = $1`, [req.mobileDeviceId, target.id]);
    } else {
      // The browser's session becomes the profile's: the old one ends.
      const old = hashToken(cookie!);
      await db.query(`delete from session where token = $1`, [old]);
      authEvents.emit('session-revoked', old);
      await startSession(db, reply, target.id, req);
    }
    return { ok: true };
  });

  /** Add a managed profile under the caller's account. */
  app.post<{ Body: { name: string; avatar?: string | null; ratingCap?: string | null; pin?: string } }>('/api/profiles', {
    schema: { body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name, avatar, ratingCap, pin } } },
  }, async (req, reply) => {
    const me = holder(req, reply);
    if (!me) return reply;
    const b = req.body;
    const problem = capProblem(me, b.ratingCap);
    if (problem) return reply.code(400).send({ error: problem });
    if (await nameTaken(b.name)) return reply.code(409).send(TAKEN);
    if ((await household(me.id)).length >= MAX_PROFILES) return reply.code(400).send({ error: `A household can have up to ${MAX_PROFILES} profiles` });
    try {
      // A managed profile may request and report problems only if its account can; it is never an admin.
      const { rows: [p] } = await db.query<{ id: string }>(
        `insert into app_user (username, avatar, rating_cap, pin_hash, parent_id, roles)
         values ($1, $2, $3, $4, $5, (select coalesce(array_agg(r), '{}') from unnest($6::text[]) r where r in ('request', 'create_issues')))
         returning id`,
        [b.name.trim(), b.avatar ?? null, b.ratingCap ?? null, b.pin ? await hashPassword(b.pin) : null, me.id, me.roles.includes('admin') ? ['request', 'create_issues'] : me.roles]);
      return reply.code(201).send({ id: p!.id });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return reply.code(409).send(TAKEN);
      throw e;
    }
  });

  /** Change a managed profile, or set or remove a PIN (`pin: null`) on any profile in the household, the caller's own included. */
  app.patch<{ Params: { id: string }; Body: { name?: string; avatar?: string | null; ratingCap?: string | null; pin?: string | null } }>('/api/profiles/:id', {
    schema: { params: idParam, body: { type: 'object', additionalProperties: false, properties: { name, avatar, ratingCap, pin: { ...pin, type: ['string', 'null'] } } } },
  }, async (req, reply) => {
    const me = holder(req, reply);
    if (!me) return reply;
    const b = req.body;
    const own = req.params.id === me.id;
    if (own && (b.name !== undefined || b.avatar !== undefined || b.ratingCap !== undefined)) return reply.code(400).send({ error: 'Only the PIN of your own profile is changed here' });
    if (b.ratingCap !== undefined) {
      const problem = capProblem(me, b.ratingCap);
      if (problem) return reply.code(400).send({ error: problem });
    }
    if (await nameTaken(b.name, req.params.id)) return reply.code(409).send(TAKEN);
    try {
      const r = await db.query(
        `update app_user set username = coalesce($3, username), avatar = case when $4 then $5 else avatar end,
           rating_cap = case when $6 then $7 else rating_cap end, pin_hash = case when $8 then $9 else pin_hash end
         where id = $1 and (parent_id = $2 or id = $2)`,
        [req.params.id, me.id, b.name?.trim() ?? null, b.avatar !== undefined, b.avatar ?? null, b.ratingCap !== undefined, b.ratingCap ?? null,
          b.pin !== undefined, b.pin ? await hashPassword(b.pin) : null]);
      if (!r.rowCount) return reply.code(404).send({ error: 'That profile isn’t in your household' });
      if (b.ratingCap !== undefined) authEvents.emit('user-revoked', req.params.id);
      return { ok: true };
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return reply.code(409).send(TAKEN);
      throw e;
    }
  });

  /** Remove a managed profile, with its watch state. Devices on it are signed out. */
  app.delete<{ Params: { id: string } }>('/api/profiles/:id', { schema: { params: idParam } }, async (req, reply) => {
    const me = holder(req, reply);
    if (!me) return reply;
    const r = await db.query(`delete from app_user where id = $1 and parent_id = $2`, [req.params.id, me.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'That profile isn’t in your household' });
    authEvents.emit('user-revoked', req.params.id);
    return { ok: true };
  });
}
