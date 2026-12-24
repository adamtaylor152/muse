// A soak of the transcoder: three people seeking about, changing quality and walking away from streams of generated
// clips, over real HTTP so a request can be dropped part way. Then the proof that nothing is left behind: no ffmpeg
// process this server started, and no folder of segments.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { resolveBin } from '../src/bins.ts';
import type { CapabilityProfile } from '../src/playback-decision.ts';
import { reapStalePlayback } from '../src/playback.ts';
import { createTranscoder, evenSegments, type TranscodePlan } from '../src/transcode.ts';
import { skip as noDb, testDb } from './db.ts';

const run = promisify(execFile);
const hasFfmpeg = await run(resolveBin('ffmpeg'), ['-version']).then(() => true, () => false);
const skip = noDb || (!hasFfmpeg && 'ffmpeg not installed');
// MUSE_SOAK_ROUNDS=40 for a longer run than the suite's.
const ROUNDS = Number(process.env.MUSE_SOAK_ROUNDS) || 8;
const profile: CapabilityProfile = { containers: ['mp4'], video: [{ codec: 'h264', maxBitDepth: 8 }], audio: [{ codec: 'aac', maxChannels: 6 }] };

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let base: string;
let dir: string;
let files: string[];
const cookies: Record<string, string> = {};

/** ffmpeg processes whose command names this test's folders (every one this server starts reads a clip from them), running or paused. */
const ffmpegs = async () => (await run('ps', ['-axo', 'pid=,command='])).stdout.split('\n').filter((l) => /ffmpeg/.test(l) && l.includes(dir)).map((l) => Number(l.trim().split(/\s+/)[0]));
/** Until `ok`, or half a minute: a killed process takes a moment to go. */
const settled = async (ok: () => Promise<boolean>) => { for (let i = 0; i < 150 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 200)); return ok(); };
// Each person makes the same choices every run. (What the server answers still varies with who got there first.)
const chooser = (seed: number) => (n: number) => { seed = (seed * 1664525 + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };

before(async () => {
  if (skip) return;
  dir = await mkdtemp(join(tmpdir(), 'muse-soak-'));
  process.env.MUSE_TRANSCODE_DIR = join(dir, 'streams');
  process.env.MUSE_CACHE_DIR = join(dir, 'cache');
  ({ db, drop } = await testDb('transcode_soak'));
  app = buildApp({ db });
  base = await app.listen({ port: 0, host: '127.0.0.1' });
  const lavfi = (seconds: number) => ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=24:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`];
  // One whose picture is copied (only its container and sound stand in a browser's way), one that is re-encoded.
  await run(resolveBin('ffmpeg'), [...lavfi(120), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '48', '-c:a', 'ac3', join(dir, 'copied.mkv')]);
  await run(resolveBin('ffmpeg'), [...lavfi(90), '-c:v', 'mpeg2video', '-c:a', 'ac3', join(dir, 'encoded.mkv')]);
  // And a long one, which ffmpeg gets far enough ahead in to be paused, and cannot finish while a test looks at it.
  await run(resolveBin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=12:duration=900', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=900', '-c:v', 'mpeg2video', '-c:a', 'ac3', join(dir, 'long.mkv')]);
  for (const name of ['ana', 'ben', 'cy']) {
    await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, '{request}')`, [name, await hashPassword('a password')]);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password: 'a password' } });
    cookies[name] = String(login.headers['set-cookie']).split(';')[0]!;
  }
  // Five at once, so three people each have room to change quality (a new stream beside the one being left).
  await db.query(`insert into setting (key, value) values ('transcoder', '{"maxConcurrent":5}')`);
  files = [];
  for (const name of ['copied.mkv', 'encoded.mkv']) {
    files.push((await db.query<{ id: string }>(`with w as (insert into work (kind, title, added_at) values ('movie', $1, now()) returning id)
      insert into file (work_id, path, size) select id, $2, 1000000 from w returning id`, [name, join(dir, name)])).rows[0]!.id);
  }
});
after(async () => {
  if (skip) return;
  // Each step by itself, so a start that failed part way still clears what it made.
  await app?.close().catch(() => undefined);
  await drop?.().catch(() => undefined);
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('soak: through seeks, quality changes and abandoned streams, a stream ends with its session, and nothing is left when the server stops', { skip, timeout: 600_000 }, async () => {
  const call = (who: string, method: string, path: string, body?: object, signal?: AbortSignal) => fetch(`${base}${path}`, {
    method, signal, headers: { cookie: cookies[who]!, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const seen = { streams: 0, busy: 0, segments: 0, dropped: 0, switches: 0, abandoned: 0, mostAtOnce: 0 };
  const watching = setInterval(() => void ffmpegs().then((p) => { seen.mostAtOnce = Math.max(seen.mostAtOnce, p.length); }, () => undefined), 150);
  watching.unref();
  /** Streams that were given to a session, with whose they are. */
  const played: { who: string; id: string; playlist: string }[] = [];

  /** A stream of a clip at some quality, from somewhere in it. Null when the server is converting as many as it may. */
  const begin = async (who: string, pick: (n: number) => number, fileId: string) => {
    const res = await call(who, 'POST', '/api/video/transcodes', { fileId, profile, startMs: pick(80) * 1000, ...([{}, { maxKbps: 700 }, { maxKbps: 1500 }][pick(3)]) });
    if (res.status === 503) { seen.busy++; assert.equal(((await res.json()) as { code: string }).code, 'transcode-busy'); return null; }
    assert.equal(res.status, 201, await res.clone().text());
    seen.streams++;
    return (await res.json()) as { id: string; playlist: string };
  };
  /** A segment from anywhere in the stream, as a seek asks for. Now and then the player stops waiting part way. */
  const seek = async (who: string, pick: (n: number) => number, t: { id: string; playlist: string }) => {
    const count = [...(await (await call(who, 'GET', t.playlist)).text()).matchAll(/#EXTINF/g)].length;
    if (!count) return; // the stream ended under it (its session moved on)
    const i = pick(count);
    if (pick(4) === 0) {
      const gone = new AbortController();
      setTimeout(() => gone.abort(), 20 + pick(200));
      await call(who, 'GET', `/api/video/transcodes/${t.id}/${i}.m4s`, undefined, gone.signal).then((r) => r.arrayBuffer()).catch(() => undefined);
      seen.dropped++;
      return;
    }
    const res = await call(who, 'GET', `/api/video/transcodes/${t.id}/${i}.m4s`);
    // Busy (another seek of someone's took the last place), or its session's stream moved on: said so, never a crash.
    assert.ok([200, 404, 409, 503].includes(res.status), `segment ${i}: ${res.status} ${await res.clone().text()}`);
    if (res.status === 200) { seen.segments++; assert.ok((await res.arrayBuffer()).byteLength > 0); } else await res.arrayBuffer();
  };

  const person = async (who: string, n: number) => {
    const pick = chooser(20261224 + n);
    for (let round = 0; round < ROUNDS; round++) {
      const fileId = files[pick(2)]!;
      let t = await begin(who, pick, fileId);
      if (!t) { await new Promise((r) => setTimeout(r, 300)); continue; }
      let session: string | undefined;
      if (pick(3) > 0) {
        const made = await call(who, 'POST', '/api/playback/sessions', { fileId, transcodeId: t.id });
        assert.equal(made.status, 201, await made.clone().text());
        session = ((await made.json()) as { id: string }).id;
        played.push({ who, ...t });
      }
      for (let n = 0; n < 5; n++) await seek(who, pick, t);
      // A change of quality: a new stream, which the session moves to (the old one ends with that) or the player drops.
      if (pick(3) > 0) {
        const next = await begin(who, pick, fileId);
        if (next) {
          seen.switches++;
          if (session) {
            assert.equal((await call(who, 'POST', `/api/playback/sessions/${session}/progress`, { positionMs: 1000, transcodeId: next.id })).status, 200);
            played.push({ who, ...next });
          }
          else if (pick(2) === 0) await call(who, 'DELETE', `/api/video/transcodes/${t.id}`);
          t = next;
          for (let n = 0; n < 3; n++) await seek(who, pick, t);
        }
      }
      // How it ends: stopped properly, the stream alone dropped, or the tab simply closed.
      const how = pick(3);
      if (how === 0 && session) await call(who, 'POST', `/api/playback/sessions/${session}/stop`, { positionMs: 2000 });
      else if (how === 1) await call(who, 'DELETE', `/api/video/transcodes/${t.id}`);
      else seen.abandoned++;
    }
  };
  try { await Promise.all(['ana', 'ben', 'cy'].map(person)); } finally { clearInterval(watching); }
  console.log('soak:', JSON.stringify(seen));
  assert.ok(seen.streams >= ROUNDS && seen.segments >= ROUNDS * 4, 'the soak did real work');
  // (One over for an instant is a run being replaced at a seek: the old ffmpeg is killed as the new one starts.)
  assert.ok(seen.mostAtOnce <= 6, `no more ffmpeg at once than the server's limit of five (saw ${seen.mostAtOnce})`);
  assert.ok(seen.switches > 0 && seen.dropped > 0 && seen.abandoned > 0, 'quality was changed, requests were dropped part way, and streams were walked away from');

  // The people have gone. Sessions that went quiet are ended as the server's own upkeep ends them, and with the
  // server still running each stream a session played is gone at the next request for it: its ffmpeg and its folder.
  await db.query(`update playback_session set updated_at = now() - interval '1 day' where stopped_at is null`);
  assert.ok(await reapStalePlayback(db) > 0);
  assert.ok(played.length > 0);
  const [mine] = await readdir(process.env.MUSE_TRANSCODE_DIR!);
  for (const t of played) {
    assert.equal((await call(t.who, 'GET', t.playlist)).status, 404, 'a stream ends with its session');
    assert.equal(existsSync(join(process.env.MUSE_TRANSCODE_DIR!, mine!, t.id)), false, 'and its segments go with it');
  }
  const ended = new Set(played.map((t) => t.id));
  const still = async () => (await run('ps', ['-axo', 'command='])).stdout.split('\n').filter((l) => /ffmpeg/.test(l) && [...ended].some((id) => l.includes(id)));
  assert.ok(await settled(async () => (await still()).length === 0), 'and so does its ffmpeg');
  // What is left are streams no session ever played, walked away from. Those go when nobody has asked for them for a
  // while (the next test, which need not wait), or as here when the server stops.
  await app.close();
  assert.ok(await settled(async () => (await ffmpegs()).length === 0), `ffmpeg left running: ${(await ffmpegs()).join(', ')}`);
  const left = existsSync(process.env.MUSE_TRANSCODE_DIR!) ? await readdir(process.env.MUSE_TRANSCODE_DIR!) : [];
  assert.deepEqual(left, [], 'no folder of segments is left');
});

test('soak: streams nobody comes back to are stopped, then removed, by the upkeep alone', { skip, timeout: 120_000 }, async () => {
  const root = join(dir, 'idle');
  let clock = Date.now();
  const transcoder = createTranscoder({ root, now: () => clock, maxConcurrent: () => 3 });
  const plan: TranscodePlan = { videoStreamIndex: 0, audioStreamIndex: 1, video: 'h264', audio: 'aac', videoCodec: 'mpeg2video', audioCodec: 'ac3', height: 180, videoKbps: 500, tonemap: false, burnSubtitleStreamIndex: null };
  const file = { id: files[1]!, path: join(dir, 'long.mkv'), workId: '', unitIds: [], durationMs: 900_000, size: 1000 };
  try {
    // Twelve people start a stream each and never ask for it again. Three run; the rest are told the server is busy.
    const made = [];
    for (let i = 0; i < 12; i++) { clock += 100; made.push(await transcoder.create({ userId: `u${i}`, file, plan, segments: evenSegments(900), startSec: (i * 7) % 80 })); }
    const running = made.filter((m) => typeof m !== 'string');
    assert.equal(running.length, 3);
    assert.equal((await ffmpegs()).length, 3);
    // Far enough ahead of a player that never asks, ffmpeg is paused: a paused process must be ended too.
    assert.ok(await settled(async () => { await transcoder.tick(); return running.some((t) => t.stopped); }), 'ffmpeg is paused once it is well ahead');
    assert.equal((await ffmpegs()).length, 3, 'paused, not gone');
    clock += 50_000;
    await transcoder.tick();
    assert.ok(await settled(async () => (await ffmpegs()).length === 0), 'no ffmpeg runs for a stream nobody has asked for in 45 seconds');
    assert.equal(transcoder.count(), 3, 'what they made is kept a while, in case they come back');
    clock += 16 * 60_000;
    await transcoder.tick();
    assert.equal(transcoder.count(), 0);
    const folders = await readdir(root);
    assert.equal(folders.length, 1, 'only this transcoder’s own folder');
    assert.deepEqual(await readdir(join(root, folders[0]!)), [], 'and nothing in it');
  } finally {
    await transcoder.close();
  }
  assert.deepEqual(await readdir(root), [], 'which goes when it closes');
  assert.equal((await ffmpegs()).length, 0);
});
