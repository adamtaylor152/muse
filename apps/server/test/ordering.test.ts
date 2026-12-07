import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { mapFileUnits } from '../src/scanner.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('ordering')); });
after(async () => { if (url) await drop(); });

test('episode order switch remaps files by aired, DVD and absolute numbers', { skip }, async () => {
  const app = buildApp({ db });
  const { rows: [show] } = await db.query(`insert into work (kind, title, added_at) values ('series', 'Blade Tide', now()) returning id`);
  const unit = async (n: object) => (await db.query(`insert into unit (work_id, kind, numbering) values ($1, 'episode', $2) returning id`, [show.id, n])).rows[0].id as string;
  const a = await unit({ aired: { season: 1, episode: 1 }, absolute: 1, dvd: { season: 1, episode: 2 } });
  const b = await unit({ aired: { season: 1, episode: 2 }, absolute: 2, dvd: { season: 1, episode: 1 } });
  const c = await unit({ aired: { season: 2, episode: 1 }, absolute: 3 });
  const file = async (facts: object) => (await db.query(`insert into file (work_id, path, size, facts) values ($1, $2, 1, $3) returning id`, [show.id, `/x/${Math.random()}.mkv`, facts])).rows[0].id as string;
  const sxe = await file({ season: 1, episodes: [1] });
  const abs = await file({ absoluteEpisodes: [3] });
  const units = async (id: string) => (await db.query(`select unit_ids from file where id = $1`, [id])).rows[0].unit_ids;

  await mapFileUnits(db, show.id);
  assert.deepEqual(await units(sxe), [a]);
  assert.deepEqual(await units(abs), [c], 'absolute-only files match by absolute number in any order');

  const patch = (ordering: string) => app.inject({ method: 'PATCH', url: `/api/works/${show.id}`, payload: { ordering } });
  assert.equal((await patch('dvd')).statusCode, 200);
  assert.deepEqual(await units(sxe), [b], 'S01E01 is the second aired episode on DVD');
  assert.equal((await app.inject({ url: `/api/works/${show.id}` })).json().entry.ordering, 'dvd');
  assert.equal((await patch('sideways')).statusCode, 400);
  await app.close();
});
