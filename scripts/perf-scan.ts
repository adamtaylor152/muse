// Phase 1 exit check: a 5k-series / 3k-movie library is scanned into MUSE in under 5 minutes. Run with `pnpm perf:scan`.
// Builds the folders as empty files in a temp dir, scans them into a throwaway schema, then removes both.
// Metadata (artwork, episode lists) is fetched afterwards by queued jobs and is not part of this budget.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanRoot, type RootFolder } from '../apps/server/src/scanner.ts';
import { testDb, url } from '../apps/server/test/db.ts';

const BUDGET_S = 300;
const SERIES = Number(process.env.SERIES ?? 5000), EPISODES = 30, MOVIES = Number(process.env.MOVIES ?? 3000);
if (!url) throw new Error('Set DATABASE_URL (see .env) to run the performance check.');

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
  if (seconds > BUDGET_S) process.exitCode = 1;
} finally {
  await drop();
  await rm(dir, { recursive: true, force: true });
}
