// A small, fully populated library for reviewing the design: a handful of real titles (TMDB data and artwork, through
// MUSE's own add-to-library path), files on disk at different qualities, a wanted list, requests, history, a blocklist,
// things needing attention, and downloads in progress through the stand-in indexer and clients (scripts/preview/fakes.ts).
// Builds a throwaway database, muse_preview, and a .preview folder. Your own database (muse) is not touched.
// Usage: node --env-file=.env scripts/preview/seed.ts   then start the "preview-*" launch configs.
// The owner account uses MUSE_DEV_USERNAME / MUSE_DEV_PASSWORD from .env.
import { closeSync, ftruncateSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { aggregator, PROVIDER_RATES, throttle } from '../../packages/cache/src/index.ts';
import { Tmdb } from '../../packages/metadata/src/index.ts';
import { parse } from '../../packages/parser/src/index.ts';
import { hashPassword } from '../../apps/server/src/auth.ts';
import { plannedPath } from '../../apps/server/src/acquire.ts';
import { setConfig } from '../../apps/server/src/config.ts';
import { enqueue, raise } from '../../apps/server/src/jobs.ts';
import { addToLibrary, type TmdbType } from '../../apps/server/src/library.ts';
import { migrate } from '../../apps/server/src/migrate.ts';
import { createRequest } from '../../apps/server/src/routes-people.ts';
import { mapFileUnits } from '../../apps/server/src/scanner.ts';
import { coreHandlers } from '../../apps/server/src/worker.ts';

const pg = createRequire(new URL('../../apps/server/package.json', import.meta.url))('pg') as typeof import('pg').default;
if (!process.env.DATABASE_URL) throw new Error('Run with --env-file=.env');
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
for (const d of [MOVIES, TV, join(ROOT, 'downloads'), join(ROOT, 'incoming')]) mkdirSync(d, { recursive: true });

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
for (const who of ['sam', 'jordan']) {
  const { rows: [u] } = await db.query<{ id: string }>(`insert into app_user (username, roles) values ($1, '{request,create_issues}') returning id`, [who]);
  people.set(who, u!.id);
}

// ---------- Folders, indexers, download clients ----------
await db.query(`insert into root_folder (path, kind) values ($1, 'movie'), ($2, 'series')`, [MOVIES, TV]);
await db.query(
  `insert into indexer (name, implementation, settings, priority) values
     ('Usenet Central', 'newznab', $1, 10), ('Open Tracker', 'torznab', $2, 25)`,
  [{ url: `${FAKES}/newznab`, apiKey: 'preview' }, { url: `${FAKES}/torznab`, apiKey: 'preview' }],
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
  const u = { id, username: r.who, email: null, roles: ['request', 'create_issues'], avatar: null, ratingCap: null, quota: {} };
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

// ---------- Downloads in progress ----------
// The server's worker picks these up when it starts: real searches against the stand-in indexer, sent to the stand-in clients.
await db.query(`delete from job`);
for (const id of downloads) await enqueue(db, 'search-work', { workId: id }, { dedupeKey: `search-work:${id}` });
// A couple of files in a folder to try Import files on.
fakeFile(join(ROOT, 'incoming/Past.Lives.2023.1080p.BluRay.x264.DTS-NORTHWIND/Past.Lives.2023.1080p.BluRay.x264.DTS-NORTHWIND.mkv'), 9 * GB);
fakeFile(join(ROOT, 'incoming/The.Bear.S02E04.1080p.WEB-DL.DDP5.1.H.264-QUILL.mkv'), 1.8 * GB);

await db.end();
console.log(`\nPreview ready: database muse_preview, files in ${ROOT}.\nStart "preview-fakes", "preview-server" and "preview-web", then open http://localhost:5176 and sign in with the MUSE_DEV_USERNAME account from .env.`);
