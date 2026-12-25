// Each library's say in the long analysis of video files, the task's hours, and waiting while anyone is watching.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { streamingElsewhere, syncServerStreamThrottle } from '../src/acquire.ts';
import { analyseAdded, analysed, mayAnalyseNow, someoneWatching } from '../src/analysis.ts';
import { buildApp } from '../src/app.ts';
import { ffprobeAvailable } from '../src/mediainfo.ts';
import { saveScheduleRule } from '../src/schedules.ts';
import { coreHandlers } from '../src/worker.ts';
import { skip, testDb } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (!skip) ({ db, drop } = await testDb('analysis')); });
after(async () => { if (!skip) await drop(); });

test('a library says whether its films are analysed: never, with the task, or as they are added too', { skip }, async () => {
  const file = async (name: string, options: object | null, age = '0 days') => {
    const { rows: [l] } = await db.query(`insert into library (name, kind, options) values ($1, 'movie', $2) returning id`, [name, options ?? {}]);
    const { rows: [r] } = await db.query(`insert into root_folder (path, kind, library_id) values ($1, 'movie', $2) returning id`, [`/films/${name}`, l.id]);
    const { rows: [w] } = await db.query(`insert into work (kind, title, added_at, root_folder_id) values ('movie', $1, now(), $2) returning id`, [name, r.id]);
    return (await db.query(`insert into file (work_id, path, size, imported_at) values ($1, $2, 1000, now() - $3::interval) returning id`, [w.id, `/films/${name}/a.mkv`, age])).rows[0].id as string;
  };
  const never = await file('never', { previews: 'never' });
  const usual = await file('usual', null);
  const added = await file('added', { previews: 'added' });
  const old = await file('old', { previews: 'added' }, '3 days');
  const { rows: [w] } = await db.query(`insert into work (kind, title, added_at) values ('movie', 'No folder', now()) returning id`);
  const loose = (await db.query(`insert into file (work_id, path, size) values ($1, '/elsewhere/a.mkv', 1000) returning id`, [w.id])).rows[0].id as string;
  const picked = async (kind: 'previews' | 'markers', now: number | false) => (await db.query<{ id: string }>(`select f.id from file f where ${analysed(kind, now)}`)).rows.map((r) => r.id).sort();
  assert.deepEqual(await picked('previews', false), [usual, added, old, loose].sort());
  assert.deepEqual(await picked('previews', Date.now()), [added], 'only what came in lately, where the library asks for it');
  assert.deepEqual(await picked('previews', Date.now() - 3 * 86_400_000), [added, old].sort(), 'a pass that had to wait keeps what it was queued for');
  assert.equal((await picked('markers', false)).length, 5, 'one choice says nothing about the other');

  // Started playing: at once within the task's hours, and outside them only where files are done as they are added.
  const may = async () => [await mayAnalyseNow(db, 'previews', never), await mayAnalyseNow(db, 'previews', usual), await mayAnalyseNow(db, 'previews', added)];
  assert.deepEqual(await may(), [false, true, true]);
  await saveScheduleRule(db, 'analyze-video', { off: true });
  assert.deepEqual(await may(), [false, false, true]);

  const queued = async () => (await db.query<{ payload: object }>(`delete from job where kind = 'analyze-video' returning payload`)).rows.map((r) => r.payload);
  for (const id of [never, usual, old]) await analyseAdded(db, id);
  assert.deepEqual(await queued(), []);
  const t = Math.floor(Date.now() / 60_000) * 60_000;
  await analyseAdded(db, added, t); await analyseAdded(db, added, t + 5_000);
  await db.query(`update job set status = 'running' where kind = 'analyze-video'`);
  await analyseAdded(db, added, t + 60_000);
  assert.deepEqual((await queued()).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1), [{ added: t }, { added: t + 60_000 }], 'a season that arrives together is one pass, and what comes in while it runs gets its own');

  // The settings page can only send a choice there is.
  const app = buildApp({ db });
  const { rows: [l] } = await db.query(`select id from library where name = 'usual'`);
  const put = async (options: object) => (await app.inject({ method: 'PATCH', url: `/api/libraries/${l.id}`, payload: { options } })).statusCode;
  assert.deepEqual([await put({ previews: 'added', markers: 'never' }), await put({ previews: 'sometimes' }), await put({ markers: true })], [200, 400, 400]);
  await app.close();
});

test('analysis waits while anyone is watching, unless an admin started it', { skip: skip || (!(await ffprobeAvailable()) && 'ffprobe not installed') }, async () => {
  const run = (payload: object) => coreHandlers(db, undefined, (async () => new Response(null, { status: 404 })) as typeof fetch)['analyze-video']!(payload as never, {} as never);
  await db.query(`delete from file`);
  await saveScheduleRule(db, 'analyze-video', null);
  const { rows: [u] } = await db.query(`insert into app_user (username, roles) values ('ana', '{request}') returning id`);
  assert.equal(await someoneWatching(db), false);
  assert.equal(await run({}), undefined);
  await db.query(`insert into playback_session (user_id, work_id, state) select $1, id, 'playing' from work limit 1`, [u.id]);
  assert.equal(await someoneWatching(db), true);
  assert.deepEqual(await run({}), { rescheduleAfterMs: 300_000 });
  assert.deepEqual(await run({ added: Date.now() }), { rescheduleAfterMs: 300_000 });
  assert.equal(await run({ manual: true }), undefined, 'started by hand: it goes ahead');
  await saveScheduleRule(db, 'analyze-video', { off: true });
  assert.equal(await run({}), undefined, 'outside its hours it does not even wait');
  await db.query(`update playback_session set state = 'paused'`);
  // On a connected server too, as long as it still answers: one switched off part way through a film holds nothing up.
  await syncServerStreamThrottle(db, crypto.randomUUID(), [{ state: 'playing', local: true }]);
  assert.deepEqual([streamingElsewhere(), streamingElsewhere(Date.now() + 4 * 60_000)], [true, false]);
  assert.equal(await someoneWatching(db), true);
});
