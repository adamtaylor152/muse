// Builds a throwaway demo database (muse_demo) from copies of sonarr.db and radarr.db, through MUSE's own importer.
// Usage: node --env-file=.env scripts/demo-from-arr.ts ~/muse-demo
// Then run the server with DATABASE_URL pointing at muse_demo and MUSE_WORKER=off (see the log at the end).
// Indexers and download clients are left out on purpose: the database copies hold their real keys, and a demo
// must never search or send downloads. The *arr databases are opened read-only.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { emptyPlan, type ImportPlan, type PlanWork } from '../packages/importers/src/types.ts';
import { migrate } from '../apps/server/src/migrate.ts';
import { applyPlan } from '../apps/server/src/routes-import.ts';

const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg') as typeof import('pg').default;

const dir = process.argv[2];
if (!dir || !process.env.DATABASE_URL) throw new Error('Usage: node --env-file=.env scripts/demo-from-arr.ts <folder with sonarr.db / radarr.db>');
const demoUrl = new URL(process.env.DATABASE_URL);
demoUrl.pathname = '/muse_demo';

const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
await admin.connect();
await admin.query('drop database if exists muse_demo with (force)');
await admin.query('create database muse_demo');
await admin.end();
const db = new pg.Pool({ connectionString: demoUrl.toString(), max: 4 });
const client = await db.connect();
await migrate(client);
client.release();

type Img = { coverType: string; remoteUrl?: string; url?: string };
const json = <T>(s: unknown, d: T): T => { try { return s ? JSON.parse(String(s)) as T : d; } catch { return d; } };
const art = (images: unknown, type: string) => {
  const u = json<Img[]>(images, []).find((i) => i.coverType === type)?.remoteUrl;
  return u?.startsWith('https://image.tmdb.org/t/p/original') ? u.slice('https://image.tmdb.org/t/p/original'.length) : u; // TMDB paths work everywhere in the UI
};
const iso = (s: unknown) => (s ? String(s).replace(' ', 'T').replace(/(\.\d{6})\d+/, '$1') : undefined);
const tagsOf = (raw: unknown, labels: Map<number, string>) => json<number[]>(raw, []).map((id) => labels.get(id) ?? String(id));
const t0 = Date.now();
const lap = (msg: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s  ${msg}`);
const art_rows: { provider: string; ns: string; value: string; overview?: string; poster?: string; backdrop?: string; genres: string[] }[] = [];

function common(sq: DatabaseSync, app: 'sonarr' | 'radarr'): { plan: ImportPlan; labels: Map<number, string> } {
  const version = (sq.prepare(`select max(Version) as v from VersionInfo`).get() as { v: number }).v;
  const plan = emptyPlan({ app, version: `schema ${version} (database copy)` });
  const labels = new Map((sq.prepare(`select Id, Label from Tags`).all() as { Id: number; Label: string }[]).map((t) => [t.Id, t.Label]));
  plan.tags = [...labels].map(([sourceId, label]) => ({ sourceId, label }));
  plan.rootFolders = (sq.prepare(`select Path from RootFolders`).all() as { Path: string }[]).map((r) => ({ path: r.Path }));
  return { plan, labels };
}

// ---------- Radarr ----------
const radarrPath = join(dir, 'radarr.db');
if (existsSync(radarrPath)) {
  const sq = new DatabaseSync(radarrPath, { readOnly: true });
  const { plan, labels } = common(sq, 'radarr');
  const files = new Map<number, { RelativePath: string; Size: number; SceneName: string | null; ReleaseGroup: string | null; DateAdded: string | null }>();
  for (const f of sq.prepare(`select Id, RelativePath, Size, SceneName, ReleaseGroup, DateAdded from MovieFiles`).all() as ({ Id: number; RelativePath: string; Size: number; SceneName: string | null; ReleaseGroup: string | null; DateAdded: string | null })[]) files.set(f.Id, f);
  const movies = sq.prepare(`select m.Path, m.Monitored, m.Added, m.Tags, m.MovieFileId, mm.TmdbId, mm.ImdbId, mm.Title, mm.Year, mm.Images, mm.Overview, mm.Genres
    from Movies m join MovieMetadata mm on mm.Id = m.MovieMetadataId`).all() as Record<string, unknown>[];
  plan.works = movies.map((m): PlanWork => {
    const f = files.get(Number(m.MovieFileId));
    const path = String(m.Path).replace(/\/+$/, '');
    if (m.TmdbId) art_rows.push({ provider: 'tmdb', ns: 'movie', value: String(m.TmdbId), overview: (m.Overview as string) || undefined, poster: art(m.Images, 'poster'), backdrop: art(m.Images, 'fanart'), genres: json(m.Genres, []) });
    return {
      kind: 'movie', title: String(m.Title), year: Number(m.Year) || undefined, monitored: Boolean(m.Monitored), path, addedAt: iso(m.Added),
      aliases: [
        ...(m.TmdbId ? [{ provider: 'tmdb', namespace: 'movie', value: String(m.TmdbId) }] : []),
        ...(m.ImdbId ? [{ provider: 'imdb', namespace: 'movie', value: String(m.ImdbId) }] : []),
      ],
      files: f ? [{ path: `${path}/${f.RelativePath}`, size: f.Size, sceneName: f.SceneName ?? undefined, releaseGroup: f.ReleaseGroup ?? undefined, addedAt: iso(f.DateAdded) }] : [],
      tags: tagsOf(m.Tags, labels),
    };
  });
  sq.close();
  lap(`Radarr: ${plan.works.length} movies, ${files.size} files read`);
  const r = await applyPlan(db, plan);
  lap(`Radarr applied: ${r.works.created} created, ${r.works.matched} matched, ${r.files} files`);
}

// ---------- Sonarr ----------
const sonarrPath = join(dir, 'sonarr.db');
if (existsSync(sonarrPath)) {
  const sq = new DatabaseSync(sonarrPath, { readOnly: true });
  const { plan, labels } = common(sq, 'sonarr');
  const filesBySeries = new Map<number, { path: string; size: number; sceneName?: string; releaseGroup?: string; addedAt?: string }[]>();
  const seriesPath = new Map((sq.prepare(`select Id, Path from Series`).all() as { Id: number; Path: string }[]).map((s) => [s.Id, s.Path.replace(/\/+$/, '')]));
  for (const f of sq.prepare(`select SeriesId, RelativePath, Size, SceneName, ReleaseGroup, DateAdded from EpisodeFiles`).iterate() as Iterable<Record<string, unknown>>) {
    const sid = Number(f.SeriesId);
    const list = filesBySeries.get(sid) ?? [];
    list.push({ path: `${seriesPath.get(sid)}/${f.RelativePath}`, size: Number(f.Size), sceneName: (f.SceneName as string) || undefined, releaseGroup: (f.ReleaseGroup as string) || undefined, addedAt: iso(f.DateAdded) });
    filesBySeries.set(sid, list);
  }
  const series = sq.prepare(`select Id, Title, Year, TvdbId, TvMazeId, ImdbId, TmdbId, Monitored, Path, Added, Tags, Seasons, Images, Overview, Genres from Series`).all() as Record<string, unknown>[];
  plan.works = series.map((s): PlanWork => {
    if (s.TvdbId) art_rows.push({ provider: 'tvdb', ns: 'series', value: String(s.TvdbId), overview: (s.Overview as string) || undefined, poster: art(s.Images, 'poster'), backdrop: art(s.Images, 'fanart'), genres: json(s.Genres, []) });
    return {
      kind: 'series', title: String(s.Title), year: Number(s.Year) || undefined, monitored: Boolean(s.Monitored), path: String(s.Path).replace(/\/+$/, ''), addedAt: iso(s.Added),
      aliases: [
        ...(s.TvdbId ? [{ provider: 'tvdb', namespace: 'series', value: String(s.TvdbId) }] : []),
        ...(s.TvMazeId ? [{ provider: 'tvmaze', namespace: 'series', value: String(s.TvMazeId) }] : []),
        ...(s.ImdbId ? [{ provider: 'imdb', namespace: 'series', value: String(s.ImdbId) }] : []),
        ...(s.TmdbId ? [{ provider: 'tmdb', namespace: 'tv', value: String(s.TmdbId) }] : []),
      ],
      units: json<{ seasonNumber: number; monitored: boolean }[]>(s.Seasons, []).map((x) => ({ season: x.seasonNumber, monitored: x.monitored })),
      files: filesBySeries.get(Number(s.Id)) ?? [],
      tags: tagsOf(s.Tags, labels),
    };
  });
  lap(`Sonarr: ${plan.works.length} series, ${[...filesBySeries.values()].reduce((n, l) => n + l.length, 0)} files read`);
  const r = await applyPlan(db, plan);
  lap(`Sonarr applied: ${r.works.created} created, ${r.works.matched} matched, ${r.files} files`);

  // Seasons and episodes straight from Sonarr (a refresh would fetch them from TVDB/TMDB instead), linked to their files.
  const c = await db.connect();
  try {
    await c.query(`create temp table sw as select e.value::int as tvdb, e.work_id from external_id e where e.provider = 'tvdb' and e.namespace = 'series' and e.work_id is not null`);
    await c.query(`create temp table ep (id uuid default gen_random_uuid(), tvdb int, season int, episode int, absolute int, title text, air date, monitored bool, file_path text)`);
    const tvdbOf = new Map(series.map((s) => [Number(s.Id), Number(s.TvdbId) || 0]));
    const relPath = new Map<number, string>();
    for (const f of sq.prepare(`select Id, SeriesId, RelativePath from EpisodeFiles`).iterate() as Iterable<{ Id: number; SeriesId: number; RelativePath: string }>) relPath.set(f.Id, `${seriesPath.get(f.SeriesId)}/${f.RelativePath}`);
    let batch: unknown[][] = [[], [], [], [], [], [], [], []];
    let n = 0;
    const flush = async () => {
      if (!batch[0]!.length) return;
      await c.query(`insert into ep (tvdb, season, episode, absolute, title, air, monitored, file_path) select * from unnest($1::int[], $2::int[], $3::int[], $4::int[], $5::text[], $6::date[], $7::bool[], $8::text[])`, batch);
      n += batch[0]!.length;
      batch = [[], [], [], [], [], [], [], []];
    };
    for (const e of sq.prepare(`select SeriesId, SeasonNumber, EpisodeNumber, AbsoluteEpisodeNumber, Title, AirDate, Monitored, EpisodeFileId from Episodes`).iterate() as Iterable<Record<string, unknown>>) {
      const tvdb = tvdbOf.get(Number(e.SeriesId));
      if (!tvdb) continue;
      [tvdb, e.SeasonNumber, e.EpisodeNumber, e.AbsoluteEpisodeNumber ?? null, e.Title ?? null, e.AirDate || null, Boolean(e.Monitored), relPath.get(Number(e.EpisodeFileId)) ?? null].forEach((v, i) => batch[i]!.push(v));
      if (batch[0]!.length >= 20_000) await flush();
    }
    await flush();
    lap(`${n} episodes staged`);
    await c.query(`create temp table sn as select gen_random_uuid() as id, sw.work_id, ep.season, bool_or(ep.monitored) as monitored from ep join sw using (tvdb) group by sw.work_id, ep.season`);
    await c.query(`insert into unit (id, work_id, kind, title, numbering, monitored) select id, work_id, 'season', case season when 0 then 'Specials' else 'Season ' || season end, jsonb_build_object('aired', jsonb_build_object('season', season)), monitored from sn`);
    await c.query(`insert into unit (id, work_id, parent_id, kind, title, air_date, numbering, monitored)
      select ep.id, sw.work_id, sn.id, 'episode', ep.title, ep.air,
             jsonb_build_object('aired', jsonb_build_object('season', ep.season, 'episode', ep.episode)) || case when ep.absolute is not null then jsonb_build_object('absolute', ep.absolute) else '{}' end,
             ep.monitored
      from ep join sw using (tvdb) join sn on sn.work_id = sw.work_id and sn.season = ep.season`);
    lap('Seasons and episodes inserted');
    const linked = await c.query(`update file f set unit_ids = x.ids from (select file_path, array_agg(id) as ids from ep where file_path is not null group by file_path) x where f.path = x.file_path`);
    lap(`${linked.rowCount} files linked to their episodes`);
  } finally {
    c.release();
  }
  sq.close();
}

// Artwork, overview and genres the old apps already had, so the demo needs no metadata calls.
await db.query(`delete from job where kind = 'refresh-metadata'`);
for (let i = 0; i < art_rows.length; i += 10_000) {
  const b = art_rows.slice(i, i + 10_000);
  await db.query(
    `update work w set metadata = w.metadata || jsonb_strip_nulls(jsonb_build_object('overview', x.overview, 'poster_path', x.poster, 'backdrop_path', x.backdrop, 'genres', x.genres::jsonb))
     from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) as x(provider, ns, value, overview, poster, backdrop, genres)
     join external_id e on e.provider = x.provider and e.namespace = x.ns and e.value = x.value
     where w.id = e.work_id`,
    [b.map((r) => r.provider), b.map((r) => r.ns), b.map((r) => r.value), b.map((r) => r.overview ?? null), b.map((r) => r.poster ?? null), b.map((r) => r.backdrop ?? null), b.map((r) => JSON.stringify(r.genres))],
  );
}
await db.query('analyze');
lap('Artwork and overviews copied');
const { rows: [count] } = await db.query(`select count(*) filter (where kind = 'movie') as movies, count(*) filter (where kind = 'series') as series, (select count(*) from file) as files, (select count(*) from unit) as units from work`);
console.log(count);
console.log(`\nDemo ready. Start it on its own ports:\n  DATABASE_URL=<your DATABASE_URL with /muse_demo> PORT=4100 MUSE_WORKER=off node apps/server/src/main.ts\n  MUSE_API=http://127.0.0.1:4100 pnpm --filter @muse/web exec vite --port 5174`);
await db.end();
