// Each person's star rating of a film or show: kept in MUSE and sent to their own Plex account (and Jellyfin/Emby
// Favorites & Likes), and (see syncPlexWatched) what they rate/favorite on Plex/Jellyfin comes in.
import { HttpError, type Fetch, type JellyfinServer } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { userPlexToken } from './identity.ts';
import { connect, withPlex, type ServerRow } from './routes-mediaserver.ts';
import { invalidateServerToken, serverToken, syncPlexWatched } from './watched.ts';

const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

export function ratingsRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  /** Whether your ratings/favorites on Plex or Jellyfin/Emby come into MUSE (off until you turn it on). */
  app.get('/api/me/plex-ratings', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rows: [r] } = await db.query<{ in: boolean; plex: boolean; jellyfin: boolean }>(
      `select plex_ratings_in as "in", plex_id is not null as plex, jellyfin_id is not null as jellyfin from app_user where id = $1`,
      [req.user.id],
    );
    return r ? { in: r.in, plex: r.plex, ...(r.jellyfin ? { jellyfin: true } : {}) } : null;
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

    const { rows: items } = await db.query<{ serverId: string; kind: ServerRow['kind']; key: string }>(
      `select mi.server_id as "serverId", s.kind, mi.key from media_item mi join media_server s on s.id = mi.server_id and s.kind in ('plex', 'jellyfin', 'emby')
       where mi.work_id = $1 and mi.type in ('movie', 'show', 'artist', 'album')`, [req.params.id]);
    const plexItems = items.filter((it) => it.kind === 'plex');
    const jfItems = items.filter((it) => it.kind === 'jellyfin' || it.kind === 'emby');
    if (!items.length) return { rating, onPlex: false };

    const missed: string[] = [];
    let plexSent = 0;
    let jfSent = 0;
    let missingPlexToken = false;
    let missingJfLink = false;

    if (plexItems.length) {
      const token = await userPlexToken(db, me.id);
      if (!token) {
        missingPlexToken = true;
      } else {
        // Every server gets its turn: one that's away doesn't stop the others.
        for (const [serverId, list] of Map.groupBy(plexItems, (it) => it.serverId)) {
          const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [serverId]);
          try {
            const access = await serverToken(token, row!.settings.machineId, f);
            if (!access) { missed.push(row!.settings.machineId ? `${row!.name} isn’t shared with your Plex account` : `MUSE can’t tell which Plex server ${row!.name} is (no machine ID; add it again from Plex)`); continue; }
            await withPlex(db, { ...row!, settings: { ...row!.settings, token: access } }, f, async (plex) => {
              for (const it of list) await plex.setRating(it.key, rating);
            });
            plexSent++;
          } catch (e) {
            if (e instanceof HttpError && e.status === 401) invalidateServerToken(token, f);
            if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
            missed.push(`${row!.name} didn’t take it: ${(e as Error).message}`);
          }
        }
      }
    }

    if (jfItems.length) {
      const { rows: [u] } = await db.query<{ jellyfinId: string | null }>(`select jellyfin_id as "jellyfinId" from app_user where id = $1`, [me.id]);
      if (!u?.jellyfinId) {
        missingJfLink = true;
      } else {
        const groupedJf = Map.groupBy(jfItems, (it) => it.serverId);
        const isFav = rating !== null && rating >= 8;
        const likeVal: boolean | null = rating === null ? null : rating >= 5;
        for (const [serverId, list] of groupedJf) {
          const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [serverId]);
          if (!row) continue;
          try {
            const jf = connect(row, f) as JellyfinServer;
            for (const it of list) {
              await jf.setFavorite(u.jellyfinId, it.key, isFav);
              await jf.setLike(u.jellyfinId, it.key, likeVal).catch((e) => {
                if (!(e instanceof HttpError && (e.status === 404 || e.status === 405))) throw e;
              });
            }
            jfSent++;
          } catch (e) {
            if (e instanceof HttpError && (e.status === 404 || e.status === 400) && groupedJf.size > 1) continue;
            if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
            missed.push(`${row.name} didn’t take it: ${(e as Error).message}`);
          }
        }
      }
    }

    const onPlex = plexSent > 0;
    const onJellyfin = jfSent > 0;
    const anySent = onPlex || onJellyfin;
    if (!missed.length) {
      let note: string | undefined;
      if (!anySent) {
        if (missingPlexToken && !jfItems.length) {
          note = 'Sign in with Plex once so MUSE can rate it on your Plex account too.';
        } else if (missingPlexToken && missingJfLink) {
          note = 'Sign in with Plex or link your Jellyfin/Emby account so MUSE can sync your rating there too.';
        } else if (missingJfLink && !plexItems.length) {
          note = 'Link your Jellyfin/Emby account so MUSE can sync favorites there too.';
        }
      }
      return { rating, onPlex, ...(jfItems.length ? { onJellyfin } : {}), ...(note ? { note } : {}) };
    }
    const targets = [onPlex ? 'Plex' : '', onJellyfin ? 'Jellyfin/Emby' : ''].filter(Boolean).join(' & ');
    return {
      rating,
      onPlex,
      ...(jfItems.length ? { onJellyfin } : {}),
      note: `Rated in MUSE${anySent ? ` and on ${targets}` : ''}, but ${missed.join('; ')}.`,
    };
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
