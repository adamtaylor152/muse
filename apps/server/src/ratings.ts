// Each person's star rating of a film or show: kept in MUSE and sent to their own Plex account, and (see
// syncPlexWatched) what they rate on Plex comes in.
import { HttpError, type Fetch } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { userPlexToken } from './identity.ts';
import { withPlex, type ServerRow } from './routes-mediaserver.ts';
import { invalidateServerToken, serverToken, syncPlexWatched } from './watched.ts';

const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

export function ratingsRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  /** Whether your ratings on Plex come into MUSE (off until you turn it on). */
  app.get('/api/me/plex-ratings', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    return (await db.query(`select plex_ratings_in as "in", plex_id is not null as plex from app_user where id = $1`, [req.user.id])).rows[0];
  });
  app.put<{ Body: { in: boolean } }>('/api/me/plex-ratings', { schema: { body: { type: 'object', required: ['in'], additionalProperties: false, properties: { in: { type: 'boolean' } } } } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await db.query(`update app_user set plex_ratings_in = $2 where id = $1`, [req.user.id, req.body.in]);
    // Read their Plex now, on its own: a scheduled read already running may have started before this was turned on.
    if (req.body.in) void syncPlexWatched(db, f, req.user.id).catch((e: Error) => req.log.warn({ err: e }, 'reading Plex ratings failed'));
    return { in: req.body.in };
  });

  app.get<{ Params: { id: string } }>('/api/works/:id/rating', { schema: { params } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rows: [r] } = await db.query<{ rating: number }>(`select rating from user_rating where user_id = $1 and work_id = $2`, [req.user.id, req.params.id]);
    return { rating: r?.rating ?? null };
  });

  /** Rate a film or show 1–10 (5 stars, halves allowed), or null to clear it; on Plex too, as you. */
  app.put<{ Params: { id: string }; Body: { rating: number | null } }>('/api/works/:id/rating', {
    schema: { params, body: { type: 'object', required: ['rating'], additionalProperties: false, properties: { rating: { type: ['integer', 'null'], minimum: 1, maximum: 10 } } } },
  }, async (req, reply) => {
    const me = req.user;
    if (!me) return reply.code(401).send({ error: 'Sign in first' });
    const { rating } = req.body;
    if (!(await db.query(`select 1 from work where id = $1`, [req.params.id])).rowCount) return reply.code(404).send({ error: 'No such title' });
    // A clear is kept as a row with no rating, so its time guards it from an older read of Plex (see applyPlexRatings).
    await db.query(`insert into user_rating (user_id, work_id, rating) values ($1, $2, $3) on conflict (user_id, work_id) do update set rating = $3, rated_at = now()`, [me.id, req.params.id, rating]);

    const { rows: items } = await db.query<{ serverId: string; key: string }>(
      `select mi.server_id as "serverId", mi.key from media_item mi join media_server s on s.id = mi.server_id and s.kind = 'plex'
       where mi.work_id = $1 and mi.type in ('movie', 'show', 'artist', 'album')`, [req.params.id]);
    if (!items.length) return { rating, onPlex: false };
    const token = await userPlexToken(db, me.id);
    if (!token) return { rating, onPlex: false, note: 'Sign in with Plex once so MUSE can rate it on your Plex account too.' };
    // Every server gets its turn: one that's away doesn't stop the others.
    const missed: string[] = [];
    let sent = 0;
    for (const [serverId, list] of Map.groupBy(items, (it) => it.serverId)) {
      const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [serverId]);
      try {
        const access = await serverToken(token, row!.settings.machineId, f);
        if (!access) { missed.push(row!.settings.machineId ? `${row!.name} isn’t shared with your Plex account` : `MUSE can’t tell which Plex server ${row!.name} is (no machine ID; add it again from Plex)`); continue; }
        await withPlex(db, { ...row!, settings: { ...row!.settings, token: access } }, f, async (plex) => {
          for (const it of list) await plex.setRating(it.key, rating);
        });
        sent++;
      } catch (e) {
        if (e instanceof HttpError && e.status === 401) invalidateServerToken(token, f);
        if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
        missed.push(`${row!.name} didn’t take it: ${(e as Error).message}`);
      }
    }
    if (!missed.length) return { rating, onPlex: true };
    return { rating, onPlex: sent > 0, note: `Rated in MUSE${sent ? ' and on Plex' : ''}, but ${missed.join('; ')}.` };
  });
}

/**
 * What one person has rated on Plex: every film and show Plex returned (`seen`), with their rating where they have one.
 * Whole-number ratings (what stars give) replace theirs in MUSE, and MUSE ratings of titles Plex returned unrated go
 * (Plex is where they were cleared), unless another copy is rated. A decimal is a score a tool wrote (Kometa and the
 * like): it counts for nothing, and its title isn't cleared either. A rating changed in MUSE since `since` (when the
 * read began) is newer than what was read, so it's left alone; and nothing happens if they've turned imports off since.
 */
export async function applyPlexRatings(db: pg.Pool, userId: string, seen: { serverId: string; key: string; rating?: number }[], since: Date) {
  const r = await db.query(
    `with copies as (
       select mi.work_id, x.rating
       from unnest($2::uuid[], $3::text[], $4::float8[]) as x(server_id, key, rating)
         join media_item mi on mi.server_id = x.server_id and mi.key = x.key and mi.type in ('movie', 'show', 'artist', 'album') and mi.work_id is not null
     ), opted as (select 1 from app_user where id = $1 and plex_ratings_in
     ), plex as (select work_id, max(rating)::smallint as rating from copies where rating >= 1 and rating = round(rating) group by 1
     ), held as (select work_id from copies where rating is not null and rating <> round(rating)
     ), cleared as (
       delete from user_rating u using copies c
       where u.user_id = $1 and u.rated_at < $5 and c.work_id = u.work_id and c.rating is null and exists (select 1 from opted)
         and u.work_id not in (select work_id from plex) and u.work_id not in (select work_id from held)
     )
     insert into user_rating (user_id, work_id, rating) select $1, work_id, least(rating, 10) from plex where exists (select 1 from opted)
     on conflict (user_id, work_id) do update set rating = excluded.rating, rated_at = now()
       where user_rating.rating is distinct from excluded.rating and user_rating.rated_at < $5`,
    [userId, seen.map((x) => x.serverId), seen.map((x) => x.key), seen.map((x) => x.rating ?? null), since]);
  return r.rowCount;
}
