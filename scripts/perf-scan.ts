// Phase 1 exit check: a 5k-series / 3k-movie library comes into MUSE in under 5 minutes, both ways: scanned from disk,
// and imported from Sonarr and Radarr. Run with `pnpm perf:scan`.
// Builds the folders as empty files in a temp dir, scans them into a throwaway schema, then removes both; the import
// applies equivalent Sonarr and Radarr plans into a second throwaway schema.
// Metadata (artwork, episode lists) is fetched afterwards by queued jobs and is not part of this budget.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImportPlan } from '../packages/importers/src/index.ts';
import { emptyPlan } from '../packages/importers/src/types.ts';
import { applyPlan } from '../apps/server/src/routes-import.ts';
import { scanRoot, type RootFolder } from '../apps/server/src/scanner.ts';
import { testDb, url } from '../apps/server/test/db.ts';

const BUDGET_S = 300;
const SERIES = Number(process.env.SERIES ?? 5000), EPISODES = 30, MOVIES = Number(process.env.MOVIES ?? 3000);
if (!url) throw new Error('Set DATABASE_URL (see .env) to run the performance check.');

let failed = false;
const dir = await mkdtemp(join(tmpdir(), 'muse-perf-scan-'));
const { db, drop } = await testDb('perf_scan');
try {
  let t = performance.now();
  for (let s = 1; s <= SERIES; s++) {
    const show = join(dir, 'tv', `Show ${s} (${1960 + (s % 65)}) {tvdb-${100000 + s}}`);
    for (let season = 1; season <= 3; season++) {
      await mkdir(join(show, `Season ${season}`), { recursive: true });
      await Promise.all(Array.from({ length: EPISODES / 3 }, (_, i) => {
        const ep = `S${String(season).padStart(2, '0')}E${String(i + 1).padStart(2, '0')}`;
        return writeFile(join(show, `Season ${season}`, `Show.${s}.${ep}.1080p.WEB-DL.DDP5.1.H.264-GRP.mkv`), '');
      }));
    }
  }
  for (let m = 1; m <= MOVIES; m++) {
    const folder = join(dir, 'movies', `Movie ${m} (${1930 + (m % 95)}) {tmdb-${m}}`);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `Movie.${m}.${1930 + (m % 95)}.2160p.UHD.BluRay.REMUX.HDR.HEVC.TrueHD.7.1.Atmos-GRP.mkv`), '');
  }
  console.log(`made ${SERIES} shows (${SERIES * EPISODES} episodes) and ${MOVIES} movies in ${((performance.now() - t) / 1000).toFixed(1)} s`);

  const { rows: roots } = await db.query<RootFolder>(
    `insert into root_folder (path, kind) values ($1, 'series'), ($2, 'movie') returning id, path, kind`, [join(dir, 'tv'), join(dir, 'movies')],
  );
  t = performance.now();
  for (const root of roots) console.log(root.kind, await scanRoot(db, undefined, root));
  const seconds = (performance.now() - t) / 1000;
  const { rows: [c] } = await db.query(`select (select count(*) from work) works, (select count(*) from file) files`);
  console.log(`${seconds <= BUDGET_S ? 'ok  ' : 'SLOW'} scanned ${c.works} titles and ${c.files} files in ${seconds.toFixed(1)} s (budget ${BUDGET_S} s)`);
  failed ||= seconds > BUDGET_S;
} finally {
  await drop();
  await rm(dir, { recursive: true, force: true });
}

// The same library as Sonarr and Radarr describe it.
const sonarr: ImportPlan = { ...emptyPlan({ app: 'sonarr', version: '4.0.0' }), rootFolders: [{ path: '/tv' }] };
const radarr: ImportPlan = { ...emptyPlan({ app: 'radarr', version: '5.0.0' }), rootFolders: [{ path: '/movies' }] };
for (let s = 1; s <= SERIES; s++) {
  const path = `/tv/Show ${s}`;
  sonarr.works.push({
    kind: 'series', title: `Show ${s}`, year: 1960 + (s % 65), monitored: true, path, rootFolder: '/tv', addedAt: '2024-01-01T00:00:00Z',
    aliases: [{ provider: 'tvdb', namespace: 'series', value: String(100000 + s) }, { provider: 'imdb', namespace: 'series', value: `tt${9000000 + s}` }],
    units: [1, 2, 3].map((season) => ({ season, monitored: true, hasFile: true })),
    files: Array.from({ length: EPISODES }, (_, i) => {
      const ep = `S${String(Math.floor(i / 10) + 1).padStart(2, '0')}E${String((i % 10) + 1).padStart(2, '0')}`;
      return { path: `${path}/Show.${s}.${ep}.1080p.WEB-DL.DDP5.1.H.264-GRP.mkv`, size: 1.5e9, sceneName: `Show.${s}.${ep}.1080p.WEB-DL.DDP5.1.H.264-GRP` };
    }),
  });
}
for (let m = 1; m <= MOVIES; m++) {
  radarr.works.push({
    kind: 'movie', title: `Movie ${m}`, year: 1930 + (m % 95), monitored: true, path: `/movies/Movie ${m}`, rootFolder: '/movies',
    aliases: [{ provider: 'tmdb', namespace: 'movie', value: String(m) }, { provider: 'imdb', namespace: 'movie', value: `tt${8000000 + m}` }],
    files: [{ path: `/movies/Movie ${m}/Movie.${m}.2160p.UHD.BluRay.REMUX.HDR.HEVC.TrueHD.7.1.Atmos-GRP.mkv`, size: 6e10 }],
  });
}
const imported = await testDb('perf_import');
try {
  const t = performance.now();
  const results = [await applyPlan(imported.db, sonarr), await applyPlan(imported.db, radarr)];
  const seconds = (performance.now() - t) / 1000;
  const files = results.reduce((n, r) => n + r.files, 0), works = results.reduce((n, r) => n + r.works.created, 0);
  console.log(`${seconds <= BUDGET_S ? 'ok  ' : 'SLOW'} imported ${works} titles and ${files} files from Sonarr and Radarr plans in ${seconds.toFixed(1)} s (budget ${BUDGET_S} s)`);
  failed ||= seconds > BUDGET_S;
} finally {
  await imported.drop();
}
if (failed) process.exitCode = 1;
