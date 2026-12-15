import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { aggregator, AGGREGATOR_HEADER } from '@muse/cache';
import { parseGuid, providerIdsToAliases } from '@muse/mediaserver';
import type { MusicBrainz, Tmdb } from '@muse/metadata';
import pg from 'pg';
import { clearTvdbCooldown, tvdbCooldownRemainingMs } from '../src/jobs.ts';
import { applyMuseEntity, backfillMetadata, syncEpisodes, upsertWork } from '../src/library.ts';
import { extractEmbeddedIds, matchVideoItem, parseNfoContent } from '../src/library-import.ts';
import { migrate } from '../src/migrate.ts';
import { syncAlbumTracks } from '../src/music.ts';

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
