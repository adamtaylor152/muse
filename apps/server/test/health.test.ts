import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { shared } from '../src/routes-core.ts';
import { mapFileUnits } from '../src/scanner.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('health')); });
after(async () => { if (url) await drop(); });

test('library health lists unidentified titles, unmatched files and missing folders; a manual match sticks', { skip }, async () => {
  const app = buildApp({ db });
  const { rows: [show] } = await db.query(`insert into work (kind, title, added_at, path) values ('series', 'Night Harbor', now(), '/nowhere/Night Harbor') returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tvdb', 'series', '77', $1)`, [show.id]);
  const { rows: [ep] } = await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Low Water', '{"aired":{"season":1,"episode":3}}') returning id`, [show.id]);
  const { rows: [file] } = await db.query(`insert into file (work_id, path, size, facts) values ($1, '/nowhere/Night Harbor/nh.mkv', 1, '{}') returning id`, [show.id]);
  const { rows: [lost] } = await db.query(`insert into work (kind, title, added_at) values ('movie', 'Mystery Film', now()) returning id`);

  const h = (await app.inject({ url: '/api/library/health' })).json();
  assert.deepEqual(h.unidentified.map((w: { id: string }) => w.id), [lost.id]);
  assert.deepEqual(h.unmappedFiles.map((f: { id: string }) => f.id), [file.id]);
  assert.deepEqual(h.missingFolders.map((w: { id: string }) => w.id), [show.id]);

  assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${file.id}`, payload: { unitIds: [ep.id] } })).statusCode, 204);
  await mapFileUnits(db, show.id); // a later scan keeps the hand match
  assert.deepEqual((await db.query(`select unit_ids from file where id = $1`, [file.id])).rows[0].unit_ids, [ep.id]);
  assert.equal((await app.inject({ url: '/api/library/health' })).json().unmappedFiles.length, 0);

  const other = (await db.query(`insert into work (kind, title) values ('movie', 'Other') returning id`)).rows[0].id;
  const { rows: [ep2] } = await db.query(`insert into unit (work_id, kind, numbering) values ($1, 'episode', '{}') returning id`, [other]);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/files/${file.id}`, payload: { unitIds: [ep2.id] } })).statusCode, 400, 'can’t match to another title’s episode');

  assert.equal((await app.inject({ method: 'POST', url: `/api/works/${lost.id}/match`, payload: { type: 'movie', tmdbId: 550 } })).statusCode, 202);
  assert.equal((await app.inject({ url: '/api/library/health' })).json().unidentified.length, 0);
  await app.close();
});

test('the same title added twice shows as a possible duplicate, and keeping one merges the other into it', { skip }, async () => {
  const app = buildApp({ db });
  const { rows: [a] } = await db.query(`insert into work (kind, title, year, added_at) values ('movie', 'Paper Lanterns', 2001, now()) returning id`);
  const { rows: [b] } = await db.query(`insert into work (kind, title, year, added_at) values ('movie', 'Paper  lanterns!', 2001, now()) returning id`);
  await db.query(`insert into work (kind, title, year, added_at) values ('movie', 'Paper Lanterns', 2009, now())`);
  await db.query(`insert into file (work_id, path, size, facts) values ($1, '/m/pl.mkv', 1, '{}')`, [b.id]);

  const dupes = (await app.inject({ url: '/api/library/health' })).json().duplicates;
  assert.deepEqual(dupes.map((g: { id: string }[]) => g.map((w) => w.id).sort()), [[a.id, b.id].sort()]);

  assert.equal((await app.inject({ method: 'POST', url: `/api/works/${a.id}/merge`, payload: { from: a.id } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/api/works/${a.id}/merge`, payload: { from: b.id } })).statusCode, 204);
  assert.equal((await db.query(`select count(*)::int as n from file where work_id = $1`, [a.id])).rows[0].n, 1);
  assert.equal((await db.query(`select status from work where id = $1`, [b.id])).rows[0].status, 'merged');
  assert.equal((await app.inject({ url: '/api/library/health' })).json().duplicates.length, 0);
  await app.close();
});

test('own metadata keys are stored but never sent back, and can be cleared', { skip }, async () => {
  const app = buildApp({ db });
  const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings/metadata-keys', payload });
  const r = await put({ tmdb: ' own-tmdb-key ', tvdb: '' });
  assert.equal(r.statusCode, 200);
  assert.ok(!r.body.includes('own-tmdb-key'));
  assert.deepEqual((await app.inject({ url: '/api/settings/metadata-keys' })).json(), { tmdb: true, tvdb: false, omdb: false, opensubtitles: false });
  await put({ tvdb: 'own-tvdb' });
  assert.deepEqual((await app.inject({ url: '/api/settings/metadata-keys' })).json(), { tmdb: true, tvdb: true, omdb: false, opensubtitles: false }, 'empty keeps the other');
  await put({ tmdb: null, tvdb: null });
  assert.deepEqual((await app.inject({ url: '/api/settings/metadata-keys' })).json(), { tmdb: false, tvdb: false, omdb: false, opensubtitles: false });
  await app.close();
});

test('possible duplicates match titles the way people write them, a year apart, but not remakes', async () => {
  const { possibleDuplicates } = await import('../src/routes-core.ts');
  const w = (id: string, title: string, year: number | null, kind = 'movie') => ({ id, kind, title, year, path: null, files: 0, identified: false });
  const groups = possibleDuplicates([
    w('a', 'The Office', 2005, 'series'), w('b', 'Office, The', 2005, 'series'), w('c', 'The Office', 2005),
    w('d', 'Dune', 1984), w('e', 'Dune', 2021), w('f', 'Dune', 2020),
    w('g', 'Amélie', 2001), w('h', 'Amelie', null), w('i', 'Law & Order', 1990, 'series'), w('j', 'Law and Order', 1990, 'series'),
  ]);
  assert.deepEqual(groups.map((g) => g.map((x) => x.id).sort()).sort(), [['a', 'b'], ['e', 'f'], ['g', 'h'], ['i', 'j']]);
});

test('shared: a burst of callers costs one run plus one fresh rerun, never a pile-up', async () => {
  let runs = 0, active = 0, peak = 0;
  const read = shared(async () => {
    runs++; peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return runs;
  });
  const results = await Promise.all(Array.from({ length: 60 }, () => read()));
  assert.equal(runs, 2);
  assert.equal(peak, 1);
  assert.deepEqual([...new Set(results)], [1, 2]); // the first caller got run 1; everyone who arrived mid-run got the fresh run 2
  assert.equal(await read(), 3); // idle again: runs straight away
});
