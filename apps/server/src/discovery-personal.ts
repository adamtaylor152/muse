// Personalized "For You" Discovery + Household Movie Night / Watch-Together Picker:
// Uses real Plex/Jellyfin play history + library metadata + multi-user rating caps to deliver
// personalized taste shelves and collaborative household watch picks with direct Play links.
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { playUrlFor } from './routes-mediaserver.ts';
import { allowedRatings, capTop, withinCap } from './routes-people.ts';

async function playUrlForWork(db: pg.Pool, workId: string): Promise<string | null> {
  const { rows: [m] } = await db.query<{ kind: 'plex' | 'jellyfin' | 'emby' | 'subsonic'; settings: { url: string; token: string; machineId?: string }; key: string }>(
    `select s.kind, s.settings, m.key
     from media_item m join media_server s on s.id = m.server_id
     where m.work_id = $1 order by m.synced_at desc limit 1`,
    [workId],
  );
  if (!m) return null;
  return playUrlFor(m, m.key) ?? null;
}

const RATING_CAP_ORDER = ['G', 'PG', 'PG-13', 'R', 'NC-17'] as const;

/** Intersects multiple users' rating caps so the strictest cap in the room wins for Movie Night. */
export function strictestRatingCap(caps: (string | null | undefined)[]): string | null {
  let strictestIdx = -1;
  for (const raw of caps) {
    if (!raw) continue;
    const idx = RATING_CAP_ORDER.indexOf(raw.toUpperCase() as (typeof RATING_CAP_ORDER)[number]);
    if (idx >= 0 && (strictestIdx < 0 || idx < strictestIdx)) strictestIdx = idx;
  }
  return strictestIdx >= 0 ? RATING_CAP_ORDER[strictestIdx]! : null;
}

type LibraryPickRow = {
  id: string;
  kind: 'movie' | 'series';
  title: string;
  year: number | null;
  genres: string[];
  certification: string | null;
  runtime: number | null;
  posterPath: string | null;
  backdropPath: string | null;
  rating: number | null;
  overview: string | null;
  tmdbId: string | null;
  addedAt: Date | null;
};

export function discoveryPersonalRoutes(app: FastifyInstance, { db, tmdb }: { db: pg.Pool; tmdb?: Tmdb }) {
  /** Personalized "For You" taste shelves based on the viewer's (or household's) actual watch history. */
  app.get('/api/discover/for-you', async (req) => {
    const allowed = allowedRatings(req.user?.ratingCap);
    const userId = req.user?.id ?? null;

    // Resolve the user's linked media-server account IDs (Plex/Jellyfin) if signed in.
    let accounts: string[] = [];
    if (userId) {
      const { rows: [u] } = await db.query<{ plex_id: string | null; jellyfin_id: string | null }>(
        `select plex_id, jellyfin_id from app_user where id = $1`,
        [userId],
      );
      accounts = [u?.plex_id, u?.jellyfin_id].filter((x): x is string => Boolean(x));
    }

    // 1. Recent completed plays for this user (or whole household when anonymous/no personal plays yet).
    const recentPlaysQuery = (accts: string[]) => db.query<{
      workId: string; title: string; kind: 'movie' | 'series'; genres: string[]; tmdbId: string | null;
    }>(
      `select w.id as "workId", w.title, w.kind, coalesce(w.genres, '{}') as genres,
              (select value from external_id where work_id = w.id and provider = 'tmdb' and status = 'current' limit 1) as "tmdbId"
       from play_history p
       join work w on w.id = p.work_id
       where p.complete and w.kind in ('movie', 'series')
         and ($1::text[] = '{}' or p.account = any ($1::text[]))
       group by w.id
       order by max(p.stopped_at) desc
       limit 25`,
      [accts],
    );

    let { rows: history } = await recentPlaysQuery(accounts);
    let scope: 'personal' | 'household' = accounts.length > 0 && history.length > 0 ? 'personal' : 'household';
    if (!history.length && accounts.length > 0) {
      history = (await recentPlaysQuery([])).rows;
      scope = 'household';
    }

    // Build genre affinity weights from watched titles.
    const genreScores = new Map<string, number>();
    const watchedIds = new Set<string>();
    for (let i = 0; i < history.length; i++) {
      const h = history[i]!;
      watchedIds.add(h.workId);
      const recencyWeight = Math.max(1, 5 - Math.floor(i / 5));
      for (const g of h.genres) genreScores.set(g, (genreScores.get(g) ?? 0) + recencyWeight);
    }
    const topGenres = [...genreScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([g]) => g);

    // 2. Unwatched in-library gems ranked by genre taste affinity + rating.
    const { rows: libraryCandidates } = await db.query<LibraryPickRow>(
      `select w.id, w.kind, w.title, w.year, coalesce(w.genres, '{}') as genres,
              coalesce(tmdb_certification(s.payload), w.metadata->>'certification') as certification,
              coalesce((s.payload->>'runtime')::int, (s.payload->'episode_run_time'->>0)::int) as runtime,
              coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as "posterPath",
              s.payload->>'backdrop_path' as "backdropPath",
              (s.payload->>'vote_average')::float8 as rating,
              s.payload->>'overview' as overview,
              e.value as "tmdbId",
              w.added_at as "addedAt"
       from work w
       left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
       left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
       where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
         and exists (select 1 from file f where f.work_id = w.id)
         and ($1::text[] is null or coalesce(tmdb_certification(s.payload), w.metadata->>'certification') = any ($1::text[]))
       limit 250`,
      [allowed],
    );

    const scoreWork = (w: LibraryPickRow) => {
      let score = 0;
      for (const g of w.genres) score += (genreScores.get(g) ?? 0) * 3;
      if (w.rating) score += w.rating;
      return score;
    };

    const unwatchedLibrary = libraryCandidates
      .filter((w) => !watchedIds.has(w.id))
      .map((w) => ({ ...w, affinityScore: Number(scoreWork(w).toFixed(1)), matchedGenres: w.genres.filter((g) => genreScores.has(g)) }))
      .sort((a, b) => b.affinityScore - a.affinityScore)
      .slice(0, 12);

    // 3. "Because you watched <seed>" shelf — combines library matches + optional TMDB recommendations for 1-click Request/Add.
    const seed = history[0] ?? null;
    const becauseItems: {
      tmdbId: number;
      type: 'movie' | 'tv';
      title: string;
      year: number | null;
      posterPath: string | null;
      rating: number | null;
      inLibrary: boolean;
      workId?: string;
    }[] = [];

    if (seed?.tmdbId && tmdb) {
      const tmdbType = seed.kind === 'movie' ? 'movie' : 'tv';
      const recs = await tmdb.get<{
        results?: { id: number; title?: string; name?: string; release_date?: string; first_air_date?: string; poster_path?: string | null; vote_average?: number }[];
      }>(`/${tmdbType}/${seed.tmdbId}/recommendations`).catch(() => ({ results: [] }));
      const raw = (recs.results ?? []).slice(0, 14);
      const tmdbIds = raw.map((r) => String(r.id));
      const { rows: existing } = tmdbIds.length
        ? await db.query<{ value: string; work_id: string }>(`select value, work_id from external_id where provider = 'tmdb' and value = any ($1::text[]) and status = 'current'`, [tmdbIds])
        : { rows: [] };
      const byTmdb = new Map(existing.map((e) => [e.value, e.work_id]));
      for (const r of raw) {
        const dt = r.release_date || r.first_air_date;
        const wid = byTmdb.get(String(r.id));
        becauseItems.push({
          tmdbId: r.id,
          type: tmdbType,
          title: r.title ?? r.name ?? 'Untitled',
          year: dt ? Number(dt.slice(0, 4)) || null : null,
          posterPath: r.poster_path ?? null,
          rating: r.vote_average ? Number(r.vote_average.toFixed(1)) : null,
          inLibrary: Boolean(wid),
          ...(wid ? { workId: wid } : {}),
        });
      }
    }

    return {
      scope,
      topGenres,
      seedTitle: seed ? { workId: seed.workId, title: seed.title, kind: seed.kind } : null,
      unwatchedForYou: unwatchedLibrary.map((u) => ({
        workId: u.id,
        kind: u.kind,
        title: u.title,
        year: u.year,
        genres: u.genres,
        matchedGenres: u.matchedGenres,
        runtime: u.runtime,
        posterPath: u.posterPath,
        rating: u.rating ? Number(u.rating.toFixed(1)) : null,
        affinityScore: u.affinityScore,
      })),
      becauseYouWatched: becauseItems,
    };
  });

  /** Lists household users available for Movie Night / Watch-Together selection. */
  app.get('/api/movie-night/participants', async () => {
    const { rows } = await db.query<{ id: string; username: string; avatar: string | null; ratingCap: string | null }>(
      `select id, username, avatar, rating_cap as "ratingCap" from app_user order by username asc`,
    );
    return { users: rows };
  });

  /**
   * Household Movie Night / Watch-Together Picker:
   * Intersects all participants' rating caps, excludes titles already watched by any selected member,
   * ranks by shared household taste affinity, and returns a shortlist + direct Play on Plex/Jellyfin link.
   */
  app.post<{
    Body: {
      userIds?: string[];
      kind?: 'movie' | 'series' | 'both';
      genres?: string[];
      maxRuntimeMinutes?: number;
      unwatchedByAll?: boolean;
      seed?: number;
      limit?: number;
    };
  }>('/api/movie-night/pick', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          userIds: { type: 'array', maxItems: 20, items: { type: 'string', format: 'uuid' } },
          kind: { enum: ['movie', 'series', 'both'] },
          genres: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 50 } },
          maxRuntimeMinutes: { type: 'integer', minimum: 15, maximum: 600 },
          unwatchedByAll: { type: 'boolean' },
          seed: { type: 'integer' },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
      },
    },
  }, async (req) => {
    const b = req.body ?? {};
    const participantIds = [...new Set([...(b.userIds ?? []), ...(req.user && !(b.userIds?.length) ? [req.user.id] : [])])];

    const { rows: users } = participantIds.length
      ? await db.query<{ id: string; username: string; rating_cap: string | null; plex_id: string | null; jellyfin_id: string | null }>(
          `select id, username, rating_cap, plex_id, jellyfin_id from app_user where id = any ($1::uuid[])`,
          [participantIds],
        )
      : { rows: [] };

    const effectiveCap = strictestRatingCap([req.user?.ratingCap, ...users.map((u) => u.rating_cap)]);
    const allowed = allowedRatings(effectiveCap);
    const accounts = users.flatMap((u) => [u.plex_id, u.jellyfin_id]).filter((x): x is string => Boolean(x));

    // Watched works + taste genres for the selected participants.
    const { rows: watchedRows } = accounts.length
      ? await db.query<{ work_id: string; genres: string[] }>(
          `select distinct w.id as work_id, coalesce(w.genres, '{}') as genres
           from play_history p join work w on w.id = p.work_id
           where p.complete and p.account = any ($1::text[])`,
          [accounts],
        )
      : { rows: [] };

    const watchedSet = new Set(watchedRows.map((r) => r.work_id));
    const groupGenreScores = new Map<string, number>();
    for (const r of watchedRows) {
      for (const g of r.genres) groupGenreScores.set(g.toLowerCase(), (groupGenreScores.get(g.toLowerCase()) ?? 0) + 1);
    }

    const kinds = b.kind === 'movie' ? ['movie'] : b.kind === 'series' ? ['series'] : ['movie', 'series'];
    const { rows: pool } = await db.query<LibraryPickRow>(
      `select w.id, w.kind, w.title, w.year, coalesce(w.genres, '{}') as genres,
              coalesce(tmdb_certification(s.payload), w.metadata->>'certification') as certification,
              coalesce((s.payload->>'runtime')::int, (s.payload->'episode_run_time'->>0)::int) as runtime,
              coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as "posterPath",
              s.payload->>'backdrop_path' as "backdropPath",
              (s.payload->>'vote_average')::float8 as rating,
              s.payload->>'overview' as overview,
              e.value as "tmdbId",
              w.added_at as "addedAt"
       from work w
       left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
       left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
       where w.added_at is not null and w.status = 'active' and w.kind = any ($1::text[])
         and exists (select 1 from file f where f.work_id = w.id)
         and ($2::text[] is null or coalesce(tmdb_certification(s.payload), w.metadata->>'certification') = any ($2::text[]))
       limit 400`,
      [kinds, allowed],
    );

    const wantedGenres = new Set((b.genres ?? []).map((g) => g.trim().toLowerCase()).filter(Boolean));
    const unwatchedByAll = b.unwatchedByAll ?? true;
    const filtered = pool.filter((w) => {
      if (effectiveCap && !withinCap(w.certification ?? undefined, effectiveCap)) return false;
      if (unwatchedByAll && watchedSet.has(w.id)) return false;
      if (b.maxRuntimeMinutes && w.runtime && w.runtime > b.maxRuntimeMinutes) return false;
      if (wantedGenres.size && !w.genres.some((g) => wantedGenres.has(g.toLowerCase()))) return false;
      return true;
    });

    const seed = b.seed ?? Math.floor(Date.now() / 60_000);
    const jitter = (id: string) => {
      let h = seed;
      for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
      return ((Math.abs(h) % 100) / 100) * 2.5;
    };

    const ranked = filtered
      .map((w) => {
        const taste = w.genres.reduce((s, g) => s + (groupGenreScores.get(g.toLowerCase()) ?? 0), 0);
        const score = taste * 2 + (w.rating ?? 6) + jitter(w.id);
        return { ...w, score };
      })
      .sort((a, b2) => b2.score - a.score)
      .slice(0, b.limit ?? 8);

    const picks = await Promise.all(ranked.map(async (w) => ({
      workId: w.id,
      kind: w.kind,
      title: w.title,
      year: w.year,
      genres: w.genres,
      certification: w.certification,
      runtime: w.runtime,
      posterPath: w.posterPath,
      backdropPath: w.backdropPath,
      rating: w.rating ? Number(w.rating.toFixed(1)) : null,
      overview: w.overview,
      playUrl: await playUrlForWork(db, w.id).catch(() => null),
    })));

    return {
      effectiveRatingCap: effectiveCap,
      capLimit: effectiveCap ? capTop(effectiveCap) : null,
      participants: users.map((u) => ({ id: u.id, username: u.username, ratingCap: u.rating_cap })),
      totalEligible: filtered.length,
      tonightsPick: picks[0] ?? null,
      candidates: picks,
    };
  });

  /** Create a shareable household Movie Night voting session. */
  app.post<{ Body: { title?: string; participantIds?: string[]; candidateWorkIds: string[] } }>('/api/movie-night/sessions', {
    schema: {
      body: {
        type: 'object',
        required: ['candidateWorkIds'],
        additionalProperties: false,
        properties: {
          title: { type: 'string', maxLength: 120 },
          participantIds: { type: 'array', maxItems: 20, items: { type: 'string', format: 'uuid' } },
          candidateWorkIds: { type: 'array', minItems: 2, maxItems: 12, items: { type: 'string', format: 'uuid' } },
        },
      },
    },
  }, async (req, reply) => {
    const ids = [...new Set(req.body.candidateWorkIds)];
    const { rows: works } = await db.query<{ id: string; title: string; year: number | null; kind: string }>(
      `select id, title, year, kind from work where id = any ($1::uuid[])`,
      [ids],
    );
    if (works.length < 2) return reply.code(400).send({ error: 'Pick at least 2 valid library titles for Movie Night' });
    const candidates = works.map((w) => ({ workId: w.id, title: w.title, year: w.year, kind: w.kind }));
    const { rows: [session] } = await db.query<{ id: string; title: string; created_at: Date }>(
      `insert into movie_night_session (title, created_by, participant_ids, candidates) values ($1, $2, $3, $4) returning id, title, created_at`,
      [req.body.title?.trim() || 'Movie Night', req.user?.id ?? null, req.body.participantIds ?? [], JSON.stringify(candidates)],
    );
    return reply.code(201).send({
      id: session!.id,
      title: session!.title,
      candidates,
      votes: {},
      winnerWorkId: null,
      createdAt: session!.created_at.toISOString(),
    });
  });

  app.get('/api/movie-night/sessions', async () => {
    const { rows } = await db.query<{
      id: string; title: string; candidates: { workId: string; title: string; year: number | null; kind: string }[];
      votes: Record<string, string>; winner_work_id: string | null; created_at: Date;
    }>(`select id, title, candidates, votes, winner_work_id, created_at from movie_night_session order by created_at desc limit 10`);
    return {
      sessions: rows.map((r) => ({
        id: r.id,
        title: r.title,
        candidates: r.candidates,
        votes: r.votes,
        winnerWorkId: r.winner_work_id,
        createdAt: r.created_at.toISOString(),
      })),
    };
  });

  /** Cast a household vote in a Movie Night session and compute the live leader. */
  app.post<{ Params: { id: string }; Body: { workId: string; voterName?: string } }>('/api/movie-night/sessions/:id/vote', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        required: ['workId'],
        additionalProperties: false,
        properties: { workId: { type: 'string', format: 'uuid' }, voterName: { type: 'string', minLength: 1, maxLength: 60 } },
      },
    },
  }, async (req, reply) => {
    const { rows: [s] } = await db.query<{
      id: string; candidates: { workId: string; title: string }[]; votes: Record<string, string>;
    }>(`select id, candidates, votes from movie_night_session where id = $1`, [req.params.id]);
    if (!s) return reply.code(404).send({ error: 'Movie Night session not found' });
    if (!s.candidates.some((c) => c.workId === req.body.workId)) {
      return reply.code(400).send({ error: 'That title is not on this Movie Night ballot' });
    }
    const voterKey = req.user?.id ?? req.body.voterName?.trim() ?? 'guest';
    const nextVotes = { ...(s.votes ?? {}), [voterKey]: req.body.workId };
    const counts = new Map<string, number>();
    for (const wid of Object.values(nextVotes)) counts.set(wid, (counts.get(wid) ?? 0) + 1);
    const leader = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

    await db.query(
      `update movie_night_session set votes = $2, winner_work_id = $3, updated_at = now() where id = $1`,
      [s.id, JSON.stringify(nextVotes), leader],
    );
    return {
      id: s.id,
      votes: nextVotes,
      tallies: Object.fromEntries(counts),
      winnerWorkId: leader,
      playUrl: leader ? await playUrlForWork(db, leader).catch(() => null) : null,
    };
  });
}
