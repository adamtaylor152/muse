// Full reusable Tour Demo seeder for Muse 360.
// Builds a dedicated database (`muse_tour`) and sparse media folder (`.tour-demo/`), leaving `muse` and `muse_preview` untouched.
// Populates:
//   - 72 Movies (65 in library + 6 Plex-only unmatched + 1 discover-only requested) — including all website originals
//   - 64 TV Shows (62 in library + 2 discover-only requested) with multi-season episode rosters & upcoming air dates
//   - 36 Fictional Artists / 119 Lossless Music Albums (~1,126 tracks) — including all 6 website albums + 8 AI covers
//   - 6 Household Users with photorealistic AI profile avatars (`avatar-owner.jpg`..`avatar-noah.jpg`)
//   - ~1,500+ realistic play sessions across 365 days (Movies, TV episodes, Plexamp lossless music, Continue Watching, Live Playing Now)
//   - Pending & fulfilled requests, watchlists, subscribed lists, Smart Collections, Leaving Soon, duplicates, blocklist, and active downloads.
//
// Prerequisites: start `scripts/tour-demo/fakes.ts` on port 4185 first (or run `scripts/tour-demo/start.sh`).
// Usage: node --env-file=.env scripts/tour-demo/seed.ts

import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { aggregator } from '../../packages/cache/src/index.ts';
import { MusicBrainz, Tmdb } from '../../packages/metadata/src/index.ts';
import { parse } from '../../packages/parser/src/index.ts';
import { preset, type PresetId, type QualityTarget } from '../../packages/quality/src/index.ts';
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
import { ALBUMS, ARTISTS, MOVIES as CATALOG_MOVIES, SHOWS as CATALOG_SHOWS } from './catalog.ts';

const pg = createRequire(new URL('../../apps/server/package.json', import.meta.url))('pg') as typeof import('pg').default;
if (!process.env.DATABASE_URL) throw new Error('Run with --env-file=.env');

const ROOT = resolve(import.meta.dirname, '../../.tour-demo');
// Media lives outside the repo so no personal path (e.g. /Users/<you>/Github/...) shows on camera.
// fakes.ts reads the same variable for its downloads folder.
const MEDIA = resolve(process.env.TOUR_MEDIA_ROOT ?? '/Users/Shared/Media');
const MEDIA_MARKER = join(MEDIA, '.muse-tour-demo');
const FAKES_PORT = Number(process.env.TOUR_FAKES_PORT ?? 4185);
const FAKES = `http://127.0.0.1:${FAKES_PORT}`;
const GB = 1024 ** 3;
const DAY = 86_400_000;

// Verify local Tour Demo fakes & offline aggregator is running before touching the DB
try {
  const res = await fetch(`${FAKES}/health`);
  if (!res.ok) throw new Error(`status ${res.status}`);
} catch {
  throw new Error(`Tour Demo fakes server is not running on ${FAKES}. Start it first: node scripts/tour-demo/fakes.ts`);
}

// Never wipe a real media folder: only one we created (marker file) or an empty one.
if (existsSync(MEDIA) && !existsSync(MEDIA_MARKER) && readdirSync(MEDIA).length) {
  throw new Error(`${MEDIA} has files but wasn't made by the tour demo. Point TOUR_MEDIA_ROOT at an empty folder.`);
}

// ---------- Fresh database (`muse_tour`) and sparse folders (`.tour-demo/`) ----------
const url = new URL(process.env.DATABASE_URL);
url.pathname = '/muse_tour';
const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
await admin.connect();
await admin.query('drop database if exists muse_tour with (force)');
await admin.query('create database muse_tour');
await admin.end();

const db = new pg.Pool({ connectionString: url.toString(), max: 6 });
const conn = await db.connect();
await migrate(conn);
conn.release();

rmSync(ROOT, { recursive: true, force: true });
rmSync(MEDIA, { recursive: true, force: true });
mkdirSync(MEDIA, { recursive: true });
writeFileSync(MEDIA_MARKER, 'Created by scripts/tour-demo/seed.ts; wiped on every reseed.\n');
const MOVIES_DIR = join(MEDIA, 'Movies');
const TV_DIR = join(MEDIA, 'TV');
const MUSIC_DIR = join(MEDIA, 'Music');
for (const d of [MOVIES_DIR, TV_DIR, MUSIC_DIR, join(MEDIA, 'downloads'), join(MEDIA, 'incoming'), join(ROOT, 'cache')]) {
  mkdirSync(d, { recursive: true });
}

function fakeFile(path: string, bytes: number) {
  mkdirSync(resolve(path, '..'), { recursive: true });
  const fd = openSync(path, 'w');
  ftruncateSync(fd, Math.round(bytes));
  closeSync(fd);
}

const ago = (days: number) => new Date(Date.now() - days * DAY);
const pad = (n: number) => String(n).padStart(2, '0');
const dotted = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '').replace(/[^A-Za-z0-9]+/g, '.').replace(/^\.|\.$/g, '');
const cleanFolder = (s: string) => s.replace(/[:/\\?*"<>|]/g, '').trim();

// Connect exclusively to our local offline aggregator on 127.0.0.1:4185
const agg = aggregator(FAKES, { token: 'tour-demo-aggregator-token' });
const tmdb = new Tmdb({ apiKey: 'tour-demo', fetch: agg.tmdbFetch(fetch) });
const musicFetch = agg.musicFetch(fetch);
const mb = new MusicBrainz({ userAgent: 'MUSE-TourDemo/1.0', fetch: musicFetch, minIntervalMs: 0 });
const handlers = coreHandlers(db, tmdb);

// ---------- 6 Household Users with Real Photorealistic Avatars ----------
const ownerUsername = process.env.MUSE_DEV_USERNAME ?? 'owner';
const ownerPassword = process.env.MUSE_DEV_PASSWORD ?? 'tour';
await db.query(
  `insert into app_user (username, password_hash, roles, plex_id, avatar, share_activity)
   values ($1, $2, '{admin}', '9001', 'https://plex.tv/users/tour-owner/avatar', true)`,
  [ownerUsername, await hashPassword(ownerPassword)],
);

const people = new Map<string, string>();
const nm = (who: string) => (who === ownerUsername ? `${who}-demo` : who);
const HOUSEHOLD = [
  { key: 'maya', plexId: '9002', roles: '{request,create_issues}', ratingCap: null, avatar: 'https://plex.tv/users/tour-maya/avatar' },
  { key: 'sam', plexId: '9003', roles: '{request,create_issues}', ratingCap: null, avatar: 'https://plex.tv/users/tour-sam/avatar' },
  { key: 'jordan', plexId: '9004', roles: '{request,create_issues}', ratingCap: null, avatar: 'https://plex.tv/users/tour-jordan/avatar' },
  { key: 'riley', plexId: '9005', roles: '{request,create_issues}', ratingCap: null, avatar: 'https://plex.tv/users/tour-riley/avatar' },
  { key: 'noah', plexId: '9006', roles: '{request}', ratingCap: 'PG-13', avatar: 'https://plex.tv/users/tour-noah/avatar' },
] as const;

for (const h of HOUSEHOLD) {
  const { rows: [u] } = await db.query<{ id: string }>(
    `insert into app_user (username, roles, plex_id, avatar, rating_cap, share_activity)
     values ($1, $2::text[], $3, $4, $5, true) returning id`,
    [nm(h.key), h.roles, h.plexId, h.avatar, h.ratingCap],
  );
  people.set(h.key, u!.id);
}
const { rows: [ownerRow] } = await db.query<{ id: string }>(`select id from app_user where username = $1`, [ownerUsername]);
people.set('owner', ownerRow!.id);

// ---------- Folders, Indexers, Download Clients ----------
await db.query(`insert into root_folder (path, kind) values ($1, 'movie'), ($2, 'series'), ($3, 'music')`, [MOVIES_DIR, TV_DIR, MUSIC_DIR]);
await db.query(
  `insert into indexer (name, implementation, settings, priority) values
     ('Usenet Central', 'newznab', $1, 10),
     ('Meridian Tracker', 'torznab', $2, 25)`,
  [{ url: `${FAKES}/newznab`, apiKey: 'tour-demo' }, { url: `${FAKES}/torznab`, apiKey: 'tour-demo' }],
);
await db.query(
  `insert into download_client (name, implementation, settings, category) values
     ('SABnzbd', 'sabnzbd', $1, 'muse'),
     ('qBittorrent', 'qbittorrent', $2, 'muse')`,
  [{ url: `${FAKES}/sab`, apiKey: 'tour-demo' }, { url: `${FAKES}/qbt`, username: 'tour', password: 'tour' }],
);
await setConfig(db, 'indexing', { backgroundSearchesPerRun: 0 });
// A stalled download waits for the on-camera "Try another release" click instead of failing on its own.
await setConfig(db, 'downloads', { stallMinutes: 0 });

// ---------- Quality Targets (named for the tour; Must / Prefer / Avoid / Never) ----------
const TARGETS: { key: string; preset: PresetId; name: string; isDefault?: boolean; extra?: Partial<QualityTarget> }[] = [
  { key: '4k', preset: 'best4kHdr', name: '4K Cinema', isDefault: true, extra: { groups: { trusted: ['MERIDIAN', 'LUMEN'], blocked: ['KESTREL'] } } },
  { key: '1080p', preset: 'balanced1080p', name: '1080p Travel', extra: { groups: { trusted: ['NORTHWIND', 'QUILL'] } } },
  { key: 'anime', preset: 'anime', name: 'Anime' },
  { key: 'lossless', preset: 'losslessMusic', name: 'Lossless Music' },
];
const targetIds = new Map<string, string>();
for (const t of TARGETS) {
  const config = { ...preset(t.preset), ...t.extra, name: t.name };
  const { rows: [row] } = await db.query<{ id: string }>(
    `insert into quality_target (name, config, is_default) values ($1, $2, $3) returning id`,
    [t.name, config, t.isDefault ?? false],
  );
  targetIds.set(t.key, row!.id);
}

// ---------- Seed Movies (65 in Library + 6 Plex-only unmatched + 1 discover-only requested) ----------
console.log('Seeding Movies...');
const downloadsToQueue: string[] = [];
const movieWorkById = new Map<number, { id: string; title: string; minutes: number; since: number }>();

const releaseForMovie = (m: (typeof CATALOG_MOVIES)[number]): { name: string; gb: number }[] => {
  const base = `${dotted(m.title)}.${m.year}`;
  if (m.libraryState === 'multi') {
    return [
      { name: `${base}.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.7.1.Atmos-MERIDIAN`, gb: 64.2 },
      { name: `${base}.1080p.BluRay.x264.DTS-HD.MA.5.1-NORTHWIND`, gb: 13.8 },
    ];
  }
  if (m.libraryState === '4k') {
    const remux = m.id % 3 === 0;
    return [{
      name: remux
        ? `${base}.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.7.1.Atmos-MERIDIAN`
        : `${base}.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-LUMEN`,
      gb: remux ? 52 + (m.id % 18) : 14 + (m.id % 9),
    }];
  }
  if (m.libraryState === '720p') {
    return [{ name: `${base}.720p.WEB-DL.DD5.1.H.264-QUILL`, gb: 2.3 + (m.id % 10) * 0.12 }];
  }
  if (m.libraryState === '1080p') {
    const bluray = m.id % 2 === 0;
    return [{
      name: bluray
        ? `${base}.1080p.BluRay.x264.DTS-HD.MA.5.1-NORTHWIND`
        : `${base}.1080p.WEB-DL.DDP5.1.Atmos.H.264-QUILL`,
      gb: bluray ? 10.5 + (m.id % 6) : 5.2 + (m.id % 4),
    }];
  }
  return [];
};

let seededMovies = 0;
for (const m of CATALOG_MOVIES) {
  if (m.libraryState === 'plex-only' || m.libraryState === 'discover-only') continue;
  const e = await addToLibrary(db, tmdb, 'movie', m.id);
  const daysAgo = m.addedDaysAgo ?? 45;
  await db.query(`update work set added_at = $2 where id = $1`, [e.id, ago(daysAgo)]);
  await db.query(`update activity set at = $2 where work_id = $1 and kind = 'added'`, [e.id, ago(daysAgo)]);
  const folder = join(MOVIES_DIR, `${cleanFolder(m.title)} (${m.year})`);
  await db.query(`update work set path = $2 where id = $1`, [e.id, folder]);

  const specs = releaseForMovie(m);
  const w = { id: e.id, kind: 'movie' as const, title: m.title, year: m.year, path: folder, root_folder_id: null };
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    const planned = (await plannedPath(db, w, parse(spec.name), '.mkv')) ?? join(folder, `${spec.name}.mkv`);
    const filePath = i === 0 ? planned : join(folder, `${spec.name}.mkv`);
    fakeFile(filePath, spec.gb * GB);
    await db.query(
      `insert into file (work_id, path, size, release_title, facts, imported_at) values ($1, $2, $3, $4, $5, $6)`,
      [e.id, filePath, Math.round(spec.gb * GB), spec.name, parse(spec.name), ago(Math.max(1, daysAgo - 1))],
    );
  }
  if (specs.length) {
    await mapFileUnits(db, e.id);
    movieWorkById.set(m.id, { id: e.id, title: m.title, minutes: m.runtime, since: Math.max(1, daysAgo - 1) });
    if (seededMovies < 18) {
      await db.query(
        `insert into activity (at, kind, work_id, message) values ($1, 'grabbed', $2, $3), ($4, 'imported', $2, $5)`,
        [ago(daysAgo - 0.5), e.id, `Sent ${specs[0]!.name} to SABnzbd`, ago(daysAgo - 0.4), `Imported ${specs[0]!.name}`],
      );
    }
  }
  if (m.libraryState === 'downloading') downloadsToQueue.push(e.id);
  seededMovies++;
}
console.log(`  Seeded ${seededMovies} library movies`);

// ---------- Seed TV Shows (62 in Library + 2 discover-only requested) ----------
console.log('Seeding TV Shows...');
let seededShows = 0;
for (const s of CATALOG_SHOWS) {
  if (s.libraryState === 'discover-only') continue;
  const e = await addToLibrary(db, tmdb, 'tv', s.id);
  const daysAgo = s.addedDaysAgo ?? 60;
  await db.query(`update work set added_at = $2 where id = $1`, [e.id, ago(daysAgo)]);
  await db.query(`update activity set at = $2 where work_id = $1 and kind = 'added'`, [e.id, ago(daysAgo)]);
  const folder = join(TV_DIR, `${cleanFolder(s.title)} (${s.year})`);
  await db.query(`update work set path = $2 where id = $1`, [e.id, folder]);
  await handlers['sync-episodes']!({ workId: e.id });

  const w = { id: e.id, kind: 'series' as const, title: s.title, year: s.year, path: folder, root_folder_id: null };
  const base = dotted(s.title);
  const { rows: epRows } = await db.query<{ id: string; s: number; ep: number; air_date: string | null }>(
    `select id, (numbering->'aired'->>'season')::int as s, (numbering->'aired'->>'episode')::int as ep, air_date::text as air_date
     from unit where work_id = $1 and kind = 'episode' order by s, ep`,
    [e.id],
  );

  const todayIso = new Date().toISOString().slice(0, 10);
  const files: { path: string; name: string; gb: number; days: number }[] = [];
  for (const row of epRows) {
    if (s.libraryState === 'wanted' || s.libraryState === 'upcoming') continue;
    // Skip future episodes (for Calendar!) and last 2 episodes on 'partial' shows
    if (row.air_date && row.air_date > todayIso) continue;
    if (s.libraryState === 'partial' && row.s === s.seasons && row.ep > s.epsPerSeason - 2) continue;

    const tag =
      s.libraryState === '4k'
        ? '2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-LUMEN'
        : s.libraryState === '720p'
          ? '720p.WEB-DL.DD5.1.H.264-QUILL'
          : '1080p.WEB-DL.DDP5.1.Atmos.H.264-LUMEN';
    const gb = s.libraryState === '4k' ? 5.2 : s.libraryState === '720p' ? 1.1 : 2.6;
    const relName = `${base}.S${pad(row.s)}E${pad(row.ep)}.${tag}`;
    const p = (await plannedPath(db, w, parse(relName), '.mkv')) ?? join(folder, `Season ${pad(row.s)}`, `${relName}.mkv`);
    files.push({ path: p, name: relName, gb, days: Math.max(1, daysAgo - row.s * 3 - row.ep * 0.4) });
  }

  for (const f of files) {
    fakeFile(f.path, f.gb * GB);
    await db.query(
      `insert into file (work_id, path, size, release_title, facts, imported_at) values ($1, $2, $3, $4, $5, $6)`,
      [e.id, f.path, Math.round(f.gb * GB), f.name, parse(f.name), ago(f.days)],
    );
  }
  if (files.length) {
    await mapFileUnits(db, e.id);
    if (seededShows < 14) {
      await db.query(
        `insert into activity (at, kind, work_id, message) values ($1, 'grabbed', $2, $3), ($4, 'imported', $2, $5)`,
        [ago(daysAgo - 0.5), e.id, `Sent ${files[0]!.name} to qBittorrent`, ago(daysAgo - 0.4), `Imported ${files.length} episodes of ${s.title}`],
      );
    }
  }
  if (s.id === 910002) downloadsToQueue.push(e.id); // Queue an active search/download on Orbital Nine!
  seededShows++;
}
console.log(`  Seeded ${seededShows} library TV shows`);

// ---------- Duplicate Copies (Activity → Library Health → Duplicate Copies) ----------
const fileOf = async (tmdbId: number, episode?: [number, number]) => (await db.query<{ work_id: string; path: string; unit_ids: string[] }>(
  `select f.work_id, f.path, f.unit_ids from file f join external_id e on e.work_id = f.work_id and e.provider = 'tmdb' and e.value = $1
   left join unit u on u.id = f.unit_ids[1] where $2::int is null or ((u.numbering->'aired'->>'season')::int = $2 and (u.numbering->'aired'->>'episode')::int = $3) limit 1`,
  [String(tmdbId), episode?.[0] ?? null, episode?.[1] ?? null],
)).rows[0];

for (const [tmdbId, ep, name, gb] of [
  [900002, undefined, 'The.Clockmakers.Daughter.2024.720p.WEB-DL.DD5.1.H.264-QUILL', 2.9],
  [910001, [1, 1], 'Glass.Harbor.S01E01.720p.HDTV.x264-TIDEWATER', 0.95],
] as const) {
  const f = await fileOf(tmdbId, ep as [number, number] | undefined);
  if (!f) continue;
  const dupPath = join(resolve(f.path, '..'), `${name}.mkv`);
  fakeFile(dupPath, gb * GB);
  await db.query(
    `insert into file (work_id, path, size, unit_ids, release_title, facts, imported_at) values ($1, $2, $3, $4, $5, $6, $7)`,
    [f.work_id, dupPath, Math.round(gb * GB), f.unit_ids, name, parse(name), ago(240)],
  );
}

// ---------- Pending Household Requests (waiting for approval) ----------
const PENDING_REQUESTS: { type: TmdbType; tmdbId: number; who: string; note: string; hoursAgo: number }[] = [
  { type: 'movie', tmdbId: 900008, who: 'sam', note: 'For Friday movie night in 4K Dolby Vision!', hoursAgo: 3 },
  { type: 'tv', tmdbId: 910005, who: 'jordan', note: 'Heard this maritime thriller is incredible.', hoursAgo: 6 },
  { type: 'movie', tmdbId: 900069, who: 'riley', note: 'Would love this one in the sci-fi collection.', hoursAgo: 11 },
  { type: 'tv', tmdbId: 910064, who: 'maya', note: 'Looks like a great weekend binge.', hoursAgo: 18 },
];
for (const r of PENDING_REQUESTS) {
  const uid = people.get(r.who)!;
  const u = { id: uid, username: nm(r.who), email: null, roles: ['request', 'create_issues'], avatar: null, ratingCap: null, quota: {} };
  const res = await createRequest(db, tmdb, undefined, u, { type: r.type, tmdbId: r.tmdbId, note: r.note });
  if (res.code < 300) {
    await db.query(
      `update request set created_at = now() - ($1 * interval '1 hour') where user_id = $2 and status = 'pending' and note = $3`,
      [r.hoursAgo, uid, r.note],
    );
  }
}

// ---------- Blocklist & Attention Items ----------
const workByTmdb = async (id: number) => (await db.query<{ work_id: string }>(`select work_id from external_id where provider = 'tmdb' and value = $1`, [String(id)])).rows[0]?.work_id;
const verdant = await workByTmdb(900004);
const cinder = await workByTmdb(900003);
const solaris = await workByTmdb(900001);
if (verdant && cinder) {
  await db.query(
    `insert into blocklist (work_id, title, guid, reason, created_at) values
      ($1, 'Verdant.2025.1080p.WEBRip.x265-PIXELFOX', 'tour-bl-1', 'Download failed: archive verification failed', now() - interval '3 days'),
      ($1, 'Verdant.2025.2160p.BluRay.x265.10bit-KESTREL', 'tour-bl-2', 'Stalled with no peers for 6 hours', now() - interval '1 day'),
      ($2, 'Cinder.Protocol.2025.1080p.WEB-DL.H.264-QUILL', 'tour-bl-3', 'Removed by admin: wrong audio language', now() - interval '4 hours')`,
    [verdant, cinder],
  );
  await db.query(
    `insert into activity (at, kind, work_id, message) values
      (now() - interval '3 days', 'failed', $1, 'Verdant.2025.1080p.WEBRip.x265-PIXELFOX failed verification. Searching for a clean replacement.'),
      (now() - interval '1 day', 'failed', $1, 'Verdant.2025.2160p.BluRay.x265.10bit-KESTREL stalled with no peers. Trying another release.')`,
    [verdant],
  );
  await raise(db, {
    kind: 'import-failed', workId: cinder, title: 'Couldn’t import Cinder Protocol',
    detail: 'The downloaded folder contained a 44 MB sample clip instead of the full feature.',
    actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: 'tour:import',
  });
}
await raise(db, {
  kind: 'disk-space', tone: 'info', title: 'Media storage is at 78% capacity',
  detail: '4.4 TB free of 20 TB on your NAS array. Leaving Soon can reclaim ~185 GB automatically.',
  actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: 'tour:disk',
});

// ---------- Plex Media Server + Unmatched Films + 1,500+ Play Sessions ----------
console.log('Seeding Plex Server & 365 days of Household Watch History...');
await setSetting(db, 'plex.ownerId', '9001');
await setAccountToken(db, 'tour-owner');
await savePlexToken(db, ownerRow!.id, 'tour-owner');
const { rows: [plex] } = await db.query<{ id: string }>(
  `insert into media_server (kind, name, settings) values ('plex', 'Living Room Plex', $1) returning id`,
  [{ url: `${FAKES}/plex`, token: 'tour-plex', machineId: 'tour-plex' }],
);

// Old Plex-only duplicate rip of Solaris Drift
const solarisFile = await fileOf(900001);
if (solarisFile) {
  const old = join(MEDIA, 'Old Rips/Solaris Drift 2025 720p Rip.avi');
  fakeFile(old, 1.8 * GB);
  await db.query(
    `insert into media_item (server_id, key, section_key, type, title, year, files, work_id, match)
     values ($1, 'old-solaris', '1', 'movie', 'Solaris Drift', 2025, $2, $3, 'matched')`,
    [plex!.id, [solarisFile.path, old], solarisFile.work_id],
  );
}

// 6 Plex-only unmatched fictional movies
const PLEX_ONLY = CATALOG_MOVIES.filter((m) => m.libraryState === 'plex-only');
await db.query(
  `insert into media_item (server_id, key, section_key, type, title, year, duration_ms, guids, files, match)
   select $1, x.key, '1', 'movie', x.title, x.year, x.dur, jsonb_build_array(jsonb_build_object('provider', 'tmdb', 'namespace', 'movie', 'value', x.tmdb::text)), array[x.file], 'unmatched'
   from jsonb_to_recordset($2::jsonb) as x(key text, title text, year int, dur int, tmdb int, file text)`,
  [
    plex!.id,
    JSON.stringify(PLEX_ONLY.map((m) => ({
      key: `m${m.id}`, title: m.title, year: m.year, dur: m.runtime * 60_000, tmdb: m.id,
      file: `/plex/movies/${m.title} (${m.year})/${m.title} (${m.year}).mkv`,
    }))),
  ],
);
await raise(db, {
  kind: 'media-server-unmatched', tone: 'info',
  title: `${PLEX_ONLY.length} titles on Living Room Plex aren’t matched to the library`,
  detail: 'Add them to the library (as not wanted, so nothing downloads), match them by hand in Settings → Media Servers → Unmatched, or fix the match in Plex and sync again.',
  actions: [{ label: 'Add them to the library', action: 'media-import' }, { label: 'Sync again', action: 'media-sync' }, { label: 'Ignore', action: 'dismiss' }],
  dedupeKey: `ms-unmatched:${plex!.id}`,
});

// Gather library movies + episodes for realistic viewing history
type Playable = { key: string; title: string; minutes: number; workId?: string; unitId?: string; show?: string; season?: number; episode?: number; since: number; until?: number; cert?: string };
// Leave 4 older movies unwatched for >120 days so Leaving Soon & Stats cleanup look natural!
const OLD_UNWATCHED_IDS = new Set([900050, 900052, 900054, 900056]);
const moviesPlayable: Playable[] = [...movieWorkById.entries()].map(([tmdbId, info]) => {
  const cat = CATALOG_MOVIES.find((x) => x.id === tmdbId)!;
  return {
    key: `m${tmdbId}`, title: info.title, minutes: info.minutes, workId: info.id,
    since: info.since, until: OLD_UNWATCHED_IDS.has(tmdbId) ? 140 : undefined, cert: cat.cert,
  };
});
const otherMoviesPlayable: Playable[] = PLEX_ONLY.map((m) => ({
  key: `m${m.id}`, title: m.title, minutes: m.runtime, since: 380, cert: m.cert,
}));

const { rows: eps } = await db.query<{ work_id: string; show: string; unit_id: string; title: string | null; s: number; e: number; minutes: number | null; since: number }>(
  `select w.id as work_id, w.title as show, u.id as unit_id, u.title, (u.numbering->'aired'->>'season')::int as s, (u.numbering->'aired'->>'episode')::int as e,
     (u.metadata->>'runtime')::int as minutes, extract(epoch from now() - min(f.imported_at)) / 86400 as since
   from file f cross join unnest(f.unit_ids) fu join unit u on u.id = fu join work w on w.id = u.work_id
   group by w.id, u.id order by w.title, s, e`,
);
const showsPlayable = [...Map.groupBy(eps, (x) => x.work_id).values()].map((list) => list.map((x): Playable => ({
  key: `e${x.unit_id}`, title: x.title ?? `Episode ${x.e}`, minutes: x.minutes ?? 48,
  workId: x.work_id, unitId: x.unit_id, show: x.show, season: x.s, episode: x.e, since: Math.max(1, x.since),
})));

// Register Plex matched media_items + external_ids so "Play on Plex" works on every library movie & show!
const onPlex = [...moviesPlayable, ...showsPlayable.flat()];
await db.query(
  `insert into media_item (server_id, key, section_key, type, parent_key, title, season, episode, work_id, unit_id, match)
   select $1, x.key, case when x.unit is null then '4' else '2' end, case when x.unit is null then 'movie' else 'episode' end,
     case when x.unit is null then null else 's' || x.work end, x.title, x.season, x.episode, x.work, x.unit, 'matched'
   from jsonb_to_recordset($2::jsonb) as x(key text, title text, season int, episode int, work uuid, unit uuid)`,
  [plex!.id, JSON.stringify(onPlex.map((it) => ({ key: it.key, title: it.title, season: it.season, episode: it.episode, work: it.workId, unit: it.unitId })))],
);
await db.query(
  `insert into media_item (server_id, key, section_key, type, title, work_id, match)
   select distinct on (x.work) $1::uuid, 's' || x.work, '2', 'show', x.show, x.work, 'matched'
   from jsonb_to_recordset($2::jsonb) as x(work uuid, show text)`,
  [plex!.id, JSON.stringify(showsPlayable.flat().map((it) => ({ work: it.workId, show: it.show })))],
);
await db.query(
  `insert into external_id (provider, namespace, value, work_id)
   select distinct on (work_id) 'plex', $1::text, key, work_id from media_item
   where server_id = $1::uuid and match = 'matched' and type in ('movie', 'show') and work_id is not null order by work_id, key
   on conflict do nothing`,
  [plex!.id],
);

// Deterministic realistic play generator across 365 days for all 6 household members
let seed = 42;
const rnd = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;

const WATCHERS = [
  { name: ownerUsername, account: '9001', often: 0.62, likes: { tv: 5, movie: 4, other: 1 }, teen: false },
  { name: nm('maya'), account: '9002', often: 0.54, likes: { tv: 6, movie: 3, other: 1 }, teen: false },
  { name: nm('sam'), account: '9003', often: 0.48, likes: { tv: 3, movie: 6, other: 1 }, teen: false },
  { name: nm('jordan'), account: '9004', often: 0.42, likes: { tv: 5, movie: 4, other: 1 }, teen: false },
  { name: nm('riley'), account: '9005', often: 0.36, likes: { tv: 4, movie: 4, other: 2 }, teen: false },
  { name: nm('noah'), account: '9006', often: 0.34, likes: { tv: 5, movie: 4, other: 1 }, teen: true },
];

const PLAYERS = [
  { title: 'Living Room Apple TV', product: 'Plex for Apple TV', platform: 'tvOS', local: true },
  { title: 'Home Theater Shield', product: 'Plex for Android TV', platform: 'Android', local: true },
  { title: 'Bedroom TV', product: 'Plex for Roku', platform: 'Roku', local: true },
  { title: 'iPad Pro', product: 'Plex for iOS', platform: 'iOS', local: false },
  { title: 'iPhone', product: 'Plex for iOS', platform: 'iOS', local: false },
  { title: 'MacBook Pro', product: 'Plex Web', platform: 'Safari', local: true },
];

const events: Record<string, unknown>[] = [];
let sessionIdx = 0;

function sit(p: (typeof WATCHERS)[number], it: Playable, daysAgo: number, hour: number, share: number) {
  const start = new Date(Date.now() - daysAgo * DAY);
  start.setHours(Math.floor(hour), Math.floor((hour % 1) * 60), 0, 0);
  const dur = it.minutes * 60_000;
  const pos = Math.round(dur * Math.min(share, 1));
  if (start.getTime() + pos > Date.now()) return;
  if (start.getTime() < Date.now() - it.since * DAY) return;
  const decision = rnd() < 0.76 ? 'direct play' : rnd() < 0.55 ? 'direct stream' : 'transcode';
  const base = {
    server_id: plex!.id, session: `tour-${sessionIdx++}`, item_key: it.key,
    account: p.account, account_name: p.name, media_type: it.show ? 'episode' : 'movie',
    title: it.title, show_title: it.show ?? null, season: it.season ?? null, episode: it.episode ?? null,
    work_id: it.workId ?? null, unit_id: it.unitId ?? null,
    duration_ms: dur, credits_ms: Math.round(dur * 0.94), decision, player: pick(PLAYERS),
  };
  events.push(
    { ...base, state: 'playing', position_ms: 0, at: start },
    { ...base, state: 'stopped', position_ms: pos, at: new Date(start.getTime() + pos) },
  );
}

const showProg = new Map<string, number>();
for (let day = 364; day >= 2; day--) {
  const weekend = [0, 6].includes(new Date(Date.now() - day * DAY).getDay());
  for (const p of WATCHERS) {
    if (rnd() > p.often * (weekend ? 1.35 : 1)) continue;
    let hour = pick(weekend ? [10, 13, 15, 17, 19, 20, 20, 21, 21, 22] : [7, 12, 18, 19, 19, 20, 20, 21, 21, 22, 23]) + rnd();
    const total = p.likes.tv + p.likes.movie + p.likes.other;
    const r = rnd() * total;
    const kind = r < p.likes.tv ? 'tv' : r < p.likes.tv + p.likes.movie ? 'movie' : 'other';
    const partly = () => (rnd() < 0.09 ? 0.25 + rnd() * 0.45 : 0.96 + rnd() * 0.04);

    if (kind === 'tv') {
      const avail = showsPlayable.filter((x) => (x[showProg.get(`${p.name}:${x[0]!.key}`) ?? 0]?.since ?? 0) >= day);
      if (!avail.length) continue;
      const show = pick(avail);
      const k = `${p.name}:${show[0]!.key}`;
      for (let b = rnd() < 0.34 ? 2 + Math.floor(rnd() * 2) : 1; b > 0; b--) {
        const it = show[showProg.get(k) ?? 0];
        if (!it || it.since < day) break;
        sit(p, it, day, hour, partly());
        showProg.set(k, (showProg.get(k) ?? 0) + 1);
        hour += it.minutes / 60 + 0.1;
      }
    } else {
      const pool = (kind === 'movie' ? moviesPlayable : otherMoviesPlayable).filter((m) =>
        m.since >= day && (m.until ?? 0) <= day && (!p.teen || m.cert !== 'R'),
      );
      if (pool.length) sit(p, pick(pool), day, hour, partly());
    }
  }
}

// Curated recent "Continue Watching" & recent plays on our featured website originals!
const byWatcher = (key: string) => WATCHERS.find((w) => w.name === (key === 'owner' ? ownerUsername : nm(key)))!;
const clearItem = (p: (typeof WATCHERS)[number], key: string) => {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.account === p.account && events[i]!.item_key === key) events.splice(i, 1);
  }
};
const findMovie = (tmdbId: number) => moviesPlayable.find((m) => m.key === `m${tmdbId}`);

if (findMovie(900001)) { clearItem(byWatcher('owner'), 'm900001'); sit(byWatcher('owner'), findMovie(900001)!, 0.6, 20.5, 0.48); }
if (findMovie(900002)) { clearItem(byWatcher('maya'), 'm900002'); sit(byWatcher('maya'), findMovie(900002)!, 1.2, 21.0, 0.36); }
if (findMovie(900004)) { clearItem(byWatcher('riley'), 'm900004'); sit(byWatcher('riley'), findMovie(900004)!, 0.9, 19.5, 0.32); }
if (findMovie(900005)) { sit(byWatcher('jordan'), findMovie(900005)!, 0.4, 21.5, 1.0); }
const glassHarbor = showsPlayable.find((s) => s[0]!.show === 'Glass Harbor');
if (glassHarbor?.at(-1)) { clearItem(byWatcher('maya'), glassHarbor.at(-1)!.key); sit(byWatcher('maya'), glassHarbor.at(-1)!, 0.15, Math.max(1, new Date().getHours() - 2), 0.44); }
const orbitalNine = showsPlayable.find((s) => s[0]!.show === 'Orbital Nine');
if (orbitalNine?.at(-1)) { sit(byWatcher('owner'), orbitalNine.at(-1)!, 0.3, 21.2, 1.0); }

// Historical Fulfilled Requests (14 fulfilled across the household, most watched!)
const FULFILLED: [number, string, number, boolean][] = [
  [900001, 'sam', 40, true], [900002, 'maya', 68, true], [900004, 'riley', 22, true],
  [900005, 'jordan', 54, true], [900009, 'sam', 17, true], [900010, 'maya', 27, true],
  [900012, 'noah', 33, true], [900015, 'riley', 48, true], [900018, 'jordan', 29, false],
  [910001, 'maya', 74, true], [910002, 'sam', 44, true], [910003, 'jordan', 20, true],
  [910004, 'riley', 36, true], [910006, 'noah', 25, true],
];
for (const [tmdbId, who, days, watched] of FULFILLED) {
  const work = await workByTmdb(tmdbId);
  if (!work) continue;
  await db.query(
    `insert into request (work_id, user_id, status, decided_at, created_at) values ($1, $2, 'available', $3, $4)`,
    [work, people.get(who), ago(days - 0.5), ago(days)],
  );
  const first = moviesPlayable.find((m) => m.workId === work) ?? showsPlayable.find((x) => x[0]!.workId === work)?.[0];
  if (watched && first) sit(byWatcher(who), first, Math.max(1, Math.min(days, first.since) - 1), 20.3, 1.0);
}

// User Star Ratings (1-10 scale) so personal ratings show across favorite titles
const STAR_RATINGS: [string, number, number][] = [
  ['owner', 900001, 10], ['owner', 900002, 9], ['owner', 900004, 9], ['owner', 910001, 10], ['owner', 910002, 9], ['owner', 910003, 9],
  ['maya', 900002, 10], ['maya', 900004, 9], ['maya', 910001, 10], ['maya', 910003, 10],
  ['sam', 900001, 10], ['sam', 900005, 9], ['sam', 900009, 9], ['sam', 910002, 10],
  ['jordan', 900005, 8], ['jordan', 900007, 9], ['jordan', 910003, 9],
  ['riley', 900004, 10], ['riley', 900006, 9], ['riley', 910004, 10],
];
for (const [who, tmdbId, rating] of STAR_RATINGS) {
  const wid = await workByTmdb(tmdbId);
  const uid = people.get(who);
  if (wid && uid) {
    await db.query(`insert into user_rating (user_id, work_id, rating) values ($1, $2, $3) on conflict do nothing`, [uid, wid, rating]);
  }
}

// Bulk insert all video play events
await db.query(
  `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, position_ms, duration_ms, credits_ms, decision, player, at)
   select server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, position_ms, duration_ms, credits_ms, decision, player, at
   from jsonb_to_recordset($1) as x(server_id uuid, session text, item_key text, account text, account_name text, media_type text, title text, show_title text, season int, episode int,
     work_id uuid, unit_id uuid, state text, position_ms int, duration_ms int, credits_ms int, decision text, player jsonb, at timestamptz)`,
  [JSON.stringify(events)],
);
await refreshPlays(db);
console.log(`  Seeded ${events.length / 2} video plays across ${WATCHERS.length} household users`);

// ---------- Music Library (36 Fictional Artists & 119 Lossless Albums) ----------
console.log('Seeding Music Library (36 Artists, 119 Albums)...');
const { rows: [musicRoot] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' limit 1`);
const albumsByArtist = new Map<string, (typeof ALBUMS)>();
for (const a of ALBUMS) {
  const list = albumsByArtist.get(a.artistMbid) ?? [];
  list.push(a);
  albumsByArtist.set(a.artistMbid, list);
}

let seededAlbums = 0;
let seededTracks = 0;
for (let ai = 0; ai < ARTISTS.length; ai++) {
  const art = ARTISTS[ai]!;
  const artistAlbums = albumsByArtist.get(art.mbid) ?? [];
  const artistId = await addArtist(db, mb, art.mbid, 'all', musicRoot?.id ?? null, musicFetch);
  const artistFolder = join(MUSIC_DIR, cleanFolder(art.name));
  const artistDays = 14 + ((ai * 17) % 280);
  const flagshipCover = artistAlbums[0] ? COVER(artistAlbums[0].mbid) : null;
  await db.query(
    `update work set added_at = $2, path = $3, metadata = metadata || $4::jsonb where id = $1`,
    [artistId, ago(artistDays), artistFolder, JSON.stringify({ overview: art.bio, ...(flagshipCover ? { poster_path: flagshipCover } : {}) })],
  );

  for (const alb of artistAlbums) {
    if (alb.format === 'discover-only') continue;
    const { rows: [albumRow] } = await db.query<{ id: string; title: string; year: number | null }>(
      `select id, title, year from work where kind = 'album' and metadata->>'parentWorkId' = $1 and lower(title) = lower($2) limit 1`,
      [artistId, alb.title],
    );
    if (!albumRow) continue;
    await syncAlbumTracks(db, mb, albumRow.id);
    const albDays = alb.addedDaysAgo ?? Math.max(2, artistDays - 2);
    const albumFolder = join(artistFolder, `${cleanFolder(alb.title)} (${alb.year})`);
    await db.query(
      `update work set path = $2, added_at = $3, metadata = metadata || $4::jsonb where id = $1`,
      [albumRow.id, albumFolder, ago(albDays), JSON.stringify({ overview: alb.overview, poster_path: COVER(alb.mbid), releaseDate: alb.releaseDate })],
    );

    if (alb.format === 'wanted') {
      // Nudge Glass Gardens into next week so Calendar → Music shows an upcoming release!
      await db.query(
        `update work set metadata = jsonb_set(metadata, '{releaseDate}', to_jsonb((current_date + 4)::text)) where id = $1`,
        [albumRow.id],
      );
      continue;
    }

    const { rows: tracks } = await db.query<{ id: string; title: string; disc: number; track: number }>(
      `select id, title, coalesce((numbering->>'disc')::int, 1) as disc,
         coalesce(case when jsonb_typeof(numbering->'track') = 'number' then (numbering->>'track')::int end, 1) as track
       from unit where work_id = $1 and kind = 'track' order by disc, track`,
      [albumRow.id],
    );

    const isAlac = alb.format === 'alac';
    const bitDepth = alb.format === 'flac16' ? 16 : 24;
    const sampleRate = alb.format === 'flac24' ? 96000 : alb.format === 'alac' ? 48000 : 44100;
    const ext = isAlac ? 'm4a' : 'flac';
    const audioFmt = isAlac ? 'ALAC' : 'FLAC';
    const mbPerTrack = alb.format === 'flac24' ? 76 : alb.format === 'alac' ? 52 : 34;

    for (const tr of tracks) {
      const clean = cleanFolder(tr.title);
      const fname = `${pad(tr.disc)}-${pad(tr.track)} ${clean}.${ext}`;
      const p = join(albumFolder, fname);
      const bytes = Math.round(mbPerTrack * 1024 * 1024);
      fakeFile(p, bytes);
      await db.query(
        `insert into file (work_id, path, size, unit_ids, release_title, facts, imported_at)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [
          albumRow.id, p, bytes, [tr.id],
          `${art.name} - ${alb.title} (${alb.year}) [${audioFmt} ${bitDepth}bit-${sampleRate / 1000}kHz]`,
          { format: audioFmt, audioFormat: audioFmt, bitDepth, sampleRate, lossless: true },
          ago(albDays),
        ],
      );
      seededTracks++;
    }
    seededAlbums++;
    if (seededAlbums <= 12) {
      await db.query(`insert into activity (at, kind, work_id, message) values ($1, 'imported', $2, $3)`, [
        ago(albDays), albumRow.id, `Imported ${tracks.length} ${audioFmt} tracks for ${alb.title}`,
      ]);
    }
  }
}
await db.query(`delete from job where kind = 'sync-album-tracks'`);
console.log(`  Seeded ${ARTISTS.length} artists, ${seededAlbums} collected lossless albums, ${seededTracks} tracks`);

// ---------- 96 Lossless Plexamp Music Plays (History → Music & Stats → Top Music) ----------
const musicEvents: Record<string, unknown>[] = [];
const collectedAlbums = ALBUMS.filter((a) => a.format !== 'wanted' && a.format !== 'discover-only');
for (let i = 0; i < 96; i++) {
  const alb = collectedAlbums[i % Math.min(28, collectedAlbums.length)]!;
  const tr = alb.tracks[i % alb.tracks.length]!;
  const who = WATCHERS[i % WATCHERS.length]!;
  const start = new Date(Date.now() - (i * 2.4 + 0.5) * 3_600_000);
  const base = {
    server_id: plex!.id, session: `tour-music-${i}`, item_key: `tr-${alb.mbid}-${i}`,
    account: who.account, account_name: who.name, media_type: 'track',
    title: tr.title, show_title: alb.artistName, album_title: alb.title,
    duration_ms: tr.lengthMs, decision: 'direct play',
    player: i % 3 === 0
      ? { title: 'Living Room DAC', product: 'Plexamp', platform: 'macOS', local: true }
      : { title: 'iPhone', product: 'Plexamp', platform: 'iOS', local: false },
  };
  musicEvents.push(
    { ...base, state: 'playing', position_ms: 0, at: start },
    { ...base, state: 'stopped', position_ms: tr.lengthMs, at: new Date(start.getTime() + tr.lengthMs) },
  );
}
await db.query(
  `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, album_title, state, position_ms, duration_ms, decision, player, at)
   select server_id, session, item_key, account, account_name, media_type, title, show_title, album_title, state, position_ms, duration_ms, decision, player, at
   from jsonb_to_recordset($1) as x(server_id uuid, session text, item_key text, account text, account_name text, media_type text, title text, show_title text, album_title text,
     state text, position_ms int, duration_ms int, decision text, player jsonb, at timestamptz)`,
  [JSON.stringify(musicEvents)],
);
await refreshPlays(db);

// ---------- 365 Daily Library Snapshots (Stats growth chart!) ----------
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

// ---------- Watchlists (Movies/TV + Music Wantlist) & Subscribed Lists ----------
const WATCHLISTS: [string, TmdbType, number, 'muse' | 'seerr', number][] = [
  [ownerUsername, 'movie', 900001, 'muse', 1],
  [ownerUsername, 'movie', 900008, 'muse', 2],
  [ownerUsername, 'tv', 910005, 'muse', 3],
  [ownerUsername, 'movie', 900011, 'seerr', 9],
  [ownerUsername, 'tv', 910007, 'muse', 5],
  [nm('sam'), 'movie', 900008, 'muse', 1],
  [nm('maya'), 'tv', 910003, 'muse', 2],
];
for (const [who, type, id, source, daysAgo] of WATCHLISTS) {
  const d = await tmdb.get<{ id: number; title?: string; name?: string; release_date?: string; first_air_date?: string }>(`/${type}/${id}`).catch(() => undefined);
  if (!d) continue;
  await saveTmdbRecord(db, type, d as Parameters<typeof saveTmdbRecord>[2]);
  const date = d.release_date || d.first_air_date;
  await db.query(
    `insert into watchlist_item (user_id, type, tmdb_id, title, year, source, added_at)
     select id, $2, $3, $4, $5, $6, now() - $7 * interval '1 day' from app_user where username = $1`,
    [who, type, id, d.title ?? d.name, date ? Number(date.slice(0, 4)) : null, source, daysAgo],
  );
}

// Subscribed Movie/TV Lists (show on Home shelves & Settings → Lists)
await db.query(
  `insert into list_subscription (user_id, list_id, title, mode, options) values
     ($1, 'muse-top-movies', 'Muse Top 50 Movies', 'shelf', '{}'),
     ($1, 'muse-scifi-essentials', 'Sci-Fi & Cyberpunk Essentials', 'shelf', '{}')
   on conflict do nothing`,
  [ownerRow!.id],
);

// Music Wantlist & Subscribed Music Charts
const wantAlbums = ALBUMS.filter((a) => a.format === 'wanted' || a.format === 'discover-only').slice(0, 4);
for (let i = 0; i < wantAlbums.length; i++) {
  const a = wantAlbums[i]!;
  await db.query(
    `insert into music_watchlist_item (user_id, kind, mbid, title, artist_name, year, cover_url, source, added_at)
     values ($1, 'album', $2, $3, $4, $5, $6, 'muse', now() - ($7 * interval '1 day')) on conflict do nothing`,
    [ownerRow!.id, a.mbid, a.title, a.artistName, a.year, COVER(a.mbid), i + 2],
  );
}
await db.query(
  `insert into music_list_subscription (user_id, list_id, title, mode, options) values
     ($1, 'music-fresh-releases', 'Fresh & upcoming albums', 'shelf', '{}'),
     ($1, 'music-trending-albums', 'Trending albums this week', 'shelf', '{}')
   on conflict do nothing`,
  [ownerRow!.id],
);

// ---------- Retention ("Leaving Soon"), Playback Policy, Request Rules, Smart Collections ----------
await setSetting(db, 'retention', {
  keepDaysAfterWatched: 90,
  graceDays: 14,
  collectionName: 'Leaving Soon',
  pinToHome: true,
  rescueOnPlay: true,
  autoRecycle: false,
});
await setSetting(db, 'playback.policy', {
  concurrentLimit: 3,
  enforceConcurrent: false,
  autoStopPausedMinutes: 45,
  pausedMessage: 'Your stream has been paused for a while, freeing up the server.',
  guard4kTranscode: 'alert',
  transcode4kMessage: '4K HDR is transcoding on your player — pick the 1080p copy or set remote quality to Original.',
  exemptUserIds: [],
  dryRun: true,
});
await setSetting(db, 'subtitles.policy', { enabled: true, languages: ['en'], fix4kBurnIn: true, hearingImpaired: false });

const leavingSpecs: [number, number, string][] = [
  [900050, 3, 'Watched 185 days ago — 3 days left'],
  [900052, 6, 'Watched 162 days ago — 6 days left'],
  [900054, 10, 'Watched 148 days ago — 10 days left'],
  [900056, 13, 'Watched 140 days ago — 13 days left'],
];
for (const [tmdbId, daysLeft, reason] of leavingSpecs) {
  const wid = await workByTmdb(tmdbId);
  if (wid) {
    await db.query(
      `insert into retention_item (work_id, status, queued_at, expires_at, reason)
       values ($1, 'queued', now() - ((14 - $2) * interval '1 day'), now() + ($2 * interval '1 day'), $3)
       on conflict (work_id) do nothing`,
      [wid, daysLeft, reason],
    );
  }
}

const { rows: [defaultTarget] } = await db.query<{ id: string }>(`select id from quality_target order by is_default desc, name limit 1`);
const { rows: [tvRoot] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'series' limit 1`);
if (defaultTarget) {
  await db.query(
    `insert into request_rule (name, priority, enabled, media_type, genres, languages, target_id, root_folder_id)
     values ('Animated Series → 1080p TV', 10, true, 'tv', '{Animation}', '{en,ja}', $1, $2)`,
    [defaultTarget.id, tvRoot?.id ?? null],
  );
}

await db.query(
  `insert into smart_collection (name, description, media_type, rules, season_start, season_end, pin_to_home, sort_by) values
     ('4K Dolby Vision Reference', 'Reference 4K UHD & Dolby Vision films in the cinema library.', 'movie', '{"resolution":"2160p","hdr":"DV"}', null, null, true, 'added'),
     ('Nordic Noir & Mysteries', 'Slow-burn investigative thrillers and coastal crime dramas.', 'series', '{"genres":["Mystery","Crime"]}', null, null, true, 'rating'),
     ('Family Movie Night', 'All-ages animated and adventure favorites pinned on weekends.', 'movie', '{"genres":["Animation","Family"]}', null, null, true, 'rating'),
     ('Lossless Hi-Res FLAC', 'Every 24-bit / lossless studio album in the music archive.', 'album', '{"lossless":true}', null, null, false, 'year')`,
);

// ---------- Queue Active Downloads & Incoming Files for Import ----------
await db.query(`delete from job`);
for (const id of downloadsToQueue) {
  await enqueue(db, 'search-work', { workId: id }, { dedupeKey: `search-work:${id}` });
}

fakeFile(join(MEDIA, 'incoming/Cinder.Protocol.2025.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-LUMEN/Cinder.Protocol.2025.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-LUMEN.mkv'), 15.4 * GB);
fakeFile(join(MEDIA, 'incoming/Glass.Harbor.S02E07.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-LUMEN.mkv'), 5.1 * GB);

// ---------- Quality Targets on every title (1080p-only films get "1080p Travel") ----------
await db.query(`update work set target_id = $1 where kind in ('movie', 'series')`, [targetIds.get('4k')]);
await db.query(
  `update work w set target_id = $1 where kind = 'movie'
     and exists (select 1 from file f where f.work_id = w.id)
     and not exists (select 1 from file f where f.work_id = w.id and f.facts->>'resolution' = '2160p')`,
  [targetIds.get('1080p')],
);
await db.query(`update work set target_id = $1 where kind in ('artist', 'album')`, [targetIds.get('lossless')]);

// ---------- A full Downloads queue for filming: mid-progress items + one stalled torrent ----------
// Long durations so nothing finishes (and leaves the queue) while you film.
const { rows: clients } = await db.query<{ id: string; name: string }>(`select id, name from download_client`);
const clientId = (name: string) => clients.find((c) => c.name === name)!.id;
const QUEUE = [
  { title: 'Aether Station', kind: 'movie', client: 'sab', release: 'Aether.Station.2026.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-LUMEN', gb: 18.6, progress: 0.64, minutes: 240, verdict: 'Chosen: 2160p, WEB-DL, Dolby Vision, Atmos, trusted group LUMEN' },
  { title: 'Glass Harbor', kind: 'series', episode: true, client: 'qbt', release: 'Glass.Harbor.S02E08.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265-LUMEN', gb: 5.3, progress: 0.38, minutes: 180, verdict: 'Chosen: 2160p, WEB-DL, Dolby Vision, original language' },
  { title: 'Golden Ratio', kind: 'album', client: 'sab', release: 'Solstice.Engine-Golden.Ratio-24BIT-96KHZ-WEB-FLAC-2026-AURORA', gb: 1.9, progress: 0.81, minutes: 300, verdict: 'Chosen: FLAC 24-bit / 96 kHz, lossless' },
  { title: 'Orbital Nine', kind: 'series', episode: true, client: 'sab', release: 'Orbital.Nine.S03E04.1080p.WEB-DL.DDP5.1.H.264-QUILL', gb: 2.4, progress: 0.22, minutes: 200, verdict: 'Chosen: 1080p, WEB-DL, trusted group QUILL' },
  { title: 'Whiteout Protocol', kind: 'movie', client: 'qbt', release: 'Whiteout.Protocol.2026.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.7.1.Atmos-MERIDIAN', gb: 58.4, progress: 0.18, minutes: 240, stall: true, verdict: 'Chosen: 2160p, Remux, Dolby Vision, TrueHD Atmos' },
] as const;
const fakeDownloads: { id: string; client: string; name: string; size: number; progress: number; minutes: number; stall: boolean }[] = [];
for (const q of QUEUE) {
  const { rows: [w] } = await db.query<{ id: string }>(`select id from work where kind = $1 and title = $2 order by added_at limit 1`, [q.kind, q.title]);
  if (!w) { console.warn(`  Queue: skipped ${q.title} (not in the library)`); continue; }
  // An episode download is tied to the show's latest episode, so the queue reads "S02E08" style.
  const unitIds = 'episode' in q
    ? (await db.query<{ id: string }>(`select id from unit where work_id = $1 and kind = 'episode' order by air_date desc nulls last limit 1`, [w.id])).rows.map((r) => r.id)
    : [];
  const torrent = q.client === 'qbt';
  const itemId = torrent
    ? createHash('sha1').update(q.release).digest('hex')
    : `SABnzbd_nzo_${createHash('sha1').update(q.release).digest('hex').slice(0, 10)}`;
  const size = Math.round(q.gb * GB);
  const release = {
    title: q.release, guid: itemId, indexer: torrent ? 'Meridian Tracker' : 'Usenet Central', protocol: torrent ? 'torrent' : 'usenet',
    sizeBytes: size, publishedAt: ago(0.2).toISOString(), ...(torrent ? { infoHash: itemId, seeders: 'stall' in q ? 0 : 140, peers: 'stall' in q ? 0 : 220 } : {}),
  };
  await db.query(
    `insert into grab (work_id, unit_ids, release, verdict, client_id, client_item_id, status, grabbed_at, updated_at) values ($1, $2, $3, $4, $5, $6, 'downloading', $7, now())`,
    [w.id, unitIds, release, q.verdict, clientId(torrent ? 'qBittorrent' : 'SABnzbd'), itemId, ago(0.1)],
  );
  await db.query(`insert into activity (at, kind, work_id, message) values ($1, 'grabbed', $2, $3)`, [ago(0.1), w.id, `Sent ${q.release} to ${torrent ? 'qBittorrent' : 'SABnzbd'}`]);
  fakeDownloads.push({ id: itemId, client: q.client, name: q.release, size, progress: q.progress, minutes: q.minutes, stall: 'stall' in q });
}
const queued = await fetch(`${FAKES}/tour/downloads`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fakeDownloads) });
if (!queued.ok) throw new Error(`Couldn't load the Downloads queue into the fakes (status ${queued.status}). Restart tour-fakes so it has /tour/downloads.`);

await db.end();
console.log(`
Muse 360 Tour Demo seeded successfully!
  Database : muse_tour
  Files    : ${MEDIA}
  Library  : ${seededMovies} Movies (+ ${PLEX_ONLY.length} Plex-only), ${seededShows} TV Shows, ${ARTISTS.length} Artists / ${seededAlbums} Collected Albums (${seededTracks} tracks)
  Users    : 6 household accounts with photorealistic avatars (${ownerUsername}, maya, sam, jordan, riley, noah)
  History  : ${events.length / 2} video plays + ${musicEvents.length / 2} Plexamp music plays + live Playing Now stream
`);
