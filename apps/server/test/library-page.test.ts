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

test('library pages list and filter by genre, from TMDB details or imported metadata', { skip }, async () => {
  const app = buildApp({ db });
  await db.query(`delete from work`);
  const { rows: [a] } = await db.query(`insert into work (kind, title, added_at) values ('movie', 'Alien', now()) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'movie', '348', $1, 'current')`, [a.id]);
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '348', $1)`,
    [{ genres: [{ id: 27, name: 'Horror' }, { id: 878, name: 'Science Fiction' }] }]);
  await db.query(`insert into work (kind, title, added_at, metadata) values ('movie', 'Heat', now(), '{"genres":["Crime","Drama"]}')`);
  await db.query(`insert into work (kind, title, added_at, metadata) values ('movie', 'Odd', now(), '{"genres":"not a list"}')`);
  const page = async (qs: string) => (await app.inject({ url: `/api/library/page?type=movie&${qs}` })).json();

  assert.deepEqual((await page('')).genres, ['Crime', 'Drama', 'Horror', 'Science Fiction']);
  assert.deepEqual((await page('genre=Horror')).items.map((i: { title: string }) => i.title), ['Alien']);
  assert.deepEqual((await page('genre=Drama')).items.map((i: { title: string }) => i.title), ['Heat']);
  assert.equal((await page('genre=Western')).total, 0);

  // The stored column follows every way genres change.
  const genresOf = async (title: string) => (await db.query(`select genres from work where title = $1`, [title])).rows[0].genres;
  await db.query(`update source_record set payload = $1 where value = '348'`, [{ genres: [{ id: 53, name: 'Thriller' }] }]);
  assert.deepEqual(await genresOf('Alien'), ['Thriller'], 'TMDB details refreshed');
  await db.query(`update external_id set status = 'deleted' where value = '348'`);
  assert.deepEqual(await genresOf('Alien'), [], 'TMDB ID no longer current');
  await db.query(`update work set metadata = metadata || '{"genres":["Crime"]}' where title = 'Heat'`);
  assert.deepEqual(await genresOf('Heat'), ['Crime'], 'imported metadata changed');
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '949', $1)`, [{ genres: [{ id: 80, name: 'Crime' }, { id: 18, name: 'Drama' }] }]);
  await db.query(`insert into external_id (provider, namespace, value, work_id, status) select 'tmdb', 'movie', '949', id, 'current' from work where title = 'Heat'`);
  assert.deepEqual(await genresOf('Heat'), ['Crime', 'Drama'], 'TMDB ID attached later wins over imported metadata');
  await app.close();
});
