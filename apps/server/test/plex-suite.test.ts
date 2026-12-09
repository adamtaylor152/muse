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
  await admin.query(`create schema ${schema}`);
  await admin.end();
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }
    await fn(db);
  } finally {
    await db.end();
    const drop = new pg.Client({ connectionString: url });
    await drop.connect();
    await drop.query(`drop schema if exists ${schema} cascade`);
    await drop.end();
  }
}

test('Feature 1: automated stream policies (dry-run, paused auto-stop, 4K auto-grab 1080p, concurrent enforcement & VIP exemptions)', { skip: !url && 'DATABASE_URL not set' }, () => withSchema(async (db) => {
  const terminated: { sessionId: string; reason: string }[] = [];
  let sessionsPayload: Record<string, any>[] = [];
  const plexFetch = (async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.pathname === '/status/sessions') return Response.json({ MediaContainer: { Metadata: sessionsPayload } });
    if (u.pathname === '/status/sessions/terminate') {
      terminated.push({ sessionId: u.searchParams.get('sessionId') ?? '', reason: u.searchParams.get('reason') ?? '' });
      return Response.json({});
    }
    return Response.json({ MediaContainer: {} });
  }) as unknown as typeof fetch;

  const { rows: [srv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Living Room', '{"url":"http://pms:32400","token":"t","machineId":"m1"}') returning id`,
  );
  const { rows: [t1080] } = await db.query<{ id: string }>(
    `insert into quality_target (name, config, is_default) values ('1080p Balanced', '{"name":"1080p Balanced","resolutions":{"1080p":"must"},"criteriaOrder":["resolution"]}', true) returning id`,
  );
  const { rows: [movie] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at) values ('movie', 'Dune: Part Two', 2024, now()) returning id`,
  );
  await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, 'rk-dune', '1', 'movie', 'Dune: Part Two', $2, 'matched')`, [srv!.id, movie!.id]);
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
  // Advance 12 minutes while paused -> dry run should NOT terminate, only log activity
  await watcher.poll(baseNow + 12 * 60_000);
  assert.equal(terminated.length, 0, 'dry run must not terminate');
  const dryLogs = (await db.query<{ message: string }>(`select message from activity where kind = 'playback-policy'`)).rows;
  assert.ok(dryLogs.some((l) => l.message.includes('[Dry run]')));

  // Now disable dryRun and test real enforcement + 4K auto-grab + VIP exemption
  const p2 = await app.inject({ method: 'PUT', url: '/api/settings/playback', headers: { cookie: adminCookie }, payload: { dryRun: false } });
  assert.equal(p2.statusCode, 200);
  const watcher2 = new ServerActivity(db, { id: srv!.id, kind: 'plex', name: 'Living Room', settings: { url: 'http://pms:32400', token: 't', machineId: 'm1' } }, plexFetch);
  await watcher2.poll(baseNow);
  // 4K transcode should have added 1080p target to versions
  const { rows: [wAfter] } = await db.query<{ versions: string[] }>(`select metadata->'versions' as versions from work where id = $1`, [movie!.id]);
  assert.deepEqual(wAfter!.versions, [t1080!.id], '4K transcode auto-added 1080p copy');

  // 11 min paused -> auto-stop Sam, while VIP paused 15 min is exempt!
  sessionsPayload.push({
    sessionKey: 's-vip', ratingKey: 'rk-dune', type: 'movie', title: 'Dune: Part Two',
    User: { id: '777', title: 'VIP' }, Player: { state: 'paused', title: 'Shield', local: true },
    Session: { id: 'sess-vip', bandwidth: 10000, location: 'lan' },
    Media: [{ videoCodec: 'hevc', videoResolution: '1080p' }], viewOffset: 10000, duration: 9000000,
  });
  await watcher2.poll(baseNow + 11 * 60_000);
  await watcher2.poll(baseNow + 26 * 60_000);
  assert.equal(terminated.length, 1);
  assert.equal(terminated[0]!.sessionId, 'sess-p1', 'non-exempt paused stream stopped; VIP exempt');

  // Concurrent limit (limit = 1): second stream by Sam auto-stopped
  sessionsPayload = [
    { sessionKey: 'c1', ratingKey: 'rk-dune', type: 'movie', title: 'Dune: Part Two', User: { id: '500', title: 'Sam' }, Player: { state: 'playing' }, Session: { id: 'sess-c1' }, Media: [{ videoResolution: '1080p' }], viewOffset: 1000, duration: 9000000 },
    { sessionKey: 'c2', ratingKey: 'rk-dune', type: 'movie', title: 'Dune: Part Two', User: { id: '500', title: 'Sam' }, Player: { state: 'playing' }, Session: { id: 'sess-c2' }, Media: [{ videoResolution: '1080p' }], viewOffset: 1000, duration: 9000000 },
  ];
  await watcher2.poll(baseNow + 30 * 60_000);
  assert.ok(terminated.some((t) => t.sessionId === 'sess-c2'), 'second concurrent stream auto-stopped');
}));

test('Features 2, 3, 4: stream inspector, SRT subtitles, artwork/metadata curation, server health, bandwidth & maintenance', { skip: !url && 'DATABASE_URL not set' }, () => withSchema(async (db) => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-sub-'));
  const moviePath = join(dir, 'Dune (2024).mkv');
  await writeFile(moviePath, 'fake-mkv');
  const calls: string[] = [];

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
    if (u.hostname === 'dl.opensubtitles.com') return new Response('1\n00:00:01,000 --> 00:00:03,000\nHello Arrakis\n');
    if (u.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'm2', version: '1.41.4.9463' } });
    if (u.pathname === '/updater/status') return Response.json({ MediaContainer: { Release: [{ version: '1.41.5.9522', added: 1700000000 }] } });
    if (u.pathname === '/statistics/resources') return Response.json({ MediaContainer: { StatisticsResources: [{ at: 1700000000, hostCpuUtilization: 22.5, processCpuUtilization: 5.1, hostMemoryUtilization: 48.0, processMemoryUtilization: 7.2 }] } });
    if (u.pathname === '/statistics/bandwidth') return Response.json({ MediaContainer: { StatisticsBandwidth: [{ at: 1700000000, accountID: 1, lan: true, bytes: 500_000_000 }, { at: 1700000000, accountID: 2, lan: false, bytes: 1_200_000_000 }] } });
    if (u.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie', Location: [{ path: dir }] }] } });
    if (u.pathname === '/library/sections/1/all' && m === 'GET') {
      return Response.json({ MediaContainer: { Metadata: [{ ratingKey: 'rk-gone', type: 'movie', title: 'Gone Film', Media: [{ Part: [{ accessible: false, exists: false, file: '/missing.mkv' }] }] }] } });
    }
    if (u.pathname === '/library/metadata/rk-1') {
      return Response.json({
        MediaContainer: {
          Metadata: [{
            ratingKey: 'rk-1', type: 'movie', title: 'Dune', titleSort: 'Dune', editionTitle: 'IMAX', librarySectionID: '1',
            Media: [{
              id: 'm1', videoResolution: '4k', videoCodec: 'hevc', audioCodec: 'truehd', audioChannels: 8, bitrate: 60000, container: 'mkv',
              Part: [{
                id: 'p1', file: moviePath, size: 42_000_000_000, accessible: true, exists: true,
                Stream: [
                  { id: '1', streamType: 1, codec: 'hevc', DOVIPresent: true },
                  { id: '2', streamType: 2, codec: 'truehd', language: 'English', languageCode: 'eng', channels: 8 },
                  { id: '3', streamType: 3, codec: 'pgs', language: 'English', languageCode: 'eng' },
                ],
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

  try {
    const { rows: [srv] } = await db.query<{ id: string }>(
      `insert into media_server (kind, name, settings) values ('plex', 'Living Room', '{"url":"http://pms:32400","token":"t","machineId":"m2"}') returning id`,
    );
    const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Dune', 2024, now()) returning id`);
    const { rows: [fRow] } = await db.query<{ id: string }>(`insert into file (work_id, path, size) values ($1, $2, 42000000000) returning id`, [w!.id, moviePath]);
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('imdb', 'movie', 'tt15239678', $1), ('tmdb', 'movie', '693134', $1)`, [w!.id]);
    await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '693134', '{"poster_path":"/p1.jpg","backdrop_path":"/b1.jpg"}')`);
    await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, 'rk-1', '1', 'movie', 'Dune', $2, 'matched')`, [srv!.id, w!.id]);

    const app = buildApp({ db, fetch: stubFetch });
    await app.inject({ method: 'PUT', url: '/api/settings/metadata-keys', payload: { opensubtitles: 'os-key-1' } });

    // Feature 2: media-info detects 4K PGS burn-in warning
    const miRes = await app.inject({ method: 'GET', url: `/api/works/${w!.id}/media-info` });
    assert.equal(miRes.statusCode, 200);
    const mi = miRes.json() as { servers: { warnings: { code: string }[]; info: { editionTitle: string } }[]; subtitlesConfigured: boolean };
    assert.equal(mi.subtitlesConfigured, true);
    assert.equal(mi.servers[0]!.info.editionTitle, 'IMAX');
    assert.ok(mi.servers[0]!.warnings.some((x) => x.code === 'burn_in_subs'));

    // Analyze & Refresh actions
    assert.equal((await app.inject({ method: 'POST', url: `/api/works/${w!.id}/plex-action`, payload: { serverId: srv!.id, key: 'rk-1', action: 'analyze' } })).statusCode, 200);
    assert.ok(calls.some((c) => c === 'PUT http://pms:32400/library/metadata/rk-1/analyze'));

    // Subtitle search + download writes .en.srt next to movie
    const subSearch = await app.inject({ method: 'POST', url: `/api/works/${w!.id}/subtitles/search`, payload: { language: 'en' } });
    assert.equal(subSearch.statusCode, 200);
    assert.equal((subSearch.json() as { results: { fileId: number }[] }).results[0]!.fileId, 4242);
    const subDl = await app.inject({ method: 'POST', url: `/api/works/${w!.id}/subtitles/download`, payload: { fileId: 4242, targetFileId: fRow!.id, language: 'en' } });
    assert.equal(subDl.statusCode, 200);
    assert.ok((await readFile(join(dir, 'Dune (2024).en.srt'), 'utf8')).includes('Hello Arrakis'));

    // Feature 3: artwork & metadata push + collection artwork
    const artRes = await app.inject({ method: 'GET', url: `/api/works/${w!.id}/plex-artwork` });
    assert.equal((artRes.json() as { tmdb: { posters: unknown[] } }).tmdb.posters.length, 1);
    assert.equal((await app.inject({ method: 'POST', url: `/api/works/${w!.id}/plex-artwork`, payload: { serverId: srv!.id, key: 'rk-1', kind: 'poster', url: 'https://image.tmdb.org/t/p/original/p1.jpg' } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/works/${w!.id}/plex-metadata`, payload: { serverId: srv!.id, key: 'rk-1', titleSort: 'Dune 2', editionTitle: 'IMAX Enhanced' } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: `/api/collections/${srv!.id}/col-9/artwork`, payload: { kind: 'poster', url: 'https://example.com/leaving.jpg' } })).statusCode, 200);
    assert.ok(calls.some((c) => c.startsWith('POST http://pms:32400/library/metadata/rk-1/posters?url=')));
    assert.ok(calls.some((c) => c.startsWith('PUT http://pms:32400/library/sections/1/all?') && c.includes('editionTitle.value=IMAX+Enhanced')));
    assert.ok(calls.some((c) => c.startsWith('POST http://pms:32400/library/metadata/col-9/posters?url=')));

    // Feature 4: server health, bandwidth, maintenance
    const healthRes = await app.inject({ method: 'GET', url: `/api/media-servers/${srv!.id}/health` });
    assert.equal(healthRes.statusCode, 200);
    const h = healthRes.json() as { version: string; update: { updateAvailable: boolean }; bandwidth: { lanBytes: number; wanBytes: number }; unavailable: { ratingKey: string }[] };
    assert.equal(h.version, '1.41.4.9463');
    assert.equal(h.update.updateAvailable, true);
    assert.equal(h.bandwidth.lanBytes, 500_000_000);
    assert.equal(h.bandwidth.wanBytes, 1_200_000_000);
    assert.equal(h.unavailable[0]!.ratingKey, 'rk-gone');

    const bwRes = await app.inject({ method: 'GET', url: '/api/stats/bandwidth?timespan=4' });
    assert.equal((bwRes.json() as { totalWan: number }).totalWan, 1_200_000_000);

    for (const action of ['empty-trash', 'clean-bundles', 'optimize-db'] as const) {
      assert.equal((await app.inject({ method: 'POST', url: `/api/media-servers/${srv!.id}/maintenance`, payload: { action } })).statusCode, 200);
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
  const plexTvFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const m = init?.method ?? 'GET';
    if (u.pathname === '/api/servers/m5/shared_servers' && m === 'GET') {
      return new Response('<MediaContainer><SharedServer id="sh-9" userID="9009" username="guest1" email="guest@example.com" acceptedAt="1700000000"/></MediaContainer>');
    }
    if (u.pathname === '/api/servers/m5/shared_servers/sh-9' && m === 'DELETE') {
      unshared.push('sh-9');
      return new Response('');
    }
    return new Response('<MediaContainer/>');
  }) as unknown as typeof fetch;

  await setAccountToken(db, 'owner-tok');
  await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home Plex', '{"url":"http://pms:32400","token":"t","machineId":"m5"}')`);

  const app = buildApp({ db, fetch: plexTvFetch });
  // Create admin owner first
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
  const adminCookie = setup.headers['set-cookie'] as string;

  // Create invite with 14-day Plex access expiry
  const invRes = await app.inject({
    method: 'POST', url: '/api/invites', headers: { cookie: adminCookie },
    payload: { note: 'Guest trial', email: 'guest@example.com', days: 7, accessDays: 14 },
  });
  assert.equal(invRes.statusCode, 201);
  const { token } = invRes.json() as { token: string };

  // Redeem invite as guest1
  const red = await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { username: 'guest1', password: 'password123' } });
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

  // Lifecycle lists guest1 as both expiring and inactive (joined 30d ago with 0 plays)
  const lc = await app.inject({ method: 'GET', url: '/api/plex/lifecycle', headers: { cookie: adminCookie } });
  assert.equal(lc.statusCode, 200);
  const lcBody = lc.json() as { expiring: { userId: string }[]; inactive: { userId: string }[] };
  assert.equal(lcBody.expiring[0]!.userId, guest!.id);
  assert.equal(lcBody.inactive[0]!.userId, guest!.id);

  // Move expiry into the past and enforce -> unshares on plex.tv and marks revoked_at
  await db.query(`update plex_share_expiry set expires_at = now() - interval '1 hour' where user_id = $1`, [guest!.id]);
  const enf = await enforceShareExpiries(db, plexTvFetch);
  assert.equal(enf.revoked, 1);
  assert.deepEqual(unshared, ['sh-9']);
}));
