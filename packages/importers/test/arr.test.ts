import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ArrError,
  fillMaskedSecrets,
  probeLidarr,
  probeRadarr,
  probeSonarr,
  readLidarr,
  readRadarr,
  readSonarr,
  streamLidarr,
  streamRadarr,
  streamSonarr,
  summarize,
} from '../src/index.ts';
import { fixture, stubFetch } from './helpers.ts';

const URL_ = 'http://sonarr:8989/';
const KEY = 'abc123';

test('sonarr: aliases, seasons, files, tags and API key header', async () => {
  const { fetch, calls } = stubFetch(fixture('sonarr'), '/api/v3/');
  const plan = await readSonarr({ url: URL_, apiKey: KEY, fetch });
  assert.equal(plan.source.app, 'sonarr');
  assert.equal(plan.source.version, '4.0.14.2939');
  assert.ok(calls.every((c) => c.apiKey === KEY));
  assert.ok(!calls.some((c) => c.path.startsWith('episode?')), 'no episode calls by default');

  const [expanse, bluey] = plan.works;
  assert.deepEqual(expanse!.aliases, [
    { provider: 'tvdb', namespace: 'series', value: '280619' },
    { provider: 'tvmaze', namespace: 'series', value: '1825' },
    { provider: 'imdb', namespace: 'series', value: 'tt3230854' },
    { provider: 'tmdb', namespace: 'tv', value: '63639' },
  ]);
  assert.deepEqual(bluey!.aliases, [{ provider: 'tvdb', namespace: 'series', value: '353546' }], 'empty/zero ids dropped');
  assert.deepEqual(expanse!.units, [
    { season: 0, monitored: false, hasFile: false },
    { season: 1, monitored: true, hasFile: true },
  ]);
  assert.equal(expanse!.qualityProfileSourceId, 4);
  assert.deepEqual(expanse!.tags, ['4k']);
  assert.deepEqual(expanse!.files![0], {
    path: '/tv/The Expanse/Season 01/The Expanse - S01E01.mkv',
    size: 2147483648,
    quality: 'Bluray-1080p',
    releaseGroup: 'ZQb',
    sceneName: 'The.Expanse.S01E01.1080p.BluRay.x264-ZQb',
    addedAt: '2021-03-04T05:06:07Z',
  });
  assert.equal(expanse!.files![1]!.path, '/tv/The Expanse/Season 01/The Expanse - S01E02.mkv', 'path built from relativePath');
  assert.equal(expanse!.files![1]!.releaseGroup, undefined);
  assert.deepEqual(plan.rootFolders, [{ path: '/tv', freeSpace: 1099511627776 }]);
  assert.equal(plan.customFormats[0]!.name, 'x265 (HD)');
});

test('sonarr: paginated exclusions and episodes on request', async () => {
  const { fetch } = stubFetch(fixture('sonarr'), '/api/v3/');
  const plan = await readSonarr({ url: URL_, apiKey: KEY, fetch, includeEpisodes: true });
  assert.deepEqual(
    plan.exclusions.map((x) => x[0]!.value),
    ['121361', '81189', '73739'],
  );
  const eps = plan.works[0]!.units!.filter((u) => u.episode !== undefined);
  assert.deepEqual(eps.at(-1), { season: 1, episode: 3, monitored: true, hasFile: false });
  const s = summarize(plan);
  assert.equal(s.counts.series, 2);
  assert.equal(s.counts.episodes, 4);
  assert.equal(s.counts.seasons, 3);
  assert.equal(s.counts.files, 2);
  assert.equal(s.counts.exclusions, 3);
  assert.equal(s.maskedSecrets, 2);
});

test('sonarr: unpaged exclusion endpoint on older versions', async () => {
  const routes = fixture('sonarr');
  delete routes['importlistexclusion/paged?page=1&pageSize=250'];
  routes['importlistexclusion'] = [{ id: 1, tvdbId: 121361, title: 'Game of Thrones' }];
  const { fetch } = stubFetch(routes, '/api/v3/');
  const plan = await readSonarr({ url: URL_, apiKey: KEY, fetch });
  assert.deepEqual(plan.exclusions, [[{ provider: 'tvdb', namespace: 'series', value: '121361' }]]);
});

test('masked secrets are flagged, warned about and filled from database rows', async () => {
  const { fetch } = stubFetch(fixture('sonarr'), '/api/v3/');
  const plan = await readSonarr({ url: URL_, apiKey: KEY, fetch });
  const geek = plan.indexers[0]!;
  assert.deepEqual(geek.settings.apiKey, { masked: true });
  assert.equal(geek.settings.baseUrl, 'https://api.nzbexample.info');
  assert.equal(geek.enabled, true);
  assert.deepEqual(geek.tags, ['4k']);
  assert.equal(plan.indexers[1]!.enabled, false);
  assert.deepEqual(plan.downloadClients[0]!.settings.password, { masked: true });
  assert.equal(plan.warnings.length, 2);
  assert.match(plan.warnings[0]!, /Indexer "NZBexample": apiKey hidden/);
  assert.match(plan.warnings[1]!, /Download client "SABnzbd": apiKey, password hidden/);

  const filled = fillMaskedSecrets(plan, {
    indexers: [{ id: 1, name: 'NZBexample', implementation: 'Newznab', settings: JSON.stringify({ baseUrl: 'https://api.nzbexample.info', apiKey: 'geek-key' }) }],
    // matched by name when ids differ; password missing from the row stays masked
    downloadClients: [{ id: 9, name: 'SABnzbd', implementation: 'Sabnzbd', settings: { host: 'sabnzbd', apiKey: 'sab-key' } }],
  });
  assert.equal(filled.indexers[0]!.settings.apiKey, 'geek-key');
  assert.equal(filled.downloadClients[0]!.settings.apiKey, 'sab-key');
  assert.deepEqual(filled.downloadClients[0]!.settings.password, { masked: true });
  assert.deepEqual(filled.warnings, ['Download client "SABnzbd": password hidden by sonarr. Re-enter after import, or provide a backup or database export so they can be filled in.']);
  assert.deepEqual(plan.indexers[0]!.settings.apiKey, { masked: true }, 'input plan untouched');
  assert.equal(summarize(filled).maskedSecrets, 1);
});

test('fillMaskedSecrets resolves dotted field names into nested settings', () => {
  const plan = {
    source: { app: 'radarr' as const, version: '5' }, works: [], rootFolders: [], indexers: [
      { sourceId: 1, name: 'T', implementation: 'Torznab', enabled: true, settings: { 'seedCriteria.seedRatio': { masked: true } }, tags: [] },
    ], downloadClients: [], qualityProfiles: [], customFormats: [], tags: [], exclusions: [], users: [], requests: [], issues: [], warnings: [],
  };
  const out = fillMaskedSecrets(plan, { indexers: [{ id: 1, name: 'T', implementation: 'Torznab', settings: '{"SeedCriteria":{"SeedRatio":2}}' }] });
  assert.equal(out.indexers[0]!.settings['seedCriteria.seedRatio'], 2);
});

test('wrong app or bad key gives a clear error without the key', async () => {
  const { fetch } = stubFetch(fixture('radarr'), '/api/v3/');
  await assert.rejects(readSonarr({ url: URL_, apiKey: KEY, fetch }), /Expected sonarr at this address but found Radarr/);
  const denied = (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch;
  await assert.rejects(readSonarr({ url: URL_, apiKey: KEY, fetch: denied }), (e: Error) => {
    assert.ok(e instanceof ArrError);
    assert.match(e.message, /HTTP 401\. Check the API key/);
    assert.ok(!e.message.includes(KEY));
    return true;
  });
});

test('radarr: movies, embedded and fetched files, collections, exclusions', async () => {
  const { fetch, calls } = stubFetch(fixture('radarr'), '/api/v3/');
  const plan = await readRadarr({ url: 'http://radarr:7878', apiKey: KEY, fetch });
  assert.equal(plan.source.app, 'radarr');
  const [dune, arrival, dune2] = plan.works;
  assert.deepEqual(dune!.aliases, [
    { provider: 'tmdb', namespace: 'movie', value: '438631' },
    { provider: 'imdb', namespace: 'movie', value: 'tt1160419' },
  ]);
  assert.equal(dune!.files![0]!.quality, 'Remux-2160p');
  assert.deepEqual(arrival!.files, [{ path: '/movies/Arrival (2016)/Arrival (2016).mkv', size: 9000000000, quality: 'Bluray-1080p', releaseGroup: undefined, sceneName: undefined, addedAt: undefined }]);
  assert.deepEqual(dune2!.files, []);
  assert.deepEqual(
    calls.filter((c) => c.path.startsWith('moviefile')).map((c) => c.path),
    ['moviefile?movieId=2'],
  );
  assert.equal(plan.collections![0]!.movies.length, 2);
  assert.deepEqual(plan.collections![0]!.aliases, [{ provider: 'tmdb', namespace: 'collection', value: '726871' }]);
  assert.deepEqual(plan.exclusions, [[{ provider: 'tmdb', namespace: 'movie', value: '9799' }]]);
  assert.deepEqual(plan.downloadClients[0]!.settings.password, { masked: true });
  assert.equal(plan.downloadClients[0]!.settings.username, 'admin');
});

test('lidarr: artist and album MBIDs with old IDs as redirects, track files per album', async () => {
  const { fetch } = stubFetch(fixture('lidarr'), '/api/v1/');
  const plan = await readLidarr({ url: 'http://lidarr:8686', apiKey: KEY, fetch });
  const artist = plan.works.find((w) => w.kind === 'artist')!;
  assert.deepEqual(artist.aliases, [
    { provider: 'musicbrainz', namespace: 'artist', value: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' },
    { provider: 'musicbrainz', namespace: 'artist', value: '11111111-2222-3333-4444-555555555555', status: 'redirected', redirectTo: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' },
  ]);
  assert.equal(artist.metadataProfileSourceId, 1);
  const albums = plan.works.filter((w) => w.kind === 'album');
  assert.equal(albums.length, 2, 'orphan album skipped');
  const ok = albums[0]!;
  assert.equal(ok.year, 1997);
  assert.deepEqual(ok.parent, { provider: 'musicbrainz', namespace: 'artist', value: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' });
  assert.equal(ok.aliases[0]!.namespace, 'release_group');
  assert.equal(ok.aliases[1]!.status, 'redirected');
  assert.equal(ok.files!.length, 2);
  assert.deepEqual(albums[1]!.files, []);
  assert.equal(plan.metadataProfiles![0]!.name, 'Standard');
  assert.deepEqual(plan.exclusions, [[{ provider: 'musicbrainz', namespace: 'artist', value: 'f59c5520-5f46-4d2c-b2c4-822eabf53419' }]]);
  assert.match(plan.warnings.join('\n'), /Album "Orphan"/);
  assert.deepEqual(summarize(plan).counts, { artists: 1, albums: 2, files: 2, rootFolders: 1, qualityProfiles: 1, metadataProfiles: 1, exclusions: 1 });
});

test('probeSonarr/probeRadarr/probeLidarr return fast counts without fetching per-item file endpoints', async () => {
  const sonarrStub = stubFetch(fixture('sonarr'), '/api/v3/');
  const sp = await probeSonarr({ url: URL_, apiKey: KEY, fetch: sonarrStub.fetch });
  assert.equal(sp.app, 'sonarr');
  assert.equal(sp.version, '4.0.14.2939');
  assert.equal(sp.counts.series, 2);
  assert.equal(sp.counts.rootFolders, 1);
  assert.equal(sp.maskedSecrets, 2);
  assert.ok(!sonarrStub.calls.some((c) => c.path.startsWith('episodefile')), 'probeSonarr must never query episodefile');
  assert.ok(!sonarrStub.calls.some((c) => c.path.startsWith('episode?')), 'probeSonarr must never query episode');

  const radarrStub = stubFetch(fixture('radarr'), '/api/v3/');
  const rp = await probeRadarr({ url: 'http://radarr:7878', apiKey: KEY, fetch: radarrStub.fetch });
  assert.equal(rp.app, 'radarr');
  assert.equal(rp.counts.movies, 3);
  assert.equal(rp.counts.files, 2);
  assert.ok(!radarrStub.calls.some((c) => c.path.startsWith('moviefile')), 'probeRadarr must never query moviefile');

  const lidarrStub = stubFetch(fixture('lidarr'), '/api/v1/');
  const lp = await probeLidarr({ url: 'http://lidarr:8686', apiKey: KEY, fetch: lidarrStub.fetch });
  assert.equal(lp.app, 'lidarr');
  assert.equal(lp.counts.artists, 1);
  assert.ok(!lidarrStub.calls.some((c) => c.path.startsWith('trackfile')), 'probeLidarr must never query trackfile');
});

test('streamSonarr supports batched streaming, mid-stream pause, and deterministic resume from startIndex', async () => {
  const { fetch } = stubFetch(fixture('sonarr'), '/api/v3/');
  const seenFirst: string[] = [];
  let batches = 0;
  const paused = await streamSonarr(
    { url: URL_, apiKey: KEY, fetch },
    {
      batchSize: 1,
      onBatch: ({ works }) => {
        batches++;
        seenFirst.push(...works.map((w) => w.title));
      },
      shouldStop: () => (batches >= 1 ? 'pause' : false),
    },
  );
  assert.equal(paused.stopped, 'pause');
  assert.equal(paused.processedItems, 1);
  assert.equal(paused.totalItems, 2);
  assert.equal(seenFirst.length, 1);

  const seenSecond: string[] = [];
  const resumed = await streamSonarr(
    { url: URL_, apiKey: KEY, fetch },
    {
      batchSize: 1,
      afterSourceId: paused.lastSourceId,
      onBatch: ({ works }) => {
        seenSecond.push(...works.map((w) => w.title));
      },
    },
  );
  assert.equal(resumed.stopped, false);
  assert.equal(resumed.processedItems, 2);
  assert.equal(seenSecond.length, 1);
  assert.notEqual(seenFirst[0], seenSecond[0]);
});

test('streamRadarr and streamLidarr stream works in chunks with artists before albums', async () => {
  const radarrStub = stubFetch(fixture('radarr'), '/api/v3/');
  const radarrTitles: string[] = [];
  const radarrBatchSizes: number[] = [];
  const rRes = await streamRadarr(
    { url: 'http://radarr:7878', apiKey: KEY, fetch: radarrStub.fetch },
    {
      batchSize: 2,
      onBatch: ({ works }) => {
        radarrBatchSizes.push(works.length);
        radarrTitles.push(...works.map((w) => w.title));
      },
    },
  );
  assert.equal(rRes.stopped, false);
  assert.equal(rRes.processedItems, 3);
  assert.deepEqual(radarrBatchSizes, [2, 1]);
  assert.equal(radarrTitles.length, 3);

  const lidarrStub = stubFetch(fixture('lidarr'), '/api/v1/');
  const lidarrKinds: string[] = [];
  const lRes = await streamLidarr(
    { url: 'http://lidarr:8686', apiKey: KEY, fetch: lidarrStub.fetch },
    { batchSize: 1, onBatch: ({ works }) => { lidarrKinds.push(...works.map((w) => w.kind)); } },
  );
  assert.equal(lRes.stopped, false);
  assert.equal(lRes.processedItems, 1);
  assert.deepEqual(lidarrKinds, ['artist', 'album', 'album']);
});

test('sonarr/radarr/lidarr skip 0-file lookups and survive per-item HTTP 404 with warnings', async () => {
  // 1. Sonarr: series 1 returns 404 on episodefile & episode; series 2 has 0 files so episodefile?seriesId=2 is skipped entirely
  const sonarrRoutes = fixture('sonarr');
  delete sonarrRoutes['episodefile?seriesId=1'];
  delete sonarrRoutes['episode?seriesId=1'];
  const sonarrStub = stubFetch(sonarrRoutes, '/api/v3/');
  const sPlan = await readSonarr({ url: URL_, apiKey: KEY, fetch: sonarrStub.fetch, includeEpisodes: true });
  assert.equal(sPlan.works.length, 2);
  assert.deepEqual(sPlan.works[0]!.files, []);
  assert.ok(!sonarrStub.calls.some((c) => c.path === 'episodefile?seriesId=2'), '0-file series should skip episodefile call');
  assert.match(sPlan.warnings.join('\n'), /Skipped episode files for "The Expanse" \(Sonarr ID 1\): Sonarr returned HTTP 404/);
  assert.match(sPlan.warnings.join('\n'), /Skipped episode list for "The Expanse" \(Sonarr ID 1\): Sonarr returned HTTP 404/);

  const streamBatchWarnings: string[] = [];
  const sStream = await streamSonarr(
    { url: URL_, apiKey: KEY, fetch: sonarrStub.fetch },
    {
      batchSize: 2,
      onBatch: ({ warnings }) => { if (warnings) streamBatchWarnings.push(...warnings); },
    },
  );
  assert.equal(sStream.processedItems, 2);
  assert.match(streamBatchWarnings.join('\n'), /Sonarr ID 1/);

  // 2. Radarr: moviefile?movieId=2 returns 404 -> warning, does not abort
  const radarrRoutes = fixture('radarr');
  delete radarrRoutes['moviefile?movieId=2'];
  const radarrStub = stubFetch(radarrRoutes, '/api/v3/');
  const rPlan = await readRadarr({ url: 'http://radarr:7878', apiKey: KEY, fetch: radarrStub.fetch });
  assert.equal(rPlan.works.length, 3);
  assert.deepEqual(rPlan.works[1]!.files, []);
  assert.match(rPlan.warnings.join('\n'), /Skipped movie file for "Arrival" \(Radarr ID 2\): Radarr returned HTTP 404/);

  const rStreamWarnings: string[] = [];
  const rStream = await streamRadarr(
    { url: 'http://radarr:7878', apiKey: KEY, fetch: radarrStub.fetch },
    { onBatch: ({ warnings }) => { if (warnings) rStreamWarnings.push(...warnings); } },
  );
  assert.equal(rStream.processedItems, 3);
  assert.match(rStreamWarnings.join('\n'), /Radarr ID 2/);

  // 3. Lidarr: trackfile?artistId=1 returns 404 -> warning, plus 0-trackFile artist skips trackfile call
  const lidarrRoutes = fixture('lidarr');
  delete lidarrRoutes['trackfile?artistId=1'];
  (lidarrRoutes['artist'] as unknown[]).push({
    id: 2,
    artistName: 'Empty Artist',
    foreignArtistId: '22222222-2222-2222-2222-222222222222',
    monitored: false,
    statistics: { albumCount: 0, trackFileCount: 0 },
  });
  const lidarrStub = stubFetch(lidarrRoutes, '/api/v1/');
  const lPlan = await readLidarr({ url: 'http://lidarr:8686', apiKey: KEY, fetch: lidarrStub.fetch });
  assert.ok(!lidarrStub.calls.some((c) => c.path === 'trackfile?artistId=2'), '0-trackFile artist should skip trackfile call');
  assert.match(lPlan.warnings.join('\n'), /Skipped track files for "Radiohead" \(Lidarr ID 1\): Lidarr returned HTTP 404/);

  const lStreamWarnings: string[] = [];
  const lStream = await streamLidarr(
    { url: 'http://lidarr:8686', apiKey: KEY, fetch: lidarrStub.fetch },
    { onBatch: ({ warnings }) => { if (warnings) lStreamWarnings.push(...warnings); } },
  );
  assert.equal(lStream.processedItems, 2);
  assert.match(lStreamWarnings.join('\n'), /Lidarr ID 1/);
});

test('arrClient retries transient HTTP 503/429 and network errors without retrying 401/404', async () => {
  const baseStub = stubFetch(fixture('sonarr'), '/api/v3/');
  let attempts = 0;
  const flakyFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/episodefile')) {
      attempts++;
      if (attempts === 1) return new Response('Service Unavailable', { status: 503 });
      if (attempts === 2) throw new TypeError('fetch failed: ECONNRESET');
    }
    return baseStub.fetch(input, init);
  }) as typeof fetch;

  const plan = await readSonarr({ url: URL_, apiKey: KEY, fetch: flakyFetch, maxRetries: 3, retryDelayMs: 5 });
  assert.equal(attempts, 3, 'should retry 503 and network error then succeed on 3rd attempt');
  assert.equal(plan.works[0]!.files!.length, 2);

  // 401 must fail immediately without retry
  let authAttempts = 0;
  const unauthFetch = (async () => {
    authAttempts++;
    return new Response('Unauthorized', { status: 401 });
  }) as typeof fetch;
  await assert.rejects(readSonarr({ url: URL_, apiKey: KEY, fetch: unauthFetch, maxRetries: 3, retryDelayMs: 5 }), /HTTP 401/);
  assert.equal(authAttempts, 1, 'HTTP 401 must not be retried');
});

test('extractArrArtwork normalizes TMDB paths, keeps trusted TVDB/CAA/Fanart URLs, and ignores local MediaCover paths', async () => {
  const { extractArrArtwork } = await import('../src/arr.ts');
  assert.deepEqual(extractArrArtwork([
    { coverType: 'poster', url: '/MediaCover/1/poster.jpg', remoteUrl: 'https://image.tmdb.org/t/p/original/abc123.jpg' },
    { coverType: 'fanart', url: '/MediaCover/1/fanart.jpg', remoteUrl: 'https://image.tmdb.org/t/p/original/bg999.jpg' },
  ]), { posterPath: '/abc123.jpg', backdropPath: '/bg999.jpg' });

  assert.deepEqual(extractArrArtwork([
    { coverType: 'poster', remoteUrl: 'http://artworks.thetvdb.com/banners/posters/123.jpg' },
    { coverType: 'fanart', remoteUrl: 'https://assets.fanart.tv/fanart/tv/123/showbackground/bg.jpg' },
  ]), {
    posterPath: 'https://artworks.thetvdb.com/banners/posters/123.jpg',
    backdropPath: 'https://assets.fanart.tv/fanart/tv/123/showbackground/bg.jpg',
  });

  // Relative or untrusted LAN URLs are safely ignored
  assert.deepEqual(extractArrArtwork([
    { coverType: 'poster', url: '/MediaCover/1/poster.jpg', remoteUrl: 'http://192.168.1.50:7878/MediaCover/1/poster.jpg' },
  ]), {});
});

test('extractArrRatings extracts Radarr multi-source scores, Sonarr ratings, certifications, and genres', async () => {
  const { extractArrRatings } = await import('../src/arr.ts');
  assert.deepEqual(extractArrRatings({
    certification: 'PG-13',
    genres: ['Science Fiction', 'Drama', 'Drama'],
    ratings: {
      tmdb: { value: 8.24, votes: 14000 },
      imdb: { value: 8.5, votes: 900000 },
      rottenTomatoes: { value: 93 },
      metacritic: { value: 79 },
    },
  }), {
    rating: 8.2,
    certification: 'PG-13',
    scores: { imdb: 8.5, rottenTomatoes: 93, metacritic: 79 },
    genres: ['Science Fiction', 'Drama'],
  });

  // Sonarr flat rating shape
  assert.deepEqual(extractArrRatings({
    certification: 'TV-MA',
    ratings: { value: 8.7, votes: 4200 },
    genres: ['Thriller'],
  }), {
    rating: 8.7,
    certification: 'TV-MA',
    genres: ['Thriller'],
  });

  // Zero/empty values are omitted cleanly
  assert.deepEqual(extractArrRatings({ ratings: { value: 0 }, certification: '  ', genres: [] }), {});
});
