// A small, fully populated library for reviewing the design: openly licensed films, a show and music (the Blender open
// movies, Sita Sings the Blues, Pioneer One, Creative Commons musicians; TMDB and MusicBrainz data and artwork, through
// MUSE's own add-to-library path) beside a few made-up shows, files on disk at different qualities, a wanted list, requests, history, a blocklist,
// things needing attention, and downloads in progress through the stand-in indexer and clients (scripts/preview/fakes.ts).
// Builds a throwaway database, muse_preview, and a .preview folder. Your own database (muse) is not touched.
// Usage: node --env-file=.env scripts/preview/seed.ts   then start the "preview-*" launch configs.
// The owner account uses MUSE_DEV_USERNAME / MUSE_DEV_PASSWORD from .env.
import { filmFile, PLEX_FILMS } from './plex-films.ts';
import { execFileSync } from 'node:child_process';
import { closeSync, ftruncateSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
import { resolveBin } from '../../apps/server/src/bins.ts';
import { mapFileUnits } from '../../apps/server/src/scanner.ts';
import { probeFileStreams } from '../../apps/server/src/streams.ts';
import { coreHandlers } from '../../apps/server/src/worker.ts';
import { pgsTrack } from './pgs.ts';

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
/** A show that exists only here: no metadata provider knows it, so it is written straight into the library. */
type MadeUp = { title: string; year: number; overview: string; minutes: number; seasons: string[][] };
type Title = { type: TmdbType; tmdbId?: number; madeUp?: MadeUp; days: number; file?: Have; seasons?: Record<number, { name: string; episodes: number[] | 'all'; days: number; gb: number }> ; download?: boolean };
const QUAY = 'Lantern Quay';
const BAKERY = 'The Night Bakery';
const TITLES: Title[] = [
  // Movies: 4K, 1080p, one that could be better (720p), an older small one, one missing, one downloading, one more missing.
  { type: 'movie', tmdbId: 45745, days: 40, file: { name: 'Sintel.2010.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.7.1.Atmos-MERIDIAN', days: 38, gb: 9.6 } },
  { type: 'movie', tmdbId: 20529, days: 90, file: { name: 'Sita.Sings.the.Blues.2008.1080p.BluRay.x264.DTS-HD.MA.5.1-NORTHWIND', days: 88, gb: 7.2 } },
  { type: 'movie', tmdbId: 10378, days: 120, file: { name: 'Big.Buck.Bunny.2008.720p.WEB-DL.DD5.1.H.264-QUILL', days: 119, gb: 0.4 } },
  { type: 'movie', tmdbId: 9761, days: 300, file: { name: 'Elephants.Dream.2006.1080p.BluRay.x265.10bit.AAC5.1-PIXELFOX', days: 299, gb: 0.6 } },
  { type: 'movie', tmdbId: 358332, days: 6 },
  { type: 'movie', tmdbId: 133701, days: 1, download: true },
  { type: 'movie', tmdbId: 891761, days: 3 },
  // TV: one complete, one partly there (some missing, some downloading), one with later episodes still to air.
  { type: 'tv', tmdbId: 33050, days: 60, seasons: { 1: { name: 'Pioneer.One.S{S}E{E}.1080p.WEB-DL.AAC2.0.H.264-LUMEN', episodes: 'all', days: 55, gb: 1.2 } } },
  { type: 'tv', days: 30, download: true,
    madeUp: { title: QUAY, year: 2022, minutes: 48, overview: 'The night ferry stops running, and a harbour town of four hundred people has to decide who it trusts.',
      seasons: [['Slack Water', 'The Pilot Book', 'Salt on the Glass', 'What the Tide Brought', 'Dead Reckoning', 'The Long Splice', 'Lee Shore', 'Half Ebb', 'Standing Orders'],
        ['Fair Weather', 'The Breakwater', 'Ground Swell', 'A Light to Starboard', 'Kedge', 'Night Orders', 'Under the Lee', 'Neaps', 'Spring Tide', 'Home Waters']] },
    seasons: {
      1: { name: 'Lantern.Quay.S{S}E{E}.1080p.WEB-DL.DDP5.1.Atmos.H.264-LUMEN', episodes: 'all', days: 28, gb: 3.5 },
      2: { name: 'Lantern.Quay.S{S}E{E}.1080p.WEB-DL.DDP5.1.Atmos.H.264-LUMEN', episodes: [1, 2, 3, 4, 5, 6], days: 9, gb: 3.6 },
    } },
  { type: 'tv', days: 14,
    madeUp: { title: BAKERY, year: 2023, minutes: 29, overview: 'A bakery that opens at midnight, the people who work it, and the regulars who have nowhere better to be.',
      seasons: [['First Proof', 'Starter', 'Crumb', 'Day-Olds', 'The Oven Door', 'Rye', 'Short Order', 'Lamination'],
        ['Back of House', 'Scald', 'Overnight', 'Second Rise', 'Blind Bake', 'Dusting', 'The Morning Run', 'Sugar Work', 'Bench Rest', 'Closing']] },
    seasons: { 1: { name: 'The.Night.Bakery.S{S}E{E}.720p.HDTV.x264-TIDEWATER', episodes: 'all', days: 12, gb: 0.9 }, 2: { name: 'The.Night.Bakery.S{S}E{E}.1080p.WEB-DL.DDP5.1.H.264-QUILL', episodes: [1, 2, 3], days: 5, gb: 1.8 } } },
];
// Asked for by someone else, waiting for approval.
const REQUESTS: { type: TmdbType; tmdbId: number; who: string; note?: string }[] = [
  { type: 'movie', tmdbId: 1177628, who: 'sam', note: 'For movie night on Friday?' },
  { type: 'movie', tmdbId: 74890, who: 'jordan' },
];

// ---------- Fresh database and folders ----------
const url = new URL(process.env.DATABASE_URL);
// MUSE_PREVIEW_DB: a second preview beside the usual one (two people working at once), in its own database.
const DB_NAME = process.env.MUSE_PREVIEW_DB ?? 'muse_preview';
if (!/^muse_preview[a-z0-9_]*$/.test(DB_NAME)) throw new Error('MUSE_PREVIEW_DB must start with muse_preview (letters, digits and _ only)');
url.pathname = `/${DB_NAME}`;
const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
await admin.connect();
await admin.query(`drop database if exists ${DB_NAME} with (force)`);
await admin.query(`create database ${DB_NAME}`);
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
     ('Usenet Central', 'newznab', $1, 10), ('Meridian Tracker', 'torznab', $2, 25)`,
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
/** Writes a made-up show the way a metadata sync would leave it: the work, its seasons and its episodes, aired weekly. */
async function addMadeUp(m: MadeUp) {
  const { rows: [w] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at, monitored, metadata) values ('series', $1, $2, now(), true, $3) returning id`,
    [m.title, m.year, { overview: m.overview, genres: ['Drama'], status: 'Returning Series' }]);
  for (const [i, episodes] of m.seasons.entries()) {
    const { rows: [season] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, title, numbering, monitored) values ($1, 'season', $2, $3, true) returning id`, [w!.id, `Season ${i + 1}`, { aired: { season: i + 1 } }]);
    for (const [n, title] of episodes.entries()) {
      const aired = new Date(Date.UTC(m.year + i, 8, 5 + n * 7));
      await db.query(`insert into unit (work_id, parent_id, kind, title, air_date, numbering, monitored, metadata) values ($1, $2, 'episode', $3, $4, $5, true, $6)`,
        [w!.id, season!.id, title, aired < new Date() ? aired : null, { aired: { season: i + 1, episode: n + 1 } }, { runtime: m.minutes }]);
    }
  }
  return { id: w!.id, title: m.title, year: m.year };
}
for (const t of TITLES) {
  const e = t.madeUp ? await addMadeUp(t.madeUp) : await addToLibrary(db, tmdb, t.type, t.tmdbId!);
  console.log(`Added ${e.title}`);
  await db.query(`update work set added_at = $2 where id = $1`, [e.id, ago(t.days)]);
  await db.query(`update activity set at = $2 where work_id = $1 and kind = 'added'`, [e.id, ago(t.days)]);
  const folder = join(t.type === 'movie' ? MOVIES : TV, `${e.title.replace(/[:/\\?*"<>|]/g, '')}${e.year ? ` (${e.year})` : ''}`);
  await db.query(`update work set path = $2, root_folder_id = (select id from root_folder where path = $3) where id = $1`, [e.id, folder, t.type === 'movie' ? MOVIES : TV]);
  if (t.type === 'tv' && !t.madeUp) await handlers['sync-episodes']!({ workId: e.id });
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
// An older 720p Sita Sings the Blues beside the 1080p one, and a second Lantern Quay S01E01. An old Sintel rip only
// Plex knows about is added with the Plex server below.
const fileOf = async (title: string, episode?: [number, number]) => (await db.query<{ work_id: string; path: string; unit_ids: string[] }>(
  `select f.work_id, f.path, f.unit_ids from file f join work w on w.id = f.work_id and w.title = $1
   left join unit u on u.id = f.unit_ids[1] where $2::int is null or ((u.numbering->'aired'->>'season')::int = $2 and (u.numbering->'aired'->>'episode')::int = $3) limit 1`,
  [title, episode?.[0] ?? null, episode?.[1] ?? null])).rows[0];
for (const [title, ep, name, gb] of [['Sita Sings the Blues', undefined, 'Sita.Sings.the.Blues.2008.720p.WEB-DL.DD5.1.H.264-GROUP', 3.1], [QUAY, [1, 1], 'Lantern.Quay.S01E01.720p.HDTV.x264-GROUP', 0.9]] as const) {
  const f = await fileOf(title, ep as [number, number] | undefined);
  if (!f) continue;
  const path = join(resolve(f.path, '..'), `${name}.mkv`);
  fakeFile(path, gb * GB);
  await db.query(`insert into file (work_id, path, size, unit_ids, release_title, facts, imported_at) values ($1, $2, $3, $4, $5, $6, $7)`,
    [f.work_id, path, Math.round(gb * GB), f.unit_ids, name, parse(name), ago(300)]);
}

// ---------- Clips that really play ----------
// A few titles get a short real clip in place of the empty file, so Muse's own player has something to play: a test
// pattern with a running clock and a tone, made here by ffmpeg. Nothing from the films themselves. Skipped without ffmpeg.
try {
  const ffmpeg = resolveBin('ffmpeg');
  const pattern = (sec: number, hue = 0) => ['-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=24:duration=${sec}${hue ? `,hue=h=${hue}` : ''}`];
  const tone = (hz: number, sec: number) => ['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${sec}`];
  const stamp = (s: number) => `00:${pad(Math.floor(s / 60))}:${pad(s % 60)},000`;
  const srt = (sec: number, say: string) => Array.from({ length: Math.floor(sec / 4) }, (_, i) => `${i + 1}\n${stamp(i * 4 + 1)} --> ${stamp(i * 4 + 3)}\n${say} ${i + 1}\n`).join('\n');
  const h264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '48'];
  /** Replaces the largest file of a film or episode with a clip, and reads its streams as a scan would. */
  const clip = async (tmdbId: number, episode: [number, number] | undefined, ext: string, args: string[]) => {
    const { rows: [f] } = await db.query<{ id: string; path: string }>(
      `select f.id, f.path from file f join external_id e on e.work_id = f.work_id and e.provider = 'tmdb' and e.value = $1 left join unit u on u.id = f.unit_ids[1]
        where $2::int is null or ((u.numbering->'aired'->>'season')::int = $2 and (u.numbering->'aired'->>'episode')::int = $3) order by f.size desc limit 1`,
      [String(tmdbId), episode?.[0] ?? null, episode?.[1] ?? null]);
    if (!f) return undefined;
    const out = f.path.replace(/\.[^.]+$/, `.${ext}`);
    rmSync(f.path, { force: true });
    execFileSync(ffmpeg, ['-v', 'error', '-y', ...args, out]);
    // The clip's real size, so the bitrate Muse works out for it (and the player's quality menu) is true.
    await db.query(`update file set path = $2, size = $3 where id = $1`, [f.id, out, statSync(out).size]);
    // The player plays a title's largest file, and the clip is now far smaller than any other copy of it: it is the only one.
    const { rows: others } = await db.query<{ path: string }>(`delete from file o using file c where c.id = $1 and o.work_id = c.work_id and o.unit_ids = c.unit_ids and o.id <> c.id returning o.path`, [f.id]);
    for (const o of others) rmSync(o.path, { force: true });
    await probeFileStreams(db, { id: f.id, path: out });
    return out;
  };
  // Big Buck Bunny: H.264 and AAC in MP4, which every browser plays.
  await clip(10378, undefined, 'mp4', [...pattern(150), ...tone(440, 150), ...h264, '-c:a', 'aac', '-movflags', '+faststart']);
  // Pioneer One, first three episodes: MKV with two audio tracks (a low tone in English, a high one in French), English
  // subtitles inside the file and Spanish ones in a file next to it. Each has chapters, two of them named for what they
  // are, so the player has an intro and credits to offer to skip.
  const subs = join(ROOT, 'clip.srt');
  const chapters = join(ROOT, 'clip-chapters.txt');
  writeFileSync(chapters, `;FFMETADATA1\n${([[0, 6, 'Cold open'], [6, 18, 'Intro'], [18, 36, 'Part one'], [36, 52, 'Part two'], [52, 60, 'End Credits']] as const)
    .map(([start, end, title]) => `[CHAPTER]\nTIMEBASE=1/1\nSTART=${start}\nEND=${end}\ntitle=${title}\n`).join('')}`);
  for (const n of [1, 2, 3]) {
    writeFileSync(subs, srt(60, `English subtitle, episode ${n}, line`));
    const out = await clip(33050, [1, n], 'mkv', [...pattern(60, n * 70), ...tone(440, 60), ...tone(880, 60), '-i', subs, '-i', chapters, '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s', '-map_chapters', '4',
      ...h264, '-c:a', 'aac', '-c:s', 'srt', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=fra', '-metadata:s:a:1', 'title=Dubbed', '-metadata:s:s:0', 'language=eng', '-disposition:a:0', 'default']);
    if (out) writeFileSync(out.replace(/\.mkv$/, '.es.srt'), srt(60, `Subtítulo en español, episodio ${n}, línea`));
  }
  rmSync(subs, { force: true });
  rmSync(chapters, { force: true });
  // Pioneer One, fourth episode: subtitles that are pictures (PGS, as on a disc), which Muse has to draw into the video.
  const sup = join(ROOT, 'clip.sup');
  writeFileSync(sup, pgsTrack(60, 1280, 720));
  await clip(33050, [1, 4], 'mkv', [...pattern(60, 280), ...tone(440, 60), '-i', sup, '-map', '0:v', '-map', '1:a', '-map', '2:s', ...h264, '-c:a', 'aac', '-c:s', 'copy', '-metadata:s:s:0', 'language=eng']);
  rmSync(sup, { force: true });
  // Elephants Dream: 10-bit HEVC, which many browsers cannot play. Sita Sings the Blues: Dolby Digital 5.1 sound, which most cannot.
  await clip(9761, undefined, 'mkv', [...pattern(60), ...tone(440, 60), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p10le', '-c:a', 'aac']);
  await clip(20529, undefined, 'mkv', [...pattern(60), ...tone(440, 60), ...h264, '-c:a', 'ac3', '-ac', '6']);
  console.log('Made playable clips for Big Buck Bunny, Pioneer One S01E01–04, Elephants Dream and Sita Sings the Blues');
} catch (err) {
  console.log(`No playable clips (is ffmpeg installed?): ${(err as Error).message.split('\n')[0]}`);
}

// The Night Bakery's season 2 episodes after the ones on disk are moved into the coming days, so Up next and the
// calendar have something to show. ponytail: invented dates, preview only.
const { rows: [bakery] } = await db.query<{ id: string }>(`select id from work where title = $1`, [BAKERY]);
if (bakery) {
  await db.query(
    `update unit u set air_date = current_date + x.offset_days from (
       select id, (row_number() over (order by (numbering->'aired'->>'episode')::int) * 2 - 1)::int as offset_days from unit
       where work_id = $1 and kind = 'episode' and (numbering->'aired'->>'season')::int = 2 and (numbering->'aired'->>'episode')::int > 3) x where u.id = x.id`, [bakery.id]);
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
/** A library title by its TMDB id, or by its name for the made-up shows. */
const workByTmdb = async (id: number | string) => typeof id === 'string'
  ? (await db.query<{ id: string }>(`select id from work where title = $1`, [id])).rows[0]?.id
  : (await db.query<{ work_id: string }>(`select work_id from external_id where provider = 'tmdb' and value = $1`, [String(id)])).rows[0]?.work_id;
const bunny = await workByTmdb(10378); // Big Buck Bunny: the 720p one with failed upgrades
const laundromat = await workByTmdb(358332); // Cosmos Laundromat: wanted, and its import failed
await db.query(`insert into blocklist (work_id, title, guid, reason, created_at) values
  ($1, 'Big.Buck.Bunny.2008.1080p.WEBRip.x265-PIXELFOX', 'preview-1', 'Download failed: the files were incomplete', now() - interval '3 days'),
  ($1, 'Big.Buck.Bunny.2008.2160p.BluRay.x265.10bit.HDR10-KESTREL', 'preview-2', 'Stalled with no peers for 6 hours', now() - interval '1 day'),
  ($2, 'Cosmos.Laundromat.2015.1080p.WEB-DL.DDP5.1.H.264-QUILL', 'preview-3', 'Removed by you: wrong language', now() - interval '2 hours')`, [bunny, laundromat]);
await db.query(`insert into activity (at, kind, work_id, message) values
  (now() - interval '3 days', 'failed', $1, 'Big.Buck.Bunny.2008.1080p.WEBRip.x265-PIXELFOX failed (the files were incomplete). Trying another release.'),
  (now() - interval '1 day', 'failed', $1, 'Big.Buck.Bunny.2008.2160p.BluRay.x265.10bit.HDR10-KESTREL failed (stalled with no peers). Trying another release.')`, [bunny]);
await raise(db, { kind: 'import-failed', workId: laundromat, title: 'Couldn’t import Cosmos Laundromat', detail: 'The download finished, but the only video file in it is 48 MB: it looks like a sample, not the film.', actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: 'preview:import' });
await raise(db, { kind: 'disk-space', tone: 'info', title: 'Your Movies folder is getting full', detail: '212 GB free of 4 TB. Muse 360 keeps downloading until 20 GB is left.', actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: 'preview:disk' });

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
// The demo's first screen shows only what is in its own library: open films and made-up titles.
await setSetting(db, 'home.libraryOnly', true);
await setAccountToken(db, 'preview-owner'); // the owner's plex.tv account, answered by the stand-in (sharing on the People screen)
await savePlexToken(db, (await db.query<{ id: string }>(`select id from app_user where username = $1`, [owner])).rows[0]!.id, 'preview-owner'); // so Mark watched reaches the stand-in Plex
const { rows: [plex] } = await db.query<{ id: string }>(`insert into media_server (kind, name, settings) values ('plex', 'Living Room Plex', $1) returning id`,
  [{ url: `${FAKES}/plex`, token: 'preview', machineId: 'preview' }]);

const sintel = await fileOf('Sintel');
if (sintel) {
  const old = join(ROOT, 'library/Old Rips/Sintel 2010 480p DVDRip.avi');
  fakeFile(old, 0.2 * GB);
  await db.query(`insert into media_item (server_id, key, section_key, type, title, year, files, work_id, match) values ($1, 'old-sintel', '1', 'movie', 'Sintel', 2010, $2, $3, 'matched')`,
    [plex!.id, [sintel.path, old], sintel.work_id]);
}

type Item = { key: string; title: string; minutes: number; workId?: string; unitId?: string; show?: string; season?: number; episode?: number; since: number; until?: number };
const MOVIE_MINUTES: Record<number, number> = { 45745: 15, 20529: 82, 10378: 10, 9761: 11 };
// Not watched lately, so Stats has files to suggest cleaning up.
const WATCHED_UNTIL: Record<number, number> = { 10378: 100, 9761: 200 };
const movies: Item[] = [];
for (const [tmdbId, minutes] of Object.entries(MOVIE_MINUTES)) {
  const { rows: [m] } = await db.query<{ id: string; title: string; since: number }>(
    `select w.id, w.title, extract(epoch from now() - min(f.imported_at)) / 86400 as since from work w join file f on f.work_id = w.id
     join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.value = $1 group by w.id`, [tmdbId]);
  if (m) movies.push({ key: `m${tmdbId}`, title: m.title, minutes, workId: m.id, since: m.since, until: WATCHED_UNTIL[Number(tmdbId)] });
}
const OTHER = PLEX_FILMS.map(([key, title, , , minutes]) => ({ key, title, minutes, since: 400 }));
// Plex's copy of them, not matched to the library yet, so MUSE offers to add them (Settings, Home's note).
await db.query(
  `insert into media_item (server_id, key, section_key, type, title, year, duration_ms, guids, files, match)
   select $1, x.key, '1', 'movie', x.title, x.year, x.minutes * 60000, jsonb_build_array(jsonb_build_object('provider', 'tmdb', 'namespace', 'movie', 'value', x.tmdb::text)), array[x.file], 'unmatched'
   from jsonb_to_recordset($2::jsonb) as x(key text, title text, year int, tmdb int, minutes int, file text)`,
  [plex!.id, JSON.stringify(PLEX_FILMS.map(([key, title, year, tmdb, minutes]) => ({ key, title, year, tmdb, minutes, file: filmFile(title, year) })))]);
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
for (const [show, minutes, seasons] of [['Counter Service', 22, 4], ['Second Division', 32, 3], ['Pip and the Tide', 8, 3]] as const) {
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
if (movie(45745)) { firstTime(WATCH[0]!, movie(45745)!); sit(WATCH[0]!, movie(45745)!, 1, 20.5, 0.45); }
if (movie(20529)) { firstTime(byName('riley'), movie(20529)!); sit(byName('riley'), movie(20529)!, 2, 21, 0.3); }
const quay = shows.find((s) => s[0]!.show === QUAY);
if (quay?.at(-1)) { firstTime(byName('sam'), quay.at(-1)!); sit(byName('sam'), quay.at(-1)!, 0.2, new Date().getHours() - 1, 0.4); }
// Requests that came through: asked for, downloaded, then watched by the person who asked.
// Recent ones too, so the 30-day view has some (each asker watched it; one still hasn't).
for (const [tmdbId, who, days, watched] of [[20529, 'sam', 95, true], [33050, 'jordan', 62, true], [9761, 'alex', 305, true], [QUAY, 'riley', 29, true], [BAKERY, 'jordan', 14, true], [45745, 'alex', 40, false]] as const) {
  const work = await workByTmdb(tmdbId);
  if (!work) continue;
  await db.query(`insert into request (work_id, user_id, status, decided_at, created_at) values ($1, $2, 'available', $3, $4)`, [work, people.get(who), ago(days - 1), ago(days)]);
  const first = movies.find((m) => m.workId === work) ?? shows.find((x) => x[0]!.workId === work)?.[0];
  if (watched && first) sit(byName(who), first, Math.min(days, first.since) - 2, 20, 1);
}
// Alex asked for Sintel and hasn't watched it yet.
events.splice(0, events.length, ...events.filter((e) => !(e.account === '9005' && e.work_id === movie(45745)?.workId)));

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
  [owner, 'movie', 20529, 'muse', 1], [owner, 'movie', 717986, 'muse', 3], [owner, 'movie', 1062079, 'seerr', 20], [owner, 'movie', 498482, 'muse', 6], [owner, 'movie', 420577, 'muse', 9],
  [nm('sam'), 'movie', 20529, 'muse', 2], [nm('sam'), 'movie', 717986, 'muse', 4],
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

const elephants = await workByTmdb(9761); // Elephants Dream
if (bunny) {
  await db.query(
    `insert into retention_item (work_id, status, queued_at, expires_at, reason) values ($1, 'queued', now() - interval '6 days', now() + interval '8 days', 'Watched 100 days ago') on conflict (work_id) do nothing`,
    [bunny],
  );
}
if (elephants) {
  await db.query(
    `insert into retention_item (work_id, status, queued_at, expires_at, reason) values ($1, 'queued', now() - interval '11 days', now() + interval '3 days', 'Watched 200 days ago') on conflict (work_id) do nothing`,
    [elephants],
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
  ['Chris Zabriskie', 'Undercover Vampire Policeman', 'John Stockton Slow Drag', 318_000],
  ['Josh Woodward', 'The Simple Life', 'Saturday', 244_000],
  ['Brad Sucks', 'Out of It', 'Fake It', 218_000],
  ['Chris Zabriskie', 'Cylinders', 'Cylinder Two', 237_000],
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

// A collection made by hand, in its own order, and the owner's own playlist (native-collections.ts).
const openFilms: (string | undefined)[] = [];
for (const id of [9761, 10378, 45745, 133701, 358332]) openFilms.push(await workByTmdb(id)); // in the order they were released
await db.query(
  `with c as (insert into collection (name, description) values ('Blender open films', 'Short films made in the open by the Blender studio, in the order they were released.') returning id)
   insert into collection_item (collection_id, work_id, position) select c.id, t.work_id, t.n from c, unnest($1::uuid[]) with ordinality as t (work_id, n)`, [openFilms]);
await db.query(
  `with p as (insert into video_playlist (owner_id, name) select id, 'Friday night' from app_user where username = $1 returning id)
   insert into video_playlist_item (playlist_id, work_id, position) select p.id, t.work_id, t.n from p, unnest($2::uuid[]) with ordinality as t (work_id, n)`,
  [owner, [openFilms[1], openFilms[2], await workByTmdb(20529), await workByTmdb(33050)]]);

// ---------- Music library, wantlist & subscribed chart ----------
const { rows: [musicRoot] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' limit 1`);
const mb = musicBrainz(paced);
const MUSIC_ARTISTS: { mbid: string; name: string; days: number; flacAlbums: { title: string; bitDepth: number; sampleRate: number; mbPerTrack: number }[] }[] = [
  {
    mbid: 'cd661c5c-c9ce-42ff-83f8-7b1dd1515d64', name: 'Chris Zabriskie', days: 45,
    flacAlbums: [
      { title: 'Undercover Vampire Policeman', bitDepth: 16, sampleRate: 44100, mbPerTrack: 34 },
      { title: 'Cylinders', bitDepth: 24, sampleRate: 96000, mbPerTrack: 78 },
    ],
  },
  {
    mbid: 'b09c8a50-7bfa-434f-a2cf-f9bf9f6f91a5', name: 'Josh Woodward', days: 28,
    flacAlbums: [
      { title: 'The Simple Life', bitDepth: 24, sampleRate: 88200, mbPerTrack: 86 },
      { title: 'Breadcrumbs', bitDepth: 16, sampleRate: 44100, mbPerTrack: 36 },
    ],
  },
  {
    mbid: '9c070e4f-28c1-4b98-b371-d8514c31ba55', name: 'Brad Sucks', days: 12,
    flacAlbums: [
      { title: 'Out of It', bitDepth: 16, sampleRate: 44100, mbPerTrack: 30 },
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
    ['album', '0c7e5184-f9f3-4680-8719-307602ac7e16', 'Satin', 'Kai Engel', 2019, 2],
    ['album', '3b8414d3-1ba3-45c6-9c7c-f90b20f076be', 'Chapter One / Cold', 'Kai Engel', 2015, 5],
    ['artist', 'aa55b20b-36d8-4093-84f3-c5c7942ff2c8', 'Kai Engel', null, 2013, 6],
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
fakeFile(join(ROOT, 'incoming/Cosmos.Laundromat.2015.1080p.BluRay.x264.DTS-NORTHWIND/Cosmos.Laundromat.2015.1080p.BluRay.x264.DTS-NORTHWIND.mkv'), 0.9 * GB);
fakeFile(join(ROOT, 'incoming/The.Night.Bakery.S02E04.1080p.WEB-DL.DDP5.1.H.264-QUILL.mkv'), 1.8 * GB);

await db.end();
console.log(`\nPreview ready: database ${DB_NAME}, files in ${ROOT}.\nStart "preview-fakes", "preview-server" and "preview-web", then open http://localhost:5176 and sign in with the MUSE_DEV_USERNAME account from .env.`);
