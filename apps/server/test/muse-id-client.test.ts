import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { aggregator, AGGREGATOR_HEADER } from '@muse/cache';
import { parseGuid, providerIdsToAliases } from '@muse/mediaserver';
import type { MusicBrainz, Tmdb } from '@muse/metadata';
import pg from 'pg';
import { formatName, NAMING_PRESETS, previewNaming } from '../src/acquire.ts';
import { buildApp } from '../src/app.ts';
import {
  clearMetadataCooldown,
  clearTvdbCooldown,
  enqueue,
  metadataCooldownRemainingMs,
  runOne,
  tvdbCooldownRemainingMs,
} from '../src/jobs.ts';
import {
  addToLibrary,
  applyMuseEntity,
  backfillMetadata,
  libraryIndex,
  libraryLookup,
  librarySearch,
  linkEpisodeMuseIds,
  linkLibraryMuseIds,
  museIdCoverageStats,
  runMuseIdLinkTick,
  syncEpisodes,
  upsertWork,
} from '../src/library.ts';
import { extractEmbeddedIds, matchVideoItem, parseNfoContent, readMediaTags } from '../src/library-import.ts';
import { migrate } from '../src/migrate.ts';
import { syncAlbumTracks } from '../src/music.ts';
import { buildAlbumNfo, buildArtistNfo, buildEpisodeNfo, buildMovieNfo, buildShowNfo, writeWorkNfoSidecars } from '../src/nfo.ts';
import { certification } from '../src/routes-people.ts';

const url = process.env.DATABASE_URL;
const skip = !url && 'DATABASE_URL not set';
const schema = `test_muse_client_${process.pid}_${Date.now()}`;
let db: pg.Pool;

before(async () => {
  if (!url) return;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create schema ${schema}`);
  await admin.end();
  db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const c = await db.connect();
  await migrate(c);
  c.release();
});

after(async () => {
  if (!url) return;
  await db.end();
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`drop schema if exists ${schema} cascade`);
  await admin.end();
});

test('Phase 3 GUID, folder tag, and NFO parsers recognize canonical MuseIDs', () => {
  const movieMuseId = 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0K1';
  const showMuseId = 'ms_s_01KCH8A2B3C4D5E6F7G8H9J0K2';

  assert.deepEqual(parseGuid(`muse://movie/${movieMuseId}`, 'movie'), {
    provider: 'muse',
    namespace: 'movie',
    value: movieMuseId,
  });
  assert.deepEqual(parseGuid(`muse://show/${showMuseId}`, 'show'), {
    provider: 'muse',
    namespace: 'series',
    value: showMuseId,
  });

  const jfAliases = providerIdsToAliases({ Muse: showMuseId, Tvdb: '81189', Tmdb: '1396' }, 'Series');
  assert.ok(jfAliases.some((a) => a.provider === 'muse' && a.namespace === 'series' && a.value === showMuseId));

  const folderIds = extractEmbeddedIds(`Fight Club (1999) {muse-${movieMuseId.toLowerCase()}}`, 'movie');
  assert.ok(folderIds.some((a) => a.provider === 'muse' && a.namespace === 'movie' && a.value === movieMuseId), 'normalizes lowercase MuseID tag to canonical uppercase ULID suffix');

  const nfo = parseNfoContent(`<tvshow><title>Breaking Bad</title><uniqueid type="muse">${showMuseId.toLowerCase()}</uniqueid></tvshow>`, 'series');
  assert.ok(nfo.aliases.some((a) => a.provider === 'muse' && a.namespace === 'series' && a.value === showMuseId));
});

test('matchVideoItem resolves MuseID-only folder cleanly without crashing', async () => {
  const movieMuseId = 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0K5';
  const res = await matchVideoItem(undefined, {
    kind: 'movie',
    parsedTitle: 'Fight Club',
    parsedYear: 1999,
    parsedCountry: null,
    altTitles: [],
    embeddedAliases: [{ provider: 'muse', namespace: 'movie', value: movieMuseId }],
    nfoSource: false,
  });
  assert.equal(res.confidence, 'exact');
  assert.equal(res.match?.id, `muse:${movieMuseId}`);
  assert.ok(res.match?.aliases.some((a) => a.provider === 'muse' && a.value === movieMuseId));
});

test('agg.titlesBatch indexes redirected TMDB entries by both canonical id and requestedId', async () => {
  const agg = aggregator('https://agg.test', {
    fetch: (async () => new Response(JSON.stringify({
      requested: 1,
      hydrated: 1,
      cacheHits: 1,
      items: [{ kind: 'movie', id: 550, requestedId: 999550, title: 'Fight Club' }],
    }), { status: 200, headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' } })) as unknown as typeof fetch,
  });
  const res = await agg.titlesBatch<{ id: number; title: string }>([{ kind: 'movie', id: 999550 }]);
  assert.equal(res?.items['movie:550']?.title, 'Fight Club');
  assert.equal(res?.items['movie:999550']?.title, 'Fight Club');
});

test('agg.tvdbEpisodes 429 propagates rate limit without tripping the global aggregator circuit breaker', async () => {
  let tmdbCalls = 0;
  const agg = aggregator('https://agg.test', {
    fetch: (async (input: string | URL | Request) => {
      const u = String(input);
      if (u.includes('/v1/tvdb/series/81189/episodes/')) {
        return new Response(JSON.stringify({ error: 'Provider tvdb is cooling down until 2099-01-01T00:00:05.000Z' }), {
          status: 429,
          headers: { [AGGREGATOR_HEADER]: '1', 'retry-after': '120', 'content-type': 'application/json' },
        });
      }
      if (u.includes('/v1/tmdb/movie/550')) {
        tmdbCalls++;
        return new Response(JSON.stringify({ id: 550, title: 'Fight Club' }), {
          status: 200,
          headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as unknown as typeof fetch,
  });

  await assert.rejects(
    () => agg.tvdbEpisodes(81189, 'default', 0),
    (err: { statusCode?: number; retryAfterSec?: number }) => err.statusCode === 429 && (err.retryAfterSec ?? 0) >= 120,
  );
  // Global breaker MUST NOT be tripped: other endpoints succeed immediately!
  const movie = await agg.json<{ id: number }>('/v1/tmdb/movie/550');
  assert.equal(movie.id, 550);
  assert.equal(tmdbCalls, 1);
});

test('backfillMetadata hydrates via MuseID, handles series namespace & redirected TMDB IDs without looping, and syncEpisodes defers on TVDB 429', { skip }, async () => {
  const showMuseId = 'ms_s_01KCH8A2B3C4D5E6F7G8H9J0K9';
  const seasonMuseId = 'ms_se_01KCH8A2B3C4D5E6F7G8H9J0L1';
  const epMuseId = 'ms_e_01KCH8A2B3C4D5E6F7G8H9J0L2';

  // Insert a TV work with legacy `namespace = 'series'` AND a redirected TMDB ID (999 -> 1396)
  const { id: workId } = await upsertWork(db, {
    kind: 'series',
    title: 'Breaking Bad',
    year: 2008,
    aliases: [{ provider: 'tmdb', namespace: 'series', value: '999' }],
    monitored: true,
  });

  const agg = aggregator('https://agg.test', {
    fetch: (async (input: string | URL | Request) => {
      const u = String(input);
      if (u.endsWith('/v1/muse/resolve')) {
        return new Response(JSON.stringify({
          requested: 1,
          hydrated: 1,
          cacheHits: 1,
          items: {
            'tmdb:tv:999': {
              museId: showMuseId,
              kind: 'series',
              title: 'Breaking Bad',
              year: 2008,
              status: 'active',
              mergedInto: null,
              revision: 1,
              canonical: {
                museId: showMuseId,
                kind: 'series',
                title: 'Breaking Bad',
                year: 2008,
                firstAirDate: '2008-01-20',
                overview: 'Canonical MuseID overview',
                posterPath: '/bb.jpg',
                status: 'Ended',
                genres: ['Crime', 'Drama'],
                ids: { muse: showMuseId, tmdb: 1396, tvdb: 81189, imdb: 'tt0903747' },
                revision: 1,
              },
            },
          },
        }), { status: 200, headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' } });
      }
      if (u.includes(`/v1/muse/${showMuseId}/units`)) {
        return new Response(JSON.stringify({
          museId: showMuseId,
          kind: 'series',
          count: 2,
          units: [
            { museId: seasonMuseId, entityMuseId: showMuseId, parentMuseId: null, kind: 'season', title: 'Season 1', airDate: '2008-01-20', numbering: { aired: { season: 1 } }, canonical: {}, status: 'active', revision: 1 },
            { museId: epMuseId, entityMuseId: showMuseId, parentMuseId: seasonMuseId, kind: 'episode', title: 'Pilot', airDate: '2008-01-20', numbering: { aired: { season: 1, episode: 1 } }, canonical: { overview: 'Pilot ep', runtime: 58, ids: { tvdb: 349232 } }, status: 'active', revision: 1 },
          ],
        }), { status: 200, headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as unknown as typeof fetch,
  });

  const bf = await backfillMetadata(db, undefined, agg, { maxReverifyBatches: 0, maxCacheBatches: 2, maxLiveBatches: 0, maxDirect: 0, reschedule: false });
  assert.equal(bf.cacheHydrated, 1);
  assert.equal(bf.remaining, 0, 'legacy series namespace & redirected TMDB ID must resolve cleanly with 0 remaining');

  const { rows: [wRow] } = await db.query<{ muse_id: string | null }>(`select muse_id from work where id = $1`, [workId]);
  assert.equal(wRow?.muse_id, showMuseId);

  const { rows: [oldExt] } = await db.query<{ status: string; redirect_to: string | null }>(
    `select status, redirect_to from external_id where provider = 'tmdb' and namespace = 'series' and value = '999'`,
  );
  assert.equal(oldExt?.status, 'redirected');
  assert.equal(oldExt?.redirect_to, '1396');

  // syncEpisodes via canonical MuseID units persists unit.muse_id with zero TMDB calls
  let tmdbCalled = false;
  const fakeTmdb = { get: async () => { tmdbCalled = true; return {}; } } as unknown as Tmdb;
  const src = await syncEpisodes(db, fakeTmdb, workId, { agg });
  assert.equal(src, 'tvdb');
  assert.equal(tmdbCalled, false);
  const { rows: unitRows } = await db.query<{ kind: string; muse_id: string | null }>(`select kind, muse_id from unit where work_id = $1 order by kind`, [workId]);
  assert.ok(unitRows.some((u) => u.kind === 'episode' && u.muse_id === epMuseId));

  // On TVDB 429, syncEpisodes MUST record independent TVDB cooldown and defer instead of falling back to TMDB!
  clearTvdbCooldown(db);
  const { id: work2 } = await upsertWork(db, {
    kind: 'series',
    title: 'Better Call Saul',
    year: 2015,
    aliases: [{ provider: 'tvdb', namespace: 'series', value: '273181' }, { provider: 'tmdb', namespace: 'tv', value: '60059' }],
    monitored: true,
  });
  await assert.rejects(
    () => syncEpisodes(db, fakeTmdb, work2, {
      tvdb: {
        episodes: async () => { throw Object.assign(new Error('TVDB rate limited'), { statusCode: 429, retryAfterSec: 300 }); },
      },
    }),
    (err: { statusCode?: number }) => err.statusCode === 429,
  );
  assert.equal(tmdbCalled, false, 'TVDB 429 must NEVER trigger TMDB season fallback storm');
  assert.ok(tvdbCooldownRemainingMs(db) > 0, 'independent TVDB cooldown recorded');
  clearTvdbCooldown(db);

  // TVDB-only work hydrated via applyMuseEntity (has work.muse_id, NO TMDB source_record) must NOT cause remaining > 0 loop!
  const tvdbOnlyMuseId = 'ms_s_01KCH8A2B3C4D5E6F7G8H9J0M1';
  const { id: tvdbOnlyWork } = await upsertWork(db, {
    kind: 'series',
    title: 'TVDB Only Show',
    year: 2020,
    aliases: [{ provider: 'tvdb', namespace: 'series', value: '777777' }],
    monitored: false,
  });
  await applyMuseEntity(db, tvdbOnlyWork, {
    museId: tvdbOnlyMuseId,
    kind: 'series',
    title: 'TVDB Only Show',
    year: 2020,
    status: 'active',
    mergedInto: null,
    revision: 1,
    canonical: {
      museId: tvdbOnlyMuseId,
      kind: 'series',
      title: 'TVDB Only Show',
      year: 2020,
      ids: { muse: tvdbOnlyMuseId, tvdb: 777777 },
      revision: 1,
    },
  }, { enqueueEpisodes: false });
  const bfCheck = await backfillMetadata(db, undefined, agg, { maxReverifyBatches: 0, maxCacheBatches: 1, maxLiveBatches: 0, maxDirect: 0, reschedule: false });
  // Only work2 (unhydrated Better Call Saul) remains, NOT tvdbOnlyWork!
  assert.equal(bfCheck.remaining, 1);
});

test('syncAlbumTracks uses single assembled /v1/music/album/:mbid endpoint instead of 2 raw MusicBrainz calls', { skip }, async () => {
  const rgMbid = '11111111-2222-3333-4444-555555555555';
  const recMbid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const { id: albumId } = await upsertWork(db, {
    kind: 'album',
    title: 'Discovery',
    year: 2001,
    aliases: [{ provider: 'musicbrainz', namespace: 'release_group', value: rgMbid }],
    monitored: true,
  });

  let rawMbCalls = 0;
  const fakeMb = {
    releaseGroup: async () => { rawMbCalls++; return {}; },
    releases: async () => { rawMbCalls++; return []; },
  } as unknown as MusicBrainz;

  const agg = aggregator('https://agg.test', {
    fetch: (async (input: string | URL | Request) => {
      if (String(input).includes(`/v1/music/album/${rgMbid}`)) {
        return new Response(JSON.stringify({
          mbid: rgMbid,
          title: 'Discovery',
          artistName: 'Daft Punk',
          firstReleaseDate: '2001-03-12',
          tracks: [{ disc: 1, position: 1, title: 'One More Time', lengthMs: 320000, recordingMbid: recMbid }],
        }), { status: 200, headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as unknown as typeof fetch,
  });

  await syncAlbumTracks(db, fakeMb, albumId, agg);
  assert.equal(rawMbCalls, 0, 'assembled aggregator album eliminates 2 raw MusicBrainz calls');
  const { rows } = await db.query<{ title: string }>(`select title from unit where work_id = $1 and kind = 'track'`, [albumId]);
  assert.deepEqual(rows.map((r) => r.title), ['One More Time']);

  // A second album (e.g., compilation) sharing the SAME recordingMbid must still get its own track unit!
  const compMbid = '22222222-3333-4444-5555-666666666666';
  const { id: compId } = await upsertWork(db, {
    kind: 'album',
    title: 'Musique Vol. 1',
    year: 2006,
    aliases: [{ provider: 'musicbrainz', namespace: 'release_group', value: compMbid }],
    monitored: true,
  });
  const aggComp = aggregator('https://agg.test', {
    fetch: (async (input: string | URL | Request) => {
      if (String(input).includes(`/v1/music/album/${compMbid}`)) {
        return new Response(JSON.stringify({
          mbid: compMbid,
          title: 'Musique Vol. 1',
          artistName: 'Daft Punk',
          firstReleaseDate: '2006-04-03',
          tracks: [{ disc: 1, position: 1, title: 'One More Time', lengthMs: 320000, recordingMbid: recMbid }],
        }), { status: 200, headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as unknown as typeof fetch,
  });
  await syncAlbumTracks(db, fakeMb, compId, aggComp);
  const { rows: compTracks } = await db.query<{ title: string }>(`select title from unit where work_id = $1 and kind = 'track'`, [compId]);
  assert.deepEqual(compTracks.map((r) => r.title), ['One More Time'], 'shared recordingMbid across albums must not skip tracks');

  // Aggregator 429 on /v1/music/album/:mbid must NOT fall through to raw MusicBrainz!
  const agg429 = aggregator('https://agg.test', {
    fetch: (async () => new Response(JSON.stringify({ error: 'MusicBrainz quota reached' }), {
      status: 429,
      headers: { [AGGREGATOR_HEADER]: '1', 'retry-after': '120', 'content-type': 'application/json' },
    })) as unknown as typeof fetch,
  });
  await assert.rejects(() => syncAlbumTracks(db, fakeMb, albumId, agg429), (err: { statusCode?: number }) => err.statusCode === 429);
  assert.equal(rawMbCalls, 0, '429 from aggregator must not fall back to raw MusicBrainz');
});

test('MUSE-119 P0/P1: guids casing normalization, muse://tv/, NFO XML builders, and Naming Studio {museId}', () => {
  const showMuseId = 'ms_s_01KCH8A2B3C4D5E6F7G8H9J0T1';
  const movieMuseId = 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0T2';
  const artistMuseId = 'ms_ar_01KCH8A2B3C4D5E6F7G8H9J0T3';

  // guids.ts: lowercase Crockford Base32 suffix normalizes to uppercase, and muse://tv/ maps to series
  assert.deepEqual(parseGuid(`muse://tv/${showMuseId.toLowerCase()}`, 'show'), {
    provider: 'muse',
    namespace: 'series',
    value: showMuseId,
  });
  const jfAliases = providerIdsToAliases({ Muse: movieMuseId.toLowerCase() }, 'Movie');
  assert.deepEqual(jfAliases, [{ provider: 'muse', namespace: 'movie', value: movieMuseId }]);

  // parseNfoContent: <museid> in both video and music NFOs
  const videoNfo = parseNfoContent(`<movie><title>Heat</title><museid>${movieMuseId.toLowerCase()}</museid></movie>`, 'movie');
  assert.ok(videoNfo.aliases.some((a) => a.provider === 'muse' && a.namespace === 'movie' && a.value === movieMuseId));
  const musicNfo = parseNfoContent(`<artist><name>Radiohead</name><museid>${artistMuseId.toLowerCase()}</museid></artist>`, 'music');
  assert.ok(musicNfo.aliases.some((a) => a.provider === 'muse' && a.namespace === 'artist' && a.value === artistMuseId));

  // Naming Studio {museId} formatting + empty tag stripping + Muse preset
  assert.ok(NAMING_PRESETS.muse, 'Muse 360 naming preset exists');
  assert.equal(
    formatName('{title} ({year}) {muse-{museId}}', { title: 'Heat', year: 1995, museId: movieMuseId }),
    `Heat (1995) {muse-${movieMuseId}}`,
  );
  assert.equal(
    formatName('{title} ({year}) {muse-{museId}} [museid-{museId}]', { title: 'Heat', year: 1995 }),
    'Heat (1995)',
    'empty {muse-} and [museid-] tags are stripped cleanly',
  );
  const prev = previewNaming(NAMING_PRESETS.muse.format);
  assert.ok(prev.movie.includes('{muse-ms_m_'));
  assert.ok(prev.episode.includes('{muse-ms_s_'));
  assert.ok(prev.album.includes('{muse-ms_ar_'));

  // NFO builders emit <uniqueid type="muse" default="true"> and escape XML safely
  const mXml = buildMovieNfo({ title: 'Tom & Jerry', year: 1999, museId: movieMuseId, tmdbId: 550, imdbId: 'tt0137523', certification: 'R', genres: ['Drama'] });
  assert.ok(mXml.includes('<title>Tom &amp; Jerry</title>'));
  assert.ok(mXml.includes(`<uniqueid type="muse" default="true">${movieMuseId}</uniqueid>`));
  assert.ok(mXml.includes('<uniqueid type="tmdb">550</uniqueid>'));

  const sXml = buildShowNfo({ title: 'Severance', year: 2022, museId: showMuseId, tvdbId: 371980, tmdbId: 95396 });
  assert.ok(sXml.includes(`<uniqueid type="muse" default="true">${showMuseId}</uniqueid>`));
  assert.ok(sXml.includes('<tvdbid>371980</tvdbid>'));

  const eXml = buildEpisodeNfo({ title: 'Good News About Hell', season: 1, episode: 1, museId: 'ms_e_01KCH8A2B3C4D5E6F7G8H9J0T4', tvdbId: 99999 });
  assert.ok(eXml.includes('<episodedetails>'));
  assert.ok(eXml.includes('<uniqueid type="muse" default="true">ms_e_01KCH8A2B3C4D5E6F7G8H9J0T4</uniqueid>'));

  const arXml = buildArtistNfo({ name: 'Radiohead', museId: artistMuseId, musicbrainzArtistId: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' });
  assert.ok(arXml.includes(`<uniqueid type="muse" default="true">${artistMuseId}</uniqueid>`));
  assert.ok(arXml.includes('<musicbrainzartistid>a74b1b7f-71a5-4011-9441-d0b5e4122711</musicbrainzartistid>'));

  const alXml = buildAlbumNfo({ title: 'In Rainbows', artist: 'Radiohead', year: 2007, museId: 'ms_al_01KCH8A2B3C4D5E6F7G8H9J0T5', musicbrainzReleaseGroupId: '6e335887-60ba-38f0-95af-fae7774336bf' });
  assert.ok(alXml.includes('<uniqueid type="muse" default="true">ms_al_01KCH8A2B3C4D5E6F7G8H9J0T5</uniqueid>'));
});

test('MUSE-119 P0 #1-#6 + P1 #8-#9: stranded MuseID hydration, addToLibrary, match clear, zero-quota link, upsertUnit hygiene, TVDB cooldown isolation, tmdbCompat, and .nfo write', { skip }, async () => {
  // P0 #1: Stranded MuseID import (work.muse_id set from folder tag, NO source_record yet) MUST be hydrated by backfillMetadata!
  const strandedMuseId = 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0P1';
  const { id: strandedId } = await upsertWork(db, {
    kind: 'movie',
    title: 'Stranded Folder Movie',
    year: 1995,
    aliases: [{ provider: 'muse', namespace: 'movie', value: strandedMuseId }],
    monitored: true,
  });

  // P0 #4: Existing hydrated library movie + artist with muse_id = null for zero-quota linkLibraryMuseIds
  const existingMovieMuseId = 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0P2';
  const existingArtistMuseId = 'ms_ar_01KCH8A2B3C4D5E6F7G8H9J0P3';
  const { id: existingMovieId } = await upsertWork(db, {
    kind: 'movie',
    title: 'Already Hydrated Movie',
    year: 2010,
    aliases: [{ provider: 'tmdb', namespace: 'movie', value: '27205' }],
    monitored: true,
  });
  await db.query(
    `insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '27205', '{"id":27205,"title":"Inception"}'::jsonb) on conflict do nothing`,
  );
  const artistMbid = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
  const { id: existingArtistId } = await upsertWork(db, {
    kind: 'artist',
    title: 'Radiohead',
    aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: artistMbid }],
    monitored: true,
  });

  const agg = aggregator('https://agg.test', {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      if (u.endsWith('/v1/muse/resolve')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { items?: { provider: string; namespace?: string; value: string }[]; cacheOnly?: boolean };
        const items: Record<string, unknown> = {};
        for (const it of body.items ?? []) {
          const key = it.provider === 'muse' ? `muse:${it.value}` : `${it.provider}:${it.namespace}:${it.value}`;
          if (it.value === strandedMuseId) {
            items[key] = {
              museId: strandedMuseId,
              kind: 'movie',
              title: 'Heat',
              year: 1995,
              status: 'active',
              mergedInto: null,
              revision: 1,
              canonical: {
                museId: strandedMuseId,
                kind: 'movie',
                title: 'Heat',
                year: 1995,
                releaseDate: '1995-12-15',
                overview: 'Master criminal vs detective',
                posterPath: '/heat.jpg',
                certification: 'R',
                originalLanguage: 'en',
                collection: { id: 9001, name: 'Crime Classics' },
                compiler: 2,
                credits: { cast: [{ name: 'Al Pacino', tmdbId: 1158, character: 'Hanna' }], directors: ['Michael Mann'], writers: [] },
                production: { budget: 60000000 },
                ids: { muse: strandedMuseId, tmdb: 949, imdb: 'tt0113277' },
                revision: 1,
              },
            };
          } else if (it.provider === 'tmdb' && it.value === '27205') {
            items[key] = {
              museId: existingMovieMuseId,
              kind: 'movie',
              title: 'Inception',
              year: 2010,
              status: 'active',
              mergedInto: null,
              revision: 1,
              canonical: {
                museId: existingMovieMuseId,
                kind: 'movie',
                title: 'Inception',
                year: 2010,
                ids: { muse: existingMovieMuseId, tmdb: 27205, imdb: 'tt1375666' },
                revision: 1,
              },
            };
          } else if (it.provider === 'musicbrainz' && it.value === artistMbid) {
            items[key] = {
              museId: existingArtistMuseId,
              kind: 'artist',
              title: 'Radiohead',
              year: 1985,
              status: 'active',
              mergedInto: null,
              revision: 1,
              canonical: {
                museId: existingArtistMuseId,
                kind: 'artist',
                title: 'Radiohead',
                year: 1985,
                ids: { muse: existingArtistMuseId, musicbrainz: artistMbid },
                revision: 1,
              },
            };
          } else if (it.provider === 'tmdb' && it.value === '603') {
            items[key] = {
              museId: 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0P4',
              kind: 'movie',
              title: 'The Matrix',
              year: 1999,
              status: 'active',
              mergedInto: null,
              revision: 1,
              canonical: {
                museId: 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0P4',
                kind: 'movie',
                title: 'The Matrix',
                year: 1999,
                releaseDate: '1999-03-31',
                certification: 'R',
                ids: { muse: 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0P4', tmdb: 603, imdb: 'tt0133093' },
                revision: 1,
              },
            };
          }
        }
        return new Response(JSON.stringify({ requested: body.items?.length ?? 0, hydrated: Object.keys(items).length, cacheHits: Object.keys(items).length, items }), {
          status: 200,
          headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as unknown as typeof fetch,
  });

  // Backfill hydrates the stranded MuseID movie AND runs zero-quota MuseID linkage for existing works!
  const bf = await backfillMetadata(db, undefined, agg, { maxReverifyBatches: 0, maxCacheBatches: 2, maxLiveBatches: 0, maxDirect: 0, cachePauseMs: 0, reschedule: false });
  assert.ok(bf.cacheHydrated >= 1, 'stranded MuseID import was hydrated');
  assert.ok(bf.museLinked >= 2, 'zero-quota MuseID linkage linked existing movie + artist');

  // Verify P0 #6: applyMuseEntity populated tmdbCompat with release_dates (certification), original_language, belongs_to_collection
  const { rows: [heatSr] } = await db.query<{ payload: Record<string, unknown> }>(
    `select payload from source_record where provider = 'tmdb' and namespace = 'movie' and value = '949'`,
  );
  assert.equal(certification(heatSr!.payload), 'R');
  assert.equal(heatSr!.payload.original_language, 'en');
  assert.deepEqual((heatSr!.payload.belongs_to_collection as { name?: string })?.name, 'Crime Classics');
  // MuseID's credits sit under `muse`, never in TMDB's `credits` slot (whose cast the title page links by person ID).
  assert.equal(heatSr!.payload.credits, undefined);
  assert.deepEqual((heatSr!.payload.muse as { credits?: { cast: unknown[] } }).credits?.cast, [{ name: 'Al Pacino', tmdbId: 1158, character: 'Hanna' }]);
  assert.deepEqual((heatSr!.payload.muse as { production?: unknown }).production, { budget: 60000000 });

  // Verify P0 #4: linkLibraryMuseIds linked both movie and artist, and museIdCoverageStats reflects it
  const { rows: linkedCheck } = await db.query<{ id: string; muse_id: string | null }>(
    `select id, muse_id from work where id = any ($1::uuid[])`,
    [[existingMovieId, existingArtistId]],
  );
  assert.equal(linkedCheck.find((r) => r.id === existingMovieId)?.muse_id, existingMovieMuseId);
  assert.equal(linkedCheck.find((r) => r.id === existingArtistId)?.muse_id, existingArtistMuseId);
  const stats = await museIdCoverageStats(db);
  assert.ok(stats.movies.linked >= 2);
  assert.ok(stats.artists.linked >= 1);

  // Verify P0 #2: addToLibrary persists work.muse_id + external_id('muse')
  const fakeTmdb = { movie: async () => ({ id: 603, title: 'The Matrix', release_date: '1999-03-31' }) } as unknown as Tmdb;
  const added = await addToLibrary(db, fakeTmdb, 'movie', 603, { agg, search: false });
  assert.equal(added.museId, 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0P4');

  // Verify P1 #9: libraryLookup (ms_* & muse-*), librarySearch (pasted ms_*), libraryIndex (museId)
  const looked = await libraryLookup(db, [strandedMuseId.toLowerCase(), `muse-${existingMovieMuseId}`]);
  assert.equal(looked[strandedMuseId.toLowerCase()]?.id, strandedId);
  assert.equal(looked[`muse-${existingMovieMuseId}`]?.id, existingMovieId);
  const searched = await librarySearch(db, strandedMuseId, 5);
  assert.equal(searched[0]?.id, strandedId);
  const idx = await libraryIndex(db);
  assert.ok(idx.some((x) => x.id === strandedId && x.museId === strandedMuseId));

  // Verify P0 #5: upsertUnit never pollutes provider='tvdb' with ms_se_*/ms_e_* & guards bySeason.size === 0
  const showMuse = 'ms_s_01KCH8A2B3C4D5E6F7G8H9J0P5';
  const seMuse = 'ms_se_01KCH8A2B3C4D5E6F7G8H9J0P6';
  const epMuseNoTvdb = 'ms_e_01KCH8A2B3C4D5E6F7G8H9J0P7';
  const { id: showId } = await upsertWork(db, {
    kind: 'series',
    title: 'Muse Only Show',
    year: 2024,
    aliases: [{ provider: 'muse', namespace: 'series', value: showMuse }],
    monitored: true,
  });
  let unitsMode: 'valid' | 'missing-aired' = 'valid';
  const showAgg = aggregator('https://agg.test', {
    fetch: (async (input: string | URL | Request) => {
      if (String(input).includes(`/v1/muse/${showMuse}/units`)) {
        const units = unitsMode === 'valid'
          ? [
              { museId: seMuse, entityMuseId: showMuse, parentMuseId: null, kind: 'season', title: 'Season 1', airDate: '2024-01-01', numbering: { aired: { season: 1 } }, canonical: { posterPath: '/s1.jpg', overview: 'First season' }, status: 'active', revision: 1 },
              { museId: epMuseNoTvdb, entityMuseId: showMuse, parentMuseId: seMuse, kind: 'episode', title: 'Episode One', airDate: '2024-01-01', numbering: { aired: { season: 1, episode: 1 } }, canonical: { overview: 'Opening' }, status: 'active', revision: 1 },
            ]
          : [
              // Missing numbering.aired -> bySeason.size === 0 MUST NOT orphan existing episodes!
              { museId: epMuseNoTvdb, entityMuseId: showMuse, parentMuseId: seMuse, kind: 'episode', title: 'Episode One', airDate: '2024-01-01', numbering: {}, canonical: {}, status: 'active', revision: 1 },
            ];
        return new Response(JSON.stringify({ museId: showMuse, kind: 'series', count: units.length, units }), {
          status: 200,
          headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as unknown as typeof fetch,
  });

  await syncEpisodes(db, undefined, showId, { agg: showAgg });
  const { rows: badTvdb } = await db.query<{ value: string }>(`select value from external_id where provider = 'tvdb' and value like 'ms_%'`);
  assert.equal(badTvdb.length, 0, 'never writes MuseIDs under provider = tvdb');
  const { rows: [seasonRow] } = await db.query<{ poster: string | null; overview: string | null }>(
    `select metadata->>'poster' as poster, metadata->>'overview' as overview from unit where work_id = $1 and kind = 'season'`,
    [showId],
  );
  assert.equal(seasonRow?.poster, '/s1.jpg');
  assert.equal(seasonRow?.overview, 'First season');

  // Re-sync with missing numbering.aired: existing episodes must remain active (NOT orphaned!)
  unitsMode = 'missing-aired';
  await syncEpisodes(db, undefined, showId, { agg: showAgg, force: true });
  const { rows: [activeEp] } = await db.query<{ status: string }>(`select status from unit where work_id = $1 and kind = 'episode'`, [showId]);
  assert.equal(activeEp?.status, 'active', 'missing numbering.aired must not mass-orphan episodes');

  // Verify P0 #5 (jobs.ts): TVDB cooldown on sync-episodes must NOT poison TMDB metadataCooldownRemainingMs!
  clearMetadataCooldown(db);
  clearTvdbCooldown(db);
  await enqueue(db, 'sync-episodes', { workId: showId });
  await runOne(db, {
    'sync-episodes': async () => {
      throw Object.assign(new Error('TVDB episode lookup is temporarily rate limited'), { statusCode: 429, provider: 'tvdb', retryAfterSec: 180 });
    },
  });
  assert.ok(tvdbCooldownRemainingMs(db) > 0, 'TVDB cooldown recorded');
  assert.equal(metadataCooldownRemainingMs(db), 0, 'TMDB metadata cooldown MUST stay 0 on TVDB 429');
  clearTvdbCooldown(db);

  // Verify P0 #3: POST /api/works/:id/match clears stale work.muse_id and external_id('muse')
  const app = buildApp({ db, aggregator: agg });
  const matchRes = await app.inject({
    method: 'POST',
    url: `/api/works/${strandedId}/match`,
    payload: { type: 'movie', tmdbId: 551 },
  });
  assert.equal(matchRes.statusCode, 202);
  const { rows: [afterMatch] } = await db.query<{ muse_id: string | null }>(`select muse_id from work where id = $1`, [strandedId]);
  assert.equal(afterMatch?.muse_id, null, 're-matching by new TMDB ID clears stale work.muse_id');
  const { rows: staleMuseExt } = await db.query(`select 1 from external_id where work_id = $1 and provider = 'muse'`, [strandedId]);
  assert.equal(staleMuseExt.length, 0, 're-matching clears stale muse external_id');

  // Verify admin MuseID stats endpoint + writeWorkNfoSidecars atomic write
  const statsRes = await app.inject({ method: 'GET', url: '/api/system/muse-id/stats' });
  assert.equal(statsRes.statusCode, 200);
  const statsBody = statsRes.json() as { movies: { linked: number } };
  assert.ok(statsBody.movies.linked >= 1);

  const dir = await mkdtemp(join(tmpdir(), 'muse-nfo-'));
  try {
    await db.query(`update work set path = $2 where id = $1`, [existingMovieId, dir]);
    const nfoRes = await writeWorkNfoSidecars(db, existingMovieId);
    assert.equal(nfoRes.written.length, 1);
    const writtenXml = await readFile(join(dir, 'movie.nfo'), 'utf8');
    assert.ok(writtenXml.includes(`<uniqueid type="muse" default="true">${existingMovieMuseId}</uniqueid>`));
    assert.ok(writtenXml.includes('<tmdbid>27205</tmdbid>'));

    // readMediaTags inspects tags.muse / tags.museid
    const mediaFile = join(dir, 'movie.mkv');
    await writeFile(mediaFile, '');
    const tags = await readMediaTags(mediaFile, 'movie', async () => ({ museid: existingMovieMuseId.toLowerCase(), title: 'Inception' }));
    assert.ok(tags?.aliases.some((a) => a.provider === 'muse' && a.value === existingMovieMuseId));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await app.close();

  // linkLibraryMuseIds direct call returns clean coverage summary
  const linkAgain = await linkLibraryMuseIds(db, agg, { maxBatches: 1, pauseMs: 0 });
  assert.equal(typeof linkAgain.remaining, 'number');
});

test('MUSE-121: cursor-paginated work linking, multi-ID fallback, batch episode linking & background sweep', { skip }, async () => {
  const showMuseId = 'ms_s_01KCH8A2B3C4D5E6F7G8H9J1Z1';
  const movieMuseId = 'ms_m_01KCH8A2B3C4D5E6F7G8H9J1Z2';
  const ep1MuseId = 'ms_e_01KCH8A2B3C4D5E6F7G8H9J1Z3';
  const ep2MuseId = 'ms_e_01KCH8A2B3C4D5E6F7G8H9J1Z4';
  const albumHitMuseId = 'ms_al_01KCH8A2B3C4D5E6F7G8H9J1Z5';

  // Create 15 albums so a small pageSize (5) must resume across multiple ticks via `afterId` to reach the cached album hit.
  const albumIds: { id: string; mbid: string }[] = [];
  for (let i = 0; i < 15; i++) {
    const mbid = `00000000-0000-4000-8000-${String(100000000000 + i)}`;
    const { id } = await upsertWork(db, {
      kind: 'album',
      title: `Paged Album ${i}`,
      year: 2024,
      aliases: [{ provider: 'musicbrainz', namespace: 'release_group', value: mbid }],
      monitored: false,
    });
    albumIds.push({ id, mbid });
  }
  // Pick the lexicographically largest album UUID so it sits strictly past the first full page of uncached albums.
  albumIds.sort((a, b) => a.id.localeCompare(b.id));
  const lastAlbum = albumIds.at(-1)!;

  // Create a movie & a show where the show's primary TMDB ID misses but its fallback TVDB ID hits!
  const { id: mvId } = await upsertWork(db, {
    kind: 'movie',
    title: 'Cursor Movie',
    year: 2021,
    aliases: [{ provider: 'tmdb', namespace: 'movie', value: '991234' }],
    monitored: false,
  });
  const { id: tvId } = await upsertWork(db, {
    kind: 'series',
    title: 'Fallback TVDB Show',
    year: 2022,
    aliases: [
      { provider: 'tmdb', namespace: 'tv', value: '9999991' },
      { provider: 'tvdb', namespace: 'series', value: '888123' },
    ],
    monitored: false,
  });
  // Ep 1 has NO aired numbering so linking strictly proves TVDB episode ID matching (with status='current').
  // Ep 2 has aired numbering only so linking proves aired S/E fallback without duplicating Ep 1's MuseID.
  const { rows: [ep1] } = await db.query<{ id: string }>(
    `insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Ep 1', '{}'::jsonb) returning id`,
    [tvId],
  );
  await db.query(
    `insert into external_id (provider, namespace, value, unit_id, status) values ('tvdb', 'episode', '771101', $1, 'current')`,
    [ep1!.id],
  );
  const { rows: [ep2] } = await db.query<{ id: string }>(
    `insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Ep 2', '{"aired":{"season":1,"episode":2}}'::jsonb) returning id`,
    [tvId],
  );

  const mockAgg = aggregator('https://agg.test', {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/muse/resolve')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { items: { provider: string; namespace?: string; value: string }[]; cacheOnly?: boolean };
        assert.equal(body.cacheOnly, true);
        const items: Record<string, unknown> = {};
        for (const it of body.items) {
          const k = `${it.provider}:${it.namespace}:${it.value}`;
          if (k === 'tmdb:movie:991234') {
            items[k] = {
              museId: movieMuseId,
              kind: 'movie',
              title: 'Cursor Movie',
              year: 2021,
              status: 'active',
              mergedInto: null,
              revision: 1,
              canonical: { museId: movieMuseId, kind: 'movie', title: 'Cursor Movie', year: 2021, ids: { muse: movieMuseId, tmdb: 991234 }, revision: 1 },
            };
          } else if (k === 'tvdb:series:888123') {
            items[k] = {
              museId: showMuseId,
              kind: 'series',
              title: 'Fallback TVDB Show',
              year: 2022,
              status: 'active',
              mergedInto: null,
              revision: 1,
              canonical: { museId: showMuseId, kind: 'series', title: 'Fallback TVDB Show', year: 2022, ids: { muse: showMuseId, tvdb: 888123 }, revision: 1 },
            };
          } else if (k === `musicbrainz:release_group:${lastAlbum.mbid}`) {
            items[k] = {
              museId: albumHitMuseId,
              kind: 'album',
              title: 'Last Paged Album',
              year: 2024,
              status: 'active',
              mergedInto: null,
              revision: 1,
              canonical: { museId: albumHitMuseId, kind: 'album', title: 'Last Paged Album', year: 2024, ids: { muse: albumHitMuseId, musicbrainz: lastAlbum.mbid }, revision: 1 },
            };
          } else {
            items[k] = null;
          }
        }
        return new Response(JSON.stringify({ requested: body.items.length, hydrated: Object.values(items).filter(Boolean).length, cacheHits: Object.values(items).filter(Boolean).length, items }), {
          status: 200,
          headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/v1/muse/units/batch')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { museIds: string[]; kind?: string };
        const items: Record<string, unknown[]> = {};
        for (const id of body.museIds) {
          items[id] = id === showMuseId
            ? [
                { museId: ep1MuseId, parentMuseId: null, kind: 'episode', title: 'Ep 1', airDate: null, season: 1, episode: 1, disc: null, track: null, tvdbId: 771101, tmdbId: null },
                { museId: ep2MuseId, parentMuseId: null, kind: 'episode', title: 'Ep 2', airDate: null, season: 1, episode: 2, disc: null, track: null, tvdbId: null, tmdbId: null },
              ]
            : [];
        }
        return new Response(JSON.stringify({ requested: body.museIds.length, matchedEntities: 1, items }), {
          status: 200,
          headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as unknown as typeof fetch,
  });

  // Run persisted tick loop with small pageSize=5, workBatches=1 so multi-tick afterId resumption is exercised across albums!
  let tick = await runMuseIdLinkTick(db, mockAgg, { reset: true, workBatches: 1, pageSize: 5, episodeBatches: 2, pauseMs: 0 });
  assert.ok(tick.state?.running, 'initial bounded tick leaves sweep running for continuation');
  const sweepId = tick.state!.sweepId;
  for (let guard = 0; guard < 30 && tick.state?.running; guard++) {
    tick = await runMuseIdLinkTick(db, mockAgg, { resumeOnly: true, expectedSweepId: sweepId, workBatches: 1, pageSize: 5, episodeBatches: 2, pauseMs: 0 });
  }
  assert.equal(tick.state?.running, false);
  assert.equal(tick.state?.status, 'done');
  assert.equal(tick.state?.phase, 'done');

  // Stale continuation job with resumeOnly=true must be a no-op once sweep is done!
  const staleRes = await runMuseIdLinkTick(db, mockAgg, { resumeOnly: true, expectedSweepId: sweepId, workBatches: 1, pauseMs: 0 });
  assert.equal(staleRes.skipped, true, 'resumeOnly leaves completed sweep untouched');

  const { rows: [mvRow] } = await db.query<{ muse_id: string | null }>(`select muse_id from work where id = $1`, [mvId]);
  const { rows: [tvRow] } = await db.query<{ muse_id: string | null }>(`select muse_id from work where id = $1`, [tvId]);
  const { rows: [alRow] } = await db.query<{ muse_id: string | null }>(`select muse_id from work where id = $1`, [lastAlbum.id]);
  const { rows: epRows } = await db.query<{ id: string; muse_id: string | null }>(`select id, muse_id from unit where id = any ($1::uuid[])`, [[ep1!.id, ep2!.id]]);
  assert.equal(mvRow?.muse_id, movieMuseId, 'movie linked despite newer uncached albums');
  assert.equal(tvRow?.muse_id, showMuseId, 'series linked via fallback TVDB ID when TMDB ID missed');
  assert.equal(alRow?.muse_id, albumHitMuseId, 'last album past first full uncached page reached via afterId cursor');
  assert.equal(epRows.find((e) => e.id === ep1!.id)?.muse_id, ep1MuseId, 'episode 1 strictly linked via current TVDB episode ID');
  assert.equal(epRows.find((e) => e.id === ep2!.id)?.muse_id, ep2MuseId, 'episode 2 linked via aired season/episode');

  // Verify linkEpisodeMuseIds reports done with 0 remaining for this series.
  const epAgain = await linkEpisodeMuseIds(db, mockAgg, { maxBatches: 1, pauseMs: 0 });
  assert.equal(epAgain.episodesLinked, 0);
});

test('backfill remembers unmatchable works in Postgres and backs off live lookups across restarts', { skip }, async () => {
  const { id: workId } = await upsertWork(db, {
    kind: 'movie',
    title: 'Nowhere To Be Found',
    year: 2001,
    aliases: [{ provider: 'tmdb', namespace: 'movie', value: '4040404' }],
    monitored: true,
  });
  let liveCalls = 0;
  const agg = () => aggregator('https://agg.test', {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      if (body && !body.includes('"cacheOnly":true')) liveCalls++;
      if (String(input).endsWith('/v1/muse/resolve')) {
        return new Response(JSON.stringify({ requested: 1, hydrated: 0, cacheHits: 0, items: {} }), { status: 200, headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' } });
      }
      if (String(input).endsWith('/v1/titles/batch')) {
        return new Response(JSON.stringify({ requested: 1, hydrated: 0, cacheHits: 0, items: [] }), { status: 200, headers: { [AGGREGATOR_HEADER]: '1', 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as unknown as typeof fetch,
  });
  const opts = { maxReverifyBatches: 0, maxCacheBatches: 0, maxLiveBatches: 2, maxDirect: 5, cachePauseMs: 0, livePauseMs: 0, reschedule: false };

  await backfillMetadata(db, undefined, agg(), opts);
  assert.ok(liveCalls > 0, 'the first run tries the work live');
  const { rows: [b1] } = await db.query<{ fail_count: number; wait: number }>(
    `select fail_count, extract(epoch from retry_after - now())::float8 as wait from work_hydrate_backoff where work_id = $1`, [workId]);
  assert.equal(b1?.fail_count, 1);
  assert.ok(b1!.wait > 3000 && b1!.wait <= 3600, `first retry in ~1h, got ${b1!.wait}s`);

  // A new pool has no in-memory cooldown (as after a restart): the Postgres backoff alone must keep it from asking.
  const fresh = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const before = liveCalls;
    await backfillMetadata(fresh, undefined, agg(), opts);
    assert.equal(liveCalls, before, 'no live lookups while backing off');

    // Once due, the next failure waits 6 hours.
    await db.query(`update work_hydrate_backoff set retry_after = now() - interval '1 second' where work_id = $1`, [workId]);
    const fresh2 = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
    try {
      await backfillMetadata(fresh2, undefined, agg(), opts);
    } finally {
      await fresh2.end();
    }
    const { rows: [b2] } = await db.query<{ fail_count: number; wait: number }>(
      `select fail_count, extract(epoch from retry_after - now())::float8 as wait from work_hydrate_backoff where work_id = $1`, [workId]);
    assert.equal(b2?.fail_count, 2);
    assert.ok(b2!.wait > 5 * 3600, `second retry in ~6h, got ${b2!.wait}s`);
  } finally {
    await fresh.end();
  }
  // Matched later by any other path (here: its TMDB record appears): the next backfill drops the backoff.
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '4040404', '{}') on conflict do nothing`);
  await backfillMetadata(db, undefined, agg(), opts);
  assert.equal((await db.query(`select 1 from work_hydrate_backoff where work_id = $1`, [workId])).rowCount, 0);
  await db.query(`delete from work where id = $1`, [workId]);
});
