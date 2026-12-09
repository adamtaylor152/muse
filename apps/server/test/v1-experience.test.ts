import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';
import { refreshPlays } from '../src/plays.ts';
import { checkReleaseRadar, extractReleaseMilestones } from '../src/routes-acquire.ts';
import { isInSeason, syncSmartCollections } from '../src/smart-collections.ts';

const url = process.env.DATABASE_URL;
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function withDb(fn: (db: pg.Pool) => Promise<void>) {
  const schema = `v1exp_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const setup = new pg.Client({ connectionString: url });
  await setup.connect();
  await setup.query(`create schema ${schema}`);
  await setup.query(`set search_path to ${schema}, public`);
  await migrate(setup);
  await setup.end();
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    await fn(db);
  } finally {
    await db.end();
    const drop = new pg.Client({ connectionString: url });
    await drop.connect();
    await drop.query(`drop schema if exists ${schema} cascade`);
    await drop.end();
  }
}

test('Feature 1: Smart Collections rule evaluation, seasonal window wrap-around, and Plex + Jellyfin sync', { skip: !url && 'DATABASE_URL not set' }, async () => {
  assert.equal(isInSeason('11-25', '01-05', new Date('2026-12-10T12:00:00Z')), true);
  assert.equal(isInSeason('11-25', '01-05', new Date('2026-01-03T12:00:00Z')), true);
  assert.equal(isInSeason('11-25', '01-05', new Date('2026-06-15T12:00:00Z')), false);
  assert.equal(isInSeason('06-01', '08-31', new Date('2026-07-04T12:00:00Z')), true);
  assert.equal(isInSeason(null, null, new Date('2026-03-01T12:00:00Z')), true);

  const calls: { host: string; method: string; path: string }[] = [];
  const stubFetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    calls.push({ host: u.host, method: init?.method ?? 'GET', path: u.pathname + u.search });
    if (u.host === 'pms') {
      if (u.pathname === '/identity') return jsonRes({ MediaContainer: { machineIdentifier: 'm-1', version: '1.41' } });
      if (u.pathname === '/library/sections') return jsonRes({ MediaContainer: { Directory: [{ key: '1', type: 'movie', title: 'Movies' }] } });
      if (u.pathname === '/library/sections/1/collections') return jsonRes({ MediaContainer: { Metadata: [] } });
      if (u.pathname === '/library/collections' && init?.method === 'POST') return jsonRes({ MediaContainer: { Metadata: [{ ratingKey: 'pcol-1' }] } });
      if (u.pathname.startsWith('/hubs/sections/1/manage')) return new Response(null, { status: 200 });
      if (u.pathname === '/library/metadata/pcol-1' && init?.method === 'DELETE') return new Response(null, { status: 200 });
    }
    if (u.host === 'jf') {
      if (u.pathname === '/Items' && u.searchParams.get('IncludeItemTypes') === 'BoxSet') return jsonRes({ Items: [] });
      if (u.pathname === '/Collections' && init?.method === 'POST') return jsonRes({ Id: 'jfbox-1' });
      if (u.pathname === '/Items/jfbox-1' && init?.method === 'DELETE') return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  };

  await withDb(async (db) => {
    const app = buildApp({ db, fetch: stubFetch });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const cookie = setup.headers['set-cookie']!.toString().split(';')[0]!;

    const { rows: [plex] } = await db.query<{ id: string }>(`insert into media_server (kind, name, settings) values ('plex', 'Plex', '{"url":"http://pms","token":"t","machineId":"m-1"}') returning id`);
    const { rows: [jf] } = await db.query<{ id: string }>(`insert into media_server (kind, name, settings) values ('jellyfin', 'Jellyfin', '{"url":"http://jf","apiKey":"k"}') returning id`);

    const { rows: [m1] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Dune: Part Two', 2024, now()) returning id`);
    const { rows: [m2] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Old Comedy', 1995, now()) returning id`);
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '693134', $1), ('tmdb', 'movie', '100', $2)`, [m1!.id, m2!.id]);
    await db.query(`insert into source_record (provider, namespace, value, payload) values
      ('tmdb', 'movie', '693134', '{"vote_average":8.4,"genres":[{"name":"Sci-Fi"}]}'),
      ('tmdb', 'movie', '100', '{"vote_average":6.2,"genres":[{"name":"Comedy"}]}')`);
    await db.query(`insert into file (work_id, path, size, facts) values
      ($1, '/movies/dune.mkv', 50000000000, '{"resolution":"2160p","hdr":["DV","HDR10"]}'),
      ($2, '/movies/comedy.mkv', 4000000000, '{"resolution":"1080p","hdr":[]}')`, [m1!.id, m2!.id]);
    await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values
      ($1, 'pm1', '1', 'movie', 'Dune: Part Two', $3, 'matched'),
      ($2, 'jfm1', 'lib1', 'movie', 'Dune: Part Two', $3, 'matched')`, [plex!.id, jf!.id, m1!.id]);

    // Preview rules
    const prev = await app.inject({
      method: 'POST',
      url: '/api/smart-collections/preview',
      headers: { cookie },
      payload: { mediaType: 'movie', rules: { resolution: '2160p', hdr: 'DV', minRating: 8, genres: ['Sci-Fi'] } },
    });
    assert.equal(prev.statusCode, 200);
    assert.equal(prev.json().count, 1);
    assert.equal(prev.json().items[0].title, 'Dune: Part Two');

    // Create seasonal 4K DV collection (Dec 01 – Jan 15)
    const created = await app.inject({
      method: 'POST',
      url: '/api/smart-collections',
      headers: { cookie },
      payload: {
        name: 'Winter 4K Showcase',
        mediaType: 'movie',
        rules: { resolution: '2160p', hdr: 'DV' },
        seasonStart: '12-01',
        seasonEnd: '01-15',
        pinToHome: true,
        syncServers: true,
      },
    });
    assert.equal(created.statusCode, 201);

    // Sync in-season (Dec 10) → creates & promotes on Plex + creates BoxSet on Jellyfin
    const inRes = await syncSmartCollections(db, stubFetch, new Date('2026-12-10T12:00:00Z'));
    assert.equal(inRes.synced, 2);
    assert.ok(calls.some((c) => c.host === 'pms' && c.method === 'POST' && c.path.startsWith('/library/collections')));
    assert.ok(calls.some((c) => c.host === 'pms' && c.path.startsWith('/hubs/sections/1/manage')));
    assert.ok(calls.some((c) => c.host === 'jf' && c.method === 'POST' && c.path.startsWith('/Collections')));

    // Sync out-of-season (July 10) → removes from BOTH Plex and Jellyfin
    const outRes = await syncSmartCollections(db, stubFetch, new Date('2026-07-10T12:00:00Z'));
    assert.equal(outRes.removed, 1);
    assert.ok(calls.some((c) => c.host === 'pms' && c.method === 'DELETE' && c.path === '/library/metadata/pcol-1'));
    assert.ok(calls.some((c) => c.host === 'jf' && c.method === 'DELETE' && c.path === '/Items/jfbox-1'));
    await app.close();
  });
});

test('Feature 2: Muse Wrapped (personal & household) and Picked for you recommendations', { skip: !url && 'DATABASE_URL not set' }, async () => {
  await withDb(async (db) => {
    const app = buildApp({ db });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const cookie = setup.headers['set-cookie']!.toString().split(';')[0]!;
    const { rows: [owner] } = await db.query<{ id: string }>(`update app_user set plex_id = '9001' where username = 'owner' returning id`);
    await db.query(`insert into app_user (username, roles, plex_id, share_activity) values ('sam', '{request}', '9002', true)`);
    const { rows: [srv] } = await db.query<{ id: string }>(`insert into media_server (kind, name, settings) values ('plex', 'Plex', '{"url":"http://pms","token":"t"}') returning id`);

    // 3 Sci-Fi / Thriller movies: 1 watched + rated 9, 1 unwatched Sci-Fi (should rank #1!), 1 unwatched Romance (lower)
    const { rows: [w1] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Arrival', 2016, now()) returning id`);
    const { rows: [w2] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Ex Machina', 2014, now()) returning id`);
    const { rows: [w3] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'RomCom', 2015, now()) returning id`);
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '329865', $1), ('tmdb', 'movie', '264660', $2), ('tmdb', 'movie', '999', $3)`, [w1!.id, w2!.id, w3!.id]);
    await db.query(`insert into source_record (provider, namespace, value, payload) values
      ('tmdb', 'movie', '329865', '{"vote_average":7.6,"genres":[{"name":"Sci-Fi"},{"name":"Drama"}]}'),
      ('tmdb', 'movie', '264660', '{"vote_average":7.7,"genres":[{"name":"Sci-Fi"},{"name":"Drama"}]}'),
      ('tmdb', 'movie', '999', '{"vote_average":7.8,"genres":[{"name":"Romance"}]}')`);
    await db.query(`insert into file (work_id, path, size) values ($1, '/a.mkv', 10), ($2, '/b.mkv', 10), ($3, '/c.mkv', 10)`, [w1!.id, w2!.id, w3!.id]);
    await db.query(`insert into user_rating (user_id, work_id, rating) values ($1, $2, 9)`, [owner!.id, w1!.id]);

    const year = new Date().getUTCFullYear();
    const start = new Date(Date.UTC(year, 2, 10, 20, 0, 0));
    const end = new Date(Date.UTC(year, 2, 10, 22, 0, 0));
    await db.query(
      `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, album_title, work_id, state, position_ms, duration_ms, decision, at) values
         ($1, 's1', 'k1', '9001', 'owner', 'movie', 'Arrival', null, null, $2, 'playing', 0, 7200000, 'direct play', $3),
         ($1, 's1', 'k1', '9001', 'owner', 'movie', 'Arrival', null, null, $2, 'stopped', 7200000, 7200000, 'direct play', $4),
         ($1, 's2', 'k1', '9002', 'sam',   'movie', 'Arrival', null, null, $2, 'playing', 0, 7200000, 'transcode', $3),
         ($1, 's2', 'k1', '9002', 'sam',   'movie', 'Arrival', null, null, $2, 'stopped', 7200000, 7200000, 'transcode', $4),
         ($1, 's3', 'tr1','9001', 'owner', 'track', 'Weird Fishes', 'Radiohead', 'In Rainbows', null, 'playing', 0, 300000, 'direct play', $3),
         ($1, 's3', 'tr1','9001', 'owner', 'track', 'Weird Fishes', 'Radiohead', 'In Rainbows', null, 'stopped', 300000, 300000, 'direct play', $4)`,
      [srv!.id, w1!.id, start, end],
    );
    await refreshPlays(db);

    // Personal Wrapped
    const pWrap = await app.inject({ method: 'GET', url: `/api/stats/wrapped?year=${year}&account=9001`, headers: { cookie } });
    assert.equal(pWrap.statusCode, 200);
    const pw = pWrap.json();
    assert.equal(pw.scope, 'user');
    assert.equal(pw.directPlayPct, 100);
    assert.equal(pw.topMovies[0].title, 'Arrival');
    assert.equal(pw.topArtists[0].artist, 'Radiohead');
    assert.equal(pw.topGenres[0].genre, 'Drama' === pw.topGenres[0].genre ? 'Drama' : 'Sci-Fi');
    assert.equal(pw.tasteTwin.name, 'sam');

    // Household Wrapped
    const hWrap = await app.inject({ method: 'GET', url: `/api/stats/wrapped?year=${year}`, headers: { cookie } });
    assert.equal(hWrap.statusCode, 200);
    assert.equal(hWrap.json().scope, 'household');
    assert.equal(hWrap.json().topWatchers.length, 2);

    // Personalized Picked for you: excludes watched Arrival, ranks Ex Machina ahead of RomCom!
    const rec = await app.inject({ method: 'GET', url: '/api/me/recommended', headers: { cookie } });
    assert.equal(rec.statusCode, 200);
    const recs = rec.json() as { title: string; reason: string }[];
    assert.equal(recs.length, 2);
    assert.equal(recs[0]!.title, 'Ex Machina');
    assert.ok(recs[0]!.reason.includes('Sci-Fi') || recs[0]!.reason.includes('Drama'));
    await app.close();
  });
});

test('Feature 3: Bulk library operations and Quality Audit dashboard', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-audit-'));
  try {
    const uhdPath = join(dir, 'Dune.2160p.mkv');
    await writeFile(uhdPath, 'fake');

    await withDb(async (db) => {
      const app = buildApp({ db });
      const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
      const cookie = setup.headers['set-cookie']!.toString().split(';')[0]!;

      const { rows: [t1] } = await db.query<{ id: string }>(`insert into quality_target (name, config) values ('4K Remux', '{}') returning id`);
      const { rows: [rf] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ('/movies-4k', 'movie') returning id`);
      const { rows: [sc] } = await db.query<{ id: string }>(`insert into smart_collection (name, media_type) values ('Favorites', 'movie') returning id`);
      const { rows: [w1] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Dune', 2021, now(), true) returning id`);
      const { rows: [w2] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Mystery Film', 2020, now(), true) returning id`);
      await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '438631', $1)`, [w1!.id]);
      await db.query(`insert into file (work_id, path, size, facts) values ($1, $2, 50000, '{"resolution":"2160p"}'), ($1, '/dup.mkv', 10000, '{"resolution":"720p"}')`, [w1!.id, uhdPath]);

      // Bulk actions: unmonitor, set-target, set-root, keep, add-collection
      assert.equal((await app.inject({ method: 'POST', url: '/api/works/bulk', headers: { cookie }, payload: { workIds: [w1!.id, w2!.id], action: 'unmonitor' } })).json().updated, 2);
      assert.equal((await app.inject({ method: 'POST', url: '/api/works/bulk', headers: { cookie }, payload: { workIds: [w1!.id], action: 'set-target', targetId: t1!.id } })).json().updated, 1);
      assert.equal((await app.inject({ method: 'POST', url: '/api/works/bulk', headers: { cookie }, payload: { workIds: [w1!.id], action: 'set-root', rootFolderId: rf!.id } })).json().updated, 1);
      assert.equal((await app.inject({ method: 'POST', url: '/api/works/bulk', headers: { cookie }, payload: { workIds: [w1!.id], action: 'keep' } })).json().updated, 1);
      assert.equal((await app.inject({ method: 'POST', url: '/api/works/bulk', headers: { cookie }, payload: { workIds: [w1!.id], action: 'add-collection', collectionId: sc!.id } })).json().updated, 1);

      const { rows: [chk] } = await db.query<{ monitored: boolean; target_id: string; root_folder_id: string }>(`select monitored, target_id, root_folder_id from work where id = $1`, [w1!.id]);
      assert.equal(chk!.monitored, false);
      assert.equal(chk!.target_id, t1!.id);
      assert.equal(chk!.root_folder_id, rf!.id);
      const { rows: [ri] } = await db.query<{ status: string }>(`select status from retention_item where work_id = $1`, [w1!.id]);
      assert.equal(ri!.status, 'kept');

      // Audit dashboard catches: 4K file missing .en.srt, duplicate file on Dune, unidentified Mystery Film
      const audit = await app.inject({ method: 'GET', url: '/api/audit', headers: { cookie } });
      assert.equal(audit.statusCode, 200);
      const a = audit.json();
      assert.equal(a.summary.missingSrt4k, 1);
      assert.equal(a.summary.duplicates, 1);
      assert.equal(a.summary.totalReclaimableBytes, 10000);
      assert.equal(a.summary.unidentified, 1);
      await app.close();
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Feature 4: Release Radar milestones, per-user watchlist calendar, and digital release alerts', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const today = new Date().toISOString().slice(0, 10);
  const inTenDays = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  const inThirtyDays = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

  const milestones = extractReleaseMilestones({
    release_date: today,
    release_dates: {
      results: [{
        iso_3166_1: 'US',
        release_dates: [
          { type: 3, release_date: `${today}T00:00:00.000Z` },
          { type: 4, release_date: `${inTenDays}T00:00:00.000Z` },
          { type: 5, release_date: `${inThirtyDays}T00:00:00.000Z` },
        ],
      }],
    },
  });
  assert.deepEqual(milestones, { theatrical: today, digital: inTenDays, physical: inThirtyDays });

  await withDb(async (db) => {
    const app = buildApp({ db });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const cookie = setup.headers['set-cookie']!.toString().split(';')[0]!;
    const { rows: [owner] } = await db.query<{ id: string }>(`select id from app_user where username = 'owner'`);
    const keyRes = await app.inject({ method: 'POST', url: '/api/me/api-key', headers: { cookie } });
    const apiKey = keyRes.json().apiKey as string;

    // Movie 1: in library & watchlisted, Digital drops TODAY
    const { rows: [m1] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Digital Drop', 2026, now()) returning id`);
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '70001', $1)`, [m1!.id]);
    await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '70001', $1)`, [JSON.stringify({
      release_date: today,
      release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, release_date: `${today}T00:00:00Z` }, { type: 4, release_date: `${today}T00:00:00Z` }] }] },
    })]);
    await db.query(`insert into watchlist_item (user_id, type, tmdb_id, title, year) values ($1, 'movie', 70001, 'Digital Drop', 2026)`, [owner!.id]);

    // Movie 2: in library, NOT watchlisted
    const { rows: [m2] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Other Movie', 2026, now()) returning id`);
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '70002', $1)`, [m2!.id]);
    await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '70002', $1)`, [JSON.stringify({ release_date: inTenDays })]);

    // Release radar returns both; mine=true returns only watchlisted movie!
    const allRadar = await app.inject({ method: 'GET', url: '/api/release-radar', headers: { cookie } });
    assert.equal(allRadar.statusCode, 200);
    assert.equal(allRadar.json().length, 2);

    const myRadar = await app.inject({ method: 'GET', url: '/api/release-radar?mine=true', headers: { cookie } });
    assert.equal(myRadar.json().length, 1);
    assert.equal(myRadar.json()[0].title, 'Digital Drop');
    assert.equal(myRadar.json()[0].digital, today);

    // Personal iCal feed (?mine=true) includes only Digital Drop, not Other Movie!
    const ics = await app.inject({ method: 'GET', url: `/api/calendar.ics?key=${apiKey}&mine=true` });
    assert.equal(ics.statusCode, 200);
    assert.ok(ics.body.includes('SUMMARY:Digital Drop'));
    assert.ok(!ics.body.includes('SUMMARY:Other Movie'));

    // Release Radar alert job fires once and deduplicates on second pass
    const run1 = await checkReleaseRadar(db);
    assert.equal(run1.alerted, 1);
    const run2 = await checkReleaseRadar(db);
    assert.equal(run2.alerted, 0);
    await app.close();
  });
});
