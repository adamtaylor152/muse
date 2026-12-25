// Household profiles. An account can have managed profiles under it (kids, a guest): people with no email or
// password who are reached by switching to them from the account's session. Each profile is an app_user row, so it
// has its own watch state, ratings and limits, and every access check applies to it like to anyone else.
// A profile can have a PIN. The PIN guards switching *to* that profile. Leaving a managed profile for the account's
// own profile always needs proof: its PIN, or the account password when it has no PIN. PINs are stored hashed and
// never logged. Wrong tries are counted on the profile: five in a row means a wait, ten lock it until it is reset
// (signing in as that person, or the account holder setting a new PIN).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { capLabel, cleanParental, isRatingLimit, overCap, RATING_LIMITS, RATING_SYSTEMS, type Parental } from './access.ts';
import { cleanPolicy, type Window } from './playback-policy.ts';
import { authEvents, checkPassword, hashPassword, hashToken, sessionCookie, startSession, type User } from './auth.ts';

const MAX_PROFILES = 12;
const WAIT_AFTER = 5; // wrong tries in a row before a 15 minute wait
const LOCK_AFTER = 10; // wrong tries in a row before the profile is locked until it is reset
const pin = { type: 'string', pattern: '^\\d{4,8}$' } as const;
const name = { type: 'string', minLength: 1, maxLength: 40, pattern: '\\S' } as const;
const avatar = { type: ['string', 'null'], maxLength: 200_000, pattern: '^data:image/(png|jpeg|webp);base64,' } as const; // an uploaded picture, not a web address others' browsers would load
const ratingCap = { type: ['string', 'null'], maxLength: 20 } as const; // checked by capProblem: a US rating, or a country's ("GB:12")
const parental = { type: 'object' } as const; // checked by cleanParental
const schedule = { type: ['array', 'null'] } as const; // checked by cleanPolicy
const idParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

type Profile = { id: string; name: string; avatar: string | null; hasPin: boolean; managed: boolean; ratingCap: string | null; parental: Parental; schedule: Window[] | null };

/** The account a person belongs to: their own, or the one a managed profile lives under. */
export const accountOf = (u: Pick<User, 'id' | 'parentId'>) => u.parentId ?? u.id;

export function profileRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const household = async (accountId: string) => (await db.query<Profile>(
    `select id, username as name, avatar, pin_hash is not null as "hasPin", parent_id is not null as managed, rating_cap as "ratingCap", parental, playback->'schedule' as schedule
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
    cap != null && !isRatingLimit(cap) ? 'That is not a rating Muse 360 knows'
      : me.ratingCap && (!cap || overCap(cap, me.ratingCap)) ? `Choose a rating limit of ${capLabel(me.ratingCap)} or lower` : null;
  /** The parental settings and hours sent for a profile, checked: what to store (null = leave as it is), or the reason they were refused. */
  const limitsOf = (b: { parental?: object; schedule?: Window[] | null }) => {
    const p = b.parental === undefined ? null : cleanParental(b.parental);
    const s = b.schedule === undefined ? null : cleanPolicy({ schedule: b.schedule });
    return typeof p === 'string' ? p : typeof s === 'string' ? s : { parental: p && JSON.stringify(p), playback: s && JSON.stringify(s) };
  };

  /** The ratings a limit can be set to: US ones, and each other country's system (a limit there is written "GB:12"). */
  // `within`: only the limits that are not looser than that one (what a holder with a limit may give a profile).
  app.get<{ Querystring: { within?: string } }>('/api/ratings', { schema: { querystring: { type: 'object', properties: { within: { type: 'string', maxLength: 12 } } } } }, async (req) => {
    const within = req.query.within && isRatingLimit(req.query.within) ? req.query.within : null;
    const ok = (limit: string) => !within || !overCap(limit, within);
    return {
      us: RATING_LIMITS.filter(ok),
      systems: Object.entries(RATING_SYSTEMS)
        .map(([country, s]) => ({ country, name: s.name, ratings: s.ratings.map(([r]) => r).filter((r) => ok(`${country}:${r}`)) }))
        .filter((s) => s.ratings.length),
    };
  });

  /** The profiles someone on this device can switch between. */
  app.get('/api/profiles', async (req, reply) => {
    const me = signedIn(req, reply);
    if (!me) return reply;
    // The limits on each profile are the account holder's to see, not the profile's own.
    return (await household(accountOf(me))).map((p) => ({ ...p, ...(me.parentId ? { parental: undefined, schedule: undefined } : {}), current: p.id === me.id }));
  });

  /** Checks a PIN or password for entering a profile, counting wrong tries on that profile. One try at a time per profile. */
  const prove = async (profileId: string, hash: string, given: string): Promise<'ok' | 'wrong' | 'wait' | 'locked'> => {
    const c = await db.connect();
    try {
      await c.query('begin');
      const { rows: [r] } = await c.query<{ n: number; waiting: boolean }>(
        `select pin_failures as n, coalesce(pin_locked_until > now(), false) as waiting from app_user where id = $1 for update`, [profileId]);
      const verdict = !r || r.n >= LOCK_AFTER ? 'locked' : r.waiting ? 'wait' : (await checkPassword(given, hash)) ? 'ok' : 'wrong';
      if (verdict === 'ok') await c.query(`update app_user set pin_failures = 0, pin_locked_until = null where id = $1`, [profileId]);
      if (verdict === 'wrong') {
        await c.query(
          `update app_user set pin_failures = pin_failures + 1, pin_locked_until = case when pin_failures + 1 >= $2 then now() + interval '15 minutes' end where id = $1`,
          [profileId, WAIT_AFTER]);
      }
      await c.query('commit');
      return verdict;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  };

  /**
   * Switch this device to another profile in the household. Needs the profile's PIN when it has one. Going from a
   * managed profile to the account's own profile needs its PIN, or the account password when it has no PIN.
   */
  app.post<{ Params: { id: string }; Body: { pin?: string; password?: string } | null }>('/api/profiles/:id/switch', {
    schema: { params: idParam, body: { type: ['object', 'null'], additionalProperties: false, properties: { pin, password: { type: 'string', minLength: 1, maxLength: 200 } } } },
  }, async (req, reply) => {
    const me = signedIn(req, reply);
    if (!me) return reply;
    // Only a browser session or a signed-in app can become another profile; an API key cannot (and a stray cookie next to one does not count).
    const cookie = sessionCookie(req);
    const browser = !req.mobileDeviceId && !!cookie && req.sessionTokenHash === hashToken(cookie);
    if (!browser && !req.mobileDeviceId) return reply.code(400).send({ error: 'Switch profiles from a signed-in app or browser, not with an API key' });
    const { rows: [target] } = await db.query<{ id: string; pin_hash: string | null; password_hash: string | null; managed: boolean }>(
      `select id, pin_hash, password_hash, parent_id is not null as managed from app_user where id = $1 and (id = $2 or parent_id = $2)`, [req.params.id, accountOf(me)]);
    if (!target) return reply.code(404).send({ error: 'That profile isn’t in your household' });
    if (target.id === me.id) return { ok: true };
    const needs = target.pin_hash ? 'pin' : me.parentId && !target.managed ? 'password' : null;
    if (needs) {
      const hash = needs === 'pin' ? target.pin_hash : target.password_hash;
      if (!hash) return reply.code(403).send({ error: 'This profile has no PIN or password. Sign out and sign in again to use it.' });
      const given = needs === 'pin' ? req.body?.pin : req.body?.password;
      if (!given) return reply.code(400).send({ error: needs === 'pin' ? 'Enter the PIN for this profile' : 'Enter the account password to leave this profile', needs });
      const verdict = await prove(target.id, hash, given);
      if (verdict === 'wrong') return reply.code(403).send({ error: needs === 'pin' ? 'Wrong PIN. Try again.' : 'Wrong password. Try again.', needs }); // not 401: they are still signed in
      if (verdict === 'wait') return reply.code(429).header('retry-after', '900').send({ error: 'Too many wrong tries. Wait 15 minutes and try again.' });
      if (verdict === 'locked') {
        return reply.code(429).send({ error: target.managed
          ? 'This profile is locked after too many wrong tries. The account holder can set a new PIN.'
          : 'This profile is locked after too many wrong tries. Sign out and sign in again to unlock it.' });
      }
    }
    if (req.mobileDeviceId) {
      // The app keeps its token, which now belongs to the profile; anything it had open as the last person ends.
      await db.query(`update mobile_device set user_id = $2 where id = $1`, [req.mobileDeviceId, target.id]);
      if (req.sessionTokenHash) authEvents.emit('session-revoked', req.sessionTokenHash);
    } else {
      // The browser's session becomes the profile's: the old one ends.
      const old = hashToken(cookie!);
      await db.query(`delete from session where token = $1`, [old]);
      authEvents.emit('session-revoked', old);
      await startSession(db, reply, target.id, req);
    }
    // Addresses signed for the person left (video.ts) stop working, as when a device is signed out: a TV handed to a
    // child's profile must not keep playing by a link made as the account holder. After the hand-over, so nothing
    // still acting as them can sign a new one. Their other devices ask for a new address on the next 403.
    await db.query(`update app_user set links_reset_at = now() where id = $1`, [me.id]);
    return { ok: true };
  });

  /** Add a managed profile under the caller's account. */
  app.post<{ Body: { name: string; avatar?: string | null; ratingCap?: string | null; pin?: string; parental?: object; schedule?: Window[] | null } }>('/api/profiles', {
    schema: { body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name, avatar, ratingCap, pin, parental, schedule } } },
  }, async (req, reply) => {
    const me = holder(req, reply);
    if (!me) return reply;
    const b = req.body;
    const limits = limitsOf(b);
    const problem = typeof limits === 'string' ? limits : capProblem(me, b.ratingCap);
    if (problem || typeof limits === 'string') return reply.code(400).send({ error: problem });
    if (await nameTaken(b.name)) return reply.code(409).send(TAKEN);
    if ((await household(me.id)).length >= MAX_PROFILES) return reply.code(400).send({ error: `A household can have up to ${MAX_PROFILES} profiles` });
    try {
      // A managed profile may request and report problems only if its account can; it is never an admin.
      const { rows: [p] } = await db.query<{ id: string }>(
        `insert into app_user (username, avatar, rating_cap, pin_hash, parent_id, roles, parental, playback)
         values ($1, $2, $3, $4, $5, (select coalesce(array_agg(r), '{}') from unnest($6::text[]) r where r in ('request', 'create_issues')),
                 jsonb_strip_nulls(coalesce($7::jsonb, '{}')), jsonb_strip_nulls(coalesce($8::jsonb, '{}')))
         returning id`,
        [b.name.trim(), b.avatar ?? null, b.ratingCap ?? null, b.pin ? await hashPassword(b.pin) : null, me.id, me.roles.includes('admin') ? ['request', 'create_issues'] : me.roles,
          limits.parental, limits.playback]);
      return reply.code(201).send({ id: p!.id });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return reply.code(409).send(TAKEN);
      throw e;
    }
  });

  /** Change a managed profile, or set or remove a PIN (`pin: null`) on any profile in the household, the caller's own included. */
  app.patch<{ Params: { id: string }; Body: { name?: string; avatar?: string | null; ratingCap?: string | null; pin?: string | null; parental?: object; schedule?: Window[] | null } }>('/api/profiles/:id', {
    schema: { params: idParam, body: { type: 'object', additionalProperties: false, properties: { name, avatar, ratingCap, parental, schedule, pin: { ...pin, type: ['string', 'null'] } } } },
  }, async (req, reply) => {
    const me = holder(req, reply);
    if (!me) return reply;
    const b = req.body;
    const own = req.params.id === me.id;
    if (own && (b.name !== undefined || b.avatar !== undefined || b.ratingCap !== undefined || b.parental !== undefined || b.schedule !== undefined)) return reply.code(400).send({ error: 'Only the PIN of your own profile is changed here' });
    if (b.ratingCap !== undefined) {
      const problem = capProblem(me, b.ratingCap);
      if (problem) return reply.code(400).send({ error: problem });
    }
    const limits = limitsOf(b);
    if (typeof limits === 'string') return reply.code(400).send({ error: limits });
    if (await nameTaken(b.name, req.params.id)) return reply.code(409).send(TAKEN);
    try {
      const r = await db.query(
        `update app_user set username = coalesce($3, username), avatar = case when $4 then $5 else avatar end,
           rating_cap = case when $6 then $7 else rating_cap end, pin_hash = case when $8 then $9 else pin_hash end,
           pin_failures = case when $8 then 0 else pin_failures end, pin_locked_until = case when $8 then null else pin_locked_until end,
           parental = case when $10::jsonb is null then parental else jsonb_strip_nulls(parental || $10::jsonb) end,
           playback = case when $11::jsonb is null then playback else jsonb_strip_nulls(playback || $11::jsonb) end
         where id = $1 and (parent_id = $2 or id = $2)`,
        [req.params.id, me.id, b.name?.trim() ?? null, b.avatar !== undefined, b.avatar ?? null, b.ratingCap !== undefined, b.ratingCap ?? null,
          b.pin !== undefined, b.pin ? await hashPassword(b.pin) : null, limits.parental, limits.playback]);
      if (!r.rowCount) return reply.code(404).send({ error: 'That profile isn’t in your household' });
      if (b.ratingCap !== undefined || limits.parental || limits.playback) authEvents.emit('user-revoked', req.params.id);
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
