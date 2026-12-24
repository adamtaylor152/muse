// Subtitles for the player: the tracks of a file (inside it and next to it), each served as WebVTT.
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
import { skip as noDb, testDb, url } from './db.ts';

// These tests make and convert real clips.
const hasFfmpeg = await promisify(execFile)(resolveBin('ffmpeg'), ['-version']).then(() => true, () => false);
const skip = noDb || (!hasFfmpeg && 'ffmpeg not installed');

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let dir: string;
let film: string;
let adult: string;
const users: Record<string, { cookie: string }> = {};
const srt = (line: string) => `1\n00:00:00,200 --> 00:00:00,900\n${line}\n`;
const ass = `[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.10,0:00:00.80,Default,,0,0,0,,{\\i1}Bonjour{\\i0} le lapin\n`;

before(async () => {
  if (skip) return;
  ({ db, drop } = await testDb('video_subs'));
  dir = await mkdtemp(join(tmpdir(), 'muse-subs-'));
  process.env.MUSE_CACHE_DIR = join(dir, 'cache');
  app = buildApp({ db });
  await writeFile(join(dir, 'in.srt'), srt('Hello from inside the file'));
  // A made-up clip: test pattern, two audio tracks, one subtitle track inside.
  await promisify(execFile)(resolveBin('ffmpeg'), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=1', '-i', join(dir, 'in.srt'), '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', '-shortest', join(dir, 'Film.mkv')]);
  await writeFile(join(dir, 'Film.fr.ass'), ass);
  await writeFile(join(dir, 'Film.en.sdh.srt'), srt('[door creaks] Hello from the file next door'));
  // A ".srt" that is really a playlist pointing at the video, an old file that is not UTF-8, and Hindi (".hi").
  await writeFile(join(dir, 'Film.srt'), "ffconcat version 1.0\nfile 'Film.mkv'\n");
  await writeFile(join(dir, 'Film.de.srt'), Buffer.from(srt('Grüße aus der Datei'), 'latin1'));
  await writeFile(join(dir, 'Film.hi.srt'), srt('नमस्ते'));
  // Other films' subtitles in the same folder.
  await writeFile(join(dir, 'Film two.en.srt'), srt('Another film’s subtitles'));
  await writeFile(join(dir, 'Film.Extended.en.srt'), srt('The extended cut’s subtitles'));
  await writeFile(join(dir, 'Other.mp4'), 'x');
  for (const [name, cap] of [['ana', null], ['kid', 'PG']] as const) {
    await db.query(`insert into app_user (username, password_hash, roles, rating_cap) values ($1, $2, '{request}', $3)`, [name, await hashPassword('a password'), cap]);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password: 'a password' } });
    users[name] = { cookie: String(login.headers['set-cookie']).split(';')[0]! };
  }
  const file = async (title: string, name: string, cert: string) => (await db.query<{ id: string }>(
    `with w as (insert into work (kind, title, metadata, added_at) values ('movie', $1, $2, now()) returning id)
     insert into file (work_id, path, size) select id, $3, 1000 from w returning id`, [title, JSON.stringify({ certification: cert }), join(dir, name)])).rows[0]!.id;
  film = await file('Big Buck Bunny', 'Film.mkv', 'G');
  adult = await file('Sintel', 'Other.mp4', 'R');
});
after(async () => {
  if (skip) return;
  await app.close();
  await drop();
  await rm(dir, { recursive: true, force: true });
});

const get = (path: string, who = 'ana') => app.inject({ url: path, headers: { cookie: users[who]!.cookie } });

test('a file’s subtitle tracks: the files next to it, the text tracks inside it, and picture tracks marked as such', { skip }, async () => {
  type Track = { id: string; source: string; language: string | null; codec: string; isText: boolean; isForced: boolean; isHearingImpaired: boolean; url: string | null };
  // The file has not been scanned: listing its subtitles reads it.
  const tracks = (await get(`/api/video/files/${film}/subtitles`)).json() as Track[];
  assert.deepEqual(tracks.map((t) => [t.source, t.language, t.codec, t.isText, t.isHearingImpaired, t.isForced, Boolean(t.url)]), [
    ['file', 'de', 'srt', true, false, false, true],
    ['file', 'en', 'srt', true, true, false, true],
    ['file', 'fr', 'ass', true, false, false, true],
    ['file', 'hi', 'srt', true, false, false, true],
    ['file', null, 'srt', true, false, false, true],
    ['embedded', 'eng', 'subrip', true, false, false, true],
  ], 'other films’ subtitles in the same folder are not this film’s');
  // A picture subtitle track, as a disc rip would have.
  await db.query(`insert into file_stream (file_id, idx, kind, codec, language, is_text, is_forced) values ($1, 9, 'subtitle', 'hdmv_pgs_subtitle', 'eng', false, true)`, [film]);
  const pgs = ((await get(`/api/video/files/${film}/subtitles`)).json() as Track[]).at(-1)!;
  assert.deepEqual([pgs.codec, pgs.isText, pgs.isForced, pgs.url], ['hdmv_pgs_subtitle', false, true, null]);
  const inFile = tracks.find((t) => t.source === 'embedded')!;
  assert.equal(inFile.id, 'e3');

  const vtt = async (t: Track) => { const r = await get(t.url!); return [r.statusCode, r.headers['content-type'], r.body] as const; };
  const inside = await vtt(inFile);
  assert.deepEqual(inside.slice(0, 2), [200, 'text/vtt; charset=utf-8']);
  // Timings of a track inside a file follow the file's own start, which differs by a few milliseconds between ffmpeg builds.
  assert.match(inside[2], /^WEBVTT[\s\S]*00:00\.2\d\d --> 00:00\.9\d\d\nHello from inside the file/);
  assert.match((await vtt(tracks[1]!))[2], /^WEBVTT[\s\S]*Hello from the file next door/);
  const french = (await vtt(tracks[2]!))[2];
  assert.match(french, /^WEBVTT[\s\S]*00:00\.100 --> 00:00\.800\n.*Bonjour.* le lapin/, 'ASS becomes plain cues');
  assert.doesNotMatch(french, /\{\\i1\}|Dialogue:/);
  assert.equal((await vtt(inFile))[2], inside[2], 'the second ask comes from the cache');
  assert.match((await vtt(tracks[0]!))[2], /Grüße aus der Datei/, 'an old Windows-1252 file is read as such');
  assert.match((await vtt(tracks[3]!))[2], /नमस्ते/);
  // A subtitle file is read as subtitles whatever it contains: a playlist inside one opens nothing else.
  const disguised = await vtt(tracks[4]!);
  assert.doesNotMatch(disguised[2], /Hello from inside the file/);

  assert.equal((await get(`/api/video/files/${film}/subtitles/e9.vtt`)).statusCode, 415, 'picture subtitles');
  assert.equal((await get(`/api/video/files/${film}/subtitles/e0.vtt`)).statusCode, 404, 'the video track is not a subtitle');
  assert.equal((await get(`/api/video/files/${film}/subtitles/s000000000000.vtt`)).statusCode, 404);
  assert.equal((await get(`/api/video/files/${film}/subtitles/..%2F..%2Fin.srt`)).statusCode, 400, 'only track ids, never paths');
});

test('subtitles follow the same rules as the video: signed in, and within the rating cap', { skip }, async () => {
  assert.equal((await app.inject({ url: `/api/video/files/${film}/subtitles` })).statusCode, 401);
  assert.equal((await app.inject({ url: `/api/video/files/${film}/subtitles/e3.vtt` })).statusCode, 401);
  assert.equal((await get(`/api/video/files/${film}/subtitles`, 'kid')).statusCode, 200);
  assert.equal((await get(`/api/video/files/${film}/subtitles/e3.vtt`, 'kid')).statusCode, 200);
  await db.query(`update work set metadata = '{"certification":"R"}' where id = (select work_id from file where id = $1)`, [film]);
  assert.equal((await get(`/api/video/files/${film}/subtitles/e3.vtt`, 'kid')).statusCode, 404, 'a title moved above their cap');
  await db.query(`update work set metadata = '{"certification":"G"}' where id = (select work_id from file where id = $1)`, [film]);
  assert.equal((await get(`/api/video/files/${adult}/subtitles`, 'kid')).statusCode, 404);
  assert.equal((await get(`/api/video/files/${adult}/subtitles/e3.vtt`, 'kid')).statusCode, 404);
  assert.deepEqual((await get(`/api/video/files/${adult}/subtitles`)).json(), []);
});
