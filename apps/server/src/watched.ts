// Marking things watched or unwatched in MUSE: kept as plays in MUSE (so rings, history and stats show it) and sent to
// the person's own Plex account, with their own token, so Plex agrees.
import { HttpError, plexResources, type Fetch } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { userPlexToken } from './identity.ts';
import { refreshPlays } from './plays.ts';
import { withPlex, type ServerRow } from './routes-mediaserver.ts';

type Item = { serverId: string; key: string; type: 'movie' | 'episode'; title: string; showTitle: string | null; season: number | null; episode: number | null; workId: string; unitId: string | null };

/** What Plex has of a title (or one season, or one episode of it), matched to MUSE. */
async function plexItems(db: pg.Pool, workId: string, o: { season?: number; unitId?: string }) {
  return (await db.query<Item>(
    `select mi.server_id as "serverId", mi.key, mi.type, mi.title, sh.title as "showTitle", mi.season, mi.episode, coalesce(mi.work_id, $1) as "workId", mi.unit_id as "unitId"
     from media_item mi join media_server s on s.id = mi.server_id and s.kind = 'plex'
       left join media_item sh on sh.server_id = mi.server_id and sh.key = mi.parent_key
     where mi.work_id = $1 and mi.type in ('movie', 'episode')
       and ($2::int is null or mi.season = $2) and ($3::uuid is null or mi.unit_id = $3)`,
    [workId, o.season ?? null, o.unitId ?? null],
  )).rows;
}

/** The person's token for one server: plex.tv hands each account its own. */
async function serverToken(token: string, machineId: string | undefined, f?: Fetch) {
  if (!machineId) return undefined;
  return (await plexResources(token, { fetch: f })).find((r) => r.clientIdentifier === machineId)?.accessToken;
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
        // ponytail: one call per item; Plex also takes a show or season key, if a whole show ever needs one call.
        await withPlex(db, { ...row!, settings: { ...row!.settings, token: access } }, f, async (plex) => {
          for (const it of list) await plex.setWatched(it.key, req.body.watched);
        });
      }
    } catch (e) {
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
