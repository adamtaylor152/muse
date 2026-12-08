// Live smoke tests against the real APIs: only with LIVE=1 (`pnpm test:live`, the nightly job), never in `pnpm test`.
// Keys come from .env locally and CI secrets in the nightly job. Keep these few and cheap.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Tmdb, Tvdb, Tvmaze } from '../src/index.ts';

const { TVDB_API_KEY, TMDB_API_KEY, LIVE } = process.env;
const off = LIVE !== '1' && 'live check: run pnpm test:live';

test('live TVDB: login, series, recent updates', { skip: off || (!TVDB_API_KEY && 'TVDB_API_KEY not set') }, async () => {
  const tvdb = new Tvdb({ apiKey: TVDB_API_KEY! });
  const series = await tvdb.series(121361); // Game of Thrones
  assert.equal(series.id, 121361);
  const { updates } = await tvdb.updates(Math.floor(Date.now() / 1000) - 3600, { type: 'series' });
  assert.ok(Array.isArray(updates));
});

test('live TMDB: movie with external IDs, changes', { skip: off || (!TMDB_API_KEY && 'TMDB_API_KEY not set') }, async () => {
  const tmdb = new Tmdb({ apiKey: TMDB_API_KEY! });
  const movie = await tmdb.movie(550); // Fight Club
  assert.equal(movie.id, 550);
  assert.equal((movie.external_ids as { imdb_id: string }).imdb_id, 'tt0137523');
  const changes = await tmdb.changes('movie');
  assert.ok(Array.isArray(changes.results));
});

test('live TVmaze: lookup by TVDB ID', { skip: off }, async () => {
  const show = await new Tvmaze().lookup({ thetvdb: 264492 });
  assert.equal(show.id, 1);
});
