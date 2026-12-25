// The video stream (Range, signed URLs, who may play what) and the playback decision.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { resolveBin } from '../src/bins.ts';
import { capBitrate, capToQuality, decidePlayback, hdrPlayable, playsAsItIs, type CapabilityProfile } from '../src/playback-decision.ts';
import type { FileStream } from '../src/streams.ts';
import { signedStreamUrl, SIGNED_URL_TTL_SEC, versionLabel } from '../src/video.ts';
import { extraKind, extraName } from '../src/extras.ts';
import { recordProgress } from '../src/watch-state.ts';
import { skip as noDb, testDb, url } from './db.ts';

// The stream and decision tests read a real clip made here.
const hasFfmpeg = await promisify(execFile)(resolveBin('ffmpeg'), ['-version']).then(() => true, () => false);
const skip = noDb || (!hasFfmpeg && 'ffmpeg not installed');

const stream = (s: Partial<FileStream> & Pick<FileStream, 'idx' | 'kind'>): FileStream => ({
  codec: null, profile: null, level: null, language: null, title: null, isDefault: false, isForced: false, bitRate: null,
  width: null, height: null, bitDepth: null, frameRate: null, pixFmt: null, colorTransfer: null, colorPrimaries: null,
  hdr: [], dvProfile: null, channels: null, channelLayout: null, sampleRate: null, atmos: false, isText: null, isHearingImpaired: false, ...s,
});
const h264 = stream({ idx: 0, kind: 'video', codec: 'h264', width: 1920, height: 1080, bitDepth: 8 });
const aac = stream({ idx: 1, kind: 'audio', codec: 'aac', channels: 2, isDefault: true, language: 'eng' });
/** Roughly a desktop Chrome: H.264 and AV1 in MP4, MKV and WebM, stereo-or-more AAC and Opus, no HEVC, no track switching. */
const chrome: CapabilityProfile = {
  containers: ['mp4', 'mkv', 'webm'],
  video: [{ codec: 'h264', maxWidth: 4096, maxHeight: 2304, maxBitDepth: 8 }, { codec: 'av1', maxBitDepth: 10, hdr: ['hdr10'] }, { codec: 'vp9', maxBitDepth: 8 }],
  audio: [{ codec: 'aac', maxChannels: 6 }, { codec: 'opus' }, { codec: 'mp3', maxChannels: 2 }, { codec: 'flac' }],
};

test('a client that could not play what it was told would play gets it repackaged, then converted', () => {
  const ask = (refused: 'file' | 'streams' | undefined, streams = [h264, aac]) => {
    const d = decidePlayback({ path: '/m/Film.mp4' }, streams, { ...chrome, refused });
    return [d.decision, d.needs, d.convert && [d.convert.video, d.convert.audio]];
  };
  assert.deepEqual(ask(undefined), ['direct play', null, ['copy', 'copy']]);
  assert.deepEqual(ask('file'), ['remux', 'remux', ['copy', 'copy']]);
  assert.deepEqual(ask('streams'), ['transcode', 'video', ['h264', 'aac']]);
  assert.deepEqual(ask('streams', [h264]), ['transcode', 'video', ['h264', null]], 'a silent file');
});

test('the decision: direct play, or what stands in the way and what would fix it', () => {
  const verdict = (path: string, streams: FileStream[], profile = chrome, audioStreamIndex?: number) => {
    const d = decidePlayback({ path }, streams, profile, { audioStreamIndex });
    return [d.decision, d.needs, d.reasons.map((r) => r.code)];
  };
  assert.deepEqual(verdict('/m/Film.mp4', [h264, aac]), ['direct play', null, []]);
  assert.deepEqual(verdict('/m/Film.M4V', [h264, aac]), ['direct play', null, []], 'm4v is mp4');
  assert.deepEqual(verdict('/m/Film.mkv', [h264, aac]), ['direct play', null, []]);
  assert.deepEqual(verdict('/m/Film.avi', [h264, aac]), ['remux', 'remux', ['container']]);
  assert.deepEqual(verdict('/m/Film.mkv', [{ ...h264, codec: 'hevc' }, aac]), ['transcode', 'video', ['video-codec']]);
  assert.deepEqual(verdict('/m/Film.mkv', [{ ...h264, width: 7680, height: 4320 }, aac]), ['transcode', 'video', ['video-resolution']]);
  assert.deepEqual(verdict('/m/Film.mkv', [{ ...h264, bitDepth: 10 }, aac]), ['transcode', 'video', ['video-bit-depth']]);
  const av1 = { ...h264, codec: 'av1', bitDepth: 10 };
  assert.deepEqual(verdict('/m/Film.mkv', [{ ...av1, hdr: ['hdr10'] }, aac]), ['direct play', null, []]);
  assert.deepEqual(verdict('/m/Film.mkv', [{ ...av1, hdr: ['dv', 'hdr10'] }, aac]), ['direct play', null, []], 'Dolby Vision over an HDR10 base layer plays as HDR10');
  assert.deepEqual(verdict('/m/Film.mkv', [{ ...av1, hdr: ['dv'] }, aac]), ['transcode', 'video', ['hdr', 'dolby-vision']], 'Dolby Vision alone needs a Dolby Vision client');
  assert.deepEqual(verdict('/m/Film.mkv', [{ ...av1, hdr: ['hlg'] }, aac]), ['transcode', 'video', ['hdr']]);
  assert.deepEqual([hdrPlayable(['hdr10plus'], ['hdr10']), hdrPlayable(['dv', 'hlg'], ['hdr10']), hdrPlayable(['dv'], ['dv']), hdrPlayable([], undefined), hdrPlayable(['hdr10'], undefined)], [true, false, true, true, false]);
  assert.deepEqual(verdict('/m/Film.mkv', [h264, { ...aac, codec: 'truehd', channels: 8 }]), ['transcode audio', 'audio', ['audio-codec']]);
  assert.deepEqual(verdict('/m/Film.mkv', [h264, { ...aac, channels: 8 }]), ['transcode audio', 'audio', ['audio-channels']]);
  assert.deepEqual(verdict('/m/Film.avi', [{ ...h264, codec: 'mpeg4' }, { ...aac, codec: 'dts' }]), ['transcode', 'video', ['container', 'video-codec', 'audio-codec']], 'every reason, and the costliest fix');
  assert.deepEqual(verdict('/m/Film.mkv', []), ['transcode', 'video', ['unreadable']]);
  assert.deepEqual(verdict('/m/Clip.mp4', [h264]), ['direct play', null, []], 'no sound is fine');

  // What converting does: streams the client can play are copied, the rest re-encoded.
  const convert = (path: string, streams: FileStream[], opts = {}) => decidePlayback({ path }, streams, chrome, opts).convert;
  assert.deepEqual(convert('/m/Film.avi', [h264, aac]), { video: 'copy', audio: 'copy', height: null, videoKbps: null, tonemap: false, burnSubtitleStreamIndex: null });
  assert.deepEqual(convert('/m/Film.mkv', [h264, { ...aac, codec: 'dts' }]), { video: 'copy', audio: 'aac', height: null, videoKbps: null, tonemap: false, burnSubtitleStreamIndex: null });
  assert.deepEqual(convert('/m/Film.mkv', [h264, { ...aac, codec: 'opus' }]), { video: 'copy', audio: 'aac', height: null, videoKbps: null, tonemap: false, burnSubtitleStreamIndex: null }, 'Opus plays here, but is not copied into the converted stream');
  assert.deepEqual(convert('/m/Film.mkv', [{ ...h264, codec: 'hevc', width: 3840, height: 2160 }, aac]), { video: 'h264', audio: 'copy', height: 1080, videoKbps: 11_808, tonemap: false, burnSubtitleStreamIndex: null });
  assert.deepEqual(convert('/m/Clip.avi', [{ ...h264, height: 480 }]), { video: 'copy', audio: null, height: null, videoKbps: null, tonemap: false, burnSubtitleStreamIndex: null });
  assert.equal(convert('/m/Film.mkv', []), null);
  // No keyframe index to cut a copied picture by: the picture is re-encoded, and the decision says so.
  const unindexed = decidePlayback({ path: '/m/Film.avi' }, [h264, aac], chrome, { canCopyVideo: false });
  assert.deepEqual([unindexed.decision, unindexed.needs, unindexed.reasons.map((r) => r.code), unindexed.convert?.video], ['transcode', 'video', ['container', 'video-copy'], 'h264']);
  // The decision, what it needs and its reasons always agree with what converting does, also for streams this client
  // plays but the converted stream cannot carry.
  const webm = { ...chrome, video: [...chrome.video, { codec: 'vp9' }], audio: [...chrome.audio, { codec: 'opus' }] };
  const kinds = (path: string, streams: FileStream[], opts = {}) => { const d = decidePlayback({ path }, streams, webm, opts); return [d.decision, d.needs, d.reasons.map((r) => r.code)]; };
  assert.deepEqual(kinds('/m/Film.avi', [{ ...h264, codec: 'vp9' }, aac]), ['transcode', 'video', ['container', 'video-copy']]);
  assert.deepEqual(kinds('/m/Film.avi', [h264, { ...aac, codec: 'opus' }]), ['transcode audio', 'audio', ['container', 'audio-copy']]);
  assert.deepEqual(kinds('/m/Film.mkv', [h264, { ...aac, codec: 'dts' }], { canCopyVideo: false }), ['transcode', 'video', ['audio-codec', 'video-copy']]);
  assert.deepEqual(kinds('/m/Film.mkv', [{ ...h264, codec: 'vp9' }, { ...aac, codec: 'opus' }]), ['direct play', null, []], 'a file that plays as it is has no reasons');
  assert.ok(playsAsItIs(capToQuality(decidePlayback({ path: '/m/Film.mkv' }, [h264, aac], chrome), 4000, 20_000)), 'only the chosen quality stands in the way');
  assert.ok(!playsAsItIs(unindexed));
  // A client that plays neither H.264 nor AAC (a browser without licensed codecs) cannot be converted for, and is told so.
  const open: CapabilityProfile = { containers: ['webm', 'mkv'], video: [{ codec: 'vp9' }], audio: [{ codec: 'opus' }] };
  const stuck = decidePlayback({ path: '/m/Film.mkv' }, [{ ...h264, codec: 'vp9' }, { ...aac, codec: 'ac3' }], open);
  assert.deepEqual([stuck.decision, stuck.convert, stuck.reasons.map((r) => r.code)], ['transcode', null, ['audio-codec', 'video-copy', 'client']]);
  assert.match(stuck.reasons.at(-1)!.message, /convert this to H\.264 video and AAC sound, which this browser cannot play either/);
  const plays = decidePlayback({ path: '/m/Film.mkv' }, [{ ...h264, codec: 'vp9' }, { ...aac, codec: 'opus' }], open);
  assert.deepEqual([plays.decision, plays.convert, plays.reasons], ['direct play', null, []]);
  assert.equal(capToQuality(plays, 2000, 9000), plays, 'a quality it cannot be converted to changes nothing');
  // The same for a picture that could be copied (AV1) on a client without H.264: a chosen quality changes nothing, and a
  // limit the file is over leaves nothing to offer, with the reason said.
  const av1Only: CapabilityProfile = { containers: ['mp4'], video: [{ codec: 'av1' }], audio: [{ codec: 'aac' }] };
  const copyable = decidePlayback({ path: '/m/Film.mp4' }, [{ ...h264, codec: 'av1' }, aac], av1Only);
  assert.deepEqual([copyable.decision, copyable.canEncode, copyable.convert?.video], ['direct play', false, 'copy']);
  assert.equal(capToQuality(copyable, 2000, 9000), copyable);
  const overLimit = capBitrate(copyable, 2000, 9000, { code: 'bitrate-limit', message: 'Over the limit.' });
  assert.deepEqual([overLimit.decision, overLimit.convert, overLimit.reasons.map((r) => r.code)], ['transcode', null, ['bitrate-limit', 'client']]);
  assert.equal(capBitrate(copyable, 2000, 1500, { code: 'bitrate-limit', message: 'Over the limit.' }), copyable, 'under the limit it plays as it is');
  // What it is called follows what converting would take, even when there is nothing to offer.
  const soundOnly = decidePlayback({ path: '/m/Film.mp4' }, [{ ...h264, codec: 'av1' }, { ...aac, codec: 'ac3' }], { ...av1Only, audio: [{ codec: 'opus' }] });
  assert.deepEqual([soundOnly.decision, soundOnly.needs, soundOnly.convert], ['transcode audio', 'audio', null]);
  // A bitrate to stay under: a file above it is re-encoded to fit, for the reason given; one below it is left alone.
  const direct = decidePlayback({ path: '/m/Film.mkv' }, [h264, aac], chrome);
  const capped = capToQuality(direct, 4000, 20_000);
  assert.deepEqual([capped.decision, capped.needs, capped.reasons.map((r) => r.code), capped.convert], ['transcode', 'video', ['quality'], { video: 'h264', audio: 'copy', height: 720, videoKbps: 3808, tonemap: false, burnSubtitleStreamIndex: null }]);
  assert.match(capped.reasons[0]!.message, /about 20 Mbps, more than the 4\.0 Mbps chosen/);
  assert.equal(capToQuality(direct, 4000, 3000), direct);
  const small = capToQuality(decidePlayback({ path: '/m/Film.mkv' }, [{ ...h264, codec: 'vc1' }, aac], chrome), 2000, 1500);
  assert.deepEqual([small.reasons.map((r) => r.code), small.convert?.videoKbps, small.convert?.height], [['video-codec'], 1808, 480], 'a picture re-encoded anyway stays under it too');

  // Two audio tracks: a client that cannot switch plays the first; asking for the second needs help.
  const commentary = stream({ idx: 2, kind: 'audio', codec: 'aac', channels: 2, language: 'eng', title: 'Commentary' });
  const french = stream({ idx: 1, kind: 'audio', codec: 'aac', channels: 2, language: 'fra' });
  const two = [h264, french, { ...commentary, isDefault: true }];
  assert.equal(decidePlayback({ path: '/m/Film.mkv' }, two, chrome).audioStreamIndex, 1, 'the first track is what will play');
  assert.deepEqual(verdict('/m/Film.mkv', two, chrome, 2), ['remux', 'remux', ['audio-track']]);
  const switching = { ...chrome, audioTrackSwitching: true };
  assert.equal(decidePlayback({ path: '/m/Film.mkv' }, two, switching).audioStreamIndex, 2, 'the default track when the client can switch');
  assert.deepEqual(verdict('/m/Film.mkv', two, switching, 1), ['direct play', null, []]);
  const d = decidePlayback({ path: '/m/Film.mkv' }, [h264, french, { ...commentary, codec: 'dts' },
    stream({ idx: 3, kind: 'subtitle', codec: 'subrip', isText: true, language: 'eng' }), stream({ idx: 4, kind: 'subtitle', codec: 'hdmv_pgs_subtitle', isText: false, isForced: true })], chrome);
  assert.deepEqual(d.audio.map((a) => [a.index, a.playable, a.selectable]), [[1, true, true], [2, false, false]]);
  assert.deepEqual(d.subtitles.map((s) => [s.index, s.isText, s.isForced]), [[3, true, false], [4, false, true]]);
  assert.match(decidePlayback({ path: '/m/Film.mkv' }, [{ ...h264, codec: 'hevc' }, aac], chrome).reasons[0]!.message, /HEVC \(H\.265\), which this browser cannot play/);
});

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let dir: string;
let film: string;
let adult: string;
let song: string;
let clip: string;
const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
const users: Record<string, { id: string; headers: { cookie: string } }> = {};

before(async () => {
  if (skip) return;
  ({ db, drop } = await testDb('video'));
  app = buildApp({ db });
  dir = await mkdtemp(join(tmpdir(), 'muse-video-'));
  await writeFile(join(dir, 'film.mkv'), bytes);
  await writeFile(join(dir, 'adult.mp4'), bytes);
  await writeFile(join(dir, 'song.flac'), bytes);
  // A real clip (made here, not anyone's film) for the decision to read.
  await promisify(execFile)(resolveBin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(dir, 'clip.mp4')]);
  for (const [name, cap] of [['ana', null], ['kid', 'PG']] as const) {
    const { rows: [u] } = await db.query(`insert into app_user (username, password_hash, roles, rating_cap) values ($1, $2, '{request}', $3) returning id`, [name, await hashPassword('a password'), cap]);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password: 'a password' } });
    users[name] = { id: u.id, headers: { cookie: String(login.headers['set-cookie']).split(';')[0]! } };
  }
  const file = async (kind: string, title: string, name: string, metadata = '{}') => (await db.query<{ id: string }>(
    `with w as (insert into work (kind, title, metadata, added_at) values ($1, $2, $3, now()) returning id)
     insert into file (work_id, path, size) select id, $4, 1000 from w returning id`, [kind, title, metadata, join(dir, name)])).rows[0]!.id;
  film = await file('movie', 'Big Buck Bunny', 'film.mkv', '{"certification":"G"}');
  adult = await file('movie', 'Sintel', 'adult.mp4', '{"certification":"R"}');
  song = await file('track', 'A song', 'song.flac');
  clip = await file('movie', 'Test pattern', 'clip.mp4');
});
after(async () => {
  if (skip) return;
  await app.close();
  await drop();
  await rm(dir, { recursive: true, force: true });
});

const get = (path: string, who?: string, headers: Record<string, string> = {}) => app.inject({ url: path, headers: { ...(who ? users[who]!.headers : {}), ...headers } });

test('the decision: image subtitles are drawn in, HDR is tone-mapped, and Dolby Vision alone is never re-encoded', () => {
  const pgs = stream({ idx: 2, kind: 'subtitle', codec: 'hdmv_pgs_subtitle', language: 'eng', isText: false });
  const srt = stream({ idx: 3, kind: 'subtitle', codec: 'subrip', language: 'eng', isText: true });
  const decide = (streams: FileStream[], burnSubtitleStreamIndex?: number, profile = chrome) => decidePlayback({ path: '/m/Film.mkv' }, streams, profile, { burnSubtitleStreamIndex });
  // A file that direct plays is converted for an image subtitle track, and says why.
  const burned = decide([h264, aac, pgs, srt], 2);
  assert.deepEqual([burned.decision, burned.needs, burned.reasons.map((r) => [r.code, r.streamIndex])], ['transcode', 'video', [['subtitle-burn', 2]]]);
  assert.match(burned.reasons[0]!.message, /PGS/);
  assert.deepEqual([burned.convert?.video, burned.convert?.audio, burned.convert?.burnSubtitleStreamIndex], ['h264', 'copy', 2]);
  // A text track is shown by the client itself, and a track that is not there changes nothing.
  for (const index of [3, 9, undefined]) assert.deepEqual([decide([h264, aac, pgs, srt], index).decision, decide([h264, aac, pgs, srt], index).convert?.burnSubtitleStreamIndex], ['direct play', null]);
  // HDR re-encoded for a client that cannot show it is tone-mapped; a copied picture is left alone.
  const hevc = { ...h264, codec: 'hevc', bitDepth: 10 };
  assert.deepEqual([decide([{ ...hevc, hdr: ['hdr10'] }, aac]).convert?.tonemap, decide([{ ...hevc, hdr: ['hlg'] }, aac]).convert?.tonemap, decide([hevc, aac]).convert?.tonemap], [true, true, false]);
  // Dolby Vision with no HDR10 layer: nothing to offer a client without Dolby Vision, and never a wrong-coloured picture.
  for (const dv of [{ ...hevc, hdr: ['dv'] }, { ...hevc, hdr: ['dv'], dvProfile: 5 }, { ...hevc, hdr: ['dv', 'hdr10'], dvProfile: 5 }]) {
    const d = decide([dv, aac]);
    assert.deepEqual([d.decision, d.convert, d.canEncode, d.dolbyVisionOnly, d.reasons.map((r) => r.code)], ['transcode', null, false, true, ['video-codec', 'dolby-vision']]);
    assert.match(d.reasons.at(-1)!.message, /profile 5/);
  }
  // A client that shows Dolby Vision plays it as it is. A limit it is over refuses rather than re-encoding; a chosen quality changes nothing.
  const dvClient: CapabilityProfile = { ...chrome, video: [...chrome.video, { codec: 'hevc', maxBitDepth: 10, hdr: ['dv'] }] };
  const plays = decide([{ ...hevc, hdr: ['dv'], dvProfile: 5 }, aac], undefined, dvClient);
  assert.deepEqual([plays.decision, plays.canEncode, plays.dolbyVisionOnly], ['direct play', false, true]);
  const limited = capBitrate(plays, 4000, 20_000, { code: 'bitrate-limit', message: 'Over the limit.' });
  assert.deepEqual([limited.convert, limited.reasons.map((r) => r.code)], [null, ['bitrate-limit', 'dolby-vision']]);
  assert.equal(capToQuality(plays, 4000, 20_000), plays);
  // It still plays as it is where the picture could not be copied (no keyframe index): there is just nothing to convert it to.
  const unindexed = decidePlayback({ path: '/m/Film.mkv' }, [{ ...hevc, hdr: ['dv'], dvProfile: 5 }, aac], dvClient, { canCopyVideo: false });
  assert.deepEqual([unindexed.decision, unindexed.reasons, unindexed.convert], ['direct play', [], null]);
  // Sound it cannot play, on a client without AAC either: both are said.
  const noAac = decide([{ ...hevc, hdr: ['dv'], dvProfile: 5 }, { ...aac, codec: 'dts' }], undefined, { ...dvClient, audio: [{ codec: 'opus' }] });
  assert.deepEqual([noAac.convert, noAac.reasons.map((r) => r.code)], [null, ['audio-codec', 'client']]);
  // Dolby Vision over an SDR picture (profile 8.2) is not Dolby Vision alone, though nothing else is marked.
  assert.equal(decide([{ ...hevc, hdr: ['dv'], dvProfile: 8 }, aac]).dolbyVisionOnly, false);
  // Only picture subtitles can be drawn in: teletext and the like are neither text Muse can send nor pictures it can draw.
  assert.equal(decide([h264, aac, stream({ idx: 2, kind: 'subtitle', codec: 'dvb_teletext', isText: false })], 2).decision, 'direct play');
  assert.equal(decide([{ ...hevc, hdr: ['dv', 'hdr10'], dvProfile: 8 }, aac]).dolbyVisionOnly, false, 'profile 8 has an HDR10 layer to convert from');
});

test('the stream: whole file, ranges for seeking, the right type, only for people who may see the title', { skip }, async () => {
  const whole = await get(`/api/video/files/${film}/stream`, 'ana');
  assert.deepEqual([whole.statusCode, whole.headers['content-type'], whole.headers['accept-ranges'], whole.rawPayload.length], [200, 'video/x-matroska', 'bytes', 1000]);
  const part = await get(`/api/video/files/${film}/stream`, 'ana', { range: 'bytes=100-199' });
  assert.deepEqual([part.statusCode, part.headers['content-range'], part.headers['content-length']], [206, 'bytes 100-199/1000', '100']);
  assert.deepEqual(part.rawPayload, bytes.subarray(100, 200));
  const tail = await get(`/api/video/files/${film}/stream`, 'ana', { range: 'bytes=900-' });
  assert.deepEqual([tail.statusCode, tail.headers['content-range'], tail.rawPayload.length], [206, 'bytes 900-999/1000', 100]);
  assert.equal((await get(`/api/video/files/${film}/stream`, 'ana', { range: 'bytes=5000-' })).statusCode, 416);
  const last = await get(`/api/video/files/${film}/stream`, 'ana', { range: 'bytes=-10' });
  assert.deepEqual([last.statusCode, last.headers['content-range']], [206, 'bytes 990-999/1000']);
  // HEAD: the headers a player probes for, without the file being read, for members too.
  const head = await app.inject({ method: 'HEAD', url: `/api/video/files/${film}/stream`, headers: users.ana!.headers });
  assert.deepEqual([head.statusCode, head.headers['content-length'], head.headers['accept-ranges'], head.headers['content-type'], head.rawPayload.length], [200, '1000', 'bytes', 'video/x-matroska', 0]);
  assert.equal((await get(`/api/video/files/${adult}/stream`, 'ana')).headers['content-type'], 'video/mp4');

  assert.equal((await get(`/api/video/files/${film}/stream`)).statusCode, 401, 'signed out');
  assert.equal((await get(`/api/video/files/${adult}/stream`, 'kid')).statusCode, 404, 'above their rating cap');
  assert.equal((await get(`/api/video/files/${song}/stream`, 'ana')).statusCode, 404, 'music has its own stream');
  assert.equal((await get(`/api/video/files/${crypto.randomUUID()}/stream`, 'ana')).statusCode, 404);
  await db.query(`update file set path = $2 where id = $1`, [song, join(dir, 'gone.mkv')]);
  await db.query(`update work set kind = 'movie' where id = (select work_id from file where id = $1)`, [song]);
  assert.equal((await get(`/api/video/files/${song}/stream`, 'ana')).statusCode, 404, 'not on disk');
});

test('signed URLs play without a cookie, until they expire, for that file and person only', { skip }, async () => {
  const made = await app.inject({ method: 'POST', url: `/api/video/files/${film}/stream-url`, headers: users.ana!.headers });
  assert.equal(made.statusCode, 200);
  const { url: signed, expiresAt } = made.json() as { url: string; expiresAt: string };
  assert.ok(Date.parse(expiresAt) > Date.now() + (SIGNED_URL_TTL_SEC - 60) * 1000);
  const played = await get(signed, undefined, { range: 'bytes=0-9' });
  assert.deepEqual([played.statusCode, played.rawPayload.length], [206, 10], 'no cookie needed');

  assert.equal((await get(`/api/video/signed/${film}`)).statusCode, 400, 'unsigned');
  assert.equal((await get(signed.replace(/s=[^&]+/, 's=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'))).statusCode, 403, 'a made-up signature');
  assert.equal((await get(signed.replace(film, adult))).statusCode, 403, 'another file');
  assert.equal((await get(signed.replace(/e=\d+/, `e=${Math.floor(Date.now() / 1000) + 999_999}`))).statusCode, 403, 'a longer life than was signed');
  assert.equal((await get(signed.replace(users.ana!.id, users.kid!.id))).statusCode, 403, 'another person');
  const old = await signedStreamUrl(db, film, users.ana!.id, Math.floor(Date.now() / 1000) - SIGNED_URL_TTL_SEC - 5);
  assert.equal((await get(old!.url)).statusCode, 403, 'expired');
  assert.equal((await app.inject({ method: 'HEAD', url: signed })).statusCode, 200);
  assert.equal(await signedStreamUrl(db, film, crypto.randomUUID()), undefined, 'nobody to sign for');

  // The person's rights are checked when the link is used, not only when it was made.
  const forKid = (await app.inject({ method: 'POST', url: `/api/video/files/${film}/stream-url`, headers: users.kid!.headers })).json().url as string;
  assert.equal((await get(forKid)).statusCode, 200);
  await db.query(`update work set metadata = '{"certification":"R"}' where id = (select work_id from file where id = $1)`, [film]);
  assert.equal((await get(forKid)).statusCode, 403);
  await db.query(`update work set metadata = '{"certification":"G"}' where id = (select work_id from file where id = $1)`, [film]);
  assert.equal((await app.inject({ method: 'POST', url: `/api/video/files/${adult}/stream-url`, headers: users.kid!.headers })).statusCode, 404);
  // Changing a password ends that person's links.
  await db.query(`update app_user set password_hash = $2 where id = $1`, [users.kid!.id, await hashPassword('another password')]);
  assert.equal((await get(forKid)).statusCode, 403);
  assert.equal((await get(signed)).statusCode, 200, 'other people’s links are untouched');
  assert.equal((await app.inject({ method: 'POST', url: `/api/video/files/${film}/stream-url` })).statusCode, 401);
});

test('the decision endpoint reads a file it has not seen, and answers for this client', { skip }, async () => {
  const decide = (fileId: string, profile: CapabilityProfile, who = 'ana') => app.inject({ method: 'POST', url: '/api/playback/decision', headers: users[who]!.headers, payload: { fileId, profile } });
  const ok = (await decide(clip, chrome)).json();
  assert.deepEqual([ok.decision, ok.reasons, ok.container, ok.videoStreamIndex, ok.audioStreamIndex], ['direct play', [], 'mp4', 0, 1]);
  assert.deepEqual([ok.mayConvert, ok.canEncode, 'bitrateKbps' in ok], [true, true, true], 'what a quality menu needs to know');
  assert.equal((await db.query(`select count(*)::int as n from file_stream where file_id = $1`, [clip])).rows[0].n, 2, 'read on demand and kept');
  const no = (await decide(clip, { containers: ['mp4'], video: [{ codec: 'hevc' }], audio: [{ codec: 'aac' }] })).json();
  assert.deepEqual([no.decision, no.needs, no.reasons.map((r: { code: string }) => r.code), no.convert], ['transcode', 'video', ['video-codec', 'client'], null], 'a client with no H.264 cannot be converted for');
  const unread = (await decide(film, chrome)).json();
  assert.deepEqual([unread.decision, unread.reasons[0].code], ['transcode', 'unreadable'], 'not a real video file');
  assert.equal((await decide(adult, chrome, 'kid')).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/playback/decision', headers: users.ana!.headers, payload: { fileId: clip, profile: chrome, audioStreamIndex: 7 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/playback/decision', headers: users.ana!.headers, payload: { fileId: clip } })).statusCode, 400);
});

test('what to play: the film, or the episode this person is on, with where they left off and what comes next', { skip }, async () => {
  const play = async (workId: string, who = 'ana', unit?: string) => {
    const r = await get(`/api/video/play/${workId}${unit ? `?unit=${unit}` : ''}`, who);
    return r.statusCode === 200 ? r.json() : r.statusCode;
  };
  const workOf = async (fileId: string) => (await db.query(`select work_id from file where id = $1`, [fileId])).rows[0].work_id as string;
  const filmWork = await workOf(clip);
  assert.deepEqual(await play(filmWork), { workId: filmWork, kind: 'movie', title: 'Test pattern', year: null, unit: null, file: { id: clip, durationMs: (await play(filmWork)).file.durationMs }, positionMs: 0, watched: false, next: null });
  await db.query(`insert into watch_state (user_id, work_id, position_ms, duration_ms) values ($1, $2, 42000, 90000)`, [users.ana!.id, filmWork]);
  assert.equal((await play(filmWork)).positionMs, 42000);
  const shared = await workOf(film);
  await db.query(`insert into watch_state (user_id, work_id, position_ms) values ($1, $2, 7000)`, [users.ana!.id, shared]);
  assert.deepEqual([(await play(shared)).positionMs, (await play(shared, 'kid')).positionMs], [7000, 0], 'each person has their own place');
  assert.equal(await play(await workOf(adult), 'kid'), 404, 'above their rating cap');
  assert.equal(await play(crypto.randomUUID()), 404);

  // A series: three episodes and a special have files, one episode has none.
  const { rows: [show] } = await db.query(`insert into work (kind, title, year, added_at) values ('series', 'Colour Bars', 2024, now()) returning id`);
  const ep: Record<string, string> = {};
  for (const [s, e, has] of [[1, 1, true], [1, 2, true], [1, 3, false], [2, 1, true], [0, 1, true]] as const) {
    const { rows: [u] } = await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', $2, $3) returning id`, [show.id, `S${s}E${e}`, { aired: { season: s, episode: e } }]);
    ep[`${s}x${e}`] = u.id;
    if (has) await db.query(`insert into file (work_id, path, size, unit_ids) values ($1, $2, 10, $3)`, [show.id, join(dir, `bars-${s}-${e}.mkv`), [u.id]]);
  }
  const at = async (unit?: string) => { const t = await play(show.id, 'ana', unit); return [t.unit?.title, t.positionMs, t.watched, t.next?.season ?? null, t.next?.episode ?? null, Boolean(t.file)]; };
  assert.deepEqual(await at(), ['S1E1', 0, false, 1, 2, true], 'nothing seen: the first episode, not the special');
  const seen = (unit: string, watched: boolean, positionMs: number, daysAgo = 0) => db.query(
    `insert into watch_state (user_id, work_id, unit_id, watched, position_ms, updated_at) values ($1, $2, $3, $4, $5, now() - make_interval(days => $6))
     on conflict (user_id, item_id) do update set watched = excluded.watched, position_ms = excluded.position_ms, updated_at = excluded.updated_at`, [users.ana!.id, show.id, unit, watched, positionMs, daysAgo]);
  await seen(ep['1x1']!, true, 0);
  assert.deepEqual(await at(), ['S1E2', 0, false, 2, 1, true], 'the first one not seen yet; the episode without a file is skipped for what comes next');
  await seen(ep['1x2']!, false, 30_000);
  assert.deepEqual(await at(), ['S1E2', 30_000, false, 2, 1, true], 'the one they are partway through');
  await seen(ep['2x1']!, false, 10_000, 2);
  assert.deepEqual(await at(), ['S1E2', 30_000, false, 2, 1, true], 'of two left part way, the one touched last');
  await seen(ep['1x1']!, true, 0); // watched again since: the half-watched ones no longer hold the show back
  assert.deepEqual((await at()).slice(0, 2), ['S1E2', 30_000], 'still the first one not finished, from where it was left');
  await seen(ep['2x1']!, false, 0, 2);
  await seen(ep['1x2']!, true, 0);
  assert.deepEqual(await at(), ['S2E1', 0, false, null, null, true], 'the last episode has nothing after it');
  assert.deepEqual(await at(ep['1x1']), ['S1E1', 0, true, 1, 2, true], 'an episode asked for by name, even if seen');
  assert.deepEqual(await at(ep['0x1']), ['S0E1', 0, false, null, null, true], 'a special does not lead into the series');
  assert.deepEqual(await at(ep['1x3']), ['S1E3', 0, false, null, null, false], 'an episode with no file says so');
  assert.equal(await play(show.id, 'ana', crypto.randomUUID()), 404);
  await seen(ep['2x1']!, true, 0);
  assert.deepEqual((await at()).slice(0, 1), ['S0E1'], 'everything seen but the special');
});

test('extras: found by folder or name ending, played by file id, and never the film itself', { skip }, async () => {
  const d = '/media/Films/Colour Bars (2024)';
  const kinds = (paths: string[]) => paths.map((p) => extraKind(d, join(d, p)));
  assert.deepEqual(kinds(['Colour Bars (2024).mkv', 'Trailers/Teaser.mkv', 'Behind The Scenes/On set.mkv', 'Deleted Scenes/Alt ending.mkv', 'Extras/Gallery.mkv', 'Featurettes/sub/Deep.mkv']),
    [null, 'trailer', 'behind-the-scenes', 'deleted-scene', 'other', 'featurette']);
  assert.deepEqual(kinds(['Colour Bars (2024)-trailer.mkv', 'Making of-featurette.mp4', 'Chat-interview.mkv', 'trailer.mkv', 'The Trailer Park.mkv', 'The Big Short.mkv']),
    ['trailer', 'featurette', 'interview', 'trailer', null, null], 'the ending has to be set off from the name');
  assert.deepEqual(['Making of-featurette.mp4', 'Trailers/Teaser.one.mkv', '-trailer.mkv'].map((p) => extraName(join(d, p))), ['Making of', 'Teaser one', '-trailer']);

  // A film with one small file and a larger making-of: the film plays, the extra is asked for by its own id.
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, added_at) values ('movie', 'Grey Card', 2024, now()) returning id`);
  const add = async (name: string, size: number, extra: string | null) =>
    (await db.query(`insert into file (work_id, path, size, extra, duration_ms) values ($1, $2, $3, $4, 60000) returning id`, [w.id, join(dir, name), size, extra])).rows[0].id as string;
  const main = await add('Grey Card (2024).mkv', 10, null);
  const making = await add('Making of-featurette.mkv', 500, 'featurette');
  const play = async (unit?: string) => (await get(`/api/video/play/${w.id}${unit ? `?unit=${unit}` : ''}`, 'ana')).json();
  assert.equal((await play()).file.id, main, 'the larger extra does not win');
  assert.deepEqual(await play(making), { workId: w.id, kind: 'movie', title: 'Grey Card: Making of', year: 2024, unit: null, file: { id: making, durationMs: 60000 }, positionMs: 0, watched: false, next: null, extra: true });
  const listed = (await get(`/api/works/${w.id}/streams`, 'ana')).json() as { fileId: string; extra: string | null; name: string | null; path?: string }[];
  assert.deepEqual(listed.map((f) => [f.fileId, f.extra, f.name, 'path' in f]).sort(), [[main, null, null, false], [making, 'featurette', 'Making of', false]].sort());

  // Watching the extra to its end leaves the film unwatched and without a resume point.
  assert.equal(await recordProgress(db, { userId: users.ana!.id, workId: w.id, unitId: null, fileId: making, positionMs: 59000, durationMs: 60000 }), false);
  assert.equal((await db.query(`select 1 from watch_state where user_id = $1 and work_id = $2`, [users.ana!.id, w.id])).rowCount, 0);
  assert.equal(await recordProgress(db, { userId: users.ana!.id, workId: w.id, unitId: null, fileId: main, positionMs: 59000, durationMs: 60000 }), true);
});

test('versions: every file of a title is listed, one can be asked for, and the one a person is part way through plays on', { skip }, async () => {
  assert.equal(versionLabel({ width: 1920, height: 800, hdr: [], codec: 'h264', edition: 'Extended' }), 'Extended, 1080p, H.264');
  assert.equal(versionLabel({ width: 3840, height: 2160, hdr: ['dv', 'hdr10'], codec: 'hevc' }), '4K Dolby Vision, HEVC');
  assert.equal(versionLabel({ width: null, height: null, hdr: null, codec: null, resolution: '2160p' }), '4K', 'a file not looked inside yet goes by its name');
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, metadata, added_at) values ('movie', 'Three Cuts', 2024, '{"certification":"G"}', now()) returning id`);
  const add = async (name: string, size: number) => (await db.query(`insert into file (work_id, path, size, duration_ms, facts) values ($1, $2, $3, 60000, '{"resolution":"1080p"}') returning id`, [w.id, join(dir, name), size])).rows[0].id as string;
  const [small, big] = [await add('Three Cuts a.mkv', 10), await add('Three Cuts b.mkv', 99)];
  const play = async (file?: string) => get(`/api/video/play/${w.id}${file ? `?file=${file}` : ''}`, 'ana');
  const first = (await play()).json();
  assert.deepEqual([first.file.id, first.versions.map((v: { fileId: string }) => v.fileId), first.versions[0].label], [big, [big, small], '1080p']);
  assert.equal((await play(small)).json().file.id, small);
  assert.equal((await play(film)).statusCode, 404, 'a file of another title');
  await db.query(`insert into playback_session (user_id, file_id, work_id, state, stopped_at) values ($1, $2, $3, 'stopped', now())`, [users.ana!.id, small, w.id]);
  assert.equal((await play()).json().file.id, big, 'played before, but not left part way');
  await db.query(`insert into watch_state (user_id, work_id, position_ms, duration_ms) values ($1, $2, 30000, 60000)`, [users.ana!.id, w.id]);
  const resumed = (await play()).json();
  assert.deepEqual([resumed.file.id, resumed.positionMs], [small, 30000]);
  assert.equal((await get(`/api/video/play/${w.id}`, 'kid')).json().file.id, big, 'someone else’s choice is theirs');
});

test('play links: Muse’s own player when Muse has the file, in the order this person prefers', { skip }, async () => {
  const workOf = async (fileId: string) => (await db.query(`select work_id from file where id = $1`, [fileId])).rows[0].work_id as string;
  const [bunny, restricted] = [await workOf(film), await workOf(adult)];
  const { rows: [noFile] } = await db.query(`insert into work (kind, title, metadata, added_at) values ('movie', 'Elephants Dream', '{"certification":"G"}', now()) returning id`);
  const { rows: [jf] } = await db.query(`insert into media_server (kind, name, settings) values ('jellyfin', 'Jelly', '{"url":"http://jf.local:8096","token":"t"}') returning id`);
  for (const [w, key] of [[bunny, 'b1'], [restricted, 'r1'], [noFile.id, 'n1']]) await db.query(`insert into external_id (provider, namespace, value, work_id) values ('jellyfin', $1, $2, $3)`, [jf.id, key, w]);
  const links = async (workId: string, who = 'ana') => { const r = await get(`/api/works/${workId}/play`, who); return r.statusCode === 200 ? (r.json() as { kind: string; url: string }[]).map((l) => l.kind) : `${r.statusCode} ${r.body}`; };
  assert.deepEqual(await links(bunny), ['muse', 'jellyfin']);
  assert.equal(((await get(`/api/works/${bunny}/play`, 'ana')).json() as { url: string }[])[0]!.url, `#/play/${bunny}`);
  assert.deepEqual(await links(noFile.id), ['jellyfin'], 'nothing for Muse to play');
  assert.match(String(await links(restricted, 'kid')), /^404/, 'a title above their rating cap is not found at all');

  const put = (target: string, who = 'ana') => app.inject({ method: 'PUT', url: '/api/me/play-target', headers: users[who]!.headers, payload: { target } });
  assert.deepEqual((await get('/api/me/play-target', 'ana')).json(), { target: 'muse' });
  assert.equal((await put('jellyfin')).statusCode, 200, 'a member sets their own');
  assert.deepEqual((await get('/api/me/play-target', 'ana')).json(), { target: 'jellyfin' });
  assert.deepEqual([await links(bunny), await links(bunny, 'kid')], [['jellyfin', 'muse'], ['muse', 'jellyfin']], 'each person’s own choice');
  assert.equal((await put('vlc')).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/me/play-target', payload: { target: 'plex' } })).statusCode, 401);

  // Continue watching says which entries Muse can play itself.
  const at = (workId: string, positionMs: number) => db.query(
    `insert into watch_state (user_id, work_id, position_ms, duration_ms) values ($1, $2, $3, 600000)
     on conflict (user_id, item_id) do update set position_ms = excluded.position_ms, duration_ms = excluded.duration_ms, updated_at = now()`, [users.ana!.id, workId, positionMs]);
  await at(bunny, 120_000);
  await at(noFile.id, 240_000);
  const cont = (await get('/api/me/continue', 'ana')).json() as { workId: string; playable: boolean }[];
  assert.deepEqual([cont.find((c) => c.workId === bunny)?.playable, cont.find((c) => c.workId === noFile.id)?.playable], [true, false]);
});
