import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { classifyAudioQuality } from '../src/music-power.ts';

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const url = process.env.DATABASE_URL;

test('classifyAudioQuality identifies Hi-Res, Lossless, High-bitrate, and Standard lossy tiers', () => {
  const hiRes = classifyAudioQuality({ musicFormat: 'flac', bitDepth: 24, sampleRateKhz: 96, bitrateKbps: 2800, path: '/music/01.flac' });
  assert.equal(hiRes.tier, 'hires');
  assert.equal(hiRes.label, 'Hi-Res 24/96 FLAC');
  assert.equal(hiRes.isLossless, true);
  assert.equal(hiRes.upgradeEligible, false);

  const cdFlac = classifyAudioQuality({ musicFormat: 'flac', bitDepth: 16, sampleRateKhz: 44.1, path: '/music/01.flac' });
  assert.equal(cdFlac.tier, 'lossless');
  assert.equal(cdFlac.label, 'FLAC 16/44.1');
  assert.equal(cdFlac.isLossless, true);
  assert.equal(cdFlac.upgradeEligible, false);

  const mp3High = classifyAudioQuality({ musicFormat: 'mp3', bitrateKbps: 320, path: '/music/01.mp3' });
  assert.equal(mp3High.tier, 'high');
  assert.equal(mp3High.label, 'MP3 320');
  assert.equal(mp3High.isLossless, false);
  assert.equal(mp3High.upgradeEligible, true);

  const mp3Std = classifyAudioQuality({ path: '/music/01.mp3', bitrateKbps: 192 });
  assert.equal(mp3Std.tier, 'standard');
  assert.equal(mp3Std.label, 'MP3 192');
  assert.equal(mp3Std.upgradeEligible, true);
});

test('POST /api/music/albums/:id/upgrade-lossless queues lossless search for admins and creates idempotent request for requesters', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_mdeep_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }

    const pw = await hashPassword('password123');
    await db.query(
      `insert into app_user (username, password_hash, roles, api_key) values ('admin', $1, '{admin}', $2)`,
      [pw, hashToken('key-admin')],
    );
    await db.query(
      `insert into app_user (username, password_hash, roles, api_key) values ('member', $1, '{request}', $2)`,
      [pw, hashToken('key-member')],
    );

    const { rows: [target] } = await db.query<{ id: string }>(
      `insert into quality_target (name, config) values ('Lossless FLAC', '{"mediaType":"music"}'::jsonb) returning id`,
    );
    const { rows: [work] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, monitored, metadata)
       values ('album', 'Discovery', 2001, now(), false, '{"artistName":"Daft Punk"}'::jsonb) returning id`,
    );
    await db.query(
      `insert into file (work_id, path, size, facts)
       values ($1, '/music/Daft Punk/Discovery/01 One More Time.mp3', 9500000, '{"mediaInfo":{"musicFormat":"mp3","bitrateKbps":192}}'::jsonb)`,
      [work!.id],
    );

    const app = await buildApp({ db });

    // Non-admin requester creates a lossless upgrade request (and second call is idempotent).
    const req1 = await app.inject({
      method: 'POST',
      url: `/api/music/albums/${work!.id}/upgrade-lossless`,
      headers: { 'x-api-key': 'key-member' },
    });
    assert.equal(req1.statusCode, 201);
    const body1 = req1.json();
    assert.equal(body1.mode, 'requested');
    assert.equal(body1.alreadyRequested, false);

    const req2 = await app.inject({
      method: 'POST',
      url: `/api/music/albums/${work!.id}/upgrade-lossless`,
      headers: { 'x-api-key': 'key-member' },
    });
    assert.equal(req2.statusCode, 200);
    assert.equal(req2.json().alreadyRequested, true);

    // Admin assigns the Lossless FLAC target, enables monitoring, and enqueues a search job.
    const adm = await app.inject({
      method: 'POST',
      url: `/api/music/albums/${work!.id}/upgrade-lossless`,
      headers: { 'x-api-key': 'key-admin' },
    });
    assert.equal(adm.statusCode, 200);
    assert.equal(adm.json().mode, 'searching');
    assert.equal(adm.json().targetName, 'Lossless FLAC');

    const { rows: [updatedWork] } = await db.query<{ monitored: boolean; target_id: string | null }>(
      `select monitored, target_id from work where id = $1`,
      [work!.id],
    );
    assert.equal(updatedWork?.monitored, true);
    assert.equal(updatedWork?.target_id, target!.id);

    const { rows: jobs } = await db.query<{ kind: string; payload: { workId?: string; lossless?: boolean } }>(
      `select kind, payload from job where kind = 'search-work'`,
    );
    assert.ok(jobs.some((j) => j.payload.workId === work!.id && j.payload.lossless === true));

    await app.close();
  } finally {
    await db.query(`drop schema if exists ${schema} cascade`);
    await db.end();
  }
});
