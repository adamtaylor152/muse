// Converting while playing: the playlist known up front, segments that line up wherever ffmpeg starts, and who may use it.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import type { FastifyRequest } from 'fastify';
import { castTicket, reachableBase, type PlayableFile } from '../src/video.ts';
import { hashPassword } from '../src/auth.ts';
import { resolveBin } from '../src/bins.ts';
import { createHardware, detectHardware, testEncode, type Detected } from '../src/hwaccel.ts';
import { heightFor, type CapabilityProfile } from '../src/playback-decision.ts';
import { canTonemap, createTranscoder, evenSegments, ffmpegArgs, keyframeSegments, playlist, transcodeRoot, type TranscodePlan } from '../src/transcode.ts';
import { probeFileStreams } from '../src/streams.ts';
import { sweepTrickplay, trickplayOf } from '../src/trickplay.ts';
import { pgsTrack } from '../../../scripts/preview/pgs.ts';
import { skip as noDb, testDb } from './db.ts';

const run = promisify(execFile);
// What this machine really has, found before the app's own detection is turned off: the other tests are about
// software converting and must come out the same on every machine.
const realHardware = await detectHardware().catch(() => [] as Detected[]);
process.env.MUSE_HARDWARE_ENCODERS = 'off';
const hasFfmpeg = await run(resolveBin('ffmpeg'), ['-version']).then(() => true, () => false);
const skip = noDb || (!hasFfmpeg && 'ffmpeg not installed');

/** Roughly a desktop Chrome: H.264 in MP4, AAC sound, nothing else. */
const chrome: CapabilityProfile = { containers: ['mp4'], video: [{ codec: 'h264', maxBitDepth: 8 }], audio: [{ codec: 'aac', maxChannels: 6 }] };

test('segments: equal steps for a re-encoded picture, whole groups of pictures for a copied one', () => {
  assert.deepEqual(evenSegments(7).starts, [0, 2, 4, 6]);
  assert.deepEqual(evenSegments(6.2).starts, [0, 2, 4], 'a last sliver joins the segment before it');
  assert.deepEqual(evenSegments(0.4).starts, [0]);
  // A keyframe every 2.5 s: three groups to a segment. ffmpeg numbers its files by group.
  const kf = Array.from({ length: 9 }, (_, i) => i * 2500);
  const s = keyframeSegments(kf, 22);
  assert.deepEqual([s.starts, s.first, s.files], [[0, 7.5, 15], [0, 3, 6], 9]);
  assert.deepEqual(keyframeSegments([83, 30_000], 60).starts, [0, 30], 'a first keyframe just after the start still starts the playlist at 0');
  const text = playlist(s);
  assert.match(text, /#EXT-X-TARGETDURATION:8\n/);
  assert.match(text, /#EXT-X-MAP:URI="init.mp4"\n#EXTINF:7.500000,\n0.m4s\n#EXTINF:7.500000,\n1.m4s\n#EXTINF:7.000000,\n2.m4s\n#EXT-X-ENDLIST\n$/);
  assert.deepEqual([20_000, 8000, 4000, 2000, 700].map(heightFor), [1080, 1080, 720, 480, 360]);

  const plan: TranscodePlan = { videoStreamIndex: 0, audioStreamIndex: 2, video: 'copy', audio: 'copy', videoCodec: 'hevc', audioCodec: 'aac', height: null, videoKbps: null, tonemap: false, burnSubtitleStreamIndex: null };
  const copy = ffmpegArgs({ path: '/m/film.mkv', plan, segments: s, dir: '/t' }, 1, 4).join(' ');
  assert.match(copy, /-ss 7\.502 -copyts -start_at_zero -protocol_whitelist file -i \/m\/film\.mkv -map 0:0 -map 0:2 /, 'the seek lands on the keyframe or before it');
  assert.match(copy, /-c:v copy -tag:v hvc1 -bsf:v noise=drop='lt\(pts\*tb,7\.498\)' -c:a copy -bsf:a aac_adtstoasc,noise=drop='lt\(pts\*tb,7\.498\)'/, 'and what comes before it is dropped');
  assert.match(copy, /-hls_time 0\.001 .*-hls_fmp4_init_filename init\.4\.mp4 .*-start_number 3 \/t\/run\.4\.m3u8$/, 'files are numbered by group of pictures');
  assert.match(ffmpegArgs({ path: '/m/film.mkv', plan, segments: s, dir: '/t' }, 0, 1).join(' '), /-c:a copy -bsf:a aac_adtstoasc,noise=drop='lt\(pts,0\)'/, 'from the start, the sound’s run-up before zero is left out');
  // A re-encoded picture's last frame is held to the end of the file, and it stops there (-t); the rest is checked without those parts.
  const HOLD = ',tpad=stop_mode=clone:stop_duration=60,trim=end=';
  const args = (...a: Parameters<typeof ffmpegArgs>) => ffmpegArgs(...a).map((x) => x.replace(/,tpad=[^,]*,trim=end=[\d.]+/, '')).filter((x, i, all) => x !== '-t' && all[i - 1] !== '-t');
  assert.ok(ffmpegArgs({ path: '/m/film.mkv', plan: { ...plan, video: 'h264', audio: 'aac', height: 720, videoKbps: 3808 }, segments: evenSegments(60), dir: '/t' }, 0, 1).join(' ').includes(`scale=-2:720${HOLD}60.000`));
  const encode = args({ path: '/m/film.mkv', plan: { ...plan, video: 'h264', audio: 'aac', height: 720, videoKbps: 3808 }, segments: evenSegments(60), dir: '/t' }, 0, 1).join(' ');
  assert.doesNotMatch(encode, /-ss |noise=drop='lt\(pts\*tb/);
  assert.match(encode, /-c:v libx264 .*-maxrate 3808k .*scale=-2:720 .*-force_key_frames expr:gte\(t,n_forced\*2\)\*lt\(n_forced,30\) -c:a aac -ac 2 .*-hls_time 2 /);
  // A hardware encoder: its own arguments before the input and in place of libx264, the same cuts; never for a copy.
  const hard = (id: 'videotoolbox' | 'nvenc' | 'qsv' | 'vaapi', video: 'h264' | 'copy' = 'h264') =>
    args({ path: '/m/film.mkv', plan: { ...plan, video, audio: 'aac', height: 720, videoKbps: 3808 }, segments: evenSegments(60), dir: '/t' }, 0, 1, id).join(' ');
  assert.match(hard('videotoolbox'), /^-nostdin -v error -hwaccel videotoolbox .*-c:v h264_videotoolbox .*-b:v 3046k -maxrate 3808k -bufsize 7616k -g 600 -vf scale=-2:720,format=yuv420p -force_key_frames expr:gte\(t,n_forced\*2\)\*lt\(n_forced,30\) /);
  // Many Macs have no AV1 decoder: it is read in software there, and still encoded in hardware.
  const av1 = args({ path: '/m/film.mkv', plan: { ...plan, videoCodec: 'av1', video: 'h264', audio: 'aac', height: 720, videoKbps: 3808 }, segments: evenSegments(60), dir: '/t' }, 0, 1, 'videotoolbox').join(' ');
  assert.match(av1, /^-nostdin -v error -copyts .*-c:v h264_videotoolbox /);
  assert.match(hard('nvenc'), /-c:v h264_nvenc .*-forced-idr 1 .*-vf scale=-2:720,format=yuv420p /);
  assert.match(hard('qsv'), /-c:v h264_qsv .*-forced_idr 1 .*-vf scale=-2:720,format=nv12 /);
  assert.match(hard('vaapi'), /-vaapi_device \S+ .*-c:v h264_vaapi .*-vf scale=-2:720,format=nv12,hwupload /);
  for (const id of ['videotoolbox', 'nvenc', 'qsv', 'vaapi'] as const) assert.doesNotMatch(hard(id), /libx264|-crf|sc_threshold/);
  assert.doesNotMatch(hard('videotoolbox', 'copy'), /videotoolbox/);

  // The software encoder works at the speed chosen in Settings; a hardware encoder has no such choice.
  const at = (hardware: 'videotoolbox' | null) => args({ path: '/m/film.mkv', plan: { ...plan, video: 'h264', audio: 'aac', height: 720, videoKbps: 3808 }, segments: evenSegments(60), dir: '/t' }, 0, 1, hardware, true, 'fast').join(' ');
  assert.match(at(null), /-c:v libx264 -preset fast /);
  assert.doesNotMatch(at('videotoolbox'), /-preset/);

  // HDR is tone-mapped after it is made smaller, where this ffmpeg can; image subtitles are fitted to the picture and laid over it.
  const filtered = (more: Partial<TranscodePlan>, hardware: 'vaapi' | null = null, tonemap = true) =>
    args({ path: '/m/film.mkv', plan: { ...plan, video: 'h264', audio: 'aac', height: 720, videoKbps: 3808, ...more }, segments: evenSegments(60), dir: '/t' }, 0, 1, hardware, tonemap).join(' ');
  assert.match(filtered({ tonemap: true }), / -vf scale=-2:720,zscale=pin=bt2020:min=bt2020nc:p=bt2020:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p -pix_fmt yuv420p -sc_threshold 0 -color_primaries bt709 -color_trc bt709 -colorspace bt709 /);
  assert.match(filtered({ tonemap: true }, 'vaapi'), / -vf scale=-2:720,zscale=\S+,format=yuv420p,format=nv12,hwupload /);
  assert.doesNotMatch(filtered({ tonemap: true }, null, false), /zscale/, 'an ffmpeg without zimg');
  assert.doesNotMatch(filtered({ tonemap: false }), /zscale/);
  const burned = filtered({ burnSubtitleStreamIndex: 4, sourceWidth: 1920, sourceHeight: 800 });
  assert.match(burned, / -copyts -start_at_zero -protocol_whitelist file -i \/m\/film.mkv -copyts -start_at_zero -protocol_whitelist file -i \/m\/film.mkv -map \[out\] -map 0:2 .* -filter_complex \[0:0\]scale=1728:720\[v\];\[1:4\]scale=1728:720:force_original_aspect_ratio=decrease\[s\];\[v\]\[s\]overlay=\(W-w\)\/2:\(H-h\)\/2\[out\] -pix_fmt yuv420p /);
  assert.doesNotMatch(burned, / -vf | -map 0:0 | -color_trc /);
  // A run that starts later reads the subtitles from half a minute before it (or the start of the file).
  const later = (from: number) => args({ path: '/m/film.mkv', plan: { ...plan, video: 'h264', audio: 'aac', height: 720, videoKbps: 3808, burnSubtitleStreamIndex: 4 }, segments: evenSegments(120), dir: '/t' }, from, 1).join(' ');
  assert.match(later(6), / -ss 12\.000 -copyts -start_at_zero -protocol_whitelist file -i \/m\/film.mkv -ss 0\.000 -copyts /);
  assert.match(later(30), / -ss 60\.000 -copyts -start_at_zero -protocol_whitelist file -i \/m\/film.mkv -ss 30\.000 -copyts /);
  assert.match(filtered({ burnSubtitleStreamIndex: 4, tonemap: true }, 'vaapi'), /\[0:0\]scale=1280:720,zscale\S+format=yuv420p\[v\];.*overlay=\S+,format=nv12,hwupload\[out\]/, 'no size known: 16:9');
  assert.doesNotMatch(args({ path: '/m/film.mkv', plan: { ...plan, burnSubtitleStreamIndex: 4, tonemap: true }, segments: keyframeSegments([0, 5000], 60), dir: '/t' }, 0, 1).join(' '), /filter_complex|zscale/, 'a copied picture is left alone');
});

test('hardware: the choice picks from what was found, and an encoder that failed is left alone until detected again', async () => {
  let runs = 0;
  const found = (...ok: string[]): Detected[] => (['videotoolbox', 'nvenc', 'qsv', 'vaapi'] as const).map((id) => ({ id, name: id, ok: ok.includes(id), error: ok.includes(id) ? null : 'not here' }));
  const hardware = createHardware(async () => { runs++; return found('nvenc', 'vaapi'); });
  assert.equal(runs, 0, 'nothing is tried until it is asked for');
  assert.deepEqual([await hardware.pick('auto'), await hardware.pick('off'), await hardware.pick('vaapi'), await hardware.pick('qsv')], ['nvenc', null, 'vaapi', null], 'one that is not there means software');
  hardware.fail('nvenc', 'the driver gave up');
  assert.deepEqual([await hardware.pick('auto'), await hardware.pick('nvenc')], ['vaapi', null]);
  assert.deepEqual((await hardware.list()).find((d) => d.id === 'nvenc'), { id: 'nvenc', name: 'nvenc', ok: false, error: 'the driver gave up' });
  assert.equal(runs, 1, 'found once');
  await hardware.refresh();
  assert.deepEqual([await hardware.pick('auto'), runs], ['nvenc', 2]);
  // A list asked for while a detection runs, which a newer detection then replaces, answers with the newer one.
  let release!: (d: Detected[]) => void;
  const answers = [new Promise<Detected[]>((r) => { release = r; }), Promise.resolve(found('qsv'))];
  const slow = createHardware(() => answers.shift()!);
  const pending = slow.list();
  await slow.refresh();
  release(found('nvenc'));
  assert.deepEqual((await pending).filter((d) => d.ok).map((d) => d.id), ['qsv']);
  assert.equal(await createHardware(async () => { throw new Error('no ffmpeg'); }).pick('auto'), null, 'detection that fails means software');
});

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let dir: string;
let copied: string;
let long: string;
let encoded: string;
let shortPicture: string;
const users: Record<string, { id: string; headers: { cookie: string } }> = {};

before(async () => {
  if (skip) return;
  process.env.MUSE_TRANSCODE_DIR = dir = await mkdtemp(join(tmpdir(), 'muse-transcode-test-'));
  process.env.MUSE_CACHE_DIR = join(dir, 'cache');
  ({ db, drop } = await testDb('transcode'));
  app = buildApp({ db });
  // Test patterns made here. One a browser could play but for its container and sound; one whose picture it cannot play.
  const lavfi = (seconds: number) => ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=24:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`];
  await run(resolveBin('ffmpeg'), [...lavfi(20), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '55', '-c:a', 'ac3', join(dir, 'copied.mkv')]);
  await run(resolveBin('ffmpeg'), [...lavfi(26), '-c:v', 'mpeg2video', '-c:a', 'ac3', join(dir, 'encoded.mkv')]);
  await run(resolveBin('ffmpeg'), [...lavfi(90), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '55', '-c:a', 'aac', join(dir, 'long.mkv')]);
  await run(resolveBin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=8', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=13.3', '-c:v', 'mpeg2video', '-c:a', 'ac3', join(dir, 'short.mkv')]);
  for (const name of ['ana', 'ben']) {
    const { rows: [u] } = await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, '{request}') returning id`, [name, await hashPassword('a password')]);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password: 'a password' } });
    users[name] = { id: u.id, headers: { cookie: String(login.headers['set-cookie']).split(';')[0]! } };
  }
  const file = async (title: string, name: string) => (await db.query<{ id: string }>(
    `with w as (insert into work (kind, title, added_at) values ('movie', $1, now()) returning id)
     insert into file (work_id, path, size) select id, $2, 1000 from w returning id`, [title, join(dir, name)])).rows[0]!.id;
  copied = await file('Test pattern', 'copied.mkv');
  encoded = await file('Another test pattern', 'encoded.mkv');
  long = await file('A long test pattern', 'long.mkv');
  shortPicture = await file('A picture that ends first', 'short.mkv');
});
after(async () => {
  if (skip) return;
  await app.close();
  await drop();
  await rm(dir, { recursive: true, force: true });
});

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, who?: string, payload?: object) =>
  app.inject({ method, url, headers: who ? users[who]!.headers : {}, payload });
const begin = (fileId: string, who = 'ana', more: object = {}) => call('POST', '/api/video/transcodes', who, { fileId, profile: chrome, ...more });

/** Where each stream of a segment starts, read by ffprobe from the init segment and the segment together. */
async function startsOf(id: string, i: number, who = 'ana') {
  const [init, seg] = await Promise.all([call('GET', `/api/video/transcodes/${id}/init.mp4`, who), call('GET', `/api/video/transcodes/${id}/${i}.m4s`, who)]);
  assert.deepEqual([init.statusCode, seg.statusCode, seg.headers['content-type']], [200, 200, 'video/mp4'], seg.body.slice(0, 200));
  assert.equal(Number(seg.headers['content-length']), seg.rawPayload.length);
  // Every fragment says when it starts, and none before zero: that would be an enormous time, which Safari will not play.
  for (let at = seg.rawPayload.indexOf('tfdt'); at > 0; at = seg.rawPayload.indexOf('tfdt', at + 4)) assert.ok(seg.rawPayload.readBigUInt64BE(at + 8) < 2n ** 40n, 'a fragment starts before zero');
  const path = join(dir, `probe-${id}-${i}.mp4`);
  await writeFile(path, Buffer.concat([init.rawPayload, seg.rawPayload]));
  const { stdout } = await run(resolveBin('ffprobe'), ['-v', 'error', '-show_entries', 'packet=stream_index,pts_time:stream=index,codec_name,height', '-of', 'json', path]);
  const out = JSON.parse(stdout) as { packets: { stream_index: number; pts_time: string }[]; streams: { index: number; codec_name: string; height?: number }[] };
  const first = (s: number) => Math.min(...out.packets.filter((p) => p.stream_index === s).map((p) => Number(p.pts_time)));
  return { video: first(0), audio: first(1), packets: out.packets.filter((p) => p.stream_index === 0).length, codecs: out.streams.map((s) => s.codec_name), height: out.streams[0]!.height, bytes: seg.rawPayload };
}
const near = (a: number, b: number, tolerance = 0.06) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not near ${b}`);

test('a copied picture: the playlist comes from the keyframes, and a seek starts ffmpeg at that segment', { skip }, async () => {
  const made = await begin(copied, 'ana', { startMs: 14_000 });
  assert.equal(made.statusCode, 201, made.body);
  const t = made.json() as { id: string; playlist: string; video: string; audio: string; durationMs: number };
  assert.deepEqual([t.video, t.audio, t.playlist], ['copy', 'aac', `/api/video/transcodes/${t.id}/index.m3u8`], 'the picture is copied, the Dolby Digital sound becomes AAC');
  const list = await call('GET', t.playlist, 'ana');
  assert.deepEqual([list.statusCode, list.headers['content-type']], [200, 'application/vnd.apple.mpegurl']);
  const lengths = [...list.body.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Number(m[1]));
  // A keyframe every 55 frames at 24 a second: three groups (6.875 s) to a segment.
  // (Some ffmpeg versions write the clip with its picture starting a few milliseconds in, so times are near, and the
  // segments are checked against the playlist itself.)
  assert.equal(lengths.length, 3);
  near(lengths[0]!, 6.875, 0.02);
  near(lengths.reduce((a, b) => a + b, 0), t.durationMs / 1000, 0.05);

  // The last segment first, as when resuming near the end: ffmpeg starts there, and the segment starts on its keyframe.
  const last = await startsOf(t.id, 2);
  near(last.video, lengths[0]! + lengths[1]!, 0.002);
  near(last.audio, last.video, 0.1);
  assert.deepEqual(last.codecs, ['h264', 'aac']);
  // Then the start: ffmpeg starts again, and makes the segments in between as it goes.
  const first = await startsOf(t.id, 0);
  near(first.video, 0, 0.02);
  const second = await startsOf(t.id, 1);
  near(second.video, lengths[0]!, 0.002);
  assert.equal(first.packets + second.packets + last.packets, 20 * 24, 'every frame is in exactly one segment');
  // The same segment made by a run that began elsewhere is the same picture.
  const again = await startsOf(t.id, 2);
  assert.equal(again.packets, last.packets);

  assert.equal((await call('GET', `/api/video/transcodes/${t.id}/3.m4s`, 'ana')).statusCode, 404, 'past the end');
  assert.equal((await call('GET', `/api/video/transcodes/${t.id}/passwd`, 'ana')).statusCode, 400);
  assert.equal((await call('DELETE', `/api/video/transcodes/${t.id}`, 'ana')).statusCode, 204);
  assert.equal((await call('GET', t.playlist, 'ana')).statusCode, 404);
  assert.deepEqual(await readdir(join(dir, `${process.pid}.0`)), [], 'nothing is left on disk');
});

test('a re-encoded picture: equal segments, H.264 at the height asked for, in step wherever ffmpeg starts', { skip }, async () => {
  const made = await begin(encoded, 'ana', { maxKbps: 700, startMs: 13_000 });
  assert.equal(made.statusCode, 201, made.body);
  const t = made.json() as { id: string; video: string; audio: string; height: number; videoKbps: number };
  assert.deepEqual([t.video, t.audio, t.height, t.videoKbps], ['h264', 'aac', 180, 508], 'never larger than the file');
  const list = (await call('GET', `/api/video/transcodes/${t.id}/index.m3u8`, 'ana')).body;
  assert.deepEqual([...list.matchAll(/#EXTINF:([\d.]+),/g)].map((m) => Math.round(Number(m[1]))), Array(13).fill(2));
  // Where it was told playback starts. A keyframe is forced every two seconds from there, so the segment is exactly
  // two seconds long (the encoder alone would put its next keyframe ten seconds on).
  const third = await startsOf(t.id, 6);
  near(third.video, 12, 0.05);
  near(third.audio, 12, 0.1);
  assert.deepEqual([third.codecs, third.height, third.packets], [['h264', 'aac'], 180, 2 * 24]);
  const first = await startsOf(t.id, 0);
  near(first.video, 0, 0.05);
  assert.equal(first.packets, 2 * 24);
  const last = await startsOf(t.id, 12);
  near(last.video, 24, 0.05);
  assert.ok(last.packets === 48 || last.packets === 49, `${last.packets} pictures`); // its sound runs a few hundredths past the picture, which is held to there
  await call('DELETE', `/api/video/transcodes/${t.id}`, 'ana');
});

test('a picture that ends before its sound is held to the end, so one run makes every segment', { skip }, async () => {
  const t = (await begin(shortPicture, 'ana', { maxKbps: 700 })).json() as { id: string };
  const list = (await call('GET', `/api/video/transcodes/${t.id}/index.m3u8`, 'ana')).body;
  assert.equal([...list.matchAll(/#EXTINF/g)].length, 7);
  for (let i = 0; i < 7; i++) {
    const s = await startsOf(t.id, i);
    near(s.video, i * 2, 0.05);
    near(s.audio, i * 2, 0.1);
    assert.ok(i === 6 ? s.packets >= 24 && s.packets <= 32 : s.packets === 48, `segment ${i} has ${s.packets} pictures`);
  }
  const runs = (await readdir(dir, { recursive: true })).filter((f) => f.includes(t.id) && /init\.\d+\.mp4$/.test(f));
  assert.equal(runs.length, 1, runs.join(' '));
  await call('DELETE', `/api/video/transcodes/${t.id}`, 'ana');
});

test('a last sliver, and a file longer than it says, stay inside the playlist', { skip }, async () => {
  const make = async (picture: number, sound: number, stated: number) => {
    const name = `end-${picture}-${stated}.mkv`;
    await run(resolveBin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=24:duration=${picture}`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${sound}`, '-c:v', 'mpeg2video', '-c:a', 'ac3', join(dir, name)]);
    const segments = evenSegments(stated);
    const plan: TranscodePlan = { videoStreamIndex: 0, audioStreamIndex: 1, video: 'h264', audio: 'aac', videoCodec: 'mpeg2video', audioCodec: 'ac3', height: 180, videoKbps: 500, tonemap: false, burnSubtitleStreamIndex: null };
    const ends: number[][] = [];
    for (const from of [0, 2]) {
      const out = await mkdtemp(join(dir, 'end-'));
      await run(resolveBin('ffmpeg'), ffmpegArgs({ path: join(dir, name), plan, segments, dir: out }, from, 1));
      const files = (await readdir(out)).filter((f) => f.endsWith('.m4s')).map((f) => Number(f.split('.')[0])).sort((a, b) => a - b);
      assert.deepEqual(files, segments.first.slice(from), `from ${from}: a file for each segment and no more`);
      const whole = join(out, 'last.mp4');
      await writeFile(whole, Buffer.concat([await readFile(join(out, 'init.1.mp4')), await readFile(join(out, `${files.at(-1)}.m4s`))]));
      const { stdout } = await run(resolveBin('ffprobe'), ['-v', 'error', '-show_entries', 'packet=stream_index,pts_time', '-of', 'json', whole]);
      const { packets } = JSON.parse(stdout) as { packets: { stream_index: number; pts_time: string }[] };
      ends.push([0, 1].map((n) => Math.max(...packets.filter((p) => p.stream_index === n).map((p) => Number(p.pts_time)))));
    }
    return ends;
  };
  for (const [picture, sound] of await make(7.8, 8.4, 8.4)) { near(picture!, 8.4, 0.1); near(sound!, 8.4, 0.1); }
  for (const [picture, sound] of await make(14, 14, 9)) { near(picture!, 9, 0.1); near(sound!, 9, 0.1); }
});

test('a playback session records how and why its stream is converted, and the stream ends with the session', { skip }, async () => {
  const t = (await begin(copied)).json() as { id: string; playlist: string; decision: string; reasons: { code: string }[] };
  assert.deepEqual([t.decision, t.reasons.map((r) => r.code)], ['transcode audio', ['container', 'audio-codec']]);
  const start = (who: string, body: object) => call('POST', '/api/playback/sessions', who, { fileId: copied, ...body });
  assert.equal((await start('ben', { transcodeId: t.id })).json().code, 'transcode-gone', 'someone else’s stream');
  assert.equal((await call('POST', '/api/playback/sessions', 'ana', { fileId: encoded, transcodeId: t.id })).statusCode, 404, 'a stream of another file');
  // What the client says about the decision does not matter: the stream knows.
  const s = (await start('ana', { transcodeId: t.id, decision: 'direct play' })).json();
  assert.deepEqual([s.decision, s.decisionReasons], ['direct stream', ['container', 'audio-codec']]);
  const { rows: [event] } = await db.query(`select decision from play_event where session = $1 order by at desc limit 1`, [s.id]);
  assert.equal(event.decision, 'direct stream', 'and so do history and stats');

  // A change of quality: a new stream, the same session.
  await db.query(`update file set size = 10000000 where id = $1`, [copied]); // 4 Mbps
  const lowMade = await begin(copied, 'ana', { maxKbps: 700 });
  assert.equal(lowMade.statusCode, 201, lowMade.body);
  const low = lowMade.json() as { id: string; decision: string; reasons: { code: string }[] };
  assert.deepEqual([low.decision, low.reasons.map((r) => r.code)], ['transcode', ['container', 'audio-codec', 'quality']]);
  await db.query(`update file set size = 1000 where id = $1`, [copied]);
  const moved = (await call('POST', `/api/playback/sessions/${s.id}/progress`, 'ana', { positionMs: 1000, transcodeId: low.id })).json();
  assert.deepEqual([moved.decision, moved.decisionReasons], ['transcode', ['container', 'audio-codec', 'quality']]);
  assert.equal((await call('GET', t.playlist, 'ana')).json().code, 'transcode-gone', 'a session plays one stream: the one it had ends');
  assert.equal((await call('POST', `/api/playback/sessions/${s.id}/progress`, 'ben', { positionMs: 1000, transcodeId: low.id })).statusCode, 404);
  const direct = (await call('POST', `/api/playback/sessions/${s.id}/progress`, 'ana', { positionMs: 2000, decision: 'direct play' })).json();
  assert.deepEqual([direct.decision, direct.decisionReasons], ['direct play', []]);

  // The session ends (the viewer, an admin or a rule stopped it): its streams end with it.
  assert.equal((await call('GET', `/api/video/transcodes/${low.id}/0.m4s`, 'ana')).statusCode, 200);
  // A stop needs no stream: one that names a stream already gone still stops the session.
  const gone = (await begin(copied)).json() as { id: string };
  await call('DELETE', `/api/video/transcodes/${gone.id}`, 'ana');
  const stopped = await call('POST', `/api/playback/sessions/${s.id}/stop`, 'ana', { positionMs: 3000, transcodeId: gone.id });
  assert.deepEqual([stopped.statusCode, typeof stopped.json().stoppedAt], [200, 'string']);
  assert.equal((await call('GET', `/api/video/transcodes/${low.id}/index.m3u8`, 'ana')).json().code, 'transcode-gone');
  // A report on the ended session says the session ended (with the reason, when there is one), whatever became of its stream.
  const after = await call('POST', `/api/playback/sessions/${s.id}/progress`, 'ana', { positionMs: 4000, transcodeId: low.id });
  assert.deepEqual([after.statusCode, after.json().code], [409, 'session-ended']);

  // A stream no session plays gives out a player's first buffer (12 different segments) and no more, so playing on needs a session, which the stream limit counts.
  const free = (await begin(long)).json() as { id: string };
  const piece = (i: number) => call('GET', `/api/video/transcodes/${free.id}/${i}.m4s`, 'ana');
  for (let i = 0; i < 12; i++) assert.equal((await piece(i)).statusCode, 200);
  assert.equal((await piece(3)).statusCode, 200, 'a segment it already had, again');
  const held = await piece(12);
  assert.deepEqual([held.statusCode, held.json().code], [409, 'no-session']);
  assert.equal((await call('POST', '/api/playback/sessions', 'ana', { fileId: long, transcodeId: free.id })).statusCode, 201);
  assert.equal((await piece(12)).statusCode, 200);
  await call('DELETE', `/api/video/transcodes/${free.id}`, 'ana');
});

test('casting: a ticket link plays the file or its converted stream with no sign-in, for one file in one session, while the person may play it', { skip }, async () => {
  // The address a cast device is given: the one the browser used, or the home-network one when that was localhost.
  const asked = (headers: Record<string, string>, protocol = 'http') => ({ headers, protocol }) as unknown as FastifyRequest;
  const lan = async () => ({ lan: '192.168.1.5', ipv6: [] });
  assert.equal(await reachableBase(asked({ host: 'muse.example.com' }, 'https')), 'https://muse.example.com');
  assert.equal(await reachableBase(asked({ host: '127.0.0.1:4000', 'x-forwarded-host': '192.168.1.5:5173' })), 'http://192.168.1.5:5173', 'as the browser reached it, through a proxy');
  assert.equal(await reachableBase(asked({ host: 'muse.example.com', 'x-forwarded-proto': 'https' })), 'https://muse.example.com', 'behind a proxy that ends HTTPS');
  assert.equal(await reachableBase(asked({ host: 'localhost.example.com' })), 'http://localhost.example.com', 'a name that only starts like localhost');
  assert.equal(await reachableBase(asked({ host: 'evil.example/x?' }), { host: '127.0.0.1', port: 4000, addresses: lan }), null, 'not a host name');
  assert.equal(await reachableBase(asked({ host: 'localhost:4000' }), { host: '0.0.0.0', port: 4000, addresses: lan }), 'http://192.168.1.5:4000');
  assert.equal(await reachableBase(asked({ host: 'localhost:4000' }), { host: '10.0.0.7', port: 4000, addresses: lan }), 'http://10.0.0.7:4000', 'the one address Muse listens on');
  assert.equal(await reachableBase(asked({ host: 'localhost:4000' }), { host: '127.0.0.1', port: 4000, addresses: lan }), null, 'listening on this computer only');
  assert.equal(await reachableBase(asked({ host: 'localhost:4000' }), { host: '0.0.0.0', port: 4000, addresses: async () => ({ lan: null, ipv6: [] }) }), null, 'no network');

  const session = (await call('POST', '/api/playback/sessions', 'ana', { fileId: copied })).json() as { id: string };
  const cast = (who: string, body: object, host = '192.168.1.20:4000') => app.inject({ method: 'POST', url: '/api/video/cast', headers: { ...users[who]!.headers, host }, payload: body });
  if (/^(localhost|127\.0\.0\.1)$/.test(process.env.HOST ?? '127.0.0.1')) {
    const nowhere = await cast('ana', { sessionId: session.id }, 'localhost:4000');
    assert.deepEqual([nowhere.statusCode, nowhere.json().code], [409, 'not-reachable'], 'a device could not reach a server that listens on this computer only');
  }
  assert.equal((await cast('ben', { sessionId: session.id })).statusCode, 404, 'someone else’s session');
  assert.equal((await app.inject({ method: 'POST', url: '/api/video/cast', payload: { sessionId: session.id } })).statusCode, 401);

  const made = (await cast('ana', { sessionId: session.id })).json() as { url: string; contentType: string; expiresAt: string };
  assert.match(made.url, /^http:\/\/192\.168\.1\.20:4000\/api\/video\/cast\/[\w.-]+\/file$/);
  assert.equal(made.contentType, 'video/x-matroska');
  assert.ok(Date.parse(made.expiresAt) < Date.now() + 12 * 3600_000 + 5000);
  const file = new URL(made.url).pathname;
  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ url, headers }); // no cookie: a cast device is not signed in
  const played = await get(file, { range: 'bytes=0-9' });
  assert.deepEqual([played.statusCode, played.rawPayload.length, played.headers['access-control-allow-origin']], [206, 10, '*']);
  assert.equal((await app.inject({ method: 'OPTIONS', url: file })).statusCode, 204);

  // The converted stream of the same file, by the same ticket.
  const t = (await begin(copied)).json() as { id: string };
  const hls = (await cast('ana', { sessionId: session.id, transcodeId: t.id })).json() as { url: string; contentType: string };
  assert.equal(hls.contentType, 'application/vnd.apple.mpegurl');
  const list = new URL(hls.url).pathname;
  const playlist = await get(list);
  assert.deepEqual([playlist.statusCode, playlist.body.startsWith('#EXTM3U'), playlist.headers['access-control-allow-origin']], [200, true, '*']);
  assert.equal((await get(list.replace('index.m3u8', 'init.mp4'))).statusCode, 200);
  assert.equal((await get(list.replace('index.m3u8', '0.m4s'))).statusCode, 200, 'segment names in the playlist are relative, so they carry the ticket');

  // One file in one session: nothing else opens with it.
  const other = (await begin(encoded)).json() as { id: string };
  assert.equal((await get(list.replace(t.id, other.id))).statusCode, 404, 'a stream of another file');
  await call('DELETE', `/api/video/transcodes/${other.id}`, 'ana');
  const second = (await call('POST', '/api/playback/sessions', 'ben', { fileId: copied })).json() as { id: string };
  assert.equal((await get(file.replace(session.id, second.id))).statusCode, 403, 'another session');
  assert.equal((await get(file.replace(/\.[\w-]{43}\/file$/, `.${'A'.repeat(43)}/file`))).statusCode, 403, 'a made-up signature');
  assert.equal((await get(file.replace(/\.(\d+)\.([\w-]{43})\/file$/, (_m, e: string, sig: string) => `.${Number(e) + 999}.${sig}/file`))).statusCode, 403, 'a longer life than was signed');
  const old = await castTicket(db, { id: copied, durationMs: null } as PlayableFile, users.ana!.id, session.id, Math.floor(Date.now() / 1000) - 3700);
  assert.equal((await get(`/api/video/cast/${old!.ticket}/file`)).statusCode, 403, 'expired');
  assert.equal((await get(`/api/video/cast/${'-'.repeat(36)}.9999999999.${'A'.repeat(43)}/file`)).statusCode, 403, 'not a ticket at all');

  // Playback rules hold for the device as for the person: turned off, neither the file nor the stream is given.
  await db.query(`update app_user set playback = '{"play":false}' where id = $1`, [users.ana!.id]);
  assert.deepEqual([(await get(file)).json().code, (await get(list)).json().code, (await get(list.replace('index.m3u8', '0.m4s'))).json().code], ['playback-policy', 'playback-policy', 'playback-policy']);
  await db.query(`update app_user set playback = '{}' where id = $1`, [users.ana!.id]);
  assert.equal((await get(list)).statusCode, 200);
  // A new password ends every link made before it.
  const { rows: [had] } = await db.query<{ password_hash: string }>(`select password_hash from app_user where id = $1`, [users.ana!.id]);
  await db.query(`update app_user set password_hash = 'another' where id = $1`, [users.ana!.id]);
  assert.deepEqual([(await get(file)).statusCode, (await get(list)).statusCode], [403, 403]);
  await db.query(`update app_user set password_hash = $2 where id = $1`, [users.ana!.id, had!.password_hash]);
  assert.equal((await get(list)).statusCode, 200);

  // The person's access is asked on every request: a title they may no longer play stops, and cannot be cast.
  await db.query(`update app_user set rating_cap = 'PG' where id = $1`, [users.ana!.id]);
  await db.query(`update work set metadata = '{"certification":"R"}' where id = (select work_id from file where id = $1)`, [copied]);
  assert.deepEqual([(await get(file)).statusCode, (await get(list)).statusCode], [403, 403]);
  assert.equal((await cast('ana', { sessionId: session.id })).statusCode, 404);
  await db.query(`update app_user set rating_cap = null where id = $1`, [users.ana!.id]);
  await db.query(`update work set metadata = '{}' where id = (select work_id from file where id = $1)`, [copied]);
  assert.equal((await get(file, { range: 'bytes=0-9' })).statusCode, 206);

  // The link ends with the session it was made for.
  await call('POST', `/api/playback/sessions/${second.id}/stop`, 'ben');
  await call('POST', `/api/playback/sessions/${session.id}/stop`, 'ana');
  assert.deepEqual([(await get(file)).statusCode, (await get(list)).statusCode], [403, 403]);
  assert.equal((await cast('ana', { sessionId: session.id })).statusCode, 404);
  await call('DELETE', `/api/video/transcodes/${t.id}`, 'ana');
});

test('who may convert: the person it was started for, while their rules and access allow it, up to the server’s limit', { skip }, async () => {
  assert.equal((await call('POST', '/api/video/transcodes', undefined, { fileId: copied, profile: chrome })).statusCode, 401);
  assert.equal((await begin(crypto.randomUUID())).statusCode, 404);
  assert.equal((await begin(copied, 'ana', { audioStreamIndex: 7 })).statusCode, 400);
  const t = (await begin(copied)).json() as { id: string; playlist: string };
  assert.equal((await call('GET', t.playlist, 'ben')).statusCode, 404, 'someone else’s stream');
  assert.equal((await call('DELETE', `/api/video/transcodes/${t.id}`, 'ben')).statusCode, 404);
  assert.equal((await call('GET', t.playlist)).statusCode, 401);
  // What is converting now is the admin's to see: whose it is, what it is, and how it is made.
  assert.equal((await call('GET', '/api/video/transcodes', 'ben')).statusCode, 403);
  await db.query(`update app_user set roles = '{admin}' where username = 'ben'`);
  const listed = (await call('GET', '/api/video/transcodes', 'ben')).json() as { id: string; username: string; title: string; video: string; audio: string; state: string; durationSec: number }[];
  assert.deepEqual(listed.map((c) => [c.id, c.username, c.title, c.video, c.audio]), [[t.id, 'ana', 'Test pattern', 'copy', 'aac']]);
  assert.ok(['converting', 'ahead', 'idle'].includes(listed[0]!.state) && listed[0]!.durationSec > 19);
  await db.query(`update app_user set roles = '{request}' where username = 'ben'`);
  // A title above the person's rating limit is not there for them, as everywhere else.
  await db.query(`update app_user set rating_cap = 'PG' where id = $1`, [users.ben!.id]);
  await db.query(`update work set metadata = '{"certification":"R"}' where id = (select work_id from file where id = $1)`, [encoded]);
  assert.equal((await begin(encoded, 'ben')).statusCode, 404);
  await db.query(`update app_user set rating_cap = null where id = $1`, [users.ben!.id]);
  // A file that is gone from the disk is refused at once, not on the first segment.
  await db.query(`update file set path = path || '.gone' where id = $1`, [encoded]);
  assert.equal((await begin(encoded, 'ana')).statusCode, 404);
  await db.query(`update file set path = replace(path, '.gone', '') where id = $1`, [encoded]);

  // The server's limit on conversions at once.
  await db.query(`insert into setting (key, value) values ('transcoder', '{"maxConcurrent":1}')`);
  const busy = await begin(encoded, 'ben');
  assert.deepEqual([busy.statusCode, busy.json().code], [503, 'transcode-busy']);
  await db.query(`update setting set value = '{"maxConcurrent":2}' where key = 'transcoder'`);
  const bensMade = await begin(encoded, 'ben');
  assert.equal(bensMade.statusCode, 201, bensMade.body);
  const bens = bensMade.json() as { id: string; playlist: string };

  // Converting turned off for a person: no new stream, and the one they have ends.
  await db.query(`update app_user set playback = '{"transcode":false}' where id = $1`, [users.ben!.id]);
  const off = await begin(copied, 'ben');
  assert.deepEqual([off.statusCode, off.json().code], [403, 'playback-policy']);
  const ended = await call('GET', bens.playlist, 'ben');
  assert.deepEqual([ended.statusCode, ended.json().code], [404, 'transcode-gone']);
  assert.ok(!existsSync(join(dir, `${process.pid}.0`, bens.id)));
  // Playback turned off altogether is refused by the same rule every play route has.
  await db.query(`update app_user set playback = '{"play":false}' where id = $1`, [users.ben!.id]);
  assert.equal((await begin(copied, 'ben')).json().code, 'playback-policy');

  // A title the person may no longer see.
  await db.query(`update work set status = 'orphaned' where id = (select work_id from file where id = $1)`, [copied]);
  assert.equal((await call('GET', `/api/video/transcodes/${t.id}/0.m4s`, 'ana')).statusCode, 404);
  await db.query(`update work set status = 'active' where id = (select work_id from file where id = $1)`, [copied]);
  assert.equal((await call('GET', t.playlist, 'ana')).statusCode, 404, 'and it does not come back');
});

test('a hardware encoder that fails hands the stream to software without ending it; one that works makes the same segments', { skip }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'muse-transcode-hw-'));
  const plan: TranscodePlan = { videoStreamIndex: 0, audioStreamIndex: 1, video: 'h264', audio: 'aac', videoCodec: 'mpeg2video', audioCodec: 'ac3', height: 180, videoKbps: 500, tonemap: false, burnSubtitleStreamIndex: null };
  const file = { id: encoded, path: join(dir, 'encoded.mkv'), workId: '', unitIds: [], durationMs: 26_000, size: 1000 };
  const probe = async (t: { dir: string; init: string | null }, n: number) => {
    const path = join(dir, `hw-${n}.mp4`);
    await writeFile(path, Buffer.concat([await readFile(t.init!), await readFile(join(t.dir, `${n}.m4s`))]));
    const { stdout } = await run(resolveBin('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags:stream=codec_name,height', '-of', 'json', path]);
    const out = JSON.parse(stdout) as { packets: { pts_time: string; flags: string }[]; streams: { codec_name: string; height: number }[] };
    // `key`: it starts on a keyframe and has no other, so it plays on its own and no bits go on extra ones.
    return { codec: out.streams[0]!.codec_name, height: out.streams[0]!.height, packets: out.packets.length, first: Number(out.packets[0]!.pts_time), key: out.packets[0]!.flags.startsWith('K') && out.packets.filter((p) => p.flags.startsWith('K')).length === 1 };
  };
  // No machine has this encoder working here: ffmpeg was not built with it, or there is no such GPU.
  const broken = realHardware.find((d) => !d.ok)?.id ?? (process.platform === 'darwin' ? 'nvenc' : 'videotoolbox');
  const failures: string[] = [];
  const failing = createTranscoder({ root, hardware: { pick: async () => broken, fail: (id, why) => { failures.push(`${id}: ${why}`); } } });
  try {
    const t = await failing.create({ userId: null, file, plan, segments: evenSegments(26), startSec: 3 });
    assert.ok(t !== 'busy');
    assert.equal(t.hardware, broken, 'tried first');
    assert.ok(Array.isArray(await failing.segment(t, 1)), `the request that was waiting is answered: ${t.error}`);
    assert.deepEqual([t.hardware, t.error, failures.length, failures[0]?.startsWith(`${broken}: `)], [null, null, 1, true], 'struck off once software had made a segment');
    assert.equal(t.run, 2, 'one hardware run, one software run');
    assert.equal(typeof await failing.init(t), 'string');
    const second = await probe(t, 1);
    assert.deepEqual([second.codec, second.height, second.packets, second.key], ['h264', 180, 2 * 24, true]);
    near(second.first, 2, 0.05);
  } finally { await failing.close(); }

  // The real thing, where this machine has one (VideoToolbox on a Mac; nothing in CI).
  const real = realHardware.find((d) => d.ok)?.id;
  if (real) {
    const working = createTranscoder({ root, hardware: { pick: async () => real, fail: (id, why) => assert.fail(`${id} failed: ${why}`) } });
    try {
      const t = await working.create({ userId: null, file, plan, segments: evenSegments(26), startSec: 5 });
      assert.ok(t !== 'busy');
      assert.ok(Array.isArray(await working.segment(t, 2)) && Array.isArray(await working.segment(t, 3)) && typeof await working.init(t) === 'string', String(t.error));
      assert.equal(t.hardware, real);
      for (const n of [2, 3]) {
        const seg = await probe(t, n);
        assert.deepEqual([seg.codec, seg.height, seg.packets, seg.key], ['h264', 180, 2 * 24, true], `segment ${n} with ${real}`);
        near(seg.first, n * 2, 0.05);
      }
      // It dies part way through a longer file, after the player has its init segment: software's segments would
      // not play against that, so the stream ends (the player starts another) and the encoder is not blamed.
      const longer = await working.create({ userId: null, file: { ...file, id: long, path: join(dir, 'long.mkv'), durationMs: 90_000 }, plan: { ...plan, videoCodec: 'h264', audioCodec: 'aac' }, segments: evenSegments(90) });
      assert.ok(longer !== 'busy');
      assert.ok(Array.isArray(await working.segment(longer, 0)) && longer.proc, String(longer.error));
      longer.proc.kill('SIGKILL');
      for (let i = 0; i < 100 && working.get(longer.id); i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual([working.get(longer.id), await working.segment(longer, 1)], [undefined, 'gone']);
    } finally { await working.close(); }
  }
  await rm(root, { recursive: true, force: true });
});

test('image subtitles are drawn into the picture, in time with it, wherever the stream starts', { skip }, async () => {
  await writeFile(join(dir, 'box.sup'), pgsTrack(30, 320, 180, 1)); // shown from 1 to 3 seconds, 5 to 7, 9 to 11, …
  await run(resolveBin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x204060:size=320x180:rate=24:duration=30', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30', '-i', join(dir, 'box.sup'),
    '-map', '0', '-map', '1', '-map', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '48', '-c:a', 'aac', '-c:s', 'copy', join(dir, 'pgs.mkv')]);
  const { rows: [f] } = await db.query<{ id: string }>(`with w as (insert into work (kind, title, added_at) values ('movie', 'Picture subtitles', now()) returning id) insert into file (work_id, path, size) select id, $1, 1000 from w returning id`, [join(dir, 'pgs.mkv')]);
  // This browser plays the file as it is: it is converted only because the subtitles have to be drawn in.
  const plays: CapabilityProfile = { ...chrome, containers: ['mp4', 'mkv'] };
  const decision = (await call('POST', '/api/playback/decision', 'ana', { fileId: f!.id, profile: plays })).json() as { decision: string; subtitles: { index: number; isText: boolean }[] };
  assert.deepEqual([decision.decision, decision.subtitles], ['direct play', [{ index: 2, codec: 'hdmv_pgs_subtitle', language: null, title: null, isDefault: false, isForced: false, isHearingImpaired: false, isText: false, isImage: true }]]);
  const asked = (await call('POST', '/api/playback/decision', 'ana', { fileId: f!.id, profile: plays, burnSubtitleStreamIndex: 2 })).json() as { decision: string; reasons: { code: string }[]; convert: { burnSubtitleStreamIndex: number } };
  assert.deepEqual([asked.decision, asked.reasons.map((r) => r.code), asked.convert.burnSubtitleStreamIndex], ['transcode', ['subtitle-burn'], 2]);
  for (const bad of [1, 7]) assert.equal((await begin(f!.id, 'ana', { profile: plays, burnSubtitleStreamIndex: bad })).statusCode, 400, 'not an image subtitle track');
  const made = await begin(f!.id, 'ana', { profile: plays, burnSubtitleStreamIndex: 2, startMs: 13_000 });
  assert.equal(made.statusCode, 201, made.body);
  const t = made.json() as { id: string; video: string; audio: string; burnSubtitleStreamIndex: number; reasons: { code: string }[] };
  assert.deepEqual([t.video, t.audio, t.burnSubtitleStreamIndex, t.reasons.map((r) => r.code)], ['h264', 'copy', 2, ['subtitle-burn']]);
  // How bright the picture is at a moment and a height, read from the segment that holds that moment.
  const grey = async (id: string, time: number, y: number) => {
    const n = Math.floor(time / 2);
    const segment = await startsOf(id, n);
    near(segment.video, n * 2, 0.05);
    assert.equal(segment.packets, 2 * 24);
    const { stdout } = await promisify(execFile)(resolveBin('ffmpeg'), ['-v', 'error', '-copyts', '-i', join(dir, `probe-${id}-${n}.mp4`), '-vf', `select='gte(t,${time})',crop=2:2:160:${y},format=gray`, '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer' });
    return stdout[0]!;
  };
  // The stream starts at 12 seconds. The box is shown from 13 to 15 and from 17 to 19 seconds, and not between. Read
  // where it sits, and above it.
  const [shown, above, between, again] = [await grey(t.id, 13.5, 145), await grey(t.id, 13.5, 60), await grey(t.id, 15.5, 145), await grey(t.id, 17.5, 145)];
  assert.ok(shown > 200 && again > 200, `the box is white where it is shown: ${shown}, ${again}`);
  assert.ok(between < 90 && above < 90, `and the picture is itself elsewhere: ${between}, ${above}`);
  await call('DELETE', `/api/video/transcodes/${t.id}`, 'ana');
  // A stream that starts while the box is on screen (at 6 seconds, inside 5 to 7) has it from its first frame, as a
  // stream from the start would: the subtitles are read from before the picture.
  const mid = (await begin(f!.id, 'ana', { profile: plays, burnSubtitleStreamIndex: 2, startMs: 7000 })).json() as { id: string };
  const [first, gone, back] = [await grey(mid.id, 6.1, 145), await grey(mid.id, 8.1, 145), await grey(mid.id, 9.5, 145)];
  assert.ok(first > 200 && back > 200 && gone < 90, `on screen at the first frame, off at 8 seconds, on again at 9.5: ${first}, ${gone}, ${back}`);
  await call('DELETE', `/api/video/transcodes/${mid.id}`, 'ana');
});

test('HDR is tone-mapped to SDR when the picture is re-encoded, where this ffmpeg can', { skip }, async (ctx) => {
  // A 10-bit pattern tagged as HDR10 (BT.2020, PQ). That the colours come out right was checked by eye and by number in Muse's own ffmpeg build; here, that the chain runs and the result is SDR.
  await run(resolveBin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=8', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8',
    // Marked on the frames: newer ffmpeg takes a file's colour marking from them, not from output options.
    '-vf', 'setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le', '-c:a', 'aac', join(dir, 'hdr.mkv')]);
  const { rows: [f] } = await db.query<{ id: string }>(`with w as (insert into work (kind, title, added_at) values ('movie', 'An HDR pattern', now()) returning id) insert into file (work_id, path, size) select id, $1, 1000 from w returning id`, [join(dir, 'hdr.mkv')]);
  const made = await begin(f!.id);
  assert.equal(made.statusCode, 201, made.body);
  const t = made.json() as { id: string; video: string; reasons: { code: string }[] };
  assert.equal(t.video, 'h264');
  assert.deepEqual((await db.query(`select hdr from file_stream where file_id = $1 and kind = 'video'`, [f!.id])).rows[0]?.hdr, ['hdr10'], 'the pattern is read as HDR10');
  await startsOf(t.id, 0);
  if (!await canTonemap()) { await call('DELETE', `/api/video/transcodes/${t.id}`, 'ana'); return ctx.skip('this ffmpeg was built without zimg (zscale): converted, not tone-mapped'); }
  const { stdout } = await run(resolveBin('ffprobe'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt,color_transfer,color_primaries', '-of', 'csv=p=0', join(dir, `probe-${t.id}-0.mp4`)]);
  assert.equal(stdout.trim(), 'yuv420p,bt709,bt709');
  await call('DELETE', `/api/video/transcodes/${t.id}`, 'ana');
});

test('scrub previews: asking for them makes them, the background pass makes the rest and clears what is left of files that are gone', { skip }, async () => {
  const ask = async () => (await call('GET', `/api/video/files/${long}/trickplay`, 'ana')).json() as { ready: boolean; height?: number; sheetUrl?: string };
  assert.deepEqual(await ask(), { ready: false, pending: true });
  let previews = await ask();
  for (let i = 0; i < 150 && !previews.ready; i++) { await new Promise((r) => setTimeout(r, 100)); previews = await ask(); }
  // A picture every ten seconds on one sheet of ten by ten: nine for the ninety seconds, and one for the moment past them that the file runs on.
  assert.deepEqual(previews, { ready: true, intervalSec: 10, width: 240, height: previews.height, cols: 10, rows: 10, sheets: 1, count: 10, sheetUrl: previews.sheetUrl });
  assert.match(previews.sheetUrl!, new RegExp(`^/api/video/files/${long}/trickplay/\\{n\\}\\.jpg\\?v=\\d+$`));
  assert.ok(previews.height! >= 134 && previews.height! <= 136, `a 16:9 picture: ${previews.height}`);
  const sheet = await call('GET', `/api/video/files/${long}/trickplay/0.jpg`, 'ana');
  assert.deepEqual([sheet.statusCode, sheet.headers['content-type'], sheet.rawPayload.subarray(0, 2).toString('hex')], [200, 'image/jpeg', 'ffd8']);
  // The last picture is there (the one before it again, as no keyframe is that late) and the place after it is empty: read the middle of each.
  await writeFile(join(dir, 'sheet.jpg'), sheet.rawPayload);
  const grey = async (col: number) => (await promisify(execFile)(resolveBin('ffmpeg'), ['-v', 'error', '-i', join(dir, 'sheet.jpg'), '-vf', `crop=40:40:${(col % 10) * 240 + 100}:${Math.floor(col / 10) * previews.height! + 48},scale=1:1,format=gray`, '-frames:v', '1', '-f', 'rawvideo', '-'], { encoding: 'buffer' })).stdout[0]!;
  assert.ok((await grey(9)) > 40 && (await grey(10)) < 12, `picture ten ${await grey(9)}, place eleven ${await grey(10)}`);
  assert.equal((await call('GET', `/api/video/files/${long}/trickplay/1.jpg`, 'ana')).statusCode, 404);
  assert.equal((await call('GET', `/api/video/files/${crypto.randomUUID()}/trickplay`, 'ana')).statusCode, 404);
  assert.equal((await call('GET', `/api/video/files/${long}/trickplay`)).statusCode, 401);

  // The background pass: a file nobody has played gets them too, and a folder whose file is gone is removed.
  await probeFileStreams(db, { id: encoded, path: join(dir, 'encoded.mkv') });
  const orphan = join(dir, 'cache', 'trickplay', crypto.randomUUID());
  await mkdir(orphan, { recursive: true });
  assert.deepEqual(await sweepTrickplay(db, { go: async () => false }), { made: 0, remaining: true }, 'told to stop, it stops before the next file');
  assert.deepEqual(await sweepTrickplay(db, { added: Date.now() }), { made: 0, remaining: false }, 'no library here asks for it as files are added');
  const swept = await sweepTrickplay(db);
  assert.ok(swept.made >= 1 && !swept.remaining, JSON.stringify(swept));
  // Twenty-six seconds: a third picture for the last six, though the keyframes may stop before them.
  assert.deepEqual([(await trickplayOf({ id: encoded, size: 1000 }))?.sheets, (await trickplayOf({ id: encoded, size: 1000 }))?.count], [1, 3]);
  assert.equal(await trickplayOf({ id: encoded, size: 2000 }), null, 'made from the file as it was: not used once the file has changed');
  assert.equal(existsSync(orphan), false);
  // A library set to never makes no new ones, and keeps those it has.
  const { rows: [lib] } = await db.query(`insert into library (name, kind, options) values ('No pictures', 'movie', '{"previews": "never"}') returning id`);
  const { rows: [root] } = await db.query(`insert into root_folder (path, kind, library_id) values ('/no-pictures', 'movie', $1) returning id`, [lib.id]);
  const { rows: [had] } = await db.query(`select id, root_folder_id as root from work where id = (select work_id from file where id = $1)`, [encoded]);
  await db.query(`update work set root_folder_id = $2 where id = $1`, [had.id, root.id]);
  await sweepTrickplay(db);
  assert.equal((await trickplayOf({ id: encoded, size: 1000 }))?.sheets, 1);
  await db.query(`update work set root_folder_id = $2 where id = $1`, [had.id, had.root]);
  assert.deepEqual(await sweepTrickplay(db), { made: 0, remaining: false }, 'nothing is made twice');

  // A file that cannot be read is marked, so it is not tried on every play (nor by the next pass), and says that none are coming.
  await copyFile(join(dir, 'copied.mkv'), join(dir, 'broken.mkv'));
  const { rows: [b] } = await db.query<{ id: string }>(`with w as (insert into work (kind, title, added_at) values ('movie', 'A broken file', now()) returning id) insert into file (work_id, path, size) select id, $1, 1000 from w returning id`, [join(dir, 'broken.mkv')]);
  await probeFileStreams(db, { id: b!.id, path: join(dir, 'broken.mkv') });
  await writeFile(join(dir, 'broken.mkv'), 'not a video any more');
  assert.deepEqual(await sweepTrickplay(db), { made: 0, remaining: false });
  assert.equal(existsSync(join(dir, 'cache', 'trickplay', `${b!.id}.failed`)), true);
  assert.deepEqual((await call('GET', `/api/video/files/${b!.id}/trickplay`, 'ana')).json(), { ready: false, pending: false });
  // A file that is not there at all (a library that is unplugged) is not marked: it is tried again.
  await rm(join(dir, 'cache', 'trickplay', `${b!.id}.failed`));
  await rm(join(dir, 'broken.mkv'));
  await sweepTrickplay(db);
  assert.equal(existsSync(join(dir, 'cache', 'trickplay', `${b!.id}.failed`)), false);
  await db.query(`delete from work where title = 'A broken file'`);

  // Someone whose rules do not let them play gets no pictures either.
  await db.query(`update app_user set playback = '{"play": false}' where username = 'ana'`);
  try {
    assert.equal((await call('GET', `/api/video/files/${long}/trickplay`, 'ana')).statusCode, 403);
    assert.equal((await call('GET', `/api/video/files/${long}/trickplay/0.jpg`, 'ana')).statusCode, 403);
  } finally {
    await db.query(`update app_user set playback = '{}' where username = 'ana'`);
  }
});

test('transcoder settings: an admin sees what hardware there is and chooses; nobody else does', { skip }, async () => {
  await db.query(`update app_user set roles = '{admin}' where username = 'ben'`);
  try {
    assert.equal((await call('GET', '/api/settings/transcoder', 'ana')).statusCode, 403);
    assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/transcoder', headers: users.ana!.headers, payload: { hardware: 'off' } })).statusCode, 403);
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings/transcoder', headers: users.ben!.headers, payload });
    await db.query(`delete from setting where key = 'transcoder'`);
    const fresh = (await call('GET', '/api/settings/transcoder', 'ben')).json();
    assert.deepEqual({ ...fresh, tempBytes: 0, canTonemap: true }, {
      maxConcurrent: 3, hardware: 'auto', encoders: [], using: null, tonemap: true, preset: 'veryfast', throttle: true, keepBehindSec: 60,
      canTonemap: true, tempDir: transcodeRoot(), tempBytes: 0,
    }, 'detection is off in these tests');
    assert.ok(Number.isInteger(fresh.tempBytes) && typeof fresh.canTonemap === 'boolean');
    const chosen = (await put({ hardware: 'qsv' })).json();
    assert.deepEqual([chosen.hardware, chosen.maxConcurrent, chosen.encoders, chosen.using], ['qsv', 3, [], null]);
    const tuned = (await put({ tonemap: false, preset: 'fast', throttle: false, keepBehindSec: 300 })).json();
    assert.deepEqual([tuned.tonemap, tuned.preset, tuned.throttle, tuned.keepBehindSec, tuned.hardware], [false, 'fast', false, 300, 'qsv']);
    for (const bad of [{ preset: 'placebo' }, { keepBehindSec: 5 }, { tonemap: 'yes' }]) assert.equal((await put(bad)).statusCode, 400, JSON.stringify(bad));
    // The self-test runs a real encode with what a stream would get: software here, at the speed chosen.
    assert.equal((await call('POST', '/api/settings/transcoder/test', 'ana')).statusCode, 403);
    const tested = (await call('POST', '/api/settings/transcoder/test', 'ben')).json();
    assert.deepEqual([tested.ok, tested.encoder, tested.name, tested.error, tested.fellBack], [true, null, 'Software (libx264)', null, null]);
    assert.ok(tested.fps > 0);
    // An encoder this machine does not have fails it, with ffmpeg's reason.
    assert.ok((await testEncode(process.platform === 'darwin' ? 'nvenc' : 'videotoolbox', [])).error);
    assert.deepEqual((await put({ maxConcurrent: 5 })).json().hardware, 'qsv', 'one setting changed keeps the other');
    for (const bad of [{ hardware: 'cuda' }, { maxConcurrent: 0 }, { maxConcurrent: 1.5 }]) assert.equal((await put(bad)).statusCode, 400, JSON.stringify(bad));
    assert.equal((await call('POST', '/api/settings/transcoder/detect', 'ana')).statusCode, 403);
    assert.deepEqual((await call('POST', '/api/settings/transcoder/detect', 'ben')).json().encoders, []);
  } finally {
    await db.query(`delete from setting where key = 'transcoder'`);
    await db.query(`update app_user set roles = '{request}' where username = 'ben'`);
  }
});

test('an ffmpeg paused when its server crashed is ended at the next start, and no other one', { skip: skip || process.platform === 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'muse-transcode-orphans-'));
  const elsewhere = await mkdtemp(join(tmpdir(), 'muse-transcode-elsewhere-'));
  const pids: number[] = [];
  // A stand-in for a server: starts ffmpeg on a stream of its own, pauses it, and then crashes or runs on.
  const server = async (at: string, crash: boolean, name?: string) => {
    const proc = spawn(process.execPath, ['-e', `
      const [bin, at, name] = process.argv.slice(1);
      const dir = at + '/' + (name || process.pid + '.0') + '/${randomUUID()}';
      require('node:fs').mkdirSync(dir, { recursive: true });
      const p = require('node:child_process').spawn(bin, ['-nostdin', '-v', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=64x64', '-f', 'hls', dir + '/run.1.m3u8'], { stdio: 'ignore' });
      p.on('spawn', () => { p.kill('SIGSTOP'); console.log(p.pid); });
      setInterval(() => {}, 1000);
    `, resolveBin('ffmpeg'), at, name ?? ''], { stdio: ['ignore', 'pipe', 'inherit'] });
    pids.push(proc.pid!);
    const pid = Number(await new Promise<string>((r) => proc.stdout.once('data', (d) => r(String(d)))));
    pids.push(pid);
    if (crash) await new Promise((r) => { proc.once('exit', r); proc.kill('SIGKILL'); });
    return pid;
  };
  const there = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    const orphan = await server(root, true);
    const others = {
      'a running server’s': await server(root, false),
      'one whose folder names no process here, but whose server runs (a container)': await server(root, false, '999999999.0'),
      'one left in another folder': await server(elsewhere, true),
    };
    // Someone else's command line, written to look like another row of the process list that names a bystander.
    const idle = (...args: string[]) => { const p = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...args], { stdio: 'ignore' }); pids.push(p.pid!); return p.pid!; };
    const bystander = idle();
    for (const newline of ['\n', '\r', '\u2028', '\u2029']) idle(`x${newline}${bystander} 1 ${process.getuid!()} ffmpeg ${root}/999999999.0/${randomUUID()}/run.1.m3u8`);
    await new Promise((r) => setTimeout(r, 300));
    Object.assign(others, { 'a process somebody else pointed at': bystander });
    const { LANG } = process.env;
    process.env.LANG = 'en_US.UTF-8'; // ps prints such characters as they are
    try { await createTranscoder({ root }).close(); } finally { if (LANG === undefined) delete process.env.LANG; else process.env.LANG = LANG; }
    for (let i = 0; i < 50 && there(orphan); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(there(orphan), false, 'the crashed server’s ffmpeg is gone');
    for (const [what, pid] of Object.entries(others)) assert.ok(there(pid), what);
  } finally {
    for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    for (const d of [root, elsewhere]) await rm(d, { recursive: true, force: true });
  }
});

test('housekeeping: ffmpeg stops when nobody is watching, the stream goes later, a crashed server’s folders go at the next start', { skip }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'muse-transcode-root-'));
  await run('mkdir', ['-p', join(root, '999999999', 'left-behind')]); // no process has this id
  let clock = Date.now();
  const transcoder = createTranscoder({ root, now: () => clock, maxConcurrent: () => 1 });
  if (process.platform !== 'win32') {
    assert.equal(statSync(root).mode & 0o777, 0o700, 'the converting folder is the server’s alone');
    // A link left where the folder should be is not followed (a private folder is used instead, and the server
    // carries on); and only folders named as ours are ever removed.
    const other = await mkdtemp(join(tmpdir(), 'muse-transcode-other-'));
    await run('mkdir', ['-p', join(other, 'not-ours')]);
    await run('ln', ['-s', other, join(other, 'trap')]);
    // Two private folders from earlier starts, each with what a crashed server left: both are cleared, not only the one used.
    const earlier = [await mkdtemp(join(tmpdir(), 'muse-transcode-')), await mkdtemp(join(tmpdir(), 'muse-transcode-'))];
    for (const e of earlier) await run('mkdir', ['-p', join(e, '999999999.0', 'left-behind'), join(e, 'not-ours')]);
    // Two more that cannot be read (as good as one that goes while it is being cleared): the server starts all the same.
    const shut = [await mkdtemp(join(tmpdir(), 'muse-transcode-')), await mkdtemp(join(tmpdir(), 'muse-transcode-'))];
    for (const d of shut) await run('chmod', ['000', d]);
    const wary = createTranscoder({ root: join(other, 'trap') });
    assert.deepEqual((await readdir(other)).sort(), ['not-ours', 'trap'], 'nothing was written through the link');
    await wary.close();
    for (const d of shut) { await run('chmod', ['700', d]); await rm(d, { recursive: true, force: true }); }
    for (const e of earlier) {
      assert.deepEqual([existsSync(join(e, '999999999.0')), existsSync(join(e, 'not-ours'))], [false, true]);
      await rm(e, { recursive: true, force: true });
    }
    // Something that is no folder in its place, and a leftover that cannot be removed: the server starts, and clears the rest.
    for (const [cmd, ...args] of [['touch', join(other, 'plain')], ['ln', '-s', join(other, 'nowhere'), join(other, 'dangling')]] as const) await run(cmd, args);
    for (const at of ['plain', 'dangling']) await createTranscoder({ root: join(other, at) }).close();
    assert.equal(existsSync(join(other, 'nowhere')), false);
    await run('mkdir', ['-p', join(other, '999999997.0', 'stuck', 'file'), join(other, '999999998.0')]);
    await run('chmod', ['500', join(other, '999999997.0', 'stuck')]);
    await (createTranscoder({ root: other })).close();
    assert.deepEqual([existsSync(join(other, '999999997.0')), existsSync(join(other, '999999998.0'))], [true, false]);
    await run('chmod', ['700', join(other, '999999997.0', 'stuck')]);
    assert.ok(existsSync(join(other, 'not-ours')));
    await rm(other, { recursive: true, force: true });
  }
  try {
    assert.match((await readdir(root)).join(), new RegExp(`^${process.pid}\\.\\d+$`));
    const plan: TranscodePlan = { videoStreamIndex: 0, audioStreamIndex: 1, video: 'h264', audio: 'aac', videoCodec: 'mpeg2video', audioCodec: 'ac3', height: 180, videoKbps: 500, tonemap: false, burnSubtitleStreamIndex: null };
    const file = { id: encoded, path: join(dir, 'encoded.mkv'), workId: '', unitIds: [], durationMs: 26_000, size: 1000 };
    const t = await transcoder.create({ userId: null, file, plan, segments: evenSegments(26) });
    assert.ok(t !== 'busy' && t.proc);
    assert.equal(await transcoder.create({ userId: null, file, plan, segments: evenSegments(26) }), 'busy');
    assert.equal(transcoder.count(), 1, 'a refused one leaves nothing behind');
    assert.ok(Array.isArray(await transcoder.segment(t, 0)));
    clock += 50_000;
    await transcoder.tick();
    assert.equal(t.proc, null, 'ffmpeg is stopped after 45 seconds with no request');
    assert.ok(existsSync(join(t.dir, '0.m4s')), 'what it made is kept for a while');
    assert.ok(Array.isArray(await transcoder.segment(t, 2)), 'and a later request starts it again');
    clock += 16 * 60_000;
    await transcoder.tick();
    assert.deepEqual([transcoder.count(), existsSync(t.dir)], [0, false]);
    assert.equal(await transcoder.segment(t, 0), 'gone');

    // A segment behind the run that is no longer on disk (cleared behind the player) starts a new run there.
    const back = await transcoder.create({ userId: null, file, plan, segments: evenSegments(26) });
    assert.ok(back !== 'busy');
    assert.ok(Array.isArray(await transcoder.segment(back, 3)));
    await rm(join(back.dir, '0.m4s'));
    const runs = back.run;
    assert.ok(Array.isArray(await transcoder.segment(back, 0)));
    assert.equal(back.run, runs + 1);
    await transcoder.remove(back.id);
    // Starts that arrive together cannot both take the last place. One person never holds every place: with two
    // places that is one stream each, and each new one of theirs ends the one before.
    const slow = createTranscoder({ root, now: () => clock, maxConcurrent: () => new Promise((r) => setTimeout(() => r(2), 20)) });
    try {
      const made = await Promise.all(Array.from({ length: 5 }, (_, i) => slow.create({ userId: `u${i}`, file, plan, segments: evenSegments(26) })));
      assert.deepEqual([made.filter((m) => m !== 'busy').length, slow.running()], [2, 2]);
      for (const m of made) if (m !== 'busy') await slow.remove(m.id);
      const mine = [];
      for (let i = 0; i < 4; i++) { clock += 1000; mine.push(await slow.create({ userId: 'ana', file, plan: { ...plan, video: 'copy' }, segments: evenSegments(26) })); slow.get((mine[i] as { id: string }).id)!.proc?.kill('SIGKILL'); await new Promise((r) => setTimeout(r, 50)); }
      assert.deepEqual([slow.count(), slow.get((mine[0] as { id: string }).id), slow.get((mine[2] as { id: string }).id)], [1, undefined, undefined]);
      const live = await slow.create({ userId: 'ana', file, plan, segments: evenSegments(26) });
      assert.notEqual(live, 'busy');
      assert.notEqual(await slow.create({ userId: 'bea', file, plan, segments: evenSegments(26) }), 'busy', 'someone else can still start one');
      // Asked for together, one person's streams still leave a place: three places, three at once from one person, two kept.
      const three = createTranscoder({ root, now: () => clock, maxConcurrent: () => new Promise((r) => setTimeout(() => r(3), 20)) });
      try {
        await Promise.all(Array.from({ length: 4 }, () => three.create({ userId: 'ana', file, plan, segments: evenSegments(26) })));
        assert.equal(three.count(), 2);
        assert.notEqual(await three.create({ userId: 'bea', file, plan, segments: evenSegments(26) }), 'busy');
      } finally { await three.close(); }
    } finally { await slow.close(); }
  } finally {
    await transcoder.close();
    await rm(root, { recursive: true, force: true });
  }
});
