import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Tmdb } from '@muse/metadata';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';

const url = process.env.DATABASE_URL;
const schema = `test_api_${process.pid}_${Date.now()}`;
let db: pg.Pool;
let app: ReturnType<typeof buildApp>;
let tmdbCalls = 0;

// Stub TMDB: 550 is a normal movie; 999 was merged into 550 (TMDB answers with the survivor).
const fakeTmdb = new Tmdb({
  apiKey: 'test',
  fetch: async (input) => {
    tmdbCalls++;
    const { pathname } = new URL(String(input));
    const body = pathname.endsWith('/movie/550') || pathname.endsWith('/movie/999')
      ? { id: 550, title: 'Fight Club', release_date: '1999-10-15', external_ids: { imdb_id: 'tt0137523' } }
      : pathname.endsWith('/trending/all/week')
        ? { results: [] }
        : null;
    return body ? Response.json(body) : Response.json({ status_code: 34 }, { status: 404 });
  },
});

const skip = !url && 'DATABASE_URL not set';

before(async () => {
  if (!url) return;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create schema ${schema}`);
  await admin.end();
  db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const c = await db.connect();
  await migrate(c);
  c.release();
  app = buildApp({ db, tmdb: fakeTmdb });
});

after(async () => {
  if (!url) return;
  await app.close();
  await db.query(`drop schema ${schema} cascade`);
  await db.end();
});

test('add to library, idempotent re-add, list, remove', { skip }, async () => {
  const add = await app.inject({ method: 'POST', url: '/api/library', payload: { type: 'movie', tmdbId: 550 } });
  assert.equal(add.statusCode, 201);
  const entry = add.json();
  assert.deepEqual({ ...entry, id: 'x', addedAt: 'x' }, { id: 'x', addedAt: 'x', type: 'movie', kind: 'movie', tmdbId: 550, title: 'Fight Club', year: 1999, monitored: true, status: 'wanted', overview: null, posterPath: null, backdropPath: null, path: null, targetId: null, ordering: 'aired', versions: [], sizeOnDisk: 0, episodes: null, resolution: null, tags: [] });

  const calls = tmdbCalls;
  const again = await app.inject({ method: 'POST', url: '/api/library', payload: { type: 'movie', tmdbId: 550 } });
  assert.equal(again.json().id, entry.id, 'same work');
  assert.equal(tmdbCalls, calls, 'no TMDB call for a known alias');

  const list = await app.inject({ method: 'GET', url: '/api/library' });
  assert.deepEqual(list.json().map((e: { id: string }) => e.id), [entry.id]);

  const imdb = await db.query(`select work_id from external_id where provider = 'imdb' and value = 'tt0137523'`);
  assert.equal(imdb.rows[0]?.work_id, entry.id, 'IMDb alias stored');

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/library/${entry.id}` })).statusCode, 204);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/library' })).json(), []);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/library/${entry.id}` })).statusCode, 404);

  const readd = await app.inject({ method: 'POST', url: '/api/library', payload: { type: 'movie', tmdbId: 550 } });
  assert.equal(readd.json().id, entry.id, 're-adding reuses the kept work');
});

test('a merged TMDB ID resolves to the surviving work and is kept as a redirect alias', { skip }, async () => {
  const res = await app.inject({ method: 'POST', url: '/api/library', payload: { type: 'movie', tmdbId: 999 } });
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().tmdbId, 550);
  const alias = await db.query(`select status, redirect_to from external_id where provider = 'tmdb' and value = '999'`);
  assert.deepEqual(alias.rows[0], { status: 'redirected', redirect_to: '550' });
  assert.equal((await app.inject({ method: 'GET', url: '/api/library' })).json().length, 1, 'no duplicate');
});

test('validation and upstream errors', { skip }, async () => {
  assert.equal((await app.inject({ method: 'POST', url: '/api/library', payload: { type: 'book', tmdbId: 1 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/library', payload: { type: 'movie', tmdbId: -5 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/library/not-a-uuid' })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/library', payload: { type: 'movie', tmdbId: 12345 } })).statusCode, 404, 'gone from TMDB');
  assert.equal((await app.inject({ method: 'GET', url: '/api/tmdb/trending/all/week' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/tmdb/..%2Fsecret' })).statusCode, 400);

  const noKey = buildApp({ db });
  assert.equal((await noKey.inject({ method: 'POST', url: '/api/library', payload: { type: 'movie', tmdbId: 550 } })).statusCode, 503);
  await noKey.close();
});

test('the API describes itself as OpenAPI from the route schemas', { skip }, async () => {
  const app = buildApp({ db });
  const doc = (await app.inject({ url: '/api/openapi.json' })).json();
  assert.equal(doc.openapi, '3.1.0');
  const page = doc.paths['/api/library/page'].get;
  assert.ok(page.parameters.some((p: { name: string; in: string; required: boolean }) => p.name === 'type' && p.in === 'query' && p.required));
  assert.ok(doc.paths['/api/works/{id}'].patch.requestBody.content['application/json'].schema.properties.versions);
  assert.ok(doc.paths['/api/library/{id}'].delete.parameters.some((p: { name: string; in: string }) => p.name === 'id' && p.in === 'path'));
  assert.ok(Object.keys(doc.paths).length > 80);
  await app.close();
});

test('/api/v1/ is the same API, behind the same sign-in', { skip }, async () => {
  const app = buildApp({ db });
  assert.deepEqual((await app.inject({ url: '/api/v1/library/page?type=movie' })).json(), (await app.inject({ url: '/api/library/page?type=movie' })).json());
  assert.match((await app.inject({ url: '/api/openapi.json' })).json().info.description, /\/api\/v1\//);
  await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'v1owner', password: 'correct horse battery' } });
  assert.equal((await app.inject({ url: '/api/v1/library/page?type=movie' })).statusCode, 401);
  await app.close();
});
