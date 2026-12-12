// Marking things watched or unwatched in MUSE: kept as plays in MUSE (so rings, history and stats show it) and sent to
// the person's own Plex account, with their own token, so Plex agrees. And the other way: what people mark on Plex comes in.
import { createHash } from 'node:crypto';
import { HttpError, plexResources, type Fetch, type PlexResource } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { userPlexToken } from './identity.ts';
import { raise, resolve } from './jobs.ts';
import { refreshPlays } from './plays.ts';
import { applyPlexRatings } from './ratings.ts';
import { withPlex, type ServerRow } from './routes-mediaserver.ts';

type Item = { serverId: string; key: string; parentKey: string | null; type: 'movie' | 'episode'; title: string; showTitle: string | null; season: number | null; episode: number | null; workId: string; unitId: string | null };

const RESOURCE_CACHE_TTL_MS = 5 * 60_000;
const RESOURCE_CACHE_MAX = 200;
type ResourceCacheStore = {
  entries: Map<string, { at: number; resources: PlexResource[] }>;
  inflight: Map<string, Promise<PlexResource[]>>;
};
const resourceStores = new WeakMap<Fetch, ResourceCacheStore>();
const defaultResourceStore: ResourceCacheStore = { entries: new Map(), inflight: new Map() };
const storeFor = (f?: Fetch): ResourceCacheStore => {
  if (!f || f === fetch) return defaultResourceStore;
  let s = resourceStores.get(f);
  if (!s) resourceStores.set(f, (s = { entries: new Map(), inflight: new Map() }));
  return s;
};
const tokenHashKey = (token: string) => createHash('sha256').update(token).digest('hex');

/** Clears the in-memory plex.tv resources cache (used by tests or after share changes). */
export const clearServerTokenCache = (f?: Fetch) => {
  const s = storeFor(f);
  s.entries.clear();
  s.inflight.clear();
};

/** Invalidates one token's cached plex.tv resources (e.g. after a 401 from Plex). */
export const invalidateServerToken = (token: string, f?: Fetch) => {
  const s = storeFor(f);
  const k = tokenHashKey(token);
  s.entries.delete(k);
  s.inflight.delete(k);
};

/** What Plex has of a title (or one season, or one episode of it), matched to MUSE. */
async function plexItems(db: pg.Pool, workId: string, o: { season?: number; unitId?: string }) {
  return (await db.query<Item>(
    `select mi.server_id as "serverId", mi.key, mi.parent_key as "parentKey", mi.type, mi.title, sh.title as "showTitle", mi.season, mi.episode, coalesce(mi.work_id, $1) as "workId", mi.unit_id as "unitId"
     from media_item mi join media_server s on s.id = mi.server_id and s.kind = 'plex'
       left join media_item sh on sh.server_id = mi.server_id and sh.key = mi.parent_key
     where mi.work_id = $1 and mi.type in ('movie', 'episode')
       and ($2::int is null or mi.season = $2) and ($3::uuid is null or mi.unit_id = $3)`,
    [workId, o.season ?? null, o.unitId ?? null],
  )).rows;
}

/** The person's token for one server: plex.tv hands each account its own (cached 5 min per token, deduped in-flight). */
export async function serverToken(token: string, machineId: string | undefined, f?: Fetch) {
  if (!machineId) return undefined;
  const store = storeFor(f);
  const key = tokenHashKey(token);
  const now = Date.now();
  const cached = store.entries.get(key);
  let resources: PlexResource[];
  if (cached && now - cached.at <= RESOURCE_CACHE_TTL_MS) {
    resources = cached.resources;
  } else {
    let pending = store.inflight.get(key);
    if (!pending) {
      pending = plexResources(token, { fetch: f }).then((rs) => {
        store.entries.set(key, { at: Date.now(), resources: rs });
        if (store.entries.size > RESOURCE_CACHE_MAX) {
          const cutoff = Date.now() - RESOURCE_CACHE_TTL_MS;
          for (const [k, v] of store.entries) if (v.at < cutoff) store.entries.delete(k);
          while (store.entries.size > RESOURCE_CACHE_MAX) {
            const oldest = store.entries.keys().next().value;
            if (oldest !== undefined) store.entries.delete(oldest);
            else break;
          }
        }
        return rs;
      }).finally(() => { store.inflight.delete(key); });
      store.inflight.set(key, pending);
    }
    resources = await pending;
  }
  return resources.find((r) => r.clientIdentifier === machineId)?.accessToken;
}

export function watchedRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  /**
   * Mark a title watched or unwatched for yourself: all of it, one season, or one episode. Your real viewing history in
   * MUSE stays either way; unwatched takes back what you marked here and clears it on Plex.
   */
  app.put<{ Params: { id: string }; Body: { watched: boolean; season?: number; unitId?: string } }>('/api/works/:id/watched', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['watched'], additionalProperties: false, properties: { watched: { type: 'boolean' }, season: { type: 'integer', minimum: 0 }, unitId: { type: 'string', format: 'uuid' } } },
    },
  }, async (req, reply) => {
    const me = req.user;
    if (!me) return reply.code(401).send({ error: 'Sign in first' });
    const { rows: [u] } = await db.query<{ plexId: string | null }>(`select plex_id as "plexId" from app_user where id = $1`, [me.id]);
    if (!u?.plexId) return reply.code(400).send({ error: 'Link your Plex account first (Settings → Your account), so MUSE knows whose watching this is.' });
    const items = await plexItems(db, req.params.id, req.body);
    if (!items.length) return reply.code(404).send({ error: 'This isn’t on your Plex server yet, so there’s nothing to mark.' });

    // In MUSE: a finished play with no time watched (so it counts as seen without adding to watch-time stats).
    // ponytail: stored as imported history with a manual: session, so the play views need no change.
    const session = (it: Item) => `manual:${me.id}:${it.key}`;
    for (const it of items) {
      if (req.body.watched) {
        await db.query(
          `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, source)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'stopped', 'plex_history') on conflict do nothing`,
          [it.serverId, session(it), it.key, u.plexId, me.username, it.type, it.title, it.showTitle, it.season, it.episode, it.workId, it.unitId]);
      } else {
        await db.query(`delete from play_event where server_id = $1 and session = $2`, [it.serverId, session(it)]);
      }
    }
    await refreshPlays(db);

    // On Plex, with their own token for each server.
    const token = await userPlexToken(db, me.id);
    if (!token) return { marked: items.length, onPlex: false, note: 'Sign in with Plex once so MUSE can mark this on your Plex account too.' };
    try {
      for (const [serverId, list] of Map.groupBy(items, (it) => it.serverId)) {
        const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [serverId]);
        const access = await serverToken(token, row!.settings.machineId, f);
        if (!access) return { marked: items.length, onPlex: false, note: `${row!.name} isn’t shared with your Plex account.` };
        const wholeShow = req.body.season === undefined && req.body.unitId === undefined && list.every((it) => it.type === 'episode');
        const showKeys = wholeShow
          ? (await db.query<{ key: string }>(`select key from media_item where server_id = $1 and work_id = $2 and type = 'show'`, [serverId, req.params.id])).rows.map((r) => r.key)
          : [];
        const showKeySet = new Set(showKeys);
        const remaining = showKeySet.size ? list.filter((it) => !it.parentKey || !showKeySet.has(it.parentKey)) : list;
        await withPlex(db, { ...row!, settings: { ...row!.settings, token: access } }, f, async (plex) => {
          for (const key of showKeys) await plex.setWatched(key, req.body.watched);
          for (const it of remaining) await plex.setWatched(it.key, req.body.watched);
        });
      }
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) invalidateServerToken(token, f);
      if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
      return { marked: items.length, onPlex: false, note: `Marked in MUSE, but Plex didn’t take it: ${e.message}` };
    }
    if (!req.body.watched) {
      // Real plays stay, so what they finished still counts as watched in MUSE: say so rather than look like nothing happened.
      const { rows: [k] } = await db.query<{ n: number }>(`select count(distinct (server_id, item_key))::int as n from play_history where account = $1 and complete and (server_id, item_key) in (select * from unnest($2::uuid[], $3::text[]))`,
        [u.plexId, items.map((it) => it.serverId), items.map((it) => it.key)]);
      if (k!.n) return { marked: items.length, onPlex: true, note: 'Marked unwatched on Plex. MUSE still counts it as watched, because you watched it.' };
    }
    return { marked: items.length, onPlex: true };
  });
}

/**
 * Bring in what each person has watched on Plex (marked there, or watched before MUSE was listening), as their own
 * account sees it. A mark is the same play Mark watched adds; marks for things Plex now says are unwatched go.
 * Real plays are never touched. Their ratings come in the same way (see applyPlexRatings).
 * ponytail: reads every watched and every rated item each run; Plex has no "changed since" for either.
 */
export async function syncPlexWatched(db: pg.Pool, f?: Fetch, onlyUserId?: string) {
  const { rows: people } = await db.query<{ id: string; username: string; plexId: string; ratingsIn: boolean }>(
    `select u.id, u.username, u.plex_id as "plexId", u.plex_ratings_in as "ratingsIn" from app_user u join identity i on i.user_id = u.id and i.provider = 'plex' and i.token is not null
     where u.plex_id is not null and ($1::uuid is null or u.id = $1)`, [onlyUserId ?? null]);
  const { rows: servers } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind = 'plex'`);
  let changed = false;
  for (const u of people) {
    const token = await userPlexToken(db, u.id);
    if (!token) continue;
    let failed: { server: string; err: Error } | undefined;
    const rated: { serverId: string; key: string; rating?: number }[] = []; // every film and show read, rated or not
    const since = new Date();
    // Their choice as it is now, not when this run began (they may have changed it while others were read).
    u.ratingsIn = (await db.query<{ on: boolean }>(`select plex_ratings_in as on from app_user where id = $1`, [u.id])).rows[0]?.on ?? false;
    for (const row of servers) {
      try {
        const access = await serverToken(token, row.settings.machineId, f);
        if (!access) continue; // not shared with them
        let seen = new Map<string, number | undefined>();
        let read: string[] = [];
        let stars = new Map<string, number | undefined>();
        await withPlex(db, { ...row, settings: { ...row.settings, token: access } }, f, async (plex) => {
          seen = new Map(); // withPlex retries on another address: start the read over
          stars = new Map();
          const sections = (await plex.sections()).filter((x) => x.type === 'movie' || x.type === 'show');
          for (const sec of sections) {
            for await (const it of plex.allItems(sec.key, { type: sec.type === 'movie' ? 'movie' : 'episode', watched: true })) seen.set(it.ratingKey, it.lastViewedAt);
            // Ratings only for those who asked for them (applyPlexRatings keeps whole numbers only).
            if (u.ratingsIn) for await (const it of plex.allItems(sec.key, { type: sec.type === 'movie' ? 'movie' : 'show' })) stars.set(it.ratingKey, it.userRating || undefined);
          }
          read = sections.map((x) => x.key);
        });
        for (const [key, rating] of stars) rated.push({ serverId: row.id, key, rating });
        const keys = [...seen.keys()];
        // `play`, not the play_history snapshot: a stream that finished since the last refresh already counts.
        const added = await db.query(
          `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, source, at)
           select mi.server_id, 'manual:' || $2 || ':' || mi.key, mi.key, $3, $4, mi.type, mi.title, sh.title, mi.season, mi.episode, mi.work_id, mi.unit_id, 'stopped', 'plex_history',
             coalesce(to_timestamp(x.at), now())
           from unnest($5::text[], $6::float8[]) as x(key, at) join media_item mi on mi.server_id = $1 and mi.key = x.key and mi.type in ('movie', 'episode')
             left join media_item sh on sh.server_id = mi.server_id and sh.key = mi.parent_key
           where not exists (select 1 from play p where p.server_id = $1 and p.item_key = mi.key and p.account = $3 and p.complete)
           on conflict do nothing`,
          [row.id, u.id, u.plexId, u.username, keys, keys.map((k) => seen.get(k) ?? null)]);
        const gone = await db.query(
          `delete from play_event e using media_item mi where e.server_id = $1 and e.session = 'manual:' || $2 || ':' || e.item_key
             and mi.server_id = e.server_id and mi.key = e.item_key and mi.section_key = any($3) and not (e.item_key = any($4))`,
          [row.id, u.id, read, keys]);
        changed ||= Boolean(added.rowCount || gone.rowCount);
      } catch (err) {
        if (err instanceof HttpError && err.status === 401) invalidateServerToken(token, f);
        if (!(err instanceof HttpError) && !(err instanceof TypeError)) throw err;
        failed = { server: row.name, err }; // the other servers still get read
      }
    }
    if (!failed) {
      if (u.ratingsIn) await applyPlexRatings(db, u.id, rated, since); // only after every server was read, so a server that's away clears nothing
      await resolve(db, `plex-watched:${u.id}`);
    }
    else {
      const { server, err } = failed;
      await raise(db, { kind: 'watchlist', title: `Can’t read what ${u.username} watched on ${server}`, detail: err instanceof TypeError ? `It couldn’t be reached (${err.message}). MUSE tries again in 30 minutes.` : `${err.message}. Signing in with Plex again usually fixes this.`, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `plex-watched:${u.id}` });
    }
  }
  if (changed) await refreshPlays(db);
}
