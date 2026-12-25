// Devices: every browser and app signed in to Muse, who it belongs to and when it was last seen. A person sees and
// manages their own; an account holder also their managed profiles'; an admin everyone's. Signing a device out ends
// its sign-in at once: it must sign in again.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { authEvents, can, describeAgent, endedDeviceDownloads, endPairedStreams, PRINTABLE, recordAuthEvent, revokeHousehold, revokeLeftovers } from './auth.ts';
import { endPlaybackOf, endPlaybackOnDevice } from './playback.ts';

const idParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

type Row = { id: string; kind: 'browser' | 'app'; name: string | null; userAgent: string | null; platform: string | null; version: string | null;
  userId: string; username: string; address: string | null; createdAt: string; lastSeenAt: string; current: boolean };

export function deviceRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  /**
   * Whose devices this person may see or change, as SQL over `app_user u`: an admin (with `everyone`) all of them,
   * an account holder their own and their managed profiles', a managed profile only its own.
   */
  const mine = (p: string) => `(${p}::uuid is null or u.id = ${p} or u.parent_id = ${p})`;
  const scopeOf = (user: { id: string; parentId?: string | null; roles: string[] }, everyone: boolean) => (everyone && user.roles.includes('admin') ? null : user.id);

  app.get<{ Querystring: { all?: boolean } }>('/api/devices', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { all: { type: 'boolean' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    const { rows } = await db.query<Row>(
      `select s.id, 'browser' as kind, s.name, s.user_agent as "userAgent", null as platform, null as version, s.user_id as "userId", u.username,
              s.address, s.created_at as "createdAt", s.last_seen_at as "lastSeenAt", s.token = $2::text as current
         from session s join app_user u on u.id = s.user_id
        where s.expires_at > now() and ${mine('$1')}
       union all
       select m.id, 'app', m.device_name, null, m.platform, m.app_version, m.user_id, u.username,
              null, m.created_at, m.last_seen_at, coalesce(m.id = $3::uuid, false)
         from mobile_device m join app_user u on u.id = m.user_id
        where m.revoked_at is null and m.refresh_expires_at > now() and ${mine('$1')}
        order by "lastSeenAt" desc limit 500`,
      [scopeOf(req.user, req.query.all === true), req.mobileDeviceId ? '' : req.sessionTokenHash ?? '', req.mobileDeviceId ?? null],
    );
    return rows.map(({ userAgent, name, ...d }) => ({ ...d, name: name || describeAgent(userAgent) }));
  });

  /** Rename a device, so "Chrome on Mac" can be "Living room laptop". */
  app.patch<{ Params: { id: string }; Body: { name: string } }>('/api/devices/:id', {
    schema: { params: idParam, body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1, maxLength: 60, pattern: PRINTABLE } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    const args = [req.params.id, scopeOf(req.user, true), req.body.name.trim()];
    const browser = await db.query(`update session s set name = $3 from app_user u where u.id = s.user_id and s.id = $1 and ${mine('$2')}`, args);
    const done = browser.rowCount || (await db.query(`update mobile_device m set device_name = $3 from app_user u where u.id = m.user_id and m.id = $1 and m.revoked_at is null and ${mine('$2')}`, args)).rowCount;
    return done ? { ok: true } : reply.code(404).send({ error: 'Device not found' });
  });

  /** Sign a device out. It must sign in again; anything it has open ends. */
  app.delete<{ Params: { id: string } }>('/api/devices/:id', { schema: { params: idParam } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    const args = [req.params.id, scopeOf(req.user, true)];
    const { rows: [gone] } = await db.query<{ token: string; userId: string; name: string | null; agent: string | null }>(
      `with b as (delete from session s using app_user u where u.id = s.user_id and s.id = $1 and ${mine('$2')} returning s.token, s.user_id, s.name, s.user_agent),
            a as (update mobile_device m set revoked_at = now() from app_user u where u.id = m.user_id and m.id = $1 and m.revoked_at is null and ${mine('$2')}
                  returning m.access_token_hash, m.user_id, m.device_name)
       select token, user_id as "userId", name, user_agent as agent from b union all select access_token_hash, user_id, device_name, null from a`, args);
    if (!gone) return reply.code(404).send({ error: 'Device not found' });
    authEvents.emit('session-revoked', gone.token);
    await endPairedStreams(db, [req.params.id]);
    await endedDeviceDownloads(db); // its downloads, and those of what it paired
    await revokeLeftovers(db, [gone.userId]);
    // What an app or TV was playing ends with its sign-in (its sessions carry its id), and stops counting against a
    // limit on streams at once. Its downloads end the same way: a grant is only good with its device's sign-in (downloads.ts).
    await endPlaybackOnDevice(db, gone.userId, req.params.id);
    await recordAuthEvent(db, { userId: gone.userId, kind: 'signed-out', device: gone.name ?? describeAgent(gone.agent), address: null });
    return { ok: true };
  });

  /** Admin: sign a person out everywhere (their browsers and apps, and those on their managed profiles). */
  app.post<{ Params: { id: string } }>('/api/users/:id/sign-out', { schema: { params: idParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can do this' });
    if (!(await db.query(`select 1 from app_user where id = $1`, [req.params.id])).rowCount) return reply.code(404).send({ error: 'User not found' });
    // Signing yourself out everywhere keeps the browser you are doing it from.
    const self = req.user?.id === req.params.id;
    await revokeHousehold(db, req.params.id, self ? req.sessionTokenHash ?? '' : '');
    // What they were playing stops counting against their stream limit now, not when it goes stale.
    if (!self) await endPlaybackOf(db, req.params.id);
    await recordAuthEvent(db, { userId: req.params.id, kind: 'signed-out', device: 'Every device', address: null });
    return { ok: true };
  });

  /** Admin: the sign-in log, newest first. */
  app.get<{ Querystring: { limit?: number; userId?: string } }>('/api/activity/sign-ins', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 500 }, userId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can see this' });
    return (await db.query(
      `select e.id::text, e.at, e.kind, e.device, e.address, e.user_id as "userId", u.username
         from auth_event e left join app_user u on u.id = e.user_id
        where $2::uuid is null or e.user_id = $2
        order by e.at desc, e.id desc limit $1`, [req.query.limit ?? 100, req.query.userId ?? null])).rows;
  });
}
