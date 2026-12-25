// Analytics: what people watch and what the library holds. One endpoint, each part one query, run side by side.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { visibleWorks } from './library.ts';
import { visibleTo } from './plays.ts';
import { scopeFor, shownOn } from './access.ts';

/** Write down today's library size (the growth chart reads these). */
export async function librarySnapshot(db: pg.Pool) {
  await db.query(`
    insert into library_snapshot (day, titles, by_kind, episodes, files, bytes, by_resolution)
    select current_date,
      (select count(*) from work where added_at is not null and status = 'active'),
      coalesce((select jsonb_object_agg(kind, jsonb_build_object('titles', titles, 'bytes', bytes)) from (
        select w.kind, count(distinct w.id) as titles, coalesce(sum(f.size), 0) as bytes
        from work w left join file f on f.work_id = w.id where w.added_at is not null and w.status = 'active' group by w.kind) k), '{}'),
      (select count(distinct u) from file, unnest(unit_ids) u),
      (select count(*) from file),
      (select coalesce(sum(size), 0) from file),
      coalesce((select jsonb_object_agg(res, jsonb_build_object('files', n, 'bytes', bytes)) from (
        select coalesce(facts->>'resolution', 'unknown') as res, count(*) as n, sum(size) as bytes from file group by 1) r), '{}')
    on conflict (day) do update set titles = excluded.titles, by_kind = excluded.by_kind, episodes = excluded.episodes,
      files = excluded.files, bytes = excluded.bytes, by_resolution = excluded.by_resolution`);
}

const POSTER = `left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
  left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value`;
const POSTER_PATH = `coalesce(s.payload->>'poster_path', w.metadata->>'poster_path')`;

// Every title in the library with files: its size and when anyone last watched it (MUSE's plays or the server's own count).
const LAST_WATCHED = `
  select w.id, w.kind, w.title, w.added_at, fs.bytes,
    greatest(to_timestamp((w.metadata->'watch'->>'lastViewedAt')::bigint), p.last) as last
  from work w
  join (select work_id, sum(size)::float8 as bytes from file group by work_id) fs on fs.work_id = w.id
  left join (select work_id, max(stopped_at) as last from play_history where work_id is not null group by work_id) p on p.work_id = w.id
  where w.added_at is not null and w.status = 'active'`;

type Q = { from?: string; to?: string; account?: string; tz?: string };

export function statsRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  app.get<{ Querystring: Q }>('/api/stats', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: {
      from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' }, account: { type: 'string', maxLength: 64 }, tz: { type: 'string', maxLength: 64 },
    } } },
  }, async (req, reply) => {
    const admin = can(req.user, 'admin');
    const viewer = admin ? null : req.user!.id;
    const to = req.query.to ? new Date(req.query.to) : new Date();
    const from = req.query.from ? new Date(req.query.from) : new Date(to.getTime() - 30 * 86_400_000);
    if (!(from < to)) return reply.code(400).send({ error: 'The start has to be before the end' });
    const prev = new Date(from.getTime() - (to.getTime() - from.getTime()));
    const tz = (await db.query(`select name from pg_timezone_names where name = $1`, [req.query.tz ?? 'UTC'])).rows[0]?.name ?? 'UTC';
    const account = req.query.account ?? null;

    // $1 viewer, $2 account, $3 from, $4 to, $5 time zone. Postgres refuses parameters a query doesn't use, so most get `args`.
    const args = [viewer, account, from, to];
    const withTz = [...args, tz];
    const who = `${visibleTo(1)} and ($2::text is null or h.account = $2)`;
    const plays = `select h.* from play_history h where ${who} and h.started_at >= $3 and h.started_at < $4`;
    const q = <T = Record<string, unknown>>(sql: string, a: unknown[] = args) => db.query(sql, a).then((r) => r.rows as T[]);
    const local = (col: string, p = '$5') => `((${col}) at time zone ${p})`;

    const totals = (a: unknown[]) => q(`select count(*)::int as plays, coalesce(sum(watched_ms), 0)::float8 as "watchedMs", count(distinct account)::int as people,
        count(distinct coalesce(work_id::text, coalesce(show_title, title)))::int as titles,
        coalesce(sum(watched_ms) filter (where media_type = 'movie'), 0)::float8 as "movieMs",
        coalesce(sum(watched_ms) filter (where media_type = 'episode'), 0)::float8 as "episodeMs",
        coalesce(sum(watched_ms) filter (where media_type = 'track'), 0)::float8 as "musicMs",
        count(*) filter (where media_type = 'track')::int as "trackPlays"
      from (${plays}) p`, a).then((r) => r[0]);

    const [now, before, daily, heatmap, calendar, titles, people, players, decisions, peak, binge, composition, resolutions, snapshots, imports, disk, firstWatch, unwatchedRequests, topAlbums, topArtists] = await Promise.all([
      totals(args),
      totals([viewer, account, prev, from]),
      q(`select to_char(d, 'YYYY-MM-DD') as day, count(p.id)::int as plays, coalesce(sum(p.watched_ms), 0)::float8 as "watchedMs"
         from generate_series(${local('$3::timestamptz')}::date, ${local(`$4::timestamptz - interval '1 second'`)}::date, interval '1 day') d
         left join (${plays}) p on ${local('p.started_at')}::date = d::date group by d order by d`, withTz),
      q(`select extract(isodow from ${local('started_at')})::int as dow, extract(hour from ${local('started_at')})::int as hour, count(*)::int as plays, sum(watched_ms)::float8 as "watchedMs"
         from (${plays}) p group by 1, 2`, withTz),
      // The calendar always shows the last year, whatever the range.
      q(`select to_char(${local('h.started_at', '$3')}::date, 'YYYY-MM-DD') as day, count(*)::int as plays, sum(h.watched_ms)::float8 as "watchedMs"
         from play_history h where ${who} and h.started_at >= now() - interval '371 days' group by 1 order by 1`, [viewer, account, tz]),
      q(`with p as (select *, coalesce(work_id::text, coalesce(show_title, title)) as k from (${plays}) x where media_type <> 'track'),
         t as (select k, (array_agg(work_id))[1] as work_id, max(coalesce(show_title, title)) as title, max(media_type) as "mediaType",
                 count(*)::int as plays, sum(watched_ms)::float8 as "watchedMs", count(distinct account)::int as people
               from p group by k order by plays desc, "watchedMs" desc limit 12)
         select t.work_id as "workId", coalesce(w.title, t.title) as title, w.year, t."mediaType", t.plays, t."watchedMs", t.people, ${POSTER_PATH} as "posterPath",
           (select jsonb_agg(f) from (select coalesce(max(u.username), max(p.account_name)) as name, coalesce(max(u.avatar), max(p.account_thumb)) as avatar
              from p left join app_user u on p.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text) where p.k = t.k group by p.account order by count(*) desc limit 6) f) as watchers
         from t left join work w on w.id = t.work_id ${POSTER} order by t.plays desc, t."watchedMs" desc`),
      q(`select p.account, coalesce(max(u.username), max(p.account_name)) as name, coalesce(max(u.avatar), max(p.account_thumb)) as avatar, (array_agg(u.id))[1] as "userId",
           count(*)::int as plays, sum(p.watched_ms)::float8 as "watchedMs", max(p.started_at) as "lastAt"
         from (${plays}) p left join app_user u on p.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text) group by p.account order by "watchedMs" desc limit 20`),
      q(`select coalesce(player->>'product', 'Unknown') as product, coalesce(player->>'platform', '') as platform, count(*)::int as plays, sum(watched_ms)::float8 as "watchedMs"
         from (${plays}) p where source in ('live', 'tautulli') group by 1, 2 order by plays desc limit 8`),
      q(`select decision, count(*)::int as plays from (${plays}) p where source in ('live', 'tautulli') and decision is not null group by 1 order by plays desc`),
      // ponytail: a play's span includes pauses and a resumed stream's gap, so this can run high; use play_session if it matters.
      q(`with ev as (select started_at as t, 1 as d from (${plays}) p where source in ('live', 'tautulli') union all select stopped_at, -1 from (${plays}) p where source in ('live', 'tautulli')),
         r as (select t, sum(d) over (order by t, d) as c from ev)
         select coalesce(max(c), 0)::int as streams, (array_agg(t order by c desc, t))[1] as at from r`),
      // The longest binge: most episodes of one show watched by one person in one day.
      q(`select max(show_title) as show, coalesce(max(u.username), max(p.account_name)) as name, to_char(${local('p.started_at')}::date, 'YYYY-MM-DD') as day, count(*)::int as episodes
         from (${plays}) p left join app_user u on p.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text) where media_type = 'episode' and show_title is not null
         group by p.account, show_title, ${local('p.started_at')}::date order by episodes desc limit 1`, withTz),
      q(`select w.kind, count(distinct w.id)::int as titles, count(f.id)::int as files, coalesce(sum(f.size), 0)::float8 as bytes
         from work w left join file f on f.work_id = w.id where w.added_at is not null and w.status = 'active' group by 1 order by bytes desc`, []),
      q(`select coalesce(facts->>'resolution', 'unknown') as resolution, count(*)::int as files, sum(size)::float8 as bytes from file group by 1 order by bytes desc`, []),
      q(`select to_char(day, 'YYYY-MM-DD') as day, titles, bytes::float8 as bytes from library_snapshot order by day`, []),
      // Before the first snapshot: growth worked out from when each file still here arrived.
      q(`select to_char(${local('imported_at', '$1')}::date, 'YYYY-MM-DD') as day, sum(size)::float8 as bytes, count(*)::int as files from file group by 1 order by 1`, [tz]),
      admin ? q(`select case when last is null then 'never' when last > now() - interval '30 days' then 'month' when last > now() - interval '6 months' then 'months'
             when last > now() - interval '1 year' then 'year' else 'older' end as bucket, kind, count(*)::int as titles, sum(bytes)::float8 as bytes
           from (${LAST_WATCHED}) l group by 1, 2`, []) : Promise.resolve([]),
      q(`with ff as (select work_id, min(imported_at) as at from file group by work_id),
           fw as (select h.work_id, min(h.started_at) as at from play_history h where h.work_id is not null and ${who} group by 1)
         select percentile_cont(0.5) within group (order by extract(epoch from fw.at - ff.at))::float8 as seconds, count(*)::int as titles
         from ff join fw on fw.work_id = ff.work_id where fw.at > ff.at`, [viewer, account]),
      q(`select w.id as "workId", w.title, u.username, r.created_at as "requestedAt", count(*) over ()::int as total
         from request r join work w on w.id = r.work_id join app_user u on u.id = r.user_id
         where r.status = 'available' and coalesce(u.plex_id, u.jellyfin_id) is not null and ($1::uuid is null or u.id = $1)
           and not exists (select 1 from play_history h where h.work_id = r.work_id and h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text))
         order by r.created_at desc limit 8`, [viewer]),
      // Music / Plexamp top albums and artists
      q(`select coalesce(album_title, title) as album, max(show_title) as artist, (array_agg(work_id) filter (where work_id is not null))[1] as "workId",
           count(*)::int as plays, sum(watched_ms)::float8 as "watchedMs"
         from (${plays}) p where media_type = 'track' group by coalesce(album_title, title), show_title order by plays desc, "watchedMs" desc limit 8`),
      q(`select coalesce(show_title, 'Unknown artist') as artist, count(*)::int as plays, sum(watched_ms)::float8 as "watchedMs"
         from (${plays}) p where media_type = 'track' group by 1 order by "watchedMs" desc, plays desc limit 8`),
    ]);

    // Streaks over the calendar, in the viewer's days.
    const days = new Set(calendar.map((d) => d.day as string));
    const dayStr = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: tz });
    let longest = 0, run = 0, prevDay = 0;
    for (const d of [...days].sort()) {
      const t = Date.parse(`${d}T00:00:00Z`);
      run = prevDay && t - prevDay === 86_400_000 ? run + 1 : 1;
      longest = Math.max(longest, run);
      prevDay = t;
    }
    let current = 0;
    const today = dayStr(Date.now());
    const [ty, tm, td] = today.split('-').map(Number);
    for (let offset = 0, skipToday = !days.has(today); ; offset++) {
      const iso = new Date(Date.UTC(ty!, tm! - 1, td! - offset)).toISOString().slice(0, 10);
      if (skipToday) { skipToday = false; continue; } // nothing yet today doesn't break a streak
      if (!days.has(iso)) break;
      current++;
    }

    const [flow, taste, profile] = await Promise.all([
      // Requests made in the range, step by step: asked, approved, downloaded, watched by whoever asked.
      q(`with r as (select r.*, u.plex_id, u.jellyfin_id, r.status in ('approved', 'imported', 'available') as ok,
             exists (select 1 from file f where f.work_id = r.work_id) as got
           from request r left join app_user u on u.id = r.user_id
           where r.created_at >= $2 and r.created_at < $3 and ($1::uuid is null or r.user_id = $1) and ($4::text is null or $4 in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text)))
         select count(*)::int as requested, count(*) filter (where ok)::int as approved, count(*) filter (where ok and got)::int as downloaded,
           count(*) filter (where ok and got and exists (select 1 from play_history h where h.work_id = r.work_id and h.account in (r.plex_id, r.jellyfin_id, 'muse:' || r.user_id::text) and h.started_at >= r.created_at))::int as watched
         from r`, [viewer, from, to, account]),
      // Whose tastes match: titles both watched, over titles either watched (Jaccard).
      q(`with t as (select distinct account, work_id from (${plays}) p where work_id is not null),
           n as (select account, count(*) as c from t group by 1),
           nm as (select h.account, coalesce(max(u.username), max(h.account_name)) as name, coalesce(max(u.avatar), max(h.account_thumb)) as avatar
                  from (${plays}) h left join app_user u on h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text) group by 1)
         select na.name as a, na.avatar as "aAvatar", nb.name as b, nb.avatar as "bAvatar", count(*)::int as shared,
           (count(*)::float8 / (ca.c + cb.c - count(*))) as score
         from t x join t y on x.work_id = y.work_id and x.account < y.account
         join n ca on ca.account = x.account join n cb on cb.account = y.account
         join nm na on na.account = x.account join nm nb on nb.account = y.account
         group by x.account, y.account, ca.c, cb.c, na.name, na.avatar, nb.name, nb.avatar order by score desc, shared desc limit 6`),
      // One person: who they are and their all-time numbers.
      account ? q(`select coalesce(max(u.username), max(h.account_name)) as name, coalesce(max(u.avatar), max(h.account_thumb)) as avatar, min(u.created_at) as joined,
           min(h.started_at) as "firstAt", max(h.started_at) as "lastAt", count(*)::int as plays, sum(h.watched_ms)::float8 as "watchedMs"
         from play_history h left join app_user u on h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text) where ${who}`, [viewer, account]) : Promise.resolve([]),
    ]);
    // Breakdowns by person need at least 3 people before non-admins see them, so no one is singled out.
    const small = !admin && !account && (now!.people as number) < 3;

    const cleanup = admin ? await Promise.all([
      q(`select id as "workId", kind, title, bytes, added_at as "addedAt" from (${LAST_WATCHED}) l where last is null and added_at < now() - interval '30 days' order by bytes desc limit 10`, []),
      q(`select id as "workId", kind, title, bytes, last as "lastAt" from (${LAST_WATCHED}) l where last < now() - interval '1 year' order by bytes desc limit 10`, []),
    ]) : undefined;

    return {
      range: { from, to, tz },
      totals: now, previous: before, daily, heatmap, calendar, streaks: { current, longest },
      titles: small ? titles.map((t) => ({ ...t, watchers: null })) : titles, people: small ? [] : people, players, decisions, peak: peak[0], binge: binge[0] ?? null,
      library: { composition, resolutions, growth: { snapshots, imports } },
      disk: admin ? disk : null,
      cleanup: cleanup ? { neverWatched: cleanup[0], stale: cleanup[1] } : null,
      firstWatch: firstWatch[0], flow: flow[0], taste: small ? [] : taste, profile: profile[0]?.plays ? profile[0] : null, hidden: small,
      music: { topAlbums, topArtists },
      unwatchedRequests: { total: (unwatchedRequests[0]?.total as number | undefined) ?? 0, items: unwatchedRequests.map(({ total: _, ...r }) => r) },
    };
  });

  // ---------- Household & Personal Year in Review ("Muse Wrapped") ----------
  app.get<{ Querystring: { year?: number; account?: string; tz?: string } }>('/api/stats/wrapped', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          year: { type: 'integer', minimum: 2000, maximum: 2100 },
          account: { type: 'string', maxLength: 64 },
          tz: { type: 'string', maxLength: 64 },
        },
      },
    },
  }, async (req) => {
    const admin = can(req.user, 'admin');
    const viewer = admin ? null : req.user!.id;
    const year = req.query.year ?? new Date().getFullYear();
    const from = new Date(Date.UTC(year, 0, 1));
    const to = new Date(Date.UTC(year + 1, 0, 1));
    const tz = (await db.query(`select name from pg_timezone_names where name = $1`, [req.query.tz ?? 'UTC'])).rows[0]?.name ?? 'UTC';
    const account = req.query.account ?? null;

    const args = [viewer, account, from, to];
    const withTz = [...args, tz];
    const who = `${visibleTo(1)} and ($2::text is null or h.account = $2)`;
    const plays = `select h.* from play_history h where ${who} and h.started_at >= $3 and h.started_at < $4`;
    const local = (col: string, p = '$5') => `((${col}) at time zone ${p})`;
    const q = <T = Record<string, unknown>>(sql: string, a: unknown[] = args) => db.query(sql, a).then((r) => r.rows as T[]);

    const [totalsRows, decisionRows, topMovies, topShows, topArtists, topAlbums, topGenres, peakRows, daysRows, bingeRows, topWatchers, twinRows] = await Promise.all([
      q<{ plays: number; watchedMs: number; titles: number; movies: number; episodes: number; tracks: number; movieMs: number; episodeMs: number; musicMs: number; people: number }>(
        `select count(*)::int as plays, coalesce(sum(watched_ms), 0)::float8 as "watchedMs",
                count(distinct coalesce(work_id::text, coalesce(show_title, title)))::int as titles,
                count(*) filter (where media_type = 'movie')::int as movies,
                count(*) filter (where media_type = 'episode')::int as episodes,
                count(*) filter (where media_type = 'track')::int as tracks,
                coalesce(sum(watched_ms) filter (where media_type = 'movie'), 0)::float8 as "movieMs",
                coalesce(sum(watched_ms) filter (where media_type = 'episode'), 0)::float8 as "episodeMs",
                coalesce(sum(watched_ms) filter (where media_type = 'track'), 0)::float8 as "musicMs",
                count(distinct account)::int as people
         from (${plays}) p`),
      q<{ direct: number; total: number }>(
        `select count(*) filter (where decision in ('direct play', 'direct stream'))::int as direct,
                count(*) filter (where decision is not null)::int as total
         from (${plays}) p where source in ('live', 'tautulli')`),
      q<{ workId: string | null; title: string; year: number | null; posterPath: string | null; plays: number; watchedMs: number }>(
        `with p as (select *, coalesce(work_id::text, title) as k from (${plays}) x where media_type = 'movie'),
              t as (select k, (array_agg(work_id))[1] as work_id, max(title) as title, count(*)::int as plays, sum(watched_ms)::float8 as "watchedMs"
                    from p group by k order by plays desc, "watchedMs" desc limit 5)
         select t.work_id as "workId", coalesce(w.title, t.title) as title, w.year, ${POSTER_PATH} as "posterPath", t.plays, t."watchedMs"
         from t left join work w on w.id = t.work_id ${POSTER} order by t.plays desc, t."watchedMs" desc`),
      q<{ workId: string | null; title: string; year: number | null; posterPath: string | null; plays: number; watchedMs: number }>(
        `with p as (select *, coalesce(work_id::text, coalesce(show_title, title)) as k from (${plays}) x where media_type = 'episode'),
              t as (select k, (array_agg(work_id))[1] as work_id, max(coalesce(show_title, title)) as title, count(*)::int as plays, sum(watched_ms)::float8 as "watchedMs"
                    from p group by k order by "watchedMs" desc, plays desc limit 5)
         select t.work_id as "workId", coalesce(w.title, t.title) as title, w.year, ${POSTER_PATH} as "posterPath", t.plays, t."watchedMs"
         from t left join work w on w.id = t.work_id ${POSTER} order by t."watchedMs" desc, t.plays desc`),
      q<{ artist: string; plays: number; watchedMs: number }>(
        `select coalesce(show_title, 'Unknown artist') as artist, count(*)::int as plays, sum(watched_ms)::float8 as "watchedMs"
         from (${plays}) p where media_type = 'track' group by 1 order by "watchedMs" desc, plays desc limit 5`),
      q<{ album: string; artist: string | null; plays: number; watchedMs: number }>(
        `select coalesce(album_title, title) as album, max(show_title) as artist, count(*)::int as plays, sum(watched_ms)::float8 as "watchedMs"
         from (${plays}) p where media_type = 'track' group by coalesce(album_title, title), show_title order by plays desc, "watchedMs" desc limit 5`),
      q<{ genre: string; plays: number }>(
        `select g->>'name' as genre, count(*)::int as plays
         from (${plays}) p join work w on w.id = p.work_id ${POSTER},
              jsonb_array_elements(coalesce(s.payload->'genres', '[]'::jsonb)) g
         where p.media_type in ('movie', 'episode')
         group by 1 order by 2 desc limit 6`),
      q<{ dow: number; hour: number; watchedMs: number }>(
        `select extract(isodow from ${local('started_at')})::int as dow, extract(hour from ${local('started_at')})::int as hour, sum(watched_ms)::float8 as "watchedMs"
         from (${plays}) p group by 1, 2 order by 3 desc limit 1`, withTz),
      q<{ day: string }>(
        `select distinct to_char(${local('started_at')}::date, 'YYYY-MM-DD') as day from (${plays}) p order by 1`, withTz),
      q<{ show: string; name: string | null; day: string; episodes: number }>(
        `select max(show_title) as show, coalesce(max(u.username), max(p.account_name)) as name, to_char(${local('p.started_at')}::date, 'YYYY-MM-DD') as day, count(*)::int as episodes
         from (${plays}) p left join app_user u on p.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text)
         where media_type = 'episode' and show_title is not null
         group by p.account, show_title, ${local('p.started_at')}::date order by episodes desc limit 1`, withTz),
      !account
        ? q<{ account: string; name: string; avatar: string | null; plays: number; watchedMs: number }>(
          `select p.account, coalesce(max(u.username), max(p.account_name)) as name, coalesce(max(u.avatar), max(p.account_thumb)) as avatar,
                  count(*)::int as plays, sum(p.watched_ms)::float8 as "watchedMs"
           from (${plays}) p left join app_user u on p.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text)
           group by p.account order by "watchedMs" desc limit 5`)
        : Promise.resolve([]),
      account
        ? q<{ name: string; avatar: string | null; shared: number; score: number }>(
          `with all_p as (select distinct account, work_id from play_history h where ${visibleTo(1)} and h.started_at >= $3 and h.started_at < $4 and h.work_id is not null),
                mine as (select work_id from all_p where account = $2),
                mc as (select count(*)::float8 as c from mine),
                other as (select a.account, count(*)::float8 as oc, count(*) filter (where a.work_id in (select work_id from mine))::int as shared
                          from all_p a where a.account <> $2 group by a.account having count(*) filter (where a.work_id in (select work_id from mine)) > 0),
                nm as (select h.account, coalesce(max(u.username), max(h.account_name)) as name, coalesce(max(u.avatar), max(h.account_thumb)) as avatar
                       from play_history h left join app_user u on h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text) group by 1)
           select nm.name, nm.avatar, o.shared, (o.shared::float8 / nullif((select c from mc) + o.oc - o.shared, 0)) as score
           from other o join nm on nm.account = o.account order by score desc, o.shared desc limit 1`, args)
        : Promise.resolve([]),
    ]);

    let longestStreak = 0, run = 0, prevDay = 0;
    for (const { day } of daysRows) {
      const t = Date.parse(`${day}T00:00:00Z`);
      run = prevDay && t - prevDay === 86_400_000 ? run + 1 : 1;
      longestStreak = Math.max(longestStreak, run);
      prevDay = t;
    }

    const dec = decisionRows[0];
    const directPlayPct = dec && dec.total > 0 ? Math.round((dec.direct / dec.total) * 100) : null;
    const totals = totalsRows[0]!;
    const small = !admin && !account && totals.people < 3;

    return {
      year,
      scope: account ? 'user' : 'household',
      totals,
      directPlayPct,
      topMovies,
      topShows,
      topArtists,
      topAlbums,
      topGenres,
      peakWindow: peakRows[0] ?? null,
      longestStreak,
      biggestBinge: bingeRows[0] ?? null,
      topWatchers: small ? [] : topWatchers,
      tasteTwin: twinRows[0] ?? null,
    };
  });

  // ---------- Personalized "Picked for you" Recommendations ----------
  app.get('/api/me/recommended', async (req) => {
    if (!req.user) return [];
    const uid = req.user.id;
    const { rows: [userRow] } = await db.query<{ plex_id: string | null; jellyfin_id: string | null }>(
      `select plex_id, jellyfin_id from app_user where id = $1`, [uid],
    );
    const accts = [userRow?.plex_id, userRow?.jellyfin_id].filter((x): x is string => Boolean(x));

    // 1. Gather genres from titles the user rated, completed, or watchlisted.
    const [rated, watched, watchlisted] = await Promise.all([
      db.query<{ work_id: string; rating: number; genres: string[] }>(
        `select r.work_id, r.rating,
                array(select g->>'name' from jsonb_array_elements(coalesce(s.payload->'genres', '[]'::jsonb)) g) as genres
         from user_rating r join work w on w.id = r.work_id ${POSTER}
         where r.user_id = $1 and r.rating is not null`, [uid]),
      accts.length
        ? db.query<{ work_id: string; genres: string[] }>(
          `select distinct h.work_id,
                  array(select g->>'name' from jsonb_array_elements(coalesce(s.payload->'genres', '[]'::jsonb)) g) as genres
           from play_history h join work w on w.id = h.work_id ${POSTER}
           where h.account = any ($1::text[]) and h.work_id is not null and h.complete`, [accts])
        : Promise.resolve({ rows: [] as { work_id: string; genres: string[] }[] }),
      db.query<{ tmdb_id: number; genres: string[] }>(
        `select wi.tmdb_id,
                array(select g->>'name' from jsonb_array_elements(coalesce(s.payload->'genres', '[]'::jsonb)) g) as genres
         from watchlist_item wi
         join source_record s on s.provider = 'tmdb' and s.namespace = wi.type and s.value = wi.tmdb_id::text
         where wi.user_id = $1 and wi.removed_at is null`, [uid]),
    ]);

    const weights = new Map<string, number>();
    const bump = (genres: string[], delta: number) => {
      for (const g of genres) if (g) weights.set(g, (weights.get(g) ?? 0) + delta);
    };
    const seenWorkIds = new Set<string>();
    for (const r of rated.rows) {
      seenWorkIds.add(r.work_id);
      bump(r.genres, r.rating >= 7 ? 3 : r.rating <= 4 ? -1.5 : 0.5);
    }
    for (const w of watched.rows) {
      seenWorkIds.add(w.work_id);
      bump(w.genres, 2);
    }
    for (const wl of watchlisted.rows) bump(wl.genres, 1.5);

    // 2. Score unwatched library movies & TV shows by genre affinity + TMDB rating.
    const { rows: candidates } = await db.query<{
      workId: string; kind: string; title: string; year: number | null; tmdbId: string | null;
      posterPath: string | null; backdropPath: string | null; rating: number | null; genres: string[];
    }>(
      `select w.id as "workId", w.kind, w.title, w.year, e.value as "tmdbId",
              coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as "posterPath",
              s.payload->>'backdrop_path' as "backdropPath",
              (s.payload->>'vote_average')::double precision as rating,
              array(select g->>'name' from jsonb_array_elements(coalesce(s.payload->'genres', '[]'::jsonb)) g) as genres
       from work w ${POSTER}
       where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
         and exists (select 1 from file f where f.work_id = w.id) and ${shownOn('home')}
       order by coalesce((s.payload->>'vote_average')::double precision, 0) desc, w.added_at desc
       limit 200`,
    );

    const visible = await visibleWorks(db, candidates.map((c) => c.workId), scopeFor(req.user));
    const scored = candidates
      .filter((c) => visible.has(c.workId) && !seenWorkIds.has(c.workId))
      .map((c) => {
        const matchedGenres = c.genres.filter((g) => (weights.get(g) ?? 0) > 0).sort((a, b) => (weights.get(b) ?? 0) - (weights.get(a) ?? 0));
        const genreScore = c.genres.reduce((sum, g) => sum + (weights.get(g) ?? 0), 0);
        const ratingScore = (c.rating ?? 6) * 0.6;
        const score = genreScore + ratingScore;
        const reason = matchedGenres.length
          ? `Because you like ${matchedGenres.slice(0, 2).join(' & ')}`
          : c.rating && c.rating >= 7.5 ? `Top rated (${c.rating.toFixed(1)}★) in your library` : 'Unwatched in your library';
        return { ...c, type: c.kind === 'movie' ? 'movie' : 'tv', score, reason };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 16);

    return scored.map(({ score: _, ...r }) => r);
  });
}
