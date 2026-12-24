// Collections and playlists browsed and played in Muse itself.
//   - A collection is shared: made by hand here (collection, collection_item), by rules (smart_collection), or from a
//     subscribed list that is also kept as a collection on the media servers (list_subscription). All three show in one
//     list; the last two are edited where they always were and keep syncing to Plex, Jellyfin and Emby.
//   - A playlist is one person's: films and episodes in the order they will play.
// Every title either returns goes through `members`, which applies the caller's scope (access.ts), so a person never
// sees a title they may not see inside a collection or playlist, nor its poster, nor a count that includes it.
import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { scopeFor, withinScope, type Scope } from './access.ts';
import { can, type User } from './auth.ts';
import { evaluateSmartCollection, isInSeason, type SmartCollection } from './smart-collections.ts';

export type CollectionSource = 'manual' | 'rules' | 'list';
export type Member = { id: string; kind: 'movie' | 'series'; title: string; year: number | null; posterPath: string | null; tmdbId: string | null; playable: boolean };
export type CollectionSummary = {
  id: string; source: CollectionSource; name: string; description: string | null;
  /** How many of its titles the caller may see, and the posters of the first four. */
  count: number; posters: string[];
  /** Only a collection made by hand is edited here, and only by an admin. */
  editable: boolean; sort: 'manual' | 'title' | 'year' | 'added' | 'rating';
};
type Deps = {
  db: pg.Pool;
  log?: { warn: (obj: object, msg: string) => void };
  /**
   * The titles a list subscription keeps as a collection on the media servers, as `movie:<tmdb id>` / `tv:<tmdb id>` in
   * list order, with the subscription's own filters applied (lists.ts). Without it, list collections are left out.
   */
  listKeys?: (sub: { userId: string; listId: string; options: Record<string, unknown> }) => Promise<string[]>;
};

// A list is read from the aggregator or Trakt: once per ten minutes, however often the page is opened.
const LIST_TTL_MS = 10 * 60_000;
const listCache = new Map<string, { at: number; keys: string[] }>();

const uuid = { type: 'string', format: 'uuid' } as const;
const idParam = { type: 'object', properties: { id: uuid } } as const;
const name = { type: 'string', minLength: 1, maxLength: 120, pattern: '\\S' } as const;
const ids = { type: 'array', maxItems: 2000, items: uuid } as const;

/**
 * The titles among `workIds` that the scope allows, in the order given. This is the one place a collection's or a
 * playlist's titles are read: films and shows in the library, nothing the caller may not see.
 */
export async function members(db: pg.Pool, workIds: string[], scope: Scope): Promise<Member[]> {
  if (!workIds.length) return [];
  const { rows } = await db.query<Member>(
    `select w.id, w.kind, w.title, w.year, t."tmdbId", coalesce(t.poster, w.metadata->>'poster_path') as "posterPath",
            exists (select 1 from file f where f.work_id = w.id) as playable
       from work w
       left join lateral (
         select e.value as "tmdbId", s.payload->>'poster_path' as poster
           from external_id e
           left join source_record s on s.provider = 'tmdb' and s.namespace = (case when e.namespace = 'series' then 'tv' else e.namespace end) and s.value = e.value
          where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current' limit 1) t on true
      where w.id = any ($1::uuid[]) and w.kind in ('movie', 'series') and w.status = 'active' and w.added_at is not null
        and ${withinScope('$2')}
      order by array_position($1::uuid[], w.id)`,
    [workIds, scope],
  );
  return rows;
}

const summary = (c: Omit<CollectionSummary, 'count' | 'posters'>, items: Member[]): CollectionSummary =>
  ({ ...c, count: items.length, posters: items.flatMap((i) => i.posterPath ?? []).slice(0, 4) });

type Row = { id: string; name: string; description: string | null; sort: CollectionSummary['sort'] };
type Found = { head: Omit<CollectionSummary, 'count' | 'posters'>; items: Member[] };

/** Titles in the library for TMDB keys (`movie:603`), in the order of the keys. */
async function worksForKeys(db: pg.Pool, keys: string[]): Promise<string[]> {
  if (!keys.length) return [];
  const { rows } = await db.query<{ id: string }>(
    `select e.work_id as id from external_id e
      where e.provider = 'tmdb' and e.status = 'current' and (case when e.namespace = 'series' then 'tv' else e.namespace end) || ':' || e.value = any ($1::text[])
      order by array_position($1::text[], (case when e.namespace = 'series' then 'tv' else e.namespace end) || ':' || e.value)`, [keys]);
  return [...new Set(rows.map((r) => r.id))];
}

const SORTS = ['manual', 'title', 'year', 'added'] as const;
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

async function manual(db: pg.Pool, scope: Scope, admin: boolean, id?: string): Promise<Found[]> {
  const { rows } = await db.query<Row & { work_ids: string[] }>(
    `select c.id, c.name, c.description, c.sort,
            coalesce((select array_agg(ci.work_id order by case when c.sort = 'added' then -extract(epoch from ci.added_at) else ci.position end, ci.position)
                        from collection_item ci where ci.collection_id = c.id), '{}') as work_ids
       from collection c where ($1::uuid is null or c.id = $1) order by lower(c.name)`, [id ?? null]);
  // One collection at a time: each is a scoped query, and a page of them must not take the whole pool.
  const out: Found[] = [];
  for (const { work_ids, ...c } of rows) {
    const items = await members(db, work_ids, scope);
    if (c.sort === 'title') items.sort((x, y) => collator.compare(x.title, y.title));
    if (c.sort === 'year') items.sort((x, y) => (x.year ?? 9999) - (y.year ?? 9999) || collator.compare(x.title, y.title));
    out.push({ head: { ...c, source: 'manual', editable: admin }, items });
  }
  return out;
}

async function byRules(db: pg.Pool, scope: Scope, id?: string): Promise<Found[]> {
  const { rows } = await db.query<SmartCollection>(
    `select id, name, description, media_type as "mediaType", rules, season_start as "seasonStart", season_end as "seasonEnd",
            sort_by as "sortBy", limit_count as "limitCount"
       from smart_collection where enabled and media_type in ('movie', 'series') and ($1::uuid is null or id = $1) order by lower(name)`, [id ?? null]);
  const out: Found[] = [];
  for (const c of rows.filter((x) => isInSeason(x.seasonStart, x.seasonEnd))) {
    // The rules decide which titles and their order; `members` decides again, on its own, what this person may see.
    const picked = await evaluateSmartCollection(db, c, scope);
    out.push({
      head: { id: c.id, source: 'rules', name: c.name, description: c.description, editable: false, sort: c.sortBy },
      items: await members(db, picked.map((i) => i.id), scope),
    });
  }
  return out;
}

async function fromLists(d: Deps, scope: Scope, id?: string): Promise<Found[]> {
  if (!d.listKeys) return [];
  const { rows } = await d.db.query<{ id: string; user_id: string; list_id: string; title: string; options: Record<string, unknown> }>(
    `select id, user_id, list_id, title, options from list_subscription
      where coalesce((options->>'plexCollection')::boolean, false) and ($1::uuid is null or id = $1) order by lower(title)`, [id ?? null]);
  const out: Found[] = [];
  for (const s of rows) {
    let hit = listCache.get(s.id);
    if (!hit || Date.now() - hit.at > LIST_TTL_MS) {
      try {
        hit = { at: Date.now(), keys: await d.listKeys({ userId: s.user_id, listId: s.list_id, options: s.options }) };
        listCache.set(s.id, hit);
      } catch (e) {
        // A list that cannot be read right now keeps what was last read, or is left out; the page still loads.
        d.log?.warn({ err: (e as Error).message, list: s.list_id }, 'collections: could not read a list');
      }
    }
    out.push({
      head: { id: s.id, source: 'list', name: s.title, description: null, editable: false, sort: 'manual' },
      items: await members(d.db, await worksForKeys(d.db, hit?.keys ?? []), scope),
    });
  }
  return out;
}

/** Every collection the caller can see something in, by name. An admin also sees the empty ones made by hand, to fill them. */
async function find(d: Deps, user: User | undefined, id?: string): Promise<Found[]> {
  const scope = scopeFor(user);
  const admin = can(user, 'admin');
  const all = [...await manual(d.db, scope, admin, id), ...await byRules(d.db, scope, id), ...await fromLists(d, scope, id)];
  return all.filter((c) => c.items.length || (admin && c.head.source === 'manual')).sort((x, y) => collator.compare(x.head.name, y.head.name));
}

type PlaylistItem = Member & { itemId: string; unit: { id: string; season: number; episode: number; title: string | null } | null };

/** A playlist's items the scope allows, in order. An episode shows only while its show does. */
async function playlistItems(db: pg.Pool, playlistId: string, scope: Scope): Promise<PlaylistItem[]> {
  const { rows } = await db.query<{ itemId: string; work_id: string; unit: PlaylistItem['unit']; playable: boolean | null }>(
    `select i.id as "itemId", i.work_id,
            case when u.id is not null then jsonb_build_object('id', u.id, 'season', (u.numbering->'aired'->>'season')::int, 'episode', (u.numbering->'aired'->>'episode')::int, 'title', u.title) end as unit,
            case when u.id is not null then exists (select 1 from file f where u.id = any (f.unit_ids)) end as playable
       from video_playlist_item i left join unit u on u.id = i.unit_id
      where i.playlist_id = $1 order by i.position, i.id`, [playlistId]);
  const seen = new Map((await members(db, [...new Set(rows.map((r) => r.work_id))], scope)).map((m) => [m.id, m]));
  return rows.flatMap((r) => {
    const m = seen.get(r.work_id);
    return m ? [{ ...m, itemId: r.itemId, unit: r.unit, playable: r.playable ?? m.playable }] : [];
  });
}

/** How many items a playlist or a collection made by hand may hold. */
const MAX_ITEMS = 2000;
const IN_LIBRARY = `w.kind in ('movie', 'series') and w.status = 'active' and w.added_at is not null`;

export function nativeCollectionRoutes(app: FastifyInstance, d: Deps) {
  const { db } = d;
  const adminOnly = (user: User | undefined, reply: FastifyReply) => (can(user, 'admin') ? undefined : reply.code(403).send({ error: 'Only an admin can change collections' }));
  const notFound = (reply: FastifyReply, what = 'Collection') => reply.code(404).send({ error: `${what} not found` });
  /** Runs `fn` in a transaction. */
  const tx = async <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
    const client = await db.connect();
    try {
      await client.query('begin');
      const out = await fn(client);
      await client.query('commit');
      return out;
    } catch (e) {
      await client.query('rollback');
      throw e;
    } finally {
      client.release();
    }
  };

  // ---------- Collections ----------
  app.get('/api/collections', async (req) => (await find(d, req.user)).map((c) => summary(c.head, c.items)));

  app.get<{ Params: { id: string } }>('/api/collections/:id', { schema: { params: idParam } }, async (req, reply) => {
    const [c] = await find(d, req.user, req.params.id);
    return c ? { ...summary(c.head, c.items), items: c.items } : notFound(reply);
  });

  /** Sets a collection's titles and their order in one go. Ids that are not films or shows in the library are left out. */
  const setItems = async (c: pg.PoolClient, id: string, workIds: string[]) => {
    const wanted = [...new Set(workIds)];
    await c.query(`delete from collection_item where collection_id = $1 and work_id <> all ($2::uuid[])`, [id, wanted]);
    await c.query(
      `insert into collection_item (collection_id, work_id, position)
       select $1, w.id, array_position($2::uuid[], w.id) from work w where w.id = any ($2::uuid[]) and ${IN_LIBRARY}
       on conflict (collection_id, work_id) do update set position = excluded.position`, [id, wanted]);
  };
  /** Locks the collection made by hand with this id for the rest of the transaction; false when there is none. */
  const lock = async (c: pg.PoolClient, id: string) => !!(await c.query(`update collection set updated_at = now() where id = $1`, [id])).rowCount;

  app.post<{ Body: { name: string; description?: string | null; workIds?: string[] } }>('/api/collections', {
    schema: { body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name, description: { type: ['string', 'null'], maxLength: 1000 }, workIds: ids } } },
  }, async (req, reply) => {
    if (adminOnly(req.user, reply)) return reply;
    const id = await tx(async (c) => {
      const { rows: [made] } = await c.query<{ id: string }>(`insert into collection (name, description, created_by) values ($1, $2, $3) returning id`,
        [req.body.name.trim(), req.body.description?.trim() || null, req.user?.id ?? null]);
      await setItems(c, made!.id, req.body.workIds ?? []);
      return made!.id;
    });
    const [made] = await find(d, req.user, id);
    return reply.code(201).send({ ...summary(made!.head, made!.items), items: made!.items });
  });

  app.patch<{ Params: { id: string }; Body: { name?: string; description?: string | null; sort?: string } }>('/api/collections/:id', {
    schema: { params: idParam, body: { type: 'object', additionalProperties: false, properties: { name, description: { type: ['string', 'null'], maxLength: 1000 }, sort: { enum: SORTS } } } },
  }, async (req, reply) => {
    if (adminOnly(req.user, reply)) return reply;
    const b = req.body;
    const r = await db.query(
      `update collection set name = coalesce($2, name), description = case when $3 then $4 else description end, sort = coalesce($5, sort), updated_at = now() where id = $1`,
      [req.params.id, b.name?.trim() ?? null, b.description !== undefined, b.description?.trim() || null, b.sort ?? null]);
    return r.rowCount ? reply.code(204).send() : notFound(reply);
  });

  app.delete<{ Params: { id: string } }>('/api/collections/:id', { schema: { params: idParam } }, async (req, reply) => {
    if (adminOnly(req.user, reply)) return reply;
    const r = await db.query(`delete from collection where id = $1`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : notFound(reply);
  });

  app.put<{ Params: { id: string }; Body: { workIds: string[] } }>('/api/collections/:id/items', {
    schema: { params: idParam, body: { type: 'object', required: ['workIds'], additionalProperties: false, properties: { workIds: ids } } },
  }, async (req, reply) => {
    if (adminOnly(req.user, reply)) return reply;
    const ok = await tx(async (c) => (await lock(c, req.params.id)) && (await setItems(c, req.params.id, req.body.workIds), true));
    return ok ? reply.code(204).send() : notFound(reply);
  });

  /** Adds one title at the end (from a title's own page). Adding one that is already there changes nothing. */
  app.post<{ Params: { id: string }; Body: { workId: string } }>('/api/collections/:id/items', {
    schema: { params: idParam, body: { type: 'object', required: ['workId'], additionalProperties: false, properties: { workId: uuid } } },
  }, async (req, reply) => {
    if (adminOnly(req.user, reply)) return reply;
    const result = await tx(async (c) => {
      if (!(await lock(c, req.params.id))) return 'Collection';
      if (!(await c.query(`select 1 from work w where w.id = $1 and ${IN_LIBRARY}`, [req.body.workId])).rowCount) return 'Title';
      const { rows: [n] } = await c.query<{ count: number }>(`select count(*)::int as count from collection_item where collection_id = $1`, [req.params.id]);
      if (n!.count >= MAX_ITEMS) return 'full';
      await c.query(
        `insert into collection_item (collection_id, work_id, position)
         values ($1, $2, coalesce((select max(position) from collection_item where collection_id = $1), 0) + 1) on conflict do nothing`, [req.params.id, req.body.workId]);
      return undefined;
    });
    if (result === 'full') return reply.code(400).send({ error: `A collection holds up to ${MAX_ITEMS} titles` });
    return result ? notFound(reply, result) : reply.code(204).send();
  });

  app.delete<{ Params: { id: string; workId: string } }>('/api/collections/:id/items/:workId', {
    schema: { params: { type: 'object', properties: { id: uuid, workId: uuid } } },
  }, async (req, reply) => {
    if (adminOnly(req.user, reply)) return reply;
    const result = await tx(async (c) => {
      if (!(await lock(c, req.params.id))) return 'Collection';
      return (await c.query(`delete from collection_item where collection_id = $1 and work_id = $2`, [req.params.id, req.params.workId])).rowCount ? undefined : 'Title';
    });
    return result ? notFound(reply, result) : reply.code(204).send();
  });

  /**
   * The collections made by hand that a title is in, for its page (the ones it can be added to and taken out of here).
   * Read through the same list as everything else, so a collection shows only where this person sees the title in it.
   */
  app.get<{ Params: { id: string } }>('/api/works/:id/collections', { schema: { params: idParam } }, async (req) => {
    const { rows } = await db.query<{ id: string }>(`select collection_id as id from collection_item where work_id = $1`, [req.params.id]);
    const out: { id: string; name: string }[] = [];
    for (const { id } of rows) {
      const [c] = await manual(db, scopeFor(req.user), can(req.user, 'admin'), id);
      if (c?.items.some((i) => i.id === req.params.id)) out.push({ id: c.head.id, name: c.head.name });
    }
    return out.sort((x, y) => collator.compare(x.name, y.name));
  });

  // ---------- Playlists (each person's own) ----------
  const me = (user: User | undefined) => user?.id ?? null;
  type Head = { id: string; name: string; updatedAt: string };
  /** The caller's playlist, or undefined: someone else's is "not found", never "not yours". With a client, the row is locked for the transaction. */
  const mine = async (user: User | undefined, id: string, c?: pg.PoolClient) =>
    (await (c ?? db).query<Head>(
      `select id, name, updated_at as "updatedAt" from video_playlist where id = $1 and owner_id is not distinct from $2${c ? ' for update' : ''}`, [id, me(user)])).rows[0];
  const entry = { type: 'object', required: ['workId'], additionalProperties: false, properties: { workId: uuid, unitId: { anyOf: [uuid, { type: 'null' }] } } } as const;
  type Entry = { workId: string; unitId?: string | null };
  /** Whether every item is a film or show in the library this person may see, and each episode is one of that show's. Two queries, however many items. */
  const addable = async (user: User | undefined, items: Entry[]) => {
    const seen = new Set((await members(db, [...new Set(items.map((i) => i.workId))], scopeFor(user))).map((m) => m.id));
    if (!items.every((i) => seen.has(i.workId))) return false;
    const units = items.filter((i) => i.unitId);
    if (!units.length) return true;
    const { rows } = await db.query<{ id: string; work_id: string }>(`select id, work_id from unit where id = any ($1::uuid[]) and kind = 'episode'`, [units.map((i) => i.unitId)]);
    const showOf = new Map(rows.map((r) => [r.id, r.work_id]));
    return units.every((i) => showOf.get(i.unitId!) === i.workId);
  };
  /** Adds items at the end, in order, in one statement. False when the playlist would hold too many. The playlist row must be locked. */
  const append = async (c: pg.PoolClient, playlistId: string, items: Entry[]) => {
    const { rows: [n] } = await c.query<{ count: number; last: number }>(
      `select count(*)::int as count, coalesce(max(position), 0)::int as last from video_playlist_item where playlist_id = $1`, [playlistId]);
    if (n!.count + items.length > MAX_ITEMS) return false;
    await c.query(
      `insert into video_playlist_item (playlist_id, work_id, unit_id, position)
       select $1, t.work_id, t.unit_id, $4 + t.n from unnest($2::uuid[], $3::uuid[]) with ordinality as t (work_id, unit_id, n)`,
      [playlistId, items.map((i) => i.workId), items.map((i) => i.unitId ?? null), n!.last]);
    await c.query(`update video_playlist set updated_at = now() where id = $1`, [playlistId]);
    return true;
  };
  const tooMany = (reply: FastifyReply) => reply.code(400).send({ error: `A playlist holds up to ${MAX_ITEMS} items` });
  const full = async (user: User | undefined, p: Head) => {
    const items = await playlistItems(db, p.id, scopeFor(user));
    return { ...p, count: items.length, posters: [...new Set(items.flatMap((i) => i.posterPath ?? []))].slice(0, 4), items };
  };

  app.get('/api/playlists', async (req) => {
    const { rows } = await db.query<Head>(
      `select id, name, updated_at as "updatedAt" from video_playlist where owner_id is not distinct from $1 order by updated_at desc`, [me(req.user)]);
    const out = [];
    for (const p of rows) { const { items: _items, ...rest } = await full(req.user, p); out.push(rest); }
    return out;
  });

  app.get<{ Params: { id: string } }>('/api/playlists/:id', { schema: { params: idParam } }, async (req, reply) => {
    const p = await mine(req.user, req.params.id);
    return p ? full(req.user, p) : notFound(reply, 'Playlist');
  });

  app.post<{ Body: { name: string; items?: Entry[] } }>('/api/playlists', {
    schema: { body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name, items: { type: 'array', maxItems: 500, items: entry } } } },
  }, async (req, reply) => {
    const items = req.body.items ?? [];
    if (!(await addable(req.user, items))) return notFound(reply, 'Title');
    const p = await tx(async (c) => {
      const { rows: [made] } = await c.query<Head>(
        `insert into video_playlist (owner_id, name) values ($1, $2) returning id, name, updated_at as "updatedAt"`, [me(req.user), req.body.name.trim()]);
      await append(c, made!.id, items);
      return made!;
    });
    return reply.code(201).send(await full(req.user, p));
  });

  app.patch<{ Params: { id: string }; Body: { name: string } }>('/api/playlists/:id', {
    schema: { params: idParam, body: { type: 'object', required: ['name'], additionalProperties: false, properties: { name } } },
  }, async (req, reply) => {
    const r = await db.query(`update video_playlist set name = $3, updated_at = now() where id = $1 and owner_id is not distinct from $2`, [req.params.id, me(req.user), req.body.name.trim()]);
    return r.rowCount ? reply.code(204).send() : notFound(reply, 'Playlist');
  });

  app.delete<{ Params: { id: string } }>('/api/playlists/:id', { schema: { params: idParam } }, async (req, reply) => {
    const r = await db.query(`delete from video_playlist where id = $1 and owner_id is not distinct from $2`, [req.params.id, me(req.user)]);
    return r.rowCount ? reply.code(204).send() : notFound(reply, 'Playlist');
  });

  app.post<{ Params: { id: string }; Body: Entry }>('/api/playlists/:id/items', { schema: { params: idParam, body: entry } }, async (req, reply) => {
    if (!(await mine(req.user, req.params.id))) return notFound(reply, 'Playlist');
    if (!(await addable(req.user, [req.body]))) return notFound(reply, 'Title');
    const added = await tx(async (c) => ((await mine(req.user, req.params.id, c)) ? append(c, req.params.id, [req.body]) : undefined));
    return added === undefined ? notFound(reply, 'Playlist') : added ? reply.code(204).send() : tooMany(reply);
  });

  /** The new order. An item left out is removed; ids that are not this playlist's are ignored. */
  app.put<{ Params: { id: string }; Body: { itemIds: string[] } }>('/api/playlists/:id/items', {
    schema: { params: idParam, body: { type: 'object', required: ['itemIds'], additionalProperties: false, properties: { itemIds: ids } } },
  }, async (req, reply) => {
    // Only what this person can see is theirs to reorder or drop: an item hidden from them stays, after the ones they sent.
    const visible = (await playlistItems(db, req.params.id, scopeFor(req.user))).map((i) => i.itemId);
    const order = [...new Set(req.body.itemIds)].filter((i) => visible.includes(i));
    const ok = await tx(async (c) => {
      if (!(await mine(req.user, req.params.id, c))) return false;
      await c.query(`delete from video_playlist_item where playlist_id = $1 and id = any ($2::uuid[]) and id <> all ($3::uuid[])`, [req.params.id, visible, order]);
      // Renumbered from 1 each time: the ones sent, in that order, then the rest as they were.
      await c.query(
        `update video_playlist_item i set position = r.n
           from (select id, row_number() over (order by array_position($2::uuid[], id) nulls last, position, id) as n from video_playlist_item where playlist_id = $1) r
          where i.id = r.id`, [req.params.id, order]);
      await c.query(`update video_playlist set updated_at = now() where id = $1`, [req.params.id]);
      return true;
    });
    return ok ? reply.code(204).send() : notFound(reply, 'Playlist');
  });
}
