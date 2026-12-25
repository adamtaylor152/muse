// Personalized "For You" Discovery + Household Movie Night / Watch-Together Picker:
// Uses real Plex/Jellyfin play history + library metadata + multi-user rating caps to deliver
// personalized taste shelves and collaborative household watch picks with direct Play links.
import { cachedJson } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { scopeFor, shownOn, visibleWorks } from './access.ts';
import { metadataCooldownRemainingMs, publish } from './jobs.ts';
import { playUrlFor } from './routes-mediaserver.ts';
import { allowedRatings, capTop, certification, withinCap } from './routes-people.ts';

async function playUrlForWork(db: pg.Pool, workId: string): Promise<string | null> {
  const { rows: [m] } = await db.query<{ kind: 'plex' | 'jellyfin' | 'emby' | 'subsonic'; settings: { url: string; token: string; machineId?: string }; key: string }>(
    `select s.kind, s.settings, m.key
     from media_item m join media_server s on s.id = m.server_id
     where m.work_id = $1 order by m.seen_at desc limit 1`,
    [workId],
  );
  if (!m) return null;
  return playUrlFor(m, m.key) ?? null;
}

const RATING_CAP_ORDER = ['G', 'PG', 'PG-13', 'R', 'NC-17'] as const;
const TV_TO_MPAA_CAP: Record<string, (typeof RATING_CAP_ORDER)[number]> = {
  'TV-Y': 'G',
  'TV-Y7': 'G',
  'TV-G': 'G',
  'TV-PG': 'PG',
  'TV-14': 'PG-13',
  'TV-MA': 'R',
};

/** Intersects multiple users' rating caps (MPAA and TV) so the strictest cap in the room wins for Movie Night. */
export function strictestRatingCap(caps: (string | null | undefined)[]): string | null {
  let strictestIdx = -1;
  for (const raw of caps) {
    if (!raw) continue;
    const upper = raw.trim().toUpperCase();
    const mapped = TV_TO_MPAA_CAP[upper] ?? upper;
    const idx = RATING_CAP_ORDER.indexOf(mapped as (typeof RATING_CAP_ORDER)[number]);
    if (idx >= 0 && (strictestIdx < 0 || idx < strictestIdx)) strictestIdx = idx;
  }
  return strictestIdx >= 0 ? RATING_CAP_ORDER[strictestIdx]! : null;
}

/** Computes the exact set of certifications permitted for ALL provided rating caps (null if uncapped). */
function intersectAllowedRatings(caps: (string | null | undefined)[]): string[] | null {
  let acc: Set<string> | null = null;
  for (const raw of caps) {
    if (!raw) continue;
    const list = allowedRatings(raw.trim().toUpperCase());
    if (!list) continue;
    if (acc === null) acc = new Set(list);
    else acc = new Set(list.filter((r) => acc!.has(r)));
  }
  const normalized = strictestRatingCap(caps);
  if (normalized) {
    const normList = allowedRatings(normalized);
    if (normList) {
      if (acc === null) acc = new Set(normList);
      else acc = new Set(normList.filter((r) => acc!.has(r)));
    }
  }
  return acc ? [...acc] : null;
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
    // Rating limit only: people limited to chosen libraries cannot call this route (access.ts).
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

    // 1. Recent completed plays for this user (or whole household when anonymous/no personal plays yet),
    // filtered by viewer's rating cap so capped profiles never get over-cap household seeds.
    const recentPlaysQuery = (accts: string[]) => db.query<{
      workId: string; title: string; kind: 'movie' | 'series'; genres: string[]; tmdbId: string | null;
    }>(
      `select w.id as "workId", w.title, w.kind, coalesce(w.genres, '{}') as genres,
              max(e.value) as "tmdbId"
       from play_history p
       join work w on w.id = p.work_id
       left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
       left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
       where p.complete and w.kind in ('movie', 'series')
         and ($1::text[] = '{}' or p.account = any ($1::text[]))
         and ($2::text[] is null or coalesce(tmdb_certification(s.payload), w.metadata->>'certification') = any ($2::text[]))
       group by w.id
       order by max(p.stopped_at) desc
       limit 25`,
      [accts, allowed],
    );

    let { rows: history } = await recentPlaysQuery(accounts);
    let scope: 'personal' | 'household' = accounts.length > 0 && history.length > 0 ? 'personal' : 'household';
    if (!history.length && accounts.length > 0) {
      history = (await recentPlaysQuery([])).rows;
      scope = 'household';
    }

    // Exclude ALL previously completed plays for the active scope (not just the top-25 taste window).
    const activeAccounts = scope === 'personal' ? accounts : [];
    const { rows: allWatchedRows } = await db.query<{ work_id: string }>(
      `select distinct work_id from play_history
       where complete and ($1::text[] = '{}' or account = any ($1::text[]))`,
      [activeAccounts],
    );

    // Build genre affinity weights from watched titles.
    const genreScores = new Map<string, number>();
    const watchedIds = new Set<string>(allWatchedRows.map((r) => r.work_id));
    for (let i = 0; i < history.length; i++) {
      const h = history[i]!;
      watchedIds.add(h.workId);
      const recencyWeight = Math.max(1, 5 - Math.floor(i / 5));
      for (const g of h.genres) genreScores.set(g, (genreScores.get(g) ?? 0) + recencyWeight);
    }
    const topGenres = [...genreScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([g]) => g);

    // 2. Unwatched in-library gems ranked by genre taste affinity + rating.
    const watchedList = [...watchedIds];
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
         and exists (select 1 from file f where f.work_id = w.id) and ${shownOn('home')}
         and not (w.id = any ($2::uuid[]))
         and ($1::text[] is null or coalesce(tmdb_certification(s.payload), w.metadata->>'certification') = any ($1::text[]))
       limit 250`,
      [allowed, watchedList],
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
      const coolingDown = metadataCooldownRemainingMs(db) > 0;
      const recPath = `/${tmdbType}/${seed.tmdbId}/recommendations`;
      let recs: {
        results?: { id: number; title?: string; name?: string; release_date?: string; first_air_date?: string; poster_path?: string | null; vote_average?: number }[];
      } = { results: [] };
      if (coolingDown) {
        const { rows: [hit] } = await db.query<{ body: typeof recs }>(`select body from api_cache where key = $1 limit 1`, [`tmdb:${recPath}?`]).catch(() => ({ rows: [] as { body: typeof recs }[] }));
        if (hit?.body) recs = hit.body;
      } else {
        recs = await cachedJson<typeof recs>(db, recPath, {}, () => tmdb.get(recPath), 'tmdb', { preferStale: coolingDown }).catch(() => ({ results: [] }));
      }
      const raw = (recs.results ?? []).slice(0, 14);
      const tmdbIds = raw.map((r) => String(r.id));
      const { rows: existing } = tmdbIds.length
        ? await db.query<{ value: string; work_id: string; cert: string | null }>(
            `select e.value, e.work_id, coalesce(tmdb_certification(s.payload), w.metadata->>'certification') as cert
             from external_id e
             join work w on w.id = e.work_id
             left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
             where e.provider = 'tmdb' and e.value = any ($1::text[]) and e.status = 'current'`,
            [tmdbIds],
          )
        : { rows: [] };
      const byTmdb = new Map(existing.map((e) => [e.value, { workId: e.work_id, cert: e.cert }]));
      const viewerCap = req.user?.ratingCap ?? null;

      for (const r of raw) {
        const hit = byTmdb.get(String(r.id));
        if (viewerCap) {
          let cert = hit?.cert ?? undefined;
          if (!cert) {
            const { rows: [sr] } = await db.query<{ payload: Record<string, unknown> }>(
              `select payload from source_record where provider = 'tmdb' and namespace = $1 and value = $2 limit 1`,
              [tmdbType, String(r.id)],
            ).catch(() => ({ rows: [] as { payload: Record<string, unknown> }[] }));
            if (sr?.payload) {
              cert = certification(sr.payload);
            } else if (!coolingDown) {
              const q = { append_to_response: tmdbType === 'movie' ? 'release_dates' : 'content_ratings' };
              const detail = await cachedJson<Record<string, unknown>>(
                db,
                `/${tmdbType}/${r.id}`,
                q,
                () => tmdb.get<Record<string, unknown>>(`/${tmdbType}/${r.id}`, q),
                'tmdb',
              ).catch(() => null);
              cert = detail ? certification(detail) : undefined;
            }
          }
          if (!withinCap(cert, viewerCap)) continue;
        }
        const dt = r.release_date || r.first_air_date;
        const wid = hit?.workId;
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
      excludeWorkIds?: string[];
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
          excludeWorkIds: { type: 'array', maxItems: 200, items: { type: 'string', format: 'uuid' } },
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

    const allCaps = [req.user?.ratingCap, ...users.map((u) => u.rating_cap)];
    const effectiveCap = strictestRatingCap(allCaps);
    const allowed = intersectAllowedRatings(allCaps);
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
    const wantedGenres = [...new Set((b.genres ?? []).map((g) => g.trim().toLowerCase()).filter(Boolean))];
    const unwatchedByAll = b.unwatchedByAll ?? true;
    // excludeWorkIds: titles the room already said "not this one" to tonight.
    const excludeWatched = [...(unwatchedByAll ? watchedSet : []), ...(b.excludeWorkIds ?? [])];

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
         and not (w.id = any ($3::uuid[]))
         and ($4::int is null or coalesce((s.payload->>'runtime')::int, (s.payload->'episode_run_time'->>0)::int, 0) <= $4::int)
         and ($5::text[] = '{}' or exists (
           select 1 from unnest(coalesce(w.genres, '{}')) g where lower(g) = any ($5::text[])
         ))
       order by (s.payload->>'vote_average')::float8 desc nulls last, w.added_at desc
       limit 400`,
      [kinds, allowed, excludeWatched, b.maxRuntimeMinutes ?? null, wantedGenres],
    );

    const allowedSet = allowed ? new Set(allowed) : null;
    const filtered = pool.filter((w) => {
      if (effectiveCap && !withinCap(w.certification ?? undefined, effectiveCap)) return false;
      if (allowedSet && (!w.certification || !allowedSet.has(w.certification))) return false;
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
    // Titles the caller may not see are not candidates: they count as ids that do not exist, and are never named back.
    const ids = [...(await visibleWorks(db, [...new Set(req.body.candidateWorkIds)], scopeFor(req.user)))];
    const participantIds = [...new Set(req.body.participantIds ?? [])];
    const { rows: pUsers } = participantIds.length
      ? await db.query<{ rating_cap: string | null }>(`select rating_cap from app_user where id = any ($1::uuid[])`, [participantIds])
      : { rows: [] };
    const allCaps = [req.user?.ratingCap, ...pUsers.map((u) => u.rating_cap)];
    const effectiveCap = strictestRatingCap(allCaps);
    const allowedSet = (() => {
      const list = intersectAllowedRatings(allCaps);
      return list ? new Set(list) : null;
    })();

    const { rows: works } = await db.query<{ id: string; title: string; year: number | null; kind: string; certification: string | null; posterPath: string | null }>(
      `select w.id, w.title, w.year, w.kind,
              coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as "posterPath",
              coalesce(tmdb_certification(s.payload), w.metadata->>'certification') as certification
       from work w
       left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
       left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
       where w.id = any ($1::uuid[])`,
      [ids],
    );
    if (works.length < 2) return reply.code(400).send({ error: 'Pick at least 2 valid library titles for Movie Night' });
    if (effectiveCap || allowedSet) {
      const disallowed = works.filter((w) =>
        (effectiveCap && !withinCap(w.certification ?? undefined, effectiveCap))
        || (allowedSet && (!w.certification || !allowedSet.has(w.certification))),
      );
      if (disallowed.length) {
        return reply.code(400).send({ error: `Titles exceed the household rating cap (${effectiveCap ?? 'restricted'}): ${disallowed.map((w) => w.title).join(', ')}` });
      }
    }

    const candidates = works.map((w) => ({ workId: w.id, title: w.title, year: w.year, kind: w.kind, posterPath: w.posterPath }));
    const { rows: [session] } = await db.query<{ id: string; title: string; created_at: Date }>(
      `insert into movie_night_session (title, created_by, participant_ids, candidates) values ($1, $2, $3, $4) returning id, title, created_at`,
      [req.body.title?.trim() || 'Movie Night', req.user?.id ?? null, participantIds, JSON.stringify(candidates)],
    );
    publish('activity', { kind: 'movie-night', sessionId: session!.id });
    return reply.code(201).send({
      id: session!.id,
      title: session!.title,
      candidates,
      votes: {},
      winnerWorkId: null,
      createdAt: session!.created_at.toISOString(),
    });
  });

  app.get('/api/movie-night/sessions', async (req) => {
    const { rows } = await db.query<{
      id: string; title: string; candidates: { workId: string; title: string; year: number | null; kind: string }[];
      votes: Record<string, string>; winner_work_id: string | null; created_at: Date;
    }>(`select id, title, candidates, votes, winner_work_id, created_at from movie_night_session order by created_at desc limit 10`);

    const viewerCap = req.user?.ratingCap ?? null;
    if (!viewerCap) {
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
    }

    const allWorkIds = [...new Set(rows.flatMap((r) => r.candidates.map((c) => c.workId)))];
    const { rows: certRows } = allWorkIds.length
      ? await db.query<{ id: string; cert: string | null }>(
          `select w.id, coalesce(tmdb_certification(s.payload), w.metadata->>'certification') as cert
           from work w
           left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
           left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
           where w.id = any ($1::uuid[])`,
          [allWorkIds],
        )
      : { rows: [] };
    const certByWork = new Map(certRows.map((c) => [c.id, c.cert]));
    const allowedSet = new Set(allowedRatings(viewerCap) ?? []);

    const sessions = rows
      .map((r) => {
        const visibleCandidates = r.candidates.filter((c) => {
          const cert = certByWork.get(c.workId) ?? undefined;
          return withinCap(cert, viewerCap) && (!allowedSet.size || (cert ? allowedSet.has(cert) : false));
        });
        const visibleIds = new Set(visibleCandidates.map((c) => c.workId));
        const filteredVotes = Object.fromEntries(Object.entries(r.votes ?? {}).filter(([, wid]) => visibleIds.has(wid)));
        return {
          id: r.id,
          title: r.title,
          candidates: visibleCandidates,
          votes: filteredVotes,
          winnerWorkId: r.winner_work_id && visibleIds.has(r.winner_work_id) ? r.winner_work_id : null,
          createdAt: r.created_at.toISOString(),
        };
      })
      .filter((s) => s.candidates.length > 0);

    return { sessions };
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
    // The caller's own limits (libraries, tags, their country's ratings) first: a title they may not see is not theirs to vote for.
    if (!(await visibleWorks(db, [req.body.workId], scopeFor(req.user))).has(req.body.workId)) return reply.code(403).send({ error: 'That title exceeds your profile rating cap' });
    const viewerCap = req.user?.ratingCap ?? null;
    if (viewerCap) {
      const { rows: [wk] } = await db.query<{ cert: string | null }>(
        `select coalesce(tmdb_certification(s.payload), w.metadata->>'certification') as cert
         from work w
         left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
         left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
         where w.id = $1`,
        [req.body.workId],
      );
      if (!withinCap(wk?.cert ?? undefined, viewerCap)) {
        return reply.code(403).send({ error: 'That title exceeds your profile rating cap' });
      }
    }

    const client = await db.connect();
    let result: { id: string; votes: Record<string, string>; tallies: Record<string, number>; winnerWorkId: string | null } | null = null;
    let errorStatus: number | null = null;
    let errorMsg = '';
    try {
      await client.query('begin');
      const { rows: [s] } = await client.query<{
        id: string; candidates: { workId: string; title: string }[]; votes: Record<string, string>;
      }>(`select id, candidates, votes from movie_night_session where id = $1 for update`, [req.params.id]);
      if (!s) {
        await client.query('rollback');
        errorStatus = 404;
        errorMsg = 'Movie Night session not found';
      } else if (!s.candidates.some((c) => c.workId === req.body.workId)) {
        await client.query('rollback');
        errorStatus = 400;
        errorMsg = 'That title is not on this Movie Night ballot';
      } else {
        const voterKey = req.user?.id ?? req.body.voterName?.trim() ?? 'guest';
        const nextVotes = { ...(s.votes ?? {}), [voterKey]: req.body.workId };
        const counts = new Map<string, number>();
        for (const wid of Object.values(nextVotes)) counts.set(wid, (counts.get(wid) ?? 0) + 1);
        const leader = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

        await client.query(
          `update movie_night_session set votes = $2, winner_work_id = $3, updated_at = now() where id = $1`,
          [s.id, JSON.stringify(nextVotes), leader],
        );
        await client.query('commit');
        result = {
          id: s.id,
          votes: nextVotes,
          tallies: Object.fromEntries(counts),
          winnerWorkId: leader,
        };
      }
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    if (errorStatus) return reply.code(errorStatus).send({ error: errorMsg });
    publish('activity', { kind: 'movie-night', sessionId: result!.id });
    // What comes back names only titles the caller may see: other people's votes for the rest, and a winner among them, are left out.
    const seen = await visibleWorks(db, [...new Set([...Object.values(result!.votes), ...(result!.winnerWorkId ? [result!.winnerWorkId] : [])])], scopeFor(req.user));
    const winnerWorkId = result!.winnerWorkId && seen.has(result!.winnerWorkId) ? result!.winnerWorkId : null;
    return {
      id: result!.id,
      votes: Object.fromEntries(Object.entries(result!.votes).filter(([, w]) => seen.has(w))),
      tallies: Object.fromEntries(Object.entries(result!.tallies).filter(([w]) => seen.has(w))),
      winnerWorkId,
      playUrl: winnerWorkId ? await playUrlForWork(db, winnerWorkId).catch(() => null) : null,
    };
  });
}
