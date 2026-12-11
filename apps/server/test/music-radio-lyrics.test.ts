import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { interleaveRadioTracks, sidecarLrcPath } from '../src/music-power.ts';

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const url = process.env.DATABASE_URL;

test('interleaveRadioTracks avoids back-to-back artist repeats and sidecarLrcPath strips audio extension', () => {
  assert.equal(sidecarLrcPath('/music/Radiohead/01 15 Step.flac'), '/music/Radiohead/01 15 Step.lrc');
  const mixed = interleaveRadioTracks([
    { artist: 'Radiohead', title: 'A1' },
    { artist: 'Radiohead', title: 'A2' },
    { artist: 'Thom Yorke', title: 'B1' },
    { artist: 'Thom Yorke', title: 'B2' },
    { artist: 'Atoms for Peace', title: 'C1' },
  ], 5);
  assert.equal(mixed.length, 5);
  for (let i = 1; i < mixed.length; i++) {
    assert.notEqual(mixed[i]!.artist, mixed[i - 1]!.artist);
  }
});

test('Local .lrc sidecar editor overrides LRCLIB and Smart Radio builds interleaved library + discovery queues', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_mrad_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const dir = mkdtempSync(join(tmpdir(), 'muse-lrc-'));
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }

    const pw = await hashPassword('password123');
    await db.query(
      `insert into app_user (username, password_hash, roles, api_key) values ('admin', $1, '{admin}', $2)`,
      [pw, hashToken('key-admin')],
    );

    const { rows: [w1] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status, metadata)
       values ('album', 'In Rainbows', 2007, now(), 'active', '{"artistName":"Radiohead"}'::jsonb) returning id`,
    );
    const { rows: [w2] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status, metadata)
       values ('album', 'The Eraser', 2006, now(), 'active', '{"artistName":"Thom Yorke"}'::jsonb) returning id`,
    );
    const audio1 = join(dir, '01 15 Step.flac');
    const audio2 = join(dir, '01 The Eraser.flac');
    writeFileSync(audio1, Buffer.alloc(1024, 1));
    writeFileSync(audio2, Buffer.alloc(1024, 2));

    const { rows: [u1] } = await db.query<{ id: string }>(`insert into unit (work_id, kind, title) values ($1, 'track', '15 Step') returning id`, [w1!.id]);
    const { rows: [u2] } = await db.query<{ id: string }>(`insert into unit (work_id, kind, title) values ($1, 'track', 'The Eraser') returning id`, [w2!.id]);
    const { rows: [f1] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size) values ($1, array[$2::uuid], $3, 1024) returning id`,
      [w1!.id, u1!.id, audio1],
    );
    await db.query(
      `insert into file (work_id, unit_ids, path, size) values ($1, array[$2::uuid], $3, 1024)`,
      [w2!.id, u2!.id, audio2],
    );

    const artistMbid = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
    const simMbid = '8ed2e0b3-aa4c-4e13-bec3-dc7393ed4d6b';
    const fakeFetch: typeof fetch = async (input) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (href.includes('similar-artists')) {
        return new Response(JSON.stringify([
          { artist_mbid: simMbid, name: 'Thom Yorke', score: 95 },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (href.includes('/popularity/top-recordings-for-artist/')) {
        return new Response(JSON.stringify([
          { recording_mbid: '33333333-3333-3333-3333-333333333333', recording_name: 'Nude', artist_name: 'Radiohead', release_name: 'In Rainbows' },
          { recording_mbid: '44444444-4444-4444-4444-444444444444', recording_name: 'Black Swan', artist_name: 'Thom Yorke', release_name: 'The Eraser' },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const app = await buildApp({ db, fetch: fakeFetch });

    // 1. Save local .lrc sidecar and verify GET /api/music/lyrics prefers local sidecar over LRCLIB
    const putLrc = await app.inject({
      method: 'PUT',
      url: `/api/music/lyrics/local/${f1!.id}`,
      headers: { 'x-api-key': 'key-admin' },
      payload: { text: '[00:05.00] How come I end up where I started\n[00:10.00] How come I end up where I went wrong' },
    });
    assert.equal(putLrc.statusCode, 200);
    assert.equal(putLrc.json().isSynced, true);
    assert.equal(existsSync(sidecarLrcPath(audio1)), true);
    assert.ok(readFileSync(sidecarLrcPath(audio1), 'utf8').includes('[00:05.00]'));

    const getLrc = (await app.inject({
      method: 'GET',
      url: `/api/music/lyrics?artist=Radiohead&title=15+Step&fileId=${f1!.id}`,
      headers: { 'x-api-key': 'key-admin' },
    })).json();
    assert.equal(getLrc.found, true);
    assert.equal(getLrc.source, 'local');
    assert.ok(getLrc.syncedLyrics.includes('How come I end up where I started'));

    // 2. Smart Radio returns interleaved library full tracks + ListenBrainz discovery tracks
    const radio = (await app.inject({
      method: 'GET',
      url: `/api/music/radio?artistMbid=${artistMbid}&artist=Radiohead&limit=10`,
      headers: { 'x-api-key': 'key-admin' },
    })).json();
    assert.equal(radio.seedLabel, 'Radiohead Radio');
    assert.ok(radio.ownedCount >= 2);
    assert.ok(radio.totalTracks >= 3);
    assert.ok(radio.tracks.some((t: { fileId: string | null }) => t.fileId === f1!.id));

    await app.close();
  } finally {
    await db.query(`drop schema if exists ${schema} cascade`);
    await db.end();
    rmSync(dir, { recursive: true, force: true });
  }
});
