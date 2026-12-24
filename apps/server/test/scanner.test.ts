import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Tmdb } from '@muse/metadata';
import type pg from 'pg';
import { listLibrary } from '../src/library.ts';
import { folderAliases, folderTitle, scanRoot, type RootFolder } from '../src/scanner.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;

let tmdbSearchCalls = 0;
const tmdb = new Tmdb({
  apiKey: 'test',
  fetch: async (input) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/search/movie')) {
      tmdbSearchCalls++;
      const q = u.searchParams.get('query');
      return Response.json({ results: q === 'Arrival' ? [{ id: 329865, title: 'Arrival', release_date: '2016-11-10' }] : [{ id: 1, title: 'Something Else', release_date: '2001-01-01' }] });
    }
    return Response.json({ status_code: 34 }, { status: 404 });
  },
});

const touch = async (p: string, bytes = 1024) => {
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, Buffer.alloc(bytes));
};

before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('scanner'));
  dir = await mkdtemp(join(tmpdir(), 'muse-scan-'));
});

after(async () => {
  if (!url) return;
  await drop();
  await rm(dir, { recursive: true, force: true });
});

test('folder names yield titles, years and embedded IDs', () => {
  assert.deepEqual(folderTitle('The Expanse (2015)'), { title: 'The Expanse', year: 2015 });
  assert.deepEqual(folderTitle('Dune (2021) {tmdb-438631}'), { title: 'Dune', year: 2021 });
  assert.deepEqual(folderAliases('Dune (2021) {tmdb-438631} [imdbid-tt1160419]', 'movie'), [
    { provider: 'tmdb', namespace: 'movie', value: '438631' },
    { provider: 'imdb', namespace: 'movie', value: 'tt1160419' },
  ]);
});

test('scans movies and series, maps episodes, flags unknown folders, forgets deleted files', { skip }, async () => {
  const movies = join(dir, 'movies');
  const tv = join(dir, 'tv');
  await touch(join(movies, 'Fight Club (1999) {tmdb-550}', 'Fight.Club.1999.1080p.BluRay.x264-GRP.mkv'));
  await touch(join(movies, 'Fight Club (1999) {tmdb-550}', 'sample.mkv'));
  await touch(join(movies, 'Arrival (2016)', 'movie.mkv'));
  await touch(join(movies, 'Arrival (2016)', 'notes.txt'));
  await touch(join(movies, 'Arrival (2016)', 'Trailers', 'Teaser.mkv'));
  await touch(join(tv, 'Night Harbor (2024) {tvdb-1001}', 'Featurettes', 'The cast.mkv'));
  await touch(join(tv, 'Night Harbor (2024) {tvdb-1001}', 'Deleted Scenes', 'Night.Harbor.S01E02.cut.mkv')); // numbered like the episode it was cut from
  await touch(join(movies, 'Unknowable Film (2003)', 'x.mkv'));
  await touch(join(tv, 'Night Harbor (2024) {tvdb-1001}', 'Season 01', 'Night.Harbor.S01E01.1080p.WEB-DL.DDP5.1.H.264-GRP.mkv'));

  const { rows: [m] } = await db.query<RootFolder>(`insert into root_folder (path, kind) values ($1, 'movie') returning id, path, kind`, [movies]);
  const { rows: [t] } = await db.query<RootFolder>(`insert into root_folder (path, kind) values ($1, 'series') returning id, path, kind`, [tv]);

  const r = await scanRoot(db, tmdb, m!);
  assert.equal(r.added, 4, 'three movie files and a trailer, sample and txt skipped; the film nothing matched is kept under its folder name');

  // Series with two aired episode units; one has a file.
  await scanRoot(db, tmdb, t!);
  const { rows: [series] } = await db.query(`select id from work where kind = 'series'`);
  await db.query(`insert into unit (work_id, kind, air_date, numbering) values ($1, 'episode', '2024-01-01', '{"aired":{"season":1,"episode":1}}'), ($1, 'episode', '2024-01-08', '{"aired":{"season":1,"episode":2}}')`, [series.id]);
  const { mapFileUnits } = await import('../src/scanner.ts');
  await mapFileUnits(db, series.id);

  const lib = await listLibrary(db);
  const byTitle = Object.fromEntries(lib.map((e) => [e.title, e]));
  assert.equal(byTitle['Fight Club']?.status, 'available');
  assert.equal(byTitle['Arrival']?.status, 'available');
  assert.equal(byTitle['Arrival']?.tmdbId, 329865, 'matched by exact title on TMDB');
  assert.deepEqual(byTitle['Night Harbor']?.episodes, { have: 1, total: 2 });
  assert.equal(byTitle['Night Harbor']?.status, 'wanted');

  // Files in a Trailers or Featurettes folder are the title's extras, not more copies of it and not episodes to match.
  const { rows: extras } = await db.query(`select extra, cardinality(unit_ids) as units from file where extra is not null order by extra`);
  assert.deepEqual(extras, [{ extra: 'deleted-scene', units: 0 }, { extra: 'featurette', units: 0 }, { extra: 'trailer', units: 0 }], 'a deleted scene numbered S01E02 is not episode 2');
  assert.equal((await db.query(`select count(*)::int as n from file where extra is null`)).rows[0].n, 4);
  const { rows: facts } = await db.query(`select facts from file where path like '%Fight.Club%'`);
  assert.equal(facts[0].facts.resolution, '1080p');
  assert.equal(facts[0].facts.source, 'bluray');
  const { rows: arrival } = await db.query(`select facts from file where path like '%Arrival%'`);
  assert.equal(arrival[0].facts.year, 2016, 'thin file names borrow facts from the folder');

  const { rows: att } = await db.query(`select title, actions from attention where resolved_at is null`);
  assert.equal(att.length, 1);
  assert.match(att[0].title, /Unknowable Film/);
  assert.equal(att[0].actions[0].action, 'match-folder');
  // The film nothing matched is in the library and plays, and its notice stays open until someone picks the match.
  assert.equal(byTitle['Unknowable Film']?.status, 'available');
  assert.equal(byTitle['Unknowable Film']?.tmdbId ?? null, null);

  // A renamed file seen again (no mtime stamped) keeps the facts recorded from its release name,
  // and an already-flagged unmatched folder does not re-query TMDB on subsequent scans.
  const searchesBeforeRescan = tmdbSearchCalls;
  await db.query(`update file set mtime = null, facts = facts || '{"videoCodec":"h265","releaseGroup":"GRP"}' where path like '%Arrival%'`);
  await scanRoot(db, tmdb, m!);
  assert.equal(tmdbSearchCalls, searchesBeforeRescan, 'already-flagged unmatched folder must not re-query TMDB on rescan');
  assert.equal((await db.query(`select count(*)::int as n from attention where resolved_at is null`)).rows[0].n, 1, 'the notice survives a rescan');
  // Picking the match puts it on the title that already holds the file: no second title for the same folder.
  const { attentionActions } = await import('../src/routes-core.ts');
  // The notice sends the admin to the title's own page, and a match another title already has is refused, not doubled up.
  assert.match(att[0].actions[1].payload.to, /^\/work\/[0-9a-f-]{36}$/);
  await assert.rejects(attentionActions['match-folder']!(db, { ...att[0].actions[0].payload, tmdbId: 550 }), /already has that match/);
  assert.equal((await import('../src/scanner.ts')).scanProgress.size, 0, 'no scan is counting once it ends');
  await attentionActions['match-folder']!(db, att[0].actions[0].payload);
  const { rows: held } = await db.query(`select w.id, (select count(*)::int from external_id e where e.work_id = w.id) as ids from work w where w.path like '%Unknowable Film%'`);
  assert.equal(held.length, 1);
  assert.ok(held[0].ids > 0);
  const { rows: kept } = await db.query(`select facts from file where path like '%Arrival%'`);
  assert.equal(kept[0].facts.releaseGroup, 'GRP');

  await rm(join(movies, 'Fight Club (1999) {tmdb-550}'), { recursive: true });
  const again = await scanRoot(db, tmdb, m!);
  assert.equal(again.removed, 1);
  assert.equal((await listLibrary(db)).find((e) => e.title === 'Fight Club')?.status, 'wanted', 'the work stays, now wanted');
});

test('TV scanner disambiguates yearless remakes using on-disk season/episode counts, media-server hints, and aggregator TVDB search', { skip }, async () => {
  const { AGGREGATOR_HEADER, aggregator } = await import('@muse/cache');
  const tv2 = join(dir, 'tv-smart');
  // 1. Yellowstone (yearless folder with 5 seasons on disk) -> must auto-match Yellowstone (2018) [5s/53e] over Yellowstone (2009) [1s/3e]
  for (let s = 1; s <= 5; s++) {
    await touch(join(tv2, 'Yellowstone', `Season 0${s}`, `Yellowstone.S0${s}E01.mkv`));
    await touch(join(tv2, 'Yellowstone', `Season 0${s}`, `Yellowstone.S0${s}E02.mkv`));
  }
  // 2. Wonder Woman (yearless folder already matched in connected Plex media_item) -> must resolve with 0 TMDB search calls!
  const wwFile = join(tv2, 'Wonder Woman', 'Season 01', 'Wonder.Woman.S01E01.mkv');
  await touch(wwFile);
  const { rows: [srv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Nickflix', '{"url":"http://plex.local"}'::jsonb) returning id`,
  );
  await db.query(
    `insert into media_item (server_id, key, section_key, type, title, year, guids, files)
     values ($1, 'show-ww', '2', 'show', 'Wonder Woman', 1975, '[{"provider":"tmdb","namespace":"tv","value":"2303"}]'::jsonb, '{}'),
            ($1, 'ep-ww-1', '2', 'episode', 'Pilot', 1975, '[]'::jsonb, $2::text[])`,
    [srv!.id, [wwFile]],
  );
  await db.query(`update media_item set parent_key = 'show-ww' where key = 'ep-ww-1'`);

  // 3. Romaji-only anime title resolved via zero-config aggregator TVDB search
  await touch(join(tv2, 'Shingeki no Kyojin', 'Season 01', 'S01E01.mkv'));

  const searchedQueries: string[] = [];
  let tvdbSearchHits = 0;
  const tvTmdb = new Tmdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/search/tv')) {
        const q = u.searchParams.get('query') ?? '';
        searchedQueries.push(q);
        if (q === 'Yellowstone') {
          return Response.json({
            results: [
              { id: 73586, name: 'Yellowstone', first_air_date: '2018-06-20', vote_count: 2400 },
              { id: 18548, name: 'Yellowstone', first_air_date: '2009-03-15', vote_count: 25 },
            ],
          });
        }
        return Response.json({ results: [] });
      }
      if (u.pathname.endsWith('/tv/73586')) {
        return Response.json({
          id: 73586,
          name: 'Yellowstone',
          first_air_date: '2018-06-20',
          number_of_seasons: 5,
          number_of_episodes: 53,
          seasons: [1, 2, 3, 4, 5].map((n) => ({ season_number: n, episode_count: 10 })),
        });
      }
      if (u.pathname.endsWith('/tv/18548')) {
        return Response.json({
          id: 18548,
          name: 'Yellowstone',
          first_air_date: '2009-03-15',
          number_of_seasons: 1,
          number_of_episodes: 3,
          seasons: [{ season_number: 1, episode_count: 3 }],
        });
      }
      if (u.pathname.endsWith('/find/267440')) {
        return Response.json({
          movie_results: [],
          tv_results: [{ id: 1429, name: 'Attack on Titan', original_name: '進撃の巨人', first_air_date: '2013-04-07', vote_count: 6500 }],
        });
      }
      return Response.json({ status_code: 34 }, { status: 404 });
    },
  });

  const agg = aggregator('https://agg.test', {
    token: 'tok',
    fetch: (async (input: string | URL) => {
      const u = new URL(String(input));
      if (u.pathname === '/v1/tvdb/search') {
        tvdbSearchHits++;
        const q = u.searchParams.get('query');
        if (q === 'Shingeki no Kyojin') {
          return new Response(
            JSON.stringify({
              results: [{
                tvdb_id: '267440',
                name: 'Attack on Titan',
                year: '2013',
                aliases: ['Shingeki no Kyojin'],
                remote_ids: [{ id: 'tt2560140', sourceName: 'IMDB' }],
              }],
            }),
            { status: 200, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } },
          );
        }
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
        });
      }
      return new Response('', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as typeof fetch,
  });

  const { rows: [tvRoot] } = await db.query<RootFolder>(
    `insert into root_folder (path, kind) values ($1, 'series') returning id, path, kind`,
    [tv2],
  );
  await scanRoot(db, tvTmdb, tvRoot!, { agg });

  const lib = await listLibrary(db);
  const byTitle = Object.fromEntries(lib.map((e) => [e.title, e]));
  assert.equal(byTitle['Yellowstone']?.tmdbId, 73586, 'season/episode counts disambiguated Yellowstone (2018) over (2009)');
  assert.equal(byTitle['Wonder Woman']?.tmdbId, 2303, 'Plex media_item hint resolved Wonder Woman (1975)');
  assert.ok(!searchedQueries.includes('Wonder Woman'), 'media_item hint resolved Wonder Woman with zero TMDB search calls');
  assert.equal(byTitle['Attack on Titan']?.tmdbId, 1429, 'zero-config aggregator TVDB search resolved romaji title');
  assert.ok(tvdbSearchHits >= 1, 'aggregator /v1/tvdb/search was queried');
});
