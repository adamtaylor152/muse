// Intro and credits detection: the comparison on made-up fingerprints, then a made-up season heard for real.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type pg from 'pg';
import { resolveBin } from '../src/bins.ts';
import { canDetectMarkers, commonRun, sweepMarkers } from '../src/markers-detect.ts';
import { markersOf } from '../src/markers.ts';
import { probeFileStreams } from '../src/streams.ts';
import { skip as noDb, testDb } from './db.ts';

test('the longest stretch two fingerprints share is found wherever it sits in each, through small differences and a short gap', () => {
  let seed = 7;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const noise = (n: number) => Uint32Array.from({ length: n }, rand);
  const theme = noise(400);
  const a = noise(2000), b = noise(2000);
  a.set(theme, 300);
  b.set(theme, 900);
  for (let i = 0; i < 400; i += 3) b[900 + i]! ^= 1 << (i % 32); // another encode of the same sound: a bit here and there
  b.set(noise(20), 1000);                                       // and someone talks over it for two seconds
  assert.deepEqual(commonRun(a, b), { aStart: 300, bStart: 900, length: 400 });
  assert.deepEqual(commonRun(b, a), { aStart: 900, bStart: 300, length: 400 });
  assert.equal(commonRun(noise(2000), noise(2000)), null, 'two different episodes share nothing');
  assert.equal(commonRun(a.subarray(0, 380), b), null, 'ten seconds of it is not a segment');
  // The same theme starting at a different fraction of a point in each file: nearly every point differs by a bit or
  // two, and only a few are exactly equal. Points that only overlap its edges (close, not nearly identical) are not part of it.
  const c = noise(2000), e = noise(2000);
  c.set(theme, 500);
  e.set(theme, 100);
  for (let i = 0; i < 400; i++) if (i % 40 !== 7) e[100 + i]! ^= 1 << (i % 32);
  for (const i of [-3, -2, -1, 400, 401]) e[100 + i] = c[500 + i]! ^ 0b10101;
  assert.deepEqual(commonRun(c, e), { aStart: 500, bStart: 100, length: 400 });
  // Silence in both is not a title sequence.
  const quiet = noise(2000), hush = noise(2000);
  quiet.fill(0, 100, 600);
  hush.fill(0, 1200, 1700);
  assert.equal(commonRun(quiet, hush), null);
});

const run = promisify(execFile);
const skip = noDb || (!(await canDetectMarkers()) && 'ffmpeg or fpcalc not installed');
let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;

// Sound that changes twice a second, like a tune: `key` picks the tune. The same key is the same sound in every file.
const tune = (key: number, seconds: number) => `aevalsrc='0.4*sin(2*PI*(196+41*mod(floor(t*2)*${key}+floor(t/3),17))*t)+0.2*sin(2*PI*(523+29*mod(floor(t*4)*${key + 2},13))*t)':d=${seconds}:s=22050`;
/** An episode: its own sound, the season's theme starting at `introAt`, its own sound, then the season's credits to the end. */
async function episode(name: string, own: number, introAt: number) {
  const parts = [tune(own, introAt), tune(5, 30), tune(own + 1, 150 - introAt), tune(9, 24)];
  await run(resolveBin('ffmpeg'), ['-v', 'error', ...parts.flatMap((p) => ['-f', 'lavfi', '-i', p]), '-f', 'lavfi', '-i', 'color=c=black:s=64x36:r=2:d=204',
    '-filter_complex', '[0][1][2][3]concat=n=4:v=0:a=1[a]', '-map', '4:v', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-b:a', '64k', '-shortest', join(dir, name)]);
}

before(async () => {
  if (skip) return;
  ({ db, drop } = await testDb('markers_detect'));
  dir = await mkdtemp(join(tmpdir(), 'muse-detect-'));
});
after(async () => {
  if (skip) return;
  await drop();
  await rm(dir, { recursive: true, force: true });
});

test('a season’s intro and credits are found in each episode to within a second, and an admin’s or a chapter’s word is left alone', { skip, timeout: 300_000 }, async () => {
  const { rows: [show] } = await db.query<{ id: string }>(`insert into work (kind, title, added_at) values ('series', 'Pioneer One', now()) returning id`);
  const introAt = [12, 0, 31, 20];
  const ids: string[] = [];
  for (const [i, at] of introAt.entries()) {
    await episode(`e${i + 1}.mkv`, 20 + i * 3, at);
    const { rows: [u] } = await db.query<{ id: string }>(`insert into unit (work_id, kind, numbering) values ($1, 'episode', $2) returning id`, [show!.id, JSON.stringify({ aired: { season: 1, episode: i + 1 } })]);
    const { rows: [f] } = await db.query<{ id: string }>(`insert into file (work_id, unit_ids, path, size) values ($1, $2, $3, 1000) returning id`, [show!.id, [u!.id], join(dir, `e${i + 1}.mkv`)]);
    await probeFileStreams(db, { id: f!.id, path: join(dir, `e${i + 1}.mkv`) });
    ids.push(f!.id);
  }
  // The third episode's intro was set by an admin; the fourth's credits were cleared by one.
  await db.query(`update file set markers_fixed = '{intro}' where id = $1`, [ids[2]]);
  await db.query(`insert into file_marker (file_id, kind, start_ms, end_ms, source) values ($1, 'intro', 1000, 5000, 'manual')`, [ids[2]]);
  await db.query(`update file set markers_fixed = '{credits}' where id = $1`, [ids[3]]);

  assert.deepEqual(await sweepMarkers(db, { go: async () => false }), { seasons: 0, found: 0, remaining: true }, 'told to stop, it stops before the season');
  assert.deepEqual(await sweepMarkers(db, { added: Date.now() }), { seasons: 0, found: 0, remaining: false }, 'no library here asks for it as files are added');
  const [pass, second] = await Promise.all([sweepMarkers(db), sweepMarkers(db)]);
  assert.equal(second.seasons, 0, 'two passes at once: the season is listened to once');
  assert.deepEqual([pass.seasons, pass.remaining], [1, false]);
  const of = async (i: number, kind: string) => (await markersOf(db, ids[i]!)).segments.find((s) => s.kind === kind);
  const near = (got: number | undefined, want: number) => got !== undefined && Math.abs(got - want * 1000) <= 1000;
  for (const i of [0, 1, 3]) {
    const intro = await of(i, 'intro');
    assert.ok(near(intro?.startMs, introAt[i]!) && near(intro?.endMs, introAt[i]! + 30) && intro?.source === 'detected', `episode ${i + 1} intro: ${JSON.stringify(intro)}, starts at ${introAt[i]}`);
  }
  assert.equal((await of(1, 'intro'))?.startMs, 0, 'a theme that opens the episode starts at zero');
  for (const i of [0, 1, 2]) {
    const credits = await of(i, 'credits');
    const { rows: [f] } = await db.query<{ ms: number }>(`select duration_ms::float8 as ms from file where id = $1`, [ids[i]]);
    assert.ok(near(credits?.startMs, 180) && credits?.endMs === Math.round(f!.ms), `episode ${i + 1} credits: ${JSON.stringify(credits)} of ${f!.ms}`);
  }
  assert.deepEqual(await of(2, 'intro'), { kind: 'intro', startMs: 1000, endMs: 5000, source: 'manual' });
  assert.equal(await of(3, 'credits'), undefined);

  // Nothing left to do, and nothing is listened to twice.
  assert.deepEqual(await sweepMarkers(db), { seasons: 0, found: 0, remaining: false });
  assert.equal((await db.query(`select 1 from file_fingerprint`)).rowCount, 8);
  // A file that changes on disk is heard again, with its season.
  await db.query(`update file set size = 2000 where id = $1`, [ids[0]]);
  assert.equal((await of(0, 'intro')), undefined);
  await probeFileStreams(db, { id: ids[0]!, path: join(dir, 'e1.mkv') });
  assert.equal((await sweepMarkers(db)).seasons, 1);
  assert.ok(near((await of(0, 'intro'))?.startMs, introAt[0]!));
});
