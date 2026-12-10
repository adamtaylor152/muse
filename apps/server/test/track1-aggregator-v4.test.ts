// Track 1: Aggregator v4 integration — ClearLogos & Fanart artwork, Anime watch-order & library crosswalk,
// exact Digital/Blu-ray street dates + acquire availability, Artist concerts & tour radar, and 1-call batch hydration.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { AGGREGATOR_HEADER } from '@muse/cache';
import type pg from 'pg';
import { availableFrom, mergeReleaseDates } from '../src/acquire.ts';
import { buildApp } from '../src/app.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let images: string;

before(async () => {
  images = await mkdtemp(join(tmpdir(), 'muse-t1-img-'));
  if (url) ({ db, drop } = await testDb('track1_agg_v4'));
});
after(async () => {
  await rm(images, { recursive: true, force: true });
  if (url) await drop();
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
const aggJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
  });

test('mergeReleaseDates feeds exact aggregator Digital/Blu-ray dates into availableFrom()', () => {
  const day = 86_400_000;
  const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString().slice(0, 10);
  // Movie hit theaters 10 days ago — without digital date, availableFrom falls back to +90d heuristic.
  const theatricalOnly = { release_date: iso(-10) };
  assert.ok(availableFrom(theatricalOnly, 'released', 0)!.getTime() > Date.now() + 60 * day);

  // With exact aggregator Digital date 2 days ago, movie is immediately available!
  const enriched = mergeReleaseDates(theatricalOnly, {
    premiere: null,
    theatrical: iso(-10),
    digital: iso(-2),
    physical: iso(30),
    tv: null,
  });
  assert.ok(availableFrom(enriched, 'released', 0)!.getTime() <= Date.now());

  // With exact aggregator Digital date 25 days from now and 14 days early, still waiting.
  const futureEnriched = mergeReleaseDates(theatricalOnly, {
    premiere: null,
    theatrical: iso(-10),
    digital: iso(25),
    physical: iso(45),
    tv: null,
  });
  assert.ok(availableFrom(futureEnriched, 'released', 14)!.getTime() > Date.now());
});

test('ClearLogo artwork, Fanart.tv & AniList image proxy, Anime watch-order crosswalk, Street Dates, Concerts & Batch endpoints work end-to-end', { skip }, async () => {
  const hits: string[] = [];
  const ARTIST_MBID = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
  const ALBUM_MBID = 'b1392450-e666-3926-a536-22c65f834433';

  // Seed one anime TV show and one music artist into the local library to verify ownership annotation & concert radar.
  const { rows: [animeWork] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at, monitored, status) values ('series', 'Attack on Titan: Final Season', 2020, now(), true, 'active') returning id`,
  );
  await db.query(
    `insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'tv', '1429', $1)`,
    [animeWork!.id],
  );
  await db.query(
    `insert into file (work_id, path, size, facts) values ($1, '/tv/aot/s04e01.mkv', 1000000, '{}')`,
    [animeWork!.id],
  );

  const { rows: [artistWork] } = await db.query<{ id: string }>(
    `insert into work (kind, title, added_at, monitored, status, metadata) values ('artist', 'Radiohead', now(), true, 'active', '{}') returning id`,
  );
  await db.query(
    `insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'artist', $1, $2)`,
    [ARTIST_MBID, artistWork!.id],
  );

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    hits.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);

    if (u.pathname === '/v1/img') {
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png', [AGGREGATOR_HEADER]: '1' } });
    }
    if (u.pathname === '/v1/artwork/movie/693134') {
      return aggJson({
        kind: 'movie',
        id: '693134',
        source: 'fanart',
        clearLogo: 'https://assets.fanart.tv/fanart/movies/693134/hdmovielogo/dune2.png',
        clearArt: null,
        banner: null,
        thumb: null,
        backdrop: 'https://assets.fanart.tv/fanart/movies/693134/moviebackground/dune2.jpg',
        discArt: null,
        posters: [],
      });
    }
    if (u.pathname === `/v1/artwork/artist/${ARTIST_MBID}`) {
      return aggJson({
        kind: 'artist',
        id: ARTIST_MBID,
        source: 'fanart',
        clearLogo: 'https://assets.fanart.tv/fanart/music/radiohead/hdmusiclogo/rh.png',
        clearArt: null,
        banner: null,
        thumb: 'https://assets.fanart.tv/fanart/music/radiohead/artistthumb/rh.jpg',
        backdrop: 'https://assets.fanart.tv/fanart/music/radiohead/artistbackground/rh-16x9.jpg',
        discArt: null,
        posters: [],
      });
    }
    if (u.pathname === '/v1/anime/relations/tmdb/1429') {
      return aggJson({
        anilistId: 16498,
        malId: 16498,
        title: 'Attack on Titan',
        nativeTitle: '進撃の巨人',
        format: 'TV',
        status: 'FINISHED',
        episodes: 25,
        durationMin: 24,
        season: 'SPRING',
        seasonYear: 2013,
        score: 85,
        popularity: 800000,
        studios: ['Wit Studio'],
        bannerImage: null,
        coverImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/aot.jpg',
        nextAiringEpisode: { episode: 12, airingAt: Math.floor(Date.now() / 1000) + 180000, timeUntilAiring: 180000 },
        watchOrder: [
          {
            relationType: 'SEQUEL',
            anilistId: 110277,
            malId: 40028,
            title: 'Attack on Titan Final Season',
            format: 'TV',
            status: 'FINISHED',
            year: 2020,
            episodes: 16,
            coverImage: 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/aot4.jpg',
          },
        ],
      });
    }
    if (u.pathname === '/v1/anime/map/anilist/110277') {
      return aggJson({ matches: [{ anilist: 110277, tmdb: 1429, type: 'TV' }] });
    }
    if (u.pathname === '/v1/releases/dates/693134') {
      return aggJson({
        tmdbId: 693134,
        region: u.searchParams.get('region') ?? 'US',
        premiere: '2024-02-06',
        theatrical: '2024-03-01',
        digital: '2024-04-16',
        physical: '2024-05-14',
        tv: null,
        bestAvailableDate: '2024-04-16',
        releasedDigitally: true,
        certification: 'PG-13',
        streamingProviders: [{ id: 1899, name: 'Max', logoPath: '/max.jpg' }],
      });
    }
    if (u.pathname === `/v1/music/artist/${ARTIST_MBID}`) {
      return aggJson({
        mbid: ARTIST_MBID,
        name: 'Radiohead',
        type: 'Group',
        country: 'GB',
        genres: ['Alternative Rock'],
        overview: 'English rock band.',
        image: null,
        backdrop: null,
        releaseGroups: [{ mbid: ALBUM_MBID, title: 'OK Computer', primaryType: 'Album', secondaryTypes: [], firstReleaseDate: '1997-05-21' }],
        topTracks: [],
        similar: [],
      });
    }
    if (u.pathname === `/v1/music/artist/${ARTIST_MBID}/events`) {
      return aggJson({
        artistMbid: ARTIST_MBID,
        upcomingCount: 2,
        upcoming: [
          {
            mbid: '11111111-1111-1111-1111-111111111111',
            name: 'Radiohead at O2 Arena',
            type: 'Concert',
            date: '2027-06-15',
            endDate: '2027-06-15',
            time: '20:00',
            cancelled: false,
            venue: 'The O2',
            address: 'Peninsula Square',
            city: 'London',
            coordinates: null,
            upcoming: true,
          },
          {
            mbid: '22222222-2222-2222-2222-222222222222',
            name: 'Cancelled Warmup',
            type: 'Concert',
            date: '2027-06-10',
            endDate: '2027-06-10',
            time: '19:00',
            cancelled: true,
            venue: 'Small Club',
            address: null,
            city: 'Oxford',
            coordinates: null,
            upcoming: true,
          },
        ],
        past: [],
      });
    }
    if (u.pathname === '/v1/popular') {
      return aggJson({ items: [{ kind: 'album', mbid: ALBUM_MBID, installs: 42 }] });
    }
    if (u.pathname === '/v1/music/batch') {
      return aggJson({
        requested: 1,
        items: {
          [`album:${ALBUM_MBID}`]: { title: 'OK Computer', artistName: 'Radiohead', coverUrl: `https://coverartarchive.org/release-group/${ALBUM_MBID}/front-500` },
        },
      });
    }
    if (u.pathname === '/v1/titles/batch') {
      return aggJson({ requested: 1, hydrated: 1, cacheHits: 1, items: { 'movie:693134': { id: 693134, title: 'Dune: Part Two' } } });
    }
    return aggJson({ message: `Route GET:${u.pathname} not found` }, 404);
  }) as typeof fetch;

  const app = buildApp({ db, aggregator: 'https://agg.test', fetch: fakeFetch, images });

  // 1. Image proxy allows Fanart.tv & AniList hosts
  const fanartImg = await app.inject({ url: '/api/img?u=' + encodeURIComponent('https://assets.fanart.tv/fanart/movies/693134/hdmovielogo/dune2.png') });
  assert.equal(fanartImg.statusCode, 200);
  assert.equal(fanartImg.headers['content-type'], 'image/png');
  const anilistImg = await app.inject({ url: '/api/img?u=' + encodeURIComponent('https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/aot.jpg') });
  assert.equal(anilistImg.statusCode, 200);

  // 2. Movie ClearLogo artwork (cached after first fetch)
  const art1 = (await app.inject({ url: '/api/artwork/movie/693134' })).json();
  const art2 = (await app.inject({ url: '/api/artwork/movie/693134' })).json();
  assert.equal(art1.clearLogo, 'https://assets.fanart.tv/fanart/movies/693134/hdmovielogo/dune2.png');
  assert.equal(art2.clearLogo, art1.clearLogo);
  assert.equal(hits.filter((h) => h.includes('/v1/artwork/movie/693134')).length, 1);

  // 3. Anime relations + TMDB crosswalk + local library status annotation
  const anime = (await app.inject({ url: '/api/anime/relations/tmdb/1429' })).json();
  assert.equal(anime.found, true);
  assert.equal(anime.score, 85);
  assert.deepEqual(anime.studios, ['Wit Studio']);
  assert.equal(anime.watchOrder.length, 1);
  assert.equal(anime.watchOrder[0].tmdbId, 1429);
  assert.equal(anime.watchOrder[0].inLibrary, true);
  assert.equal(anime.watchOrder[0].libraryStatus, 'available');

  // 4. Exact movie release dates & streaming chips
  const dates = (await app.inject({ url: '/api/releases/dates/693134?region=US' })).json();
  assert.equal(dates.theatrical, '2024-03-01');
  assert.equal(dates.digital, '2024-04-16');
  assert.equal(dates.physical, '2024-05-14');
  assert.equal(dates.streamingProviders[0].name, 'Max');

  // 5. Artist page folds in Fanart.tv ClearLogo, 16:9 backdrop, and HD portrait fallback
  const artist = (await app.inject({ url: `/api/music/artist/${ARTIST_MBID}` })).json();
  assert.equal(artist.clearLogo, 'https://assets.fanart.tv/fanart/music/radiohead/hdmusiclogo/rh.png');
  assert.equal(artist.backdrop, 'https://assets.fanart.tv/fanart/music/radiohead/artistbackground/rh-16x9.jpg');
  assert.equal(artist.image, 'https://assets.fanart.tv/fanart/music/radiohead/artistthumb/rh.jpg');

  // 6. Artist concerts & library tour radar (filters out cancelled shows)
  const artistEv = (await app.inject({ url: `/api/music/artist/${ARTIST_MBID}/events` })).json();
  assert.equal(artistEv.upcomingCount, 2);
  const concerts = (await app.inject({ url: '/api/music/concerts' })).json();
  assert.equal(concerts.artistsChecked, 1);
  assert.equal(concerts.shows.length, 1);
  assert.equal(concerts.shows[0].artistName, 'Radiohead');
  assert.equal(concerts.shows[0].venue, 'The O2');

  // 7. Popular music batch hydration & direct /api/aggregator/batch proxy
  const pop = (await app.inject({ url: '/api/popular/music?kind=album' })).json();
  assert.equal(pop.items.length, 1);
  assert.equal(pop.items[0].title, 'OK Computer');
  assert.equal(pop.items[0].artistName, 'Radiohead');

  const batchTitles = (await app.inject({
    method: 'POST',
    url: '/api/aggregator/batch',
    payload: { kind: 'titles', items: [{ kind: 'movie', id: 693134 }] },
  })).json();
  assert.equal(batchTitles.hydrated, 1);
  assert.equal(batchTitles.items['movie:693134'].title, 'Dune: Part Two');

  await app.close();
});
