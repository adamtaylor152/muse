// Markers of a video file: chapters read from the file, the segments their names give, and an admin's corrections.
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
import { chaptersOf, segmentsFromChapters, sweepChapters, type Markers } from '../src/markers.ts';
import { probeFileStreams } from '../src/streams.ts';
import { skip as noDb, testDb } from './db.ts';

const run = promisify(execFile);
const hasFfmpeg = await run(resolveBin('ffmpeg'), ['-version']).then(() => true, () => false);
const skip = noDb || (!hasFfmpeg && 'ffmpeg not installed');

test('chapter names: whole names only, an intro early and short, credits late, one of each', () => {
  const ch = (startMs: number, endMs: number, title: string | null) => ({ startMs, endMs, title });
  const min = 60_000;
  assert.deepEqual(segmentsFromChapters([ch(0, min, 'Cold open'), ch(min, 2 * min, 'Opening Credits'), ch(2 * min, 40 * min, 'Introduction to the case'), ch(40 * min, 42 * min, 'End Credits'), ch(42 * min, 43 * min, 'Next time')]),
    [{ kind: 'intro', startMs: min, endMs: 2 * min, source: 'file' }, { kind: 'credits', startMs: 40 * min, endMs: 42 * min, source: 'file' }, { kind: 'preview', startMs: 42 * min, endMs: 43 * min, source: 'file' }]);
  // A film whose first chapter is called "Opening" and runs twenty minutes, and a "Credits" chapter at the very start: neither is a segment.
  assert.deepEqual(segmentsFromChapters([ch(0, 20 * min, 'Opening'), ch(20 * min, 90 * min, 'Intro')]), []);
  assert.deepEqual(segmentsFromChapters([ch(0, min, 'Credits'), ch(min, 40 * min, null)]), []);
  // A film's last act called "Ending" with two chapters after it, and one that runs twenty minutes: not the credits.
  assert.deepEqual(segmentsFromChapters([ch(0, 60 * min, null), ch(60 * min, 80 * min, 'Ending'), ch(80 * min, 85 * min, null), ch(85 * min, 90 * min, null)]), []);
  assert.deepEqual(segmentsFromChapters([ch(0, 60 * min, null), ch(60 * min, 80 * min, 'Ending')]), []);
  // A chapter whose time is nonsense is left out, not stored.
  assert.deepEqual(chaptersOf({ chapters: [{ start_time: '0', end_time: '9000000000' }, { start_time: 'x', end_time: '4' }, { start_time: '1', end_time: '2' }] }), [ch(1000, 2000, null)]);
  assert.deepEqual(chaptersOf({ chapters: [{ start_time: '5.5', end_time: '9', tags: { title: ' Two ' } }, { start_time: '0', end_time: '5.5' }, { start_time: '9', end_time: '9' }] }),
    [ch(0, 5500, null), ch(5500, 9000, 'Two')]);
});

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let dir: string;
let file: string;
const users: Record<string, string> = {};

before(async () => {
  if (skip) return;
  ({ db, drop } = await testDb('markers'));
  dir = await mkdtemp(join(tmpdir(), 'muse-markers-'));
  app = buildApp({ db });
  // A made-up twenty-second episode with four chapters.
  const chapter = (start: number, end: number, title: string) => `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${start}\nEND=${end}\ntitle=${title}\n`;
  await writeFile(join(dir, 'chapters.txt'), `;FFMETADATA1\n${chapter(0, 3000, 'Cold open')}${chapter(3000, 8000, 'Intro')}${chapter(8000, 16000, 'Episode')}${chapter(16000, 20000, 'Credits')}`);
  await run(resolveBin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10:duration=20', '-i', join(dir, 'chapters.txt'), '-map_metadata', '1',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', join(dir, 'Episode.mkv')]);
  for (const [name, roles] of [['ana', '{request}'], ['boss', '{admin}'], ['kid', '{request}']] as const) {
    await db.query(`insert into app_user (username, password_hash, roles, rating_cap) values ($1, $2, $3, $4)`, [name, await hashPassword('a password'), roles, name === 'kid' ? 'G' : null]);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password: 'a password' } });
    users[name] = String(login.headers['set-cookie']).split(';')[0]!;
  }
  file = (await db.query<{ id: string }>(
    `with w as (insert into work (kind, title, metadata, added_at) values ('movie', 'Sintel', '{"certification": "PG-13"}', now()) returning id)
     insert into file (work_id, path, size) select id, $1, 1000 from w returning id`, [join(dir, 'Episode.mkv')])).rows[0]!.id;
});
after(async () => {
  if (skip) return;
  await app.close();
  await drop();
  await rm(dir, { recursive: true, force: true });
});

const call = (method: 'GET' | 'PUT' | 'DELETE', path: string, who: string, payload?: object) =>
  app.inject({ method, url: `/api/video/files/${file}/markers${path}`, headers: { cookie: users[who]! }, ...(payload ? { payload } : {}) });
const segments = async () => ((await call('GET', '', 'ana')).json() as Markers).segments.map((s) => [s.kind, s.startMs, s.endMs, s.source]);

test('chapters are read with the file’s tracks, an admin’s correction holds through another read, and a cleared segment stays cleared', { skip }, async () => {
  const probe = () => probeFileStreams(db, { id: file, path: join(dir, 'Episode.mkv') });
  await probe();
  const read = (await call('GET', '', 'ana')).json() as Markers;
  assert.deepEqual(read.chapters.map((c) => [c.startMs, c.endMs, c.title]), [[0, 3000, 'Cold open'], [3000, 8000, 'Intro'], [8000, 16000, 'Episode'], [16000, 20000, 'Credits']]);
  assert.deepEqual(await segments(), [['intro', 3000, 8000, 'file'], ['credits', 16000, 20000, 'file']]);
  assert.deepEqual(read.fixed, []);
  assert.equal((await call('GET', '', 'kid')).statusCode, 404, 'not for someone who may not play the file');

  // Only an admin changes them; what is sent is checked.
  assert.equal((await call('PUT', '/intro', 'ana', { startMs: 2000, endMs: 7000 })).statusCode, 403);
  assert.equal((await call('DELETE', '/intro', 'ana')).statusCode, 403);
  assert.equal((await call('PUT', '/intro', 'kid', { startMs: 2000, endMs: 7000 })).statusCode, 403);
  assert.equal((await call('PUT', '/intro', 'boss', { startMs: 7000, endMs: 7000 })).statusCode, 400);
  assert.equal((await call('PUT', '/intro', 'boss', { startMs: 7000, endMs: 60_000 })).statusCode, 400, 'past the end of the file');
  assert.equal((await call('PUT', '/chapter', 'boss', { startMs: 0, endMs: 10 })).statusCode, 400);

  assert.equal((await call('PUT', '/intro', 'boss', { startMs: 2500, endMs: 7500 })).statusCode, 200);
  assert.equal((await call('DELETE', '/credits', 'boss')).statusCode, 200);
  assert.deepEqual(await segments(), [['intro', 2500, 7500, 'manual']]);
  assert.deepEqual(((await call('GET', '', 'ana')).json() as Markers).fixed, ['intro', 'credits']);
  // Reading the file again (a rescan) leaves both as the admin left them, and so does the file changing on disk.
  await probe();
  assert.deepEqual(await segments(), [['intro', 2500, 7500, 'manual']]);
  await db.query(`update file set size = 2000 where id = $1`, [file]);
  assert.deepEqual(((await call('GET', '', 'ana')).json() as Markers).chapters, [], 'chapters of the old file are gone');
  assert.deepEqual(await segments(), [['intro', 2500, 7500, 'manual']]);

  // A file probed before Muse read chapters: the background pass reads them.
  await db.query(`update file set streams_probed_at = now() where id = $1`, [file]);
  assert.equal(await sweepChapters(db), false);
  assert.equal(((await call('GET', '', 'ana')).json() as Markers).chapters.length, 4);
  assert.deepEqual(await segments(), [['intro', 2500, 7500, 'manual']]);
  assert.equal((await db.query(`select 1 from file where chapters_read_at is null`)).rowCount, 0);

  // Handing a kind back: the chapter's word returns at once.
  assert.deepEqual(((await call('DELETE', '/credits?auto=true', 'boss')).json() as Markers).segments.map((s) => [s.kind, s.source]), [['intro', 'manual'], ['credits', 'file']]);
  await call('DELETE', '/intro?auto=true', 'boss');
  assert.deepEqual(await segments(), [['intro', 3000, 8000, 'file'], ['credits', 16000, 20000, 'file']]);
  // A detected segment gives way to a chapter's name, and is kept where no chapter speaks.
  await db.query(`update file_marker set source = 'detected', start_ms = 3100 where file_id = $1 and kind = 'intro'`, [file]);
  await db.query(`insert into file_marker (file_id, kind, start_ms, end_ms, source) values ($1, 'recap', 0, 2000, 'detected')`, [file]);
  await probe();
  assert.deepEqual(await segments(), [['recap', 0, 2000, 'detected'], ['intro', 3000, 8000, 'file'], ['credits', 16000, 20000, 'file']]);
});
