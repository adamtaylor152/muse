// Sharing the owner's Plex and Jellyfin/Emby servers from MUSE: who can see which libraries, read live from the server
// (nothing is kept here, so it can't drift), changed per person, provisioned or granted with an invite, and revoked with the account.
import { capTop } from './access.ts';
import { explainFailure } from './explain.ts';
import {
  HttpError,
  plexServerLibraries,
  plexShare,
  plexShares,
  plexUnshare,
  plexUpdateFriendSettings,
  plexUpdateShare,
  type Fetch,
  type JellyfinServer,
  type JellyfinUserPolicy,
  type PlexShare,
  type PlexSharingSettings,
} from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { accountToken } from './identity.ts';
import { logActivity, raise } from './jobs.ts';
import { connect, type ServerRow } from './routes-mediaserver.ts';
import { clearServerTokenCache } from './watched.ts';

type Person = { plexId: string | null; email: string | null };

/** The owner's Plex server: the requested serverId or the first connected one with a machine ID. */
async function ownerServer(db: pg.Pool, f?: Fetch, serverId?: string) {
  const token = await accountToken(db);
  const { rows: [srv] } = serverId
    ? await db.query<{ id: string; name: string; machineId: string }>(
      `select id, name, settings->>'machineId' as "machineId" from media_server where id = $1 and kind = 'plex' and settings->>'machineId' is not null`,
      [serverId],
    )
    : await db.query<{ id: string; name: string; machineId: string }>(
      `select id, name, settings->>'machineId' as "machineId" from media_server where kind = 'plex' and settings->>'machineId' is not null order by created_at limit 1`,
    );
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
const jfSaidNo = (e: unknown, label = 'Jellyfin/Emby') => {
  if (e instanceof HttpError || e instanceof TypeError) return new SharingError(502, `${label} didn’t make the change: ${(e as Error).message}`);
  return e;
};

/** Maps MUSE rating cap strings to Jellyfin/Emby numeric US MaxParentalRating scores. */
export function ratingCapToJellyfinMax(cap: string | null | undefined): number | null {
  if (!cap) return null;
  // TV caps too: an unmapped cap would create the account with no parental limit at all.
  const map: Record<string, number> = { G: 1, 'TV-Y': 1, 'TV-G': 1, 'TV-Y7': 4, PG: 5, 'TV-PG': 5, 'PG-13': 8, 'TV-14': 8, R: 9, 'TV-MA': 9, 'NC-17': 10 };
  // A limit in another country's system ("GB:12") goes over as the highest US film rating for the same age.
  const us = cap.includes(':') ? capTop(cap).movie ?? 'G' : cap.toUpperCase();
  return map[us] ?? null;
}

async function ownerJellyfinServer(db: pg.Pool, f?: Fetch, serverId?: string) {
  const { rows: [srv] } = serverId
    ? await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind in ('jellyfin', 'emby')`, [serverId])
    : await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind in ('jellyfin', 'emby') order by created_at limit 1`);
  return srv ? { row: srv, client: connect(srv, f) as JellyfinServer } : undefined;
}

/** Updates a Jellyfin/Emby user's library folders and/or policy safely via full-DTO merge. */
export async function setJellyfinLibraries(
  db: pg.Pool,
  f: Fetch | undefined,
  jellyfinUserId: string,
  opts: { libraries?: string[]; enableAll?: boolean; policy?: JellyfinUserPolicy; serverId?: string },
): Promise<{ enableAll: boolean | null; libraries: string[] | null }> {
  const srv = await ownerJellyfinServer(db, f, opts.serverId);
  if (!srv) throw new SharingError(400, 'Connect your Jellyfin or Emby server first (Settings → Plex and Jellyfin).');
  const label = srv.row.kind === 'emby' ? 'Emby' : 'Jellyfin';
  try {
    const patch: JellyfinUserPolicy = { ...(opts.policy ?? {}) };
    let appliedEnableAll: boolean | null = null;
    let appliedLibraries: string[] | null = null;
    if (opts.enableAll === true) {
      patch.enableAllFolders = true;
      patch.enabledFolders = [];
      appliedEnableAll = true;
      appliedLibraries = [];
    } else if (opts.libraries !== undefined) {
      const libs = await srv.client.libraries();
      const validIds = new Set(libs.map((l) => l.id));
      const deduped = [...new Set(opts.libraries)];
      if (deduped.some((id) => !validIds.has(id))) {
        throw new SharingError(400, `One of those libraries isn’t on your ${label} server any more. Reload and try again.`);
      }
      patch.enableAllFolders = false;
      patch.enabledFolders = deduped;
      appliedEnableAll = false;
      appliedLibraries = deduped;
    } else if (opts.enableAll === false) {
      patch.enableAllFolders = false;
      appliedEnableAll = false;
    }
    await srv.client.updateUserPolicy(jellyfinUserId, patch);
    return { enableAll: appliedEnableAll, libraries: appliedLibraries };
  } catch (e) {
    if (e instanceof SharingError) throw e;
    throw jfSaidNo(e, label);
  }
}

/**
 * Disables (or re-enables) a user across connected Jellyfin/Emby servers.
 * Returns false if no Jellyfin/Emby server is configured; throws if any server fails with a non-404 error.
 * A 404 (user already removed on that server) is treated as access already gone.
 */
export async function disableJellyfinUser(
  db: pg.Pool,
  f: Fetch | undefined,
  jellyfinUserId: string,
  disabled = true,
  serverId?: string,
): Promise<boolean> {
  const { rows } = serverId
    ? await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind in ('jellyfin', 'emby')`, [serverId])
    : await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind in ('jellyfin', 'emby') order by created_at`);
  if (!rows.length) return false;
  const errors: unknown[] = [];
  for (const row of rows) {
    const jf = connect(row, f) as JellyfinServer;
    try {
      await jf.updateUserPolicy(jellyfinUserId, { isDisabled: disabled });
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) continue;
      errors.push(jfSaidNo(e, row.kind === 'emby' ? 'Emby' : 'Jellyfin'));
    }
  }
  if (errors.length > 0) throw errors[0];
  return true;
}

/** Deletes a user from connected Jellyfin/Emby servers. */
export async function removeJellyfinUser(
  db: pg.Pool,
  f: Fetch | undefined,
  jellyfinUserId: string,
  serverId?: string,
): Promise<boolean> {
  const { rows } = serverId
    ? await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind in ('jellyfin', 'emby')`, [serverId])
    : await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind in ('jellyfin', 'emby') order by created_at`);
  if (!rows.length) return false;
  for (const row of rows) {
    const jf = connect(row, f) as JellyfinServer;
    try {
      await jf.deleteUser(jellyfinUserId);
    } catch (e) {
      throw jfSaidNo(e, row.kind === 'emby' ? 'Emby' : 'Jellyfin');
    }
  }
  return true;
}

/** Give someone these libraries (and/or granular sharingSettings) on the owner's server; empty libraries takes access away. */
export async function setPlexLibraries(
  db: pg.Pool,
  f: Fetch | undefined,
  p: Person,
  keys?: string[],
  opts: { serverId?: string; sharingSettings?: PlexSharingSettings } = {},
): Promise<string[]> {
  const srv = await ownerServer(db, f, opts.serverId);
  if (!srv) {
    if (opts.serverId) throw new SharingError(404, 'Plex server not found');
    throw new SharingError(400, 'Connect your Plex server first (Settings → Plex and Jellyfin).');
  }
  const hasSettings = Boolean(opts.sharingSettings && Object.keys(opts.sharingSettings).length > 0);
  if (keys !== undefined && keys.length === 0 && hasSettings) {
    throw new SharingError(400, 'Cannot apply sharing settings while removing all libraries.');
  }
  if (keys === undefined && !hasSettings) {
    throw new SharingError(400, 'Provide libraries or sharingSettings to update.');
  }
  try {
    const [libraries, shares] = await Promise.all([plexServerLibraries(srv.token, srv.machineId, srv.o), plexShares(srv.token, srv.machineId, srv.o)]);
    const share = shareOf(shares, p);
    const effectiveKeys = keys ?? share?.libraryKeys;
    if (!effectiveKeys) {
      throw new SharingError(400, 'Select at least one library when sharing with someone for the first time.');
    }
    const ids = effectiveKeys.map((k) => libraries.find((l) => l.key === k)?.id);
    if (ids.some((id) => !id)) throw new SharingError(400, 'One of those libraries isn’t on your Plex server any more. Reload and try again.');
    if (share) {
      if (ids.length) {
        if (keys !== undefined) await plexUpdateShare(srv.token, srv.machineId, share.id, ids as string[], srv.o);
        if (hasSettings) {
          if (!share.userId) {
            throw new SharingError(400, 'Sharing settings can only be changed after they accept the Plex invite.');
          }
          await plexUpdateFriendSettings(srv.token, share.userId, opts.sharingSettings!, srv.o);
        }
      } else {
        await plexUnshare(srv.token, srv.machineId, share.id, srv.o);
      }
    } else if (ids.length) {
      if (!p.plexId && !p.email) throw new SharingError(400, 'Link their Plex account or add their email first, so Plex knows who to share with.');
      await plexShare(srv.token, srv.machineId, p.plexId ? { userId: Number(p.plexId) } : { email: p.email! }, ids as string[], { ...srv.o, sharingSettings: opts.sharingSettings });
    }
    clearServerTokenCache(f);
    return effectiveKeys;
  } catch (e) {
    if (e instanceof SharingError) throw e;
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

/** Take away their access to the owner's Plex server(s). Returns false if no owner Plex server is configured. */
export async function unsharePlex(db: pg.Pool, f: Fetch | undefined, p: Person, serverId?: string): Promise<boolean> {
  const token = await accountToken(db);
  if (!token) return false;
  const { rows: servers } = serverId
    ? await db.query<{ id: string; name: string; machineId: string }>(
      `select id, name, settings->>'machineId' as "machineId" from media_server where id = $1 and kind = 'plex' and settings->>'machineId' is not null`,
      [serverId],
    )
    : await db.query<{ id: string; name: string; machineId: string }>(
      `select id, name, settings->>'machineId' as "machineId" from media_server where kind = 'plex' and settings->>'machineId' is not null order by created_at`,
    );
  if (!servers.length) return false;
  const o = { fetch: f };
  const errors: string[] = [];
  let unsharedAny = false;
  for (const srv of servers) {
    try {
      const share = shareOf(await plexShares(token, srv.machineId, o), p);
      if (share) {
        await plexUnshare(token, srv.machineId, share.id, o);
        unsharedAny = true;
      }
    } catch (e) {
      // Across multi-server installs, ignore 403/404 for non-owned or removed servers on plex.tv.
      if (!serverId && servers.length > 1 && e instanceof HttpError && (e.status === 403 || e.status === 404)) continue;
      const err = plexSaidNo(e);
      if (!(err instanceof SharingError)) throw err;
      errors.push(err.message);
    }
  }
  if (unsharedAny) clearServerTokenCache(f);
  if (errors.length > 0) throw new SharingError(502, errors.join('; '));
  return true;
}

export function plexSharingRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  /** The owner's Plex server (or requested ?serverId=), its libraries, and who can see which: for the People screen. */
  app.get<{ Querystring: { serverId?: string } }>('/api/plex/sharing', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { serverId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can see this' });
    const [srv, { rows: allPlex }] = await Promise.all([
      ownerServer(db, f, req.query.serverId),
      db.query<{ id: string; name: string }>(
        `select id, name from media_server where kind = 'plex' and settings->>'machineId' is not null order by created_at`,
      ),
    ]);
    if (!srv) {
      if (req.query.serverId) return reply.code(404).send({ error: 'Plex server not found' });
      return { available: false };
    }
    try {
      const [libraries, shares] = await Promise.all([plexServerLibraries(srv.token, srv.machineId, srv.o), plexShares(srv.token, srv.machineId, srv.o)]);
      const users = (await db.query<{ id: string; plexId: string | null; email: string | null }>(`select id, plex_id as "plexId", email from app_user`)).rows;
      return {
        available: true, serverId: srv.id, server: srv.name, servers: allPlex,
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

  /** Which of the server's libraries (and optional granular sharingSettings) this person can see. An empty list stops sharing. */
  app.put<{ Params: { id: string }; Body: { libraries?: string[]; serverId?: string; sharingSettings?: PlexSharingSettings } }>('/api/users/:id/plex-libraries', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          libraries: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 20 } },
          serverId: { type: 'string', format: 'uuid' },
          sharingSettings: {
            type: 'object',
            additionalProperties: false,
            properties: {
              allowSync: { type: 'boolean' },
              allowChannels: { type: 'boolean' },
              allowSubtitleAdmin: { type: 'boolean' },
              allowCameraUpload: { type: 'boolean' },
              filterMovies: { type: 'string', maxLength: 200 },
              filterTelevision: { type: 'string', maxLength: 200 },
              filterMusic: { type: 'string', maxLength: 200 },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can change this' });
    const { rows: [u] } = await db.query<Person>(`select plex_id as "plexId", email from app_user where id = $1`, [req.params.id]);
    if (!u) return reply.code(404).send({ error: 'User not found' });
    try {
      const libs = await setPlexLibraries(db, f, u, req.body.libraries !== undefined ? [...new Set(req.body.libraries)] : undefined, {
        serverId: req.body.serverId,
        sharingSettings: req.body.sharingSettings,
      });
      return { libraries: libs };
    } catch (e) {
      if (e instanceof SharingError) return reply.code(e.code).send({ error: e.message });
      throw e;
    }
  });

  /** Admin: Jellyfin/Emby server libraries and per-user access/policy state. */
  app.get<{ Querystring: { serverId?: string } }>('/api/jellyfin/sharing', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { serverId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can see this' });
    const srv = await ownerJellyfinServer(db, f, req.query.serverId);
    if (!srv) return { available: false };
    const label = srv.row.kind === 'emby' ? 'Emby' : 'Jellyfin';
    try {
      const [libraries, jfUsers] = await Promise.all([srv.client.libraries(), srv.client.users()]);
      const users = (await db.query<{ id: string; jellyfinId: string | null }>(`select id, jellyfin_id as "jellyfinId" from app_user where jellyfin_id is not null`)).rows;
      const byJfId = new Map(users.map((u) => [u.jellyfinId!, u.id]));
      return {
        available: true,
        serverId: srv.row.id,
        server: srv.row.name,
        kind: srv.row.kind,
        libraries: libraries.map(({ id, name, collectionType }) => ({ id, name, type: collectionType ?? 'mixed' })),
        users: jfUsers.map((ju) => ({
          userId: byJfId.get(ju.id) ?? null,
          jellyfinId: ju.id,
          username: ju.name,
          isAdmin: ju.isAdmin,
          isDisabled: Boolean(ju.isDisabled),
          enableAllFolders: Boolean(ju.enableAllFolders),
          enabledFolders: ju.enabledFolders ?? [],
          maxParentalRating: ju.maxParentalRating ?? null,
          maxActiveSessions: ju.maxActiveSessions ?? 0,
          enableVideoPlaybackTranscoding: ju.enableVideoPlaybackTranscoding ?? true,
          remoteClientBitrateLimit: ju.remoteClientBitrateLimit ?? 0,
        })),
      };
    } catch (e) {
      if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
      return reply.code(502).send({ error: `${label} didn’t answer: ${e.message}` });
    }
  });

  /** Admin: update a user's Jellyfin/Emby library folders and/or UserPolicy (parental rating, sessions, transcode, disabled). */
  app.put<{
    Params: { id: string };
    Body: {
      serverId?: string;
      libraries?: string[];
      enableAll?: boolean;
      isDisabled?: boolean;
      maxParentalRating?: number | null;
      maxActiveSessions?: number;
      enableVideoPlaybackTranscoding?: boolean;
      remoteClientBitrateLimit?: number;
    };
  }>('/api/users/:id/jellyfin-libraries', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          serverId: { type: 'string', format: 'uuid' },
          libraries: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 80 } },
          enableAll: { type: 'boolean' },
          isDisabled: { type: 'boolean' },
          maxParentalRating: { type: ['integer', 'null'], minimum: 0, maximum: 1000 },
          maxActiveSessions: { type: 'integer', minimum: 0, maximum: 50 },
          enableVideoPlaybackTranscoding: { type: 'boolean' },
          remoteClientBitrateLimit: { type: 'integer', minimum: 0, maximum: 500_000_000 },
        },
      },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can change this' });
    const { rows: [u] } = await db.query<{ jellyfinId: string | null }>(`select jellyfin_id as "jellyfinId" from app_user where id = $1`, [req.params.id]);
    if (!u) return reply.code(404).send({ error: 'User not found' });
    if (!u.jellyfinId) return reply.code(400).send({ error: 'Link or provision their Jellyfin/Emby account first.' });
    const b = req.body;
    const policy: JellyfinUserPolicy = {
      ...(b.isDisabled !== undefined ? { isDisabled: b.isDisabled } : {}),
      ...(b.maxParentalRating !== undefined ? { maxParentalRating: b.maxParentalRating } : {}),
      ...(b.maxActiveSessions !== undefined ? { maxActiveSessions: b.maxActiveSessions } : {}),
      ...(b.enableVideoPlaybackTranscoding !== undefined ? { enableVideoPlaybackTranscoding: b.enableVideoPlaybackTranscoding } : {}),
      ...(b.remoteClientBitrateLimit !== undefined ? { remoteClientBitrateLimit: b.remoteClientBitrateLimit } : {}),
    };
    try {
      const applied = await setJellyfinLibraries(db, f, u.jellyfinId, {
        libraries: b.libraries,
        enableAll: b.enableAll,
        policy,
        serverId: b.serverId,
      });
      return { ok: true, libraries: applied.libraries, enableAll: applied.enableAll };
    } catch (e) {
      if (e instanceof SharingError) return reply.code(e.code).send({ error: e.message });
      throw e;
    }
  });

  /** Admin: provision a new Jellyfin/Emby account for an existing MUSE user and link it. */
  app.post<{
    Params: { id: string };
    Body: {
      serverId?: string;
      password?: string;
      libraries?: string[];
      enableAll?: boolean;
      maxActiveSessions?: number;
      enableVideoPlaybackTranscoding?: boolean;
      remoteClientBitrateLimit?: number;
    };
  }>('/api/users/:id/jellyfin-provision', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          serverId: { type: 'string', format: 'uuid' },
          password: { type: 'string', minLength: 1, maxLength: 128 },
          libraries: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 80 } },
          enableAll: { type: 'boolean' },
          maxActiveSessions: { type: 'integer', minimum: 0, maximum: 50 },
          enableVideoPlaybackTranscoding: { type: 'boolean' },
          remoteClientBitrateLimit: { type: 'integer', minimum: 0, maximum: 500_000_000 },
        },
      },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can provision accounts' });
    const { rows: [u] } = await db.query<{ id: string; username: string; jellyfinId: string | null; ratingCap: string | null }>(
      `select id, username, jellyfin_id as "jellyfinId", rating_cap as "ratingCap" from app_user where id = $1`,
      [req.params.id],
    );
    if (!u) return reply.code(404).send({ error: 'User not found' });
    if (u.jellyfinId) return reply.code(409).send({ error: 'This user already has a linked Jellyfin/Emby account.' });
    const srv = await ownerJellyfinServer(db, f, req.body?.serverId);
    if (!srv) return reply.code(400).send({ error: 'Connect your Jellyfin or Emby server first (Settings → Plex and Jellyfin).' });
    const label = srv.row.kind === 'emby' ? 'Emby' : 'Jellyfin';
    let createdId: string | undefined;
    try {
      const b = req.body ?? {};
      // Validate requested libraries before creating the remote user so we don't leave an orphan account on bad input.
      let validLibraries: string[] | undefined;
      if (b.enableAll !== true && b.libraries !== undefined) {
        const libs = await srv.client.libraries();
        const validIds = new Set(libs.map((l) => l.id));
        validLibraries = [...new Set(b.libraries)];
        if (validLibraries.some((id) => !validIds.has(id))) {
          return reply.code(400).send({ error: `One of those libraries isn’t on your ${label} server any more.` });
        }
      }
      const created = await srv.client.createUser(u.username, b.password);
      createdId = created.id;
      const maxRating = ratingCapToJellyfinMax(u.ratingCap);
      const policy: JellyfinUserPolicy = {
        ...(b.enableAll === true
          ? { enableAllFolders: true, enabledFolders: [] }
          : validLibraries !== undefined
            ? { enableAllFolders: false, enabledFolders: validLibraries }
            : b.enableAll === false
              ? { enableAllFolders: false }
              : {}),
        ...(maxRating !== null ? { maxParentalRating: maxRating } : {}),
        ...(b.maxActiveSessions !== undefined ? { maxActiveSessions: b.maxActiveSessions } : {}),
        ...(b.enableVideoPlaybackTranscoding !== undefined ? { enableVideoPlaybackTranscoding: b.enableVideoPlaybackTranscoding } : {}),
        ...(b.remoteClientBitrateLimit !== undefined ? { remoteClientBitrateLimit: b.remoteClientBitrateLimit } : {}),
      };
      if (Object.keys(policy).length > 0) {
        await srv.client.updateUserPolicy(created.id, policy);
      }
      // Atomic conditional update prevents TOCTOU overwrite if another request linked jellyfin_id concurrently.
      const linked = await db.query(
        `update app_user set jellyfin_id = $2 where id = $1 and jellyfin_id is null returning id`,
        [u.id, created.id],
      );
      if (!linked.rowCount) {
        await srv.client.deleteUser(created.id).catch(() => {});
        createdId = undefined;
        return reply.code(409).send({ error: 'This user already has a linked Jellyfin/Emby account.' });
      }
      createdId = undefined;
      await logActivity(db, { kind: 'jellyfin-provision', message: `Provisioned ${label} account for ${u.username}`, data: { userId: u.id, jellyfinId: created.id, serverId: srv.row.id } });
      return reply.code(201).send({ jellyfinId: created.id, username: created.name, kind: srv.row.kind });
    } catch (e) {
      if (createdId) await srv.client.deleteUser(createdId).catch(() => {});
      if (e instanceof SharingError) return reply.code(e.code).send({ error: e.message });
      if (e instanceof HttpError || e instanceof TypeError) return reply.code(502).send({ error: `${label} refused: ${e.message}` });
      throw e;
    }
  });

  /** Admin: expiring shares and inactive media-server users (Plex + Jellyfin/Emby, haven't watched in N days, default 90). */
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
      db.query<{ userId: string; username: string; email: string | null; avatar: string | null; plexId: string | null; jellyfinId: string | null; createdAt: string; lastWatchedAt: string | null; plays: number }>(
        `select u.id as "userId", u.username, u.email, u.avatar, u.plex_id as "plexId", u.jellyfin_id as "jellyfinId", u.created_at as "createdAt",
           p.last_at as "lastWatchedAt", coalesce(p.plays, 0)::int as plays
         from app_user u
         left join lateral (
           select max(stopped_at) as last_at, count(*)::int as plays
           from play_history
           where account = u.plex_id or account = u.jellyfin_id
         ) p on true
         where not ('admin' = any(u.roles)) and (u.plex_id is not null or u.jellyfin_id is not null)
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

/** Daily job: revokes expired Plex shares and disables expired Jellyfin/Emby guest accounts. */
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
        userId: string; username: string; plexId: string | null; jellyfinId: string | null; email: string | null; targetEmail: string | null;
      }>(
        `select e.user_id as "userId", u.username, u.plex_id as "plexId", u.jellyfin_id as "jellyfinId", u.email, e.target_email as "targetEmail"
         from plex_share_expiry e join app_user u on u.id = e.user_id
         where e.user_id = $1 and e.revoked_at is null and e.expires_at <= now()`,
        [userId],
      );
      if (!r) return;
      checked++;
      const person: Person = r.targetEmail && (!r.email || r.targetEmail.toLowerCase() !== r.email.toLowerCase())
        ? { plexId: null, email: r.targetEmail }
        : { plexId: r.plexId, email: r.email ?? r.targetEmail };
      const errors: string[] = [];
      let plexOk = false;
      let jfOk = false;
      if (person.plexId || person.email) {
        try {
          plexOk = await unsharePlex(db, f, person);
        } catch (e) {
          errors.push(explainFailure(e, 'plex'));
        }
      }
      if (r.jellyfinId) {
        try {
          jfOk = await disableJellyfinUser(db, f, r.jellyfinId, true);
        } catch (e) {
          errors.push(explainFailure(e, 'jellyfin'));
        }
      }
      if (errors.length > 0) {
        await raise(db, {
          kind: 'plex-expiry-failed',
          tone: 'info',
          title: `Couldn’t end expired media server access for ${r.username}`,
          detail: errors.join(' '),
          actions: [{ label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `plex-expiry:${r.userId}`,
        });
        return;
      }
      if (!plexOk && !jfOk) return;
      await db.query(`update plex_share_expiry set revoked_at = now() where user_id = $1`, [r.userId]);
      const targetLabel = plexOk && jfOk ? 'Plex & Jellyfin/Emby' : jfOk ? 'Jellyfin/Emby' : 'Plex';
      await logActivity(db, { kind: 'plex-share-expired', message: `Ended expired ${targetLabel} access for ${r.username}` });
      revoked++;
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
          cause: e, detail: explainFailure(e, 'plex'),
          actions: [{ label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `plex-invite-expiry:${inv.id}`,
        });
      }
    });
  }

  return { checked, revoked };
}
