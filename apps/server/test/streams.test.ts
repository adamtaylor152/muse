// Per-stream rows and keyframes: parsed from ffprobe, written at scan time, backfilled for files that predate them.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import type { FfprobeOutput } from '../src/mediainfo.ts';
import { scanFolder } from '../src/scanner.ts';
import { indexStreamsJob, keyframeMs, parseStreams, probeFileStreams, sweepFileStreams, type KeyframeRunner } from '../src/streams.ts';
import { skip, testDb, url } from './db.ts';

const run = promisify(execFile);

// A UHD film as ffprobe reports it: Dolby Vision video, two audio tracks, two subtitle tracks and embedded cover art.
const uhd: FfprobeOutput = {
  format: { duration: '5400.25', bit_rate: '24500000' },
  streams: [
    { index: 0, codec_type: 'video', codec_name: 'hevc', profile: 'Main 10', level: 153, width: 3840, height: 2160, pix_fmt: 'yuv420p10le', avg_frame_rate: '24000/1001', color_transfer: 'smpte2084', color_primaries: 'bt2020', disposition: { default: 1 }, side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 8 }] },
    { index: 1, codec_type: 'audio', codec_name: 'truehd', profile: 'Dolby TrueHD + Dolby Atmos', channels: 8, channel_layout: '7.1', sample_rate: '48000', disposition: { default: 1 }, tags: { language: 'eng', title: 'Main mix' } },
    { index: 2, codec_type: 'audio', codec_name: 'ac3', channels: 2, channel_layout: 'stereo', sample_rate: '48000', bit_rate: '192000', disposition: { default: 0 }, tags: { LANGUAGE: 'FRE', title: 'Commentary' } },
    { index: 3, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', disposition: { forced: 1 }, tags: { language: 'eng' } },
    { index: 4, codec_type: 'subtitle', codec_name: 'subrip', disposition: { hearing_impaired: 1 }, tags: { language: 'und' } },
    { index: 5, codec_type: 'video', codec_name: 'mjpeg', width: 600, height: 900, disposition: { attached_pic: 1 } },
    { index: 6, codec_type: 'attachment', codec_name: 'ttf' },
  ],
};
const album: FfprobeOutput = { format: { duration: '245' }, streams: [{ index: 0, codec_type: 'audio', codec_name: 'flac', channels: 2, bits_per_raw_sample: '24', sample_rate: '96000' }] };

test('ffprobe streams become one row per playable track', () => {
  const s = parseStreams(uhd);
  assert.deepEqual(s.map((x) => [x.idx, x.kind, x.codec]), [[0, 'video', 'hevc'], [1, 'audio', 'truehd'], [2, 'audio', 'ac3'], [3, 'subtitle', 'hdmv_pgs_subtitle'], [4, 'subtitle', 'subrip']], 'cover art and attachments are left out');
  const [video, atmos, commentary, pgs, srt] = s;
  assert.deepEqual(
    [video!.width, video!.height, video!.bitDepth, video!.frameRate, video!.hdr, video!.dvProfile, video!.level, video!.profile, video!.isDefault],
    [3840, 2160, 10, 23.976, ['dv', 'hdr10'], 8, 153, 'Main 10', true],
  );
  assert.deepEqual([atmos!.channels, atmos!.channelLayout, atmos!.sampleRate, atmos!.atmos, atmos!.language, atmos!.title, atmos!.isDefault], [8, '7.1', 48000, true, 'eng', 'Main mix', true]);
  assert.deepEqual([commentary!.language, commentary!.bitRate, commentary!.atmos, commentary!.isDefault, commentary!.width], ['fre', 192000, false, false, null]);
  assert.deepEqual([pgs!.isForced, pgs!.isText, pgs!.language], [true, false, 'eng']);
  assert.deepEqual([srt!.isText, srt!.isHearingImpaired, srt!.language], [true, true, null], '"und" is no language');
  const depth = (pix_fmt: string) => parseStreams({ streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt }] })[0]!.bitDepth;
  assert.deepEqual(['yuv420p', 'nv12', 'p010le', 'gray10le', 'yuv444p12be'].map(depth), [8, 8, 10, 10, 12]);
  // A camera clip whose only video is MJPEG is a film, not cover art.
  assert.deepEqual(parseStreams({ streams: [{ index: 0, codec_type: 'video', codec_name: 'mjpeg', width: 1280, height: 720 }, { index: 1, codec_type: 'audio', codec_name: 'pcm_s16le' }] }).map((x) => x.kind), ['video', 'audio']);
  assert.deepEqual(keyframeMs([2.002, 0, 2.002, -0.01, 4.5]), [0, 2002, 4500]);
});

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
const OLD = { movie: '/old/Sintel (2010)/Sintel.mkv', track: '/old/Artist/Album/01.flac', broken: '/old/Broken (2001)/Broken.mkv' };

before(async () => {
  if (!url) return;
  // Files imported before stream rows existed: the sweep has to backfill them.
  ({ db, drop } = await testDb('streams', {
    migration: '0057',
    seed: async (c) => {
      const { rows: [w] } = await c.query(`insert into work (kind, title) values ('movie', 'Sintel') returning id`);
      await c.query(
        `insert into file (work_id, path, size, facts) select $1, p, 100, '{"resolution":"2160p"}' from unnest($2::text[]) p`,
        [w.id, Object.values(OLD)],
      );
    },
  }));
  dir = await mkdtemp(join(tmpdir(), 'muse-streams-'));
});
after(async () => {
  if (!url) return;
  await drop();
  await rm(dir, { recursive: true, force: true });
});

const probe = async (path: string) => (path === OLD.broken ? null : path.endsWith('.flac') ? album : uhd);
const keyframes: KeyframeRunner = async (path, idx) => (path.includes('nokeys') ? null : [0, 2.002 + idx, 4.004]);
const state = async (path: string) => (await db.query(
  `select f.id, f.streams_probed_at is not null as probed, f.keyframes_indexed_at is not null as keyed, f.stream_probe_failed_at is not null as failed,
          f.duration_ms::int as "durationMs", (select count(*)::int from file_stream s where s.file_id = f.id) as streams,
          (select pts_ms from file_keyframes k where k.file_id = f.id) as pts, f.facts
     from file f where f.path = $1`, [path],
)).rows[0];

test('backfill: every file that predates stream rows gets them, and video gets a keyframe index', { skip }, async () => {
  const first = await sweepFileStreams(db, { probe, keyframes });
  assert.deepEqual(first, { probed: 2, keyframed: 1, failed: 1, remaining: 0 });

  const movie = await state(OLD.movie);
  assert.deepEqual([movie.probed, movie.keyed, movie.failed, movie.streams, movie.durationMs, movie.pts], [true, true, false, 5, 5400250, [0, 2002, 4004]]);
  assert.deepEqual(movie.facts, { resolution: '2160p' }, 'file.facts is left as it was');
  const track = await state(OLD.track);
  assert.deepEqual([track.probed, track.keyed, track.streams, track.pts], [true, true, 1, null], 'audio only: complete without keyframes');
  const broken = await state(OLD.broken);
  assert.deepEqual([broken.probed, broken.failed, broken.streams], [false, true, 0]);

  // An unreadable file waits a day instead of being probed on every pass.
  assert.deepEqual(await sweepFileStreams(db, { probe, keyframes }), { probed: 0, keyframed: 0, failed: 0, remaining: 0 });
  await db.query(`update file set stream_probe_failed_at = now() - interval '2 days' where path = $1`, [OLD.broken]);
  assert.deepEqual(await sweepFileStreams(db, { probe: async () => uhd, keyframes }), { probed: 1, keyframed: 1, failed: 0, remaining: 0 });

  // Every file now has stream rows.
  assert.equal((await db.query(`select count(*)::int as n from file f where not exists (select 1 from file_stream s where s.file_id = f.id)`)).rows[0].n, 0);

  // Probing an unchanged file again (the admin probe, a rescan that only learns its mtime) keeps the keyframe index.
  await db.query(`update file set mtime = now() where path = $1`, [OLD.movie]);
  assert.ok(await probeFileStreams(db, { id: movie.id, path: OLD.movie }, probe));
  const again = await state(OLD.movie);
  assert.deepEqual([again.probed, again.keyed, again.streams, again.pts], [true, true, 5, [0, 2002, 4004]]);

  // Replaced on disk (new size or mtime) by any writer: nothing is served for the old file, and the sweep visits it again.
  await db.query(`update file set mtime = now() + interval '1 second' where path = $1`, [OLD.movie]);
  const stale = await state(OLD.movie);
  assert.deepEqual([stale.probed, stale.keyed, stale.streams, stale.pts, stale.durationMs], [false, false, 0, null, null]);
  await db.query(`update file set size = 200 where path = $1`, [OLD.movie]);
  assert.deepEqual(await sweepFileStreams(db, { probe: async () => album, keyframes }), { probed: 1, keyframed: 0, failed: 0, remaining: 0 });
  const replaced = await state(OLD.movie);
  assert.deepEqual([replaced.streams, replaced.pts, replaced.keyed], [1, null, true], 'old tracks and keyframes are gone');
});

test('the sweep backs off, keeps a file replaced mid-index waiting, and the job asks to run again while it makes progress', { skip }, async () => {
  const { rows: [w] } = await db.query(`insert into work (kind, title) values ('movie', 'Tears of Steel') returning id`);
  const add = async (path: string) => (await db.query(`insert into file (work_id, path, size, mtime) values ($1, $2, 1, now()) returning id`, [w.id, path])).rows[0].id as string;
  const flaky = await add('/new/flaky.mkv');
  const waits: number[] = [];
  for (let i = 0; i < 3; i++) {
    // Each failure doubles the wait: due again after 1, 2, then 4 hours.
    assert.equal((await sweepFileStreams(db, { probe: async () => null, keyframes })).failed, 1);
    assert.equal((await sweepFileStreams(db, { probe: async () => null, keyframes })).failed, 0, 'not retried at once');
    waits.push(2 ** i);
    await db.query(`update file set stream_probe_failed_at = now() - make_interval(mins => $2) where id = $1`, [flaky, 2 ** i * 60 - 5]);
    assert.equal((await sweepFileStreams(db, { probe: async () => null, keyframes })).failed, 0, `still waiting just under ${2 ** i}h`);
    await db.query(`update file set stream_probe_failed_at = now() - make_interval(mins => $2) where id = $1`, [flaky, 2 ** i * 60 + 5]);
  }
  assert.deepEqual(waits, [1, 2, 4]);
  await db.query(`delete from file where id = $1`, [flaky]);

  // Replaced and re-probed by a scan while the (slow) keyframe read of the old file was still running.
  const raced = await add('/new/raced.mkv');
  const racing: KeyframeRunner = async () => {
    await db.query(`update file set size = size + 1 where id = $1`, [raced]);
    await probeFileStreams(db, { id: raced, path: '/new/raced.mkv' }, probe);
    return [0, 9.9];
  };
  await sweepFileStreams(db, { probe, keyframes: racing, budgetMs: 200, batch: 1 });
  const after = await state('/new/raced.mkv');
  assert.deepEqual([after.probed, after.pts === null || !after.pts.includes(9900)], [true, true], 'the old file’s keyframes are never stored for the new one');
  await sweepFileStreams(db, { probe, keyframes });
  assert.deepEqual((await state('/new/raced.mkv')).pts, [0, 2002, 4004]);

  // A keyframe pass that finds none is a failure, not an empty index; tracks stay.
  const empty = await add('/new/empty.mkv');
  assert.deepEqual(await sweepFileStreams(db, { probe, keyframes: async () => [] }), { probed: 1, keyframed: 0, failed: 1, remaining: 0 });
  assert.deepEqual([(await state('/new/empty.mkv')).streams, (await state('/new/empty.mkv')).keyed], [5, false]);
  // With keyframe indexing turned off, tracks are still read and nothing is left pending.
  await db.query(`update file set stream_probe_failed_at = null, stream_probe_failures = 0 where id = $1`, [empty]);
  await add('/new/later.mkv');
  assert.deepEqual(await sweepFileStreams(db, { probe, keyframes: false }), { probed: 1, keyframed: 0, failed: 0, remaining: 0 });

  // The job: run again soon while files wait and something got done; otherwise leave it to the schedule.
  assert.deepEqual(await indexStreamsJob(db, { probe, keyframes, budgetMs: 0 }), undefined, 'no progress, no hot loop');
  await add('/new/one.mkv');
  await add('/new/two.mkv');
  let calls = 0;
  const slow: KeyframeRunner = async (p, i) => { calls++; return keyframes(p, i); };
  const res = await indexStreamsJob(db, { probe, keyframes: slow, batch: 1, budgetMs: 150 });
  assert.ok(res === undefined || res.rescheduleAfterMs === 1000);
  for (let i = 0; i < 10 && (await indexStreamsJob(db, { probe, keyframes: slow })) !== undefined; i++);
  assert.equal((await db.query(`select count(*)::int as n from file where path like '/new/%' and keyframes_indexed_at is null`)).rows[0].n, 0);
  assert.ok(calls >= 4);
});

test('a scan writes stream rows next to file.facts; the API serves tracks and keyframes', { skip }, async () => {
  const movieDir = join(dir, 'Big Buck Bunny (2008)');
  await mkdir(movieDir, { recursive: true });
  await writeFile(join(movieDir, 'Big Buck Bunny (2008).mkv'), 'not really a video');
  const { rows: [root] } = await db.query<{ id: string; path: string; kind: 'movie' }>(`insert into root_folder (path, kind) values ($1, 'movie') returning id, path, kind`, [dir]);
  const { rows: [work] } = await db.query<{ id: string }>(`insert into work (kind, title, path, root_folder_id) values ('movie', 'Big Buck Bunny', $1, $2) returning id`, [movieDir, root!.id]);
  await scanFolder(db, undefined, root!, movieDir, async () => uhd);

  const path = join(movieDir, 'Big Buck Bunny (2008).mkv');
  const scanned = await state(path);
  assert.deepEqual([scanned.probed, scanned.keyed, scanned.streams], [true, false, 5], 'tracks at scan time; keyframes wait for the sweep');
  assert.deepEqual([scanned.facts.resolution, scanned.facts.mediaInfo.audioChannels, scanned.facts.hdr], ['2160p', '7.1', ['dv', 'hdr10']], 'file.facts still carries the summary');
  assert.equal('streams' in scanned.facts.mediaInfo, false);

  const app = buildApp({ db });
  try {
    assert.equal((await app.inject({ url: `/api/files/${scanned.id}/keyframes` })).statusCode, 404, 'not indexed yet');
    assert.deepEqual(await sweepFileStreams(db, { probe, keyframes }), { probed: 0, keyframed: 1, failed: 0, remaining: 0 });

    const one = (await app.inject({ url: `/api/files/${scanned.id}/streams` })).json();
    assert.deepEqual([one.fileId, one.workId, one.durationMs, one.streams.length, one.keyframes.streamIndex, one.keyframes.count], [scanned.id, work!.id, 5400250, 5, 0, 3]);
    assert.deepEqual(one.streams[1], {
      idx: 1, kind: 'audio', codec: 'truehd', profile: 'Dolby TrueHD + Dolby Atmos', level: null, language: 'eng', title: 'Main mix', isDefault: true, isForced: false,
      bitRate: null, width: null, height: null, bitDepth: null, frameRate: null, pixFmt: null, colorTransfer: null, colorPrimaries: null, hdr: [], dvProfile: null,
      channels: 8, channelLayout: '7.1', sampleRate: 48000, atmos: true, isText: null, isHearingImpaired: false,
    });
    const all = (await app.inject({ url: `/api/works/${work!.id}/streams` })).json();
    assert.deepEqual(all.map((f: { fileId: string }) => f.fileId), [scanned.id]);
    const kf = (await app.inject({ url: `/api/files/${scanned.id}/keyframes` })).json();
    assert.deepEqual([kf.streamIndex, kf.ptsMs], [0, [0, 2002, 4004]]);
    assert.equal((await app.inject({ url: `/api/files/${crypto.randomUUID()}/streams` })).statusCode, 404);

    // A member under a rating cap cannot read tracks of a title they may not see.
    await db.query(`update work set metadata = metadata || '{"certification":"R"}' where id = $1`, [work!.id]);
    await db.query(`insert into app_user (username, password_hash, roles, rating_cap) values ('kid', $1, '{request}', 'PG')`, [await hashPassword('a password')]);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'kid', password: 'a password' } });
    const headers = { cookie: String(login.headers['set-cookie']).split(';')[0]! };
    assert.equal((await app.inject({ url: `/api/files/${scanned.id}/streams`, headers })).statusCode, 404);
    assert.equal((await app.inject({ url: `/api/files/${scanned.id}/keyframes`, headers })).statusCode, 404);
    assert.equal((await app.inject({ url: `/api/works/${work!.id}/streams`, headers })).statusCode, 404, 'a title they may not see answers like one that does not exist');
    await db.query(`delete from app_user where username = 'kid'`);
  } finally {
    await app.close();
  }

  // A keyframe pass that fails leaves the tracks in place and is retried later.
  await db.query(`update file set path = replace(path, 'Bunny (2008).mkv', 'nokeys.mkv'), keyframes_indexed_at = null where id = $1`, [scanned.id]);
  await db.query(`delete from file_keyframes where file_id = $1`, [scanned.id]);
  assert.deepEqual(await sweepFileStreams(db, { probe, keyframes }), { probed: 0, keyframed: 0, failed: 1, remaining: 0 });
  assert.equal((await db.query(`select count(*)::int as n from file_stream where file_id = $1`, [scanned.id])).rows[0].n, 5);
});

// With real ffmpeg on the machine: the default runners read a real file end to end.
const hasFfmpeg = await run('ffmpeg', ['-version']).then(() => run('ffprobe', ['-version'])).then(() => true, () => false);
test('real ffprobe: tracks and keyframes of a generated clip', { skip: skip || (!hasFfmpeg && 'ffmpeg not installed') }, async () => {
  const clip = join(dir, 'clip.mkv');
  await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=24', '-f', 'lavfi', '-i', 'sine=duration=2',
    '-g', '12', '-c:v', 'mpeg4', '-c:a', 'ac3', '-metadata:s:a:0', 'language=eng', clip]);
  const { rows: [w] } = await db.query(`insert into work (kind, title) values ('movie', 'Test card') returning id`);
  await db.query(`insert into file (work_id, path, size) values ($1, $2, 1)`, [w.id, clip]);
  process.env.MUSE_KEYFRAME_INDEX = 'on'; // off unless asked for
  const res = await sweepFileStreams(db).finally(() => { delete process.env.MUSE_KEYFRAME_INDEX; });
  assert.deepEqual([res.probed, res.keyframed, res.remaining], [1, 1, 0]);
  const got = await state(clip);
  const { rows } = await db.query(`select kind, codec, language, width, channels from file_stream where file_id = $1 order by idx`, [got.id]);
  assert.deepEqual(rows, [{ kind: 'video', codec: 'mpeg4', language: null, width: 160, channels: null }, { kind: 'audio', codec: 'ac3', language: 'eng', width: null, channels: 1 }]);
  // Some ffmpeg builds start a Matroska file a few milliseconds in, so the spacing is what is checked.
  assert.equal(got.pts.length, 4);
  assert.ok(got.pts[0] < 50);
  assert.deepEqual(got.pts.map((p: number) => p - got.pts[0]), [0, 500, 1000, 1500], 'a keyframe every 12 frames at 24 fps');
  assert.ok(got.durationMs >= 1900 && got.durationMs <= 2200);
});
