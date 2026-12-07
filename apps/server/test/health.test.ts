import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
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
