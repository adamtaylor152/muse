import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { refreshPlays } from '../src/plays.ts';
import { librarySnapshot } from '../src/stats.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
const GB = 1e9;
const DAY = 86_400_000;
const base = new Date(new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10) + 'T10:00:00Z').getTime(); // 10:00 UTC two days ago

before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('stats'));
  app = buildApp({ db });
});
after(async () => { if (url) { await app.close(); await drop(); } });

const cookieOf = (res: { headers: Record<string, unknown> }) => ({ cookie: String(res.headers['set-cookie']).split(';')[0]! });

test('stats: totals, trends, top titles, binge, disk by last watched, clean-up lists, privacy, snapshots', { skip }, async () => {
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'correct horse' } }));
  await app.inject({ method: 'POST', url: '/api/users', headers: admin, payload: { username: 'alice', password: 'alicepassword' } });
  await db.query(`update app_user set plex_id = case username when 'owner' then '10' else '21' end`);
  const aliceId = (await db.query(`select id from app_user where username = 'alice'`)).rows[0].id;
  const alice = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'alicepassword' } }));

  const work = async (kind: string, title: string, bytes: number, ageDays: number) => {
    const id = (await db.query(`insert into work (kind, title, added_at) values ($1, $2, now() - $3 * interval '1 day') returning id`, [kind, title, ageDays])).rows[0].id;
    await db.query(`insert into file (work_id, path, size, facts, imported_at) values ($1, $2, $3, '{"resolution":"1080p"}', now() - $4 * interval '1 day')`, [id, `/m/${title}`, bytes, ageDays]);
    return id as string;
  };
  const dune = await work('movie', 'Dune', 10 * GB, 40);
  const severance = await work('series', 'Severance', 2 * GB, 40);
  const old = await work('movie', 'Old Movie', 50 * GB, 60);
  const server = (await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{}') returning id`)).rows[0].id;

  // A play: a start and a stop `mins` later, watched all the way.
  const play = async (session: string, account: string, workId: string, type: string, title: string, at: number, mins: number, show?: string) => {
    for (const [state, t, pos] of [['playing', at, 0], ['stopped', at + mins * 60_000, mins * 60_000]] as const) {
      await db.query(`insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, work_id, state, position_ms, duration_ms, decision, player, at)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'direct play', '{"product":"Plex for Apple TV","platform":"tvOS"}', to_timestamp($13 / 1000.0))`,
        [server, session, session, account, account === '10' ? 'Owner' : 'alice', type, title, show ?? null, workId, state, pos, mins * 60_000, t]);
    }
  };
  await play('a', '21', dune, 'movie', 'Dune', base, 150);
  for (const [i, ep] of ['One', 'Two', 'Three'].entries()) await play(`s${i}`, '10', severance, 'episode', ep, base + i * 3_600_000, 50, 'Severance');
  await play('s9', '10', severance, 'episode', 'Four', base + DAY, 50, 'Severance');
  await refreshPlays(db);

  // Alice asked for Dune (and watched it) and Old Movie (and didn't).
  await db.query(`insert into request (work_id, user_id, status) values ($1, $3, 'available'), ($2, $3, 'available')`, [dune, old, aliceId]);

  const stats = async (h: object, q = '') => {
    const r = await app.inject({ method: 'GET', url: `/api/stats?tz=UTC${q}`, headers: h as Record<string, string> });
    assert.equal(r.statusCode, 200, `${r.statusCode} ${r.body}`);
    return r.json();
  };
  const s = await stats(admin);
  assert.deepEqual([s.totals.plays, s.totals.people, s.totals.titles, s.previous.plays], [5, 2, 2, 0]);
  assert.equal(s.totals.watchedMs, (150 + 4 * 50) * 60_000);
  assert.equal(s.totals.movieMs, 150 * 60_000);
  assert.ok(s.daily.length >= 30);
  assert.equal(s.daily.reduce((n: number, d: { plays: number }) => n + d.plays, 0), 5);
  assert.equal(s.heatmap.filter((c: { hour: number }) => c.hour === 10).reduce((n: number, c: { plays: number }) => n + c.plays, 0), 3, 'Dune, episode one and, a day later, episode four started at 10:00');
  assert.deepEqual(s.titles.map((t: { title: string; plays: number }) => [t.title, t.plays]), [['Severance', 4], ['Dune', 1]]);
  assert.deepEqual(s.titles[0].watchers.map((w: { name: string }) => w.name), ['owner']);
  assert.deepEqual(s.people.map((p: { name: string }) => p.name), ['owner', 'alice']);
  assert.deepEqual(s.players[0], { product: 'Plex for Apple TV', platform: 'tvOS', plays: 5, watchedMs: 350 * 60_000 });
  assert.equal(s.peak.streams, 2, 'Dune ran under the first two episodes');
  assert.deepEqual([s.binge.show, s.binge.name, s.binge.episodes], ['Severance', 'owner', 3]);
  assert.equal(s.streaks.longest, 2);
  assert.ok(s.calendar.length === 2);
  assert.deepEqual(s.firstWatch.titles, 2);

  const never = s.disk.filter((d: { bucket: string }) => d.bucket === 'never');
  assert.deepEqual(never.map((d: { kind: string; bytes: number }) => [d.kind, d.bytes]), [['movie', 50 * GB]]);
  assert.deepEqual(s.cleanup.neverWatched.map((t: { title: string }) => t.title), ['Old Movie']);
  assert.deepEqual(s.unwatchedRequests.items.map((r: { title: string }) => r.title), ['Old Movie']);
  assert.equal(s.library.composition.find((c: { kind: string }) => c.kind === 'movie').bytes, 60 * GB);
  assert.equal(s.library.growth.imports.at(-1).bytes, 12 * GB);

  assert.deepEqual(s.flow, { requested: 2, approved: 2, downloaded: 2, watched: 0 }, 'alice watched Dune before she asked for it');
  assert.deepEqual(s.taste, [], 'no title in common');
  assert.equal(s.hidden, false);

  // One person's profile.
  const one = await stats(admin, '&account=21');
  assert.equal(one.totals.plays, 1);
  assert.deepEqual([one.profile.name, one.profile.plays], ['alice', 1]);

  // Alice sees her own plays, no disk or clean-up lists; her own unwatched request.
  const a = await stats(alice);
  assert.deepEqual([a.totals.plays, a.disk, a.cleanup, a.unwatchedRequests.total], [1, null, null, 1]);
  assert.deepEqual(a.titles.map((t: { title: string }) => t.title), ['Dune']);
  assert.deepEqual([a.hidden, a.people, a.titles[0].watchers], [true, [], null], 'fewer than 3 people: no breakdown by person');

  // Taste: once the owner watches Dune too, they share it.
  await play('t1', '10', dune, 'movie', 'Dune', base + 2 * 3_600_000, 150);
  await refreshPlays(db);
  const t = (await stats(admin)).taste;
  assert.deepEqual(t.map((x: { a: string; b: string; shared: number; score: number }) => [x.a, x.b, x.shared, x.score]), [['owner', 'alice', 1, 0.5]]);

  // Snapshots: one row a day, however often it runs.
  await librarySnapshot(db);
  await librarySnapshot(db);
  const snap = (await db.query(`select titles, episodes, files, bytes::float8 as bytes, by_resolution from library_snapshot`)).rows;
  assert.deepEqual(snap, [{ titles: 3, episodes: 0, files: 3, bytes: 62 * GB, by_resolution: { '1080p': { files: 3, bytes: 62 * GB } } }]);
  assert.equal((await stats(admin)).library.growth.snapshots.length, 1);

  assert.equal((await app.inject({ method: 'GET', url: '/api/stats?from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z', headers: admin })).statusCode, 400);
});
