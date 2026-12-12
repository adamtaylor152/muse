// Sharing the owner's Plex server from MUSE: who can see which libraries, read live from plex.tv (nothing is kept here,
// so it can't drift from what Plex shows), changed per person, granted with an invite and taken away with the account.
import { HttpError, plexServerLibraries, plexShare, plexShares, plexUnshare, plexUpdateShare, type Fetch, type PlexShare } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { accountToken } from './identity.ts';
import { logActivity, raise } from './jobs.ts';
import { clearServerTokenCache } from './watched.ts';

type Person = { plexId: string | null; email: string | null };

/** The owner's Plex server: the first one connected that MUSE knows the machine ID of. */
async function ownerServer(db: pg.Pool, f?: Fetch) {
  const token = await accountToken(db);
  const { rows: [srv] } = await db.query<{ name: string; machineId: string }>(
    `select name, settings->>'machineId' as "machineId" from media_server where kind = 'plex' and settings->>'machineId' is not null order by created_at limit 1`);
  return token && srv ? { token, ...srv, o: { fetch: f } } : undefined;
}

/** Their share: by Plex account, or (an invite not yet accepted) by email. */
const shareOf = (shares: PlexShare[], p: Person) =>
  shares.find((s) => p.plexId && String(s.userId) === p.plexId) ?? shares.find((s) => p.email && s.email?.toLowerCase() === p.email.toLowerCase());

export class SharingError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
const plexSaidNo = (e: unknown) => {
  if (e instanceof HttpError || e instanceof TypeError) return new SharingError(502, `Plex didn’t make the change: ${(e as Error).message}`);
  return e;
};

/** Give someone exactly these libraries (section keys) on the owner's server; none takes their access away. */
export async function setPlexLibraries(db: pg.Pool, f: Fetch | undefined, p: Person, keys: string[]) {
  const srv = await ownerServer(db, f);
  if (!srv) throw new SharingError(400, 'Connect your Plex server first (Settings → Plex and Jellyfin).');
  try {
    const [libraries, shares] = await Promise.all([plexServerLibraries(srv.token, srv.machineId, srv.o), plexShares(srv.token, srv.machineId, srv.o)]);
    const ids = keys.map((k) => libraries.find((l) => l.key === k)?.id);
    if (ids.some((id) => !id)) throw new SharingError(400, 'One of those libraries isn’t on your Plex server any more. Reload and try again.');
    const share = shareOf(shares, p);
    if (share) {
      if (ids.length) await plexUpdateShare(srv.token, srv.machineId, share.id, ids as string[], srv.o);
      else await plexUnshare(srv.token, srv.machineId, share.id, srv.o);
    } else if (ids.length) {
      if (!p.plexId && !p.email) throw new SharingError(400, 'Link their Plex account or add their email first, so Plex knows who to share with.');
      await plexShare(srv.token, srv.machineId, p.plexId ? { userId: Number(p.plexId) } : { email: p.email! }, ids as string[], srv.o);
    }
    clearServerTokenCache(f);
  } catch (e) {
    throw plexSaidNo(e);
  }
}

const expiryLocks = new Map<string, Promise<unknown>>();
/** Serializes expiry edits and enforcement for a given user or invite key within this process. */
async function withExpiryLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = expiryLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => { release = r; });
  const tail = prev.then(() => next);
  expiryLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (expiryLocks.get(key) === tail) expiryLocks.delete(key);
  }
}

/** Take away their access to the owner's server, if they have any. Returns false if no owner Plex server is configured. */
export async function unsharePlex(db: pg.Pool, f: Fetch | undefined, p: Person): Promise<boolean> {
  const srv = await ownerServer(db, f);
  if (!srv) return false;
  try {
    const share = shareOf(await plexShares(srv.token, srv.machineId, srv.o), p);
    if (share) {
      await plexUnshare(srv.token, srv.machineId, share.id, srv.o);
      clearServerTokenCache(f);
    }
    return true;
  } catch (e) {
    throw plexSaidNo(e);
  }
}

export function plexSharingRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  /** The owner's server, its libraries, and who can see which: for the People screen. */
  app.get('/api/plex/sharing', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can see this' });
    const srv = await ownerServer(db, f);
    if (!srv) return { available: false };
    try {
      const [libraries, shares] = await Promise.all([plexServerLibraries(srv.token, srv.machineId, srv.o), plexShares(srv.token, srv.machineId, srv.o)]);
      const users = (await db.query<{ id: string; plexId: string | null; email: string | null }>(`select id, plex_id as "plexId", email from app_user`)).rows;
      return {
        available: true, server: srv.name,
        libraries: libraries.map(({ key, title, type }) => ({ key, title, type })),
        shares: shares.map((s) => ({
          userId: users.find((u) => shareOf([s], u))?.id ?? null, plexId: s.userId ? String(s.userId) : null,
          username: s.username, email: s.email ?? null, pending: s.pending, libraries: s.libraryKeys,
        })),
      };
    } catch (e) {
      if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
      return reply.code(502).send({ error: `Plex didn’t answer: ${e.message}` });
    }
  });

  /** Which of the server's libraries this person can see (section keys). An empty list stops sharing with them. */
  app.put<{ Params: { id: string }; Body: { libraries: string[] } }>('/api/users/:id/plex-libraries', {
    schema: { body: { type: 'object', required: ['libraries'], additionalProperties: false, properties: { libraries: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 20 } } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can change this' });
    const { rows: [u] } = await db.query<Person>(`select plex_id as "plexId", email from app_user where id = $1`, [req.params.id]);
    if (!u) return reply.code(404).send({ error: 'User not found' });
    try {
      await setPlexLibraries(db, f, u, [...new Set(req.body.libraries)]);
    } catch (e) {
      if (e instanceof SharingError) return reply.code(e.code).send({ error: e.message });
      throw e;
    }
    return { libraries: req.body.libraries };
  });

  /** Admin: expiring Plex shares and inactive Plex users (haven't watched in N days, default 90). */
  app.get<{ Querystring: { inactiveDays?: number } }>('/api/plex/lifecycle', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { inactiveDays: { type: 'integer', minimum: 1, maximum: 3650 } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can see this' });
    const inactiveDays = req.query.inactiveDays ?? 90;
    const [{ rows: expiring }, { rows: inactive }] = await Promise.all([
      db.query<{ userId: string; username: string; email: string | null; avatar: string | null; expiresAt: string; note: string | null; revokedAt: string | null }>(
        `select e.user_id as "userId", u.username, u.email, u.avatar, e.expires_at as "expiresAt", e.note, e.revoked_at as "revokedAt"
         from plex_share_expiry e join app_user u on u.id = e.user_id
         where e.revoked_at is null order by e.expires_at asc`,
      ),
      db.query<{ userId: string; username: string; email: string | null; avatar: string | null; plexId: string | null; createdAt: string; lastWatchedAt: string | null; plays: number }>(
        `select u.id as "userId", u.username, u.email, u.avatar, u.plex_id as "plexId", u.created_at as "createdAt",
           p.last_at as "lastWatchedAt", coalesce(p.plays, 0)::int as plays
         from app_user u
         left join (select account, max(stopped_at) as last_at, count(*)::int as plays from play_history group by account) p on p.account = u.plex_id
         where not ('admin' = any(u.roles)) and u.plex_id is not null
           and ((p.last_at is not null and p.last_at < now() - make_interval(days => $1))
                or (p.last_at is null and u.created_at < now() - interval '14 days'))
         order by p.last_at asc nulls first`,
        [inactiveDays],
      ),
    ]);
    return { inactiveDays, expiring, inactive };
  });

  /** Admin: set, extend or clear a user's Plex share expiration date. */
  app.put<{ Params: { id: string }; Body: { expiresAt: string | null; note?: string } }>('/api/users/:id/plex-expiry', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['expiresAt'], additionalProperties: false, properties: { expiresAt: { type: ['string', 'null'] }, note: { type: 'string', maxLength: 200 } } },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can change this' });
    if (!req.body.expiresAt) {
      await withExpiryLock(req.params.id, async () => {
        await db.query(`delete from plex_share_expiry where user_id = $1`, [req.params.id]);
      });
      return { expiresAt: null };
    }
    const when = new Date(req.body.expiresAt);
    if (Number.isNaN(when.getTime())) return reply.code(400).send({ error: 'Invalid expiration date' });
    await withExpiryLock(req.params.id, async () => {
      await db.query(
        `insert into plex_share_expiry (user_id, expires_at, note, revoked_at) values ($1, $2, $3, null)
         on conflict (user_id) do update set expires_at = excluded.expires_at, note = coalesce(excluded.note, plex_share_expiry.note), revoked_at = null`,
        [req.params.id, when, req.body.note ?? null],
      );
    });
    return { expiresAt: when.toISOString() };
  });

  /** Admin: immediately enforce all expired Plex shares. */
  app.post('/api/plex/lifecycle/enforce', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can run this' });
    return enforceShareExpiries(db, f);
  });

  /** Signed-in user: whether the guided Direct Play onboarding wizard should be shown. */
  app.get('/api/me/onboarding', async (req) => {
    if (!req.user) return { needed: false, completedAt: null, serverName: null };
    const [{ rows: [u] }, { rows: [srv] }] = await Promise.all([
      db.query<{ onboardedAt: string | null; roles: string[] }>(`select onboarded_at as "onboardedAt", roles from app_user where id = $1`, [req.user.id]),
      db.query<{ name: string }>(`select name from media_server where kind = 'plex' order by created_at limit 1`),
    ]);
    return {
      needed: Boolean(u && !u.onboardedAt && !u.roles.includes('admin') && srv),
      completedAt: u?.onboardedAt ?? null,
      serverName: srv?.name ?? null,
    };
  });

  /** Signed-in user: mark the Direct Play onboarding guide completed. */
  app.post('/api/me/onboarding/complete', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await db.query(`update app_user set onboarded_at = coalesce(onboarded_at, now()) where id = $1`, [req.user.id]);
    return { ok: true };
  });
}

/** Daily job: revokes Plex shares whose trial/guest expiration date has passed. */
export async function enforceShareExpiries(db: pg.Pool, f?: Fetch) {
  const { rows: userCandidates } = await db.query<{ userId: string }>(
    `select e.user_id as "userId"
     from plex_share_expiry e
     where e.revoked_at is null and e.expires_at <= now()`,
  );
  const { rows: inviteCandidates } = await db.query<{ id: string }>(
    `select id from invite
     where used_at is null
       and plex_access_expires_at is not null
       and plex_access_expires_at <= now()
       and plex_access_revoked_at is null
       and email is not null`,
  );

  let checked = 0;
  let revoked = 0;

  for (const { userId } of userCandidates) {
    await withExpiryLock(userId, async () => {
      const { rows: [r] } = await db.query<{
        userId: string; username: string; plexId: string | null; email: string | null; targetEmail: string | null;
      }>(
        `select e.user_id as "userId", u.username, u.plex_id as "plexId", u.email, e.target_email as "targetEmail"
         from plex_share_expiry e join app_user u on u.id = e.user_id
         where e.user_id = $1 and e.revoked_at is null and e.expires_at <= now()`,
        [userId],
      );
      if (!r) return;
      checked++;
      const person: Person = r.targetEmail && (!r.email || r.targetEmail.toLowerCase() !== r.email.toLowerCase())
        ? { plexId: null, email: r.targetEmail }
        : { plexId: r.plexId, email: r.email ?? r.targetEmail };
      try {
        const ok = await unsharePlex(db, f, person);
        if (!ok) return;
        await db.query(`update plex_share_expiry set revoked_at = now() where user_id = $1`, [r.userId]);
        await logActivity(db, { kind: 'plex-share-expired', message: `Ended expired Plex access for ${r.username}` });
        revoked++;
      } catch (e) {
        await raise(db, {
          kind: 'plex-expiry-failed',
          tone: 'info',
          title: `Couldn’t end expired Plex access for ${r.username}`,
          detail: (e as Error).message,
          actions: [{ label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `plex-expiry:${r.userId}`,
        });
      }
    });
  }

  for (const { id } of inviteCandidates) {
    await withExpiryLock(`invite:${id}`, async () => {
      const { rows: [inv] } = await db.query<{ id: string; email: string }>(
        `select id, email from invite
         where id = $1 and used_at is null
           and plex_access_expires_at is not null
           and plex_access_expires_at <= now()
           and plex_access_revoked_at is null
           and email is not null`,
        [id],
      );
      if (!inv) return;
      checked++;
      try {
        const ok = await unsharePlex(db, f, { plexId: null, email: inv.email });
        if (!ok) return;
        await db.query(`update invite set plex_access_revoked_at = now() where id = $1`, [inv.id]);
        await logActivity(db, { kind: 'plex-share-expired', message: `Ended expired Plex invite access for ${inv.email}` });
        revoked++;
      } catch (e) {
        await raise(db, {
          kind: 'plex-expiry-failed',
          tone: 'info',
          title: `Couldn’t end expired Plex invite access for ${inv.email}`,
          detail: (e as Error).message,
          actions: [{ label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `plex-invite-expiry:${inv.id}`,
        });
      }
    });
  }

  return { checked, revoked };
}
