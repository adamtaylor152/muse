import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Tmdb } from '@muse/metadata';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { verifyIdToken } from '../src/auth.ts';
import { capTop, certification, overCap } from '../src/routes-people.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
const asked: string[] = [];
const tmdb = new Tmdb({
  apiKey: 'x',
  fetch: async (input) => {
    const p = new URL(String(input)).pathname;
    if (p.endsWith('/movie/550')) return Response.json({ id: 550, title: 'Fight Club', release_date: '1999-10-15', external_ids: { imdb_id: 'tt0137523' }, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'R' }] }] } });
    if (p.endsWith('/movie/13')) return Response.json({ id: 13, title: 'Forrest Gump', release_date: '1994-07-06', external_ids: {}, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG-13' }] }] } });
    if (p.endsWith('/discover/movie')) { asked.push(new URL(String(input)).search); return Response.json({ page: 1, results: [{ id: 862 }] }); }
    if (p.endsWith('/trending/all/week')) return Response.json({ page: 1, results: [{ id: 550, media_type: 'movie' }, { id: 13, media_type: 'movie' }, { id: 862, media_type: 'movie' }, { id: 7, media_type: 'movie' }, { id: 8, media_type: 'movie' }, { id: 31, media_type: 'person' }] });
    if (p.endsWith('/movie/7')) return Response.json({ id: 7, title: 'Unrated', release_date: '2001-01-01', external_ids: {} });
    if (p.endsWith('/movie/8')) return Response.json({ id: 8, title: 'Not rated', release_date: '2001-01-01', external_ids: {}, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'NR' }] }] } });
    if (p.endsWith('/person/31')) return Response.json({ id: 31, name: 'Tom Hanks', combined_credits: { cast: [{ id: 862, media_type: 'movie' }, { id: 550, media_type: 'movie' }], crew: [] } });
    if (p.endsWith('/search/person')) return Response.json({ page: 1, results: [{ id: 31, name: 'Tom Hanks' }] });
    if (p.endsWith('/movie/862')) return Response.json({ id: 862, title: 'Toy Story', release_date: '1995-11-22', external_ids: {}, recommendations: { results: [{ id: 550 }, { id: 13 }] }, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'G' }] }] } });
    return Response.json({}, { status: 404 });
  },
});
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('people'));
  app = buildApp({ db, tmdb });
});
after(async () => { if (url) { await app.close(); await drop(); } });

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

test('ratings caps compare on the right scale', () => {
  assert.equal(certification({ release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: '' }, { certification: 'PG-13' }] }] } }), 'PG-13');
  assert.equal(overCap('R', 'PG-13'), true);
  assert.equal(overCap('PG', 'PG-13'), false);
  assert.equal(overCap('TV-MA', 'TV-14'), true);
  assert.equal(overCap(undefined, 'PG'), false);
  assert.deepEqual(capTop('G'), { movie: 'G', tv: 'TV-Y7' });
  assert.deepEqual(capTop('PG-13'), { movie: 'PG-13', tv: 'TV-PG' });
});

test('setup → sign in → roles guard writes → requests with approval, quota and rating cap → issues', { skip }, async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/status' })).json().setup, true);
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'correct horse' } });
  assert.equal(setup.statusCode, 201);
  const admin = { cookie: cookieOf(setup) };
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'x', password: 'whatever12' } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'GET', url: '/api/library' })).statusCode, 401, 'locked once set up');
  assert.equal((await app.inject({ method: 'GET', url: '/api/library', headers: admin })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'nope' } })).statusCode, 401);

  await app.inject({ method: 'POST', url: '/api/users', headers: admin, payload: { username: 'kid', password: 'kidpassword', roles: ['request', 'create_issues'], ratingCap: 'PG-13', quota: { movie: { limit: 1, days: 7 } } } });
  const kid = { cookie: cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'KID', password: 'kidpassword' } })) };
  assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: kid })).json().username, 'kid');
  assert.equal((await app.inject({ method: 'POST', url: '/api/root-folders', headers: kid, payload: { path: '/tmp', kind: 'movie' } })).statusCode, 403, 'settings are admin-only');
  assert.equal((await app.inject({ method: 'GET', url: '/%61pi/library' })).statusCode, 401, 'a percent-encoded path is guarded like the route it reaches');
  assert.equal((await app.inject({ method: 'POST', url: '/%61pi/users', payload: { username: 'sneak', roles: ['admin'] } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/media-servers', headers: kid, payload: { kind: 'plex', name: 'x', settings: {} } })).statusCode, 403, '/api/me writes don’t open /api/media-servers');
  assert.equal((await app.inject({ method: 'POST', url: '/api/users', headers: admin, payload: { username: 'kid' } })).statusCode, 409, 'a taken username is a conflict, not a crash');
  assert.equal((await app.inject({ url: '/api/tmdb/movie/550', headers: kid })).statusCode, 403, 'the raw TMDB proxy honours the cap for a single title');

  assert.match((await app.inject({ method: 'POST', url: '/api/requests', headers: kid, payload: { type: 'movie', tmdbId: 550 } })).json().error, /rated R/);
  // Browsing: the kid sees only what's rated within their cap (unrated titles too are left out); people stay.
  const ids = async (h: { cookie: string }) => (await app.inject({ url: '/api/tmdb/trending/all/week', headers: h })).json().results.map((r: { id: number }) => r.id);
  assert.deepEqual(await ids(kid), [13, 862, 31]);
  assert.deepEqual(await ids(admin), [550, 13, 862, 7, 8, 31]);
  assert.equal((await app.inject({ url: '/api/title/movie/550', headers: kid })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/title/movie/862', headers: kid })).statusCode, 200);
  assert.deepEqual((await app.inject({ url: '/api/tmdb/movie/popular', headers: kid })).json().results.map((r: { id: number }) => r.id), [862]);
  assert.match(asked.at(-1)!, /certification\.lte=PG-13/, 'popular films become TMDB’s list of films rated up to the cap');
  assert.match((await app.inject({ url: '/api/title/movie/8', headers: kid })).json().error, /no age rating/);
  assert.deepEqual((await app.inject({ url: '/api/title/movie/862', headers: kid })).json().recommendations.results.map((r: { id: number }) => r.id), [13], 'More like this: within the cap');
  assert.deepEqual((await app.inject({ url: '/api/tmdb/person/31', headers: kid })).json().combined_credits.cast.map((r: { id: number }) => r.id), [862], 'a person keeps only titles within the cap');
  assert.deepEqual((await app.inject({ url: '/api/tmdb/search/person', headers: kid })).json().results.map((r: { id: number }) => r.id), [31], 'people found by search stay');
  const req = await app.inject({ method: 'POST', url: '/api/requests', headers: kid, payload: { type: 'movie', tmdbId: 862 } });
  assert.equal(req.statusCode, 201);
  assert.equal(req.json().status, 'pending');
  assert.equal((await app.inject({ method: 'GET', url: '/api/library', headers: admin })).json().length, 0, 'not in the library until approved');
  assert.equal((await app.inject({ method: 'POST', url: '/api/requests', headers: kid, payload: { type: 'movie', tmdbId: 862 } })).statusCode, 409);
  await db.query(`delete from request`);
  await app.inject({ method: 'POST', url: '/api/requests', headers: kid, payload: { type: 'movie', tmdbId: 862 } });
  assert.equal((await app.inject({ method: 'POST', url: '/api/requests', headers: kid, payload: { type: 'movie', tmdbId: 13 } })).statusCode, 429, 'quota used');

  const [pending] = (await app.inject({ method: 'GET', url: '/api/requests', headers: admin })).json();
  assert.equal((await app.inject({ method: 'POST', url: `/api/requests/${pending.id}/approve`, headers: kid })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/requests/${pending.id}/approve`, headers: admin, payload: {} })).statusCode, 200);
  const lib = (await app.inject({ method: 'GET', url: '/api/library', headers: admin })).json();
  assert.deepEqual(lib.map((e: { title: string }) => e.title), ['Toy Story']);

  const auto = await app.inject({ method: 'POST', url: '/api/requests', headers: admin, payload: { type: 'movie', tmdbId: 550 } });
  assert.equal(auto.json().status, 'approved', 'admins are auto-approved');

  const issue = await app.inject({ method: 'POST', url: '/api/issues', headers: kid, payload: { workId: lib[0].id, kind: 'audio', message: 'No sound after 20 minutes' } });
  assert.equal(issue.statusCode, 201);
  assert.equal((await app.inject({ method: 'GET', url: '/api/issues', headers: kid })).json().length, 1);
  assert.equal((await app.inject({ method: 'POST', url: `/api/issues/${issue.json().id}/resolve`, headers: admin })).statusCode, 200);

  const { apiKey } = (await app.inject({ method: 'POST', url: '/api/me/api-key', headers: admin })).json();
  assert.equal((await app.inject({ method: 'GET', url: '/api/requests', headers: { 'x-api-key': apiKey } })).statusCode, 200);
  assert.equal((await db.query(`select api_key = $1 as plain from app_user where username = 'admin'`, [apiKey])).rows[0].plain, false, 'API keys are stored hashed');
});

test('OIDC ID tokens are verified against the provider keys', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' };
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const make = (claims: object) => {
    const head = `${enc({ alg: 'RS256', kid: 'k1' })}.${enc(claims)}`;
    return `${head}.${sign('sha256', Buffer.from(head), privateKey).toString('base64url')}`;
  };
  const d = { issuer: 'https://id.test', jwks_uri: 'https://id.test/jwks', authorization_endpoint: '', token_endpoint: '' };
  const f = (async () => Response.json({ keys: [jwk] })) as unknown as typeof fetch;
  const cfg = { issuer: 'https://id.test', clientId: 'muse' };
  const good = { iss: 'https://id.test', aud: 'muse', exp: Date.now() / 1000 + 60, nonce: 'n', sub: 'u1' };
  assert.equal((await verifyIdToken(make(good), cfg, d, 'n', f)).sub, 'u1');
  await assert.rejects(verifyIdToken(make({ ...good, aud: 'other' }), cfg, d, 'n', f), /another app/);
  await assert.rejects(verifyIdToken(make(good), cfg, d, 'wrong', f), /nonce/);
  const forged = make(good).replace(/\.[^.]+$/, '.' + Buffer.from('x').toString('base64url'));
  await assert.rejects(verifyIdToken(forged, cfg, d, 'n', f), /signature/);
});
