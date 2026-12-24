// Marking things watched or unwatched in MUSE. MUSE keeps the state itself (watch_state, see watch-state.ts) and a
// finished play (so rings, history and stats show it); nobody needs a Plex or Jellyfin account. For people who linked
// one, it is a sync peer: marks go to their own account there, and what they mark or watch there comes in.
import { explainFailure } from './explain.ts';
import { createHash } from 'node:crypto';
import { HttpError, plexResources, type Fetch, type JellyfinServer, type PlexResource } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { userPlexToken } from './identity.ts';
import { withinAllowed } from './library.ts';
import { enqueue, raise, resolve, type HandlerMeta, type HandlerResult } from './jobs.ts';
import { refreshPlays } from './plays.ts';
import { applyPlexRatings } from './ratings.ts';
import { connect, withPlex, type ServerRow } from './routes-mediaserver.ts';
import { markPeerSeen, setWatched, unmarkPeerGone, type WatchTarget } from './watch-state.ts';
import { scopeFor } from './access.ts';

type Item = {
  serverId: string; serverKind: 'plex' | 'jellyfin' | 'emby'; key: string; parentKey: string | null;
  type: 'movie' | 'episode'; title: string; showTitle: string | null; season: number | null; episode: number | null;
  workId: string; unitId: string | null;
};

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

/** What Plex, Jellyfin, or Emby has of a title (or one season, or one episode of it), matched to MUSE. */
async function serverItems(db: pg.Pool, workId: string, o: { season?: number; unitId?: string; kinds: ('plex' | 'jellyfin' | 'emby')[] }) {
  if (!o.kinds.length) return [];
  return (await db.query<Item>(
    `select mi.server_id as "serverId", s.kind as "serverKind", mi.key, mi.parent_key as "parentKey", mi.type, mi.title, sh.title as "showTitle", mi.season, mi.episode, coalesce(mi.work_id, $1) as "workId", mi.unit_id as "unitId"
     from media_item mi join media_server s on s.id = mi.server_id and s.kind = any ($4::text[])
       left join media_item sh on sh.server_id = mi.server_id and sh.key = mi.parent_key
     where mi.work_id = $1 and mi.type in ('movie', 'episode')
       and ($2::int is null or mi.season = $2) and ($3::uuid is null or mi.unit_id = $3)`,
    [workId, o.season ?? null, o.unitId ?? null, o.kinds],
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

type Linked = { plexId: string | null; jellyfinId: string | null };
type Selection = { season?: number; unitId?: string };

const linkedAccounts = async (db: pg.Pool, userId: string) => {
  const { rows: [u] } = await db.query<Linked>(`select plex_id as "plexId", jellyfin_id as "jellyfinId" from app_user where id = $1`, [userId]);
  const kinds: ('plex' | 'jellyfin' | 'emby')[] = [];
  if (u?.plexId) kinds.push('plex');
  if (u?.jellyfinId) kinds.push('jellyfin', 'emby');
  return { u: u ?? { plexId: null, jellyfinId: null }, kinds };
};

/**
 * Tells the person's own Plex and Jellyfin/Emby accounts that these items are watched or not. `notes` say, in words for
 * the person, what a server did not take; a server being away is a note, not an error.
 */
async function pushToPeers(db: pg.Pool, f: Fetch | undefined, userId: string, u: Linked, workId: string, sel: Selection, watched: boolean, items: Item[]) {
  const plexList = items.filter((it) => it.serverKind === 'plex');
  const jfList = items.filter((it) => it.serverKind === 'jellyfin' || it.serverKind === 'emby');
  let onPlex = false;
  let onJellyfin = false;
  let failed = false; // a server was away or refused: worth trying again, unlike "sign in with Plex first"
  const notes: string[] = [];
  /** A whole show is marked as the show, not episode by episode. */
  const split = async (serverId: string, list: Item[]) => {
    const wholeShow = sel.season === undefined && sel.unitId === undefined && list.every((it) => it.type === 'episode');
    const showKeys = wholeShow
      ? (await db.query<{ key: string }>(`select key from media_item where server_id = $1 and work_id = $2 and type = 'show'`, [serverId, workId])).rows.map((r) => r.key)
      : [];
    const showKeySet = new Set(showKeys);
    return { showKeys, remaining: showKeySet.size ? list.filter((it) => !it.parentKey || !showKeySet.has(it.parentKey)) : list };
  };

  if (plexList.length) {
    const token = await userPlexToken(db, userId);
    if (!token) {
      notes.push('Sign in with Plex once so MUSE can mark this on your Plex account too.');
    } else {
      let plexOk = 0;
      for (const [serverId, list] of Map.groupBy(plexList, (it) => it.serverId)) {
        const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [serverId]);
        if (!row) continue;
        try {
          const access = await serverToken(token, row.settings.machineId, f);
          if (!access) {
            notes.push(`${row.name} isn’t shared with your Plex account.`);
            continue;
          }
          const { showKeys, remaining } = await split(serverId, list);
          await withPlex(db, { ...row, settings: { ...row.settings, token: access } }, f, async (plex) => {
            for (const key of showKeys) await plex.setWatched(key, watched);
            for (const it of remaining) await plex.setWatched(it.key, watched);
          });
          plexOk++;
        } catch (e) {
          if (e instanceof HttpError && e.status === 401) invalidateServerToken(token, f);
          if (!peerFailed(e)) throw e;
          failed = true;
          notes.push(`Marked in MUSE, but Plex didn’t take it: ${e.message}`);
        }
      }
      onPlex = plexOk > 0;
    }
  }

  if (jfList.length && u.jellyfinId) {
    const grouped = Map.groupBy(jfList, (it) => it.serverId);
    let jfOk = 0;
    for (const [serverId, list] of grouped) {
      const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [serverId]);
      if (!row) continue;
      try {
        const jf = connect(row, f) as JellyfinServer;
        const { showKeys, remaining } = await split(serverId, list);
        for (const key of showKeys) await jf.markPlayed(u.jellyfinId, key, watched);
        for (const it of remaining) await jf.markPlayed(u.jellyfinId, it.key, watched);
        jfOk++;
      } catch (e) {
        if (e instanceof HttpError && e.status === 404 && grouped.size > 1) continue; // user may belong to another JF/Emby server
        if (!peerFailed(e)) throw e;
        failed = true;
        notes.push(`Marked in MUSE, but ${row.name} didn’t take it: ${e.message}`);
      }
    }
    onJellyfin = jfOk > 0;
  }
  return { onPlex, onJellyfin, hasJellyfin: jfList.length > 0, notes, failed };
}

/**
 * Tells the person's Plex and Jellyfin/Emby accounts what MUSE now holds for a film, a show, a season or an episode:
 * watched or not, as it is when the job runs (not when it was queued, so a mark changed back in between is not undone).
 * Queued when something is finished in MUSE, and when Mark watched or unwatched did not reach a server. A server that
 * is away fails the job, which the queue then tries again a few times, further apart (about a quarter of an hour in
 * all); after that it is tried hourly until a day has passed since the mark, and then given up as failed. While it
 * waits, the watched sync leaves that title's marks alone (see syncPlexWatched).
 */
/** A server that answered with an error, could not be reached, or did not answer in time: worth another try. */
const peerFailed = (e: unknown): e is Error => e instanceof HttpError || e instanceof TypeError || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'));
export const PUSH_GIVE_UP_MS = 24 * 3_600_000;
export async function pushWatchedJob(db: pg.Pool, f: Fetch | undefined, payload: Record<string, unknown> | undefined, meta?: HandlerMeta): Promise<HandlerResult> {
  const { userId, workId, unitId, season, since } = (payload ?? {}) as { userId?: string; workId?: string; unitId?: string | null; season?: number; since?: number };
  if (!userId || !workId) return;
  const { u, kinds } = await linkedAccounts(db, userId);
  const sel: Selection = { ...(unitId ? { unitId } : {}), ...(season !== undefined && season !== null ? { season } : {}) };
  const items = await serverItems(db, workId, { ...sel, kinds });
  if (!items.length) return;
  const { rows } = await db.query<{ id: string; watched: boolean }>(
    `select item_id as id, watched from watch_state where user_id = $1 and item_id = any ($2::uuid[])`, [userId, items.map((it) => it.unitId ?? it.workId)]);
  const state = new Map(rows.map((r) => [r.id, r.watched]));
  // Only what MUSE holds a state for; an episode it has never heard about is left as the server has it.
  const parts = [true, false].map((watched) => ({ watched, list: items.filter((it) => state.get(it.unitId ?? it.workId) === watched) })).filter((p) => p.list.length);
  let failed = false;
  for (const p of parts) {
    // Marked as a whole show only when every episode is in this part; otherwise episode by episode, so nothing MUSE
    // holds no state for is touched (a selection with a unit never marks the whole show).
    const out = await pushToPeers(db, f, userId, u, workId, p.list.length === items.length ? sel : { unitId: 'each' }, p.watched, p.list);
    if (out.notes.length) console.warn(`push-watched for ${userId}: ${out.notes.join(' ')}`);
    failed ||= out.failed;
  }
  if (!failed) return;
  const lastTry = meta && meta.attempts >= meta.maxAttempts;
  if (lastTry && since && Date.now() - since < PUSH_GIVE_UP_MS) return { rescheduleAfterMs: 3_600_000 };
  throw new Error('A media server did not take the watched state; it will be tried again');
}

/**
 * A finished play with no time watched for things marked that no media server has (so rings, history and stats show
 * them without adding watch time), under the person's own MUSE account; unwatched takes those marks back.
 */
async function markNative(db: pg.Pool, me: { id: string; username: string }, targets: WatchTarget[], watched: boolean) {
  if (!targets.length) return;
  const args = [me.id, targets.map((t) => t.workId), targets.map((t) => t.unitId)];
  if (!watched) {
    await db.query(
      `delete from play_event e using unnest($2::uuid[], $3::uuid[]) as t(work_id, unit_id)
        where e.server_id is null and e.session = 'manual:' || $1::text || ':' || coalesce(t.unit_id, t.work_id)::text`, args);
    return;
  }
  await db.query(
    `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, source)
     select null, 'manual:' || $1::text || ':' || coalesce(t.unit_id, t.work_id)::text, coalesce(t.unit_id, t.work_id)::text, 'muse:' || $1::text, $4,
       case when t.unit_id is null then 'movie' else 'episode' end, coalesce(un.title, w.title), case when t.unit_id is not null then w.title end,
       (un.numbering->'aired'->>'season')::int, (un.numbering->'aired'->>'episode')::int, t.work_id, t.unit_id, 'stopped', 'plex_history'
     from unnest($2::uuid[], $3::uuid[]) as t(work_id, unit_id) join work w on w.id = t.work_id left join unit un on un.id = t.unit_id
     where not exists (select 1 from play_event e where e.server_id is null and e.session = 'manual:' || $1::text || ':' || coalesce(t.unit_id, t.work_id)::text)`,
    [...args, me.username]);
}

export function watchedRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  /**
   * Mark a title watched or unwatched for yourself: all of it, one season, or one episode. MUSE keeps the state itself,
   * so this needs no Plex or Jellyfin account; with one linked, the mark goes there too. Your real viewing history
   * stays either way.
   */
  app.put<{ Params: { id: string }; Body: { watched: boolean; season?: number; unitId?: string } }>('/api/works/:id/watched', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['watched'], additionalProperties: false, properties: { watched: { type: 'boolean' }, season: { type: 'integer', minimum: 0 }, unitId: { type: 'string', format: 'uuid' } } },
    },
  }, async (req, reply) => {
    const me = req.user;
    if (!me) return reply.code(401).send({ error: 'Sign in first' });
    const { watched } = req.body;
    const sel: Selection = { season: req.body.season, unitId: req.body.unitId };
    const { u, kinds } = await linkedAccounts(db, me.id);
    // Only titles this person may see (their rating cap), as everywhere else.
    const { rowCount: visible } = await db.query(`select 1 from work w where w.id = $1 and ${withinAllowed('$2')}`, [req.params.id, scopeFor(me)]);
    if (!visible) return reply.code(404).send({ error: 'There’s nothing here to mark yet.' });
    const targets = await setWatched(db, me.id, req.params.id, sel, watched);
    const items = await serverItems(db, req.params.id, { ...sel, kinds });
    if (!targets.length && !items.length) return reply.code(404).send({ error: 'There’s nothing here to mark yet.' });

    // In MUSE: a finished play with no time watched (so it counts as seen without adding to watch-time stats).
    const session = (it: Item) => `manual:${me.id}:${it.key}`;
    const accountFor = (it: Item) => (it.serverKind === 'plex' ? u.plexId! : u.jellyfinId!);
    for (const it of items) {
      if (watched) {
        await db.query(
          `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, source)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'stopped', 'plex_history') on conflict do nothing`,
          [it.serverId, session(it), it.key, accountFor(it), me.username, it.type, it.title, it.showTitle, it.season, it.episode, it.workId, it.unitId]);
      } else {
        await db.query(`delete from play_event where server_id = $1 and session = $2`, [it.serverId, session(it)]);
      }
    }
    // What no linked server has is marked under their MUSE account instead.
    const onServer = new Set(items.map((it) => it.unitId ?? it.workId));
    await markNative(db, me, targets.filter((t) => !onServer.has(t.unitId ?? t.workId)), watched);
    await refreshPlays(db);

    const { onPlex, onJellyfin, hasJellyfin, notes, failed } = await pushToPeers(db, f, me.id, u, req.params.id, sel, watched, items);
    // A server that was away hears of it later: the job sends whatever the state is by then.
    if (failed) {
      const part = sel.unitId ?? (sel.season !== undefined ? `s${sel.season}` : 'all');
      await enqueue(db, 'push-watched', { userId: me.id, workId: req.params.id, since: Date.now(), ...(sel.unitId ? { unitId: sel.unitId } : {}), ...(sel.season !== undefined ? { season: sel.season } : {}) },
        { dedupeKey: `push-watched:${me.id}:${req.params.id}:${part}`, runAfter: new Date(Date.now() + 60_000) });
      notes.push('MUSE will try again shortly.');
    }

    if (!watched && (onPlex || onJellyfin)) {
      const accounts = [u.plexId, u.jellyfinId].filter((a): a is string => Boolean(a));
      const { rows: [k] } = await db.query<{ n: number }>(
        `select count(distinct (server_id, item_key))::int as n from play_history where account = any($1::text[]) and complete and (server_id, item_key) in (select * from unnest($2::uuid[], $3::text[]))`,
        [accounts, items.map((it) => it.serverId), items.map((it) => it.key)],
      );
      if (k!.n) notes.push('Marked unwatched. The times you really watched it stay in your history.');
    }
    return {
      marked: targets.length || items.length,
      onPlex,
      ...(hasJellyfin ? { onJellyfin } : {}),
      ...(notes.length ? { note: notes.join(' ') } : {}),
    };
  });
}

/**
 * Bring in what each person has watched on Plex (marked there, or watched before MUSE was listening), as their own
 * account sees it. A mark is the same play Mark watched adds; marks for things Plex now says are unwatched go.
 * Real plays are never touched. Their ratings come in the same way (see applyPlexRatings).
 * ponytail: reads every watched and every rated item each run; Plex has no "changed since" for either.
 */
export async function syncPlexWatched(db: pg.Pool, f?: Fetch, onlyUserId?: string, opts: { jellyfinOnly?: boolean } = {}) {
  let changed = false;
  const takenBack: (WatchTarget & { userId: string; readAt: Date })[] = []; // marks Plex or Jellyfin no longer has
  const plexUnratedByUser = new Map<string, { serverId: string; key: string }[]>();
  if (!opts.jellyfinOnly) {
    const { rows: people } = await db.query<{ id: string; username: string; plexId: string; ratingsIn: boolean }>(
      `select u.id, u.username, u.plex_id as "plexId", u.plex_ratings_in as "ratingsIn" from app_user u join identity i on i.user_id = u.id and i.provider = 'plex' and i.token is not null
       where u.plex_id is not null and ($1::uuid is null or u.id = $1)`, [onlyUserId ?? null]);
    const { rows: servers } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind = 'plex'`);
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
               -- Already watched in MUSE (played here and told to the server): no second finished play.
               and not exists (select 1 from watch_state ws where ws.user_id = ($2::text)::uuid and ws.item_id = coalesce(mi.unit_id, mi.work_id) and ws.watched)
               -- Nor while a mark of theirs is still on its way to this server: its old state is not a new play.
               and not exists (select 1 from job j where j.kind = 'push-watched' and j.status in ('queued', 'running')
                                and j.payload->>'userId' = $2 and j.payload->>'workId' = mi.work_id::text)
             on conflict do nothing`,
            [row.id, u.id, u.plexId, u.username, keys, keys.map((k) => seen.get(k) ?? null)]);
          const gone = await db.query(
            `delete from play_event e using media_item mi where e.server_id = $1 and e.session = 'manual:' || $2 || ':' || e.item_key
               and mi.server_id = e.server_id and mi.key = e.item_key and mi.section_key = any($3) and not (e.item_key = any($4))
               -- A mark of theirs that is still on its way to this server (it was away) is not one the server took back.
               and not exists (select 1 from job j where j.kind = 'push-watched' and j.status in ('queued', 'running')
                                and j.payload->>'userId' = $2 and j.payload->>'workId' = mi.work_id::text)
             returning mi.work_id as "workId", mi.unit_id as "unitId"`,
            [row.id, u.id, read, keys]);
          await markPeerSeen(db, u.id, row.id, keys, keys.map((k) => seen.get(k) ?? null));
          for (const g of gone.rows) if (g.workId) takenBack.push({ userId: u.id, readAt: since, ...g });
          changed ||= Boolean(added.rowCount || gone.rowCount);
        } catch (err) {
          if (err instanceof HttpError && err.status === 401) invalidateServerToken(token, f);
          if (!(err instanceof HttpError) && !(err instanceof TypeError)) throw err;
          failed = { server: row.name, err }; // the other servers still get read
        }
      }
      if (!failed) {
        if (u.ratingsIn) {
          await applyPlexRatings(db, u.id, rated, since); // only after every server was read, so a server that's away clears nothing
          plexUnratedByUser.set(u.id, rated.filter((r) => r.rating === undefined).map((r) => ({ serverId: r.serverId, key: r.key })));
        }
        await resolve(db, `plex-watched:${u.id}`);
      } else {
        const { server, err } = failed;
        await raise(db, { kind: 'watchlist', title: `Can’t read what ${u.username} watched on ${server}`, cause: err, detail: `${explainFailure(err, 'plex-user', server)}${err instanceof TypeError ? ' MUSE tries again in 30 minutes.' : ''}`, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `plex-watched:${u.id}` });
      }
    }
  }

  // Jellyfin & Emby two-way watched state sync (uses server admin API key / credentials, no per-user token required).
  const { rows: jfServers } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind in ('jellyfin', 'emby')`);
  if (jfServers.length) {
    const { rows: jfPeople } = await db.query<{ id: string; username: string; jellyfinId: string; ratingsIn: boolean }>(
      `select id, username, jellyfin_id as "jellyfinId", plex_ratings_in as "ratingsIn" from app_user where jellyfin_id is not null and ($1::uuid is null or id = $1)`,
      [onlyUserId ?? null],
    );
    for (const u of jfPeople) {
      let failed: { server: string; kind: string; err: Error } | undefined;
      for (const row of jfServers) {
        try {
          const jf = connect(row, f) as JellyfinServer;
          const since = new Date();
          const seen = new Map<string, number | null>();
          for (let start = 0; ; ) {
            const page = await jf.items({ userId: u.jellyfinId, includeItemTypes: ['Movie', 'Episode'], isPlayed: true, startIndex: start, limit: 500 });
            for (const it of page.items) {
              if (it.played === false) continue;
              const parsed = it.lastPlayedAt ? Date.parse(it.lastPlayedAt) : NaN;
              seen.set(it.id, Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null);
            }
            start += page.items.length;
            if (page.items.length === 0 || (page.total > 0 && start >= page.total)) break;
          }
          const keys = [...seen.keys()];
          const added = await db.query(
            `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, source, at)
             select mi.server_id, 'manual:' || $2 || ':' || mi.key, mi.key, $3, $4, mi.type, mi.title, sh.title, mi.season, mi.episode, mi.work_id, mi.unit_id, 'stopped', 'plex_history',
               coalesce(to_timestamp(x.at), now())
             from unnest($5::text[], $6::float8[]) as x(key, at) join media_item mi on mi.server_id = $1 and mi.key = x.key and mi.type in ('movie', 'episode')
               left join media_item sh on sh.server_id = mi.server_id and sh.key = mi.parent_key
             where not exists (select 1 from play p where p.server_id = $1 and p.item_key = mi.key and p.account = $3 and p.complete)
               -- Already watched in MUSE (played here and told to the server): no second finished play.
               and not exists (select 1 from watch_state ws where ws.user_id = ($2::text)::uuid and ws.item_id = coalesce(mi.unit_id, mi.work_id) and ws.watched)
               -- Nor while a mark of theirs is still on its way to this server: its old state is not a new play.
               and not exists (select 1 from job j where j.kind = 'push-watched' and j.status in ('queued', 'running')
                                and j.payload->>'userId' = $2 and j.payload->>'workId' = mi.work_id::text)
             on conflict do nothing`,
            [row.id, u.id, u.jellyfinId, u.username, keys, keys.map((k) => seen.get(k) ?? null)],
          );
          const gone = await db.query(
            `delete from play_event e using media_item mi where e.server_id = $1 and e.session = 'manual:' || $2 || ':' || e.item_key
               and mi.server_id = e.server_id and mi.key = e.item_key and mi.type in ('movie', 'episode') and not (e.item_key = any($3))
               -- A mark of theirs that is still on its way to this server (it was away) is not one the server took back.
               and not exists (select 1 from job j where j.kind = 'push-watched' and j.status in ('queued', 'running')
                                and j.payload->>'userId' = $2 and j.payload->>'workId' = mi.work_id::text)
             returning mi.work_id as "workId", mi.unit_id as "unitId"`,
            [row.id, u.id, keys],
          );
          await markPeerSeen(db, u.id, row.id, keys, keys.map((k) => seen.get(k) ?? null));
          for (const g of gone.rows) if (g.workId) takenBack.push({ userId: u.id, readAt: since, ...g });
          changed ||= Boolean(added.rowCount || gone.rowCount);

          // Inbound Jellyfin/Emby Favorites sync when the user opted into bringing server ratings into MUSE:
          // seeds a 9/10 rating for favorited movies/shows that do not yet have an active rating in MUSE
          // (re-checking plex_ratings_in atomically, respecting concurrent clears via jfSince, and skipping titles
          // explicitly returned unrated by Plex in the same run to prevent cross-server ping-pong).
          if (u.ratingsIn) {
            const jfSince = (await db.query<{ now: Date }>(`select now()`)).rows[0]!.now;
            const favKeys: string[] = [];
            for (let start = 0; ; ) {
              const page = await jf.items({ userId: u.jellyfinId, includeItemTypes: ['Movie', 'Series'], isFavorite: true, startIndex: start, limit: 500 });
              for (const it of page.items) {
                if (it.isFavorite === false) continue;
                favKeys.push(it.id);
              }
              start += page.items.length;
              if (page.items.length === 0 || (page.total > 0 && start >= page.total)) break;
            }
            if (favKeys.length) {
              const plexUnrated = plexUnratedByUser.get(u.id) ?? [];
              await db.query(
                `with plex_unrated as (
                   select mi.work_id
                   from unnest($5::uuid[], $6::text[]) as x(server_id, key)
                     join media_item mi on mi.server_id = x.server_id and mi.key = x.key and mi.work_id is not null
                 )
                 insert into user_rating (user_id, work_id, rating)
                 select distinct $1::uuid, mi.work_id, 9
                 from media_item mi
                 where mi.server_id = $2 and mi.key = any ($3::text[]) and mi.type in ('movie', 'show') and mi.work_id is not null
                   and exists (select 1 from app_user where id = $1::uuid and plex_ratings_in)
                   and mi.work_id not in (select work_id from plex_unrated)
                 on conflict (user_id, work_id) do update
                   set rating = 9, rated_at = now()
                   where user_rating.rating is null and user_rating.rated_at < $4`,
                [
                  u.id,
                  row.id,
                  favKeys,
                  jfSince,
                  plexUnrated.map((x) => x.serverId),
                  plexUnrated.map((x) => x.key),
                ],
              );
            }
          }
        } catch (err) {
          // On multi-JF/Emby installs, a 404/400 for a user UUID simply means that account lives on another server.
          if (err instanceof HttpError && (err.status === 404 || err.status === 400) && jfServers.length > 1) continue;
          if (!(err instanceof HttpError) && !(err instanceof TypeError)) throw err;
          failed = { server: row.name, kind: row.kind, err };
        }
      }
      if (!failed) await resolve(db, `jf-watched:${u.id}`);
      else {
        const { server, kind, err } = failed;
        await raise(db, { kind: 'watchlist', title: `Can’t read what ${u.username} watched on ${server}`, cause: err, detail: `${explainFailure(err, kind, server)}${err instanceof TypeError ? ' MUSE tries again in 30 minutes.' : ''}`, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `jf-watched:${u.id}` });
      }
    }
  }
  if (changed) await refreshPlays(db);
  await unmarkPeerGone(db, takenBack);
}

/** Alias reflecting multi-server (Plex, Jellyfin & Emby) watched-state sync. */
export const syncMediaServerWatched = syncPlexWatched;
