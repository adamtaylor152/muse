// Title page extras: IMDb / Rotten Tomatoes / Metacritic scores through OMDb, and links to play a title on the media servers.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { parseOmdb } from '@muse/cache';
import { Tmdb } from '@muse/metadata';
import { buildApp } from '../src/app.ts';
import { setSetting } from '../src/jobs.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('extras')); });
after(async () => { if (url) await drop(); });

test('OMDb strings become numbers; N/A and missing scores are left out', () => {
  assert.deepEqual(parseOmdb({ Response: 'True', imdbRating: '8.8', imdbVotes: '2,512,345', Metascore: '67', Ratings: [{ Source: 'Internet Movie Database', Value: '8.8/10' }, { Source: 'Rotten Tomatoes', Value: '79%' }] }),
    { imdb: 8.8, imdbVotes: 2512345, rottenTomatoes: 79, metacritic: 67 });
  assert.deepEqual(parseOmdb({ Response: 'True', imdbRating: 'N/A', Metascore: 'N/A', Ratings: [] }), {});
  assert.deepEqual(parseOmdb({ Response: 'False' }), {});
});

test('without the aggregator a title is assembled here: scores only with the owner’s OMDb key, each provider asked once', { skip }, async () => {
  const asked: string[] = [];
  const fake = (async (u: string) => {
    asked.push(u.replace(/\?.*/, ''));
    if (u.startsWith('https://www.omdbapi.com')) return new Response(JSON.stringify({ Response: 'True', Title: 'Fight Club', Year: '1999', imdbRating: '8.8', Ratings: [{ Source: 'Rotten Tomatoes', Value: '79%' }] }));
    return new Response(JSON.stringify({ id: 550, title: 'Fight Club', release_date: '1999-10-15', external_ids: { imdb_id: 'tt0137523' } }));
  }) as typeof fetch;
  const app = buildApp({ db, fetch: fake, tmdb: new Tmdb({ apiKey: 'k', fetch: fake }) });
  const prev = process.env.OMDB_API_KEY;
  delete process.env.OMDB_API_KEY;
  assert.deepEqual((await app.inject({ url: '/api/title/movie/550' })).json().muse.scores, {}, 'no key: no scores');
  assert.ok(!asked.some((u) => u.includes('omdbapi')), 'and OMDb isn’t asked');

  await setSetting(db, 'metadataKeys', { omdb: 'k' });
  const t = (await app.inject({ url: '/api/title/movie/551' })).json();
  assert.deepEqual(t.muse.scores, { imdb: 8.8, rottenTomatoes: 79 });
  assert.equal(t.title, 'Fight Club');
  await app.inject({ url: '/api/title/movie/551' });
  assert.equal(asked.filter((u) => u.includes('omdbapi')).length, 1);
  assert.equal((await app.inject({ url: '/api/title/person/1' })).statusCode, 400);
  await setSetting(db, 'metadataKeys', {});
  if (prev) process.env.OMDB_API_KEY = prev;
  await app.close();
});

test('play links open the title in Plex’s web app and in Jellyfin; an unreachable Plex gets no link', { skip }, async () => {
  const fake = (async (u: string) => {
    if (u.startsWith('http://plex.local')) return new Response(JSON.stringify({ MediaContainer: { machineIdentifier: 'abc123', version: '1' } }));
    throw new Error('down');
  }) as typeof fetch;
  const app = buildApp({ db, fetch: fake });
  const { rows: [w] } = await db.query(`insert into work (kind, title) values ('movie', 'Fight Club') returning id`);
  const server = async (kind: string, name: string, u: string) => (await db.query(`insert into media_server (kind, name, settings) values ($1, $2, $3) returning id`, [kind, name, { url: u, token: 't' }])).rows[0].id as string;
  const plex = await server('plex', 'Living room', 'http://plex.local:32400');
  const jf = await server('jellyfin', 'Jelly', 'http://jf.local:8096/');
  const gone = await server('plex', 'Old Plex', 'http://gone.local:32400');
  for (const [kind, id, key] of [['plex', plex, '4242'], ['jellyfin', jf, 'f00d'], ['plex', gone, '1']]) {
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ($1, $2, $3, $4)`, [kind, id, key, w.id]);
  }
  assert.deepEqual((await app.inject({ url: `/api/works/${w.id}/play` })).json(), [
    { server: 'Jelly', kind: 'jellyfin', url: 'http://jf.local:8096/web/#/details?id=f00d' },
    { server: 'Living room', kind: 'plex', url: 'https://app.plex.tv/desktop/#!/server/abc123/details?key=%2Flibrary%2Fmetadata%2F4242' },
  ]);
  await app.close();
});
