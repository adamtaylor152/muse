// Lists: MUSE's own (charts and copies of public Trakt and TMDB lists, from the aggregator) and each person's own Trakt
// lists (ids me-…). Subscribing shows a list on Home, puts its titles on the watchlist, or adds or asks for them, with a
// preview first. Titles a list added and someone then removed are excluded, so no list adds them again.
import type { Aggregator } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { can, USER_COLS, type User } from './auth.ts';
import { dropCollections, syncCollections } from './collections.ts';
import { enqueue } from './jobs.ts';
import { createRequest } from './routes-people.ts';
import { traktList, TraktError, type ListTitle, type TraktClient } from './trakt.ts';

type Fetch = typeof fetch;
/** `capped` keeps the titles someone with a rating cap may see (see app.ts). */
export type Ctx = { db: pg.Pool; tmdb?: Tmdb; agg?: Aggregator; fetch?: Fetch; t: TraktClient; capped?: <T extends { id: number }>(rows: T[], cap: string, kindOf: (r: T) => string | undefined, limit?: number) => Promise<T[]> };
export type List = { id: string; source: string; title: string; description: string; url?: string | null; owner?: string | null; count: number; builtAt: string; items: ListTitle[] };
export type Mode = 'shelf' | 'watchlist' | 'add';
export type Options = { types?: ('movie' | 'tv')[]; minRating?: number; yearFrom?: number; yearTo?: number; perSync?: number; onLeave?: 'keep' | 'unmonitor'; plexCollection?: boolean };
type Sub = { id: string; user_id: string; list_id: string; title: string; mode: Mode; options: Options };
export type Result = { added: number; requested: number; watchlisted: number; owned: number; excluded: number; filtered: number; waiting: number; refused: number; left: number; error?: string; plex?: string };

const ID = '^(muse|trakt|tmdb)-[a-z0-9-]{1,40}$|^me-(watchlist|recs-movie|recs-tv|list-[0-9]{1,12})$';
const unavailable = 'Lists come from the MUSE aggregator, and this install doesn’t use it';
const PER_SYNC = 25;

/** A whole list: from the aggregator, or (me-…) from this person's Trakt. */
export async function getList(ctx: Ctx, userId: string | undefined, id: string): Promise<List> {
  if (id.startsWith('me-')) {
    if (!userId) throw new TraktError('Sign in first', 401);
    return traktList(ctx.db, ctx.t, ctx.tmdb, userId, id) as Promise<List>;
  }
  if (!ctx.agg) throw new TraktError(unavailable, 503);
  return ctx.agg.json<List>(`/v1/lists/${id}`).catch((e: { statusCode?: number }) => {
    throw new TraktError(e.statusCode === 404 ? 'No such list' : 'Lists aren’t available right now', e.statusCode === 404 ? 404 : 502);
  });
}

const yearOf = (t: ListTitle) => Number(String(t.release_date ?? t.first_air_date ?? '').slice(0, 4)) || undefined;
/** Whether a title passes a subscription's filters. A title without a year or rating isn't held back by them. */
export function matches(t: ListTitle, o: Options) {
  const y = yearOf(t);
  const r = typeof t.vote_average === 'number' ? t.vote_average : undefined;
  return (!o.types?.length || o.types.includes(t.media_type))
    && (o.minRating === undefined || r === undefined || r >= o.minRating)
    && (o.yearFrom === undefined || y === undefined || y >= o.yearFrom)
    && (o.yearTo === undefined || y === undefined || y <= o.yearTo);
}

/** Which of these titles are in the library, excluded, or on this person's watchlist (keys `movie:550`). */
async function standing(db: pg.Pool, userId: string, items: ListTitle[]) {
  const keys = items.map((i) => `${i.media_type}:${i.id}`);
  const q = async (sql: string) => new Set((await db.query<{ k: string }>(sql, [keys, userId])).rows.map((r) => r.k));
  const [owned, excluded, watchlisted] = await Promise.all([
    q(`select e.namespace || ':' || e.value as k from external_id e join work w on w.id = e.work_id
       where e.provider = 'tmdb' and e.status = 'current' and w.added_at is not null and e.namespace || ':' || e.value = any($1) and $2::uuid is not null`),
    q(`select type || ':' || tmdb_id as k from list_exclusion where type || ':' || tmdb_id = any($1) and $2::uuid is not null`),
    q(`select type || ':' || tmdb_id as k from watchlist_item where user_id = $2 and removed_at is null and type || ':' || tmdb_id = any($1)`),
  ]);
  return { owned, excluded, watchlisted };
}

/** What subscribing would do now, before anything happens. */
export async function preview(ctx: Ctx, userId: string, list: List, mode: Mode, o: Options) {
  const s = await standing(ctx.db, userId, list.items);
  const k = (i: ListTitle) => `${i.media_type}:${i.id}`;
  const matching = list.items.filter((i) => matches(i, o));
  const todo = mode === 'shelf' ? [] : matching.filter((i) => !s.excluded.has(k(i)) && (mode === 'add' ? !s.owned.has(k(i)) : !s.watchlisted.has(k(i))));
  const perSync = o.perSync ?? PER_SYNC;
  return {
    total: list.items.length,
    matching: matching.length,
    owned: matching.filter((i) => s.owned.has(k(i))).length,
    excluded: matching.filter((i) => s.excluded.has(k(i))).length,
    onWatchlist: matching.filter((i) => s.watchlisted.has(k(i))).length,
    toAct: todo.length,
    firstSync: Math.min(todo.length, perSync),
    perSync,
    sample: todo.slice(0, 12),
  };
}

/**
 * Brings one subscription up to date: new titles on the list (that pass its filters and aren't excluded) go on the
 * watchlist or are added or asked for, as this person, with their permissions and quota, at most `perSync` a time.
 * Titles that left the list are marked, and with `onLeave: unmonitor` stop being searched for.
 */
export async function syncSubscription(ctx: Ctx, subId: string): Promise<Result | undefined> {
  const { db } = ctx;
  const sub = (await db.query<Sub>(`select id, user_id, list_id, title, mode, options from list_subscription where id = $1`, [subId])).rows[0];
  if (!sub) return undefined;
  const r: Result = { added: 0, requested: 0, watchlisted: 0, owned: 0, excluded: 0, filtered: 0, waiting: 0, refused: 0, left: 0 };
  try {
    const list = await getList(ctx, sub.user_id, sub.list_id);
    const user = (await db.query<User>(`select ${USER_COLS} from app_user where id = $1`, [sub.user_id])).rows[0];
    const done = new Map((await db.query<{ k: string; left_at: Date | null }>(`select type || ':' || tmdb_id as k, left_at from list_subscription_item where subscription_id = $1`, [sub.id])).rows.map((x) => [x.k, x.left_at]));
    const k = (i: { media_type: string; id: number }) => `${i.media_type}:${i.id}`;
    const onList = new Set(list.items.map(k));

    // Titles that left the list, and ones that came back.
    const gone = [...done].filter(([key, left]) => !left && !onList.has(key)).map(([key]) => key);
    const back = [...done].filter(([key, left]) => left && onList.has(key)).map(([key]) => key);
    if (gone.length) {
      await db.query(`update list_subscription_item set left_at = now() where subscription_id = $1 and type || ':' || tmdb_id = any($2)`, [sub.id, gone]);
      r.left = gone.length;
      if (sub.options.onLeave === 'unmonitor') {
        // Stop searching for what it added, unless another list that still has the title wants it.
        await db.query(
          `update work w set monitored = false from external_id e
           where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current' and e.namespace || ':' || e.value = any($1)
             and exists (select 1 from list_subscription_item i where i.subscription_id = $2 and i.type = e.namespace and i.tmdb_id::text = e.value and i.acted in ('added', 'requested'))
             and not exists (select 1 from list_subscription_item i where i.subscription_id <> $2 and i.type = e.namespace and i.tmdb_id::text = e.value and i.left_at is null and i.acted in ('added', 'requested'))`,
          [gone, sub.id],
        );
      }
    }
    if (back.length) await db.query(`update list_subscription_item set left_at = null where subscription_id = $1 and type || ':' || tmdb_id = any($2)`, [sub.id, back]);

    if (sub.mode !== 'shelf' && user) {
      const s = await standing(db, sub.user_id, list.items);
      const record = (i: ListTitle, acted: string) => db.query(
        `insert into list_subscription_item (subscription_id, type, tmdb_id, acted) values ($1, $2, $3, $4) on conflict (subscription_id, type, tmdb_id) do update set acted = $4, left_at = null`,
        [sub.id, i.media_type, i.id, acted]);
      let budget = sub.options.perSync ?? PER_SYNC;
      for (const i of list.items) {
        if (done.has(k(i))) continue;
        if (!matches(i, sub.options)) { r.filtered++; continue; }
        if (s.excluded.has(k(i))) { r.excluded++; continue; }
        if (sub.mode === 'watchlist') {
          if (s.watchlisted.has(k(i))) { await record(i, 'watchlisted'); continue; }
          if (budget-- <= 0) { r.waiting++; continue; }
          await db.query(`insert into watchlist_item (user_id, type, tmdb_id, title, year, source) values ($1, $2, $3, $4, $5, 'list') on conflict do nothing`,
            [sub.user_id, i.media_type, i.id, String(i.title ?? i.name ?? 'Untitled'), yearOf(i) ?? null]);
          await record(i, 'watchlisted');
          r.watchlisted++;
          continue;
        }
        if (s.owned.has(k(i))) { await record(i, 'owned'); r.owned++; continue; }
        if (budget <= 0) { r.waiting++; continue; }
        budget--;
        const res = await createRequest(db, ctx.tmdb, ctx.fetch, user, { type: i.media_type, tmdbId: i.id, note: `From the list “${list.title}”` }).catch(() => ({ code: 500, body: undefined }));
        if (res.code === 201) {
          const approved = (res.body as { status?: string } | undefined)?.status === 'approved';
          await record(i, approved ? 'added' : 'requested');
          if (approved) r.added++; else r.requested++;
        } else if (res.code === 409) {
          await record(i, 'requested'); // someone asked for it already
          r.requested++;
        } else if (res.code === 403) {
          await record(i, 'refused'); // above their rating cap, or they can't ask for this kind: not tried again
          r.refused++;
        } else if (res.code === 429) {
          r.waiting++; // quota full: tried again next sync
          budget = 0;
        } else r.waiting++; // TMDB or the aggregator away: next sync
      }
    }
    // Kept as a collection on Plex (admins turn it on); turned off, MUSE deletes the collections it made.
    r.plex = await syncCollections(db, ctx.fetch, sub, sub.options.plexCollection ? list.items.filter((i) => matches(i, sub.options)) : []);
  } catch (err) {
    r.error = (err as Error).message;
  }
  await db.query(`update list_subscription set synced_at = now(), result = $2 where id = $1`, [sub.id, JSON.stringify(r)]);
  return r;
}

/** Every subscription, one after another (scheduled, and after a list is subscribed to). */
export async function syncLists(ctx: Ctx) {
  for (const { id } of (await ctx.db.query<{ id: string }>(`select id from list_subscription where mode <> 'shelf' or options->>'plexCollection' = 'true' order by synced_at nulls first`)).rows) await syncSubscription(ctx, id);
}

const OPTIONS = {
  type: 'object', additionalProperties: false,
  properties: {
    types: { type: 'array', items: { enum: ['movie', 'tv'] }, maxItems: 2 },
    minRating: { type: 'number', minimum: 0, maximum: 10 },
    yearFrom: { type: 'integer', minimum: 1870, maximum: 2200 },
    yearTo: { type: 'integer', minimum: 1870, maximum: 2200 },
    perSync: { type: 'integer', minimum: 1, maximum: 200 },
    onLeave: { enum: ['keep', 'unmonitor'] },
    plexCollection: { type: 'boolean' },
  },
} as const;
const MODE = { enum: ['shelf', 'watchlist', 'add'] } as const;
const SUB_SELECT = `select id, list_id as "listId", title, mode, options, synced_at as "syncedAt", result, created_at as "createdAt",
  (select count(*)::int from list_subscription_item i where i.subscription_id = s.id and i.acted in ('added', 'requested', 'watchlisted') and i.left_at is null) as acted
  from list_subscription s`;

export function listsRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, agg } = ctx;
  const failed = (reply: FastifyReply, err: unknown) => {
    if (err instanceof TraktError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  };
  const idParam = { type: 'object', properties: { id: { type: 'string', pattern: ID } } } as const;

  // —— Browsing (MUSE's lists come from the aggregator; without one there are none) ——
  // Someone with a rating cap sees only the titles in each list rated within it.
  const forViewer = async (items: ListTitle[], cap: string | null | undefined, limit?: number) => (cap && ctx.capped ? ctx.capped(items, cap, (i) => i.media_type, limit) : items.slice(0, limit));
  app.get('/api/lists', async (req) => {
    const data = agg ? await agg.json<{ lists: { items?: ListTitle[] }[] }>('/v1/lists').catch(() => ({ lists: [] })) : { lists: [] };
    const cap = req.user?.ratingCap;
    return cap ? { lists: await Promise.all(data.lists.map(async (l) => (l.items ? { ...l, items: await forViewer(l.items, cap) } : l))) } : data;
  });
  app.get<{ Querystring: { q: string } }>('/api/lists/search', {
    schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', minLength: 2, maxLength: 100 } } } },
  }, async (req) => (agg ? agg.json<{ lists: unknown[] }>(`/v1/lists/search?q=${encodeURIComponent(req.query.q)}`).catch(() => ({ lists: [] })) : { lists: [] }));
  /** A pasted link (Trakt, TMDB or IMDb list) as a list ID, or why it can't be one. */
  app.get<{ Querystring: { url: string } }>('/api/lists/resolve', {
    schema: { querystring: { type: 'object', required: ['url'], properties: { url: { type: 'string', maxLength: 500 } } } },
  }, async (req, reply) => {
    if (/\bimdb\.com\//i.test(req.query.url)) return reply.code(404).send({ error: 'IMDb lists can’t be read yet: IMDb turns away servers. Uploading an IMDb export is coming.' });
    if (!agg) return reply.code(503).send({ error: unavailable });
    return agg.json<{ id: string }>(`/v1/lists/resolve?url=${encodeURIComponent(req.query.url)}`).catch((err: { statusCode?: number }) =>
      reply.code(err.statusCode === 404 ? 404 : 502).send({ error: err.statusCode === 404 ? 'That isn’t a list MUSE can read' : 'Lists aren’t available right now' }));
  });

  // —— Subscriptions (each person's own) ——
  /** Your subscriptions; with `items=1` each comes with its first 20 titles (for Home's shelves). */
  app.get<{ Querystring: { items?: string } }>('/api/lists/subscriptions', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const subs = (await db.query<{ listId: string }>(`${SUB_SELECT} where user_id = $1 order by created_at`, [req.user.id])).rows;
    if (req.query.items !== '1') return subs;
    const userId = req.user.id;
    const cap = req.user.ratingCap;
    return Promise.all(subs.map(async (s) => ({ ...s, items: await forViewer((await getList(ctx, userId, s.listId).catch(() => undefined))?.items ?? [], cap, 20) })));
  });
  /** What subscribing would do, before anything happens. */
  app.post<{ Body: { listId: string; mode: Mode; options?: Options } }>('/api/lists/subscriptions/preview', {
    schema: { body: { type: 'object', required: ['listId', 'mode'], additionalProperties: false, properties: { listId: { type: 'string', pattern: ID }, mode: MODE, options: OPTIONS } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    try {
      return await preview(ctx, req.user.id, await getList(ctx, req.user.id, req.body.listId), req.body.mode, req.body.options ?? {});
    } catch (e) { return failed(reply, e); }
  });
  app.post<{ Body: { listId: string; mode: Mode; options?: Options } }>('/api/lists/subscriptions', {
    schema: { body: { type: 'object', required: ['listId', 'mode'], additionalProperties: false, properties: { listId: { type: 'string', pattern: ID }, mode: MODE, options: OPTIONS } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    if (req.body.options?.plexCollection && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can keep a list as a Plex collection' });
    let list: List;
    try { list = await getList(ctx, req.user.id, req.body.listId); } catch (e) { return failed(reply, e); }
    const { rows: [s] } = await db.query<{ id: string }>(
      `insert into list_subscription (user_id, list_id, title, mode, options) values ($1, $2, $3, $4, $5)
       on conflict (user_id, list_id) do update set title = $3, mode = $4, options = $5 returning id`,
      [req.user.id, list.id, list.title, req.body.mode, JSON.stringify(req.body.options ?? {})]);
    if (req.body.mode !== 'shelf' || req.body.options?.plexCollection) await enqueue(db, 'sync-list', { id: s!.id }, { dedupeKey: `sync-list:${s!.id}` });
    return reply.code(201).send((await db.query(`${SUB_SELECT} where id = $1`, [s!.id])).rows[0]);
  });
  app.patch<{ Params: { id: string }; Body: { mode?: Mode; options?: Options } }>('/api/lists/subscriptions/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } }, body: { type: 'object', additionalProperties: false, properties: { mode: MODE, options: OPTIONS } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    if (req.body.options?.plexCollection && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can keep a list as a Plex collection' });
    const { rowCount } = await db.query(`update list_subscription set mode = coalesce($3, mode), options = coalesce($4, options) where id = $1 and user_id = $2`,
      [req.params.id, req.user.id, req.body.mode ?? null, req.body.options ? JSON.stringify(req.body.options) : null]);
    if (!rowCount) return reply.code(404).send({ error: 'No such subscription' });
    await enqueue(db, 'sync-list', { id: req.params.id }, { dedupeKey: `sync-list:${req.params.id}` });
    return (await db.query(`${SUB_SELECT} where id = $1`, [req.params.id])).rows[0];
  });
  /** Unsubscribes. What it added stays in the library; the Plex collections it made are deleted. */
  app.delete<{ Params: { id: string } }>('/api/lists/subscriptions/:id', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    if (!(await db.query(`select 1 from list_subscription where id = $1 and user_id = $2`, [req.params.id, req.user.id])).rowCount) return reply.code(404).send({ error: 'No such subscription' });
    const plex = await dropCollections(db, ctx.fetch, req.params.id);
    if (plex) return reply.code(502).send({ error: `Couldn’t delete the Plex collection, so you’re still subscribed. ${plex}` });
    await db.query(`delete from list_subscription where id = $1`, [req.params.id]);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>('/api/lists/subscriptions/:id/sync', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rowCount } = await db.query(`select 1 from list_subscription where id = $1 and user_id = $2`, [req.params.id, req.user.id]);
    if (!rowCount) return reply.code(404).send({ error: 'No such subscription' });
    return syncSubscription(ctx, req.params.id);
  });

  // —— Exclusions (the whole install's) ——
  app.get('/api/lists/exclusions', async () => (await db.query(`select type, tmdb_id as "tmdbId", title, reason, created_at as "createdAt" from list_exclusion order by created_at desc`)).rows);
  app.put<{ Params: { type: 'movie' | 'tv'; tmdbId: number }; Body: { title: string } }>('/api/lists/exclusions/:type/:tmdbId', {
    schema: { params: { type: 'object', properties: { type: { enum: ['movie', 'tv'] }, tmdbId: { type: 'integer', minimum: 1 } } }, body: { type: 'object', required: ['title'], additionalProperties: false, properties: { title: { type: 'string', minLength: 1, maxLength: 300 } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await db.query(`insert into list_exclusion (type, tmdb_id, title, reason) values ($1, $2, $3, $4) on conflict do nothing`, [req.params.type, req.params.tmdbId, req.body.title, `Excluded by ${req.user.username}`]);
    return reply.code(204).send();
  });
  app.delete<{ Params: { type: 'movie' | 'tv'; tmdbId: number } }>('/api/lists/exclusions/:type/:tmdbId', {
    schema: { params: { type: 'object', properties: { type: { enum: ['movie', 'tv'] }, tmdbId: { type: 'integer', minimum: 1 } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can lift an exclusion' });
    const { rowCount } = await db.query(`delete from list_exclusion where type = $1 and tmdb_id = $2`, [req.params.type, req.params.tmdbId]);
    return rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'It isn’t excluded' });
  });

  // —— One list (after the fixed paths above, so they aren't taken for IDs) ——
  app.get<{ Params: { id: string } }>('/api/lists/:id', { schema: { params: idParam } }, async (req, reply) => {
    try {
      const list = await getList(ctx, req.user?.id, req.params.id);
      return req.user?.ratingCap ? { ...list, items: await forViewer(list.items, req.user.ratingCap) } : list;
    } catch (e) { return failed(reply, e); }
  });
}
