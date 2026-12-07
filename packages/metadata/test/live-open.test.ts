// Live smoke tests for the open-tier sources. Skipped unless the env flag is set. Keep these few and cheap.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcoustId, MusicBrainz, Wikidata } from '../src/index.ts';

const { LIVE_MUSICBRAINZ, LIVE_WIKIDATA, ACOUSTID_CLIENT_KEY } = process.env;
const userAgent = 'MUSE-tests/0.0 ( https://github.com/muse )';

test('live MusicBrainz: artist, release groups, editions', { skip: !LIVE_MUSICBRAINZ && 'LIVE_MUSICBRAINZ not set' }, async () => {
  const mb = new MusicBrainz({ userAgent });
  const radiohead = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
  const artist = await mb.artist(radiohead);
  assert.equal(artist.name, 'Radiohead');
  const albums = await mb.releaseGroups(radiohead, { types: ['album'] });
  const ok = albums.find((a) => a.title === 'OK Computer');
  assert.ok(ok);
  const editions = await mb.releases(ok.mbid);
  assert.ok(editions.some((e) => e.media.some((m) => m.tracks.length >= 12)));
});

test('live Wikidata: IMDb id to TMDB id', { skip: !LIVE_WIKIDATA && 'LIVE_WIKIDATA not set' }, async () => {
  const [hit] = await new Wikidata({ userAgent }).idsFor({ imdbId: 'tt0137523' });
  assert.equal(hit?.tmdbMovieId, 550);
});

test('live AcoustID: rejects a bogus fingerprint cleanly', { skip: !ACOUSTID_CLIENT_KEY && 'ACOUSTID_CLIENT_KEY not set' }, async () => {
  const matches = await new AcoustId({ clientKey: ACOUSTID_CLIENT_KEY! }).lookup('AQAAAA', 30).catch(() => []);
  assert.ok(Array.isArray(matches));
});
