import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { raise, runOne } from '../src/jobs.ts';
import { coreHandlers } from '../src/worker.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let dir: string;

before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('routes'));
  app = buildApp({ db });
  dir = await mkdtemp(join(tmpdir(), 'muse-routes-'));
});
after(async () => {
  if (!url) return;
  await app.close();
  await drop();
  await rm(dir, { recursive: true, force: true });
});

test('root folder → scan job → work detail with seasons, monitoring, activity and undo', { skip }, async () => {
  assert.equal((await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: 'relative/path', kind: 'movie' } })).statusCode, 400);
  assert.match((await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: join(dir, 'nope'), kind: 'movie' } })).json().error, /can’t see a folder/);

  const show = join(dir, 'Night Harbor (2024) {tvdb-1001}');
  await mkdir(join(show, 'Season 01'), { recursive: true });
  await writeFile(join(show, 'Season 01', 'Night.Harbor.S01E01.720p.HDTV.x264-GRP.mkv'), 'x');
  const add = await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: dir + '/', kind: 'series' } });
  assert.equal(add.statusCode, 201);
  assert.equal(add.json().path, dir, 'trailing slash trimmed');

  while (await runOne(db, coreHandlers(db, undefined)));
  const [entry] = (await app.inject({ method: 'GET', url: '/api/library' })).json();
  assert.equal(entry.title, 'Night Harbor');
  assert.equal(entry.type, 'tv');

  const { rows: [season] } = await db.query(`insert into unit (work_id, kind, numbering) values ($1, 'season', '{"aired":{"season":1}}') returning id`, [entry.id]);
  await db.query(`insert into unit (work_id, parent_id, kind, air_date, numbering) values ($1, $2, 'episode', '2024-01-01', '{"aired":{"season":1,"episode":1}}'), ($1, $2, 'episode', '2999-01-01', '{"aired":{"season":1,"episode":2}}')`, [entry.id, season.id]);
  const { mapFileUnits } = await import('../src/scanner.ts');
  await mapFileUnits(db, entry.id);

  const detail = (await app.inject({ method: 'GET', url: `/api/works/${entry.id}` })).json();
  assert.equal(detail.files.length, 1);
  assert.equal(detail.files[0].facts.resolution, '720p');
  assert.deepEqual(detail.seasons[0].episodes.map((e: { number: number; hasFile: boolean }) => [e.number, e.hasFile]), [[1, true], [2, false]]);
  assert.equal(detail.entry.status, 'available', 'only aired episodes count');
  assert.equal(detail.entry.resolution, '720p', 'the badge beside In library');

  assert.equal((await app.inject({ method: 'PATCH', url: `/api/units/${season.id}`, payload: { monitored: false } })).statusCode, 204);
  assert.deepEqual((await db.query(`select bool_or(monitored) as any from unit where work_id = $1`, [entry.id])).rows[0], { any: false }, 'season toggle cascades');
  await app.inject({ method: 'POST', url: `/api/works/${entry.id}/monitor-future` });
  assert.deepEqual((await db.query(`select monitored from unit where kind = 'episode' order by air_date`)).rows.map((r) => r.monitored), [false, true]);

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/library/${entry.id}` })).statusCode, 204);
  const removed = (await app.inject({ method: 'GET', url: '/api/activity' })).json().find((a: { kind: string }) => a.kind === 'removed');
  assert.ok(removed.undoable);
  assert.equal((await app.inject({ method: 'POST', url: `/api/activity/${removed.id}/undo` })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/library' })).json().length, 1, 'removal undone');
});

test('attention fixes run their handler and resolve the item', { skip }, async () => {
  await raise(db, { kind: 'test', title: 'Thing', actions: [{ label: 'Ignore', action: 'dismiss' }], dedupeKey: 'thing' });
  const [item] = (await app.inject({ method: 'GET', url: '/api/attention' })).json();
  const fix = await app.inject({ method: 'POST', url: `/api/attention/${item.id}/actions/0` });
  assert.equal(fix.statusCode, 200);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/attention' })).json(), []);
  assert.equal((await app.inject({ method: 'POST', url: `/api/attention/${item.id}/actions/0` })).statusCode, 404);
});
