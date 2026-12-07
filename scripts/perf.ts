// Performance budget: API p95 under 100 ms on a 100k-episode library. Run with `pnpm perf`.
// Seeds a throwaway schema (dropped afterwards) and times the busiest read endpoints in-process.
import { buildApp } from '../apps/server/src/app.ts';
import { testDb, url } from '../apps/server/test/db.ts';

const BUDGET_MS = 100;
const RUNS = 40;
if (!url) throw new Error('Set DATABASE_URL (see .env) to run the performance check.');

const { db, drop } = await testDb('perf');
let failed = false;
try {
  const t0 = performance.now();
  // 2,000 shows x 5 seasons x 10 weekly episodes = 100,000 episodes, spread over the past ~13 years and the next few months, plus 5,000 movies.
  // Four shows in five are complete, the rest miss half their episodes; half the movies have a file.
  await db.query(`insert into work (kind, title, year, added_at, monitored)
    select 'series', 'Show ' || g, 1960 + g % 65, now() - make_interval(mins => g), g % 3 > 0 from generate_series(1, 2000) g`);
  await db.query(`insert into work (kind, title, year, added_at, monitored)
    select 'movie', 'Movie ' || g, 1930 + g % 95, now() - make_interval(mins => g), true from generate_series(1, 5000) g`);
  await db.query(`insert into unit (work_id, kind, title, air_date, numbering, monitored)
    select w.id, 'episode', 'Episode ' || e, current_date - (abs(hashtext(w.id::text)) % 3000 + (5 - s) * 365 + (10 - e) * 7 - 200), jsonb_build_object('aired', jsonb_build_object('season', s, 'episode', e)), true
    from work w, generate_series(1, 5) s, generate_series(1, 10) e where w.kind = 'series'`);
  await db.query(`insert into file (work_id, unit_ids, path, size, facts)
    select u.work_id, array[u.id], '/tv/' || u.id || '.mkv', 1500000000, '{}' from unit u
    where abs(hashtext(u.work_id::text)) % 5 > 0 or (u.numbering->'aired'->>'episode')::int <= 5`);
  await db.query(`insert into file (work_id, path, size, facts)
    select w.id, '/movies/' || w.id || '.mkv', 8000000000, '{}' from work w where w.kind = 'movie' and w.year % 2 = 0`);
  await db.query('analyze');
  const { rows: [counts] } = await db.query(`select (select count(*) from unit) units, (select count(*) from work) works, (select count(*) from file) files`);
  console.log(`seeded ${counts.works} titles, ${counts.units} episodes, ${counts.files} files in ${Math.round(performance.now() - t0)} ms`);

  const { rows: [show] } = await db.query(`select id from work where kind = 'series' order by title limit 1`);
  const day = (d: number) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  const app = buildApp({ db });
  const endpoints = [
    '/api/library/page?type=tv&limit=60',
    '/api/library/page?type=movie&limit=60&sort=title&q=movie 12',
    '/api/library/page?type=tv&limit=60&status=wanted&offset=600',
    '/api/library/index',
    `/api/works/${show.id}`,
    `/api/calendar?from=${day(-30)}&to=${day(30)}`,
  ];
  for (const path of endpoints) {
    const times: number[] = [];
    for (let i = 0; i < RUNS + 3; i++) {
      const start = performance.now();
      const res = await app.inject({ url: path });
      if (res.statusCode !== 200) throw new Error(`${path} returned ${res.statusCode}: ${res.body.slice(0, 200)}`);
      if (i >= 3) times.push(performance.now() - start); // first runs warm caches and the JIT
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(RUNS * 0.95) - 1]!;
    const ok = p95 < BUDGET_MS;
    failed ||= !ok;
    console.log(`${ok ? 'ok  ' : 'SLOW'} p95 ${p95.toFixed(1).padStart(6)} ms  p50 ${times[RUNS >> 1]!.toFixed(1).padStart(6)} ms  ${path}`);
  }
  await app.close();
} finally {
  await drop();
}
if (failed) {
  console.error(`An endpoint is over the ${BUDGET_MS} ms budget.`);
  process.exit(1);
}
