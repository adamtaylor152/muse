// Movie Franchises / TMDB Collections ("Complete the Series" — Radarr Collections replacement).
import { cachedJson } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { logActivity, metadataCooldownRemainingMs } from './jobs.ts';
import { addToLibrary } from './library.ts';

type TmdbCollectionPart = {
  id: number;
  title?: string;
  release_date?: string;
  poster_path?: string | null;
};

type TmdbCollectionPayload = {
  id: number;
  name?: string;
  overview?: string | null;
  poster_path?: string | null;
  backdrop_path?: string | null;
  parts?: TmdbCollectionPart[];
};

export type FranchisePart = {
  tmdbId: number;
  title: string;
  year: number | null;
  releaseDate: string | null;
  posterPath: string | null;
  inLibrary: boolean;
  workId: string | null;
  status: 'available' | 'wanted' | 'skipped' | 'missing';
  resolution: string | null;
};

export type FranchiseSummary = {
  id: number;
  name: string;
  posterPath: string | null;
  backdropPath: string | null;
  monitored: boolean;
  ownedCount: number;
  inLibraryCount: number;
  totalCount: number;
  missingCount: number;
  parts: FranchisePart[];
};

async function fetchCollection(db: pg.Pool, tmdb: Tmdb | undefined, collectionId: number, opts: { fresh?: boolean } = {}): Promise<TmdbCollectionPayload | null> {
  const path = `/collection/${collectionId}`;
  const cacheKey = `list:${path}?`;
  const readCached = async () =>
    (await db.query<{ body: TmdbCollectionPayload }>(
      `select body from api_cache where key = $1 limit 1`,
      [cacheKey],
    ).catch(() => ({ rows: [] as { body: TmdbCollectionPayload }[] }))).rows[0]?.body ?? null;

  // Always serve saved collection data when TMDB is unavailable or cooling down.
  if (!tmdb || (!opts.fresh && metadataCooldownRemainingMs(db) > 0)) {
    return readCached();
  }
  if (opts.fresh) {
    const live = await tmdb.get<TmdbCollectionPayload>(path).catch(() => null);
    if (live) {
      await db.query(
        `insert into api_cache (key, body) values ($1, $2)
         on conflict (key) do update set body = excluded.body, fetched_at = now()`,
        [cacheKey, JSON.stringify(live)],
      ).catch(() => undefined);
      return live;
    }
    return readCached();
  }
  return cachedJson<TmdbCollectionPayload>(db, path, {}, () => tmdb.get(path), 'list').catch(() => null);
}

/** Lists all TMDB movie franchises present in the user's library (or explicitly monitored), enriched with missing parts. */
export async function listFranchises(db: pg.Pool, tmdb?: Tmdb): Promise<FranchiseSummary[]> {
  const [{ rows: movies }, { rows: monitors }] = await Promise.all([
    db.query<{
      workId: string; tmdbId: string; title: string; year: number | null; monitored: boolean;
      posterPath: string | null; files: number; resolution: string | null;
      collectionId: number; collectionName: string; collectionPoster: string | null; collectionBackdrop: string | null;
    }>(
      `select w.id as "workId", e.value as "tmdbId", w.title, w.year, w.monitored,
              coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as "posterPath",
              (select count(*) from file f where f.work_id = w.id)::int as files,
              (select f.facts->>'resolution' from file f where f.work_id = w.id and f.facts ? 'resolution' limit 1) as resolution,
              (s.payload->'belongs_to_collection'->>'id')::int as "collectionId",
              s.payload->'belongs_to_collection'->>'name' as "collectionName",
              s.payload->'belongs_to_collection'->>'poster_path' as "collectionPoster",
              s.payload->'belongs_to_collection'->>'backdrop_path' as "collectionBackdrop"
       from work w
       join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.namespace = 'movie' and e.status = 'current'
       join source_record s on s.provider = 'tmdb' and s.namespace = 'movie' and s.value = e.value
       where w.added_at is not null and w.status = 'active' and w.kind = 'movie'
         and s.payload->'belongs_to_collection'->>'id' is not null`,
    ),
    db.query<{ tmdb_collection_id: number; name: string; poster_path: string | null; backdrop_path: string | null; monitored: boolean }>(
      `select tmdb_collection_id, name, poster_path, backdrop_path, monitored from movie_collection_monitor`,
    ),
  ]);

  const byTmdbMovie = new Map(movies.map((m) => [Number(m.tmdbId), m]));
  const monitorById = new Map(monitors.map((m) => [m.tmdb_collection_id, m]));
  const groups = new Map<number, { name: string; posterPath: string | null; backdropPath: string | null; movies: typeof movies }>();

  for (const m of movies) {
    const g = groups.get(m.collectionId) ?? { name: m.collectionName, posterPath: m.collectionPoster, backdropPath: m.collectionBackdrop, movies: [] };
    g.movies.push(m);
    groups.set(m.collectionId, g);
  }
  for (const mon of monitors) {
    if (!groups.has(mon.tmdb_collection_id)) {
      groups.set(mon.tmdb_collection_id, { name: mon.name, posterPath: mon.poster_path, backdropPath: mon.backdrop_path, movies: [] });
    }
  }

  const ids = [...groups.keys()];
  const payloadById = new Map<number, TmdbCollectionPayload | null>();
  // Read all cached collections in one Postgres query first, then cap live uncached fetches per request
  // so large libraries never trigger hundreds of TMDB calls on page load.
  const MAX_UNCACHED_COLLECTION_FETCHES = 8;
  const cacheKeys = ids.map((id) => `list:/collection/${id}?`);
  const { rows: cachedRows } = cacheKeys.length
    ? await db.query<{ key: string; body: TmdbCollectionPayload }>(`select key, body from api_cache where key = any ($1::text[])`, [cacheKeys])
    : { rows: [] };
  const cachedByKey = new Map(cachedRows.map((r) => [r.key, r.body]));
  const uncachedIds: number[] = [];
  for (const id of ids) {
    const hit = cachedByKey.get(`list:/collection/${id}?`);
    if (hit) payloadById.set(id, hit);
    else uncachedIds.push(id);
  }
  const toFetch = metadataCooldownRemainingMs(db) > 0 ? [] : uncachedIds.slice(0, MAX_UNCACHED_COLLECTION_FETCHES);
  let colIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, toFetch.length) }, async () => {
      while (colIdx < toFetch.length) {
        const id = toFetch[colIdx++]!;
        payloadById.set(id, await fetchCollection(db, tmdb, id));
      }
    }),
  );

  const out: FranchiseSummary[] = [];
  for (const [id, g] of groups) {
    const remote = payloadById.get(id);
    const mon = monitorById.get(id);
    const parts: FranchisePart[] = [];
    if (remote?.parts?.length) {
      for (const p of remote.parts) {
        const lib = byTmdbMovie.get(p.id);
        const year = p.release_date ? Number(p.release_date.slice(0, 4)) || null : lib?.year ?? null;
        parts.push({
          tmdbId: p.id,
          title: p.title ?? lib?.title ?? `Movie #${p.id}`,
          year,
          releaseDate: p.release_date || null,
          posterPath: p.poster_path ?? lib?.posterPath ?? null,
          inLibrary: Boolean(lib),
          workId: lib?.workId ?? null,
          status: !lib ? 'missing' : lib.files > 0 ? 'available' : lib.monitored ? 'wanted' : 'skipped',
          resolution: lib?.resolution ?? null,
        });
      }
    } else {
      for (const m of g.movies) {
        parts.push({
          tmdbId: Number(m.tmdbId),
          title: m.title,
          year: m.year,
          releaseDate: m.year ? `${m.year}-01-01` : null,
          posterPath: m.posterPath,
          inLibrary: true,
          workId: m.workId,
          status: m.files > 0 ? 'available' : m.monitored ? 'wanted' : 'skipped',
          resolution: m.resolution,
        });
      }
    }
    parts.sort((a, b) => (a.releaseDate ?? '9999').localeCompare(b.releaseDate ?? '9999') || a.title.localeCompare(b.title));
    const ownedCount = parts.filter((p) => p.status === 'available').length;
    const inLibraryCount = parts.filter((p) => p.inLibrary).length;
    const totalCount = parts.length;
    const missingCount = parts.filter((p) => !p.inLibrary).length;
    out.push({
      id,
      name: remote?.name ?? mon?.name ?? g.name,
      posterPath: remote?.poster_path ?? mon?.poster_path ?? g.posterPath,
      backdropPath: remote?.backdrop_path ?? mon?.backdrop_path ?? g.backdropPath,
      monitored: Boolean(mon?.monitored),
      ownedCount,
      inLibraryCount,
      totalCount,
      missingCount,
      parts,
    });
  }

  out.sort((a, b) => Number(b.missingCount > 0) - Number(a.missingCount > 0) || b.totalCount - a.totalCount || a.name.localeCompare(b.name));
  return out;
}

export function franchiseRoutes(app: FastifyInstance, { db, tmdb }: { db: pg.Pool; tmdb?: Tmdb }) {
  app.get('/api/franchises', async () => listFranchises(db, tmdb));

  /** Admin: monitor or unmonitor a TMDB movie franchise, and optionally add & search all missing sequels right away. */
  app.post<{
    Params: { collectionId: string };
    Body: { monitored: boolean; addMissing?: boolean; name?: string; targetId?: string | null; rootFolderId?: string | null };
  }>('/api/franchises/:collectionId/monitor', {
    schema: {
      params: { type: 'object', properties: { collectionId: { type: 'string', pattern: '^\\d+$' } } },
      body: {
        type: 'object',
        required: ['monitored'],
        additionalProperties: false,
        properties: {
          monitored: { type: 'boolean' },
          addMissing: { type: 'boolean' },
          name: { type: 'string', maxLength: 200 },
          targetId: { type: ['string', 'null'], format: 'uuid' },
          rootFolderId: { type: ['string', 'null'], format: 'uuid' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can monitor movie franchises' });
    const colId = Number(req.params.collectionId);
    const remote = await fetchCollection(db, tmdb, colId);
    const name = remote?.name ?? req.body.name ?? `Collection #${colId}`;

    await db.query(
      `insert into movie_collection_monitor (tmdb_collection_id, name, poster_path, backdrop_path, monitored, target_id, root_folder_id)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (tmdb_collection_id) do update
         set name = excluded.name,
             poster_path = coalesce(excluded.poster_path, movie_collection_monitor.poster_path),
             backdrop_path = coalesce(excluded.backdrop_path, movie_collection_monitor.backdrop_path),
             monitored = excluded.monitored,
             target_id = coalesce(excluded.target_id, movie_collection_monitor.target_id),
             root_folder_id = coalesce(excluded.root_folder_id, movie_collection_monitor.root_folder_id),
             updated_at = now()`,
      [colId, name, remote?.poster_path ?? null, remote?.backdrop_path ?? null, req.body.monitored, req.body.targetId ?? null, req.body.rootFolderId ?? null],
    );

    let added = 0;
    if (req.body.addMissing && remote?.parts?.length && tmdb) {
      const existing = new Set(
        (await db.query<{ value: string }>(
          `select e.value from external_id e join work w on w.id = e.work_id
           where e.provider = 'tmdb' and e.namespace = 'movie' and e.status = 'current' and w.added_at is not null and w.status = 'active'`,
        )).rows.map((r) => Number(r.value)),
      );
      for (const part of remote.parts) {
        if (existing.has(part.id)) continue;
        const entry = await addToLibrary(db, tmdb, 'movie', part.id, {
          targetId: req.body.targetId ?? null,
          rootFolderId: req.body.rootFolderId ?? null,
        }).catch(() => null);
        if (!entry) continue;
        existing.add(part.id);
        added++;
      }
      if (added) await logActivity(db, { kind: 'collection', message: `Added ${added} missing movie${added === 1 ? '' : 's'} from ${name}` });
    }

    return { ok: true, collectionId: colId, name, monitored: req.body.monitored, added };
  });
}

/** Daily background sync: checks every monitored TMDB movie franchise and adds/searches any missing sequels. */
export async function syncMonitoredFranchises(db: pg.Pool, tmdb?: Tmdb): Promise<{ franchises: number; added: number }> {
  if (!tmdb) return { franchises: 0, added: 0 };
  const { rows: monitored } = await db.query<{ tmdb_collection_id: number; name: string; target_id: string | null; root_folder_id: string | null }>(
    `select tmdb_collection_id, name, target_id, root_folder_id from movie_collection_monitor where monitored = true`,
  );
  if (!monitored.length) return { franchises: 0, added: 0 };
  const existing = new Set(
    (await db.query<{ value: string }>(
      `select e.value from external_id e join work w on w.id = e.work_id
       where e.provider = 'tmdb' and e.namespace = 'movie' and e.status = 'current' and w.added_at is not null and w.status = 'active'`,
    )).rows.map((r) => Number(r.value)),
  );
  let added = 0;
  for (const mon of monitored) {
    const coolingDown = metadataCooldownRemainingMs(db) > 0;
    const remote = await fetchCollection(db, tmdb, mon.tmdb_collection_id, { fresh: !coolingDown });
    if (!remote?.parts?.length) continue;
    let addedHere = 0;
    for (const part of remote.parts) {
      if (existing.has(part.id)) continue;
      const entry = await addToLibrary(db, tmdb, 'movie', part.id, {
        targetId: mon.target_id,
        rootFolderId: mon.root_folder_id,
      }).catch(() => null);
      if (!entry) continue;
      existing.add(part.id);
      added++;
      addedHere++;
    }
    if (addedHere) {
      await logActivity(db, { kind: 'collection', message: `Franchise sync added ${addedHere} new movie${addedHere === 1 ? '' : 's'} from ${mon.name}` });
    }
  }
  return { franchises: monitored.length, added };
}
