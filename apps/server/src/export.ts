// A person's accounts, history and playlists as one JSON file that any other app can read. docs/EXPORT.md describes it.
//   - /api/me/export: the caller, and the managed profiles under their account
//   - /api/export: everyone here, and what belongs to nobody (from before there were accounts). Admins only
// Titles are named by title, year and public ids (TMDB, IMDb, TheTVDB, MusicBrainz), never by an id or a path of this
// server, which mean nothing anywhere else. There is no password, PIN, key, token or linked account in the file.
// The caller's own limits apply to everything in it: a title they may not see is left out, whoever's history it is in.
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { canUseMusic, scopeFor, withinScope, type Scope } from './access.ts';
import { can, type User } from './auth.ts';

export const FORMAT = 'household-media-export';
export const VERSION = 1;

type Ids = Record<string, string>;
type Work = { kind: string; title: string; year: number | null; ids: Ids };
type Unit = { season: number | null; episode: number | null; title: string | null; ids: Ids };
type Person = { id: string; name: string; email: string | null; profileOf: string | null; admin: boolean; ratingLimit: string | null };
type Ref = { workId: string | null; unitId: string | null };
type Play = Ref & {
  type: 'movie' | 'episode' | 'track'; title: string; showTitle: string | null; albumTitle: string | null; season: number | null; episode: number | null;
  startedAt: Date; stoppedAt: Date | null; watchedMs: number | null; positionMs: number | null; durationMs: number | null; finished: boolean;
};
type Watched = Ref & { watched: boolean; watchedAt: Date | null; positionMs: number; durationMs: number | null; updatedAt: Date };

const IDS = `select coalesce(jsonb_object_agg(provider, value), '{}') from (select distinct on (provider) provider, value from external_id`;
const PUBLIC_IDS = `status = 'current' and provider in ('tmdb', 'imdb', 'tvdb', 'musicbrainz') order by provider, namespace = 'recording' desc, first_seen) e`; // a song is best known by its recording

/** What each title and episode is called outside this server. A title merged into another goes by that one's name and limits. One the scope hides is missing from `works`. */
async function describe(db: pg.Pool, refs: Ref[], scope: Scope) {
  const uniq = (ids: (string | null)[]) => [...new Set(ids.filter((id) => id !== null))];
  const [works, units] = await Promise.all([
    db.query<Work & { id: string }>(
      `select o.id, w.kind, w.title, w.year, (${IDS} where work_id = w.id and unit_id is null and ${PUBLIC_IDS}) as ids
         from work o join work w on w.id = coalesce(o.merged_into, o.id) where o.id = any ($1::uuid[]) and ${withinScope('$2')}`, [uniq(refs.map((r) => r.workId)), scope]),
    db.query<Unit & { id: string }>(
      `select u.id, u.title, (u.numbering->'aired'->>'season')::int as season, (u.numbering->'aired'->>'episode')::int as episode,
              (${IDS} where unit_id = u.id and ${PUBLIC_IDS}) as ids
         from unit u where u.id = any ($1::uuid[])`, [uniq(refs.map((r) => r.unitId))]),
  ]);
  return { works: new Map(works.rows.map((w) => [w.id, w])), units: new Map(units.rows.map((u) => [u.id, u])) };
}
type Names = Awaited<ReturnType<typeof describe>>;

/** A film, show or episode as the file names it; undefined for a title the scope hides. */
function item({ works, units }: Names, ref: Ref) {
  const w = works.get(ref.workId ?? '');
  if (!w) return undefined;
  const u = units.get(ref.unitId ?? '');
  return u
    ? { type: 'episode', show: { title: w.title, year: w.year, ids: w.ids }, season: u.season, episode: u.episode, title: u.title, ids: u.ids }
    : { type: w.kind === 'series' ? 'show' : w.kind, title: w.title, year: w.year, ids: w.ids };
}

function play(names: Names, p: Play, limited: boolean) {
  const known = item(names, p);
  if (!known && (p.workId || limited)) return []; // hidden from the caller, or matched to no title, so nobody can say it is not
  const u = names.units.get(p.unitId ?? '');
  // Named by what was played, not by what it matched: often only the show or the album is known, or no number for the episode.
  const what = p.type === 'track' ? { type: 'track', title: p.title, artist: p.showTitle, album: p.albumTitle, ids: { ...(known?.type === 'track' && known.ids), ...u?.ids } }
    : p.type === 'movie' ? known ?? { type: 'movie', title: p.title, year: null, ids: {} }
    : {
        type: 'episode', show: known && 'show' in known ? known.show : known ? { title: known.title, year: known.year, ids: known.ids } : { title: p.showTitle, year: null, ids: {} },
        season: u?.season ?? p.season, episode: u?.episode ?? p.episode, title: u?.title ?? p.title, ids: u?.ids ?? {},
      };
  return [{ item: what, startedAt: p.startedAt, stoppedAt: p.stoppedAt, playedMs: p.watchedMs, positionMs: p.positionMs, durationMs: p.durationMs, finished: p.finished }];
}

const mbid = (id: string | null) => (id ? { musicbrainz: id } : {});

/**
 * History, playlists and likes of one person, or with null of nobody: what was played and made with no accounts, and
 * the music playlists of people since removed.
 */
async function owned(db: pg.Pool, userId: string | null, scope: Scope, music: boolean) {
  const plays = await db.query<Play>(
    `select h.work_id as "workId", h.unit_id as "unitId", h.media_type as type, h.title, h.show_title as "showTitle", h.album_title as "albumTitle", h.season, h.episode,
            h.started_at as "startedAt", h.stopped_at as "stoppedAt", h.watched_ms::float8 as "watchedMs", h.position_ms as "positionMs", h.duration_ms as "durationMs", h.complete as finished
       from play_history h
      where h.account in (select a from app_user u, unnest(array[u.plex_id, u.jellyfin_id, 'muse:' || u.id::text]) a where u.id = $1::uuid union all select 'muse:local' where $1::uuid is null)
        and h.media_type in ('movie', 'episode', 'track') and ($2 or h.media_type <> 'track') order by h.started_at, h.id`, [userId, music]);
  const videos = await db.query<{ name: string; createdAt: Date; updatedAt: Date; items: Ref[] }>(
      `select name, created_at as "createdAt", updated_at as "updatedAt",
              (select coalesce(jsonb_agg(jsonb_build_object('workId', i.work_id, 'unitId', i.unit_id) order by i.position, i.id), '[]') from video_playlist_item i where i.playlist_id = p.id) as items
         from video_playlist p where owner_id is not distinct from $1::uuid order by created_at, id`, [userId]);
  const songs = await db.query(
      `select title as name, description, created_at as "createdAt", updated_at as "updatedAt",
              (select coalesce(jsonb_agg(jsonb_build_object('type', 'track', 'title', t.title, 'artist', t.artist_name, 'album', t.album_title, 'durationMs', t.duration_ms,
                 'ids', case when t.mbid is null then '{}'::jsonb else jsonb_build_object('musicbrainz', t.mbid) end) order by t.position, t.id), '[]')
                 from music_playlist_track t where t.playlist_id = p.id) as items
         from music_playlist p where $2 and owner_id is not distinct from $1::uuid order by created_at, id`, [userId, music]);
  const likes = await db.query<{ kind: string; title: string; artist: string | null; album: string | null; rating: number | null; mbid: string | null; at: Date }>(
      `select kind, title, artist_name as artist, album_title as album, rating, case when kind = 'album' then coalesce(album_mbid, mbid) else mbid end as mbid, created_at as at
         from music_like where $2 and user_id is not distinct from $1::uuid order by created_at, target_id`, [userId, music]);
  const names = await describe(db, [...plays.rows, ...videos.rows.flatMap((p) => p.items)], scope);
  return {
    history: plays.rows.flatMap((p) => play(names, p, !!scope)),
    playlists: [
      ...videos.rows.map((p) => ({ kind: 'video', ...p, items: p.items.flatMap((i) => item(names, i) ?? []) })),
      ...songs.rows.map((p) => ({ kind: 'music', ...p })),
    ],
    likes: likes.rows.map((l) => ({ item: { type: l.kind, title: l.title, artist: l.artist, album: l.album, ids: mbid(l.mbid) }, rating: l.rating, likedAt: l.at })),
  };
}

async function person(db: pg.Pool, { id, ...account }: Person, scope: Scope, music: boolean) {
  const states = await db.query<Watched>(
      `select work_id as "workId", unit_id as "unitId", watched, watched_at as "watchedAt", position_ms as "positionMs", duration_ms as "durationMs", updated_at as "updatedAt"
         from watch_state where user_id = $1 and (watched or position_ms > 0) order by updated_at, item_id`, [id]);
  const ratings = await db.query<Ref & { rating: number; ratedAt: Date }>(`select work_id as "workId", null as "unitId", rating, rated_at as "ratedAt" from user_rating where user_id = $1 and rating is not null order by rated_at, work_id`, [id]);
  // Its titles need not be in the library, so there is nothing to check a person's limits against: left out for them.
  const watchlist = await db.query<{ type: string; tmdbId: number; title: string; year: number | null; addedAt: Date }>(
      `select type, tmdb_id as "tmdbId", title, year, added_at as "addedAt" from watchlist_item where user_id = $1 and removed_at is null and $2 order by added_at, tmdb_id`, [id, !scope]);
  const names = await describe(db, [...states.rows, ...ratings.rows], scope);
  return {
    ...account,
    watched: states.rows.flatMap(({ workId, unitId, ...s }) => { const i = item(names, { workId, unitId }); return i ? [{ item: i, ...s }] : []; }),
    ratings: ratings.rows.flatMap(({ workId, unitId, ...r }) => { const i = item(names, { workId, unitId }); return i ? [{ item: i, ...r }] : []; }),
    watchlist: watchlist.rows.map((w) => ({ item: { type: w.type === 'tv' ? 'show' : 'movie', title: w.title, year: w.year, ids: { tmdb: String(w.tmdbId) } }, addedAt: w.addedAt })),
    ...await owned(db, id, scope, music),
  };
}

/** The file, one person at a time, and one query at a time, so a big household neither fills the memory nor takes every connection. It is only valid JSON once complete. */
async function* write(db: pg.Pool, people: Person[], user: User | undefined, everyone: boolean) {
  const scope = scopeFor(user);
  const music = await canUseMusic(db, user);
  yield `{"format":${JSON.stringify(FORMAT)},"version":${VERSION},"exportedAt":${JSON.stringify(new Date())},"people":[`;
  for (const [n, p] of people.entries()) yield (n ? ',' : '') + JSON.stringify(await person(db, p, scope, music));
  yield `],"shared":${JSON.stringify(everyone ? await owned(db, null, scope, music) : { history: [], playlists: [], likes: [] })}}`;
}

export function exportRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  /** Everyone, or with an id that account and its managed profiles. Holders come before the profiles that name them. */
  const people = async (account: string | null) => (await db.query<Person>(
    `select u.id, u.username as name, u.email, h.username as "profileOf", 'admin' = any (u.roles) as admin, u.rating_cap as "ratingLimit"
       from app_user u left join app_user h on h.id = u.parent_id
      where $1::uuid is null or u.id = $1 or u.parent_id = $1 order by u.parent_id is not null, u.created_at, u.id`, [account])).rows;
  const send = (reply: FastifyReply, list: Person[], user: User | undefined, everyone: boolean) => reply
    .header('content-type', 'application/json; charset=utf-8')
    .header('content-disposition', `attachment; filename="media-export-${new Date().toISOString().slice(0, 10)}.json"`)
    .header('cache-control', 'no-store')
    .send(Readable.from(write(db, list, user, everyone)));

  app.get('/api/me/export', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    return send(reply, await people(req.user.id), req.user, false);
  });
  app.get('/api/export', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can export everyone' });
    return send(reply, await people(null), req.user, true);
  });
}
