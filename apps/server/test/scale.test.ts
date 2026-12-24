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
  // Health says whether each thing a server needs is there, and no more than that (it is public).
  const health = small.json() as { ok: boolean; db: boolean; ffmpeg: unknown; disk: string };
  assert.deepEqual([health.ok, health.db, typeof health.ffmpeg, ['ok', 'low', 'unknown'].includes(health.disk), Object.keys(health).sort()], [true, true, 'boolean', true, ['db', 'disk', 'ffmpeg', 'ok', 'tmdb']]);
  await app.close();
});

test('library lookup answers for just the titles asked about; search ranks exact, then starts-with, then contains', { skip }, async () => {
  const app = buildApp({ db });
  const add = async (kind: string, title: string, tmdb: string | null, addedMinsAgo: number, ns = kind === 'movie' ? 'movie' : 'tv') => {
    const { rows: [w] } = await db.query(`insert into work (kind, title, added_at) values ($1, $2, now() + interval '1 hour' - make_interval(mins => $3)) returning id`, [kind, title, addedMinsAgo]);
    if (tmdb) await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', $1, $2, $3)`, [ns, tmdb, w.id]);
    return w.id as string;
  };
  const harbour = await add('movie', 'Harbour', '9001', 30);
  await add('movie', 'Harbour Lights', '9002', 10);
  await add('series', 'The Old Harbour', '9003', 1);
  const noTmdb = await add('movie', 'Unmatched Home Video', null, 5);
  await db.query(`insert into external_id (provider, namespace, value, work_id, status, redirect_to) values ('tmdb', 'movie', '8999', $1, 'redirected', '9001')`, [harbour]);

  const look = (keys: string[]) => app.inject({ method: 'POST', url: '/api/library/lookup', payload: { keys } });
  const r = (await look(['movie-9001', 'tv-9003', 'movie-8999', 'movie-404', noTmdb, 'nonsense'])).json();
  assert.deepEqual(Object.keys(r).sort(), [noTmdb, 'movie-8999', 'movie-9001', 'tv-9003'].sort(), 'only titles in the library come back');
  assert.equal(r['movie-8999'].id, harbour, 'a merged title’s old TMDB ID finds the survivor');
  assert.equal(r['movie-9001'].status, 'skipped', 'no file and not downloading');
  assert.equal((await look(Array.from({ length: 501 }, (_, i) => `movie-${i}`))).statusCode, 400, 'at most 500 per request');

  const search = async (qs: string) => (await app.inject({ url: `/api/library/search?${qs}` })).json().map((e: { title: string }) => e.title);
  assert.deepEqual(await search('q=harbour'), ['Harbour', 'Harbour Lights', 'The Old Harbour']);
  assert.deepEqual(await search('limit=2'), ['The Old Harbour', 'Unmatched Home Video'], 'no query: latest added');
  await app.close();
});
