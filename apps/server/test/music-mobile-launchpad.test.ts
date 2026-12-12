import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import {
  MUSIC_PROTOCOL_VERSION,
  parseMobilePairingUri,
  type AutomotiveSearchResponse,
  type AutomotiveTreeResponse,
  type BatchOfflineManifestResponse,
  type MobileAuthSessionResponse,
  type MobilePairingCreateResponse,
  type MusicDeltaSyncResponse,
  type ServerDiscoveryInfo,
} from '@muse/music-protocol';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';

const url = process.env.DATABASE_URL;

test('Milestone M6: Mobile Launchpad (Discovery, QR Pairing, Bearer/Refresh Rotation, Delta Sync, Batch Offline & Automotive Trees)', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_m6_${process.pid}_${Date.now()}`;
  let schemaCreated = false;
  let pool: pg.Pool | undefined;
  let dir: string | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;

  try {
    const adminClient = new pg.Client({ connectionString: url });
    await adminClient.connect();
    try {
      await adminClient.query(`create schema ${schema}`);
      schemaCreated = true;
    } finally {
      await adminClient.end();
    }

    const sep = url!.includes('?') ? '&' : '?';
    pool = new pg.Pool({ connectionString: `${url}${sep}options=-csearch_path=${schema},public` });
    dir = await mkdtemp(join(tmpdir(), 'muse-m6-'));

    const client = await pool.connect();
    try { await migrate(client); } finally { client.release(); }

    app = await buildApp({ db: pool, allowLoopbackSpeakers: true });

    // 1. Public discovery before setup
    const discBefore = await app.inject({ method: 'GET', url: '/api/v1/music/mobile/discovery' });
    assert.equal(discBefore.statusCode, 200);
    const d0 = discBefore.json<ServerDiscoveryInfo>();
    assert.equal(d0.protocolVersion, MUSIC_PROTOCOL_VERSION);
    assert.equal(d0.authRequired, false);
    assert.ok(d0.serverId.startsWith('muse-srv-'));

    // Create admin + regular household member
    const adminPw = await hashPassword('admin-secret-123');
    const memberPw = await hashPassword('member-secret-123');
    const { rows: [adminUser] } = await pool.query<{ id: string }>(
      `insert into app_user (username, email, password_hash, roles) values ('alice', 'alice@example.com', $1, '{admin}') returning id`,
      [adminPw],
    );
    const { rows: [memberUser] } = await pool.query<{ id: string }>(
      `insert into app_user (username, email, password_hash, roles) values ('bob', 'bob@example.com', $1, '{request}') returning id`,
      [memberPw],
    );

    const discAfter = await app.inject({ method: 'GET', url: '/api/v1/music/mobile/discovery' });
    assert.equal(discAfter.json<ServerDiscoveryInfo>().authRequired, true);

    // Protected endpoints reject unauthenticated requests
    const unauthSync = await app.inject({ method: 'GET', url: '/api/v1/music/sync' });
    assert.equal(unauthSync.statusCode, 401);
    const unauthPair = await app.inject({ method: 'POST', url: '/api/v1/music/mobile/pair', payload: {} });
    assert.equal(unauthPair.statusCode, 401);

    // 2. Direct Mobile Login (Admin + Member)
    const loginAdmin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mobile/login',
      payload: {
        username: 'alice',
        password: 'admin-secret-123',
        clientDeviceId: 'ios-alice-iphone',
        deviceName: "Alice's iPhone",
        platform: 'ios',
        appVersion: '1.0.0',
      },
    });
    assert.equal(loginAdmin.statusCode, 200);
    const aliceSession = loginAdmin.json<MobileAuthSessionResponse>();
    assert.equal(aliceSession.user?.username, 'alice');
    assert.ok(aliceSession.accessToken.startsWith('muse_ma_'));
    assert.ok(aliceSession.refreshToken.startsWith('muse_mr_'));

    const loginMember = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mobile/login',
      payload: {
        username: 'bob',
        password: 'member-secret-123',
        clientDeviceId: 'android-bob-pixel',
        deviceName: "Bob's Pixel",
        platform: 'android',
        appVersion: '1.0.0',
      },
    });
    assert.equal(loginMember.statusCode, 200);
    const bobSession = loginMember.json<MobileAuthSessionResponse>();
    assert.equal(bobSession.user?.username, 'bob');

    // 3. Single-Use QR Pairing flow (Member creates QR -> pairs iPad -> second redeem fails)
    const createPair = await app.inject({
      method: 'POST',
      url: '/api/v1/music/mobile/pair',
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
      payload: { serverName: 'Home Muse', lanUrl: 'http://192.168.1.50:4000', publicUrl: 'https://music.example.com' },
    });
    assert.equal(createPair.statusCode, 201);
    const pairPayload = createPair.json<MobilePairingCreateResponse>();
    const parsedUri = parseMobilePairingUri(pairPayload.qrUri);
    assert.ok(parsedUri);
    assert.equal(parsedUri.code, pairPayload.code);
    assert.equal(parsedUri.lanUrl, 'http://192.168.1.50:4000');
    assert.equal(parsedUri.publicUrl, 'https://music.example.com');

    const redeem1 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mobile/pair/redeem',
      payload: {
        code: pairPayload.code,
        clientDeviceId: 'ipados-bob-ipad',
        deviceName: "Bob's iPad",
        platform: 'ipados',
      },
    });
    assert.equal(redeem1.statusCode, 200);
    const ipadSession = redeem1.json<MobileAuthSessionResponse>();
    assert.equal(ipadSession.user?.id, memberUser!.id);

    // Second redeem of same code must fail!
    const redeem2 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mobile/pair/redeem',
      payload: {
        code: pairPayload.code,
        clientDeviceId: 'ios-attacker',
        deviceName: 'Attacker',
        platform: 'ios',
      },
    });
    assert.equal(redeem2.statusCode, 401);

    // 4. Refresh Token Rotation + Replay-Theft Family Revocation
    const rotated = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mobile/refresh',
      payload: { refreshToken: ipadSession.refreshToken, appVersion: '1.0.1' },
    });
    assert.equal(rotated.statusCode, 200);
    const ipadSession2 = rotated.json<MobileAuthSessionResponse>();
    assert.notEqual(ipadSession2.accessToken, ipadSession.accessToken);
    assert.notEqual(ipadSession2.refreshToken, ipadSession.refreshToken);

    // Old access token is immediately rejected, new one works
    const oldAccessCheck = await app.inject({
      method: 'GET',
      url: '/api/v1/music/mobile/devices',
      headers: { authorization: `Bearer ${ipadSession.accessToken}` },
    });
    assert.equal(oldAccessCheck.statusCode, 401);

    const newAccessCheck = await app.inject({
      method: 'GET',
      url: '/api/v1/music/mobile/devices',
      headers: { authorization: `Bearer ${ipadSession2.accessToken}` },
    });
    assert.equal(newAccessCheck.statusCode, 200);

    // Replaying the already-rotated refresh token revokes the ENTIRE device family!
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/mobile/refresh',
      payload: { refreshToken: ipadSession.refreshToken },
    });
    assert.equal(replay.statusCode, 401);

    // Even the newer access token from that compromised family is now rejected!
    const afterReplayCheck = await app.inject({
      method: 'GET',
      url: '/api/v1/music/mobile/devices',
      headers: { authorization: `Bearer ${ipadSession2.accessToken}` },
    });
    assert.equal(afterReplayCheck.statusCode, 401);

    // 5. Device Ownership & Revocation
    const bobRevokeAlice = await app.inject({
      method: 'DELETE',
      url: `/api/v1/music/mobile/devices/${aliceSession.deviceId}`,
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(bobRevokeAlice.statusCode, 403);

    // 6. Seed Library Data (Artist, Album, Track + Audio Analysis, Shared + Private Playlists, Likes, Radio, Lyric Offset)
    const { rows: [root] } = await pool.query<{ id: string }>(`insert into root_folder (kind, path) values ('music', $1) returning id`, [dir]);
    const { rows: [artist] } = await pool.query<{ id: string }>(
      `insert into work (kind, title, added_at, status, root_folder_id, metadata)
       values ('artist', 'M83', now(), 'active', $1, '{"genres":["Electronic"]}'::jsonb) returning id`,
      [root!.id],
    );
    const { rows: [album] } = await pool.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status, root_folder_id, metadata)
       values ('album', 'Hurry Up', 2011, now(), 'active', $1, '{"artistName":"M83","genres":["Electronic"]}'::jsonb) returning id`,
      [root!.id],
    );
    const audioPath = join(dir, '01-midnight-city.flac');
    await writeFile(audioPath, Buffer.from('fLaC' + 'A'.repeat(2048)));
    const { rows: [file1] } = await pool.query<{ id: string }>(
      `insert into file (work_id, path, size, facts) values ($1, $2, 2052, '{"mediaInfo":{"musicFormat":"FLAC","audioBitDepth":24,"audioSampleRateKhz":96,"bitrateKbps":2400}}'::jsonb) returning id`,
      [album!.id, audioPath],
    );
    await pool.query(
      `insert into audio_analysis (file_id, track_lufs, track_gain_db, intro_end_sec, outro_start_sec, duration_sec, waveform_peaks)
       values ($1, -9.5, -4.5, 7.2, 235.1, 243.0, ARRAY[12, 88, 220, 140])`,
      [file1!.id],
    );
    await pool.query(
      `insert into music_like (owner_key, user_id, kind, target_id, rating, title, artist_name, album_title, file_id, work_id, duration_ms)
       values ($1, $2, 'track', $3, 5, 'Midnight City', 'M83', 'Hurry Up', $4, $5, 243000)`,
      [memberUser!.id, memberUser!.id, `file:${file1!.id}`, file1!.id, album!.id],
    );
    const { rows: [sharedPl] } = await pool.query<{ id: string }>(
      `insert into music_playlist (owner_id, title, is_shared, pinned) values ($1, 'Night Drive', true, true) returning id`,
      [adminUser!.id],
    );
    await pool.query(
      `insert into music_playlist_track (playlist_id, position, work_id, file_id, title, artist_name, album_title, duration_ms)
       values ($1, 0, $2, $3, 'Midnight City', 'M83', 'Hurry Up', 243000)`,
      [sharedPl!.id, album!.id, file1!.id],
    );
    const { rows: [privatePl] } = await pool.query<{ id: string }>(
      `insert into music_playlist (owner_id, title, is_shared) values ($1, 'Alice Secret', false) returning id`,
      [adminUser!.id],
    );
    const { rows: [radioRow] } = await pool.query<{ id: string }>(
      `insert into music_radio_station (user_id, name, stream_url, country, codec, bitrate)
       values ($1, 'KEXP 90.3 FM', 'https://kexp.example.org/stream.mp3', 'US', 'MP3', 128) returning id`,
      [memberUser!.id],
    );
    await pool.query(
      `insert into music_lyric_offset (file_id, offset_ms, updated_by) values ($1, -250, $2)`,
      [file1!.id, memberUser!.id],
    );

    // Bearer auth streams owned audio directly!
    const streamRes = await app.inject({
      method: 'GET',
      url: `/api/music/stream/${file1!.id}`,
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(streamRes.statusCode, 200);
    assert.equal(streamRes.rawPayload.length, 2052);

    // 7. Full Cold-Start Sync -> Incremental Delta Sync + Deletion Tombstones
    const syncFullRes = await app.inject({
      method: 'GET',
      url: '/api/v1/music/sync?limit=250',
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(syncFullRes.statusCode, 200);
    const syncFull = syncFullRes.json<MusicDeltaSyncResponse>();
    assert.equal(syncFull.protocolVersion, MUSIC_PROTOCOL_VERSION);
    assert.equal(syncFull.mode, 'full');
    assert.equal(syncFull.hasMore, false);
    assert.equal(syncFull.tracks.length, 1);
    assert.equal(syncFull.tracks[0]?.hiRes, true);
    assert.equal(syncFull.tracks[0]?.analysis?.introEndSec, 7.2);
    assert.deepEqual(syncFull.tracks[0]?.analysis?.waveformPeaks, [12, 88, 220, 140]);
    assert.equal(syncFull.albums.length, 1);
    assert.equal(syncFull.artists.length, 1);
    assert.equal(syncFull.playlists.length, 1, 'Private admin playlist must not leak to member sync');
    assert.equal(syncFull.playlists[0]?.title, 'Night Drive');
    assert.equal(syncFull.likes.length, 1);
    assert.equal(syncFull.radioStations.length, 1);
    assert.equal(syncFull.lyricOffsets[0]?.offsetMs, -250);

    // Delete Bob's radio station and liked song -> triggers automatic tombstones!
    await pool.query(`delete from music_radio_station where id = $1`, [radioRow!.id]);
    await pool.query(`delete from music_like where owner_key = $1 and target_id = $2`, [memberUser!.id, `file:${file1!.id}`]);

    const syncDeltaRes = await app.inject({
      method: 'GET',
      url: `/api/v1/music/sync?cursor=${encodeURIComponent(syncFull.nextCursor)}`,
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(syncDeltaRes.statusCode, 200);
    const syncDelta = syncDeltaRes.json<MusicDeltaSyncResponse>();
    assert.equal(syncDelta.mode, 'delta');
    assert.ok(syncDelta.tombstones.some((t) => t.entityType === 'radio' && t.entityId === radioRow!.id));
    assert.ok(syncDelta.tombstones.some((t) => t.entityType === 'like' && t.entityId === `track:file:${file1!.id}`));

    // 8. Batch Offline Manifest (Deduplicates tracks across playlist + album & filters private playlist)
    const batchRes = await app.inject({
      method: 'POST',
      url: '/api/v1/music/offline/manifest/batch',
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
      payload: {
        profile: 'high',
        format: 'aac',
        items: [
          { kind: 'playlist', id: sharedPl!.id },
          { kind: 'album', id: album!.id },
          { kind: 'playlist', id: privatePl!.id },
        ],
      },
    });
    assert.equal(batchRes.statusCode, 200);
    const batch = batchRes.json<BatchOfflineManifestResponse>();
    assert.equal(batch.bundles.length, 2);
    assert.equal(batch.missingBundles.length, 1);
    assert.equal(batch.totalUniqueTracks, 1, 'Shared track across playlist and album should be deduplicated');
    assert.ok(batch.uniqueTracks[0]?.streamUrl.includes('profile=high&format=aac'));
    assert.ok(batch.uniqueTracks[0]?.etag.startsWith(`${file1!.id}:high:aac:`));

    // 9. Apple CarPlay & Android Auto Browse Tree + Voice Search
    const rootTree = await app.inject({
      method: 'GET',
      url: '/api/v1/music/automotive/tree',
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(rootTree.statusCode, 200);
    const rootNodes = rootTree.json<AutomotiveTreeResponse>().nodes;
    assert.equal(rootNodes.length, 6);
    assert.ok(rootNodes.some((n) => n.id === 'tab:daily-mixes'));

    const albumTree = await app.inject({
      method: 'GET',
      url: `/api/v1/music/automotive/tree?parentId=${encodeURIComponent(`album:${album!.id}`)}`,
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(albumTree.statusCode, 200);
    assert.equal(albumTree.json<AutomotiveTreeResponse>().nodes[0]?.fileId, file1!.id);

    const artistTree = await app.inject({
      method: 'GET',
      url: `/api/v1/music/automotive/tree?parentId=${encodeURIComponent(`artist:${artist!.id}`)}`,
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(artistTree.statusCode, 200);
    assert.equal(artistTree.json<AutomotiveTreeResponse>().nodes[0]?.title, 'Hurry Up');

    const voiceSearch = await app.inject({
      method: 'GET',
      url: '/api/v1/music/automotive/search?q=M83',
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(voiceSearch.statusCode, 200);
    const vs = voiceSearch.json<AutomotiveSearchResponse>();
    assert.ok(vs.nodes.some((n) => n.kind === 'track' && n.fileId === file1!.id));
    assert.ok(vs.nodes.some((n) => n.kind === 'album' && n.title === 'Hurry Up'));

    // Self-revoke Bob's device and verify Bearer token stops working immediately
    const selfRevoke = await app.inject({
      method: 'DELETE',
      url: `/api/v1/music/mobile/devices/${bobSession.deviceId}`,
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(selfRevoke.statusCode, 200);
    const afterRevoke = await app.inject({
      method: 'GET',
      url: '/api/v1/music/sync',
      headers: { authorization: `Bearer ${bobSession.accessToken}` },
    });
    assert.equal(afterRevoke.statusCode, 401);
  } finally {
    if (app) await app.close().catch(() => undefined);
    if (pool) await pool.end().catch(() => undefined);
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    if (schemaCreated) {
      const cleanup = new pg.Client({ connectionString: url });
      await cleanup.connect().catch(() => undefined);
      await cleanup.query(`drop schema if exists ${schema} cascade`).catch(() => undefined);
      await cleanup.end().catch(() => undefined);
    }
  }
});
