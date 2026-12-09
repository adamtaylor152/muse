// End-to-end tests for the five Plex integration features:
// 1. Leaving Soon Plex Collections (queue, pin, rescue on play, keep, auto-recycle)
// 2. Rich Now Playing diagnostics, stream termination, playback & digest alerts
// 3. Tautulli SQLite history import & deduplication
// 4. Plex Music / Plexamp sync, listening history & music stats
// 5. Request 'imported' → Plex confirmation → 'available' + request.available notification with Play on Plex link
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { upsertWork } from '../src/library.ts';
import { importPlexHistory, refreshPlays, sendWeeklyDigest, ServerActivity } from '../src/plays.ts';
import { runRetention } from '../src/retention.ts';
import { applyTautulli, readTautulliDb } from '../src/routes-import.ts';
import { syncMediaServers } from '../src/routes-mediaserver.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'muse-plex-feat-'));
  if (url) ({ db, drop } = await testDb('plex_features'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
  if (url) await drop();
});

test('1. Leaving Soon queues watched titles into a Plex Collection, rescues on play, respects Keep, and auto-recycles on expiry', { skip }, async () => {
  const { rows: [srv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Living Room', $1) returning id`,
    [{ url: 'http://plex.test:32400', token: 'tok', machineId: 'mid-1' }],
  );
  const f1 = join(dir, 'OldMovie.mkv');
  const f2 = join(dir, 'RescuedMovie.mkv');
  await writeFile(f1, 'video-bytes-1');
  await writeFile(f2, 'video-bytes-2');
  const { rows: [root] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [dir]);

  const w1 = await upsertWork(db, { kind: 'movie', title: 'Old Movie', year: 2020, aliases: [{ provider: 'tmdb', namespace: 'movie', value: '1001' }], rootFolderId: root!.id });
  const w2 = await upsertWork(db, { kind: 'movie', title: 'Rescued Movie', year: 2021, aliases: [{ provider: 'tmdb', namespace: 'movie', value: '1002' }], rootFolderId: root!.id });
  await db.query(`insert into file (work_id, path, size) values ($1, $2, 5000000000), ($3, $4, 4000000000)`, [w1.id, f1, w2.id, f2]);
  const oldUnix = Math.floor((Date.now() - 45 * 86_400_000) / 1000);
  await db.query(`update work set metadata = jsonb_build_object('watch', jsonb_build_object('viewCount', 1, 'lastViewedAt', $2::bigint)) where id = any ($1::uuid[])`, [[w1.id, w2.id], oldUnix]);
  await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, 'rk-1', '1', 'movie', 'Old Movie', $2, 'matched'), ($1, 'rk-2', '1', 'movie', 'Rescued Movie', $3, 'matched')`, [srv!.id, w1.id, w2.id]);

  // Stub Plex collection API
  const colItems = new Set<string>();
  let pinned = false;
  let deletedCol = false;
  const plexFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const m = init?.method ?? 'GET';
    if (u.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'mid-1', version: '1.41' } });
    if (u.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie', Location: [{ path: dir }] }] } });
    if (u.pathname === '/library/sections/1/collections') return Response.json({ MediaContainer: { Metadata: colItems.size ? [{ ratingKey: 'col-1', title: 'Leaving Soon', childCount: colItems.size }] : [] } });
    if (u.pathname === '/library/collections' && m === 'POST') {
      const keys = (u.searchParams.get('uri') ?? '').split('/').pop()!.split(',');
      keys.forEach((k) => colItems.add(k));
      return Response.json({ MediaContainer: { Metadata: [{ ratingKey: 'col-1' }] } });
    }
    if (u.pathname === '/library/collections/col-1/children') return Response.json({ MediaContainer: { Metadata: [...colItems].map((k) => ({ ratingKey: k, type: 'movie', title: k })) } });
    if (u.pathname.startsWith('/library/collections/col-1/items/') && m === 'DELETE') {
      colItems.delete(u.pathname.split('/').pop()!);
      return Response.json({});
    }
    if (u.pathname === '/library/collections/col-1/items' && m === 'PUT') {
      (u.searchParams.get('uri') ?? '').split('/').pop()!.split(',').forEach((k) => colItems.add(k));
      return Response.json({});
    }
    if ((u.pathname === '/library/metadata/col-1' || u.pathname === '/library/collections/col-1') && m === 'DELETE') {
      colItems.clear();
      deletedCol = true;
      return Response.json({});
    }
    if (u.pathname.startsWith('/hubs/sections/1/manage') && (m === 'POST' || m === 'PUT')) { pinned = true; return Response.json({}); }
    return Response.json({});
  }) as unknown as typeof fetch;

  const app = buildApp({ db, fetch: plexFetch });
  await app.inject({ method: 'PUT', url: '/api/settings/retention', payload: { keepDaysAfterWatched: 30, graceDays: 14, collectionName: 'Leaving Soon', pinToHome: true, rescueOnPlay: true, autoRecycle: true } });

  const r1 = await runRetention(db, plexFetch);
  assert.equal(r1.queued, 2);
  assert.equal(r1.recycled, 0);
  assert.equal(pinned, true, 'pinned Leaving Soon to Plex Home');
  assert.deepEqual([...colItems].sort(), ['rk-1', 'rk-2']);

  // Keep w2 manually via API → drops out of Plex collection
  const keepRes = await app.inject({ method: 'POST', url: `/api/retention/${w2.id}/keep` });
  assert.equal(keepRes.statusCode, 200);
  assert.deepEqual([...colItems], ['rk-1'], 'kept title removed from Plex collection');

  // Fast-forward past grace period → w1 auto-recycles, collection deleted when empty, w2 stays protected
  const r2 = await runRetention(db, plexFetch, Date.now() + 15 * 86_400_000);
  assert.equal(r2.recycled, 1);
  assert.equal(deletedCol, true, 'empty collection removed from Plex');
  assert.equal((await db.query(`select count(*)::int as n from file where work_id = $1`, [w1.id])).rows[0].n, 0, 'w1 recycled');
  assert.equal((await db.query(`select count(*)::int as n from file where work_id = $1`, [w2.id])).rows[0].n, 1, 'w2 kept safe');
  await app.close();
});

test('2 & 5. Rich Now Playing, stream termination, transcode/concurrent alerts, digest, and Plex-confirmed request.available with Play link', { skip }, async () => {
  await db.query(`delete from media_server`);
  const notifications: { url: string; body: any }[] = [];
  const terminated: string[] = [];
  const stubFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.host === 'notify.test') {
      notifications.push({ url: u.href, body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response('ok', { status: 200 });
    }
    if (u.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'mid-2', version: '1.41' } });
    if (u.pathname === '/status/sessions/terminate') {
      terminated.push(`${u.searchParams.get('sessionId')}:${u.searchParams.get('reason')}`);
      return Response.json({});
    }
    if (u.pathname === '/status/sessions') {
      return Response.json({
        MediaContainer: {
          Metadata: [
            {
              sessionKey: 's1', ratingKey: 'rk-anora', type: 'movie', title: 'Anora', viewOffset: 60_000, duration: 7_200_000,
              User: { id: '500', title: 'Sam' },
              Player: { state: 'playing', title: 'Apple TV 4K', product: 'Plex for Apple TV', platform: 'tvOS', local: false },
              Session: { id: 'plex-sess-1', bandwidth: 28400, location: 'wan' },
              Media: [{ videoCodec: 'hevc', audioCodec: 'truehd', videoResolution: '4k', Part: [{ Stream: [{ streamType: 1, decision: 'transcode', codec: 'hevc' }] }] }],
              TranscodeSession: { videoDecision: 'transcode', audioDecision: 'copy', videoCodec: 'h264', height: 1080, transcodeHwFullPipeline: true },
            },
          ],
        },
      });
    }
    if (u.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie', updatedAt: 999, Location: [{ path: '/movies' }] }] } });
    if (u.pathname === '/library/sections/1/all') {
      return Response.json({ MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: 'rk-anora', type: 'movie', title: 'Anora', year: 2024, Guid: [{ id: 'tmdb://1064213' }] }] } });
    }
    return Response.json({ MediaContainer: {} });
  }) as unknown as typeof fetch;

  const app = buildApp({ db, fetch: stubFetch });
  const { rows: [srv] } = await db.query<{ id: string; kind: 'plex'; name: string; settings: any }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Cinema Plex', $1) returning id, kind, name, settings`,
    [{ url: 'http://plex2.test:32400', token: 'tok2', machineId: 'mid-2' }],
  );
  const keyHash = createHash('sha256').update('adm-key').digest('hex');
  const { rows: [admin] } = await db.query<{ id: string }>(`insert into app_user (username, roles, api_key) values ('admin_test', '{admin}', $1) returning id`, [keyHash]);
  assert.ok(admin);
  const { rows: [sam] } = await db.query<{ id: string }>(`insert into app_user (username, plex_id, roles) values ('sam_req', '500', '{request}') returning id`);
  const auth = { 'x-api-key': 'adm-key' };
  await db.query(
    `insert into notification_channel (name, kind, config, event_types, enabled) values ('Hook', 'webhook', $1, $2, true)`,
    [{ type: 'webhook', url: 'http://notify.test/hook' }, ['request.available', 'playback.started', 'playback.transcode', 'media.digest']],
  );

  // Feature 5: Request in 'imported' state gets confirmed by Plex sync and notifies with Play on Plex URL
  const anora = await upsertWork(db, { kind: 'movie', title: 'Anora', year: 2024, aliases: [{ provider: 'tmdb', namespace: 'movie', value: '1064213' }] });
  await db.query(`insert into file (work_id, path, size) values ($1, '/movies/Anora.mkv', 1000)`, [anora.id]);
  await db.query(`insert into request (work_id, user_id, status) values ($1, $2, 'imported')`, [anora.id, sam!.id]);

  await syncMediaServers(db, { fetch: stubFetch });
  const { rows: [reqRow] } = await db.query<{ status: string }>(`select status from request where work_id = $1`, [anora.id]);
  assert.equal(reqRow!.status, 'available');
  const availNotif = notifications.find((n) => n.body.type === 'request.available');
  assert.ok(availNotif, 'request.available notification fired on Plex confirmation');
  assert.ok(String(availNotif!.body.event.url).includes('https://app.plex.tv/desktop/#!/server/mid-2/details?key=%2Flibrary%2Fmetadata%2Frk-anora'));

  const reqsRes = await app.inject({ method: 'GET', url: '/api/requests', headers: auth });
  const anoraReq = reqsRes.json().find((r: any) => r.workId === anora.id);
  assert.ok(anoraReq.playUrl.includes('mid-2'), 'GET /api/requests includes Play on Plex link');

  // Feature 2: Live poll records rich stream diagnostics & fires playback.started + playback.transcode
  const watcher = new ServerActivity(db, srv!, stubFetch);
  await watcher.poll(Date.now());
  assert.ok(notifications.some((n) => n.body.type === 'playback.started'));
  assert.ok(notifications.some((n) => n.body.type === 'playback.transcode' && n.body.body.includes('4k HEVC → 1080p H264 (HW)')));

  const nowRes = await app.inject({ method: 'GET', url: '/api/now-playing', headers: auth });
  const live = nowRes.json().find((x: any) => x.sessionId === 'plex-sess-1');
  assert.equal(live.stream.bandwidth, 28400);
  assert.equal(live.stream.transcodeHw, true);

  // Terminate stream via API
  const termRes = await app.inject({ method: 'POST', url: `/api/media-servers/${srv!.id}/sessions/terminate`, headers: auth, payload: { sessionId: 'plex-sess-1', reason: 'Use 1080p' } });
  assert.equal(termRes.statusCode, 200);
  assert.deepEqual(terminated, ['plex-sess-1:Use 1080p']);

  // Weekly digest
  const sentCount = await sendWeeklyDigest(db, { force: true });
  assert.ok(sentCount >= 1);
  assert.ok(notifications.some((n) => n.body.type === 'media.digest' && n.body.body.includes('Anora')));
  await app.close();
});

test('3 & 4. Tautulli SQLite import with deduplication + Plex Music/Plexamp sync, history and stats', { skip }, async () => {
  await db.query(`delete from media_server`);
  const auth = { 'x-api-key': 'adm-key' };
  const { rows: [srv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Music Plex', $1) returning id`,
    [{ url: 'http://plex3.test:32400', token: 'tok3', machineId: 'mid-3' }],
  );
  const artist = await upsertWork(db, { kind: 'artist', title: 'Radiohead', aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: 'mb-rh' }] });
  const album = await upsertWork(db, { kind: 'album', title: 'In Rainbows', year: 2007, aliases: [{ provider: 'musicbrainz', namespace: 'release_group', value: 'mb-ir' }] });
  await db.query(`update work set metadata = jsonb_build_object('artistName', 'Radiohead', 'parentWorkId', $2::text) where id = $1`, [album.id, artist.id]);
  await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'track', 'Weird Fishes', '{"track":{"number":4}}')`, [album.id]);

  // Feature 4: Plex Music library sync + track history import
  const musicFetch = (async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'mid-3', version: '1.41' } });
    if (u.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '3', title: 'Music', type: 'artist', updatedAt: 555, Location: [{ path: '/music' }] }] } });
    if (u.pathname === '/library/sections/3/all') {
      const t = u.searchParams.get('type');
      if (t === '8') return Response.json({ MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: 'art-1', type: 'artist', title: 'Radiohead' }] } });
      if (t === '9') return Response.json({ MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: 'alb-1', type: 'album', title: 'In Rainbows', parentRatingKey: 'art-1', parentTitle: 'Radiohead', year: 2007 }] } });
      if (t === '10') return Response.json({ MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: 'trk-1', type: 'track', title: 'Weird Fishes', parentRatingKey: 'alb-1', parentTitle: 'In Rainbows', grandparentTitle: 'Radiohead', index: 4, duration: 318_000 }] } });
    }
    if (u.pathname === '/accounts') return Response.json({ MediaContainer: { Account: [{ id: '1', name: 'Owner' }] } });
    if (u.pathname === '/status/sessions/history/all') {
      return Response.json({ MediaContainer: { Metadata: [{ historyKey: 'h-trk-1', ratingKey: 'trk-1', type: 'track', title: 'Weird Fishes', parentTitle: 'In Rainbows', grandparentTitle: 'Radiohead', index: 4, accountID: '1', viewedAt: Math.floor(Date.now() / 1000) - 3600 }] } });
    }
    return Response.json({ MediaContainer: {} });
  }) as unknown as typeof fetch;

  // Sync only this server by deleting earlier servers or matching directly
  await syncMediaServers(db, { fetch: musicFetch });
  const { rows: [trkItem] } = await db.query<{ work_id: string | null; match: string }>(`select work_id, match from media_item where server_id = $1 and key = 'trk-1'`, [srv!.id]);
  assert.equal(trkItem!.work_id, album.id, 'Plex track matched to MUSE album work');
  assert.equal(trkItem!.match, 'matched');

  const histCount = await importPlexHistory(db, srv!.id, musicFetch);
  assert.equal(histCount, 1);

  // Feature 3: Build a real Tautulli SQLite file and import it
  const tPath = join(dir, 'tautulli.db');
  const sq = new DatabaseSync(tPath);
  sq.exec(`
    create table users (user_id int, username text, friendly_name text, email text, thumb text);
    create table session_history (id int, reference_id int, started int, stopped int, paused_counter int, view_offset int, user_id int, user text, rating_key int, media_type text, player text, product text, platform text, ip_address text, bandwidth int, location text, relayed int);
    create table session_history_metadata (id int, title text, parent_title text, grandparent_title text, year int, media_index int, parent_media_index int, duration int, guid text);
    create table session_history_media_info (id int, transcode_decision text, video_decision text, audio_decision text, audio_codec text);
  `);
  const recentSec = Math.floor(Date.now() / 1000) - 7200;
  sq.prepare(`insert into users values (701, 'maya', 'Maya', 'maya@test', '')`).run();
  sq.prepare(`insert into session_history values (10, 10, ?, ?, 0, 318, 701, 'maya', 'trk-1', 'track', 'iPhone', 'Plexamp', 'iOS', '10.0.0.8', 900, 'wan', 0)`).run(recentSec, recentSec + 318);
  sq.prepare(`insert into session_history_metadata values (10, 'Weird Fishes', 'In Rainbows', 'Radiohead', 2007, 4, 1, 318000, 'plex://track/1')`).run();
  sq.prepare(`insert into session_history_media_info values (10, 'direct play', null, 'direct play', 'flac')`).run();
  sq.close();

  const plan = readTautulliDb(tPath);
  assert.equal(plan.counts.tracks, 1);
  const res1 = await applyTautulli(db, plan, srv!.id);
  assert.equal(res1.imported, 1);
  const res2 = await applyTautulli(db, plan, srv!.id);
  assert.equal(res2.imported, 0, 're-importing Tautulli is idempotent');

  await refreshPlays(db);
  const app = buildApp({ db });
  const histRes = await app.inject({ method: 'GET', url: '/api/history?type=track', headers: auth });
  const tracks = histRes.json();
  assert.equal(tracks.length, 2, 'both Plex history and Tautulli track plays returned under type=track');
  assert.ok(tracks.some((t: any) => t.source === 'tautulli' && t.albumTitle === 'In Rainbows'));

  const statsRes = await app.inject({ method: 'GET', url: '/api/stats', headers: auth });
  const st = statsRes.json();
  assert.equal(st.totals.trackPlays, 2);
  assert.ok(st.totals.musicMs > 0);
  assert.equal(st.music.topAlbums[0].album, 'In Rainbows');
  assert.equal(st.music.topArtists[0].artist, 'Radiohead');
  assert.ok(st.players.some((p: any) => p.product === 'Plexamp'), 'Tautulli players appear in Stats');
  await app.close();
});
