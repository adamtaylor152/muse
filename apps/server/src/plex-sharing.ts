// Sharing the owner's Plex server from MUSE: who can see which libraries, read live from plex.tv (nothing is kept here,
// so it can't drift from what Plex shows), changed per person, granted with an invite and taken away with the account.
import { HttpError, plexServerLibraries, plexShare, plexShares, plexUnshare, plexUpdateShare, type Fetch, type PlexShare } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { accountToken } from './identity.ts';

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
  } catch (e) {
    throw plexSaidNo(e);
  }
}

/** Take away their access to the owner's server, if they have any. */
export async function unsharePlex(db: pg.Pool, f: Fetch | undefined, p: Person) {
  const srv = await ownerServer(db, f);
  if (!srv) return;
  try {
    const share = shareOf(await plexShares(srv.token, srv.machineId, srv.o), p);
    if (share) await plexUnshare(srv.token, srv.machineId, share.id, srv.o);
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
}
