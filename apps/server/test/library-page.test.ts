import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('library_page')); });
after(async () => { if (url) await drop(); });

test('library pages filter, sort and count on the server; the index stays slim', { skip }, async () => {
  const app = buildApp({ db });
  for (let i = 0; i < 25; i++) {
    const { rows: [w] } = await db.query(
      `insert into work (kind, title, year, added_at, monitored) values ('movie', $1, $2, now() - make_interval(mins => $3), $4) returning id`,
      [`Film ${String(i).padStart(2, '0')}`, 1990 + i, i, i % 2 === 0],
    );
    if (i < 3) await db.query(`insert into file (work_id, path, size, facts) values ($1, $2, $3, '{}')`, [w.id, `/m/${i}.mkv`, (i + 1) * 1e9]);
  }
  await db.query(`insert into work (kind, title, added_at) values ('series', 'Some Show', now())`);
  const page = async (qs: string) => (await app.inject({ url: `/api/library/page?type=movie&${qs}` })).json();

  const first = await page('limit=10');
  assert.equal(first.total, 25);
  assert.equal(first.items.length, 10);
  assert.equal(first.items[0].title, 'Film 00', 'newest first by default');
  assert.equal((await page('limit=10&offset=20')).items.length, 5);
  assert.deepEqual(first.decades, [2010, 2000, 1990]);

  assert.equal((await page('status=available')).total, 3);
  assert.equal((await page('status=wanted')).total, 11, 'missing and downloading');
  assert.equal((await page('status=skipped')).total, 11, 'missing and not downloading');
  assert.equal((await page('q=film 1')).total, 10, 'substring match');
  assert.equal((await page('decade=2000')).total, 10);
  assert.equal((await page('monitored=false')).total, 12);
  assert.equal((await page('sort=size&limit=1')).items[0].title, 'Film 02');
  assert.equal((await page('sort=title&dir=desc&limit=1')).items[0].title, 'Film 24');
  assert.equal((await app.inject({ url: '/api/library/page?type=movie&sort=evil' })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/library/page?type=tv' })).json().total, 1);

  const index = (await app.inject({ url: '/api/library/index' })).json();
  assert.equal(index.length, 26);
  assert.equal(index.filter((e: { status: string }) => e.status === 'available').length, 3);
  assert.ok(!('overview' in index[0]), 'no heavy fields');
  await app.close();
});
