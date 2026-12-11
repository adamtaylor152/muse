import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';

const url = process.env.DATABASE_URL;

test('Milestone 3: ELRC word-sync detection, per-track lyric offsets, offline manifests, and idempotent batch scrobble flush', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_m3_${process.pid}_${Date.now()}`;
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
    dir = await mkdtemp(join(tmpdir(), 'muse-m3-'));

    const client = await pool.connect();
    try { await migrate(client); } finally { client.release(); }
    app = await buildApp({ db: pool });

    const { rows: [root] } = await pool.query<{ id: string }>(
      `insert into root_folder (kind, path) values ('music', $1) returning id`,
      [dir],
    );
    const { rows: [album] } = await pool.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status, root_folder_id, metadata)
       values ('album', 'Midnight Signals', 2026, now(), 'active', $1, $2::jsonb) returning id`,
      [root!.id, JSON.stringify({ artistName: 'Velvet Pulse' })],
    );
    const albumMbid = '11111111-2222-3333-4444-555555555555';
    await pool.query(
      `insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'release_group', $1, $2)`,
      [albumMbid, album!.id],
    );
    const { rows: [unit1] } = await pool.query<{ id: string }>(
      `insert into unit (work_id, kind, title, numbering, metadata)
       values ($1, 'track', 'Neon Horizon', '{"disc":1,"track":1}'::jsonb, '{"lengthMs":215000}'::jsonb) returning id`,
      [album!.id],
    );

    const audioPath = join(dir, '01-neon-horizon.flac');
    const lrcPath = join(dir, '01-neon-horizon.lrc');
    await writeFile(audioPath, Buffer.alloc(1024 * 64, 0));
    await writeFile(
      lrcPath,
      '[00:05.00] <00:05.00>Neon <00:05.50>lights <00:06.10>across <00:06.70>the <00:07.00>bay\n[00:10.00] <00:10.00>Drifting <00:10.80>into <00:11.40>day\n',
      'utf8',
    );

    const { rows: [file1] } = await pool.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts)
       values ($1, array[$2::uuid], $3, 65536, '{"mediaInfo":{"musicFormat":"FLAC","audioBitDepth":24,"audioSampleRateKhz":96,"bitrateKbps":2800}}'::jsonb) returning id`,
      [album!.id, unit1!.id, audioPath],
    );

    // 1. Before saving an override, offsetMs is null (distinct from explicit 0)
    const lyricsBefore = await app.inject({
      method: 'GET',
      url: `/api/music/lyrics?artist=Velvet+Pulse&title=Neon+Horizon&fileId=${file1!.id}`,
    });
    assert.equal(lyricsBefore.statusCode, 200);
    assert.equal(lyricsBefore.json().offsetMs, null);
    assert.equal(lyricsBefore.json().offsetUnavailable, false);
    assert.equal(lyricsBefore.json().hasWordSync, true);

    // Save non-zero offset and verify GET returns it
    const offPut = await app.inject({
      method: 'PUT',
      url: `/api/music/lyrics/offset/${file1!.id}`,
      payload: { offsetMs: -450 },
    });
    assert.equal(offPut.statusCode, 200);
    assert.equal(offPut.json().offsetMs, -450);

    const lyricsRes = await app.inject({
      method: 'GET',
      url: `/api/music/lyrics?artist=Velvet+Pulse&title=Neon+Horizon&fileId=${file1!.id}`,
    });
    assert.equal(lyricsRes.statusCode, 200);
    assert.equal(lyricsRes.json().offsetMs, -450);

    // Saving explicit 0 persists 0 so embedded LRC [offset:+500] stays overridden after reload
    const offZero = await app.inject({
      method: 'PUT',
      url: `/api/music/lyrics/offset/${file1!.id}`,
      payload: { offsetMs: 0 },
    });
    assert.equal(offZero.statusCode, 200);
    const lyricsZero = await app.inject({
      method: 'GET',
      url: `/api/music/lyrics?artist=Velvet+Pulse&title=Neon+Horizon&fileId=${file1!.id}`,
    });
    assert.equal(lyricsZero.json().offsetMs, 0);

    // Tag-only ELRC line with no timed word text reports hasWordSync: false
    await writeFile(lrcPath, '[00:01.00]<00:01.00>\n[00:05.00]Plain timed line\n', 'utf8');
    const tagOnlyRes = await app.inject({
      method: 'GET',
      url: `/api/music/lyrics?artist=Velvet+Pulse&title=Neon+Horizon&fileId=${file1!.id}`,
    });
    assert.equal(tagOnlyRes.json().hasWordSync, false);

    // 2. Offline manifests: album (verify valid Cover Art Archive URL, not function source!), liked, and playlist
    const albumManifest = await app.inject({
      method: 'GET',
      url: `/api/music/offline/manifest?kind=album&mbid=${albumMbid}&profile=high`,
    });
    assert.equal(albumManifest.statusCode, 200);
    const am = albumManifest.json();
    assert.equal(am.bundleKey, `album:${albumMbid}`);
    assert.equal(am.profile, 'high');
    assert.equal(am.totalTracks, 1);
    assert.ok(typeof am.coverUrl === 'string' && am.coverUrl.startsWith('https://coverartarchive.org/'), `Expected valid cover URL, got ${am.coverUrl}`);
    assert.equal(am.tracks[0].coverUrl, am.coverUrl);
    assert.equal(am.tracks[0].fileId, file1!.id);
    assert.equal(am.tracks[0].streamUrl, `api/music/stream/${file1!.id}?profile=high`);
    assert.equal(am.tracks[0].audioMetaUrl, `api/music/tracks/${file1!.id}/audio-meta`);
    assert.ok(am.tracks[0].lyricsUrl.includes(`fileId=${file1!.id}`));
    assert.ok(am.totalBytesEstimate > 0);

    const likeRes = await app.inject({
      method: 'PUT',
      url: '/api/music/likes',
      payload: {
        kind: 'track',
        targetId: `file:${file1!.id}`,
        title: 'Neon Horizon',
        artistName: 'Velvet Pulse',
        albumTitle: 'Midnight Signals',
        fileId: file1!.id,
        workId: album!.id,
      },
    });
    assert.equal(likeRes.statusCode, 200);

    const likedManifest = await app.inject({
      method: 'GET',
      url: '/api/music/offline/manifest?kind=liked&profile=original',
    });
    assert.equal(likedManifest.statusCode, 200);
    assert.equal(likedManifest.json().tracks[0].streamUrl, `api/music/stream/${file1!.id}`);
    assert.ok(likedManifest.json().coverUrl.startsWith('https://coverartarchive.org/'));

    const plRes = await app.inject({
      method: 'POST',
      url: '/api/music/playlists',
      payload: {
        title: 'Flight Mix',
        isShared: true,
        tracks: [{ fileId: file1!.id, title: 'Neon Horizon', artistName: 'Velvet Pulse', albumTitle: 'Midnight Signals' }],
      },
    });
    assert.equal(plRes.statusCode, 201);
    const plId = plRes.json().id as string;

    const plManifest = await app.inject({
      method: 'GET',
      url: `/api/music/offline/manifest?kind=playlist&id=${plId}&profile=medium`,
    });
    assert.equal(plManifest.statusCode, 200);
    assert.equal(plManifest.json().tracks[0].streamUrl, `api/music/stream/${file1!.id}?profile=medium`);

    // 3. Idempotent batch offline scrobble flush + uppercase UUID normalization
    const playId = 'play_offline_idempotent_001';
    const batchPayload = {
      plays: [
        {
          playId,
          fileId: file1!.id.toUpperCase(),
          listenedMs: 180_000,
          durationMs: 215_000,
          title: 'Neon Horizon',
          artistName: 'Velvet Pulse',
          albumTitle: 'Midnight Signals',
          playedAt: new Date(Date.now() - 60_000).toISOString(),
        },
        {
          playId: 'play_offline_missing_002',
          fileId: '00000000-0000-0000-0000-000000000000',
          listenedMs: 60_000,
        },
      ],
    };
    const batchRes1 = await app.inject({ method: 'POST', url: '/api/music/scrobble-play/batch', payload: batchPayload });
    assert.equal(batchRes1.statusCode, 200);
    assert.deepEqual(batchRes1.json(), { recorded: 1, skipped: 1 });

    // Retrying the exact same playId does NOT create a duplicate play_event row!
    const batchRes2 = await app.inject({ method: 'POST', url: '/api/music/scrobble-play/batch', payload: batchPayload });
    assert.equal(batchRes2.statusCode, 200);
    assert.deepEqual(batchRes2.json(), { recorded: 0, skipped: 1 });

    const { rows: playRows } = await pool.query<{ decision: string; title: string }>(
      `select decision, title from play_event where item_key = $1`,
      [`file:${file1!.id}`],
    );
    assert.equal(playRows.length, 1);
    assert.equal(playRows[0]!.decision, 'offline cache');
    assert.equal(playRows[0]!.title, 'Neon Horizon');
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
