import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { retryOnDeadlock, syncMediaServers } from '../src/routes-mediaserver.ts';
import { skip, testDb, url } from './db.ts';

// A fake Plex: Movies (one matchable, one not) and TV (one matchable show with three episodes, one unknown show).
const library = {
  movies: [
    { ratingKey: '10', type: 'movie', title: 'Dune', year: 2021, duration: 9_360_000, Guid: [{ id: 'tmdb://438631' }], Media: [{ Part: [{ file: '/data/movies/Dune (2021)/Dune.mkv' }] }] },
    { ratingKey: '11', type: 'movie', title: 'Home Video', Guid: [] },
  ],
  shows: [
    { ratingKey: '20', type: 'show', title: 'Severance', Guid: [{ id: 'tvdb://371980' }] },
    { ratingKey: '21', type: 'show', title: 'Local News', Guid: [] },
  ],
  episodes: [
    { ratingKey: '201', type: 'episode', title: 'Good News About Hell', grandparentRatingKey: '20', parentIndex: 1, index: 1 },
    { ratingKey: '202', type: 'episode', title: 'Half Loop', grandparentRatingKey: '20', parentIndex: 1, index: 2 },
    { ratingKey: '209', type: 'episode', title: 'Special', grandparentRatingKey: '20', parentIndex: 0, index: 1 },
    { ratingKey: '211', type: 'episode', title: 'Monday', grandparentRatingKey: '21', parentIndex: 1, index: 1 },
  ],
};
const sectionUpdated = { '1': 100, '2': 200 };
let listings = 0;
const fakePlex = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  if (u.pathname === '/library/sections') {
    return Response.json({ MediaContainer: { Directory: [
      { key: '1', title: 'Movies', type: 'movie', updatedAt: sectionUpdated['1'], Location: [{ path: '/data/movies' }] },
      { key: '2', title: 'TV', type: 'show', updatedAt: sectionUpdated['2'], Location: [{ path: '/data/tv' }] },
    ] } });
  }
  const all = /^\/library\/sections\/(\d)\/all$/.exec(u.pathname)?.[1];
  if (all) {
    listings++;
    const list = all === '1' ? library.movies : u.searchParams.get('type') === '4' ? library.episodes : library.shows;
    return Response.json({ MediaContainer: { totalSize: list.length, size: list.length, Metadata: list } });
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let serverId: string;
let severanceId: string;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('mediaitems'));
  app = buildApp({ db, fetch: fakePlex });
  serverId = (await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{"url":"http://plex:32400","token":"t"}') returning id`)).rows[0].id;
  const dune = (await db.query(`insert into work (kind, title, year, added_at) values ('movie', 'Dune', 2021, now()) returning id`)).rows[0].id;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '438631', $1)`, [dune]);
  severanceId = (await db.query(`insert into work (kind, title, year, added_at) values ('series', 'Severance', 2022, now()) returning id`)).rows[0].id;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tvdb', 'series', '371980', $1)`, [severanceId]);
  for (const ep of [1, 2]) await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', $2, $3)`, [severanceId, `E${ep}`, { aired: { season: 1, episode: ep } }]);
  await db.query(`insert into work (kind, title, year, added_at) values ('series', 'Local News at Ten', 2020, now())`);
});
after(async () => { if (url) { await app.close(); await drop(); } });

const items = async () => (await db.query(`select key, type, match, work_id is not null as work, unit_id is not null as unit from media_item order by key`)).rows;

test('every item on the server is kept, matched or not; episodes follow their show; hand matches survive', { skip }, async () => {
  await syncMediaServers(db, { fetch: fakePlex });
  assert.deepEqual(await items(), [
    { key: '10', type: 'movie', match: 'matched', work: true, unit: false },
    { key: '11', type: 'movie', match: 'unmatched', work: false, unit: false },
    { key: '20', type: 'show', match: 'matched', work: true, unit: false },
    { key: '201', type: 'episode', match: 'matched', work: true, unit: true },
    { key: '202', type: 'episode', match: 'matched', work: true, unit: true },
    { key: '209', type: 'episode', match: 'unmatched', work: true, unit: false },
    { key: '21', type: 'show', match: 'unmatched', work: false, unit: false },
    { key: '211', type: 'episode', match: 'unmatched', work: false, unit: false },
  ]);
  const dune = (await db.query(`select files, duration_ms from media_item where key = '10'`)).rows[0];
  assert.deepEqual(dune, { files: ['/data/movies/Dune (2021)/Dune.mkv'], duration_ms: 9_360_000 });
  assert.match((await db.query(`select title from attention where kind = 'media-server-unmatched'`)).rows[0].title, /^2 titles on Home/);

  const unmatched = (await app.inject({ method: 'GET', url: `/api/media-servers/${serverId}/unmatched` })).json();
  assert.deepEqual(unmatched.map((u: { title: string }) => u.title), ['Home Video', 'Local News']);

  // Match the show by hand: its episodes follow (none of them have a library episode here, so the show is all that moves).
  const news = (await db.query(`select id from work where title = 'Local News at Ten'`)).rows[0].id;
  const dune2 = (await db.query(`select id from work where title = 'Dune'`)).rows[0].id;
  assert.equal((await app.inject({ method: 'POST', url: `/api/media-servers/${serverId}/items/21`, payload: { workId: dune2 } })).statusCode, 400, 'a show needs a show');
  assert.equal((await app.inject({ method: 'POST', url: `/api/media-servers/${serverId}/items/21`, payload: { workId: news } })).statusCode, 200);
  assert.equal((await db.query(`select work_id from media_item where key = '211'`)).rows[0].work_id, news);
  assert.equal((await app.inject({ method: 'POST', url: `/api/media-servers/${serverId}/items/11`, payload: { ignore: true } })).statusCode, 200);
  assert.deepEqual((await app.inject({ method: 'GET', url: `/api/media-servers/${serverId}/unmatched` })).json(), []);
  assert.equal((await app.inject({ method: 'GET', url: `/api/media-servers/${serverId}/unmatched?ignored=1` })).json()[0].title, 'Home Video');

  // A full sync keeps both decisions and clears the note.
  await syncMediaServers(db, { fetch: fakePlex });
  assert.deepEqual((await db.query(`select key, match from media_item where key in ('11', '21') order by key`)).rows, [{ key: '11', match: 'ignored' }, { key: '21', match: 'manual' }]);
  assert.equal((await db.query(`select count(*)::int as n from attention where kind = 'media-server-unmatched' and resolved_at is null`)).rows[0].n, 0);

  // Quick sync: nothing changed, nothing listed. Then TV changes and an episode is gone.
  listings = 0;
  await syncMediaServers(db, { quick: true, fetch: fakePlex });
  assert.equal(listings, 0);
  library.episodes = library.episodes.filter((e) => e.ratingKey !== '209');
  sectionUpdated['2'] = 201;
  await syncMediaServers(db, { quick: true, fetch: fakePlex });
  assert.equal(listings, 2, 'only the TV library: shows and episodes');
  assert.equal((await db.query(`select count(*)::int as n from media_item where key = '209'`)).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int as n from media_item where key = '10'`)).rows[0].n, 1, 'movies weren’t read, so they stay');
});

test('adding everything from the server: films sharing one folder each come in, only the first keeps the folder', { skip }, async () => {
  const flat = (key: string, title: string, tmdb: string) => ({ ratingKey: key, type: 'movie', title, year: 2020, duration: 6_000_000, Guid: [{ id: `tmdb://${tmdb}` }], Media: [{ Part: [{ file: `/data/flat/${title}.mkv` }] }] });
  library.movies.push(flat('12', 'Tenet', '577922'), flat('13', 'Soul', '508442'));
  sectionUpdated['1'] = 101;
  await syncMediaServers(db, { importMissing: true, fetch: fakePlex });
  const rows = (await db.query(`select title, path from work where title in ('Tenet', 'Soul') order by title`)).rows;
  assert.equal(rows.length, 2, 'both added; the sync did not stop at the second');
  assert.deepEqual(rows.map((r) => r.path).sort(), ['/data/flat', null].sort());
});

test('titles added from the server are not wanted; the server says how many are still outside the library', { skip }, async () => {
  const added = (await db.query(`select title, monitored from work where title in ('Tenet', 'Soul') order by title`)).rows;
  assert.deepEqual(added, [{ title: 'Soul', monitored: false }, { title: 'Tenet', monitored: false }], 'nothing downloads for them');
  const page = (await app.inject({ method: 'GET', url: '/api/library/page?type=movie&status=skipped' })).json();
  assert.deepEqual(page.items.filter((i: { title: string }) => i.title !== 'Dune').map((i: { title: string; status: string }) => [i.title, i.status]).sort(), [['Soul', 'skipped'], ['Tenet', 'skipped']]);
  const wanted = (await app.inject({ method: 'GET', url: '/api/library/page?type=movie&status=wanted' })).json();
  assert.ok(!wanted.items.some((i: { title: string }) => ['Soul', 'Tenet'].includes(i.title)), 'not wanted is not wanted');

  const [server] = (await app.inject({ method: 'GET', url: '/api/media-servers' })).json();
  assert.deepEqual(server.unmatched, { movie: 0, show: 0 }, 'Home Video is ignored and Local News matched by hand earlier');
  await db.query(`update media_item set match = 'unmatched' where key in ('11', '21')`);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/media-servers' })).json()[0].unmatched, { movie: 1, show: 1 });

  // Asking to add them while a plain sync waits: both stay queued.
  await db.query(`delete from job`);
  await app.inject({ method: 'POST', url: '/api/media-servers/sync', payload: {} });
  await app.inject({ method: 'POST', url: '/api/media-servers/sync', payload: { importMissing: true } });
  assert.deepEqual((await db.query(`select payload->>'importMissing' as add from job where kind = 'media-sync' order by id`)).rows.map((r) => r.add), ['false', 'true']);
});

test('concurrent syncMediaServers calls for the same server serialize cleanly without deadlocking', { skip }, async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const slowPlex = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname === '/library/sections') {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 35));
      inFlight--;
    }
    return fakePlex(input, init);
  }) as typeof fetch;

  sectionUpdated['1'] = 102;
  sectionUpdated['2'] = 202;
  await Promise.all([
    syncMediaServers(db, { fetch: slowPlex }),
    syncMediaServers(db, { quick: true, serverId, fetch: slowPlex }),
    syncMediaServers(db, { quick: true, fetch: slowPlex }),
  ]);
  assert.equal(maxInFlight, 1, 'per-server sync lock prevents overlapping syncs on the same server');
});

test('retryOnDeadlock retries PostgreSQL 40P01 errors and rethrows other errors', async () => {
  let attempts = 0;
  const ok = await retryOnDeadlock(async () => {
    attempts++;
    if (attempts < 3) {
      const err = Object.assign(new Error('deadlock detected'), { code: '40P01' });
      throw err;
    }
    return 'recovered';
  });
  assert.equal(ok, 'recovered');
  assert.equal(attempts, 3);

  let nonDeadlockAttempts = 0;
  await assert.rejects(
    retryOnDeadlock(async () => {
      nonDeadlockAttempts++;
      throw Object.assign(new Error('unique violation'), { code: '23505' });
    }),
    /unique violation/,
  );
  assert.equal(nonDeadlockAttempts, 1);
});
