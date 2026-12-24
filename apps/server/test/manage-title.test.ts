import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('manage_title')); });
after(async () => { if (url) await drop(); });

test('details an admin typed for a title are kept when a refresh writes the catalogue’s back, until they are unlocked', { skip }, async () => {
  const app = buildApp({ db });
  const { rows: [film] } = await db.query(`insert into work (kind, title, year, added_at, metadata) values ('movie', 'Sintel', 2010, now(), '{"overview":"From the catalogue.","poster_path":"/catalogue.jpg"}') returning id`);
  const patch = (custom: object) => app.inject({ method: 'PATCH', url: `/api/works/${film.id}`, payload: { custom } });
  const entry = async () => (await app.inject({ url: `/api/works/${film.id}` })).json().entry as { title: string; year: number; overview: string; posterPath: string; custom?: object };
  // What every refresh does: write the catalogue's title and year, and merge its details into metadata.
  const refresh = () => db.query(`update work set title = coalesce($2, title), year = coalesce($3, year), metadata = metadata || $4::jsonb where id = $1`, [film.id, 'Sintel', 2010, { overview: 'From the catalogue.', poster_path: '/catalogue.jpg' }]);

  assert.equal((await patch({ title: '  Sintel (director’s cut) ', year: 2011, overview: 'Mine.', poster_path: '/mine.jpg' })).statusCode, 200);
  await refresh();
  assert.deepEqual(await entry().then((e) => [e.title, e.year, e.overview, e.posterPath, e.custom]),
    ['Sintel (director’s cut)', 2011, 'Mine.', '/mine.jpg', { title: 'Sintel (director’s cut)', year: 2011, overview: 'Mine.', poster_path: '/mine.jpg' }]);

  // Unlocking one field leaves the others locked; the unlocked one takes the catalogue's value at the next refresh.
  assert.equal((await patch({ title: null, overview: null })).statusCode, 200);
  await refresh();
  assert.deepEqual(await entry().then((e) => [e.title, e.year, e.overview, e.posterPath]), ['Sintel', 2011, 'From the catalogue.', '/mine.jpg']);

  for (const bad of [{ title: '   ' }, { year: 12 }, { poster_path: 'https://example.org/x.jpg' }, { nonsense: 1 }, {}]) assert.equal((await patch(bad)).statusCode, 400, JSON.stringify(bad));
  const { rows: [album] } = await db.query(`insert into work (kind, title, added_at) values ('album', 'Out of It', now()) returning id`);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/works/${album.id}`, payload: { custom: { title: 'x' } } })).statusCode, 400, 'films and shows only');
  await app.close();
});

test('a file filed under the wrong title is handed to the import that moves it to the right one', { skip }, async () => {
  const app = buildApp({ db });
  const work = async (kind: string, title: string) => (await db.query(`insert into work (kind, title, added_at) values ($1, $2, now()) returning id`, [kind, title])).rows[0].id as string;
  const [wrong, right, show] = [await work('movie', 'Elephants Dream'), await work('movie', 'Big Buck Bunny'), await work('series', 'Night Harbor')];
  const file = async () => (await db.query(`insert into file (work_id, path, size) values ($1, $2, 1) returning id`, [wrong, `/films/Elephants Dream (2006)/${Math.random()}.mkv`])).rows[0].id as string;
  const move = (id: string, payload: object) => app.inject({ method: 'POST', url: `/api/files/${id}/move`, payload });
  const a = await file();
  assert.equal((await move(a, { workId: wrong })).statusCode, 400, 'the title it is already under');
  assert.equal((await move(a, { workId: show })).statusCode, 400, 'a show needs the episode');
  assert.equal((await move(a, { workId: right })).statusCode, 202);
  const { rows: [job] } = await db.query(`select payload from job where kind = 'import-files' order by created_at desc limit 1`);
  assert.equal(job.payload.mode, 'move');
  assert.equal(job.payload.items[0].workId, right);
  assert.equal((await db.query(`select 1 from file where id = $1`, [a])).rowCount, 0, 'the wrong title no longer lists it');
  const b = await file();
  assert.equal((await move(b, { workId: show, season: 2, episodes: [3] })).statusCode, 202);
  const { rows: [ep] } = await db.query(`select payload from job where kind = 'import-files' order by created_at desc limit 1`);
  assert.deepEqual([ep.payload.items[0].season, ep.payload.items[0].episodes], [2, [3]]);
  assert.equal((await move(crypto.randomUUID(), { workId: right })).statusCode, 404);
  await app.close();
});
