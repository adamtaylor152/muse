import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { processNextImportQueueItem, recoverStuckImportQueue } from '../src/import-queue.ts';
import { applyTautulli, applyWorkBatch } from '../src/routes-import.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('importqueue')); });
after(async () => { if (url) await drop(); });

function makeMockArrFetch(opts: { failSonarr?: boolean; notFoundSeriesId?: number; episodeFilesPerSeries?: number } = {}) {
  const calls: string[] = [];
  const epCount = opts.episodeFilesPerSeries ?? 3;
  const fetchImpl = (async (input: string | URL) => {
    const u = new URL(String(input));
    const host = u.hostname;
    const path = u.pathname.replace(/^\/api\/v[13]\//, '') + u.search;
    calls.push(`${host}:${path}`);

    if (host === 'sonarr') {
      if (opts.failSonarr && path.startsWith('episodefile')) {
        return new Response('Sonarr temporary error', { status: 503 });
      }
      if (opts.notFoundSeriesId !== undefined && path === `episodefile?seriesId=${opts.notFoundSeriesId}`) {
        return new Response('Not found', { status: 404 });
      }
      if (path === 'system/status') return Response.json({ appName: 'Sonarr', instanceName: 'Sonarr Main', version: '4.0.14' });
      if (path === 'rootfolder') return Response.json([{ path: '/tv', freeSpace: 500_000_000_000 }]);
      if (path === 'series') {
        return Response.json([
          {
            id: 10,
            title: 'The Expanse',
            year: 2015,
            tvdbId: 280619,
            tmdbId: 63639,
            monitored: true,
            path: '/tv/The Expanse',
            rootFolderPath: '/tv',
            seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeFileCount: epCount, episodeCount: epCount + 5 } }],
            statistics: { seasonCount: 1, episodeFileCount: epCount, totalEpisodeCount: epCount + 5 },
          },
          {
            id: 20,
            title: 'Andor',
            year: 2022,
            tvdbId: 393199,
            tmdbId: 83867,
            monitored: true,
            path: '/tv/Andor',
            rootFolderPath: '/tv',
            seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeFileCount: epCount, episodeCount: epCount + 5 } }],
            statistics: { seasonCount: 1, episodeFileCount: epCount, totalEpisodeCount: epCount + 5 },
          },
        ]);
      }
      if (path.startsWith('episodefile?seriesId=')) {
        const sid = Number(u.searchParams.get('seriesId'));
        const prefix = sid === 10 ? '/tv/The Expanse' : '/tv/Andor';
        const files = Array.from({ length: epCount }, (_, i) => ({
          path: `${prefix}/Season 01/Show - S01E${String(i + 1).padStart(3, '0')}.mkv`,
          size: 1_500_000_000,
          sceneName: `Show.S01E${String(i + 1).padStart(3, '0')}.1080p.WEB-DL`,
        }));
        return Response.json(files);
      }
      if (path.startsWith('importlistexclusion/paged')) return Response.json({ page: 1, pageSize: 250, totalRecords: 0, records: [] });
      return Response.json([]);
    }

    if (host === 'radarr') {
      if (path === 'system/status') return Response.json({ appName: 'Radarr', instanceName: 'Radarr 4K', version: '5.10.0' });
      if (path === 'rootfolder') return Response.json([{ path: '/movies', freeSpace: 900_000_000_000 }]);
      if (path === 'movie') {
        return Response.json([
          {
            id: 1,
            title: 'Dune',
            year: 2021,
            tmdbId: 438631,
            monitored: true,
            path: '/movies/Dune (2021)',
            rootFolderPath: '/movies',
            hasFile: true,
            movieFile: { path: '/movies/Dune (2021)/Dune (2021).mkv', size: 25_000_000_000 },
          },
          {
            id: 2,
            title: 'Arrival',
            year: 2016,
            tmdbId: 329865,
            monitored: true,
            path: '/movies/Arrival (2016)',
            rootFolderPath: '/movies',
            hasFile: true,
            movieFile: { path: '/movies/Arrival (2016)/Arrival (2016).mkv', size: 12_000_000_000 },
          },
        ]);
      }
      if (path.startsWith('exclusions/paged')) return Response.json({ page: 1, pageSize: 250, totalRecords: 0, records: [] });
      return Response.json([]);
    }

    return new Response('Not found', { status: 404 });
  }) as unknown as typeof fetch;

  return { fetch: fetchImpl, calls };
}

test('fast probe, batch enqueue, reorder, sequential execution (with 600+ files chunking), and secret redaction', { skip }, async () => {
  const mock = makeMockArrFetch({ episodeFilesPerSeries: 550 }); // 1,100 episode files across 2 shows (> FILE_INSERT_CHUNK)
  const app = buildApp({ db, fetch: mock.fetch });

  // 1. Fast probe Sonarr & Radarr without querying episodefile/moviefile
  const probeSonarrRes = await app.inject({
    method: 'POST',
    url: '/api/import/probe',
    payload: { app: 'sonarr', url: 'http://sonarr:8989', apiKey: 'super-secret-sonarr-key' },
  });
  assert.equal(probeSonarrRes.statusCode, 200, probeSonarrRes.body);
  const sp = probeSonarrRes.json();
  assert.equal(sp.ok, true);
  assert.equal(sp.label, 'Sonarr Main');
  assert.equal(sp.counts.series, 2);
  assert.equal(sp.counts.files, 1100);
  assert.equal(sp.counts.episodes, 1110);
  assert.ok(!mock.calls.some((c) => c.includes('episodefile')), 'probe must never query episodefile');

  // Reject embedded URL credentials cleanly
  const badUrlRes = await app.inject({
    method: 'POST',
    url: '/api/import/probe',
    payload: { app: 'sonarr', url: 'http://admin:hunter2@sonarr:8989', apiKey: 'key' },
  });
  assert.equal(badUrlRes.statusCode, 400);
  assert.ok(!badUrlRes.body.includes('hunter2'));

  const probeRadarrRes = await app.inject({
    method: 'POST',
    url: '/api/import/probe',
    payload: { app: 'radarr', url: 'http://radarr:7878', apiKey: 'super-secret-radarr-key' },
  });
  assert.equal(probeRadarrRes.statusCode, 200, probeRadarrRes.body);
  const rp = probeRadarrRes.json();
  assert.equal(rp.label, 'Radarr 4K');
  assert.equal(rp.counts.movies, 2);

  // 2. Batch enqueue both services in one wizard action
  const enqueueRes = await app.inject({
    method: 'POST',
    url: '/api/import/queue',
    payload: {
      items: [
        { app: 'sonarr', label: sp.label, url: 'http://sonarr:8989', apiKey: 'super-secret-sonarr-key', keepSyncing: true, estimatedCounts: sp.counts },
        { app: 'radarr', label: rp.label, url: 'http://radarr:7878', apiKey: 'super-secret-radarr-key', keepSyncing: false, estimatedCounts: rp.counts },
      ],
    },
  });
  assert.equal(enqueueRes.statusCode, 201, enqueueRes.body);
  const { added, queue } = enqueueRes.json();
  assert.equal(added.length, 2);
  assert.equal(queue.summary.queued, 2);
  assert.ok(!enqueueRes.body.includes('super-secret-sonarr-key'), 'API key must never appear in response');
  assert.ok(!enqueueRes.body.includes('super-secret-radarr-key'), 'API key must never appear in response');

  // Duplicate active service rejected with 409
  const dupRes = await app.inject({
    method: 'POST',
    url: '/api/import/queue',
    payload: { app: 'sonarr', url: 'http://sonarr:8989/', apiKey: 'super-secret-sonarr-key' },
  });
  assert.equal(dupRes.statusCode, 409);

  // Verify credentials are sealed in Postgres
  const rawDb = await db.query<{ raw: string }>(`select source_config::text as raw from import_queue`);
  for (const r of rawDb.rows) {
    assert.ok(!r.raw.includes('super-secret-sonarr-key'), 'API key must be encrypted in Postgres');
    assert.ok(!r.raw.includes('super-secret-radarr-key'), 'API key must be encrypted in Postgres');
  }

  // 3. Reorder: move Radarr ahead of Sonarr
  const reorderRes = await app.inject({
    method: 'POST',
    url: '/api/import/queue/reorder',
    payload: { ids: [added[1].id, added[0].id] },
  });
  assert.equal(reorderRes.statusCode, 200);
  assert.equal(reorderRes.json().items[0].app, 'radarr');
  assert.equal(reorderRes.json().items[1].app, 'sonarr');

  // 4. Process strictly one service at a time: first Radarr
  assert.equal(await processNextImportQueueItem(db, mock.fetch), true);
  let snap = (await app.inject({ url: '/api/import/queue' })).json();
  assert.equal(snap.items[0].status, 'completed');
  assert.equal(snap.items[0].app, 'radarr');
  assert.equal(snap.items[0].progress.worksCreated, 2);
  assert.equal(snap.items[1].status, 'queued', 'Sonarr waits until Radarr completes');
  assert.equal(snap.celebration, null, 'No celebration while items remain queued');
  assert.deepEqual(snap.connectedServers, { plex: 0, jellyfin: 0, emby: 0, subsonic: 0 });

  // 5. Process second service: Sonarr (1,100 episode files across 2 shows)
  assert.equal(await processNextImportQueueItem(db, mock.fetch), true);
  snap = (await app.inject({ url: '/api/import/queue' })).json();
  assert.equal(snap.items[1].status, 'completed');
  assert.equal(snap.items[1].progress.worksCreated, 2);
  assert.equal(snap.items[1].progress.processedFiles, 1100);
  assert.equal(snap.summary.pct, 100);

  // Celebration payload recorded automatically once all queued services complete
  assert.ok(snap.celebration, 'Celebration should be recorded when last item finishes');
  assert.equal(snap.celebration.dismissedAt, null);
  assert.equal(snap.celebration.totals.services, 2);
  assert.equal(snap.celebration.totals.movies, 2);
  assert.equal(snap.celebration.totals.series, 2);
  assert.equal(snap.celebration.totals.files, 1102);
  assert.ok(snap.celebration.totals.totalSizeBytes > 0);
  assert.equal(snap.celebration.services.length, 2);

  // GET /api/import/celebration returns the same undismissed summary
  const celRes = await app.inject({ url: '/api/import/celebration' });
  assert.equal(celRes.statusCode, 200);
  assert.equal(celRes.json().celebration.id, snap.celebration.id);

  // Dismissing persists and clears the celebration until a future import completes
  const dismissRes = await app.inject({
    method: 'POST',
    url: '/api/import/celebration/dismiss',
    payload: { id: snap.celebration.id },
  });
  assert.equal(dismissRes.statusCode, 200);
  assert.equal(dismissRes.json().ok, true);
  assert.equal(dismissRes.json().queue.celebration, null);
  assert.equal((await app.inject({ url: '/api/import/celebration' })).json().celebration, null);

  // Removing a single completed history row must NOT re-trigger a dismissed celebration
  const delOne = await app.inject({ method: 'DELETE', url: `/api/import/queue/${snap.items[0].id}` });
  assert.equal(delOne.statusCode, 200);
  assert.equal(delOne.json().celebration, null);

  // Verify database contents and side-by-side sync registration (Sonarr yes, Radarr no)
  const fileCount = (await db.query<{ n: number }>(`select count(*)::int as n from file`)).rows[0]!.n;
  assert.equal(fileCount, 1102);
  const syncSources = (await app.inject({ url: '/api/import/sync' })).json();
  assert.equal(syncSources.length, 1);
  assert.equal(syncSources[0].app, 'sonarr');

  // Idle queue returns false
  assert.equal(await processNextImportQueueItem(db, mock.fetch), false);

  // Clear finished items
  const cleared = await app.inject({ method: 'DELETE', url: '/api/import/queue/completed' });
  assert.equal(cleared.statusCode, 200);
  assert.equal(cleared.json().items.length, 0);

  await app.close();
});

test('failure isolation, retry, pause/resume, cancel, and crash recovery', { skip }, async () => {
  const failingMock = makeMockArrFetch({ failSonarr: true });
  const healthyMock = makeMockArrFetch({ failSonarr: false });
  const app = buildApp({ db, fetch: failingMock.fetch });

  // Enqueue Sonarr (will fail) followed by Radarr (must still succeed)
  const enq = await app.inject({
    method: 'POST',
    url: '/api/import/queue',
    payload: {
      items: [
        { app: 'sonarr', label: 'Sonarr Flaky', url: 'http://sonarr:8989', apiKey: 'key-1', keepSyncing: false },
        { app: 'radarr', label: 'Radarr Good', url: 'http://radarr:7878', apiKey: 'key-2', keepSyncing: false },
      ],
    },
  });
  assert.equal(enq.statusCode, 201);
  const [sonarrItem, radarrItem] = enq.json().added;

  // Global pause blocks processing
  await app.inject({ method: 'POST', url: '/api/import/queue/pause' });
  assert.equal(await processNextImportQueueItem(db, failingMock.fetch), false);
  await app.inject({ method: 'POST', url: '/api/import/queue/resume' });

  // Item 1 (Sonarr) fails without leaking key
  assert.equal(await processNextImportQueueItem(db, failingMock.fetch), true);
  let snap = (await app.inject({ url: '/api/import/queue' })).json();
  assert.equal(snap.items.find((x: { id: string }) => x.id === sonarrItem.id).status, 'failed');
  assert.ok(!snap.items.find((x: { id: string }) => x.id === sonarrItem.id).error.includes('key-1'));

  // Item 2 (Radarr) still runs right after Sonarr failed!
  assert.equal(await processNextImportQueueItem(db, failingMock.fetch), true);
  snap = (await app.inject({ url: '/api/import/queue' })).json();
  assert.equal(snap.items.find((x: { id: string }) => x.id === radarrItem.id).status, 'completed');

  // Retry failed Sonarr with healthy mock -> succeeds!
  const retry = await app.inject({ method: 'POST', url: `/api/import/queue/${sonarrItem.id}/retry` });
  assert.equal(retry.statusCode, 200);
  assert.equal(await processNextImportQueueItem(db, healthyMock.fetch), true);
  snap = (await app.inject({ url: '/api/import/queue' })).json();
  assert.equal(snap.items.find((x: { id: string }) => x.id === sonarrItem.id).status, 'completed');

  // Simulate server crash mid-run: stuck 'running' row recovers to 'queued'
  const enq2 = await app.inject({
    method: 'POST',
    url: '/api/import/queue',
    payload: { app: 'radarr', label: 'Radarr Crash Test', url: 'http://radarr:7878', apiKey: 'key-3', keepSyncing: false },
  });
  const crashId = enq2.json().added[0].id;
  await db.query(`update import_queue set status = 'running', phase = 'importing' where id = $1`, [crashId]);
  const recovered = await recoverStuckImportQueue(db);
  assert.equal(recovered, 1);
  snap = (await app.inject({ url: '/api/import/queue' })).json();
  assert.equal(snap.items.find((x: { id: string }) => x.id === crashId).status, 'queued');

  // Cancel queued item
  const cancelRes = await app.inject({ method: 'POST', url: `/api/import/queue/${crashId}/cancel` });
  assert.equal(cancelRes.statusCode, 200);
  assert.equal(cancelRes.json().items.find((x: { id: string }) => x.id === crashId).status, 'cancelled');

  await app.close();
});

test('seerr probe + staged tautulli upload queue sequentially and enforce admin auth guards', { skip }, async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'muse-iq-'));
  try {
    // Build minimal Seerr config folder (settings.json + db/db.sqlite3)
    const seerrDir = join(tmp, 'seerr');
    await mkdir(join(seerrDir, 'db'), { recursive: true });
    await writeFile(join(seerrDir, 'settings.json'), JSON.stringify({ main: { applicationUrl: 'http://seerr:5055' } }));
    const seerrDb = new DatabaseSync(join(seerrDir, 'db', 'db.sqlite3'));
    seerrDb.exec(`
      create table "user" (id int, email text, username text, plexId int, plexUsername text, permissions int);
      create table media (id int, mediaType text, tmdbId int, status int);
      create table media_request (id int, status int, mediaId int, requestedById int, is4k int);
      create table issue (id int, issueType int, status int, mediaId int, createdById int);
      create table issue_comment (id int, issueId int, userId int, message text);
      insert into "user" values (1, 'alice@example.com', 'alice', 777, 'alice', 32);
      insert into media values (1, 'movie', 603, 5);
      insert into media_request values (1, 2, 1, 1, 0);
    `);
    seerrDb.close();

    // Build minimal tautulli.db
    const tautulliPath = join(tmp, 'tautulli.db');
    const tDb = new DatabaseSync(tautulliPath);
    tDb.exec(`
      create table session_history (id int, reference_id int, started int, stopped int, rating_key text, user_id int, user text, media_type text, paused_counter int, view_offset int);
      create table session_history_metadata (id int, title text, year int, duration int, guid text);
      create table users (user_id int, username text, friendly_name text);
      insert into users values (777, 'alice', 'Alice');
      insert into session_history values (100, 100, 1700000000, 1700003600, 'rk-1', 777, 'alice', 'movie', 0, 3600);
      insert into session_history_metadata values (100, 'The Matrix', 1999, 8160000, 'tmdb://603');
    `);
    tDb.close();
    const tautulliBytes = await readFile(tautulliPath);

    // Ensure a Plex server exists for Tautulli plays
    const { rows: [srv] } = await db.query<{ id: string }>(
      `insert into media_server (kind, name, settings) values ('plex', 'Home Plex', '{}') returning id`,
    );

    const app = buildApp({ db });
    // Create admin + non-admin member to test RBAC guards
    const setupRes = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin_iq', password: 'password123' } });
    assert.equal(setupRes.statusCode, 201);
    const adminCookie = setupRes.headers['set-cookie']!.toString().split(';')[0]!;

    await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie: adminCookie },
      payload: { username: 'viewer_iq', password: 'password123', roles: ['request'] },
    });
    const guestLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'viewer_iq', password: 'password123' } });
    const guestCookie = guestLogin.headers['set-cookie']!.toString().split(';')[0]!;

    // Non-admin blocked from probe, queue, and celebration endpoints
    assert.equal((await app.inject({ method: 'GET', url: '/api/import/queue', headers: { cookie: guestCookie } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/import/probe', headers: { cookie: guestCookie }, payload: { app: 'seerr', configDir: seerrDir } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/api/import/celebration', headers: { cookie: guestCookie } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/import/celebration/dismiss', headers: { cookie: guestCookie }, payload: {} })).statusCode, 403);

    // Admin probes Seerr fast
    const seerrProbe = await app.inject({
      method: 'POST',
      url: '/api/import/probe',
      headers: { cookie: adminCookie },
      payload: { app: 'seerr', configDir: seerrDir },
    });
    assert.equal(seerrProbe.statusCode, 200, seerrProbe.body);
    assert.equal(seerrProbe.json().counts.requests, 1);

    // Admin stages Tautulli SQLite upload
    const stageRes = await app.inject({
      method: 'POST',
      url: `/api/import/tautulli/stage?serverId=${srv!.id}&filename=tautulli.db`,
      headers: { cookie: adminCookie, 'content-type': 'application/octet-stream' },
      payload: tautulliBytes,
    });
    assert.equal(stageRes.statusCode, 200, stageRes.body);
    const staged = stageRes.json();
    assert.equal(staged.counts.plays, 1);
    assert.ok(staged.stageId);

    // Batch queue Seerr then Tautulli
    const enq = await app.inject({
      method: 'POST',
      url: '/api/import/queue',
      headers: { cookie: adminCookie },
      payload: {
        items: [
          { app: 'seerr', label: 'Overseerr', configDir: seerrDir, keepSyncing: false, estimatedCounts: seerrProbe.json().counts },
          { app: 'tautulli', label: 'Tautulli', stageId: staged.stageId, originalFilename: 'tautulli.db', serverId: srv!.id, estimatedCounts: staged.counts },
        ],
      },
    });
    assert.equal(enq.statusCode, 201, enq.body);

    // Run both sequentially
    assert.equal(await processNextImportQueueItem(db), true);
    assert.equal(await processNextImportQueueItem(db), true);

    const finalSnap = (await app.inject({ url: '/api/import/queue', headers: { cookie: adminCookie } })).json();
    const seerrDone = finalSnap.items.find((x: { app: string }) => x.app === 'seerr');
    const tautulliDone = finalSnap.items.find((x: { app: string }) => x.app === 'tautulli');
    assert.equal(seerrDone.status, 'completed');
    assert.equal(seerrDone.progress.requests, 1);
    assert.equal(tautulliDone.status, 'completed');
    assert.equal(tautulliDone.progress.plays, 1);
    assert.equal(finalSnap.connectedServers.plex, 1);
    assert.ok(finalSnap.celebration);
    assert.equal(finalSnap.celebration.totals.requests, 1);
    assert.equal(finalSnap.celebration.totals.plays, 1);

    // Queueing a new service clears any prior undismissed celebration until the new wave finishes
    const enqNext = await app.inject({
      method: 'POST',
      url: '/api/import/queue',
      headers: { cookie: adminCookie },
      payload: { app: 'seerr', label: 'Seerr Wave 2', configDir: seerrDir, keepSyncing: false },
    });
    assert.equal(enqNext.statusCode, 201);
    assert.equal(enqNext.json().queue.celebration, null);

    await app.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('per-series HTTP 404 during queued Sonarr import records a warning and completes remaining shows', { skip }, async () => {
  await db.query(`delete from import_queue`);
  const mock = makeMockArrFetch({ notFoundSeriesId: 10, episodeFilesPerSeries: 4 });
  const app = buildApp({ db, fetch: mock.fetch });
  const loginRes = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin_iq', password: 'password123' } });
  const headers = loginRes.statusCode === 200 ? { cookie: loginRes.headers['set-cookie']!.toString().split(';')[0]! } : undefined;

  const enq = await app.inject({
    method: 'POST',
    url: '/api/import/queue',
    headers,
    payload: { app: 'sonarr', label: 'Sonarr 404 Resilient', url: 'http://sonarr:8989', apiKey: 'key-404', keepSyncing: false },
  });
  assert.equal(enq.statusCode, 201);
  const id = enq.json().added[0].id;

  assert.equal(await processNextImportQueueItem(db, mock.fetch), true);
  const snap = (await app.inject({ url: '/api/import/queue', headers })).json();
  const item = snap.items.find((x: { id: string }) => x.id === id);
  assert.equal(item.status, 'completed');
  assert.equal(item.progress.processedItems, 2);
  assert.equal(item.progress.processedFiles, 4, 'second series files still imported');
  assert.ok(
    (item.progress.warnings ?? []).some((w: string) => w.includes('The Expanse') && w.includes('HTTP 404')),
    '404 warning should be surfaced on queue progress',
  );
  assert.ok(snap.celebration, 'celebration still recorded on resilient completion');

  await app.close();
});

test('applyWorkBatch survives deleted/remapped root_folder & target_id and applyTautulli clamps out-of-range INT4 values', { skip }, async () => {
  // 1. Stale cached root_folder_id and quality_target_id must NOT trigger work_root_folder_id_fkey / work_target_id_fkey!
  const staleRootId = '00000000-0000-4000-8000-000000000099';
  const staleTargetId = '00000000-0000-4000-8000-000000000088';
  const { rows: [liveRoot] } = await db.query<{ id: string }>(
    `insert into root_folder (path, kind) values ('/media/tv-live', 'series') on conflict (path) do update set path = excluded.path returning id`,
  );

  const res = await applyWorkBatch(
    db,
    [
      {
        kind: 'series',
        title: 'Deleted Root Show',
        year: 2024,
        aliases: [{ provider: 'tvdb', namespace: 'series', value: '9998881' }],
        path: '/deleted-root/Deleted Root Show',
        monitored: true,
        qualityProfileSourceId: 77,
        files: [],
      },
      {
        kind: 'series',
        title: 'Live Root Show',
        year: 2024,
        aliases: [{ provider: 'tvdb', namespace: 'series', value: '9998882' }],
        path: '/media/tv-live/Live Root Show',
        monitored: true,
        qualityProfileSourceId: 77,
        files: [],
      },
    ],
    {
      roots: new Map([['/deleted-root', staleRootId]]),
      targets: new Map([[77, staleTargetId]]),
      sharedFolders: [],
    },
  );
  assert.equal(res.created, 2);

  const works = await db.query<{ title: string; root_folder_id: string | null }>(
    `select title, root_folder_id from work where title in ('Deleted Root Show', 'Live Root Show') order by title`,
  );
  assert.equal(works.rows.find((w) => w.title === 'Deleted Root Show')?.root_folder_id, null);
  assert.equal(works.rows.find((w) => w.title === 'Live Root Show')?.root_folder_id, liveRoot!.id);

  // 2. applyTautulli must safely clamp out-of-range INT4 ms values (like 2804465000) instead of failing!
  const { rows: [srv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Tautulli Int4 Server', '{"url":"http://plex:32400"}') returning id`,
  );
  const applied = await applyTautulli(
    db,
    {
      source: { app: 'tautulli' },
      users: [],
      counts: { plays: 1, movies: 0, episodes: 1, tracks: 0, users: 1, hours: 1 },
      warnings: [],
      plays: [
        {
          id: 999001,
          referenceId: 999001,
          ratingKey: 'rk-999001',
          mediaType: 'episode',
          title: 'Overflow Guard Ep',
          showTitle: 'Test Show',
          season: 1,
          episode: 1,
          aliases: [],
          accountId: '1',
          accountName: 'Owner',
          startedAt: 1_700_050_000,
          stoppedAt: 1_700_052_804,
          positionMs: 2_804_465_000, // deliberately > Postgres INT4 max
          durationMs: 3_000_000_000, // deliberately > Postgres INT4 max
          watchedMs: 2_804_465_000,  // deliberately > Postgres INT4 max
          player: {},
          stream: {},
        },
      ],
    },
    srv!.id,
    {},
  );
  assert.equal(applied.imported, 1);
});

test('a repeat import sync refreshes only new or still-unmatched works, and re-syncs episodes when seasons change', { skip }, async () => {
  const movie = {
    kind: 'movie' as const,
    title: 'Sync Twice Movie',
    year: 2020,
    aliases: [{ provider: 'tmdb', namespace: 'movie', value: '8887771' }],
    monitored: true,
    files: [],
  };
  const ctx = { roots: new Map<string, string>(), targets: new Map<number, string>(), sharedFolders: [] };
  const jobs = async (kind: string, id: string) =>
    (await db.query(`select 1 from job where kind = $1 and payload->>'workId' = $2`, [kind, id])).rowCount ?? 0;
  const clear = (id: string) => db.query(`delete from job where payload->>'workId' = $1`, [id]);

  await applyWorkBatch(db, [movie], ctx);
  const { rows: [m] } = await db.query<{ id: string }>(`select id from work where title = 'Sync Twice Movie'`);
  assert.equal(await jobs('refresh-metadata', m!.id), 1, 'a new work is refreshed');

  // Still no metadata and no backoff (e.g. a TVDB-only setup that backfill can't serve): the sync keeps trying.
  await clear(m!.id);
  await applyWorkBatch(db, [movie], ctx);
  assert.equal(await jobs('refresh-metadata', m!.id), 1);

  // Backfill is backing off it: leave it alone.
  await clear(m!.id);
  await db.query(`insert into work_hydrate_backoff (work_id, retry_after) values ($1, now() + interval '1 hour')`, [m!.id]);
  await applyWorkBatch(db, [movie], ctx);
  assert.equal(await jobs('refresh-metadata', m!.id), 0);

  // Has metadata: the 30-minute sync must not re-refresh it.
  await db.query(`delete from work_hydrate_backoff where work_id = $1`, [m!.id]);
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '8887771', '{}') on conflict do nothing`);
  const again = await applyWorkBatch(db, [movie], ctx);
  assert.equal(again.matched, 1);
  assert.equal(await jobs('refresh-metadata', m!.id), 0, 'the 30-minute sync must not re-refresh a work it already has');

  // A series with metadata: unchanged seasons queue nothing, a changed season choice re-syncs its episodes.
  const series = (s1: boolean) => ({
    kind: 'series' as const,
    title: 'Sync Twice Show',
    year: 2020,
    aliases: [{ provider: 'tmdb', namespace: 'series', value: '8887772' }],
    monitored: true,
    files: [],
    units: [{ season: 1, monitored: s1 }, { season: 2, monitored: true }],
  });
  await applyWorkBatch(db, [series(true)], ctx);
  const { rows: [s] } = await db.query<{ id: string }>(`select id from work where title = 'Sync Twice Show'`);
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'tv', '8887772', '{}') on conflict do nothing`);
  await clear(s!.id);
  await applyWorkBatch(db, [series(true)], ctx);
  assert.equal((await jobs('refresh-metadata', s!.id)) + (await jobs('sync-episodes', s!.id)), 0);
  await applyWorkBatch(db, [series(false)], ctx);
  assert.equal(await jobs('sync-episodes', s!.id), 1);
  assert.equal(await jobs('refresh-metadata', s!.id), 0);

  // A series still without metadata whose seasons change gets both: the refresh and the episode sync.
  const bare = (s1: boolean) => ({ ...series(s1), title: 'Sync Twice Bare Show', aliases: [{ provider: 'tvdb', namespace: 'series', value: '8887773' }] });
  await applyWorkBatch(db, [bare(true)], ctx);
  const { rows: [b] } = await db.query<{ id: string }>(`select id from work where title = 'Sync Twice Bare Show'`);
  await clear(b!.id);
  await applyWorkBatch(db, [bare(false)], ctx);
  assert.equal(await jobs('refresh-metadata', b!.id), 1);
  assert.equal(await jobs('sync-episodes', b!.id), 1);
});
