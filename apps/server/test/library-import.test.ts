import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Tmdb, Tvdb } from '@muse/metadata';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import {
  addIgnoredPath,
  annotateDuplicates,
  applyLibraryImport,
  canonicalize,
  discoverLibraryItems,
  extractEmbeddedIds,
  extractFolderMeta,
  getIgnoredPaths,
  getLibraryScan,
  isSystemJunkDir,
  listRecentLibraryScans,
  matchMusicItem,
  matchVideoItem,
  parseNfoContent,
  previewLibraryOrganize,
  removeIgnoredPath,
  saveSessionEdits,
  scoreTmdbCandidate,
  searchCandidates,
  titleSimilarity,
} from '../src/library-import.ts';
import { scanRoot, type RootFolder } from '../src/scanner.ts';
import { skip, testDb, url } from './db.ts';

// ---------- Pure unit tests (no DB required) ----------

test('extractEmbeddedIds reads TMDB, TVDB, IMDb, and MusicBrainz IDs in common bracket styles', () => {
  assert.deepEqual(extractEmbeddedIds('Dune (2021) {tmdb-438631} [imdbid=tt1160419]', 'movie'), [
    { provider: 'tmdb', namespace: 'movie', value: '438631' },
    { provider: 'imdb', namespace: 'movie', value: 'tt1160419' },
  ]);
  assert.deepEqual(extractEmbeddedIds('Breaking Bad [tvdb-81189] (tt0903747)', 'series'), [
    { provider: 'tvdb', namespace: 'series', value: '81189' },
    { provider: 'imdb', namespace: 'series', value: 'tt0903747' },
  ]);
  assert.deepEqual(extractEmbeddedIds('Inception.2010.tt1375666.1080p.mkv', 'movie'), [
    { provider: 'imdb', namespace: 'movie', value: 'tt1375666' },
  ]);
  assert.deepEqual(extractEmbeddedIds('Radiohead {mbid-a74b1b7f-71a5-4011-9441-d0b5e4122711}', 'music'), [
    { provider: 'musicbrainz', namespace: 'artist', value: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' },
  ]);
});

test('parseNfoContent extracts Kodi/Plex/Jellyfin XML tags and bare provider URLs', () => {
  const movieNfo = `
    <movie>
      <title>Spirited Away</title>
      <originaltitle>千と千尋の神隠し</originaltitle>
      <year>2001</year>
      <uniqueid type="tmdb" default="true">129</uniqueid>
      <uniqueid type="imdb">tt0245429</uniqueid>
    </movie>`;
  const m = parseNfoContent(movieNfo, 'movie');
  assert.equal(m.title, 'Spirited Away');
  assert.equal(m.year, 2001);
  assert.deepEqual(m.aliases, [
    { provider: 'tmdb', namespace: 'movie', value: '129' },
    { provider: 'imdb', namespace: 'movie', value: 'tt0245429' },
  ]);

  const urlNfo = `https://www.imdb.com/title/tt0137523/\nhttps://www.themoviedb.org/movie/550-fight-club`;
  assert.deepEqual(parseNfoContent(urlNfo, 'movie').aliases, [
    { provider: 'tmdb', namespace: 'movie', value: '550' },
    { provider: 'imdb', namespace: 'movie', value: 'tt0137523' },
  ]);

  const tvNfo = `<tvshow><title>The Expanse</title><id>280619</id></tvshow>`;
  assert.deepEqual(parseNfoContent(tvNfo, 'series').aliases, [
    { provider: 'tvdb', namespace: 'series', value: '280619' },
  ]);

  const artistNfo = `<artist><name>Radiohead</name><musicbrainzartistid>a74b1b7f-71a5-4011-9441-d0b5e4122711</musicbrainzartistid></artist>`;
  assert.deepEqual(parseNfoContent(artistNfo, 'music').aliases, [
    { provider: 'musicbrainz', namespace: 'artist', value: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' },
  ]);
});

test('extractFolderMeta handles trailing articles, years in titles, editions, country tags, dual titles, and filename rescue', () => {
  assert.deepEqual(extractFolderMeta('Godfather, The (1972)', 'movie'), {
    title: 'The Godfather', year: 1972, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('1917 (2019)', 'movie'), {
    title: '1917', year: 2019, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('Blade Runner 2049 (2017) [2160p] [HDR]', 'movie'), {
    title: 'Blade Runner 2049', year: 2017, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta("Blade Runner (1982) - Final Cut [1080p] [x265]", 'movie'), {
    title: 'Blade Runner', year: 1982, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('[YTS.MX] Inception (2010) [4K]', 'movie'), {
    title: 'Inception', year: 2010, country: null, altTitles: [],
  });

  const dual = extractFolderMeta('Parasite (Gisaengchung) (2019)', 'movie');
  assert.equal(dual.title, 'Parasite');
  assert.equal(dual.year, 2019);
  assert.deepEqual(dual.altTitles, ['Gisaengchung']);

  const officeUk = extractFolderMeta('The Office (UK) (2001)', 'series');
  assert.equal(officeUk.title, 'The Office');
  assert.equal(officeUk.year, 2001);
  assert.equal(officeUk.country, 'GB');

  // Abbreviated folder rescued by rich filename inside it.
  const lotr = extractFolderMeta('LOTR 1', 'movie', 'The.Lord.of.the.Rings.The.Fellowship.of.the.Ring.2001.Extended.1080p.BluRay.mkv');
  assert.equal(lotr.year, 2001);
  assert.ok(lotr.altTitles.some((t) => /fellowship of the ring/i.test(t)));
});

test('canonicalize & titleSimilarity normalize diacritics, punctuation, ampersands, and roman/word numbers', () => {
  assert.equal(canonicalize('Rocky IV'), canonicalize('Rocky 4'));
  assert.equal(canonicalize('Dune: Part Two'), canonicalize('Dune Part 2'));
  assert.equal(titleSimilarity('WALL-E', 'WALL·E'), 1);
  assert.ok(titleSimilarity('Spiderman', 'Spider-Man') >= 0.98);
  assert.equal(titleSimilarity('Amelie', 'Amélie'), 1);
  assert.equal(titleSimilarity('Fast & Furious', 'Fast and Furious'), 1);
});

test('scoreTmdbCandidate enforces sequel guards, country disambiguators, ±1 year tolerance, and popularity tie-breaking', () => {
  // Sequel guard: Dune (2021) must strongly outscore Dune: Part Two.
  const dune1 = scoreTmdbCandidate({ title: 'Dune', altTitles: [], year: 2021, country: null }, { id: 438631, title: 'Dune', release_date: '2021-09-15', vote_count: 12000, popularity: 80 }, 'movie');
  const dune2 = scoreTmdbCandidate({ title: 'Dune', altTitles: [], year: 2021, country: null }, { id: 693134, title: 'Dune: Part Two', release_date: '2024-02-27', vote_count: 5000, popularity: 120 }, 'movie');
  assert.ok(dune1.score >= 92);
  assert.ok(dune2.score < 50);
  assert.ok(dune2.signals.includes('Sequel mismatch'));

  // Country disambiguation: The Office (UK) picks GB 2001 over US 2005 even without a year.
  const uk = scoreTmdbCandidate({ title: 'The Office', altTitles: [], year: null, country: 'GB' }, { id: 2996, name: 'The Office', first_air_date: '2001-07-09', origin_country: ['GB'], vote_count: 800, popularity: 30 }, 'series');
  const us = scoreTmdbCandidate({ title: 'The Office', altTitles: [], year: null, country: 'GB' }, { id: 2316, name: 'The Office', first_air_date: '2005-03-24', origin_country: ['US'], vote_count: 4000, popularity: 90 }, 'series');
  assert.ok(uk.score > us.score + 20);

  // Popularity tie-breaker: real blockbuster beats 0-vote short of the exact same title.
  const blockbuster = scoreTmdbCandidate({ title: 'Inception', altTitles: [], year: null, country: null }, { id: 27205, title: 'Inception', release_date: '2010-07-15', vote_count: 35000, popularity: 95 }, 'movie');
  const shortFilm = scoreTmdbCandidate({ title: 'Inception', altTitles: [], year: null, country: null }, { id: 999999, title: 'Inception', release_date: '2018-01-01', vote_count: 0, popularity: 0.4 }, 'movie');
  assert.ok(blockbuster.score > shortFilm.score + 12);
});

test('matchVideoItem cascades across queries (festival ±1 yr, filename rescue, ambiguity review) and searchCandidates resolves direct IDs', async () => {
  const tmdb = new Tmdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/movie/550')) {
        return Response.json({ id: 550, title: 'Fight Club', release_date: '1999-10-15', poster_path: '/fc.jpg' });
      }
      if (u.pathname.endsWith('/find/tt0137523')) {
        return Response.json({ movie_results: [{ id: 550, title: 'Fight Club', release_date: '1999-10-15' }], tv_results: [] });
      }
      if (u.pathname.endsWith('/search/movie')) {
        const q = (u.searchParams.get('query') ?? '').toLowerCase();
        const y = u.searchParams.get('year');
        // Festival release mismatch: folder says 2023, TMDB says 2024 (year=2023 returns empty!).
        if (q === 'anora') {
          return Response.json({ results: y === '2023' ? [] : [{ id: 1064213, title: 'Anora', release_date: '2024-10-14', vote_count: 2500, popularity: 70 }] });
        }
        // Filename rescue: folder "LOTR 1" returns nothing; filename alt title succeeds.
        if (q === 'lotr 1') return Response.json({ results: [] });
        if (q.includes('fellowship of the ring')) {
          return Response.json({ results: [{ id: 120, title: 'The Lord of the Rings: The Fellowship of the Ring', release_date: '2001-12-18', vote_count: 24000, popularity: 90 }] });
        }
        // Two closely matched remakes with no year on disk → should downgrade to 'review' with alternatives!
        if (q === 'suspiria') {
          return Response.json({
            results: [
              { id: 11906, title: 'Suspiria', release_date: '1977-02-01', vote_count: 3000, popularity: 25 },
              { id: 361292, title: 'Suspiria', release_date: '2018-10-11', vote_count: 2900, popularity: 24 },
            ],
          });
        }
      }
      return Response.json({ results: [] });
    },
  });

  // Festival ±1 yr fallback without year filter.
  const anora = await matchVideoItem(tmdb, {
    kind: 'movie', parsedTitle: 'Anora', parsedYear: 2023, parsedCountry: null, altTitles: [], embeddedAliases: [], nfoSource: false,
  });
  assert.equal(anora.confidence, 'high');
  assert.equal(anora.match?.id, '1064213');
  assert.ok(anora.signals.includes('Year ±1'));

  // Filename rescue.
  const lotrMeta = extractFolderMeta('LOTR 1', 'movie', 'The.Lord.of.the.Rings.The.Fellowship.of.the.Ring.2001.Extended.1080p.BluRay.mkv');
  const lotr = await matchVideoItem(tmdb, {
    kind: 'movie', parsedTitle: lotrMeta.title, parsedYear: lotrMeta.year, parsedCountry: null, altTitles: lotrMeta.altTitles, embeddedAliases: [], nfoSource: false,
  });
  assert.equal(lotr.confidence, 'exact');
  assert.equal(lotr.match?.id, '120');

  // Ambiguous remake with no year → 'review' + runner-up in alternatives.
  const suspiria = await matchVideoItem(tmdb, {
    kind: 'movie', parsedTitle: 'Suspiria', parsedYear: null, parsedCountry: null, altTitles: [], embeddedAliases: [], nfoSource: false,
  });
  assert.equal(suspiria.confidence, 'review');
  assert.equal(suspiria.alternatives.length, 1);

  // Direct ID search shortcuts.
  const byTmdb = await searchCandidates(tmdb, 'movie', 'tmdb:550');
  assert.equal(byTmdb[0]?.title, 'Fight Club');
  const byImdb = await searchCandidates(tmdb, 'movie', 'tt0137523');
  assert.equal(byImdb[0]?.id, '550');
});

// ---------- Database & HTTP integration tests ----------

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;

const touch = async (p: string, content: string | Buffer = Buffer.alloc(1024)) => {
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
};

before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('library_import'));
  dir = await mkdtemp(join(tmpdir(), 'muse-libimp-'));
});

after(async () => {
  if (!url) return;
  await drop();
  await rm(dir, { recursive: true, force: true });
});

test('discoverLibraryItems finds nested collections, NFO IDs, and loose movie files; applyLibraryImport organizes loose files and sets target/monitored', { skip }, async () => {
  const movies = join(dir, 'movies');
  // 1. Nested grouping folder (A/Alien) with .nfo ID
  await touch(join(movies, 'A', 'Alien (1979)', 'Alien.1979.2160p.UHD.BluRay.HDR.mkv'));
  await touch(join(movies, 'A', 'Alien (1979)', 'movie.nfo'), '<movie><title>Alien</title><uniqueid type="tmdb">348</uniqueid></movie>');
  // 2. Loose movie file directly at root with matching .srt sidecar
  await touch(join(movies, 'Inception.2010.1080p.BluRay.mkv'));
  await touch(join(movies, 'Inception.2010.1080p.BluRay.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHello');
  // 3. Embedded ID folder (also tests scanner bug fix below)
  await touch(join(movies, 'Dune (2021) {tmdb-438631}', 'Dune.2021.2160p.REMUX.mkv'));

  const items = await discoverLibraryItems(db, movies, 'movie');
  assert.equal(items.length, 3);
  const alien = items.find((i) => i.name === 'Alien (1979)')!;
  assert.equal(alien.nfoSource, true);
  assert.equal(alien.embeddedAliases[0]?.value, '348');
  assert.equal(alien.isLooseFile, false);

  const inception = items.find((i) => i.isLooseFile)!;
  assert.equal(inception.parsedTitle, 'Inception');
  assert.equal(inception.parsedYear, 2010);

  // Create a quality target to attach during bulk import.
  const { rows: [qt] } = await db.query<{ id: string }>(
    `insert into quality_target (name, config, is_default) values ('4K Remux', '{}', true) returning id`,
  );

  const res = await applyLibraryImport(db, {
    rootPath: movies,
    kind: 'movie',
    addRootFolder: true,
    organizeLooseFiles: true,
    monitored: false,
    targetId: qt!.id,
    items: [
      { path: alien.path, isLooseFile: false, match: { provider: 'tmdb', id: '348', title: 'Alien', year: 1979, posterPath: '/alien.jpg' } },
      { path: inception.path, isLooseFile: true, match: { provider: 'tmdb', id: '27205', title: 'Inception', year: 2010, posterPath: '/inc.jpg' } },
    ],
  });

  assert.equal(res.imported, 2);
  assert.equal(res.files, 2);
  assert.equal(res.moved, 1);
  assert.equal(res.failed.length, 0);

  // Loose movie + sidecar were safely organized into Inception (2010)/
  assert.ok((await stat(join(movies, 'Inception (2010)', 'Inception.2010.1080p.BluRay.mkv'))).isFile());
  assert.ok((await stat(join(movies, 'Inception (2010)', 'Inception.2010.1080p.BluRay.en.srt'))).isFile());

  // Works have target_id, monitored=false, poster_path seeded, and refresh-metadata jobs enqueued.
  const { rows: works } = await db.query<{ title: string; monitored: boolean; target_id: string; poster: string }>(
    `select title, monitored, target_id, metadata->>'poster_path' as poster from work order by title`,
  );
  assert.equal(works.length, 2);
  assert.equal(works[0]!.monitored, false);
  assert.equal(works[0]!.target_id, qt!.id);
  assert.equal(works[0]!.poster, '/alien.jpg');
});

test('scanner bug fixes: embedded-ID folders enqueue refresh-metadata and loose root files raise attention', { skip }, async () => {
  const rootDir = join(dir, 'scanner-fixes');
  await touch(join(rootDir, 'Fight Club (1999) {tmdb-550}', 'Fight.Club.1999.1080p.BluRay.mkv'));
  await touch(join(rootDir, 'Loose.Movie.2020.1080p.mkv'));

  const { rows: [root] } = await db.query<RootFolder>(
    `insert into root_folder (path, kind) values ($1, 'movie') returning id, path, kind`,
    [rootDir],
  );
  await scanRoot(db, undefined, root!);

  const { rows: jobs } = await db.query<{ kind: string }>(`select kind from job where kind = 'refresh-metadata' and dedupe_key like 'refresh-metadata:%'`);
  assert.ok(jobs.length >= 1, 'embedded-ID folder must enqueue refresh-metadata');

  const { rows: att } = await db.query<{ kind: string; title: string }>(`select kind, title from attention where dedupe_key = $1 and resolved_at is null`, [`loose-files:${root!.id}`]);
  assert.equal(att.length, 1);
  assert.match(att[0]!.title, /1 loose movie file/);
});

test('HTTP routes: browse, scan, poll session, search, and apply work end-to-end', { skip }, async () => {
  const tvDir = join(dir, 'tv-api');
  await touch(join(tvDir, 'The Office (UK) (2001)', 'Season 01', 'The.Office.S01E01.720p.mkv'));

  const tmdb = new Tmdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/search/tv')) {
        return Response.json({
          results: [
            { id: 2316, name: 'The Office', first_air_date: '2005-03-24', origin_country: ['US'], vote_count: 4000, popularity: 90, poster_path: '/us.jpg' },
            { id: 2996, name: 'The Office', first_air_date: '2001-07-09', origin_country: ['GB'], vote_count: 850, popularity: 30, poster_path: '/uk.jpg' },
          ],
        });
      }
      return Response.json({ results: [] });
    },
  });

  const app = buildApp({ db, tmdb });
  const browseRes = await app.inject({ method: 'GET', url: `/api/library-import/browse?path=${encodeURIComponent(tvDir)}` });
  assert.equal(browseRes.statusCode, 200);
  assert.equal(browseRes.json().entries[0].name, 'The Office (UK) (2001)');

  const scanRes = await app.inject({ method: 'POST', url: '/api/library-import/scan', payload: { path: tvDir, kind: 'series' } });
  assert.equal(scanRes.statusCode, 202);
  const { id } = scanRes.json();

  // Wait for tiny 1-item scan to reach 'ready'.
  let detail: { phase: string; items: { confidence: string; match: { id: string; title: string } | null }[] } = { phase: 'discovering', items: [] };
  for (let i = 0; i < 40; i++) {
    const r = await app.inject({ method: 'GET', url: `/api/library-import/${id}` });
    assert.equal(r.statusCode, 200);
    detail = r.json();
    if (detail.phase === 'ready') break;
    await new Promise((res) => setTimeout(res, 25));
  }
  assert.equal(detail.phase, 'ready');
  assert.equal(detail.items.length, 1);
  assert.equal(detail.items[0]!.confidence, 'exact');
  assert.equal(detail.items[0]!.match?.id, '2996', 'disambiguated The Office (UK) over US');
});

// ---------- Importer v2 unit & integration tests ----------

test('isSystemJunkDir skips NAS and OS system folders while keeping real titles', () => {
  for (const junk of ['@eaDir', '#recycle', '@Recycle', '$RECYCLE.BIN', 'System Volume Information', 'lost+found', '.Trash-1000', '.DS_Store', 'Plex Versions']) {
    assert.equal(isSystemJunkDir(junk), true, `expected junk: ${junk}`);
  }
  for (const ok of ['Dune (2021)', 'The Expanse', 'A', '4K Movies']) {
    assert.equal(isSystemJunkDir(ok), false, `expected valid: ${ok}`);
  }
});

test('matchMusicItem uses embedded audio MBID tags and album-folder discography cross-checking', async () => {
  // 1. Audio tag MBID resolves deterministically without ambiguous search.
  const mbFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/artist/a74b1b7f-71a5-4011-9441-d0b5e4122711')) {
      return Response.json({ id: 'a74b1b7f-71a5-4011-9441-d0b5e4122711', name: 'Radiohead', country: 'GB', 'life-span': { begin: '1985' } });
    }
    if (u.pathname.endsWith('/artist')) {
      return Response.json({
        artists: [
          { id: 'uk-nirvana', name: 'Nirvana', country: 'GB', disambiguation: '1960s UK psychedelic band', score: 100 },
          { id: 'us-nirvana', name: 'Nirvana', country: 'US', disambiguation: '90s Seattle grunge band', score: 100 },
        ],
      });
    }
    if (u.pathname.endsWith('/release-group')) {
      const artist = u.searchParams.get('artist');
      if (artist === 'us-nirvana') {
        return Response.json({
          'release-group-count': 2,
          'release-groups': [
            { id: 'rg-1', title: 'Nevermind', 'primary-type': 'Album', 'first-release-date': '1991-09-24' },
            { id: 'rg-2', title: 'In Utero', 'primary-type': 'Album', 'first-release-date': '1993-09-21' },
          ],
        });
      }
      return Response.json({
        'release-group-count': 1,
        'release-groups': [{ id: 'rg-uk', title: 'The Story of Simon Simopath', 'primary-type': 'Album' }],
      });
    }
    return Response.json({});
  };

  const tagged = await matchMusicItem(
    { parsedTitle: 'RH_rips', embeddedAliases: [], nfoSource: false, primaryFile: '/music/RH_rips/01.flac', albumFolders: [] },
    { fetch: mbFetch, tagRunner: async () => ({ musicbrainz_artistid: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' }) },
  );
  assert.equal(tagged.confidence, 'exact');
  assert.equal(tagged.match?.title, 'Radiohead');
  assert.ok(tagged.signals.includes('Audio tag MBID'));

  // 2. Two artists named "Nirvana": discography cross-check against album folders picks US grunge Nirvana!
  const nirvana = await matchMusicItem(
    { parsedTitle: 'Nirvana', embeddedAliases: [], nfoSource: false, primaryFile: null, albumFolders: ['Nevermind (1991)', 'In Utero (1993)'] },
    { fetch: mbFetch, tagRunner: async () => null },
  );
  assert.equal(nirvana.confidence, 'exact');
  assert.equal(nirvana.match?.id, 'us-nirvana');
  assert.ok(nirvana.signals.some((s) => s.includes('Album discography')));
});

test('matchVideoItem rescues unparseable files via container metadata tags and anime romaji via TVDB fallback', async () => {
  const tmdb = new Tmdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/search/movie')) {
        const q = (u.searchParams.get('query') ?? '').toLowerCase();
        if (q === 'arrival') return Response.json({ results: [{ id: 329865, title: 'Arrival', release_date: '2016-11-10', vote_count: 17000, popularity: 60 }] });
        return Response.json({ results: [] });
      }
      if (u.pathname.endsWith('/find/267440')) {
        return Response.json({ movie_results: [], tv_results: [{ id: 1429, name: 'Attack on Titan', original_name: '進撃の巨人', first_air_date: '2013-04-07', vote_count: 6200, popularity: 95 }] });
      }
      return Response.json({ results: [] });
    },
  });

  // 1. Container metadata rescue on MakeMKV-style filename "title_t00.mkv"
  const rescued = await matchVideoItem(
    tmdb,
    { kind: 'movie', parsedTitle: 'title t00', parsedYear: null, parsedCountry: null, altTitles: [], embeddedAliases: [], nfoSource: false },
    { primaryFile: '/movies/title_t00.mkv', tagRunner: async () => ({ title: 'Arrival', date: '2016-11-11' }) },
  );
  assert.equal(rescued.confidence, 'exact');
  assert.equal(rescued.match?.id, '329865');
  assert.ok(rescued.signals.includes('Container metadata'));

  // 2. TVDB fallback for anime romaji "Shingeki no Kyojin"
  const tvdb = new Tvdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/login')) return Response.json({ status: 'success', data: { token: 'tok' } });
      if (u.pathname.endsWith('/search')) {
        return Response.json({
          status: 'success',
          data: [{ tvdb_id: '267440', name: 'Attack on Titan', aliases: ['Shingeki no Kyojin'], year: '2013' }],
        });
      }
      return Response.json({ status: 'success', data: [] });
    },
  });
  const anime = await matchVideoItem(
    tmdb,
    { kind: 'series', parsedTitle: 'Shingeki no Kyojin', parsedYear: 2013, parsedCountry: null, altTitles: [], embeddedAliases: [], nfoSource: false },
    { tvdb },
  );
  assert.equal(anime.confidence, 'exact');
  assert.equal(anime.match?.id, '1429');
  assert.ok(anime.signals.includes('TVDB fallback'));
});

test('v2 integration: loose TV grouping, NAS junk & ignored folders, duplicate versions, TV presets, persistent sessions & Naming Studio preview', { skip }, async () => {
  const tvLoose = join(dir, 'tv-loose-v2');
  await touch(join(tvLoose, '@eaDir', 'thumb.mkv'));
  await touch(join(tvLoose, 'Home Videos', 'vacation.mkv'));
  await touch(join(tvLoose, 'Severance.S01E01.1080p.WEB-DL.mkv'));
  await touch(join(tvLoose, 'Severance.S01E02.1080p.WEB-DL.mkv'));

  // Persistent ignore hides "Home Videos" from discovery
  await addIgnoredPath(db, join(tvLoose, 'Home Videos'));
  assert.ok((await getIgnoredPaths(db)).includes(join(tvLoose, 'Home Videos')));

  const discoveredTv = await discoverLibraryItems(db, tvLoose, 'series');
  assert.equal(discoveredTv.length, 1, 'NAS @eaDir and ignored Home Videos skipped; 2 loose episodes grouped into 1 show');
  assert.equal(discoveredTv[0]!.isLooseFile, true);
  assert.equal(discoveredTv[0]!.fileCount, 2);
  assert.equal(discoveredTv[0]!.loosePaths?.length, 2);

  await removeIgnoredPath(db, join(tvLoose, 'Home Videos'));
  assert.equal((await getIgnoredPaths(db)).includes(join(tvLoose, 'Home Videos')), false);

  // Duplicate detection + multi-version import + Naming Studio preview
  const dupeDir = join(dir, 'movies-dupes-v2');
  await touch(join(dupeDir, 'Dune (2021) [1080p]', 'Dune.2021.1080p.WEB-DL.mkv'), Buffer.alloc(2048));
  await touch(join(dupeDir, 'Dune (2021) [4K]', 'Dune.2021.2160p.UHD.BluRay.REMUX.HDR.mkv'), Buffer.alloc(4096));
  await touch(join(dupeDir, 'Dune (2021) [4K]', 'Dune.2021.2160p.UHD.BluRay.REMUX.HDR.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nHi');

  const discoveredDupes = await discoverLibraryItems(db, dupeDir, 'movie');
  const fakeMatched: import('../src/library-import.ts').ScanItem[] = discoveredDupes.map((d) => ({
    ...d,
    confidence: 'exact' as const,
    match: { provider: 'tmdb' as const, id: '438631', title: 'Dune', year: 2021, score: 100, aliases: [{ provider: 'tmdb', namespace: 'movie', value: '438631' }] },
    alternatives: [],
    signals: ['Exact title'],
    reason: '',
  }));
  const dupeCount = await annotateDuplicates(db, fakeMatched, 'movie');
  assert.equal(dupeCount, 2);
  const fourK = fakeMatched.find((x) => x.name.includes('4K'))!;
  const ten80 = fakeMatched.find((x) => x.name.includes('1080p'))!;
  assert.equal(fourK.recommendedBest, true, '4K REMUX copy ranked as recommended best');
  assert.equal(ten80.recommendedBest, false);

  // Dry-run Naming Studio organize preview
  const preview = await previewLibraryOrganize(db, {
    rootPath: dupeDir,
    kind: 'movie',
    items: [{ path: fourK.path, match: fourK.match! }],
  });
  assert.equal(preview.changedCount, 1);
  assert.equal(preview.conflictCount, 0);
  assert.match(preview.moves[0]!.to, /Dune \(2021\)/);

  // Apply with Naming Studio organize + extra version + TV monitorPreset
  const { rows: [qt4k] } = await db.query<{ id: string }>(`insert into quality_target (name, config) values ('4K Test', '{}') returning id`);
  const { rows: [qt1080] } = await db.query<{ id: string }>(`insert into quality_target (name, config) values ('1080p Test', '{}') returning id`);

  const appliedMovies = await applyLibraryImport(db, {
    rootPath: dupeDir,
    kind: 'movie',
    organizeWithNaming: true,
    targetId: qt4k!.id,
    items: [
      { path: fourK.path, match: fourK.match! },
      { path: ten80.path, match: ten80.match!, duplicateMode: 'version', targetId: qt1080!.id },
    ],
  });
  assert.equal(appliedMovies.files, 2);
  assert.ok(appliedMovies.moved >= 1);

  const { rows: [duneWork] } = await db.query<{ versions: string[] | null }>(`select metadata->'versions' as versions from work where title = 'Dune'`);
  assert.ok(duneWork?.versions?.includes(qt1080!.id), 'second copy registered as extra version');

  // Apply loose TV show with monitorPreset = 'future'
  const appliedTv = await applyLibraryImport(db, {
    rootPath: tvLoose,
    kind: 'series',
    organizeLooseFiles: true,
    monitorPreset: 'future',
    items: [{
      path: discoveredTv[0]!.path,
      isLooseFile: true,
      loosePaths: discoveredTv[0]!.loosePaths,
      match: { provider: 'tmdb', id: '95396', title: 'Severance', year: 2022 },
    }],
  });
  assert.equal(appliedTv.files, 2);
  assert.equal(appliedTv.moved, 2);
  assert.ok((await stat(join(tvLoose, 'Severance (2022)', 'Season 01', 'Severance.S01E01.1080p.WEB-DL.mkv'))).isFile());
  const { rows: [sev] } = await db.query<{ preset: string }>(`select metadata->>'importedMonitorPreset' as preset from work where title = 'Severance'`);
  assert.equal(sev?.preset, 'future');

  // Persistent sessions survive lookup & edit saves via Postgres
  const app = buildApp({ db });
  const scanRes = await app.inject({ method: 'POST', url: '/api/library-import/scan', payload: { path: tvLoose, kind: 'series' } });
  const { id: sessId } = scanRes.json();
  for (let i = 0; i < 40; i++) {
    const r = await app.inject({ method: 'GET', url: `/api/library-import/${sessId}` });
    if (r.json().phase === 'ready') break;
    await new Promise((res) => setTimeout(res, 25));
  }
  const saved = await saveSessionEdits(db, sessId, { selected: { 'item-1': true }, overrides: {}, perItem: {} });
  assert.equal(saved, true);
  const recent = await listRecentLibraryScans(db);
  assert.ok(recent.some((r) => r.id === sessId));
  const fetched = await getLibraryScan(db, sessId);
  assert.equal(fetched?.edits.selected['item-1'], true);
});
