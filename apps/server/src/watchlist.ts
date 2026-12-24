// Watchlists: what each person means to watch. Added in MUSE or on Plex, kept in step both ways while Plex is linked,
// and (for people who turn it on) turned into requests.
import { cachedJson } from '@muse/cache';
import { explainFailure } from './explain.ts';
import { createHash } from 'node:crypto';
import type { Tmdb } from '@muse/metadata';
import { HttpError, plexMatch, plexWatchlistCheck, plexWatchlistSet, type Fetch } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { USER_COLS, type User } from './auth.ts';
import { plexClientId, userPlexToken } from './identity.ts';
import { enqueue, getSetting, metadataCooldownRemainingMs, raise, resolve, setSetting } from './jobs.ts';
import { saveTmdbRecord, type TmdbType } from './library.ts';
import { createRequest } from './routes-people.ts';
import { syncTraktWatchlist, traktWatchlistSet, type TraktClient } from './trakt.ts';

type Row = { type: TmdbType; tmdb_id: number; title: string; plex_key: string | null; on_trakt: boolean; removed_at: Date | null };
type Details = { id: number; title?: string; name?: string; release_date?: string; first_air_date?: string };
const key = (type: string, tmdbId: number) => `${type}:${tmdbId}`;

/** TMDB details for a title, kept in source_record so posters and overviews show. Missing TMDB isn't fatal. */
async function details(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  type: TmdbType,
  tmdbId: number,
  opts: { hasDirectTmdbKey?: boolean } = {},
): Promise<Details | undefined> {
  const known = (await db.query<{ payload: Details }>(`select payload from source_record where provider = 'tmdb' and namespace = $1 and value = $2`, [type, String(tmdbId)])).rows[0]?.payload;
  if (known) return known;
  // Always check saved api_cache before deciding whether a live TMDB call is allowed during cooldown.
  const cached = (await db.query<{ body: Details }>(
    `select body from api_cache where key = $1 limit 1`,
    [`tmdb:/${type}/${tmdbId}?`],
  ).catch(() => ({ rows: [] as { body: Details }[] }))).rows[0]?.body;
  if (cached && typeof cached.id === 'number') {
    await saveTmdbRecord(db, type, cached as Parameters<typeof saveTmdbRecord>[2]).catch(() => undefined);
    return cached;
  }
  if (!tmdb) return undefined;
  if (!opts.hasDirectTmdbKey && metadataCooldownRemainingMs(db) > 0) return undefined;
  try {
    const d = await cachedJson<Details>(db, `/${type}/${tmdbId}`, {}, () => tmdb.get<Details>(`/${type}/${tmdbId}`), 'tmdb');
    await saveTmdbRecord(db, type, d as Parameters<typeof saveTmdbRecord>[2]);
    return d;
  } catch {
    return undefined;
  }
}

/** One person's watchlist against their Plex watchlist: each side's adds and removals reach the other. */
export async function syncPlexWatchlist(db: pg.Pool, userId: string, token: string, tmdb?: Tmdb, f?: Fetch, opts: { hasDirectTmdbKey?: boolean } = {}) {
  const o = { clientId: await plexClientId(db), fetch: f };
  const rows = (await db.query<Row>(`select type, tmdb_id, title, plex_key, on_trakt, removed_at from watchlist_item where user_id = $1`, [userId])).rows;
  const hasPendingLocalChanges = rows.some((r) => Boolean(r.removed_at) || !r.plex_key);
  const etagKey = `watchlist.etag:${userId}`;
  const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 16);
  const savedEtag = hasPendingLocalChanges ? undefined : await getSetting<{ etag?: string; tokenHash?: string } | string>(db, etagKey);
  const prevEtag = typeof savedEtag === 'object' && savedEtag && savedEtag.tokenHash === tokenHash ? savedEtag.etag : undefined;
  const checked = await plexWatchlistCheck(token, { ...o, etag: prevEtag });
  if (checked.notModified) return;

  const onPlex = new Map<string, { ratingKey: string; title: string; year?: number; type: TmdbType; tmdbId: number }>();
  for (const it of checked.items) {
    const tmdbId = Number(it.aliases.find((a) => a.provider === 'tmdb')?.value);
    const type = it.type === 'movie' ? 'movie' : it.type === 'show' ? 'tv' : undefined;
    if (type && tmdbId) onPlex.set(key(type, tmdbId), { ratingKey: it.ratingKey, title: it.title, year: it.year, type, tmdbId }); // ponytail: titles without a TMDB ID stay on Plex only
  }
  let mutatedPlex = false;
  const where = `user_id = $1 and type = $2 and tmdb_id = $3`;
  for (const r of rows) {
    const k = key(r.type, r.tmdb_id);
    const there = onPlex.get(k);
    onPlex.delete(k);
    if (r.removed_at) {
      // Removed in MUSE: take it off Plex too, then forget it (once Trakt has let it go as well).
      if (there) {
        await plexWatchlistSet(token, there.ratingKey, false, o);
        mutatedPlex = true;
      }
      if (r.on_trakt) await db.query(`update watchlist_item set plex_key = null where ${where}`, [userId, r.type, r.tmdb_id]);
      else await db.query(`delete from watchlist_item where ${where}`, [userId, r.type, r.tmdb_id]);
    } else if (there) {
      if (r.plex_key !== there.ratingKey) await db.query(`update watchlist_item set plex_key = $4 where ${where}`, [userId, r.type, r.tmdb_id, there.ratingKey]);
    } else if (r.plex_key) {
      // It was on Plex and isn't now: removed there. Off Trakt too (its sync deletes it), else gone.
      if (r.on_trakt) await db.query(`update watchlist_item set removed_at = now(), plex_key = null where ${where}`, [userId, r.type, r.tmdb_id]);
      else await db.query(`delete from watchlist_item where ${where}`, [userId, r.type, r.tmdb_id]);
    } else {
      // Only in MUSE so far: put it on Plex.
      const rk = await plexMatch(token, r.type, r.tmdb_id, o);
      if (rk) {
        await plexWatchlistSet(token, rk, true, o);
        mutatedPlex = true;
        await db.query(`update watchlist_item set plex_key = $4 where ${where}`, [userId, r.type, r.tmdb_id, rk]);
      }
    }
  }
  // New on Plex.
  for (const it of onPlex.values()) {
    await db.query(
      `insert into watchlist_item (user_id, type, tmdb_id, title, year, source, plex_key) values ($1, $2, $3, $4, $5, 'plex', $6) on conflict do nothing`,
      [userId, it.type, it.tmdbId, it.title, it.year ?? null, it.ratingKey],
    );
    await details(db, tmdb, it.type, it.tmdbId, opts);
  }
  // Persist ETag only after full reconciliation succeeds, and drop it if we mutated Plex or Plex stopped sending a single-page ETag.
  if (mutatedPlex || !checked.etag) {
    await db.query(`delete from setting where key = $1`, [etagKey]);
  } else {
    await setSetting(db, etagKey, { etag: checked.etag, tokenHash });
  }
}

/**
 * Every half hour (and after a Plex sign-in): each linked person's watchlist is synced with Plex, then for people who
 * turned it on, anything on their watchlist not asked for yet becomes a request with their own permissions, quota and
 * rating cap. Each title is tried once, unless the quota was full.
 */
export async function syncWatchlists(db: pg.Pool, tmdb: Tmdb | undefined, f?: Fetch, t?: TraktClient, opts: { hasDirectTmdbKey?: boolean } = {}) {
  // Trakt first, for everyone connected to it.
  if (t) {
    const { rows } = await db.query<{ user_id: string; username: string }>(`select i.user_id, u.username from identity i join app_user u on u.id = i.user_id where i.provider = 'trakt' and i.token is not null`);
    for (const u of rows) {
      try {
        await syncTraktWatchlist(db, t, u.user_id);
        await resolve(db, `watchlist-trakt:${u.user_id}`);
      } catch (err) {
        await raise(db, { kind: 'watchlist', title: `Can’t reach ${u.username}’s Trakt watchlist`, cause: err, detail: explainFailure(err, 'trakt'), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `watchlist-trakt:${u.user_id}` });
      }
    }
  }
  const { rows: linked } = await db.query<{ id: string; username: string }>(
    `select u.id, u.username from app_user u join identity i on i.user_id = u.id and i.provider = 'plex' and i.token is not null`);
  for (const u of linked) {
    const token = await userPlexToken(db, u.id);
    if (!token) continue;
    try {
      await syncPlexWatchlist(db, u.id, token, tmdb, f, opts);
      await resolve(db, `watchlist:${u.id}`);
    } catch (err) {
      if (!(err instanceof HttpError) && !(err instanceof TypeError)) throw err; // TypeError: plex.tv unreachable
      await raise(db, { kind: 'watchlist', title: `Can’t reach ${u.username}’s Plex watchlist`, cause: err, detail: explainFailure(err, 'plex-user'), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `watchlist:${u.id}` });
    }
  }
  if (!tmdb) return;
  const { rows: users } = await db.query<User>(`select ${USER_COLS} from app_user where exists (select 1 from setting where key = 'watchlist:' || app_user.id and value = 'true'::jsonb)`);
  for (const u of users) {
    // Titles the old Plex-only sync already asked for (it kept them in a setting).
    const seen = new Set((await getSetting<string[]>(db, `watchlist.seen:${u.id}`)) ?? []);
    const todo = (await db.query<Row>(`select type, tmdb_id, title from watchlist_item where user_id = $1 and not requested and removed_at is null order by added_at`, [u.id])).rows;
    for (const it of todo) {
      const owned = seen.has(key(it.type, it.tmdb_id)) || (await db.query(
        `select 1 from external_id e join work w on w.id = e.work_id where e.provider = 'tmdb' and e.namespace = $1 and e.value = $2 and w.added_at is not null`, [it.type, String(it.tmdb_id)])).rowCount;
      const r = owned ? { code: 200 } : await createRequest(db, tmdb, f, u, { type: it.type, tmdbId: it.tmdb_id, note: 'From their watchlist' }).catch(() => ({ code: 500 }));
      if (r.code !== 429 && r.code !== 500) await db.query(`update watchlist_item set requested = true where user_id = $1 and type = $2 and tmdb_id = $3`, [u.id, it.type, it.tmdb_id]);
    }
  }
}

const SYNC_EVERY = 5 * 60_000;

export function watchlistRoutes(app: FastifyInstance, { db, tmdb, fetch: f, t, hasDirectTmdbKey }: { db: pg.Pool; tmdb?: Tmdb; fetch?: Fetch; t?: TraktClient; hasDirectTmdbKey?: boolean }) {
  const params = { type: 'object', required: ['type', 'tmdbId'], properties: { type: { enum: ['movie', 'tv'] }, tmdbId: { type: 'integer', minimum: 1 } } } as const;

  /** Your watchlist, newest first, with TMDB artwork where MUSE has it. Opening it pulls in Plex changes (at most every 5 minutes). */
  app.get('/api/watchlist', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const last = await getSetting<number>(db, `watchlist.synced:${req.user.id}`);
    if ((!last || Date.now() - last > SYNC_EVERY) && (await userPlexToken(db, req.user.id))) {
      await setSetting(db, `watchlist.synced:${req.user.id}`, Date.now());
      await enqueue(db, 'sync-watchlists', {}, { dedupeKey: 'sync-watchlists' });
    }
    return (await db.query(
      `select w.type, w.tmdb_id as "tmdbId", coalesce(s.payload->>'title', s.payload->>'name', w.title) as title, w.year, w.added_at as "addedAt", w.source,
              w.plex_key is not null as "onPlex", w.on_trakt as "onTrakt", s.payload->>'poster_path' as "posterPath", s.payload->>'backdrop_path' as "backdropPath", s.payload->>'overview' as overview
       from watchlist_item w left join source_record s on s.provider = 'tmdb' and s.namespace = w.type and s.value = w.tmdb_id::text
       where w.user_id = $1 and w.removed_at is null order by w.added_at desc`, [req.user.id])).rows;
  });

  /** Add to your watchlist (and to your Plex watchlist, when Plex is linked). */
  app.put<{ Params: { type: TmdbType; tmdbId: number }; Body: { title?: string; year?: number } | null }>('/api/watchlist/:type/:tmdbId', {
    schema: { params, body: { type: ['object', 'null'], additionalProperties: false, properties: { title: { type: 'string', maxLength: 300 }, year: { type: 'integer' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { type, tmdbId } = req.params;
    const d = await details(db, tmdb, type, tmdbId, { hasDirectTmdbKey });
    const title = d?.title ?? d?.name ?? req.body?.title;
    if (!title) return reply.code(404).send({ error: 'MUSE can’t find this title' });
    const date = d?.release_date || d?.first_air_date;
    await db.query(
      `insert into watchlist_item (user_id, type, tmdb_id, title, year) values ($1, $2, $3, $4, $5)
       on conflict (user_id, type, tmdb_id) do update set removed_at = null, added_at = case when watchlist_item.removed_at is null then watchlist_item.added_at else now() end`,
      [req.user.id, type, tmdbId, title, date ? Number(date.slice(0, 4)) : req.body?.year ?? null],
    );
    const token = await userPlexToken(db, req.user.id);
    let onPlex = false;
    if (token) {
      // Straight onto Plex too; if Plex doesn't answer, the next sync tries again.
      try {
        const o = { clientId: await plexClientId(db), fetch: f };
        const rk = await plexMatch(token, type, tmdbId, o);
        if (rk) {
          await plexWatchlistSet(token, rk, true, o);
          await db.query(`update watchlist_item set plex_key = $4 where user_id = $1 and type = $2 and tmdb_id = $3`, [req.user.id, type, tmdbId, rk]);
          onPlex = true;
        }
      } catch { /* the sync retries */ }
    }
    if (t && (await t.token(req.user.id).catch(() => undefined))) {
      try {
        await traktWatchlistSet(t, req.user.id, [{ type, tmdbId }], true);
        await db.query(`update watchlist_item set on_trakt = true where user_id = $1 and type = $2 and tmdb_id = $3`, [req.user.id, type, tmdbId]);
      } catch { /* the sync retries */ }
    }
    if (await getSetting<boolean>(db, `watchlist:${req.user.id}`)) await enqueue(db, 'sync-watchlists', {}, { dedupeKey: 'sync-watchlists' });
    return { type, tmdbId, title, onPlex };
  });

  /** Take it off your watchlist (and off Plex's). */
  app.delete<{ Params: { type: TmdbType; tmdbId: number } }>('/api/watchlist/:type/:tmdbId', { schema: { params } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { type, tmdbId } = req.params;
    const where = `user_id = $1 and type = $2 and tmdb_id = $3`;
    const r = (await db.query<{ plex_key: string | null; on_trakt: boolean }>(`select plex_key, on_trakt from watchlist_item where ${where} and removed_at is null`, [req.user.id, type, tmdbId])).rows[0];
    if (!r) return reply.code(404).send({ error: 'It isn’t on your watchlist' });
    // Off Plex and Trakt too. Whichever doesn't answer, the next sync takes it off there (the row waits until then).
    let plexKey = r.plex_key;
    let onTrakt = r.on_trakt;
    const token = r.plex_key ? await userPlexToken(db, req.user.id) : undefined;
    if (token && r.plex_key) {
      try {
        await plexWatchlistSet(token, r.plex_key, false, { clientId: await plexClientId(db), fetch: f });
        plexKey = null;
      } catch { /* the sync retries */ }
    } else plexKey = null;
    if (onTrakt && t) {
      try {
        await traktWatchlistSet(t, req.user.id, [{ type, tmdbId }], false);
        onTrakt = false;
      } catch { /* the sync retries */ }
    } else onTrakt = false;
    if (plexKey || onTrakt) await db.query(`update watchlist_item set removed_at = now(), plex_key = $4, on_trakt = $5 where ${where}`, [req.user.id, type, tmdbId, plexKey, onTrakt]);
    else await db.query(`delete from watchlist_item where ${where}`, [req.user.id, type, tmdbId]);
    return reply.code(204).send();
  });
}
