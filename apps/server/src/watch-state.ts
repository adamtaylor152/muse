// Native watch state: what each person has watched and where they stopped, kept by Muse (watch_state). Mark watched and
// Muse's own playback write it directly; plays and marks on Plex/Jellyfin are folded in for people who linked an account.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { type Scope, withinScope } from './access.ts';
import { can } from './auth.ts';
import { getSetting } from './jobs.ts';
import { tellProgress } from './client-events.ts';

type Db = pg.Pool | pg.ClientBase;
export type WatchTarget = { workId: string; unitId: string | null };

/**
 * The household's lines for what Muse plays itself (Settings → Watched and resume):
 * how far through a film or episode counts as watched, how far in before it is worth resuming, and how long a title
 * someone stopped watching stays in Continue watching.
 */
export type WatchingConfig = { watchedPercent: number; resumeAfterSeconds: number; continueDays: number };
export const WATCHING_DEFAULTS: WatchingConfig = { watchedPercent: 90, resumeAfterSeconds: 60, continueDays: 60 };
/** What a saved value may be. At 100% nothing would ever count: players stop reporting just short of the end. */
const WATCHING_RANGE: Record<keyof WatchingConfig, [number, number]> = { watchedPercent: [50, 99], resumeAfterSeconds: [0, 600], continueDays: [1, 365] };
const watchingKeys = Object.keys(WATCHING_RANGE) as (keyof WatchingConfig)[];
/** The saved lines, each falling back to its default when it is missing or not a whole number in range (a restored or hand-edited row). */
export async function getWatchingConfig(db: Db): Promise<WatchingConfig> {
  const saved = (await getSetting<Partial<Record<keyof WatchingConfig, unknown>>>(db, 'watching')) ?? {};
  const ok = (k: keyof WatchingConfig) => Number.isInteger(saved[k]) && (saved[k] as number) >= WATCHING_RANGE[k][0] && (saved[k] as number) <= WATCHING_RANGE[k][1];
  return Object.fromEntries(watchingKeys.map((k) => [k, ok(k) ? saved[k] : WATCHING_DEFAULTS[k]])) as WatchingConfig;
}

/**
 * Marks a film, a whole show, one season or one episode watched or not for one person. A whole show means its regular
 * episodes (no specials) that have aired or are in the library or on a media server. Unwatched also clears the resume
 * point, and stays even though older plays exist. Returns what was marked; empty when the title has nothing to mark.
 */
export async function setWatched(db: Db, userId: string, workId: string, sel: { season?: number; unitId?: string }, watched: boolean): Promise<WatchTarget[]> {
  const { rows } = await db.query<WatchTarget>(
    `with targets as (
       select w.id as work_id, null::uuid as unit_id from work w
        where w.id = $2 and w.kind = 'movie' and $3::int is null and $4::uuid is null
       union all
       select u.work_id, u.id from unit u join work w on w.id = u.work_id and w.kind = 'series'
        where u.work_id = $2 and u.kind = 'episode'
          and ($3::int is null or (u.numbering->'aired'->>'season')::int = $3) and ($4::uuid is null or u.id = $4)
          and ($3::int is not null or $4::uuid is not null or coalesce((u.numbering->'aired'->>'season')::int, 1) > 0)
          and ($4::uuid is not null or u.air_date <= current_date
               or exists (select 1 from file f where u.id = any (f.unit_ids)) or exists (select 1 from media_item mi where mi.unit_id = u.id))
     )
     insert into watch_state as ws (user_id, work_id, unit_id, watched, watched_at, position_ms, updated_at, cleared_at)
     select $1, work_id, unit_id, $5, case when $5 then now() end, 0, now(), case when not $5 then now() end from targets
     on conflict (user_id, item_id) do update set
       work_id = excluded.work_id, watched = excluded.watched, watched_at = case when excluded.watched then coalesce(ws.watched_at, now()) end,
       position_ms = 0, updated_at = now(), cleared_at = excluded.cleared_at
     returning work_id as "workId", unit_id as "unitId"`,
    [userId, workId, sel.season ?? null, sel.unitId ?? null, watched],
  );
  // Their other devices hear of it (client-events.ts): the episode, or the title when more than one of its episodes changed.
  if (rows.length) tellProgress({ userId, workId, unitId: rows.length === 1 ? rows[0]!.unitId : null }, true);
  return rows;
}

/**
 * Where someone is in a film or episode they are playing through Muse. Past the household's watched line (90% unless
 * changed), or into the file's credits where Muse knows where they start, it becomes watched and the resume point
 * clears. Music and files with no episode are left alone. Returns true when this report is what made it watched.
 */
export async function recordProgress(db: Db, p: { userId: string; workId: string | null; unitId: string | null; fileId?: string | null; positionMs: number; durationMs: number | null }): Promise<boolean> {
  if (!p.workId) return false;
  // A trailer or other extra of a title says nothing about the title itself.
  if (p.fileId && (await db.query(`select 1 from file where id = $1 and extra is not null`, [p.fileId])).rowCount) return false;
  const length = p.durationMs !== null && p.durationMs > 0 ? p.durationMs : null;
  const done = length !== null && (p.positionMs >= ((await getWatchingConfig(db)).watchedPercent / 100) * length
    // Credits that start in the second half: a marker anywhere else is not where the story ends.
    || (p.fileId != null && Boolean((await db.query(`select 1 from file_marker where file_id = $1 and kind = 'credits' and start_ms <= $2 and start_ms >= $3`, [p.fileId, Math.floor(p.positionMs), Math.ceil(length / 2)])).rowCount)));
  const { rows: [row] } = await db.query<{ was: boolean | null }>(
    `insert into watch_state as ws (user_id, work_id, unit_id, watched, watched_at, position_ms, duration_ms, updated_at)
     select $1, w.id, u.id, $6, case when $6 then now() end, case when $6 then 0 else $4::int end, $5::int, now()
       from work w left join unit u on u.id = $3 and u.work_id = w.id and w.kind = 'series'
      where w.id = $2 and (w.kind = 'movie' or (w.kind = 'series' and u.id is not null))
     on conflict (user_id, item_id) do update set
       work_id = excluded.work_id, watched = ws.watched or excluded.watched,
       watched_at = case when excluded.watched then now() else ws.watched_at end,
       position_ms = excluded.position_ms, duration_ms = coalesce(excluded.duration_ms, ws.duration_ms), updated_at = now()
     -- The subquery reads the row as it was before this statement.
     returning (select o.watched from watch_state o where o.user_id = ws.user_id and o.item_id = ws.item_id) as was`,
    [p.userId, p.workId, p.unitId, p.positionMs, p.durationMs, done],
  );
  const finished = Boolean(row) && done && !row!.was;
  // Their other devices hear of it (client-events.ts): at once when they finished it, otherwise every so often.
  if (row) tellProgress(p, finished);
  return finished;
}

/** The newest play_event there is: read before refreshing play_history, then handed to foldPeerPlays. */
export const latestPlayEventId = async (db: Db) => (await db.query<{ id: string }>(`select coalesce(max(id), 0) as id from play_event`)).rows[0]!.id;

/**
 * Brings plays and marks from Plex and Jellyfin into watch_state for people who linked those accounts: finished plays
 * make an item watched, the latest unfinished one sets the resume point. Only items with events since the last fold are
 * read (up to `upTo`, which play_history must already include), and only plays newer than the state they would change,
 * so marking something unwatched in Muse is not undone by older history.
 *
 * Two kinds of play arrive out of order and still count. A finished play that is reported late, after the resume point
 * has moved on, makes the item watched (unless the person cleared it since) without touching the newer resume point.
 * And a play of an item whose title was only matched later is read again once it is (watch_state_refold, filled by a
 * trigger on media_item).
 */
const OVERLAP = 10_000;
export async function foldPeerPlays(db: pg.Pool, upTo: string): Promise<number> {
  const c = await db.connect();
  try {
    await c.query('begin');
    const { rows: [cur] } = await c.query<{ last: string; refold: boolean }>(`select last_event_id as last, exists (select 1 from watch_state_refold) as refold from watch_state_cursor for update`);
    if (!cur || (BigInt(upTo) <= BigInt(cur.last) && !cur.refold)) {
      await c.query('rollback');
      return 0;
    }
    const { rowCount } = await c.query(
      `with rematched as (
         update watch_state_refold set folds = folds + 1 returning server_id, item_key
       ), touched as (
         select e.server_id, e.account, e.item_key from rematched r join play_event e on e.server_id = r.server_id and e.item_key = r.item_key
         union
         -- ponytail: ids are handed out before commit, so a slow insert can land below the cursor; re-reading the last
         -- ${OVERLAP} ids each time covers that (folding twice changes nothing). A real queue if that ever falls short.
         select distinct server_id, account, item_key from play_event where id > $1::bigint - ${OVERLAP} and id <= $2 and server_id is not null
       ), plays as (
         -- The title as it is now: an episode's show is its unit's (units move when duplicates merge), a merged film's is the survivor.
         select u.id as user_id, w.id as work_id, un.id as unit_id, h.complete, h.stopped_at, h.position_ms, h.duration_ms
           from touched t
             join play_history h on h.server_id = t.server_id and h.account = t.account and h.item_key = t.item_key
             join app_user u on h.account in (u.plex_id, u.jellyfin_id)
             join work hw on hw.id = h.work_id
             left join unit un on un.id = h.unit_id
             join work w on w.id = coalesce(un.work_id, hw.merged_into, hw.id) and w.kind in ('movie', 'series')
             left join watch_state ws on ws.user_id = u.id and ws.item_id = coalesce(un.id, w.id)
          where (w.kind = 'movie') = (un.id is null)
            and (ws.user_id is null or h.stopped_at > ws.updated_at
                 or (h.complete and not ws.watched and h.stopped_at > coalesce(ws.cleared_at, '-infinity')))
       ), agg as (
         select user_id, work_id, unit_id, bool_or(complete) as watched, max(stopped_at) filter (where complete) as watched_at, max(stopped_at) as at,
                (array_agg(case when complete then 0 else greatest(position_ms, 0) end order by stopped_at desc))[1] as position_ms,
                (array_agg(duration_ms order by stopped_at desc))[1] as duration_ms
           from plays group by user_id, work_id, unit_id
       )
       insert into watch_state as ws (user_id, work_id, unit_id, watched, watched_at, position_ms, duration_ms, updated_at)
       select user_id, work_id, unit_id, watched, watched_at, position_ms, duration_ms, at from agg
       on conflict (user_id, item_id) do update set
         watched = ws.watched or excluded.watched, watched_at = coalesce(excluded.watched_at, ws.watched_at),
         -- A late play never moves the resume point or the clock back.
         position_ms = case when excluded.updated_at >= ws.updated_at then excluded.position_ms else ws.position_ms end,
         duration_ms = case when excluded.updated_at >= ws.updated_at then coalesce(excluded.duration_ms, ws.duration_ms) else ws.duration_ms end, updated_at = greatest(ws.updated_at, excluded.updated_at)`,
      [cur.last, upTo],
    );
    await c.query(`update watch_state_cursor set last_event_id = greatest(last_event_id, $1)`, [upTo]);
    await c.query(`delete from watch_state_refold where folds >= 2`);
    await c.query('commit');
    return rowCount ?? 0;
  } catch (err) {
    await c.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

/**
 * What a person's own Plex or Jellyfin account lists as watched (item key and when), for items whose state here is
 * older: covers a mark made there that adds no play here because an earlier finished play already exists.
 */
export async function markPeerSeen(db: Db, userId: string, serverId: string, keys: string[], ats: (number | null)[]): Promise<number> {
  if (!keys.length) return 0;
  return (await db.query(
    `insert into watch_state as ws (user_id, work_id, unit_id, watched, watched_at, position_ms, updated_at)
     select distinct on (coalesce(un.id, w.id)) $1, w.id, un.id, true, to_timestamp(x.at), 0, to_timestamp(x.at)
       from unnest($3::text[], $4::float8[]) as x(key, at)
         join media_item mi on mi.server_id = $2 and mi.key = x.key and mi.type in ('movie', 'episode')
         join work w on w.id = mi.work_id and w.kind in ('movie', 'series')
         left join unit un on un.id = mi.unit_id and w.kind = 'series'
      where x.at is not null and (w.kind = 'movie' or un.id is not null)
      order by coalesce(un.id, w.id), x.at desc
     on conflict (user_id, item_id) do update set watched = true, watched_at = excluded.watched_at, position_ms = 0, updated_at = excluded.updated_at
      where not ws.watched and excluded.updated_at > ws.updated_at`,
    [userId, serverId, keys, ats],
  )).rowCount ?? 0;
}

/**
 * Marks that Plex or Jellyfin took back: the item goes unwatched here too, unless a finished play of theirs is left on
 * any of their accounts, MUSE's own included (play_history must be fresh), or the state here changed after the server
 * was read (`readAt`): the newest change wins.
 */
export async function unmarkPeerGone(db: Db, items: (WatchTarget & { userId: string; readAt: Date })[]): Promise<number> {
  if (!items.length) return 0;
  return (await db.query(
    `update watch_state ws set watched = false, watched_at = null, updated_at = g.read_at, cleared_at = g.read_at
       from unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::timestamptz[]) as g(user_id, work_id, unit_id, read_at)
      where ws.user_id = g.user_id and ws.item_id = coalesce(g.unit_id, g.work_id) and ws.watched and ws.updated_at < g.read_at
        and not exists (
          select 1 from play_history h join app_user u on u.id = ws.user_id and h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text)
           where h.work_id = ws.work_id and (ws.unit_id is null or h.unit_id = ws.unit_id) and h.complete)`,
    [items.map((i) => i.userId), items.map((i) => i.workId), items.map((i) => i.unitId), items.map((i) => i.readAt)],
  )).rowCount ?? 0;
}

/**
 * Continue watching for one person: what they stopped partway through (more than a minute in, unless changed), and the
 * next episode of shows they are watching: the first one after their latest watched episode that is in the library or
 * on a media server and that they have not watched. One row per title, last 60 days (unless changed), newest first.
 * `scope` is what the person may see (scopeFor, access.ts): titles outside it are left out before the newest 20 are
 * taken, so history of titles since hidden from them does not crowd out what they can still watch.
 */
export async function continueWatching(db: Db, userId: string, scope: Scope) {
  const { resumeAfterSeconds, continueDays } = await getWatchingConfig(db);
  return (await db.query(
    `with mine as (
       select ws.*, (u.numbering->'aired'->>'season')::int as s, (u.numbering->'aired'->>'episode')::int as e, u.title as unit_title
         from watch_state ws left join unit u on u.id = ws.unit_id where ws.user_id = $1
     ), last as (
       select distinct on (work_id) * from mine
        where updated_at > now() - make_interval(days => $2::int) and (watched or position_ms > 0)
          and work_id in (select w.id from work w where w.id in (select work_id from mine) and ${withinScope('$4')})
        order by work_id, updated_at desc, s desc nulls last, e desc nulls last
     )
     select l.work_id as "workId", l.updated_at as at,
       case when l.position_ms > 0 then 'resume' else 'next' end as kind,
       coalesce(n.id, l.unit_id) as "unitId", coalesce(n.s, l.s) as season, coalesce(n.e, l.e) as episode, coalesce(n.title, l.unit_title) as "episodeTitle",
       case when l.position_ms > 0 then l.position_ms end as "positionMs", case when l.position_ms > 0 then l.duration_ms end as "durationMs",
       exists (select 1 from file f where f.work_id = l.work_id and (coalesce(n.id, l.unit_id) is null or coalesce(n.id, l.unit_id) = any (f.unit_ids))) as playable
     from last l
       left join lateral (
         select u.id, u.title, (u.numbering->'aired'->>'season')::int as s, (u.numbering->'aired'->>'episode')::int as e
           from unit u
          where l.position_ms = 0 and l.watched and u.work_id = l.work_id and u.kind = 'episode' and (u.numbering->'aired'->>'season')::int > 0
            and ((u.numbering->'aired'->>'season')::int, (u.numbering->'aired'->>'episode')::int) > (l.s, l.e)
            and (exists (select 1 from file f where u.id = any (f.unit_ids)) or exists (select 1 from media_item mi where mi.unit_id = u.id))
            and not exists (select 1 from mine m where m.unit_id = u.id and m.watched)
          order by 3, 4 limit 1
       ) n on true
     where l.position_ms > $3::int * 1000 or n.id is not null
     order by l.updated_at desc limit 20`,
    [userId, continueDays, resumeAfterSeconds, scope],
  )).rows;
}

export function watchStateRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  // The household's watched and resume lines. Admin only: the write through the auth guard, the read here.
  app.get('/api/settings/watching', async (req, reply) => (can(req.user, 'admin') ? getWatchingConfig(db) : reply.code(403).send({ error: 'Only an admin can see these settings' })));
  app.put<{ Body: Partial<WatchingConfig> }>('/api/settings/watching', {
    schema: { body: { type: 'object', additionalProperties: false, properties: {
      ...Object.fromEntries(watchingKeys.map((k) => [k, { type: 'integer', minimum: WATCHING_RANGE[k][0], maximum: WATCHING_RANGE[k][1] }])),
    } } },
  }, async (req) => {
    // Merged in one statement, so two people each changing one line at the same moment both keep their change.
    await db.query(`insert into setting (key, value) values ('watching', $1) on conflict (key) do update set value = case when jsonb_typeof(setting.value) = 'object' then setting.value || excluded.value else excluded.value end`, [JSON.stringify(req.body ?? {})]);
    return getWatchingConfig(db);
  });

  /** Your own watched state and resume point for a title: the film itself, or each episode you have touched. */
  app.get<{ Params: { id: string } }>('/api/works/:id/watch-state', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rows } = await db.query<{ unitId: string | null; season: number | null; episode: number | null; watched: boolean; watchedAt: string | null; positionMs: number; durationMs: number | null; updatedAt: string }>(
      `select ws.unit_id as "unitId", (u.numbering->'aired'->>'season')::int as season, (u.numbering->'aired'->>'episode')::int as episode,
              ws.watched, ws.watched_at as "watchedAt", ws.position_ms as "positionMs", ws.duration_ms as "durationMs", ws.updated_at as "updatedAt"
         from watch_state ws left join unit u on u.id = ws.unit_id
        where ws.user_id = $1 and ws.work_id = $2 order by season nulls first, episode nulls first`,
      [req.user.id, req.params.id],
    );
    const film = rows.find((r) => r.unitId === null);
    const units = rows.filter((r) => r.unitId !== null);
    return {
      workId: req.params.id,
      watched: film ? film.watched : false,
      watchedAt: film?.watchedAt ?? null,
      positionMs: film?.positionMs ?? 0,
      durationMs: film?.durationMs ?? null,
      units,
    };
  });
}
