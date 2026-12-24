import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('library_cap')); });
after(async () => { if (url) await drop(); });

test('the library shows someone with a rating cap only films and shows rated within it; music always', { skip }, async () => {
  const app = buildApp({ db });
  const pw = await hashPassword('a password');
  await db.query(`insert into app_user (username, password_hash, roles, rating_cap) values ('kid', $1, '{request}', 'PG'), ('mum', $1, '{request}', null)`, [pw]);
  let n = 0;
  /** A title in the library with the US rating its TMDB record gives (none: no record). */
  const title = async (kind: string, name: string, rating?: string) => {
    const id = (await db.query(`insert into work (kind, title, added_at) values ($1, $2, now()) returning id`, [kind, name])).rows[0].id as string;
    if (rating === undefined) return id;
    const ns = kind === 'movie' ? 'movie' : 'tv';
    const tmdbId = String(++n);
    await db.query(`insert into external_id (work_id, provider, namespace, value, status) values ($1, 'tmdb', $2, $3, 'current')`, [id, ns, tmdbId]);
    const payload = ns === 'movie'
      ? { id: n, release_date: new Date().toISOString().slice(0, 10), release_dates: { results: [{ iso_3166_1: 'GB', release_dates: [{ certification: '12A' }] }, { iso_3166_1: 'US', release_dates: [{ certification: '' }, { certification: rating }] }] } }
      : { id: n, content_ratings: { results: [{ iso_3166_1: 'US', rating }] } };
    await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', $1, $2, $3)`, [ns, tmdbId, payload]);
    return id;
  };
  const toy = await title('movie', 'Toy Story', 'G');
  const fury = await title('movie', 'Furiosa', 'R');
  await title('movie', 'Not Rated', 'NR');
  await title('movie', 'No record');
  await title('series', 'Bluey', 'TV-Y');
  await title('series', 'Shōgun', 'TV-MA');
  await title('artist', 'Raffi');

  const as = async (who: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const kid = await as('kid');
  const mum = await as('mum');
  const titles = (rows: { title: string }[]) => rows.map((r) => r.title).sort();

  assert.deepEqual(titles((await app.inject({ url: '/api/library', headers: kid })).json()), ['Bluey', 'Raffi', 'Toy Story']);
  assert.equal((await app.inject({ url: '/api/library', headers: mum })).json().length, 7, 'no cap: everything');
  assert.deepEqual(titles((await app.inject({ url: '/api/library/index', headers: kid })).json()), ['Bluey', 'Raffi', 'Toy Story']);
  assert.deepEqual(titles((await app.inject({ url: '/api/library/search?limit=20', headers: kid })).json()), ['Bluey', 'Raffi', 'Toy Story']);
  assert.deepEqual(titles((await app.inject({ url: '/api/library/search?q=o', headers: kid })).json()), ['Toy Story']);
  const page = (await app.inject({ url: '/api/library/page?type=movie', headers: kid })).json();
  assert.deepEqual([page.total, titles(page.items)], [1, ['Toy Story']], 'the total counts only what they may see');
  assert.deepEqual(titles((await app.inject({ url: '/api/calendar', headers: kid })).json().map((r: { seriesTitle: string }) => ({ title: r.seriesTitle }))), ['Toy Story']);
  assert.equal((await app.inject({ url: `/api/works/${fury}`, headers: kid })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/works/${toy}`, headers: kid })).statusCode, 200);
  // The guard checks a title named in the path for anyone with a limit, so routes that do not filter themselves hold too.
  assert.equal((await app.inject({ method: 'PUT', url: `/api/works/${fury}/rating`, headers: kid, payload: { rating: 5 } })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/works/${fury}/watch-state`, headers: kid })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/works/${toy}/watch-state`, headers: kid })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/discover/for-you', headers: kid })).statusCode, 200, 'a rating limit alone keeps every route it had');
  await app.close();
});
