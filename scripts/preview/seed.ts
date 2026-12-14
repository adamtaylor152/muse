// A small, fully populated library for reviewing the design: a handful of real titles (TMDB data and artwork, through
// MUSE's own add-to-library path), files on disk at different qualities, a wanted list, requests, history, a blocklist,
// things needing attention, and downloads in progress through the stand-in indexer and clients (scripts/preview/fakes.ts).
// Builds a throwaway database, muse_preview, and a .preview folder. Your own database (muse) is not touched.
// Usage: node --env-file=.env scripts/preview/seed.ts   then start the "preview-*" launch configs.
// The owner account uses MUSE_DEV_USERNAME / MUSE_DEV_PASSWORD from .env.
import { filmFile, PLEX_FILMS } from './plex-films.ts';
import { closeSync, ftruncateSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { aggregator, PROVIDER_RATES, throttle } from '../../packages/cache/src/index.ts';
import { Tmdb } from '../../packages/metadata/src/index.ts';
import { parse } from '../../packages/parser/src/index.ts';
import { hashPassword } from '../../apps/server/src/auth.ts';
import { plannedPath } from '../../apps/server/src/acquire.ts';
import { setConfig } from '../../apps/server/src/config.ts';
import { enqueue, raise, setSetting } from '../../apps/server/src/jobs.ts';
import { savePlexToken, setAccountToken } from '../../apps/server/src/identity.ts';
import { refreshPlays } from '../../apps/server/src/plays.ts';
import { librarySnapshot } from '../../apps/server/src/stats.ts';
import { addToLibrary, saveTmdbRecord, type TmdbType } from '../../apps/server/src/library.ts';
import { addArtist, COVER, musicBrainz, syncAlbumTracks } from '../../apps/server/src/music.ts';
import { migrate } from '../../apps/server/src/migrate.ts';
import { createRequest } from '../../apps/server/src/routes-people.ts';
import { mapFileUnits } from '../../apps/server/src/scanner.ts';
import { coreHandlers } from '../../apps/server/src/worker.ts';

const pg = createRequire(new URL('../../apps/server/package.json', import.meta.url))('pg') as typeof import('pg').default;
if (!process.env.DATABASE_URL) throw new Error('Run with --env-file=.env');
// The preview seals its stand-in tokens with its own fixed key, the same one the "preview-server" launch config sets,
// so the database opens on any checkout whatever secret.key this machine has. Nothing real is sealed with it.
process.env.MUSE_SECRET_KEY = 'muse-preview-throwaway-secret-key';
const ROOT = resolve(import.meta.dirname, '../../.preview');
const FAKES = 'http://127.0.0.1:4180';
const GB = 1024 ** 3;
const DAY = 86_400_000;

// ---------- What the library holds ----------
type Have = { name: string; days: number; gb: number };
type Title = { type: TmdbType; tmdbId: number; days: number; file?: Have; seasons?: Record<number, { name: string; episodes: number[] | 'all'; days: number; gb: number }> ; download?: boolean; unmonitored?: boolean };
const TITLES: Title[] = [
  // Movies: 4K, 1080p, one that could be better (720p), one missing, one downloading, one not out yet.
  { type: 'movie', tmdbId: 693134, days: 40, file: { name: 'Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.7.1.Atmos-MERIDIAN', days: 38, gb: 64 } },
  { type: 'movie', tmdbId: 872585, days: 90, file: { name: 'Oppenheimer.2023.1080p.BluRay.x264.DTS-HD.MA.5.1-NORTHWIND', days: 88, gb: 14 } },
  { type: 'movie', tmdbId: 414906, days: 120, file: { name: 'The.Batman.2022.720p.WEB-DL.DD5.1.H.264-QUILL', days: 119, gb: 2.4 } },
  { type: 'movie', tmdbId: 27205, days: 300, file: { name: 'Inception.2010.1080p.BluRay.x265.10bit.AAC5.1-PIXELFOX', days: 299, gb: 2.8 } },
  { type: 'movie', tmdbId: 666277, days: 6 },
  { type: 'movie', tmdbId: 786892, days: 1, download: true },
  { type: 'movie', tmdbId: 1003596, days: 3 },
  // TV: one complete in 4K, one partly there (some missing, some downloading), one with a season you skip.
  { type: 'tv', tmdbId: 126308, days: 60, seasons: { 1: { name: 'Shogun.2024.S{S}E{E}.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-LUMEN', episodes: 'all', days: 55, gb: 6 } } },
  { type: 'tv', tmdbId: 95396, days: 30, download: true, seasons: {
    1: { name: 'Severance.S{S}E{E}.1080p.ATVP.WEB-DL.DDP5.1.Atmos.H.264-LUMEN', episodes: 'all', days: 28, gb: 3.5 },
    2: { name: 'Severance.S{S}E{E}.1080p.ATVP.WEB-DL.DDP5.1.Atmos.H.264-LUMEN', episodes: [1, 2, 3, 4, 5, 6], days: 9, gb: 3.6 },
  } },
  { type: 'tv', tmdbId: 136315, days: 14, seasons: { 1: { name: 'The.Bear.S{S}E{E}.720p.HDTV.x264-TIDEWATER', episodes: 'all', days: 12, gb: 0.9 }, 2: { name: 'The.Bear.S{S}E{E}.1080p.WEB-DL.DDP5.1.H.264-QUILL', episodes: [1, 2, 3], days: 5, gb: 1.8 } } },
];
// Asked for by someone else, waiting for approval.
const REQUESTS: { type: TmdbType; tmdbId: number; who: string; note?: string }[] = [
  { type: 'movie', tmdbId: 1184918, who: 'sam', note: 'For movie night on Friday?' },
  { type: 'tv', tmdbId: 100088, who: 'jordan' },
];

// ---------- Fresh database and folders ----------
const url = new URL(process.env.DATABASE_URL);
url.pathname = '/muse_preview';
const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
await admin.connect();
await admin.query('drop database if exists muse_preview with (force)');
await admin.query('create database muse_preview');
await admin.end();
const db = new pg.Pool({ connectionString: url.toString(), max: 4 });
const c = await db.connect();
await migrate(c);
c.release();
rmSync(ROOT, { recursive: true, force: true });
const MOVIES = join(ROOT, 'library/Movies');
const TV = join(ROOT, 'library/TV');
const MUSIC = join(ROOT, 'library/Music');
for (const d of [MOVIES, TV, MUSIC, join(ROOT, 'downloads'), join(ROOT, 'incoming')]) mkdirSync(d, { recursive: true });

/** An empty file that reports the size a real one would have (sparse: takes no disk space). */
function fakeFile(path: string, bytes: number) {
  mkdirSync(resolve(path, '..'), { recursive: true });
  const fd = openSync(path, 'w');
  ftruncateSync(fd, Math.round(bytes));
  closeSync(fd);
}

// TMDB through MUSE's shared cache first, like the server does, paced.
const aggUrl = process.env.MUSE_AGGREGATOR_URL ?? 'https://api.ajtaylor.net';
const agg = aggUrl === 'off' ? undefined : aggregator(aggUrl, { token: process.env.MUSE_AGGREGATOR_TOKEN });
const paced = throttle(fetch, PROVIDER_RATES);
const tmdb = new Tmdb({ apiKey: process.env.TMDB_API_KEY ?? 'none', fetch: agg ? agg.tmdbFetch(paced) : paced });
const handlers = coreHandlers(db, tmdb);

// ---------- People ----------
const owner = process.env.MUSE_DEV_USERNAME ?? 'owner';
await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, '{admin}')`, [owner, await hashPassword(process.env.MUSE_DEV_PASSWORD ?? 'preview')]);
const people = new Map<string, string>();
// The made-up people keep their own accounts even if the owner signs in with one of their names.
const nm = (who: string) => (who === owner ? `${who}-demo` : who);
for (const who of ['sam', 'jordan']) {
  const { rows: [u] } = await db.query<{ id: string }>(`insert into app_user (username, roles) values ($1, '{request,create_issues}') returning id`, [nm(who)]);
  people.set(who, u!.id);
}

// ---------- Folders, indexers, download clients ----------
await db.query(`insert into root_folder (path, kind) values ($1, 'movie'), ($2, 'series'), ($3, 'music')`, [MOVIES, TV, MUSIC]);
await db.query(
  `insert into indexer (name, implementation, settings, priority) values
     ('Usenet Central', 'newznab', $1, 10), ('Open Tracker', 'torznab', $2, 25)`,
  // The full /api path: the server takes a URL ending in /newznab or /torznab as the endpoint itself and adds nothing.
  [{ url: `${FAKES}/newznab/api`, apiKey: 'preview' }, { url: `${FAKES}/torznab/api`, apiKey: 'preview' }],
);
await db.query(
  `insert into download_client (name, implementation, settings, category) values ('SABnzbd', 'sabnzbd', $1, 'muse'), ('qBittorrent', 'qbittorrent', $2, 'muse')`,
  [{ url: `${FAKES}/sab`, apiKey: 'preview' }, { url: `${FAKES}/qbt`, username: 'preview', password: 'preview' }],
);
// Only the titles marked `download` get searched: no background searches over the rest of the wanted list.
await setConfig(db, 'indexing', { backgroundSearchesPerRun: 0 });

// ---------- Titles ----------
const ago = (days: number) => new Date(Date.now() - days * DAY);
const pad = (n: number) => String(n).padStart(2, '0');
const downloads: string[] = [];
for (const t of TITLES) {
  const e = await addToLibrary(db, tmdb, t.type, t.tmdbId);
  console.log(`Added ${e.title}`);
  await db.query(`update work set added_at = $2 where id = $1`, [e.id, ago(t.days)]);
  await db.query(`update activity set at = $2 where work_id = $1 and kind = 'added'`, [e.id, ago(t.days)]);
  const folder = join(t.type === 'movie' ? MOVIES : TV, `${e.title.replace(/[:/\\?*"<>|]/g, '')}${e.year ? ` (${e.year})` : ''}`);
  await db.query(`update work set path = $2 where id = $1`, [e.id, folder]);
  if (t.type === 'tv') await handlers['sync-episodes']!({ workId: e.id });
  const files: { path: string; name: string; gb: number; days: number }[] = [];
  // Files sit where an import would have put them: renamed by the naming format, not the release name.
  const w = { id: e.id, kind: t.type === 'movie' ? 'movie' : 'series', title: e.title, year: e.year ?? null, path: folder, root_folder_id: null };
  const named = async (name: string) => (await plannedPath(db, w, parse(name), '.mkv')) ?? join(folder, `${name}.mkv`);
  if (t.file) files.push({ path: await named(t.file.name), name: t.file.name, gb: t.file.gb, days: t.file.days });
  for (const [s, spec] of Object.entries(t.seasons ?? {})) {
    const { rows } = await db.query<{ n: number }>(
      `select (u.numbering->'aired'->>'episode')::int as n from unit u where u.work_id = $1 and u.kind = 'episode' and (u.numbering->'aired'->>'season')::int = $2 order by 1`, [e.id, Number(s)]);
    for (const { n } of rows) {
      if (spec.episodes !== 'all' && !spec.episodes.includes(n)) continue;
      const name = spec.name.replace('{S}', pad(Number(s))).replace('{E}', pad(n));
      files.push({ path: await named(name), name, gb: spec.gb, days: spec.days - n * 0.2 });
    }
  }
  for (const f of files) {
    fakeFile(f.path, f.gb * GB);
    await db.query(`insert into file (work_id, path, size, release_title, facts, imported_at) values ($1, $2, $3, $4, $5, $6)`,
      [e.id, f.path, Math.round(f.gb * GB), f.name, parse(f.name), ago(f.days)]);
  }
  if (files.length) {
    await mapFileUnits(db, e.id);
    const first = files.reduce((a, b) => (a.days > b.days ? a : b));
    await db.query(`insert into activity (at, kind, work_id, message) values ($1, 'grabbed', $2, $3), ($4, 'imported', $2, $5)`,
      [ago(first.days + 0.05), e.id, `Sent ${first.name} to ${t.type === 'movie' ? 'SABnzbd' : 'qBittorrent'}`, ago(first.days), `Imported ${first.name}`]);
  }
  if (t.download) downloads.push(e.id);
}

// ---------- Duplicate copies (Activity → Library health → Duplicate copies) ----------
// An older 720p Oppenheimer beside the 1080p one, and a second Severance S01E01. An old Dune: Part Two rip only Plex
// knows about is added with the Plex server below.
const fileOf = async (tmdbId: number, episode?: [number, number]) => (await db.query<{ work_id: string; path: string; unit_ids: string[] }>(
  `select f.work_id, f.path, f.unit_ids from file f join external_id e on e.work_id = f.work_id and e.provider = 'tmdb' and e.value = $1
   left join unit u on u.id = f.unit_ids[1] where $2::int is null or ((u.numbering->'aired'->>'season')::int = $2 and (u.numbering->'aired'->>'episode')::int = $3) limit 1`,
  [String(tmdbId), episode?.[0] ?? null, episode?.[1] ?? null])).rows[0];
for (const [tmdbId, ep, name, gb] of [[872585, undefined, 'Oppenheimer.2023.720p.WEB-DL.DD5.1.H.264-FLUX', 3.1], [95396, [1, 1], 'Severance.S01E01.720p.HDTV.x264-DIMENSION', 0.9]] as const) {
  const f = await fileOf(tmdbId, ep as [number, number] | undefined);
  if (!f) continue;
  const path = join(resolve(f.path, '..'), `${name}.mkv`);
  fakeFile(path, gb * GB);
  await db.query(`insert into file (work_id, path, size, unit_ids, release_title, facts, imported_at) values ($1, $2, $3, $4, $5, $6, $7)`,
    [f.work_id, path, Math.round(gb * GB), f.unit_ids, name, parse(name), ago(300)]);
}

// The Bear's season 2 episodes after the ones on disk are moved into the coming days, so Up next and the calendar
// have something to show. ponytail: invented dates, preview only.
const { rows: [bear] } = await db.query<{ id: string }>(`select w.id from work w join external_id e on e.work_id = w.id where e.provider = 'tmdb' and e.namespace = 'tv' and e.value = '136315'`);
if (bear) {
  await db.query(
    `update unit u set air_date = current_date + x.offset_days from (
       select id, (row_number() over (order by (numbering->'aired'->>'episode')::int) * 2 - 1)::int as offset_days from unit
       where work_id = $1 and kind = 'episode' and (numbering->'aired'->>'season')::int = 2 and (numbering->'aired'->>'episode')::int > 3) x where u.id = x.id`, [bear.id]);
}

// ---------- Requests ----------
for (const r of REQUESTS) {
  const id = people.get(r.who)!;
  const u = { id, username: nm(r.who), email: null, roles: ['request', 'create_issues'], avatar: null, ratingCap: null, quota: {} };
  const res = await createRequest(db, tmdb, undefined, u, { type: r.type, tmdbId: r.tmdbId, note: r.note });
  if (res.code >= 300) console.log(`Request for ${r.tmdbId} not made: ${JSON.stringify(res.body)}`);
}
await db.query(`update request set created_at = now() - interval '5 hours'`);

// ---------- Blocklist, attention, older history ----------
const workByTmdb = async (id: number) => (await db.query<{ work_id: string }>(`select work_id from external_id where provider = 'tmdb' and value = $1`, [String(id)])).rows[0]?.work_id;
const batman = await workByTmdb(414906);
const pastLives = await workByTmdb(666277);
await db.query(`insert into blocklist (work_id, title, guid, reason, created_at) values
  ($1, 'The.Batman.2022.1080p.WEBRip.x265-PIXELFOX', 'preview-1', 'Download failed: the files were incomplete', now() - interval '3 days'),
  ($1, 'The.Batman.2022.2160p.BluRay.x265.10bit.HDR10-KESTREL', 'preview-2', 'Stalled with no peers for 6 hours', now() - interval '1 day'),
  ($2, 'Past.Lives.2023.1080p.WEB-DL.DDP5.1.H.264-QUILL', 'preview-3', 'Removed by you: wrong language', now() - interval '2 hours')`, [batman, pastLives]);
await db.query(`insert into activity (at, kind, work_id, message) values
  (now() - interval '3 days', 'failed', $1, 'The.Batman.2022.1080p.WEBRip.x265-PIXELFOX failed (the files were incomplete). Trying another release.'),
  (now() - interval '1 day', 'failed', $1, 'The.Batman.2022.2160p.BluRay.x265.10bit.HDR10-KESTREL failed (stalled with no peers). Trying another release.')`, [batman]);
await raise(db, { kind: 'import-failed', workId: pastLives, title: 'Couldn’t import Past Lives', detail: 'The download finished, but the only video file in it is 48 MB: it looks like a sample, not the film.', actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: 'preview:import' });
await raise(db, { kind: 'disk-space', tone: 'info', title: 'Your Movies folder is getting full', detail: '212 GB free of 4 TB. MUSE keeps downloading until 20 GB is left.', actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: 'preview:disk' });

// ---------- Watching: a year of plays, people with faces, a few things part-watched ----------
// ponytail: made-up viewing, written as the moments live recording keeps (a start and a stop per sitting).
let seed = 7;
const rnd = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
for (const who of ['riley', 'alex']) {
  const { rows: [u] } = await db.query<{ id: string }>(`insert into app_user (username, roles) values ($1, '{request,create_issues}') returning id`, [nm(who)]);
  people.set(who, u!.id);
}
// How much each person watches, and what: tv (shows in the library), movie, or other (titles on Plex that MUSE doesn't manage).
const WATCH = [
  { name: owner, account: '9001', often: 0.55, likes: { tv: 4, movie: 3, other: 3 } },
  { name: nm('sam'), account: '9002', often: 0.45, likes: { tv: 2, movie: 5, other: 3 } },
  { name: nm('jordan'), account: '9003', often: 0.35, likes: { tv: 6, movie: 1, other: 3 } },
  { name: nm('riley'), account: '9004', often: 0.25, likes: { tv: 3, movie: 3, other: 4 } },
  { name: nm('alex'), account: '9005', often: 0.15, likes: { tv: 2, movie: 2, other: 6 } },
];
for (const p of WATCH) {
  await db.query(`update app_user set plex_id = $2, avatar = null, share_activity = true where username = $1`, [p.name, p.account]);
}
await setSetting(db, 'plex.ownerId', '9001');
await setAccountToken(db, 'preview-owner'); // the owner's plex.tv account, answered by the stand-in (sharing on the People screen)
await savePlexToken(db, (await db.query<{ id: string }>(`select id from app_user where username = $1`, [owner])).rows[0]!.id, 'preview-owner'); // so Mark watched reaches the stand-in Plex
const { rows: [plex] } = await db.query<{ id: string }>(`insert into media_server (kind, name, settings) values ('plex', 'Living Room Plex', $1) returning id`,
  [{ url: `${FAKES}/plex`, token: 'preview', machineId: 'preview' }]);

const dune2 = await fileOf(693134);
if (dune2) {
  const old = join(ROOT, 'library/Old Rips/Dune Part Two 2024 480p DVDRip.avi');
  fakeFile(old, 1.4 * GB);
  await db.query(`insert into media_item (server_id, key, section_key, type, title, year, files, work_id, match) values ($1, 'old-dune2', '1', 'movie', 'Dune: Part Two', 2024, $2, $3, 'matched')`,
    [plex!.id, [dune2.path, old], dune2.work_id]);
}

type Item = { key: string; title: string; minutes: number; workId?: string; unitId?: string; show?: string; season?: number; episode?: number; since: number; until?: number };
const MOVIE_MINUTES: Record<number, number> = { 693134: 166, 872585: 180, 414906: 176, 27205: 148 };
// Not watched lately, so Stats has files to suggest cleaning up.
const WATCHED_UNTIL: Record<number, number> = { 414906: 100, 27205: 200 };
const movies: Item[] = [];
for (const [tmdbId, minutes] of Object.entries(MOVIE_MINUTES)) {
  const { rows: [m] } = await db.query<{ id: string; title: string; since: number }>(
    `select w.id, w.title, extract(epoch from now() - min(f.imported_at)) / 86400 as since from work w join file f on f.work_id = w.id
     join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.value = $1 group by w.id`, [tmdbId]);
  if (m) movies.push({ key: `m${tmdbId}`, title: m.title, minutes, workId: m.id, since: m.since, until: WATCHED_UNTIL[Number(tmdbId)] });
}
const OTHER = PLEX_FILMS.map(([key, title], i) => ({ key, title, minutes: 100 + ((i * 17) % 60), since: 400 }));
// Plex's copy of them, not matched to the library yet, so MUSE offers to add them (Settings, Home's note).
await db.query(
  `insert into media_item (server_id, key, section_key, type, title, year, duration_ms, guids, files, match)
   select $1, x.key, '1', 'movie', x.title, x.year, 7200000, jsonb_build_array(jsonb_build_object('provider', 'tmdb', 'namespace', 'movie', 'value', x.tmdb::text)), array[x.file], 'unmatched'
   from jsonb_to_recordset($2::jsonb) as x(key text, title text, year int, tmdb int, file text)`,
  [plex!.id, JSON.stringify(PLEX_FILMS.map(([key, title, year, tmdb]) => ({ key, title, year, tmdb, file: filmFile(title, year) })))]);
await raise(db, { kind: 'media-server-unmatched', tone: 'info', title: `${PLEX_FILMS.length} titles on Living Room Plex aren’t matched to the library`,
  detail: 'Add them to the library (as not wanted, so nothing downloads), match them by hand in Settings → Plex and Jellyfin → Unmatched, or fix the match in Plex and sync again.',
  actions: [{ label: 'Add them to the library', action: 'media-import' }, { label: 'Sync again', action: 'media-sync' }, { label: 'Ignore', action: 'dismiss' }], dedupeKey: `ms-unmatched:${plex!.id}` });
// Episodes with a file, in order, per show; each person works through them.
const { rows: eps } = await db.query<{ work_id: string; show: string; unit_id: string; title: string | null; s: number; e: number; minutes: number | null; since: number }>(
  `select w.id as work_id, w.title as show, u.id as unit_id, u.title, (u.numbering->'aired'->>'season')::int as s, (u.numbering->'aired'->>'episode')::int as e,
     (u.metadata->>'runtime')::int as minutes, extract(epoch from now() - min(f.imported_at)) / 86400 as since
   from file f cross join unnest(f.unit_ids) fu join unit u on u.id = fu join work w on w.id = u.work_id
   group by w.id, u.id order by w.title, s, e`);
const shows = [...Map.groupBy(eps, (x) => x.work_id).values()].map((list) => list.map((x): Item => ({
  key: `e${x.unit_id}`, title: x.title ?? `Episode ${x.e}`, minutes: x.minutes ?? 45, workId: x.work_id, unitId: x.unit_id, show: x.show, season: x.s, episode: x.e, since: x.since })));
// Plex's copy of the library's films and episodes (same keys as the plays), so Mark watched has something to mark on Plex.
// Their libraries (4 and 2) aren't in the stand-in's section list, so a library sync leaves them alone.
const onPlex = [...movies, ...shows.flat()];
await db.query(
  `insert into media_item (server_id, key, section_key, type, parent_key, title, season, episode, work_id, unit_id, match)
   select $1, x.key, case when x.unit is null then '4' else '2' end, case when x.unit is null then 'movie' else 'episode' end, case when x.unit is null then null else 's' || x.work end,
     x.title, x.season, x.episode, x.work, x.unit, 'matched'
   from jsonb_to_recordset($2::jsonb) as x(key text, title text, season int, episode int, work uuid, unit uuid)`,
  [plex!.id, JSON.stringify(onPlex.map((it) => ({ key: it.key, title: it.title, season: it.season, episode: it.episode, work: it.workId, unit: it.unitId })))]);
await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match)
   select distinct on (x.work) $1::uuid, 's' || x.work, '2', 'show', x.show, x.work, 'matched' from jsonb_to_recordset($2::jsonb) as x(work uuid, show text)`,
  [plex!.id, JSON.stringify(shows.flat().map((it) => ({ work: it.workId, show: it.show })))]);
// What a real sync records for each title, so "Play on Plex" shows on the films and shows the stand-in has.
await db.query(
  `insert into external_id (provider, namespace, value, work_id)
   select distinct on (work_id) 'plex', $1::text, key, work_id from media_item
   where server_id = $1::uuid and match = 'matched' and type in ('movie', 'show') and work_id is not null order by work_id, key
   on conflict do nothing`, [plex!.id]);
// Shows on Plex that MUSE doesn't manage, there all year.
for (const [show, minutes, seasons] of [['The Office', 22, 4], ['Ted Lasso', 32, 3], ['Bluey', 8, 3]] as const) {
  shows.push(Array.from({ length: seasons * 10 }, (_, i): Item => ({ key: `${show}-${i}`, title: `Episode ${(i % 10) + 1}`, minutes, show, season: Math.floor(i / 10) + 1, episode: (i % 10) + 1, since: 400 })));
}
const PLAYERS = [{ title: 'Living Room', product: 'Plex for Apple TV', platform: 'tvOS', local: true }, { title: 'Bedroom TV', product: 'Plex for Roku', platform: 'Roku', local: true },
  { title: 'iPhone', product: 'Plex for iOS', platform: 'iOS', local: false }, { title: 'Chrome', product: 'Plex Web', platform: 'Chrome', local: true }];
const events: Record<string, unknown>[] = [];
let n = 0;
/** One sitting: started `daysAgo` days ago at `hour`, watched `share` of the item. */
function sit(p: (typeof WATCH)[number], it: Item, daysAgo: number, hour: number, share: number) {
  const start = new Date(Date.now() - daysAgo * DAY);
  start.setHours(Math.floor(hour), Math.floor((hour % 1) * 60), 0, 0);
  const dur = it.minutes * 60_000;
  const pos = Math.round(dur * Math.min(share, 1));
  if (start.getTime() + pos > Date.now()) return;
  if (start.getTime() < Date.now() - it.since * DAY) return; // not before the file arrived (the day check above ignores the hour)
  const decision = rnd() < 0.7 ? 'direct play' : rnd() < 0.5 ? 'direct stream' : 'transcode';
  const base = { server_id: plex!.id, session: `preview-${n++}`, item_key: it.key, account: p.account, account_name: p.name, media_type: it.show ? 'episode' : 'movie',
    title: it.title, show_title: it.show ?? null, season: it.season ?? null, episode: it.episode ?? null, work_id: it.workId ?? null, unit_id: it.unitId ?? null,
    duration_ms: dur, credits_ms: Math.round(dur * 0.95), decision, player: pick(PLAYERS) };
  events.push({ ...base, state: 'playing', position_ms: 0, at: start }, { ...base, state: 'stopped', position_ms: pos, at: new Date(start.getTime() + pos) });
}
const progress = new Map<string, number>(); // person + show → next episode
for (let day = 364; day >= 3; day--) { // the last two days hold the part-watched ones below
  const weekend = [0, 6].includes(new Date(Date.now() - day * DAY).getDay());
  for (const p of WATCH) {
    if (rnd() > p.often * (weekend ? 1.4 : 1)) continue;
    let hour = pick(weekend ? [10, 13, 15, 16, 18, 19, 19, 20, 20, 21, 21, 22] : [7, 12, 17, 18, 19, 19, 20, 20, 20, 21, 21, 22, 23]) + rnd();
    const total = p.likes.tv + p.likes.movie + p.likes.other;
    const r = rnd() * total;
    const kind = r < p.likes.tv ? 'tv' : r < p.likes.tv + p.likes.movie ? 'movie' : 'other';
    const partly = () => (rnd() < 0.12 ? 0.2 + rnd() * 0.5 : 0.96 + rnd() * 0.04);
    if (kind === 'tv') {
      const show = pick(shows.filter((x) => (x[progress.get(`${p.name}:${x[0]!.key}`) ?? 0]?.since ?? 0) >= day));
      if (!show) continue;
      const k = `${p.name}:${show[0]!.key}`;
      for (let b = rnd() < 0.3 ? 2 + Math.floor(rnd() * 3) : 1; b > 0; b--) {
        const it = show[progress.get(k) ?? 0];
        if (!it || it.since < day) break;
        sit(p, it, day, hour, partly());
        progress.set(k, (progress.get(k) ?? 0) + 1);
        hour += it.minutes / 60 + 0.1;
      }
    } else {
      const it = pick((kind === 'movie' ? movies : OTHER).filter((m) => m.since >= day && (m.until ?? 0) <= day));
      if (it) sit(p, it, day, hour, partly());
    }
  }
}
// Part-watched lately, by people who haven't seen it before, so titles show someone in the middle of them.
const byName = (name: string) => WATCH.find((p) => p.name === nm(name))!;
const firstTime = (p: (typeof WATCH)[number], it: Item) => events.splice(0, events.length, ...events.filter((e) => !(e.account === p.account && e.item_key === it.key)));
const movie = (tmdbId: number) => movies.find((m) => m.key === `m${tmdbId}`);
if (movie(693134)) { firstTime(WATCH[0]!, movie(693134)!); sit(WATCH[0]!, movie(693134)!, 1, 20.5, 0.45); }
if (movie(872585)) { firstTime(byName('riley'), movie(872585)!); sit(byName('riley'), movie(872585)!, 2, 21, 0.3); }
const sev = shows.find((s) => s[0]!.show === 'Severance');
if (sev?.at(-1)) { firstTime(byName('sam'), sev.at(-1)!); sit(byName('sam'), sev.at(-1)!, 0.2, new Date().getHours() - 1, 0.4); }
// Requests that came through: asked for, downloaded, then watched by the person who asked.
// Recent ones too, so the 30-day view has some (each asker watched it; one still hasn't).
for (const [tmdbId, who, days, watched] of [[872585, 'sam', 95, true], [126308, 'jordan', 62, true], [27205, 'alex', 305, true], [95396, 'riley', 29, true], [136315, 'jordan', 14, true], [693134, 'alex', 40, false]] as const) {
  const work = await workByTmdb(tmdbId);
  if (!work) continue;
  await db.query(`insert into request (work_id, user_id, status, decided_at, created_at) values ($1, $2, 'available', $3, $4)`, [work, people.get(who), ago(days - 1), ago(days)]);
  const first = movies.find((m) => m.workId === work) ?? shows.find((x) => x[0]!.workId === work)?.[0];
  if (watched && first) sit(byName(who), first, Math.min(days, first.since) - 2, 20, 1);
}
// Alex asked for Dune: Part Two and hasn't watched it yet.
events.splice(0, events.length, ...events.filter((e) => !(e.account === '9005' && e.work_id === movie(693134)?.workId)));

await db.query(
  `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, position_ms, duration_ms, credits_ms, decision, player, at)
   select server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, position_ms, duration_ms, credits_ms, decision, player, at
   from jsonb_to_recordset($1) as x(server_id uuid, session text, item_key text, account text, account_name text, media_type text, title text, show_title text, season int, episode int,
     work_id uuid, unit_id uuid, state text, position_ms int, duration_ms int, credits_ms int, decision text, player jsonb, at timestamptz)`, [JSON.stringify(events)]);
await refreshPlays(db);
console.log(`${events.length / 2} plays by ${WATCH.length} people`);

// The library's size each day of the past year, as the nightly snapshot would have written it.
await db.query(`
  insert into library_snapshot (day, titles, by_kind, episodes, files, bytes, by_resolution)
  select d::date,
    (select count(*) from work where added_at < d + interval '1 day' and status = 'active'),
    coalesce((select jsonb_object_agg(kind, jsonb_build_object('titles', titles, 'bytes', bytes)) from (
      select w.kind, count(distinct w.id) as titles, coalesce(sum(f.size), 0) as bytes from work w
      left join file f on f.work_id = w.id and f.imported_at < d + interval '1 day'
      where w.added_at < d + interval '1 day' and w.status = 'active' group by w.kind) k), '{}'),
    (select count(distinct u) from file, unnest(unit_ids) u where imported_at < d + interval '1 day'),
    (select count(*) from file where imported_at < d + interval '1 day'),
    (select coalesce(sum(size), 0) from file where imported_at < d + interval '1 day'),
    coalesce((select jsonb_object_agg(res, jsonb_build_object('files', n, 'bytes', bytes)) from (
      select coalesce(facts->>'resolution', 'unknown') as res, count(*) as n, sum(size) as bytes from file where imported_at < d + interval '1 day' group by 1) r), '{}')
  from generate_series(current_date - 364, current_date - 1, interval '1 day') d`);
await librarySnapshot(db);

// ---------- Watchlists ----------
// What the owner and Sam mean to watch; one came over from Seerr. Posters come from TMDB like any other title.
const WATCHLISTS: [string, TmdbType, number, 'muse' | 'seerr', number][] = [
  [owner, 'movie', 872585, 'muse', 1], [owner, 'tv', 100088, 'muse', 3], [owner, 'movie', 346698, 'seerr', 20], [owner, 'tv', 94997, 'muse', 6], [owner, 'movie', 1022789, 'muse', 9],
  [nm('sam'), 'movie', 872585, 'muse', 2], [nm('sam'), 'tv', 94997, 'muse', 4],
];
for (const [who, type, id, source, daysAgo] of WATCHLISTS) {
  const d = await tmdb.get<{ id: number; title?: string; name?: string; release_date?: string; first_air_date?: string }>(`/${type}/${id}`).catch(() => undefined);
  if (!d) continue;
  await saveTmdbRecord(db, type, d as Parameters<typeof saveTmdbRecord>[2]);
  const date = d.release_date || d.first_air_date;
  await db.query(
    `insert into watchlist_item (user_id, type, tmdb_id, title, year, source, added_at) select id, $2, $3, $4, $5, $6, now() - $7 * interval '1 day' from app_user where username = $1`,
    [who, type, id, d.title ?? d.name, date ? Number(date.slice(0, 4)) : null, source, daysAgo]);
}

// ---------- Downloads in progress ----------
// The server's worker picks these up when it starts: real searches against the stand-in indexer, sent to the stand-in clients.
await db.query(`delete from job`);
for (const id of downloads) await enqueue(db, 'search-work', { workId: id }, { dedupeKey: `search-work:${id}` });

// ---------- Showcase: Leaving Soon retention, playback policy, Plex Music plays & request routing rules ----------
await setSetting(db, 'retention', {
  keepDaysAfterWatched: 60,
  graceDays: 14,
  collectionName: 'Leaving Soon',
  pinToHome: true,
  rescueOnPlay: true,
  autoRecycle: false,
});
await setSetting(db, 'playback.policy', {
  concurrentLimit: 2,
  enforceConcurrent: false,
  autoStopPausedMinutes: 45,
  pausedMessage: 'Your stream has been paused for a while, freeing up the server.',
  guard4kTranscode: 'alert',
  transcode4kMessage: '4K HDR is transcoding on your player — pick the 1080p copy or set remote quality to Original.',
  exemptUserIds: [],
  dryRun: true,
});
await setSetting(db, 'subtitles.policy', { enabled: false, languages: ['en'], fix4kBurnIn: true, hearingImpaired: false });

const inception = await workByTmdb(27205);
if (batman) {
  await db.query(
    `insert into retention_item (work_id, status, queued_at, expires_at, reason) values ($1, 'queued', now() - interval '6 days', now() + interval '8 days', 'Watched 100 days ago') on conflict (work_id) do nothing`,
    [batman],
  );
}
if (inception) {
  await db.query(
    `insert into retention_item (work_id, status, queued_at, expires_at, reason) values ($1, 'queued', now() - interval '11 days', now() + interval '3 days', 'Watched 200 days ago') on conflict (work_id) do nothing`,
    [inception],
  );
}

// Sample Request Override Rule routing Japanese Animation / Anime requests to the default 1080p target.
const { rows: [defaultTarget] } = await db.query<{ id: string }>(`select id from quality_target order by is_default desc, name limit 1`);
const { rows: [tvRoot] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'series' limit 1`);
if (defaultTarget) {
  await db.query(
    `insert into request_rule (name, priority, enabled, media_type, genres, languages, target_id, root_folder_id)
     values ('Anime → 1080p TV', 10, true, 'tv', '{Animation}', '{ja}', $1, $2)`,
    [defaultTarget.id, tvRoot?.id ?? null],
  );
}

// Sample Plex Music / Plexamp track plays so History → Music and Stats → Top Music have real listening activity.
const MUSIC_TRACKS = [
  ['Radiohead', 'In Rainbows', 'Weird Fishes/Arpeggi', 318_000],
  ['Daft Punk', 'Random Access Memories', 'Giorgio by Moroder', 544_000],
  ['Khruangbin', 'The Universe Smiles Upon You', 'White Gloves', 218_000],
  ['Bonobo', 'Migration', 'Kerala', 237_000],
] as const;
const musicEvents: Record<string, unknown>[] = [];
for (let i = 0; i < MUSIC_TRACKS.length; i++) {
  const [artist, album, track, dur] = MUSIC_TRACKS[i]!;
  const who = WATCH[i % WATCH.length]!;
  const start = new Date(Date.now() - (i + 1) * 3 * 3_600_000);
  const base = {
    server_id: plex!.id, session: `preview-music-${i}`, item_key: `tr-${i}`, account: who.account, account_name: who.name,
    media_type: 'track', title: track, show_title: artist, album_title: album, duration_ms: dur,
    decision: 'direct play', player: { title: 'iPhone', product: 'Plexamp', platform: 'iOS', local: false },
  };
  musicEvents.push({ ...base, state: 'playing', position_ms: 0, at: start }, { ...base, state: 'stopped', position_ms: dur, at: new Date(start.getTime() + dur) });
}
await db.query(
  `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, album_title, state, position_ms, duration_ms, decision, player, at)
   select server_id, session, item_key, account, account_name, media_type, title, show_title, album_title, state, position_ms, duration_ms, decision, player, at
   from jsonb_to_recordset($1) as x(server_id uuid, session text, item_key text, account text, account_name text, media_type text, title text, show_title text, album_title text,
     state text, position_ms int, duration_ms int, decision text, player jsonb, at timestamptz)`,
  [JSON.stringify(musicEvents)],
);
await refreshPlays(db);

// Sample Smart Collections (4K Dolby Vision, Seasonal Holiday Movies, and Lossless FLAC Music)
await db.query(
  `insert into smart_collection (name, description, media_type, rules, season_start, season_end, pin_to_home, sort_by) values
     ('4K Dolby Vision', 'Reference 4K Dolby Vision movies in the library.', 'movie', '{"resolution":"2160p","hdr":"DV"}', null, null, true, 'added'),
     ('Holiday Movies', 'Auto-pinned to Plex Home during the holiday season.', 'movie', '{"genres":["Family","Comedy"]}', '11-25', '01-05', true, 'rating'),
     ('Lossless FLAC Albums', 'Every lossless studio album in the music library.', 'album', '{"lossless":true}', null, null, false, 'year')`,
);

// ---------- Music library, wantlist & subscribed chart ----------
const { rows: [musicRoot] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' limit 1`);
const mb = musicBrainz(paced);
const MUSIC_ARTISTS: { mbid: string; name: string; days: number; flacAlbums: { title: string; bitDepth: number; sampleRate: number; mbPerTrack: number }[] }[] = [
  {
    mbid: 'a74b1b7f-71a5-4011-9441-d0b5e4122711', name: 'Radiohead', days: 45,
    flacAlbums: [
      { title: 'In Rainbows', bitDepth: 16, sampleRate: 44100, mbPerTrack: 34 },
      { title: 'OK Computer', bitDepth: 24, sampleRate: 96000, mbPerTrack: 78 },
    ],
  },
  {
    mbid: '056e4f3e-d505-4dad-8ec1-d04f521cbb56', name: 'Daft Punk', days: 28,
    flacAlbums: [
      { title: 'Random Access Memories', bitDepth: 24, sampleRate: 88200, mbPerTrack: 86 },
      { title: 'Discovery', bitDepth: 16, sampleRate: 44100, mbPerTrack: 36 },
    ],
  },
  {
    mbid: 'aebbb417-0d18-4fec-a2e2-ce9663d08d0f', name: 'Khruangbin', days: 12,
    flacAlbums: [
      { title: 'The Universe Smiles Upon You', bitDepth: 16, sampleRate: 44100, mbPerTrack: 30 },
    ],
  },
];
for (const a of MUSIC_ARTISTS) {
  try {
    const artistId = await addArtist(db, mb, a.mbid, 'all', musicRoot?.id ?? null, paced);
    console.log(`Added artist ${a.name}`);
    const artistFolder = join(MUSIC, a.name);
    await db.query(`update work set added_at = $2, path = $3 where id = $1`, [artistId, ago(a.days), artistFolder]);
    for (const spec of a.flacAlbums) {
      const { rows: [album] } = await db.query<{ id: string; title: string; year: number | null }>(
        `select id, title, year from work where kind = 'album' and metadata->>'parentWorkId' = $1 and lower(title) = lower($2) limit 1`,
        [artistId, spec.title],
      );
      if (!album) continue;
      await syncAlbumTracks(db, mb, album.id);
      const { rows: tracks } = await db.query<{ id: string; title: string; disc: number; track: number }>(
        `select id, title, coalesce((numbering->>'disc')::int, 1) as disc,
           coalesce(case when jsonb_typeof(numbering->'track') = 'number' then (numbering->>'track')::int end, 1) as track
         from unit where work_id = $1 and kind = 'track' order by disc, track`,
        [album.id],
      );
      const albumFolder = join(artistFolder, `${album.title}${album.year ? ` (${album.year})` : ''}`);
      await db.query(`update work set path = $2, added_at = $3 where id = $1`, [album.id, albumFolder, ago(a.days - 1)]);
      for (const tr of tracks) {
        const clean = tr.title.replace(/[:/\\?*"<>|]/g, '');
        const fname = `${pad(tr.disc)}-${pad(tr.track)} ${clean}.flac`;
        const p = join(albumFolder, fname);
        const bytes = Math.round(spec.mbPerTrack * 1024 * 1024);
        fakeFile(p, bytes);
        await db.query(
          `insert into file (work_id, path, size, unit_ids, release_title, facts, imported_at)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            album.id,
            p,
            bytes,
            [tr.id],
            `${a.name} - ${album.title} (${album.year ?? ''}) [FLAC ${spec.bitDepth}bit-${spec.sampleRate / 1000}kHz]`,
            { format: 'FLAC', audioFormat: 'FLAC', bitDepth: spec.bitDepth, sampleRate: spec.sampleRate, lossless: true },
            ago(a.days - 1),
          ],
        );
      }
      if (tracks.length) {
        await db.query(`insert into activity (at, kind, work_id, message) values ($1, 'imported', $2, $3)`, [
          ago(a.days - 1), album.id, `Imported ${tracks.length} FLAC tracks for ${album.title}`,
        ]);
      }
    }
  } catch (e) {
    console.log(`Skipped music artist ${a.name}: ${(e as Error).message}`);
  }
}
// Nudge one uncollected album into next week so Calendar → Music has an upcoming release to show (preview only).
await db.query(
  `update work set metadata = jsonb_set(metadata, '{releaseDate}', to_jsonb((current_date + 4)::text))
   where id = (
     select w.id from work w left join file f on f.work_id = w.id
     where w.kind = 'album' and w.status = 'active' and w.monitored and f.id is null
     order by w.year desc nulls last limit 1
   )`,
);
// Keep startup snappy: don't flood MusicBrainz with track syncs for every back-catalog album immediately.
await db.query(`delete from job where kind = 'sync-album-tracks'`);

// Music Wantlist items for owner so Watchlist → Music has items right away.
const { rows: [ownerRow] } = await db.query<{ id: string }>(`select id from app_user where username = $1`, [owner]);
if (ownerRow) {
  const WANT_MUSIC = [
    ['album', 'f22d8d59-9a0b-4b88-b6a5-8e9c92a76f45', 'Migration', 'Bonobo', 2017, 2],
    ['album', 'e85b8c7c-2f2f-3b31-a8d7-8b6e10b82d65', 'Music Has the Right to Children', 'Boards of Canada', 1998, 5],
    ['artist', '69158f97-4c07-4c4e-baf8-4e4ab1ed666e', 'Boards of Canada', null, 1986, 6],
  ] as const;
  for (const [kind, mbid, title, artist, year, daysAgo] of WANT_MUSIC) {
    await db.query(
      `insert into music_watchlist_item (user_id, kind, mbid, title, artist_name, year, cover_url, source, added_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'muse', now() - $8 * interval '1 day') on conflict do nothing`,
      [ownerRow.id, kind, mbid, title, artist, year, kind === 'album' ? COVER(mbid) : null, daysAgo],
    );
  }
  // One subscribed Music Chart (Fresh & upcoming albums) so Music → Lists and Settings → Lists show an active subscription.
  await db.query(
    `insert into music_list_subscription (user_id, list_id, title, mode, options)
     values ($1, 'music-fresh-releases', 'Fresh & upcoming albums', 'shelf', '{}')
     on conflict do nothing`,
    [ownerRow.id],
  );
}

// A couple of files in a folder to try Import files on.
fakeFile(join(ROOT, 'incoming/Past.Lives.2023.1080p.BluRay.x264.DTS-NORTHWIND/Past.Lives.2023.1080p.BluRay.x264.DTS-NORTHWIND.mkv'), 9 * GB);
fakeFile(join(ROOT, 'incoming/The.Bear.S02E04.1080p.WEB-DL.DDP5.1.H.264-QUILL.mkv'), 1.8 * GB);

await db.end();
console.log(`\nPreview ready: database muse_preview, files in ${ROOT}.\nStart "preview-fakes", "preview-server" and "preview-web", then open http://localhost:5176 and sign in with the MUSE_DEV_USERNAME account from .env.`);
