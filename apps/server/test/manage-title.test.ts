import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { workInfo } from '../src/acquire.ts';
import { importFiles, type ImportItem } from '../src/folder-import.ts';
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

  // Releases are named after the catalogue's title and year, so those are what is searched for, also after a second change.
  assert.equal((await patch({ title: 'My Sintel' })).statusCode, 200);
  assert.deepEqual((await workInfo(db, film.id))!.catalogue, { title: 'Sintel', year: 2010 });
  assert.equal((await workInfo(db, film.id))!.title, 'My Sintel');

  // Unlocking one field puts the catalogue's value back at once and leaves the others locked.
  assert.equal((await patch({ title: null, overview: null })).statusCode, 200);
  assert.deepEqual(await entry().then((e) => [e.title, e.year]), ['Sintel', 2011]);
  await refresh();
  assert.deepEqual(await entry().then((e) => [e.title, e.year, e.overview, e.posterPath]), ['Sintel', 2011, 'From the catalogue.', '/mine.jpg']);

  for (const bad of [{ title: '   ' }, { overview: '   ' }, { year: 12 }, { poster_path: 'https://example.org/x.jpg' }, { nonsense: 1 }, {}]) assert.equal((await patch(bad)).statusCode, 400, JSON.stringify(bad));
  const { rows: [album] } = await db.query(`insert into work (kind, title, added_at) values ('album', 'Out of It', now()) returning id`);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/works/${album.id}`, payload: { custom: { title: 'x' } } })).statusCode, 400, 'films and shows only');
  await app.close();
});

test('a file filed under the wrong title moves to the right one, and never takes the place of a copy that is there', { skip }, async () => {
  const app = buildApp({ db });
  const dir = await mkdtemp(join(tmpdir(), 'muse-move-'));
  const root = (await db.query(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [dir])).rows[0].id as string;
  const work = async (kind: string, title: string) => {
    await mkdir(join(dir, title));
    return (await db.query(`insert into work (kind, title, year, added_at, root_folder_id, path) values ($1, $2, 2008, now(), $3, $4) returning id`, [kind, title, root, join(dir, title)])).rows[0].id as string;
  };
  const [wrong, right, show] = [await work('movie', 'Elephants Dream'), await work('movie', 'Big Buck Bunny'), await work('series', 'Night Harbor')];
  await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Low Tide', '{"aired":{"season":2,"episode":3}}')`, [show]);
  const file = async (workId: string, path: string, facts: object = {}, extra: string | null = null) => {
    await writeFile(join(dir, path), path);
    return (await db.query(`insert into file (work_id, path, size, facts, extra) values ($1, $2, 1, $3, $4) returning id`, [workId, join(dir, path), facts, extra])).rows[0].id as string;
  };
  const move = (id: string, payload: object) => app.inject({ method: 'POST', url: `/api/files/${id}/move`, payload });
  const row = async (id: string) => (await db.query(`select work_id, path, facts, cardinality(unit_ids) as units from file where id = $1`, [id])).rows[0] as { work_id: string; path: string; facts: { resolution?: string }; units: number };
  const runJob = async () => { const { rows: [job] } = await db.query(`delete from job where kind = 'import-files' returning payload`); return importFiles(db, job.payload.items as ImportItem[], 'move'); };

  const a = await file(wrong, 'Elephants Dream/a.mkv', { resolution: '720p' });
  assert.equal((await move(a, { workId: wrong })).statusCode, 400, 'the title it is already under');
  assert.equal((await move(a, { workId: show })).statusCode, 400, 'a show needs the episode');
  assert.equal((await move(a, { workId: show, season: 1, episodes: [99] })).statusCode, 409, 'an episode the show does not have');
  assert.equal((await move(crypto.randomUUID(), { workId: right })).statusCode, 404);
  assert.equal((await move(await file(wrong, 'Elephants Dream/trailer.mkv', {}, 'trailer'), { workId: right })).statusCode, 400, 'a trailer would be named as the film');

  // The film has a better copy: refused, and still refused by the job when that copy arrives after the move was queued.
  const best = await file(right, 'Big Buck Bunny/best.mkv', { resolution: '2160p' });
  const no = await move(a, { workId: right });
  assert.equal(no.statusCode, 409);
  assert.match(no.json().error, /already has a copy: best\.mkv/);
  await db.query(`update file set work_id = $2 where id = $1`, [best, wrong]);
  assert.equal((await move(a, { workId: right })).statusCode, 202);
  await db.query(`update file set work_id = $2 where id = $1`, [best, right]);
  assert.equal((await runJob()).imported, 0);
  assert.equal(await readFile(join(dir, 'Big Buck Bunny/best.mkv'), 'utf8'), 'Big Buck Bunny/best.mkv', 'the good copy is untouched');
  assert.deepEqual([(await row(a)).work_id, (await stat(join(dir, 'Elephants Dream/a.mkv'))).isFile()], [wrong, true], 'a move that fails leaves the file where it was');

  // With the way clear the same row moves, with what was known about the file.
  await db.query(`delete from file where id = $1`, [best]);
  await rm(join(dir, 'Big Buck Bunny/best.mkv'));
  assert.equal((await move(a, { workId: right })).statusCode, 202);
  assert.deepEqual(await runJob(), { imported: 1, failed: [] });
  const moved = await row(a);
  assert.deepEqual([moved.work_id, moved.facts.resolution], [right, '720p']);
  assert.equal(await readFile(moved.path, 'utf8'), 'Elephants Dream/a.mkv');
  assert.ok(moved.path.startsWith(join(dir, 'Big Buck Bunny')));

  const b = await file(wrong, 'Elephants Dream/b.mkv');
  assert.equal((await move(b, { workId: show, season: 2, episodes: [3] })).statusCode, 202);
  assert.deepEqual(await runJob(), { imported: 1, failed: [] });
  assert.deepEqual([(await row(b)).work_id, (await row(b)).units], [show, 1]);
  await rm(dir, { recursive: true, force: true });
  await app.close();
});
