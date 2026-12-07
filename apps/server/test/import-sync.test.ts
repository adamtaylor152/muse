import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { runImportJob, syncImportSources } from '../src/routes-import.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('importsync')); });
after(async () => { if (url) await drop(); });

const movies = [{ id: 1, title: 'Fight Club', year: 1999, tmdbId: 550, monitored: true, path: '/movies/Fight Club (1999)', hasFile: false, qualityProfileId: 1, tags: [] }];
// A stand-in Radarr: only the movie list has anything in it.
const radarr = (async (input: string | URL) => {
  const path = new URL(String(input)).pathname.replace('/api/v3/', '');
  if (path === 'system/status') return Response.json({ version: '5.0.0', appName: 'Radarr' });
  if (path === 'movie') return Response.json(movies);
  if (path.endsWith('/paged')) return Response.json({ page: 1, pageSize: 250, totalRecords: 0, records: [] });
  return Response.json([]);
}) as unknown as typeof fetch;

test('preview, apply with “keep syncing”, then later runs bring over what was added in the old app', { skip }, async () => {
  const app = buildApp({ db, fetch: radarr });
  const preview = await app.inject({ method: 'POST', url: '/api/import/preview', payload: { app: 'radarr', url: 'http://radarr:7878', apiKey: 'secret-key' } });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.json().counts.movies, 1);
  const { id } = preview.json();
  assert.equal((await app.inject({ method: 'POST', url: `/api/import/${id}/apply`, payload: { keepSyncing: true } })).statusCode, 202);
  await runImportJob(db, id);

  const sources = (await app.inject({ url: '/api/import/sync' })).json();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].from, 'http://radarr:7878');
  assert.ok(!JSON.stringify(sources).includes('secret-key'), 'the API key is never sent back');

  movies.push({ id: 2, title: 'Heat', year: 1995, tmdbId: 949, monitored: true, path: '/movies/Heat (1995)', hasFile: false, qualityProfileId: 1, tags: [] });
  await syncImportSources(db, radarr);
  const titles = (await db.query(`select title from work where added_at is not null order by title`)).rows.map((r) => r.title);
  assert.deepEqual(titles, ['Fight Club', 'Heat']);
  assert.ok((await app.inject({ url: '/api/import/sync' })).json()[0].lastSyncAt);

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/import/sync/${sources[0].id}` })).statusCode, 204);
  assert.deepEqual((await app.inject({ url: '/api/import/sync' })).json(), []);
  await app.close();
});
