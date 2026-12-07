import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Tmdb } from '@muse/metadata';
import type pg from 'pg';
import { setSetting } from '../src/jobs.ts';
import { syncWatchlists } from '../src/routes-people.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('watchlist')); });
after(async () => { if (url) await drop(); });

const tmdb = new Tmdb({
  apiKey: 'x',
  fetch: async (input) => {
    const p = new URL(String(input)).pathname;
    if (p.endsWith('/movie/862')) return Response.json({ id: 862, title: 'Toy Story', release_date: '1995-11-22', external_ids: {}, release_dates: { results: [] } });
    if (p.endsWith('/tv/1399')) return Response.json({ id: 1399, name: 'Game of Thrones', first_air_date: '2011-04-17', external_ids: {}, content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-MA' }] } });
    return Response.json({}, { status: 404 });
  },
});

test('a Plex watchlist turns into requests under the user’s own rules, once per title', { skip }, async () => {
  let watchlistCalls = 0;
  const plex = (async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.host === 'discover.provider.plex.tv') {
      watchlistCalls++;
      return Response.json({ MediaContainer: { totalSize: 3, Metadata: [
        { ratingKey: 'a', type: 'movie', title: 'Toy Story', Guid: [{ id: 'tmdb://862' }] },
        { ratingKey: 'b', type: 'show', title: 'Game of Thrones', Guid: [{ id: 'tmdb://1399' }] },
        { ratingKey: 'c', type: 'movie', title: 'No ids here' },
      ] } });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  const { rows: [kid] } = await db.query(`insert into app_user (username, roles, rating_cap) values ('kid', '{request}', 'PG-13') returning id`);
  const { rows: [off] } = await db.query(`insert into app_user (username, roles) values ('off', '{request}') returning id`);
  await setSetting(db, `plex.userToken:${kid.id}`, 'kid-token');
  await setSetting(db, `plex.userToken:${off.id}`, 'off-token');
  await setSetting(db, `watchlist:${kid.id}`, true);

  await syncWatchlists(db, tmdb, plex);
  assert.equal(watchlistCalls, 1, 'only users who turned it on are read');
  const reqs = (await db.query(`select w.title, r.status, r.note from request r join work w on w.id = r.work_id`)).rows;
  assert.deepEqual(reqs, [{ title: 'Toy Story', status: 'pending', note: 'From Plex watchlist' }], 'TV-MA is above the kid’s rating cap');

  await db.query(`update request set status = 'declined'`);
  await syncWatchlists(db, tmdb, plex);
  assert.equal((await db.query(`select count(*)::int as n from request`)).rows[0].n, 1, 'a declined title isn’t asked for again');
});
