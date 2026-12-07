import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { enqueue, raise, resolve, runOne } from '../src/jobs.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('jobs')); });
after(async () => { if (url) await drop(); });

test('queue runs jobs once, dedupes, retries failures with backoff', { skip }, async () => {
  const seen: unknown[] = [];
  await enqueue(db, 'a', { n: 1 }, { dedupeKey: 'k' });
  await enqueue(db, 'a', { n: 2 }, { dedupeKey: 'k' });
  await enqueue(db, 'boom');
  const handlers = { a: async (p: unknown) => void seen.push(p), boom: async () => { throw new Error('nope'); } };
  while (await runOne(db, handlers));
  assert.deepEqual(seen, [{ n: 1 }], 'deduped');
  const { rows: [b] } = await db.query(`select status, attempts, error, run_after > now() as later from job where kind = 'boom'`);
  assert.deepEqual(b, { status: 'queued', attempts: 1, error: 'nope', later: true });
});

test('attention items dedupe and resolve', { skip }, async () => {
  await raise(db, { kind: 'x', title: 'One', dedupeKey: 'd' });
  await raise(db, { kind: 'x', title: 'One again', dedupeKey: 'd' });
  await resolve(db, 'd');
  const { rows } = await db.query(`select title, resolved_at is not null as done from attention`);
  assert.deepEqual(rows, [{ title: 'One again', done: true }]);
});
