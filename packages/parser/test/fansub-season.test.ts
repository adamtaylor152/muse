import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../src/index.ts';

test('a fansub "S2 - 05" is one episode of season 2, not a season pack', () => {
  const r = parse('[SubsPlease] Some Show S2 - 05 (1080p) [ABCD1234]');
  assert.equal(r.seasonPack, false);
  assert.equal(r.season, 2);
  assert.deepEqual(r.episodes, [5]);
});

test('E-AC-3 is DD+ only, and "Blu-ray" is not a release group', () => {
  assert.deepEqual(parse('Show.S01E01.1080p.WEB-DL.E-AC-3.5.1.H.264-GRP').audioCodecs, ['ddp']);
  assert.equal(parse('Movie.2019.1080p.Blu-ray').releaseGroup, undefined);
});
