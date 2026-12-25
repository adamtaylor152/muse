import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { assertPlainMedia, resolveBin } from '../src/bins.ts';
import { migrate } from '../src/migrate.ts';
import {
  analyzeAudioFile,
  computeGainDb,
  computeSweetFadeDuration,
  computeWaveformAndFadeCues,
  parseEbur128Summary,
  resolveTranscodeSpec,
} from '../src/music-audio.ts';
import { buildFfmpegSurgeryArgs } from '../src/music-surgery.ts';
import { testDb } from './db.ts';

const execFileP = promisify(execFile);
const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const url = process.env.DATABASE_URL;

function makeSynthWav(sampleRate: number, seconds: number, amp = 0.5): Buffer {
  const numSamples = Math.floor(sampleRate * seconds);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    // Soft intro (first 1.5s) and soft outro tail (last 2s) so Sweet Fade cue detection is exercised!
    const env = t < 1.5 ? 0.05 : t > seconds - 2.0 ? 0.04 : 1.0;
    const sample = Math.round(Math.sin(2 * Math.PI * 440 * t) * 32767 * amp * env);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

test('parseEbur128Summary, computeGainDb, computeWaveformAndFadeCues, computeSweetFadeDuration & resolveTranscodeSpec', () => {
  const sampleStderr = `
    [Parsed_ebur128_0 @ 0x1] Summary:

      Integrated loudness:
        I:         -9.4 LUFS
        Threshold: -19.8 LUFS

      Loudness range:
        LRA:         6.3 LU
        Threshold: -29.9 LUFS
        LRA low:   -14.2 LUFS
        LRA high:   -7.9 LUFS

      True peak:
        Peak:       -0.4 dBFS
  `;
  const parsed = parseEbur128Summary(sampleStderr);
  assert.equal(parsed.integratedLufs, -9.4);
  assert.equal(parsed.loudnessRange, 6.3);
  assert.equal(parsed.truePeakDb, -0.4);

  assert.equal(computeGainDb(-9.4), -4.6);
  assert.equal(computeGainDb(-20), 6);
  assert.equal(computeGainDb(-40), 12); // clamped
  assert.equal(computeGainDb(10), -18); // clamped
  assert.equal(computeGainDb(null), null);

  // Build 10s of 4kHz mono PCM with 1.5s quiet intro and 2s quiet outro
  const wav = makeSynthWav(4000, 10, 0.7);
  const pcm = wav.subarray(44);
  const wf = computeWaveformAndFadeCues(pcm, 4000, 200);
  assert.equal(wf.peaks.length, 200);
  assert.equal(wf.durationSec, 10);
  assert.ok(Math.max(...wf.peaks) >= 250, 'peaks normalized to 255');
  assert.ok(wf.introEndSec >= 1.0 && wf.introEndSec <= 2.2, `introEndSec=${wf.introEndSec}`);
  assert.ok(wf.outroStartSec >= 7.5 && wf.outroStartSec <= 8.5, `outroStartSec=${wf.outroStartSec}`);

  const overlap = computeSweetFadeDuration({ outroStartSec: 175.5, durationSec: 180 }, { introEndSec: 2.0 });
  assert.equal(overlap, 5.5);

  assert.equal(resolveTranscodeSpec({ profile: 'original' }), null);
  assert.equal(resolveTranscodeSpec({ profile: 'medium' })?.format, 'opus');
  assert.equal(resolveTranscodeSpec({ profile: 'medium' })?.bitrateKbps, 160);
  assert.equal(resolveTranscodeSpec({ format: 'mp3', bitrate: 128 })?.mime, 'audio/mpeg');
});

test('Audio analysis worker, album loudness rollup, audio-meta API, adaptive transcoding & OpenSubsonic ReplayGain', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_maudio_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const tmp = await mkdtemp(join(tmpdir(), 'muse-audio-test-'));
  const prevCacheDir = process.env.MUSE_CACHE_DIR;
  process.env.MUSE_CACHE_DIR = join(tmp, 'cache');

  let hasFfmpeg = false;
  try {
    await execFileP(resolveBin('ffmpeg'), ['-version'], { timeout: 3000 });
    hasFfmpeg = true;
  } catch { /* fallback assertions without ffmpeg */ }

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }

    const pw = await hashPassword('password123');
    await db.query(
      `insert into app_user (username, password_hash, roles, api_key) values ('alice', $1, '{admin}', $2), ('bob', $1, '{request}', $3)`,
      [pw, hashToken('key-alice'), hashToken('key-bob')],
    );

    const wav1Path = join(tmp, '01-loud.wav');
    const wav2Path = join(tmp, '02-soft.wav');
    await writeFile(wav1Path, makeSynthWav(16000, 6, 0.7));
    await writeFile(wav2Path, makeSynthWav(16000, 6, 0.25));

    const { rows: [album] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, metadata, added_at, status)
       values ('album', 'Signal Test', 2026, '{"artistName":"Muse Synth","artistMbid":"11111111-1111-1111-1111-111111111111"}', now(), 'active')
       returning id`,
    );
    await db.query(
      `insert into external_id (work_id, provider, namespace, value, status)
       values ($1, 'musicbrainz', 'release_group', '22222222-2222-2222-2222-222222222222', 'current')`,
      [album!.id],
    );
    const { rows: [u1] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, numbering, title, metadata) values ($1, 'track', '{"disc":1,"track":1}', 'Track One', '{"lengthMs":6000,"recordingMbid":"33333333-3333-3333-3333-333333333333"}') returning id`,
      [album!.id],
    );
    const { rows: [u2] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, numbering, title, metadata) values ($1, 'track', '{"disc":1,"track":2}', 'Track Two', '{"lengthMs":6000}') returning id`,
      [album!.id],
    );
    const { rows: [f1] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts) values ($1, array[$2::uuid], $3, 200000, '{"lossless":true,"mediaInfo":{"musicFormat":"wav","audioBitDepth":16,"audioSampleRateKhz":16}}') returning id`,
      [album!.id, u1!.id, wav1Path],
    );
    const { rows: [f2] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts) values ($1, array[$2::uuid], $3, 200000, '{"lossless":true,"mediaInfo":{"musicFormat":"wav","audioBitDepth":16,"audioSampleRateKhz":16}}') returning id`,
      [album!.id, u2!.id, wav2Path],
    );

    const app = await buildApp({ db });
    const adminHeaders = { 'x-api-key': 'key-alice' };
    const bobHeaders = { 'x-api-key': 'key-bob' };

    // 1. Initial audio-analysis status shows 2 pending files
    const st0 = (await app.inject({ method: 'GET', url: '/api/music/audio-analysis/status', headers: adminHeaders })).json();
    assert.equal(st0.totalFiles, 2);
    assert.equal(st0.analyzedFiles, 0);
    assert.equal(st0.pendingFiles, 2);

    // Non-admin cannot trigger scan
    const bobScan = await app.inject({ method: 'POST', url: '/api/music/audio-analysis/scan', headers: bobHeaders });
    assert.equal(bobScan.statusCode, 403);

    // 1b. audio-meta returns entity navigation IDs (artistMbid, albumMbid, recordingMbid, albumTitle, artistName, year)
    const navMeta = (await app.inject({ method: 'GET', url: `/api/music/tracks/${f1!.id}/audio-meta`, headers: adminHeaders })).json();
    assert.equal(navMeta.artistMbid, '11111111-1111-1111-1111-111111111111');
    assert.equal(navMeta.albumMbid, '22222222-2222-2222-2222-222222222222');
    assert.equal(navMeta.recordingMbid, '33333333-3333-3333-3333-333333333333');
    assert.equal(navMeta.artistName, 'Muse Synth');
    assert.equal(navMeta.albumTitle, 'Signal Test');
    assert.equal(navMeta.year, 2026);
    assert.equal(navMeta.trackNumber, 1);
    assert.equal(navMeta.discNumber, 1);
    assert.equal(navMeta.trackCount, 2);

    // 2. Run analysis (or direct analyzeAudioFile) when ffmpeg is available
    if (hasFfmpeg) {
      const a1 = await analyzeAudioFile(db, f1!.id);
      const a2 = await analyzeAudioFile(db, f2!.id);
      assert.ok(a1 && a2);
      assert.equal(a1.waveformPeaks?.length, 200);
      assert.ok(typeof a1.trackLufs === 'number' && typeof a2.trackLufs === 'number');
      assert.ok(a1.trackLufs > a2.trackLufs, 'louder wav has higher LUFS than softer wav');
      assert.ok(typeof a2.albumLufs === 'number' && typeof a2.albumGainDb === 'number', 'album rollup populated');

      const metaRes = (await app.inject({ method: 'GET', url: `/api/music/tracks/${f1!.id}/audio-meta`, headers: adminHeaders })).json();
      assert.equal(metaRes.analyzed, true);
      assert.equal(metaRes.analysis.waveformPeaks.length, 200);
      assert.ok(typeof metaRes.analysis.albumLufs === 'number');

      // 3. Adaptive transcode + HTTP Range seeking on cached MP3 output
      const trRes = await app.inject({
        method: 'GET',
        url: `/api/music/stream/${f1!.id}?format=mp3&bitrate=128`,
        headers: { ...adminHeaders, range: 'bytes=0-1023' },
      });
      assert.equal(trRes.statusCode, 206);
      assert.ok(String(trRes.headers['x-muse-stream-mode']).startsWith('transcode:mp3:128'));
      assert.equal(trRes.headers['content-type'], 'audio/mpeg');
      assert.equal(trRes.rawPayload.length, 1024);

      // 4. OpenSubsonic exposes replayGain & transcodeOffset extension
      // An app password is made from the person's own browser session, not with an API key.
      const signedIn = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'password123' } });
      const credRes = await app.inject({
        method: 'POST',
        url: '/api/me/subsonic-credentials',
        headers: { cookie: String(signedIn.headers['set-cookie']).split(';')[0]! },
        payload: { password: 'subsonic-test-pass' },
      });
      assert.equal(credRes.statusCode, 200);
      const extRes = (await app.inject({
        method: 'GET',
        url: '/rest/getOpenSubsonicExtensions.view?u=alice&p=subsonic-test-pass&v=1.16.1&c=test&f=json',
      })).json();
      const extNames = (extRes['subsonic-response'].openSubsonicExtensions as { name: string }[]).map((e) => e.name);
      assert.ok(extNames.includes('transcodeOffset'));

      const songRes = (await app.inject({
        method: 'GET',
        url: `/rest/getSong.view?u=alice&p=subsonic-test-pass&v=1.16.1&c=test&f=json&id=${f1!.id}`,
      })).json();
      const rg = songRes['subsonic-response'].song.replayGain;
      assert.ok(rg && typeof rg.trackGain === 'number' && typeof rg.albumGain === 'number', 'OpenSubsonic song includes replayGain');
    }

    await app.close();
  } finally {
    if (prevCacheDir === undefined) delete process.env.MUSE_CACHE_DIR;
    else process.env.MUSE_CACHE_DIR = prevCacheDir;
    await db.end();
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    const dropPool = new pg.Pool({ connectionString: url });
    await dropPool.query(`drop schema if exists ${schema} cascade`);
    await dropPool.end();
  }
});

test('a library file that is really a playlist is not followed to another file or to the network', { skip: !url && 'DATABASE_URL not set' }, async (t) => {
  try { await execFileP(resolveBin('ffmpeg'), ['-version'], { timeout: 3000 }); } catch { return t.skip('ffmpeg is not installed'); }
  const { db, drop } = await testDb('maudio_local');
  const tmp = await mkdtemp(join(tmpdir(), 'muse-audio-local-'));
  let asked = 0;
  const web = createServer((_req, res) => { asked++; res.end(makeSynthWav(8000, 1)); });
  await new Promise<void>((done) => web.listen(0, '127.0.0.1', done));
  try {
    const real = join(tmp, 'elsewhere.wav');
    await writeFile(real, makeSynthWav(8000, 1));
    const { rows: [album] } = await db.query<{ id: string }>(`insert into work (kind, title, added_at, status) values ('album', 'Not Music', now(), 'active') returning id`);
    const port = (web.address() as { port: number }).port;
    for (const [name, target] of [['local.m3u8', real], ['remote.m3u8', `http://127.0.0.1:${port}/a.wav`]] as const) {
      const path = join(tmp, name);
      await writeFile(path, `#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:1,\n${target}\n#EXT-X-ENDLIST\n`);
      const { rows: [f] } = await db.query<{ id: string }>(`insert into file (work_id, path, size) values ($1, $2, 1) returning id`, [album!.id, path]);
      const got = await analyzeAudioFile(db, f!.id);
      assert.deepEqual([got?.trackLufs ?? null, got?.durationSec || 0], [null, 0], `${name}: nothing was read from what it points at`);
    }
    assert.equal(asked, 0, 'nothing was fetched');
    // Tools that open media themselves are not given such a file at all; real sound is let through.
    for (const name of ['local.m3u8', 'remote.m3u8']) await assert.rejects(assertPlainMedia(join(tmp, name)), name);
    await assertPlainMedia(real);
    assert.equal(asked, 0, 'nothing was fetched');
    const args = buildFfmpegSurgeryArgs('embed-cover', { path: '/m/a.flac' } as Parameters<typeof buildFfmpegSurgeryArgs>[1], '/m/out.flac', { coverPath: '/m/cover.jpg' });
    for (const [i, arg] of args.entries()) if (arg === '-i') assert.deepEqual(args.slice(i - 2, i), ['-protocol_whitelist', 'file'], `input ${args[i + 1]} is held to local files`);
  } finally {
    web.close();
    await rm(tmp, { recursive: true, force: true });
    await drop();
  }
});
