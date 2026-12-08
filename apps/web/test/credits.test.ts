import assert from 'node:assert/strict';
import { test } from 'node:test';
import { personTitles, type Person } from '../src/credits.ts';

const person = (cast: object[], crew: object[] = []) => ({ id: 1, name: 'A', biography: '', birthday: null, deathday: null, place_of_birth: null, profile_path: null, combined_credits: { cast, crew } }) as unknown as Person;
const c = (id: number, extra: object) => ({ id, overview: '', media_type: 'movie', title: `T${id}`, ...extra });

test('one entry per title with every role, talk shows, news and appearances as self left out, newest first', () => {
  const { knownFor, newest } = personTitles(person([
    c(1, { character: 'Homer', release_date: '1990-01-01', vote_count: 900 }),
    c(1, { character: 'Barney', release_date: '1990-01-01', vote_count: 900 }),
    c(2, { character: 'Lead', release_date: '2020-05-01', vote_count: 10 }),
    c(3, { media_type: 'tv', name: 'Late Show', character: 'Guest', genre_ids: [10767], first_air_date: '2015-01-01' }),
    c(4, { character: 'Himself', release_date: '2010-01-01' }),
    c(5, { media_type: 'person', character: 'x' }),
    c(6, { character: 'Someone' }),
  ], [c(1, { job: 'Producer', release_date: '1990-01-01' })]));
  assert.deepEqual(newest.map((t) => t.item.id), ['movie-6', 'movie-2', 'movie-1'], 'undated (upcoming) first, then newest');
  assert.deepEqual(newest.find((t) => t.item.id === 'movie-1')!.roles, ['Homer', 'Barney', 'Producer']);
  assert.equal(knownFor[0]!.item.id, 'movie-1', 'known for: most voted first');
});
