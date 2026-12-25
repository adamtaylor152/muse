// Load: many people browsing and direct playing at once, with as many conversions as the server allows, round after
// round over real HTTP. What is measured is whether the server gives back what it took: open files, ffmpeg processes,
// folders of segments, and memory that does not climb from one round to the next. Response times are printed.
// MUSE_LOAD_ROUNDS=30 for a longer run than the suite's.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { resolveBin } from '../src/bins.ts';
import { skip as noDb, testDb } from './db.ts';

const run = promisify(execFile);
const hasFfmpeg = await run(resolveBin('ffmpeg'), ['-version']).then(() => true, () => false);
const skip = noDb || (!hasFfmpeg && 'ffmpeg not installed');
const ROUNDS = Number(process.env.MUSE_LOAD_ROUNDS) || 4;
// AT_ONCE requests are in flight at any moment. (Hundreds of connections opened in the same instant overflow the
// operating system's queue of connections waiting to be accepted, 128 on macOS, before the server sees them.)
const PEOPLE = 8, BROWSES = 200, RANGES = 200, SLOTS = 3, AT_ONCE = 64;
const profile = { containers: ['mp4'], video: [{ codec: 'h264', maxBitDepth: 8 }], audio: [{ codec: 'aac', maxChannels: 6 }] };

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let base: string;
let dir: string;
let library: string;
let direct: { id: string; size: number };
let converted: string;
let titles: string[];
const cookies: string[] = [];
const open = new Set<Socket>();

const ffmpegs = async () => (await run('ps', ['-axo', 'pid=,command='])).stdout.split('\n').filter((l) => /ffmpeg/.test(l) && l.includes(dir)).length;
const settled = async (ok: () => Promise<boolean>) => { for (let i = 0; i < 60 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 200)); return ok(); };
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
/** What the process holds now: open files (and sockets), and memory after a collection. */
const sample = () => {
  gc();
  const m = process.memoryUsage();
  return { fds: readdirSync('/dev/fd').length, heapMb: Math.round(m.heapUsed / 2 ** 20), rssMb: Math.round(m.rss / 2 ** 20) };
};
const centile = (ms: number[], p: number) => Math.round([...ms].sort((a, b) => a - b)[Math.min(ms.length - 1, Math.floor(ms.length * p))]!);

before(async () => {
  if (skip) return;
  dir = await mkdtemp(join(tmpdir(), 'muse-load-'));
  process.env.MUSE_TRANSCODE_DIR = join(dir, 'streams');
  process.env.MUSE_CACHE_DIR = join(dir, 'cache');
  process.env.MUSE_TRICKPLAY = 'off';
  ({ db, drop } = await testDb('load'));
  app = buildApp({ db });
  app.server.on('connection', (s: Socket) => { open.add(s); s.once('close', () => open.delete(s)); });
  base = await app.listen({ port: 0, host: '127.0.0.1' });
  const lavfi = (size: string, seconds: number) => ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=24:duration=${seconds}`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`];
  // One a browser plays as it is (tens of megabytes, so a range is real reading), one that has to be converted.
  await Promise.all([
    run(resolveBin('ffmpeg'), [...lavfi('1280x720', 40), '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '6M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', join(dir, 'direct.mp4')]),
    run(resolveBin('ffmpeg'), [...lavfi('320x180', 300), '-c:v', 'mpeg2video', '-c:a', 'ac3', join(dir, 'converted.mkv')]),
  ]);
  for (let i = 0; i < PEOPLE; i++) {
    await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, '{request}')`, [`viewer${i}`, await hashPassword('a password')]);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: `viewer${i}`, password: 'a password' } });
    cookies.push(String(login.headers['set-cookie']).split(';')[0]!);
  }
  await db.query(`insert into setting (key, value) values ('transcoder', $1)`, [{ maxConcurrent: SLOTS }]);
  const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
  library = await one(`insert into library (name, kind) values ('Films', 'movie') returning id`);
  const folder = await one(`insert into root_folder (path, kind, library_id) values ($1, 'movie', $2) returning id`, [dir, library]);
  // A library worth browsing: three hundred titles, two of them with the clips.
  await db.query(`insert into work (kind, title, year, root_folder_id, added_at) select 'movie', 'Film number ' || n, 1950 + n % 70, $1, now() - make_interval(mins => n) from generate_series(1, 300) n`, [folder]);
  titles = (await db.query<{ id: string }>(`select id from work order by added_at desc`)).rows.map((r) => r.id);
  // The rest have a file by name only: they are listed and opened, never played.
  await db.query(`insert into file (work_id, path, size, duration_ms) select id, $1 || '/' || id || '.mp4', 1000000, 5400000 from work where id <> all ($2::uuid[])`, [dir, titles.slice(0, 2)]);
  const fileOf = async (work: string, name: string, streams: string) => {
    const size = (await stat(join(dir, name))).size;
    const id = await one(`insert into file (work_id, path, size, duration_ms) values ($1, $2, $3, 40000) returning id`, [work, join(dir, name), size]);
    await db.query(`insert into file_stream (file_id, idx, kind, codec, width, height, bit_depth, channels, is_default) values ${streams}`, [id]);
    return { id, size };
  };
  direct = await fileOf(titles[0]!, 'direct.mp4', `($1, 0, 'video', 'h264', 1280, 720, 8, null, true), ($1, 1, 'audio', 'aac', null, null, null, 2, true)`);
  converted = (await fileOf(titles[1]!, 'converted.mkv', `($1, 0, 'video', 'mpeg2video', 320, 180, 8, null, true), ($1, 1, 'audio', 'ac3', null, null, null, 2, true)`)).id;
});
after(async () => {
  if (skip) return;
  await app?.close().catch(() => undefined);
  await drop?.().catch(() => undefined);
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('load: browsing, direct play ranges and conversions at the limit, round after round, leave nothing held', { skip, timeout: 900_000 }, async () => {
  const call = (who: number, method: string, path: string, opts: { body?: object; range?: string; signal?: AbortSignal } = {}) => fetch(`${base}${path}`, {
    method, signal: opts.signal,
    headers: { cookie: cookies[who % PEOPLE]!, ...(opts.body ? { 'content-type': 'application/json' } : {}), ...(opts.range ? { range: opts.range } : {}) },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });
  let inFlight = 0;
  const waiting: (() => void)[] = [];
  const timed = async (into: number[], work: () => Promise<unknown>) => {
    if (inFlight >= AT_ONCE) await new Promise<void>((go) => waiting.push(go)); else inFlight++;
    const t = performance.now();
    try { await work(); } finally {
      into.push(performance.now() - t);
      const next = waiting.shift();
      if (next) next(); else inFlight--;
    }
  };
  const times = { browse: [] as number[], range: [] as number[], segment: [] as number[] };
  const seen = { browses: 0, ranges: 0, bytes: 0, dropped: 0, streams: 0, busy: 0, segments: 0 };

  const browse = (i: number) => timed(times.browse, async () => {
    const path = [`/api/v1/playback/home`, `/api/v1/playback/libraries/${library}/titles?limit=50&offset=${(i * 50) % 300}`, `/api/v1/playback/search?q=number%20${i % 30}`,
      `/api/v1/playback/titles/${titles[i % titles.length]}`, `/api/v1/playback/libraries`][i % 5]!;
    const res = await call(i, 'GET', path);
    assert.equal(res.status, 200, `${path}: ${res.status}`);
    await res.arrayBuffer();
    seen.browses++;
  });
  // A range from somewhere in the file, as a seek asks for. One in five players stops reading part way.
  const range = (i: number) => timed(times.range, async () => {
    const from = (i * 7919 * 4096) % (direct.size - 300_000);
    const gone = i % 5 === 0 ? new AbortController() : undefined;
    const res = await call(i, 'GET', `/api/video/files/${direct.id}/stream`, { range: `bytes=${from}-${from + 262_143}`, signal: gone?.signal });
    assert.equal(res.status, 206);
    if (gone) { await res.body!.getReader().read(); gone.abort(); seen.dropped++; return; }
    seen.bytes += (await res.arrayBuffer()).byteLength;
    seen.ranges++;
  });
  // As many conversions as the server allows, and people past that are told it is busy.
  const convert = async (who: number) => {
    const res = await call(who, 'POST', '/api/video/transcodes', { body: { fileId: converted, profile, startMs: (who * 37_000) % 200_000 } });
    if (res.status === 503) { seen.busy++; await res.arrayBuffer(); return; }
    assert.equal(res.status, 201, await res.clone().text());
    seen.streams++;
    const t = (await res.json()) as { id: string; playlist: string };
    const count = [...(await (await call(who, 'GET', t.playlist)).text()).matchAll(/#EXTINF/g)].length;
    for (let n = 0; n < 4; n++) {
      await timed(times.segment, async () => {
        const seg = await call(who, 'GET', `/api/video/transcodes/${t.id}/${(who * 11 + n) % count}.m4s`);
        assert.ok([200, 503].includes(seg.status), `segment: ${seg.status}`);
        if (seg.status === 200) seen.segments++;
        await seg.arrayBuffer();
      });
    }
    // Half stop their stream; the rest walk away, and the next round's streams take their places.
    if (who % 2 === 0) await call(who, 'DELETE', `/api/video/transcodes/${t.id}`);
  };
  const round = () => Promise.all([
    ...Array.from({ length: BROWSES }, (_, i) => browse(i)),
    ...Array.from({ length: RANGES }, (_, i) => range(i)),
    ...Array.from({ length: SLOTS + 2 }, (_, i) => convert(i)),
  ]);

  await round(); // the first round opens what stays open (database connections, caches)
  // Measured with the connections clients keep for their next request closed. One that asked for something and is still
  // there after that is held by the server. (The test's client also opens a few it then never uses: those are let go.)
  const quiet = async () => {
    const used = () => [...open].filter((s) => s.bytesRead > 0).length;
    assert.ok(await settled(async () => { app.server.closeIdleConnections(); return used() === 0; }), `${used()} connections are held`);
    for (const s of open) s.destroy();
    await settled(async () => open.size === 0);
    return sample();
  };
  const first = await quiet();
  for (let r = 0; r < ROUNDS; r++) await round();
  const last = await quiet();
  const report = {
    rounds: ROUNDS + 1, ...seen,
    ms: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, { p50: centile(v, 0.5), p95: centile(v, 0.95), max: centile(v, 1) }])),
    first, last,
  };
  console.log('load:', JSON.stringify(report));

  assert.ok(seen.browses >= BROWSES * ROUNDS && seen.ranges > RANGES * ROUNDS * 0.7 && seen.streams >= SLOTS && seen.busy > 0 && seen.segments > 0, 'the load did real work, at the limit on conversions');
  // A file or connection leaked by one request in ten would be over a hundred.
  assert.ok(last.fds <= first.fds + 20, `open files climbed from ${first.fds} to ${last.fds}`);
  assert.ok(last.heapMb <= first.heapMb + 20, `memory climbed from ${first.heapMb} to ${last.heapMb} MB`);
  await round(); // and now with players and conversions still going
  // Players that left part way still hold their connections; a stop does not wait for them.
  const closing = performance.now();
  await app.close();
  assert.ok(performance.now() - closing < 7000, `the server took ${Math.round(performance.now() - closing)} ms to stop`);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(await ffmpegs(), 0, 'no ffmpeg is left running');
  const left = existsSync(process.env.MUSE_TRANSCODE_DIR!) ? await readdir(process.env.MUSE_TRANSCODE_DIR!) : [];
  assert.deepEqual(left, [], 'no folder of segments is left');
});
