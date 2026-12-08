// Behaviour that keeps MUSE usable with very large libraries: job priorities and pruning, paced background searches, gzip.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { setConfig } from '../src/config.ts';
import { enqueue, pruneJobs, runOne } from '../src/jobs.ts';
import { coreHandlers } from '../src/worker.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('scale')); });
after(async () => { if (url) await drop(); });

test('urgent jobs run ahead of a bulk backlog, and a click moves a queued background job up', { skip }, async () => {
  await db.query(`delete from job`);
  for (let i = 0; i < 3; i++) await enqueue(db, 'refresh-metadata', { workId: String(i) }, { dedupeKey: `refresh-metadata:${i}` });
  await enqueue(db, 'search-work', { workId: 'x' }, { dedupeKey: 'search-work:x', priority: -5 });
  await enqueue(db, 'check-queue', {}, { dedupeKey: 'schedule:check-queue' });
  const ran: string[] = [];
  const h = (kind: string) => async () => { ran.push(kind); };
  const handlers = { 'refresh-metadata': h('refresh'), 'search-work': h('search'), 'check-queue': h('check') };
  assert.ok(await runOne(db, handlers));
  assert.deepEqual(ran, ['check'], 'the download check jumps the queue');
  await enqueue(db, 'search-work', { workId: 'x' }, { dedupeKey: 'search-work:x' }); // "Search now" on a title already queued in the background
  assert.equal((await db.query(`select count(*)::int as n from job where dedupe_key = 'search-work:x'`)).rows[0].n, 1, 'still one job');
  assert.ok(await runOne(db, handlers));
  assert.deepEqual(ran, ['check', 'search'], 'raised to normal priority, ahead of the refreshes');
  while (await runOne(db, handlers));
  assert.equal(ran.length, 5);

  await db.query(`update job set finished_at = now() - interval '8 days' where kind = 'refresh-metadata'`);
  assert.equal(await pruneJobs(db), 3, 'finished jobs older than a week are dropped');
  assert.equal((await db.query(`select count(*)::int as n from job`)).rows[0].n, 2);
});

test('background search takes a few titles per run: missing first, then the longest unsearched', { skip }, async () => {
  await db.query(`delete from job`);
  const work = async (title: string, lastSearch: string | null, withFile: boolean) => {
    const { rows: [w] } = await db.query(`insert into work (kind, title, added_at, monitored, last_search_at) values ('movie', $1, now(), true, $2) returning id`, [title, lastSearch]);
    if (withFile) await db.query(`insert into file (work_id, path, size) values ($1, $2, 1)`, [w.id, `/scale/${title}.mkv`]);
    return w.id as string;
  };
  const haveOld = await work('Have, searched long ago', '2020-01-01', true);
  const missingNew = await work('Missing, searched yesterday', new Date(Date.now() - 86_400_000).toISOString(), false);
  const missingNever = await work('Missing, never searched', null, false);
  await work('Have, searched today', new Date().toISOString(), true);
  const queued = async () => (await db.query(`select payload->>'workId' as id from job where kind = 'search-work' order by id`)).rows.map((r) => r.id);

  await setConfig(db, 'indexing', { backgroundSearchesPerRun: 3 });
  await coreHandlers(db, undefined)['search-missing']!({});
  assert.deepEqual(new Set(await queued()), new Set([missingNever, missingNew, haveOld]));
  assert.equal((await db.query(`select min(priority)::int as p from job where kind = 'search-work'`)).rows[0].p, -5, 'background priority');

  await db.query(`delete from job`);
  await setConfig(db, 'indexing', { backgroundSearchesPerRun: 0 });
  await coreHandlers(db, undefined)['search-missing']!({});
  assert.deepEqual(await queued(), [], '0 turns it off');
  await setConfig(db, 'indexing', { backgroundSearchesPerRun: 25 });
});

test('large JSON responses are gzipped for clients that accept it', { skip }, async () => {
  const app = buildApp({ db });
  const plain = await app.inject({ url: '/api/openapi.json' });
  assert.equal(plain.headers['content-encoding'], undefined);
  const zipped = await app.inject({ url: '/api/openapi.json', headers: { 'accept-encoding': 'gzip, deflate' } });
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.ok(zipped.rawPayload.length < plain.rawPayload.length / 3);
  assert.deepEqual(JSON.parse(gunzipSync(zipped.rawPayload).toString()), plain.json());
  const small = await app.inject({ url: '/api/health', headers: { 'accept-encoding': 'gzip' } });
  assert.equal(small.headers['content-encoding'], undefined, 'tiny bodies are left alone');
  await app.close();
});
