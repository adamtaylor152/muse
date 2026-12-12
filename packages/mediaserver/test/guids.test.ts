import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGuid, parseGuids, providerIdsToAliases } from '../src/index.ts';

const table: [string, string | undefined, object | null][] = [
  // modern
  ['imdb://tt0111161', 'movie', { provider: 'imdb', namespace: 'movie', value: 'tt0111161' }],
  ['tmdb://278', 'movie', { provider: 'tmdb', namespace: 'movie', value: '278' }],
  ['tvdb://81189', 'show', { provider: 'tvdb', namespace: 'series', value: '81189' }],
  ['tvdb://349232', 'episode', { provider: 'tvdb', namespace: 'episode', value: '349232' }],
  ['plex://movie/5d7768ba96b655001fdc0408', 'movie', { provider: 'plex', namespace: 'movie', value: '5d7768ba96b655001fdc0408' }],
  ['plex://show/5d9c086c46115600200aa2fe', 'show', { provider: 'plex', namespace: 'series', value: '5d9c086c46115600200aa2fe' }],
  // legacy agents
  ['com.plexapp.agents.imdb://tt0111161?lang=en', 'movie', { provider: 'imdb', namespace: 'movie', value: 'tt0111161' }],
  ['com.plexapp.agents.themoviedb://278?lang=en', 'movie', { provider: 'tmdb', namespace: 'movie', value: '278' }],
  ['com.plexapp.agents.themoviedb://1399?lang=en', 'show', { provider: 'tmdb', namespace: 'series', value: '1399' }],
  ['com.plexapp.agents.thetvdb://81189?lang=en', 'show', { provider: 'tvdb', namespace: 'series', value: '81189' }],
  ['com.plexapp.agents.thetvdb://81189/1?lang=en', 'season', { provider: 'tvdb', namespace: 'series', value: '81189', season: 1 }],
  [
    'com.plexapp.agents.thetvdb://81189/2/5?lang=en',
    'episode',
    { provider: 'tvdb', namespace: 'series', value: '81189', season: 2, episode: 5 },
  ],
  // HAMA
  ['com.plexapp.agents.hama://anidb-5114?lang=en', 'show', { provider: 'anidb', namespace: 'series', value: '5114' }],
  ['com.plexapp.agents.hama://anidb-5114/1/3?lang=en', 'episode', { provider: 'anidb', namespace: 'series', value: '5114', season: 1, episode: 3 }],
  ['com.plexapp.agents.hama://tvdb-79824?lang=en', 'show', { provider: 'tvdb', namespace: 'series', value: '79824' }],
  ['com.plexapp.agents.hama://tvdb3-79824/0/12?lang=en', 'episode', { provider: 'tvdb', namespace: 'series', value: '79824', season: 0, episode: 12 }],
  ['com.plexapp.agents.hama://anidb-123?lang=en', 'movie', { provider: 'anidb', namespace: 'movie', value: '123' }],
  ['com.plexapp.agents.hama://tmdb-129?lang=en', 'movie', { provider: 'tmdb', namespace: 'movie', value: '129' }],
  ['com.plexapp.agents.hama://imdb-tt0245429?lang=en', 'movie', { provider: 'imdb', namespace: 'movie', value: 'tt0245429' }],
  // ignored
  ['local://12345', 'movie', null],
  ['com.plexapp.agents.none://abc', 'movie', null],
  ['com.plexapp.agents.hama://weird', 'show', null],
  ['not a guid', 'movie', null],
];

for (const [guid, type, expected] of table) {
  test(`parseGuid ${guid}`, () => assert.deepEqual(parseGuid(guid, type), expected));
}

test('parseGuids merges Guid array and primary guid without duplicates', () => {
  const aliases = parseGuids({
    type: 'movie',
    guid: 'com.plexapp.agents.imdb://tt0111161?lang=en',
    Guid: [{ id: 'imdb://tt0111161' }, { id: 'tmdb://278' }],
  });
  assert.deepEqual(aliases, [
    { provider: 'imdb', namespace: 'movie', value: 'tt0111161' },
    { provider: 'tmdb', namespace: 'movie', value: '278' },
  ]);
  assert.deepEqual(parseGuids({}), []);
});

test('providerIdsToAliases maps Jellyfin ProviderIds case-insensitively', () => {
  assert.deepEqual(providerIdsToAliases({ Tmdb: '1399', Imdb: 'tt0944947', Tvdb: '121361', TvRage: '24493', Zap2It: '' }, 'Series'), [
    { provider: 'tmdb', namespace: 'series', value: '1399' },
    { provider: 'imdb', namespace: 'series', value: 'tt0944947' },
    { provider: 'tvdb', namespace: 'series', value: '121361' },
  ]);
  assert.deepEqual(providerIdsToAliases({ tmdb: '603' }, 'Movie'), [{ provider: 'tmdb', namespace: 'movie', value: '603' }]);
  assert.deepEqual(providerIdsToAliases(undefined, 'Movie'), []);
});

test('parseGuid supports Plex mbid:// music guids and providerIdsToAliases maps Jellyfin/Emby MusicBrainz IDs', () => {
  assert.deepEqual(parseGuid('mbid://A74B1B7F-71A5-4011-9441-D0B5E4122711', 'artist'), {
    provider: 'musicbrainz',
    namespace: 'artist',
    value: 'a74b1b7f-71a5-4011-9441-d0b5e4122711',
  });
  assert.deepEqual(parseGuid('mbid://11111111-2222-3333-4444-555555555555', 'track'), {
    provider: 'musicbrainz',
    namespace: 'recording',
    value: '11111111-2222-3333-4444-555555555555',
  });
  assert.deepEqual(
    providerIdsToAliases({ MusicBrainzArtist: 'A74B1B7F-71A5-4011-9441-D0B5E4122711', MusicBrainzAlbumArtist: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' }, 'MusicArtist'),
    [{ provider: 'musicbrainz', namespace: 'artist', value: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' }],
  );
  // Album should keep release_group & release, and NOT attach MusicBrainzArtist onto the album itself.
  assert.deepEqual(
    providerIdsToAliases(
      {
        MusicBrainzArtist: 'a74b1b7f-71a5-4011-9441-d0b5e4122711',
        MusicBrainzReleaseGroup: 'B1392450-E666-3926-A536-22C65F834433',
        MusicBrainzAlbum: 'C2222222-E666-3926-A536-22C65F834433',
      },
      'MusicAlbum',
    ),
    [
      { provider: 'musicbrainz', namespace: 'release_group', value: 'b1392450-e666-3926-a536-22c65f834433' },
      { provider: 'musicbrainz', namespace: 'release', value: 'c2222222-e666-3926-a536-22c65f834433' },
    ],
  );
  assert.deepEqual(
    providerIdsToAliases({ MusicBrainzTrack: 'D3333333-E666-3926-A536-22C65F834433' }, 'Audio'),
    [{ provider: 'musicbrainz', namespace: 'recording', value: 'd3333333-e666-3926-a536-22c65f834433' }],
  );
});
