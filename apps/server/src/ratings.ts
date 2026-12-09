// Each person's star rating of a film or show: kept in MUSE and sent to their own Plex account, and (see
// syncPlexWatched) what they rate on Plex comes in.
import { HttpError, type Fetch } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { userPlexToken } from './identity.ts';
import { withPlex, type ServerRow } from './routes-mediaserver.ts';
import { serverToken } from './watched.ts';

const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

export function ratingsRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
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
    if (rating === null) await db.query(`delete from user_rating where user_id = $1 and work_id = $2`, [me.id, req.params.id]);
    else await db.query(`insert into user_rating (user_id, work_id, rating) values ($1, $2, $3) on conflict (user_id, work_id) do update set rating = $3, rated_at = now()`, [me.id, req.params.id, rating]);

    const { rows: items } = await db.query<{ serverId: string; key: string }>(
      `select mi.server_id as "serverId", mi.key from media_item mi join media_server s on s.id = mi.server_id and s.kind = 'plex'
       where mi.work_id = $1 and mi.type in ('movie', 'show')`, [req.params.id]);
    if (!items.length) return { rating, onPlex: false };
    const token = await userPlexToken(db, me.id);
    if (!token) return { rating, onPlex: false, note: 'Sign in with Plex once so MUSE can rate it on your Plex account too.' };
    try {
      for (const [serverId, list] of Map.groupBy(items, (it) => it.serverId)) {
        const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [serverId]);
        const access = await serverToken(token, row!.settings.machineId, f);
        if (!access) continue; // not shared with them
        await withPlex(db, { ...row!, settings: { ...row!.settings, token: access } }, f, async (plex) => {
          for (const it of list) await plex.setRating(it.key, rating);
        });
      }
    } catch (e) {
      if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
      return { rating, onPlex: false, note: `Rated in MUSE, but Plex didn’t take it: ${(e as Error).message}` };
    }
    return { rating, onPlex: true };
  });
}

/**
 * What one person has rated on Plex, read from every server and library in `read`: those ratings replace theirs in
 * MUSE, and MUSE ratings of titles those libraries have but that are unrated on Plex go (Plex is where they were cleared).
 */
export async function applyPlexRatings(db: pg.Pool, userId: string, rated: { serverId: string; key: string; rating: number }[], read: { serverId: string; section: string }[]) {
  const r = await db.query(
    `with plex as (
       select mi.work_id, max(round(x.rating))::smallint as rating
       from unnest($2::uuid[], $3::text[], $4::float8[]) as x(server_id, key, rating)
         join media_item mi on mi.server_id = x.server_id and mi.key = x.key and mi.type in ('movie', 'show') and mi.work_id is not null
       where x.rating >= 1 group by 1
     ), cleared as (
       delete from user_rating u using media_item mi
       where u.user_id = $1 and mi.work_id = u.work_id and mi.type in ('movie', 'show')
         and (mi.server_id, mi.section_key) in (select * from unnest($5::uuid[], $6::text[]))
         and u.work_id not in (select work_id from plex)
     )
     insert into user_rating (user_id, work_id, rating) select $1, work_id, least(rating, 10) from plex
     on conflict (user_id, work_id) do update set rating = excluded.rating, rated_at = now() where user_rating.rating <> excluded.rating`,
    [userId, rated.map((x) => x.serverId), rated.map((x) => x.key), rated.map((x) => x.rating), read.map((x) => x.serverId), read.map((x) => x.section)]);
  return r.rowCount;
}
