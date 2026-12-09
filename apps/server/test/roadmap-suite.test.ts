import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Tmdb } from '@muse/metadata';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';
import { ServerActivity } from '../src/plays.ts';
import { syncLeavingSoonCollections } from '../src/retention.ts';
import { fetchMissingSubtitles, subtitlePathFor } from '../src/subtitles.ts';

const url = process.env.DATABASE_URL;
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function withDb(fn: (db: pg.Pool) => Promise<void>) {
  const schema = `roadmap_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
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

test('Feature 1: MusicBrainz album search, music request, and approval workflow', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const MB_ARTIST = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
  const MB_ALBUM = '6e335887-60ba-38f0-95af-fae7774336bf';
  const stubFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u.includes('/release-group?query=')) {
      return jsonRes({
        'release-groups': [{
          id: MB_ALBUM,
          title: 'In Rainbows',
          'primary-type': 'Album',
          'secondary-types': [],
          'first-release-date': '2007-10-10',
          'artist-credit': [{ name: 'Radiohead', artist: { id: MB_ARTIST, name: 'Radiohead' } }],
        }],
      });
    }
    if (u.includes(`/release-group/${MB_ALBUM}`)) {
      return jsonRes({
        id: MB_ALBUM,
        title: 'In Rainbows',
        'primary-type': 'Album',
        'secondary-types': [],
        'first-release-date': '2007-10-10',
        'artist-credit': [{ name: 'Radiohead', artist: { id: MB_ARTIST, name: 'Radiohead' } }],
      });
    }
    return new Response('not found', { status: 404 });
  };

  await withDb(async (db) => {
    const app = buildApp({ db, fetch: stubFetch });
    const adminSetup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const adminCookie = adminSetup.headers['set-cookie']!.toString().split(';')[0]!;
    await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: adminCookie }, payload: { username: 'sam', password: 'password123', roles: ['request'] } });
    const samLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'sam', password: 'password123' } });
    const samCookie = samLogin.headers['set-cookie']!.toString().split(';')[0]!;

    // Search albums via MusicBrainz
    const search = await app.inject({ method: 'GET', url: '/api/music/search?q=In%20Rainbows&type=album', headers: { cookie: samCookie } });
    assert.equal(search.statusCode, 200);
    const hits = search.json() as { mbid: string; title: string; artistName: string; coverUrl: string; inLibrary: boolean }[];
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.mbid, MB_ALBUM);
    assert.equal(hits[0]!.artistName, 'Radiohead');
    assert.ok(hits[0]!.coverUrl.includes(MB_ALBUM));
    assert.equal(hits[0]!.inLibrary, false);

    // Non-admin user requests the album → pending
    const created = await app.inject({
      method: 'POST',
      url: '/api/requests/music',
      headers: { cookie: samCookie },
      payload: { type: 'album', mbid: MB_ALBUM, title: 'In Rainbows', artistName: 'Radiohead', year: 2007, note: 'FLAC please!' },
    });
    assert.equal(created.statusCode, 201);
    const reqRow = created.json() as { id: string; status: string; artistName: string; posterPath: string };
    assert.equal(reqRow.status, 'pending');
    assert.equal(reqRow.artistName, 'Radiohead');
    assert.ok(reqRow.posterPath.includes(MB_ALBUM));

    // Admin approves the music request → adds album + enqueues track sync & search
    const approved = await app.inject({ method: 'POST', url: `/api/requests/${reqRow.id}/approve`, headers: { cookie: adminCookie }, payload: {} });
    assert.equal(approved.statusCode, 200);
    const { rows: jobs } = await db.query<{ kind: string }>(`select kind from job order by kind`);
    assert.ok(jobs.some((j) => j.kind === 'sync-album-tracks'));
    assert.ok(jobs.some((j) => j.kind === 'search-work'));
    await app.close();
  });
});

test('Feature 2: Automated background subtitle policy & missing SRT fetch', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-subs-'));
  try {
    const videoPath = join(dir, 'Spirited.Away.2001.2160p.mkv');
    await writeFile(videoPath, 'fake-video');

    let downloadCalls = 0;
    const stubFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.startsWith('https://api.opensubtitles.com/api/v1/subtitles')) {
        return jsonRes({
          data: [
            { attributes: { language: 'en', release: 'Spirited.Away.SDH', hearing_impaired: true, download_count: 5000, ratings: 9, from_trusted: true, files: [{ file_id: 101 }] } },
            { attributes: { language: 'en', release: 'Spirited.Away.Clean', hearing_impaired: false, download_count: 2000, ratings: 8, from_trusted: true, files: [{ file_id: 202 }] } },
          ],
        });
      }
      if (u.startsWith('https://api.opensubtitles.com/api/v1/download')) {
        downloadCalls++;
        return jsonRes({ link: 'https://cdn.opensubtitles.test/202.srt' });
      }
      if (u === 'https://cdn.opensubtitles.test/202.srt') {
        return new Response('1\n00:00:01,000 --> 00:00:03,000\nClean English SRT\n', { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    await withDb(async (db) => {
      const app = buildApp({ db, fetch: stubFetch });
      const adminSetup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
      const adminCookie = adminSetup.headers['set-cookie']!.toString().split(';')[0]!;

      await app.inject({ method: 'PUT', url: '/api/settings/metadata-keys', headers: { cookie: adminCookie }, payload: { opensubtitles: 'os-key-1' } });
      const putPol = await app.inject({
        method: 'PUT',
        url: '/api/settings/subtitles',
        headers: { cookie: adminCookie },
        payload: { enabled: true, languages: ['en'], fix4kBurnIn: true, hearingImpaired: false },
      });
      assert.equal(putPol.statusCode, 200);
      assert.equal(putPol.json().enabled, true);

      const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Spirited Away', 2001, now()) returning id`);
      await db.query(`insert into external_id (provider, namespace, value, work_id) values ('imdb', 'movie', 'tt0245429', $1)`, [w!.id]);
      await db.query(`insert into file (work_id, path, size) values ($1, $2, 1024)`, [w!.id, videoPath]);

      // First pass downloads the clean non-HI SRT
      const run1 = await app.inject({ method: 'POST', url: '/api/subtitles/sync', headers: { cookie: adminCookie }, payload: {} });
      assert.equal(run1.statusCode, 200);
      assert.equal(run1.json().downloaded, 1);
      assert.equal(downloadCalls, 1);
      const saved = await readFile(subtitlePathFor(videoPath, 'en'), 'utf8');
      assert.ok(saved.includes('Clean English SRT'));

      // Second pass skips because .en.srt already exists on disk
      const run2 = await fetchMissingSubtitles(db, stubFetch, { force: true });
      assert.equal(run2.downloaded, 0);
      assert.equal(run2.skipped, 1);
      assert.equal(downloadCalls, 1);
      await app.close();
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Feature 3: Request override rules + single-episode TV request monitoring', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const stubTmdbFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u.includes('/tv/99999/season/1')) {
      return jsonRes({
        season_number: 1,
        episodes: [
          { id: 9001, season_number: 1, episode_number: 1, name: 'Pilot', air_date: '2024-01-01' },
          { id: 9002, season_number: 1, episode_number: 2, name: 'Second', air_date: '2024-01-08' },
          { id: 9003, season_number: 1, episode_number: 3, name: 'Third', air_date: '2024-01-15' },
        ],
      });
    }
    if (u.includes('/tv/99999')) {
      return jsonRes({
        id: 99999,
        name: 'Anime Saga',
        first_air_date: '2024-01-01',
        original_language: 'ja',
        genres: [{ id: 16, name: 'Animation' }],
        seasons: [{ season_number: 1, name: 'Season 1', episode_count: 3 }],
        external_ids: { tvdb_id: 555111 },
      });
    }
    return new Response('not found', { status: 404 });
  };

  await withDb(async (db) => {
    const tmdb = new Tmdb({ apiKey: 'test', fetch: stubTmdbFetch });
    const app = buildApp({ db, tmdb, fetch: stubTmdbFetch });
    const adminSetup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const adminCookie = adminSetup.headers['set-cookie']!.toString().split(';')[0]!;
    await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: adminCookie }, payload: { username: 'jordan', password: 'password123', roles: ['request'] } });
    const jordanLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'jordan', password: 'password123' } });
    const jordanCookie = jordanLogin.headers['set-cookie']!.toString().split(';')[0]!;

    const { rows: [animeTarget] } = await db.query<{ id: string }>(`insert into quality_target (name, config) values ('Anime 1080p', '{}') returning id`);
    const { rows: [animeRoot] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ('/media/anime', 'series') returning id`);

    // Create override rule: Japanese Animation TV → Anime 1080p + /media/anime + auto-approve
    const ruleRes = await app.inject({
      method: 'POST',
      url: '/api/request-rules',
      headers: { cookie: adminCookie },
      payload: {
        name: 'Anime Routing',
        mediaType: 'tv',
        genres: ['Animation'],
        languages: ['ja'],
        targetId: animeTarget!.id,
        rootFolderId: animeRoot!.id,
        autoApprove: true,
      },
    });
    assert.equal(ruleRes.statusCode, 201);
    const ruleId = ruleRes.json().id as string;

    // Regular user requests ONLY S01E02 — rule auto-approves, sets target & root, and monitors ONLY episode 2!
    const reqRes = await app.inject({
      method: 'POST',
      url: '/api/requests',
      headers: { cookie: jordanCookie },
      payload: { type: 'tv', tmdbId: 99999, episodes: { '1': [2] } },
    });
    assert.equal(reqRes.statusCode, 201);
    const body = reqRes.json() as { status: string; workId: string; episodes: Record<string, number[]> };
    assert.equal(body.status, 'approved');
    assert.deepEqual(body.episodes, { '1': [2] });

    const { rows: [w] } = await db.query<{ target_id: string; root_folder_id: string }>(`select target_id, root_folder_id from work where id = $1`, [body.workId]);
    assert.equal(w!.target_id, animeTarget!.id);
    assert.equal(w!.root_folder_id, animeRoot!.id);

    const { rows: eps } = await db.query<{ ep: number; monitored: boolean }>(
      `select (numbering->'aired'->>'episode')::int as ep, monitored from unit where work_id = $1 and kind = 'episode' order by 1`,
      [body.workId],
    );
    assert.deepEqual(eps, [
      { ep: 1, monitored: false },
      { ep: 2, monitored: true },
      { ep: 3, monitored: false },
    ]);

    // Update & delete rule CRUD
    const upd = await app.inject({ method: 'PUT', url: `/api/request-rules/${ruleId}`, headers: { cookie: adminCookie }, payload: { enabled: false } });
    assert.equal(upd.statusCode, 200);
    assert.equal(upd.json().enabled, false);
    const del = await app.inject({ method: 'DELETE', url: `/api/request-rules/${ruleId}`, headers: { cookie: adminCookie } });
    assert.equal(del.statusCode, 204);
    await app.close();
  });
});

test('Feature 4: Jellyfin server parity (stop policy, Leaving Soon BoxSet, stream inspector, health & maintenance)', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const jfCalls: { method: string; path: string; body?: string }[] = [];
  const stubJfFetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    jfCalls.push({ method: init?.method ?? 'GET', path: u.pathname + u.search, body: typeof init?.body === 'string' ? init.body : undefined });
    if (u.pathname === '/Sessions') {
      return jsonRes([{
        Id: 'jf-sess-1',
        UserId: 'jf-u1',
        UserName: 'alex',
        DeviceName: 'Roku',
        Client: 'Jellyfin Roku',
        RemoteEndPoint: '198.51.100.5',
        PlayState: { IsPaused: false, PositionTicks: 100_000_000, PlayMethod: 'Transcode', SubtitleStreamIndex: 2 },
        TranscodingInfo: { IsVideoDirect: false, IsAudioDirect: true, VideoCodec: 'h264', Width: 1920, Height: 1080, Bitrate: 8_000_000, HardwareAccelerationType: 'nvenc' },
        NowPlayingItem: {
          Id: 'jf-item-1',
          Type: 'Movie',
          Name: 'Blade Runner',
          RunTimeTicks: 70_000_000_000,
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'hevc', Width: 3840, Height: 2160 },
            { Type: 'Audio', Index: 1, Codec: 'eac3', Channels: 6 },
            { Type: 'Subtitle', Index: 2, Codec: 'pgssub', Language: 'eng' },
          ],
        },
      }]);
    }
    if (u.pathname.startsWith('/Sessions/jf-sess-1/')) return new Response(null, { status: 204 });
    if (u.pathname === '/MediaSegments/jf-item-1') return jsonRes({ Items: [] });
    if (u.pathname === '/Items' && u.searchParams.get('IncludeItemTypes') === 'BoxSet') return jsonRes({ Items: [] });
    if (u.pathname === '/Collections' && init?.method === 'POST') return jsonRes({ Id: 'box-leave' });
    if (u.pathname === '/Items' && u.searchParams.get('Ids') === 'jf-item-1') {
      return jsonRes({
        Items: [{
          Id: 'jf-item-1',
          Type: 'Movie',
          Name: 'Blade Runner',
          MediaSources: [{
            Id: 'ms-1',
            Path: '/movies/BladeRunner.mkv',
            MediaStreams: [
              { Type: 'Video', Index: 0, Codec: 'hevc', Width: 3840, Height: 2160, VideoRangeType: 'HDR10' },
              { Type: 'Subtitle', Index: 1, Codec: 'pgssub', Language: 'eng' },
            ],
          }],
        }],
      });
    }
    if (u.pathname === '/System/Info') return jsonRes({ Id: 'jf-1', ServerName: 'Home Jellyfin', Version: '10.10.6', OperatingSystemDisplayName: 'Linux' });
    if (u.pathname === '/Library/VirtualFolders') return jsonRes([{ ItemId: 'lib-1', Name: 'Movies', CollectionType: 'movies', Locations: ['/movies'] }]);
    if (u.pathname === '/ScheduledTasks') return jsonRes([{ Id: 'task-cache', Name: 'Clean Cache', Key: 'CleanCache', State: 'Idle' }]);
    if (u.pathname === '/ScheduledTasks/Running/task-cache') return new Response(null, { status: 204 });
    if (u.pathname === '/Library/Refresh') return new Response(null, { status: 204 });
    return new Response('not found', { status: 404 });
  };

  await withDb(async (db) => {
    const app = buildApp({ db, fetch: stubJfFetch });
    const adminSetup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const adminCookie = adminSetup.headers['set-cookie']!.toString().split(';')[0]!;

    const { rows: [srv] } = await db.query<{ id: string }>(
      `insert into media_server (kind, name, settings) values ('jellyfin', 'Home Jellyfin', $1) returning id`,
      [{ url: 'http://jf.local:8096', apiKey: 'secret-key' }],
    );
    const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Blade Runner', 1982, now()) returning id`);
    await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, 'jf-item-1', 'lib-1', 'movie', 'Blade Runner', $2, 'matched')`, [srv!.id, w!.id]);

    // 1. Automated 4K transcode stop policy works on Jellyfin!
    await app.inject({
      method: 'PUT',
      url: '/api/settings/playback',
      headers: { cookie: adminCookie },
      payload: { guard4kTranscode: 'stop', dryRun: false },
    });
    const activity = new ServerActivity(db, { id: srv!.id, kind: 'jellyfin', name: 'Home Jellyfin', settings: { url: 'http://jf.local:8096', apiKey: 'secret-key' } }, stubJfFetch);
    await activity.poll(Date.now());
    assert.ok(jfCalls.some((c) => c.path === '/Sessions/jf-sess-1/Message' && c.method === 'POST'));
    assert.ok(jfCalls.some((c) => c.path === '/Sessions/jf-sess-1/Playing/Stop' && c.method === 'POST'));

    // 2. Manual terminate route works on Jellyfin
    const term = await app.inject({
      method: 'POST',
      url: `/api/media-servers/${srv!.id}/sessions/terminate`,
      headers: { cookie: adminCookie },
      payload: { sessionId: 'jf-sess-1', reason: 'Maintenance' },
    });
    assert.equal(term.statusCode, 200);

    // 3. Leaving Soon sync creates a BoxSet collection on Jellyfin
    await db.query(`insert into retention_item (work_id, status, expires_at, reason) values ($1, 'queued', now() + interval '7 days', 'Watched 90 days ago')`, [w!.id]);
    const sync = await syncLeavingSoonCollections(db, stubJfFetch);
    assert.equal(sync.synced, 1);
    assert.ok(jfCalls.some((c) => c.method === 'POST' && c.path.startsWith('/Collections') && c.path.includes('Leaving+Soon')));

    // 4. Stream inspector works on Jellyfin & detects 4K PGS burn-in warning
    const info = await app.inject({ method: 'GET', url: `/api/works/${w!.id}/media-info`, headers: { cookie: adminCookie } });
    assert.equal(info.statusCode, 200);
    const srvInfo = info.json().servers[0];
    assert.equal(srvInfo.serverKind, 'jellyfin');
    assert.ok(srvInfo.warnings.some((x: { code: string }) => x.code === 'burn_in_subs'));

    // 5. Server health & maintenance work on Jellyfin
    const health = await app.inject({ method: 'GET', url: `/api/media-servers/${srv!.id}/health`, headers: { cookie: adminCookie } });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().version, '10.10.6');
    assert.equal(health.json().tasks[0].name, 'Clean Cache');

    const maint = await app.inject({
      method: 'POST',
      url: `/api/media-servers/${srv!.id}/maintenance`,
      headers: { cookie: adminCookie },
      payload: { action: 'clean-cache' },
    });
    assert.equal(maint.statusCode, 200);
    assert.ok(jfCalls.some((c) => c.path === '/ScheduledTasks/Running/task-cache'));

    await app.close();
  });
});
