import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { setAccountToken } from '../src/identity.ts';
import { migrate } from '../src/migrate.ts';
import { ServerActivity } from '../src/plays.ts';
import { enforceShareExpiries } from '../src/plex-sharing.ts';

const url = process.env.DATABASE_URL;

async function withSchema(fn: (db: pg.Pool) => Promise<void>) {
  const schema = `test_plex_suite_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`create schema ${schema}`);
  } finally {
    await admin.end();
  }
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }
    await fn(db);
  } finally {
    await db.end();
    const drop = new pg.Client({ connectionString: url });
    await drop.connect();
    try {
      await drop.query(`drop schema if exists ${schema} cascade`);
    } finally {
      await drop.end();
    }
  }
}

test('Feature 1: automated stream policies (dry-run, paused auto-stop, 4K auto-grab 1080p, concurrent enforcement & VIP exemptions)', { skip: !url && 'DATABASE_URL not set' }, () => withSchema(async (db) => {
  const terminated: { sessionId: string; reason: string }[] = [];
  let sessionsPayload: Record<string, any>[] = [];
  let failNextTerminate = false;
  const plexFetch = (async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.pathname === '/status/sessions') return Response.json({ MediaContainer: { Metadata: sessionsPayload } });
    if (u.pathname === '/status/sessions/terminate') {
      if (failNextTerminate) {
        failNextTerminate = false;
        return new Response('temporary failure', { status: 503 });
      }
      terminated.push({ sessionId: u.searchParams.get('sessionId') ?? '', reason: u.searchParams.get('reason') ?? '' });
      return Response.json({});
    }
    return Response.json({ MediaContainer: {} });
  }) as unknown as typeof fetch;

  const { rows: [srv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Living Room', '{"url":"http://pms:32400","token":"t","machineId":"m1"}') returning id`,
  );
  // Insert Archive (Remux) which sorts before 1080p Balanced and prefers 2160p — grab1080p MUST skip it (35.5)
  await db.query(
    `insert into quality_target (name, config, is_default) values ('Archive (Remux)', '{"name":"Archive (Remux)","resolutions":{"2160p":"prefer","1080p":"prefer"},"criteriaOrder":["resolution"]}', false)`,
  );
  const { rows: [t1080] } = await db.query<{ id: string }>(
    `insert into quality_target (name, config, is_default) values ('1080p Balanced', '{"name":"1080p Balanced","resolutions":{"1080p":"prefer","720p":"prefer","2160p":"never"},"criteriaOrder":["resolution"]}', true) returning id`,
  );
  const { rows: [movie] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at) values ('movie', 'Dune: Part Two', 2024, now()) returning id`,
  );
  const { rows: [lanMovie] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at) values ('movie', 'Blade Runner 2049', 2017, now()) returning id`,
  );
  await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, 'rk-dune', '1', 'movie', 'Dune: Part Two', $2, 'matched'), ($1, 'rk-br', '1', 'movie', 'Blade Runner 2049', $3, 'matched')`, [srv!.id, movie!.id, lanMovie!.id]);
  const app = buildApp({ db, fetch: plexFetch });
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
  const adminCookie = setup.headers['set-cookie'] as string;
  const { rows: [vip] } = await db.query<{ id: string }>(
    `insert into app_user (username, roles, plex_id) values ('vip-user', '{request}', '777') returning id`,
  );

  // Start with dryRun = true, autoStopPausedMinutes = 10, guard4kTranscode = grab1080p
  const p1 = await app.inject({
    method: 'PUT', url: '/api/settings/playback', headers: { cookie: adminCookie },
    payload: { dryRun: true, autoStopPausedMinutes: 10, guard4kTranscode: 'grab1080p', concurrentLimit: 1, enforceConcurrent: true, exemptUserIds: [vip!.id] },
  });
  assert.equal(p1.statusCode, 200);

  const watcher = new ServerActivity(db, { id: srv!.id, kind: 'plex', name: 'Living Room', settings: { url: 'http://pms:32400', token: 't', machineId: 'm1' } }, plexFetch);
  const baseNow = Date.now();
  sessionsPayload = [{
    sessionKey: 's1', ratingKey: 'rk-dune', type: 'movie', title: 'Dune: Part Two',
    User: { id: '500', title: 'Sam' }, Player: { state: 'paused', title: 'Apple TV 4K', local: false },
    Session: { id: 'sess-p1', bandwidth: 25000, location: 'wan' },
    Media: [{ videoCodec: 'hevc', videoResolution: '4k', Part: [{ Stream: [{ streamType: 1, decision: 'transcode', codec: 'hevc' }] }] }],
    TranscodeSession: { videoDecision: 'transcode', videoCodec: 'h264', height: 1080 },
    viewOffset: 10000, duration: 9000000,
  }];
  await watcher.poll(baseNow);
  // Advance 12 minutes while paused -> dry run should NOT terminate, only log paused-session dry-run activity (35.27)
  await watcher.poll(baseNow + 12 * 60_000);
  assert.equal(terminated.length, 0, 'dry run must not terminate');
  const dryLogs = (await db.query<{ message: string; data: { dryRun?: boolean; sessionId?: string; trigger?: string } }>(
    `select message, data from activity where kind = 'playback-policy'`,
  )).rows;
  assert.ok(
    dryLogs.some((l) => l.message.includes('Would stop') && l.data?.dryRun === true && l.data?.sessionId === 'sess-p1' && String(l.data?.trigger).includes('paused')),
    'paused-session dry-run stop log recorded separately for sess-p1',
  );

  // Disabling dryRun on the SAME watcher must still enforce the paused stream, and a failed stop must retry (35.3)
  const p2 = await app.inject({ method: 'PUT', url: '/api/settings/playback', headers: { cookie: adminCookie }, payload: { dryRun: false } });
  assert.equal(p2.statusCode, 200);
  failNextTerminate = true;
  await watcher.poll(baseNow + 13 * 60_000);
  assert.equal(terminated.length, 0, 'failed termination does not mark completed');
  await watcher.poll(baseNow + 14 * 60_000);
  assert.deepEqual(terminated.map((t) => t.sessionId), ['sess-p1'], 'same watcher retries and stops after dry-run disabled');
  terminated.length = 0;

  // Test fresh watcher: 4K WAN transcode auto-grabs 1080p Balanced (not Archive Remux) + enqueues search-work; LAN 4K transcode is ignored (35.4, 35.5, 35.25)
  const watcher2 = new ServerActivity(db, { id: srv!.id, kind: 'plex', name: 'Living Room', settings: { url: 'http://pms:32400', token: 't', machineId: 'm1' } }, plexFetch);
  sessionsPayload = [
    sessionsPayload[0]!,
    {
      sessionKey: 's-lan-4k', ratingKey: 'rk-br', type: 'movie', title: 'Blade Runner 2049',
      User: { id: '501', title: 'LocalViewer' }, Player: { state: 'playing', title: 'Shield', local: true },
      Session: { id: 'sess-lan4k', bandwidth: 50000, location: 'lan' },
      Media: [{ videoCodec: 'hevc', videoResolution: '4k', Part: [{ Stream: [{ streamType: 1, decision: 'transcode', codec: 'hevc' }] }] }],
      TranscodeSession: { videoDecision: 'transcode', videoCodec: 'h264', height: 1080 },
      viewOffset: 10000, duration: 9000000,
    },
  ];
  await watcher2.poll(baseNow);
  const { rows: [wAfter] } = await db.query<{ versions: string[] }>(`select metadata->'versions' as versions from work where id = $1`, [movie!.id]);
  assert.deepEqual(wAfter!.versions, [t1080!.id], '4K WAN transcode auto-added 1080p Balanced (not Archive Remux)');
  const { rows: searchJobs } = await db.query<{ kind: string }>(
    `select kind from job where kind = 'search-work' and payload->>'workId' = $1`,
    [movie!.id],
  );
  assert.equal(searchJobs.length, 1, '4K transcode enqueued search-work job for new 1080p copy');
  const { rows: [lanAfter] } = await db.query<{ versions: string[] | null }>(`select metadata->'versions' as versions from work where id = $1`, [lanMovie!.id]);
  assert.equal(lanAfter!.versions, null, 'LAN 4K transcode is NOT affected by remote 4K policy');

  // 11 min paused -> auto-stop Sam, while VIP paused 15 min is exempt!
  sessionsPayload = [
    sessionsPayload[0]!,
    {
      sessionKey: 's-vip', ratingKey: 'rk-dune', type: 'movie', title: 'Dune: Part Two',
      User: { id: '777', title: 'VIP' }, Player: { state: 'paused', title: 'Shield', local: true },
      Session: { id: 'sess-vip', bandwidth: 10000, location: 'lan' },
      Media: [{ videoCodec: 'hevc', videoResolution: '1080p' }], viewOffset: 10000, duration: 9000000,
    },
  ];
  await watcher2.poll(baseNow + 11 * 60_000);
  await watcher2.poll(baseNow + 26 * 60_000);
  assert.equal(terminated.length, 1);
  assert.equal(terminated[0]!.sessionId, 'sess-p1', 'non-exempt paused stream stopped; VIP exempt');

  // Concurrent limit (limit = 1): transition from s1 to [c1, c2] stops ONLY sess-c2, never sess-c1 (35.9, 35.20)
  const beforeConcurrent = terminated.length;
  sessionsPayload = [
    { sessionKey: 'c1', ratingKey: 'rk-dune', type: 'movie', title: 'Dune: Part Two', User: { id: '500', title: 'Sam' }, Player: { state: 'playing' }, Session: { id: 'sess-c1' }, Media: [{ videoResolution: '1080p' }], viewOffset: 1000, duration: 9000000 },
    { sessionKey: 'c2', ratingKey: 'rk-dune', type: 'movie', title: 'Dune: Part Two', User: { id: '500', title: 'Sam' }, Player: { state: 'playing' }, Session: { id: 'sess-c2' }, Media: [{ videoResolution: '1080p' }], viewOffset: 1000, duration: 9000000 },
  ];
  await watcher2.poll(baseNow + 30 * 60_000);
  assert.deepEqual(
    terminated.slice(beforeConcurrent).map((t) => t.sessionId),
    ['sess-c2'],
    'concurrent enforcement adds exactly one termination request for sess-c2 only',
  );
}));

test('Features 2, 3, 4: stream inspector, SRT subtitles, artwork/metadata curation, server health, bandwidth & maintenance', { skip: !url && 'DATABASE_URL not set' }, () => withSchema(async (db) => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-sub-'));
  try {
    const moviePath = join(dir, 'Dune (2024).mkv');
    await writeFile(moviePath, 'fake-mkv');
    const calls: string[] = [];
    let subDownloadText = '1\n00:00:01,000 --> 00:00:03,000\nHello Arrakis\n';
    const nowSec = Math.floor(Date.now() / 1000);
    const tOld = nowSec - 10 * 86_400;
    const t1 = nowSec - 7_200;
    const t2 = nowSec - 3_600;

    const stubFetch = (async (input: string | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const m = init?.method ?? 'GET';
      calls.push(`${m} ${u.origin}${u.pathname}${u.search}`);
      if (u.hostname === 'api.opensubtitles.com' && u.pathname.endsWith('/subtitles')) {
        return Response.json({ data: [{ attributes: { language: 'en', release: 'Dune.2024.2160p', hearing_impaired: false, download_count: 900, ratings: 9.5, from_trusted: true, files: [{ file_id: 4242 }] } }] });
      }
      if (u.hostname === 'api.opensubtitles.com' && u.pathname.endsWith('/download')) {
        return Response.json({ link: 'https://dl.opensubtitles.com/sub.srt' });
      }
      if (u.hostname === 'dl.opensubtitles.com') return new Response(subDownloadText);
      if (u.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'm2', version: '1.41.4.9463' } });
      if (u.pathname === '/updater/status') return Response.json({ MediaContainer: { Release: [{ version: '1.41.5.9522', added: nowSec }] } });
      if (u.pathname === '/statistics/resources') return Response.json({ MediaContainer: { StatisticsResources: [{ at: t2, hostCpuUtilization: 22.5, processCpuUtilization: 5.1, hostMemoryUtilization: 48.0, processMemoryUtilization: 7.2 }] } });
      if (u.pathname === '/statistics/bandwidth') {
        // Return samples across multiple periods (10d ago, 2h ago, 1h ago) to verify explicit time window & bucketing (35.28, 35.40)
        return Response.json({
          MediaContainer: {
            StatisticsBandwidth: [
              { at: tOld, accountID: 1, lan: true, bytes: 9_000_000_000 },
              { at: tOld, accountID: 2, lan: false, bytes: 8_000_000_000 },
              { at: t2, accountID: 1, lan: true, bytes: 200_000_000 },
              { at: t2, accountID: 2, lan: false, bytes: 700_000_000 },
              { at: t1, accountID: 1, lan: true, bytes: 300_000_000 },
              { at: t1, accountID: 2, lan: false, bytes: 500_000_000 },
            ],
          },
        });
      }
      if (u.pathname === '/library/sections') {
        return Response.json({
          MediaContainer: {
            Directory: [
              { key: '1', title: 'Movies', type: 'movie', Location: [{ path: dir }] },
              { key: '2', title: 'TV Shows', type: 'show', Location: [{ path: dir }] },
            ],
          },
        });
      }
      if (u.pathname === '/library/sections/1/all' && m === 'GET') {
        return Response.json({ MediaContainer: { Metadata: [{ ratingKey: 'rk-gone', type: 'movie', title: 'Gone Film', Media: [{ Part: [{ accessible: false, exists: false, file: '/missing.mkv' }] }] }] } });
      }
      if (u.pathname === '/library/sections/2/allLeaves' && m === 'GET') {
        return Response.json({ MediaContainer: { Metadata: [{ ratingKey: 'rk-ep-gone', type: 'episode', title: 'Missing Episode', Media: [{ Part: [{ accessible: false, exists: false, file: '/missing-ep.mkv' }] }] }] } });
      }
      if (u.pathname === '/library/metadata/rk-1') {
        return Response.json({
          MediaContainer: {
            Metadata: [{
              ratingKey: 'rk-1', type: 'movie', title: 'Dune', titleSort: 'Dune', editionTitle: 'IMAX', librarySectionID: '1',
              Media: [
                {
                  id: 'm1', videoResolution: '4k', videoCodec: 'hevc', audioCodec: 'truehd', audioChannels: 8, bitrate: 60000, container: 'mkv',
                  Part: [{
                    id: 'p1', file: moviePath, size: 42_000_000_000, accessible: true, exists: true,
                    Stream: [
                      { id: '1', streamType: 1, codec: 'hevc', DOVIPresent: true },
                      { id: '2', streamType: 2, codec: 'truehd', language: 'English', languageCode: 'eng', channels: 8 },
                      { id: '3', streamType: 3, codec: 'pgs', language: 'English', languageCode: 'eng' },
                    ],
                  }],
                },
                {
                  id: 'm2', videoResolution: '1080p', videoCodec: 'h264', container: 'mkv',
                  Part: [{ id: 'p2', file: '/missing-1080p.mkv', accessible: false, exists: false, Stream: [] }],
                },
              ],
            }],
          },
        });
      }
      if (u.pathname === '/library/metadata/rk-show') {
        return Response.json({ MediaContainer: { Metadata: [{ ratingKey: 'rk-show', type: 'show', title: 'Severance', librarySectionID: '2' }] } });
      }
      if (u.pathname === '/library/metadata/rk-show/allLeaves') {
        return Response.json({
          MediaContainer: {
            Metadata: [{
              ratingKey: 'rk-ep1', type: 'episode', title: 'Good News About Hell',
              Media: [{
                id: 'em1', videoResolution: '1080p', videoCodec: 'hevc', container: 'mkv',
                Part: [{
                  id: 'ep1', file: '/tv/Severance S01E01.mkv', accessible: true, exists: true,
                  Stream: [{ id: '10', streamType: 1, codec: 'hevc' }, { id: '11', streamType: 2, codec: 'eac3', language: 'English', languageCode: 'eng' }],
                }],
              }],
            }],
          },
        });
      }
      if (u.pathname === '/library/metadata/rk-1/posters' && m === 'GET') return Response.json({ MediaContainer: { Metadata: [{ key: '/p1', thumb: '/t1', selected: true }] } });
      if (u.pathname === '/library/metadata/rk-1/arts' && m === 'GET') return Response.json({ MediaContainer: { Metadata: [{ key: '/a1', thumb: '/at1', selected: false }] } });
      return Response.json({ MediaContainer: {} });
    }) as unknown as typeof fetch;

    const { rows: [srv] } = await db.query<{ id: string }>(
      `insert into media_server (kind, name, settings) values ('plex', 'Living Room', '{"url":"http://pms:32400","token":"t","machineId":"m2"}') returning id`,
    );
    const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Dune', 2024, now()) returning id`);
    const { rows: [showW] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('series', 'Severance', 2022, now()) returning id`);
    const { rows: [fRow] } = await db.query<{ id: string }>(`insert into file (work_id, path, size) values ($1, $2, 42000000000) returning id`, [w!.id, moviePath]);
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('imdb', 'movie', 'tt15239678', $1), ('tmdb', 'movie', '693134', $1)`, [w!.id]);
    await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '693134', '{"poster_path":"/p1.jpg","backdrop_path":"/b1.jpg"}')`);
    // Populate api_cache with image-rich TMDB response (35.30)
    await db.query(
      `insert into api_cache (key, body) values ('title:/movie/693134?', '{"images":{"posters":[{"file_path":"/p2.jpg"},{"file_path":"/p3.jpg"}],"backdrops":[{"file_path":"/b2.jpg"}]}}')`,
    );
    await db.query(
      `insert into media_item (server_id, key, section_key, type, title, work_id, match) values
       ($1, 'rk-1', '1', 'movie', 'Dune', $2, 'matched'),
       ($1, 'rk-show', '2', 'show', 'Severance', $3, 'matched')`,
      [srv!.id, w!.id, showW!.id],
    );

    const app = buildApp({ db, fetch: stubFetch });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const adminCookie = setup.headers['set-cookie'] as string;
    const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: { cookie: adminCookie }, payload: { roles: ['request'] } });
    const memberRedeem = await app.inject({ method: 'POST', url: `/api/auth/invite/${(inv.json() as { token: string }).token}`, payload: { username: 'kid', password: 'password123' } });
    const memberCookie = memberRedeem.headers['set-cookie'] as string;

    // 35.6: Non-admins must be blocked from both Plex detail GET routes
    assert.equal((await app.inject({ method: 'GET', url: `/api/works/${w!.id}/media-info`, headers: { cookie: memberCookie } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: `/api/works/${w!.id}/plex-artwork`, headers: { cookie: memberCookie } })).statusCode, 403);

    await app.inject({ method: 'PUT', url: '/api/settings/metadata-keys', headers: { cookie: adminCookie }, payload: { opensubtitles: 'os-key-1' } });

    // Feature 2: media-info detects 4K PGS burn-in + partially missing multi-part warning (35.14, 35.29)
    const miRes = await app.inject({ method: 'GET', url: `/api/works/${w!.id}/media-info`, headers: { cookie: adminCookie } });
    assert.equal(miRes.statusCode, 200);
    const mi = miRes.json() as { servers: { warnings: { code: string; severity: string }[]; info: { editionTitle: string; unavailable: boolean; hasMissingParts: boolean } }[]; subtitlesConfigured: boolean };
    assert.equal(mi.subtitlesConfigured, true);
    assert.equal(mi.servers[0]!.info.editionTitle, 'IMAX');
    assert.equal(mi.servers[0]!.info.unavailable, false, 'another version remains playable');
    assert.equal(mi.servers[0]!.info.hasMissingParts, true, 'missing part signaled');
    assert.ok(mi.servers[0]!.warnings.some((x) => x.code === 'unavailable' && x.severity === 'warn'), 'partially missing multi-part emits warning');
    assert.ok(mi.servers[0]!.warnings.some((x) => x.code === 'burn_in_subs'));
    assert.ok(calls.some((c) => c.includes('/library/metadata/rk-1?includeGuids=1&checkFiles=1')), 'mediaInfo requests checkFiles=1');

    // 35.15: Show key inspects playable episode children via allLeaves
    const showMiRes = await app.inject({ method: 'GET', url: `/api/works/${showW!.id}/media-info`, headers: { cookie: adminCookie } });
    assert.equal(showMiRes.statusCode, 200);
    const showMi = showMiRes.json() as { servers: { warnings: { code: string }[]; info: { analyzed: boolean; media: { streams: unknown[] }[] } }[] };
    assert.equal(showMi.servers[0]!.info.analyzed, true, 'analyzed show episodes expose tracks without false Analyze warning');
    assert.ok(showMi.servers[0]!.info.media[0]!.streams.length > 0);
    assert.ok(!showMi.servers[0]!.warnings.some((x) => x.code === 'unanalyzed'));

    // Analyze & Refresh actions
    assert.equal((await app.inject({ method: 'POST', url: `/api/works/${w!.id}/plex-action`, headers: { cookie: adminCookie }, payload: { serverId: srv!.id, key: 'rk-1', action: 'analyze' } })).statusCode, 200);
    assert.ok(calls.some((c) => c === 'PUT http://pms:32400/library/metadata/rk-1/analyze'));

    // Subtitle search + download writes .en.srt exclusively; second download returns 409 unless force=true (35.7)
    const subSearch = await app.inject({ method: 'POST', url: `/api/works/${w!.id}/subtitles/search`, headers: { cookie: adminCookie }, payload: { language: 'en' } });
    assert.equal(subSearch.statusCode, 200);
    assert.equal((subSearch.json() as { results: { fileId: number }[] }).results[0]!.fileId, 4242);
    const subDl = await app.inject({ method: 'POST', url: `/api/works/${w!.id}/subtitles/download`, headers: { cookie: adminCookie }, payload: { fileId: 4242, targetFileId: fRow!.id, language: 'en' } });
    assert.equal(subDl.statusCode, 200);
    const srtPath = join(dir, 'Dune (2024).en.srt');
    assert.ok((await readFile(srtPath, 'utf8')).includes('Hello Arrakis'));

    subDownloadText = '1\n00:00:01,000 --> 00:00:03,000\nUpdated Arrakis\n';
    const subConflict = await app.inject({ method: 'POST', url: `/api/works/${w!.id}/subtitles/download`, headers: { cookie: adminCookie }, payload: { fileId: 4242, targetFileId: fRow!.id, language: 'en' } });
    assert.equal(subConflict.statusCode, 409, 'existing subtitle is not silently overwritten');
    assert.equal((subConflict.json() as { exists: boolean; path: string }).exists, true);
    assert.equal((subConflict.json() as { path: string }).path, srtPath);
    assert.ok((await readFile(srtPath, 'utf8')).includes('Hello Arrakis'), 'existing subtitle contents preserved on 409');

    const subForce = await app.inject({ method: 'POST', url: `/api/works/${w!.id}/subtitles/download`, headers: { cookie: adminCookie }, payload: { fileId: 4242, targetFileId: fRow!.id, language: 'en', force: true } });
    assert.equal(subForce.statusCode, 200);
    assert.ok((await readFile(srtPath, 'utf8')).includes('Updated Arrakis'), 'force=true replaces subtitle');
    assert.ok((await readFile(`${srtPath}.bak`, 'utf8')).includes('Hello Arrakis'), 'previous subtitle preserved as backup');

    // Feature 3: artwork loads TMDB image list from api_cache (35.30) + metadata push + collection artwork
    const artRes = await app.inject({ method: 'GET', url: `/api/works/${w!.id}/plex-artwork`, headers: { cookie: adminCookie } });
    const artBody = artRes.json() as { tmdb: { posters: unknown[]; arts: unknown[] } };
    assert.equal(artBody.tmdb.posters.length, 3, 'includes default poster plus api_cache alternatives');
    assert.equal(artBody.tmdb.arts.length, 2, 'includes default backdrop plus api_cache alternatives');
    assert.equal((await app.inject({ method: 'POST', url: `/api/works/${w!.id}/plex-artwork`, headers: { cookie: adminCookie }, payload: { serverId: srv!.id, key: 'rk-1', kind: 'poster', url: 'https://image.tmdb.org/t/p/original/p1.jpg' } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/works/${w!.id}/plex-metadata`, headers: { cookie: adminCookie }, payload: { serverId: srv!.id, key: 'rk-1', titleSort: 'Dune 2', editionTitle: 'IMAX Enhanced' } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: `/api/collections/${srv!.id}/col-9/artwork`, headers: { cookie: adminCookie }, payload: { kind: 'poster', url: 'https://example.com/leaving.jpg' } })).statusCode, 200);
    assert.ok(calls.some((c) => c.startsWith('POST http://pms:32400/library/metadata/rk-1/posters?url=')));
    assert.ok(calls.some((c) => c.startsWith('PUT http://pms:32400/library/sections/1/all?') && c.includes('editionTitle.value=IMAX+Enhanced')));
    assert.ok(calls.some((c) => c.startsWith('POST http://pms:32400/library/metadata/col-9/posters?url=')));

    // Feature 4: server health (35.14, 35.16, 35.28), bandwidth series across timestamps & periods (35.28, 35.40), maintenance
    const healthRes = await app.inject({ method: 'GET', url: `/api/media-servers/${srv!.id}/health`, headers: { cookie: adminCookie } });
    assert.equal(healthRes.statusCode, 200);
    const h = healthRes.json() as { version: string; update: { updateAvailable: boolean }; bandwidth: { lanBytes: number; wanBytes: number }; unavailable: { ratingKey: string }[] };
    assert.equal(h.version, '1.41.4.9463');
    assert.equal(h.update.updateAvailable, true);
    assert.equal(h.bandwidth.lanBytes, 500_000_000, '24h health bandwidth excludes 10d-old sample');
    assert.equal(h.bandwidth.wanBytes, 1_200_000_000);
    assert.deepEqual(h.unavailable.map((u) => u.ratingKey), ['rk-gone', 'rk-ep-gone'], 'health scans movies (/all) and TV episodes (/allLeaves)');
    assert.ok(calls.some((c) => c.includes('/library/sections/1/all?checkFiles=1')));
    assert.ok(calls.some((c) => c.includes('/library/sections/2/allLeaves?checkFiles=1')));

    // 35.28 & 35.40: Bandwidth series across two timestamps and multiple period cutoffs
    const bw24 = (await app.inject({ method: 'GET', url: '/api/stats/bandwidth?timespan=4', headers: { cookie: adminCookie } })).json() as {
      totalLan: number; totalWan: number; series: { at: number; lanBytes: number; wanBytes: number }[];
    };
    assert.equal(bw24.totalLan, 500_000_000);
    assert.equal(bw24.totalWan, 1_200_000_000);
    assert.deepEqual(bw24.series, [
      { at: t1, lanBytes: 300_000_000, wanBytes: 500_000_000 },
      { at: t2, lanBytes: 200_000_000, wanBytes: 700_000_000 },
    ], '24h series is chronologically ordered by bucket and excludes 10-day-old sample');

    const bw7d = (await app.inject({ method: 'GET', url: '/api/stats/bandwidth?timespan=3', headers: { cookie: adminCookie } })).json() as {
      totalLan: number; totalWan: number; series: { at: number; lanBytes: number; wanBytes: number }[];
    };
    assert.equal(bw7d.series.length, 2, '7d period still excludes 10-day-old sample');

    const bw30d = (await app.inject({ method: 'GET', url: '/api/stats/bandwidth?timespan=2', headers: { cookie: adminCookie } })).json() as {
      totalLan: number; totalWan: number; series: { at: number; lanBytes: number; wanBytes: number }[];
    };
    assert.equal(bw30d.totalLan, 9_500_000_000);
    assert.equal(bw30d.totalWan, 9_200_000_000);
    assert.deepEqual(bw30d.series, [
      { at: tOld, lanBytes: 9_000_000_000, wanBytes: 8_000_000_000 },
      { at: t1, lanBytes: 300_000_000, wanBytes: 500_000_000 },
      { at: t2, lanBytes: 200_000_000, wanBytes: 700_000_000 },
    ], '30d period includes older bucket in chronological order');

    for (const action of ['empty-trash', 'clean-bundles', 'optimize-db'] as const) {
      assert.equal((await app.inject({ method: 'POST', url: `/api/media-servers/${srv!.id}/maintenance`, headers: { cookie: adminCookie }, payload: { action } })).statusCode, 200);
    }
    assert.ok(calls.some((c) => c === 'PUT http://pms:32400/library/sections/1/emptyTrash'));
    assert.ok(calls.some((c) => c === 'PUT http://pms:32400/library/clean/bundles'));
    assert.ok(calls.some((c) => c === 'PUT http://pms:32400/library/optimize?async=1'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}));

test('Feature 5: expiring Plex shares, inactive user detection, enforcement & guided onboarding', { skip: !url && 'DATABASE_URL not set' }, () => withSchema(async (db) => {
  const unshared: string[] = [];
  let delayFirstUnshare: (() => void) | undefined;
  let unshareStartedResolve: (() => void) | undefined;
  const plexTvFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const m = init?.method ?? 'GET';
    if (u.pathname === '/api/servers/m5' && m === 'GET') {
      return new Response('<MediaContainer><Section id="101" key="1" title="Movies" type="movie"/></MediaContainer>');
    }
    if (u.pathname === '/api/servers/m5/shared_servers' && m === 'GET') {
      return new Response(
        '<MediaContainer>'
        + '<SharedServer id="sh-9" userID="9009" username="guest1" email="guest@example.com" acceptedAt="1700000000"/>'
        + '<SharedServer id="sh-alice" userID="9010" username="alice" email="alice@example.com" acceptedAt="1700000000"/>'
        + '<SharedServer id="sh-bob" userID="9011" username="bob" email="bob@example.com" acceptedAt="1700000000"/>'
        + '<SharedServer id="sh-ghost" userID="0" username="ghost@example.com" invitedEmail="ghost@example.com"/>'
        + '<SharedServer id="sh-ext" userID="9012" username="extuser" email="ext@example.com" acceptedAt="1700000000"/>'
        + '</MediaContainer>',
      );
    }
    if (u.pathname === '/api/servers/m5/shared_servers' && m === 'POST') {
      return new Response('<MediaContainer/>');
    }
    if (u.pathname.startsWith('/api/servers/m5/shared_servers/') && m === 'DELETE') {
      const shareId = u.pathname.split('/').pop()!;
      if (delayFirstUnshare && shareId === 'sh-9') {
        unshareStartedResolve?.();
        await new Promise<void>((r) => { const prev = delayFirstUnshare!; delayFirstUnshare = undefined; prev(); setTimeout(r, 40); });
      }
      unshared.push(shareId);
      return new Response('');
    }
    if (u.pathname === '/api/v2/pins' && m === 'POST') return Response.json({ id: 555, code: 'bob-code' });
    if (u.pathname === '/api/v2/pins/555') return Response.json({ authToken: 'bob-tok' });
    if (u.pathname === '/api/v2/user') return Response.json({ id: 9011, uuid: 'u-bob', username: 'bob', email: 'bob@example.com' });
    return new Response('<MediaContainer/>');
  }) as unknown as typeof fetch;

  await setAccountToken(db, 'owner-tok');
  const { rows: [plexSrv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Home Plex', '{"url":"http://pms:32400","token":"t","machineId":"m5"}') returning id`,
  );

  const app = buildApp({ db, fetch: plexTvFetch });
  // Create admin owner first
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
  const adminCookie = setup.headers['set-cookie'] as string;

  // Create invite with 7-day redemption window and 14-day Plex access expiry
  const invRes = await app.inject({
    method: 'POST', url: '/api/invites', headers: { cookie: adminCookie },
    payload: { note: 'Guest trial', email: 'guest@example.com', days: 7, accessDays: 14 },
  });
  assert.equal(invRes.statusCode, 201);
  const { token } = invRes.json() as { token: string };

  // Redeem invite as guest1 and verify 14-day access expiry BEFORE replacing it (35.24)
  const beforeRedeem = Date.now();
  const red = await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { username: 'guest1', password: 'password123' } });
  const afterRedeem = Date.now();
  assert.equal(red.statusCode, 201);
  const guestCookie = red.headers['set-cookie'] as string;
  const { rows: [guest] } = await db.query<{ id: string }>(`select id from app_user where username = 'guest1'`);
  await db.query(`update app_user set plex_id = '9009', created_at = now() - interval '30 days' where id = $1`, [guest!.id]);

  // Onboarding is needed for guest1 until completed
  const ob1 = await app.inject({ method: 'GET', url: '/api/me/onboarding', headers: { cookie: guestCookie } });
  assert.equal((ob1.json() as { needed: boolean; serverName: string }).needed, true);
  assert.equal((ob1.json() as { serverName: string }).serverName, 'Home Plex');
  await app.inject({ method: 'POST', url: '/api/me/onboarding/complete', headers: { cookie: guestCookie } });
  const ob2 = await app.inject({ method: 'GET', url: '/api/me/onboarding', headers: { cookie: guestCookie } });
  assert.equal((ob2.json() as { needed: boolean }).needed, false);

  // Lifecycle lists guest1 as both expiring (with 14-day access expiry) and inactive (joined 30d ago with 0 plays)
  const lc = await app.inject({ method: 'GET', url: '/api/plex/lifecycle', headers: { cookie: adminCookie } });
  assert.equal(lc.statusCode, 200);
  const lcBody = lc.json() as { expiring: { userId: string; expiresAt: string }[]; inactive: { userId: string }[] };
  assert.equal(lcBody.expiring[0]!.userId, guest!.id);
  const expMs = new Date(lcBody.expiring[0]!.expiresAt).getTime();
  const fourteenDays = 14 * 86_400_000;
  assert.ok(
    expMs >= beforeRedeem + fourteenDays - 60_000 && expMs <= afterRedeem + fourteenDays + 60_000,
    `expected 14-day access expiry, got ${lcBody.expiring[0]!.expiresAt}`,
  );
  assert.equal(lcBody.inactive[0]!.userId, guest!.id);

  // 35.8: When Plex server is not configured, expiry must NOT be marked revoked and stays retryable
  await db.query(`update plex_share_expiry set expires_at = now() - interval '1 hour' where user_id = $1`, [guest!.id]);
  await db.query(`delete from media_server where id = $1`, [plexSrv!.id]);
  const enfNoServer = await enforceShareExpiries(db, plexTvFetch);
  assert.equal(enfNoServer.revoked, 0, 'cannot mark revoked without Plex server');
  const { rows: [stillOpen] } = await db.query<{ revoked_at: Date | null }>(`select revoked_at from plex_share_expiry where user_id = $1`, [guest!.id]);
  assert.equal(stillOpen!.revoked_at, null, 'revoked_at remains null so expiry retries once reconnected');

  // Reconnect Plex server; also test 35.39 (extending another expired user while enforcement is in-flight prevents revoking them)
  await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home Plex', '{"url":"http://pms:32400","token":"t","machineId":"m5"}')`);
  const { rows: [extUser] } = await db.query<{ id: string }>(
    `insert into app_user (username, email, plex_id, roles) values ('extuser', 'ext@example.com', '9012', '{request}') returning id`,
  );
  await db.query(`insert into plex_share_expiry (user_id, expires_at) values ($1, now() - interval '1 hour')`, [extUser!.id]);

  let unshareStarted!: Promise<void>;
  unshareStarted = new Promise<void>((r) => { unshareStartedResolve = r; });
  delayFirstUnshare = () => {};
  const enfPromise = enforceShareExpiries(db, plexTvFetch);
  await unshareStarted;
  // Admin extends extUser while guest1's unshare is still running
  const extendRes = await app.inject({
    method: 'PUT', url: `/api/users/${extUser!.id}/plex-expiry`, headers: { cookie: adminCookie },
    payload: { expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() },
  });
  assert.equal(extendRes.statusCode, 200);
  const enf = await enfPromise;
  assert.equal(enf.revoked, 1, 'only guest1 revoked; extended extuser skipped');
  assert.deepEqual(unshared, ['sh-9']);
  const { rows: [extRow] } = await db.query<{ revoked_at: Date | null }>(`select revoked_at from plex_share_expiry where user_id = $1`, [extUser!.id]);
  assert.equal(extRow!.revoked_at, null, 'extended user was not marked revoked');

  // 35.1: Invite granting Plex libraries to alice@example.com redeemed by Plex account bob@example.com revokes alice's share, NOT bob's
  const aliceInv = await app.inject({
    method: 'POST', url: '/api/invites', headers: { cookie: adminCookie },
    payload: { email: 'alice@example.com', plexLibraries: ['1'], days: 7, accessDays: 5 },
  });
  assert.equal(aliceInv.statusCode, 201);
  const aliceToken = (aliceInv.json() as { token: string }).token;
  const bobPin = await app.inject({ method: 'POST', url: '/api/auth/plex' });
  const bobPinId = (bobPin.json() as { id: number }).id;
  const bobPinCookie = String(bobPin.headers['set-cookie'] ?? '').split(';')[0]!;
  const bobRedeem = await app.inject({
    method: 'POST',
    url: `/api/auth/plex/${bobPinId}?invite=${encodeURIComponent(aliceToken)}`,
    headers: { cookie: bobPinCookie },
  });
  assert.equal(bobRedeem.statusCode, 200);
  const { rows: [bobUser] } = await db.query<{ id: string }>(`select id from app_user where plex_id = '9011'`);
  await db.query(`update plex_share_expiry set expires_at = now() - interval '1 hour' where user_id = $1`, [bobUser!.id]);

  // 35.2: Unredeemed invite with plexLibraries + accessDays=1 is revoked even without MUSE redemption; without accessDays stays unlimited
  const ghostInv = await app.inject({
    method: 'POST', url: '/api/invites', headers: { cookie: adminCookie },
    payload: { email: 'ghost@example.com', plexLibraries: ['1'], days: 7, accessDays: 1 },
  });
  assert.equal(ghostInv.statusCode, 201);
  const ghostInvId = (ghostInv.json() as { id: string }).id;
  const unlimitedInv = await app.inject({
    method: 'POST', url: '/api/invites', headers: { cookie: adminCookie },
    payload: { email: 'forever@example.com', plexLibraries: ['1'], days: 7 },
  });
  assert.equal(unlimitedInv.statusCode, 201);
  const { rows: [unlimRow] } = await db.query<{ plex_access_expires_at: Date | null }>(
    `select plex_access_expires_at from invite where id = $1`,
    [(unlimitedInv.json() as { id: string }).id],
  );
  assert.equal(unlimRow!.plex_access_expires_at, null, 'omitting accessDays preserves unlimited Plex access');
  await db.query(`update invite set plex_access_expires_at = now() - interval '1 hour' where id = $1`, [ghostInvId]);

  unshared.length = 0;
  const enf2 = await enforceShareExpiries(db, plexTvFetch);
  assert.equal(enf2.revoked, 2, 'revoked both alice share (35.1) and unredeemed ghost invite (35.2)');
  assert.deepEqual(unshared.sort(), ['sh-alice', 'sh-ghost'], 'revoked invited recipient alice (not bob) and unredeemed ghost');
}));
