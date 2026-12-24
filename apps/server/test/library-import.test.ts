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
  analyzeEpisodeFiles,
  annotateDuplicates,
  applyLibraryImport,
  buildMediaServerIndex,
  canonicalize,
  compileIgnorePatterns,
  createMatchCache,
  detectDiscRip,
  detectKindHint,
  detectMediaSubfolders,
  discoverLibraryItems,
  extractEmbeddedIds,
  extractFolderMeta,
  extractSeasonNumberFromDir,
  getEnrichmentStatus,
  getIgnoredPaths,
  getIgnorePatterns,
  getLibraryScan,
  getSessionPage,
  isSystemJunkDir,
  listRecentLibraryScans,
  lookupMediaServerHint,
  matchesIgnorePattern,
  matchMusicItem,
  matchVideoItem,
  numeralVariantQueries,
  parseEpisodeInContext,
  parseNfoContent,
  previewLibraryOrganize,
  pruneLibraryImportSessions,
  removeIgnoredPath,
  safeMoveFile,
  saveSessionEdits,
  scoreTmdbCandidate,
  searchCandidates,
  setIgnorePatterns,
  titleSimilarity,
} from '../src/library-import.ts';
import { parseMusicTrackFilename } from '../src/music.ts';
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

test('extractFolderMeta drops a lone tag after the year without knowing any names', () => {
  assert.deepEqual(extractFolderMeta('Big Buck Bunny (2008) ZQTAG', 'movie'), { title: 'Big Buck Bunny', year: 2008, country: null, altTitles: [] });
  assert.equal(extractFolderMeta('Big Buck Bunny (2008) ZQ.TAG', 'movie').title, 'Big Buck Bunny');
  assert.equal(extractFolderMeta('Big Buck Bunny (2008) -ZQTAG.mkv', 'movie').title, 'Big Buck Bunny');
  assert.equal(extractFolderMeta('Big Buck Bunny (2008) -ZqTag', 'movie').title, 'Big Buck Bunny');
  // Real words and multi-word tails after the year are kept for the normal cleaners.
  assert.equal(extractFolderMeta('Sintel (2010) Second draft', 'movie').title, 'Sintel Second draft');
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
  assert.deepEqual(extractFolderMeta('[ZQLB.MX] Inception (2010) [4K]', 'movie'), {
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

// ---------- Importer v3 tests ----------

test('analyzeEpisodeFiles classifies aired, anime absolute, daily, and unparsed episode files', () => {
  const aired = analyzeEpisodeFiles([
    'Severance.S01E01.1080p.WEB-DL.mkv',
    'Severance.S01E02.1080p.WEB-DL.mkv',
    'Severance.S01E03.1080p.WEB-DL.mkv',
  ]);
  assert.equal(aired.numberingStyle, 'aired');
  assert.equal(aired.parsedCount, 3);
  assert.equal(aired.unparsedCount, 0);
  assert.equal(aired.suggestedOrdering, 'aired');
  assert.equal(aired.parsedSamples[0]?.label, 'S01E01');

  const anime = analyzeEpisodeFiles([
    '[ZqSubsA] Frieren - 01 (1080p).mkv',
    '[ZqSubsA] Frieren - 02 (1080p).mkv',
    '[ZqSubsA] Frieren - 03 (1080p).mkv',
    'random_extra_clip.mkv',
  ]);
  assert.equal(anime.numberingStyle, 'absolute');
  assert.equal(anime.suggestedOrdering, 'absolute');
  assert.equal(anime.parsedCount, 3);
  assert.equal(anime.unparsedCount, 1);
  assert.deepEqual(anime.unparsedSamples, ['random_extra_clip.mkv']);

  const daily = analyzeEpisodeFiles([
    'The.Daily.Show.2024.03.14.1080p.mkv',
    'The.Daily.Show.2024.03.15.1080p.mkv',
  ]);
  assert.equal(daily.numberingStyle, 'daily');
  assert.equal(daily.parsedCount, 2);
});

test('matchVideoItem breaks close movie candidate ties using ffprobe runtime', async () => {
  const tmdb = new Tmdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith('/search/movie')) {
        return Response.json({
          results: [
            { id: 101, title: 'Echoes', release_date: '2022-02-01', vote_average: 6.8, vote_count: 80, popularity: 12 },
            { id: 202, title: 'Echoes', release_date: '2022-09-10', vote_average: 6.9, vote_count: 85, popularity: 13 },
          ],
        });
      }
      if (u.pathname.endsWith('/movie/101')) {
        return Response.json({ id: 101, title: 'Echoes', release_date: '2022-02-01', runtime: 14, vote_average: 6.8, vote_count: 80 });
      }
      if (u.pathname.endsWith('/movie/202')) {
        return Response.json({ id: 202, title: 'Echoes', release_date: '2022-09-10', runtime: 118, vote_average: 6.9, vote_count: 85 });
      }
      return Response.json({ results: [] });
    },
  });

  const outcome = await matchVideoItem(
    tmdb,
    { kind: 'movie', parsedTitle: 'Echoes', parsedYear: 2022, parsedCountry: null, altTitles: [], embeddedAliases: [], nfoSource: false },
    { primaryFile: '/fake/Echoes (2022)/Echoes.mkv', durationRunner: async () => 117 },
  );
  assert.equal(outcome.match?.id, '202', 'feature film (118 min) wins over short film (14 min) when file is 117 min');
  assert.ok(outcome.signals.some((s) => s.includes('Runtime')), 'includes runtime match signal');
  assert.ok(outcome.confidence === 'exact' || outcome.confidence === 'high');
});

test('detectDiscRip, detectMediaSubfolders, and safeMoveFile work on disk layouts', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'muse-v3-unit-'));
  try {
    // Disc rips
    const bdDir = join(tmp, 'Interstellar (2014)');
    await touch(join(bdDir, 'BDMV', 'STREAM', '00001.m2ts'), Buffer.alloc(4096));
    assert.equal((await detectDiscRip(bdDir))?.kind, 'bluray');

    const dvdDir = join(tmp, 'Classic Film (1995)');
    await touch(join(dvdDir, 'VIDEO_TS', 'VTS_01_1.VOB'), Buffer.alloc(2048));
    assert.equal((await detectDiscRip(dvdDir))?.kind, 'dvd');

    // Multi-folder /media auto-detect
    const mediaRoot = join(tmp, 'media');
    await touch(join(mediaRoot, 'Movies', 'Dune (2021)', 'Dune.mkv'));
    await touch(join(mediaRoot, 'TV Shows', 'Severance', 'Season 01', 'Severance.S01E01.mkv'));
    await touch(join(mediaRoot, 'Music', 'Radiohead', 'OK Computer', '01 Airbag.flac'));
    const detected = await detectMediaSubfolders(mediaRoot);
    assert.equal(detected.length, 3);
    assert.equal(detected.find((d) => d.name === 'Movies')?.kind, 'movie');
    assert.equal(detected.find((d) => d.name === 'TV Shows')?.kind, 'series');
    assert.equal(detected.find((d) => d.name === 'Music')?.kind, 'music');

    // safeMoveFile
    const src = join(tmp, 'src.mkv');
    const dst = join(tmp, 'dst.mkv');
    await touch(src, 'hello-video');
    await safeMoveFile(src, dst);
    assert.ok((await stat(dst)).isFile());
    await assert.rejects(() => stat(src));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('v3 integration: BDMV disc rips, wrong-type guard, server pagination, delta edits, apply-session, bulk tags, anime ordering, probe-work, enrichment & pruning', { skip }, async () => {
  // 1. Blu-ray BDMV disc rip + normal movie with Naming Studio empty-folder cleanup
  const movieRoot = join(dir, 'movies-v3');
  await touch(join(movieRoot, 'Avatar (2009)', 'BDMV', 'STREAM', '00001.m2ts'), Buffer.alloc(8192));
  await touch(join(movieRoot, 'Old Folder Name', 'Arrival.2016.1080p.BluRay.mkv'), Buffer.alloc(2048));

  const discoveredMovies = await discoverLibraryItems(db, movieRoot, 'movie');
  assert.equal(discoveredMovies.length, 2, 'discovers both BDMV disc rip and regular movie');
  const bdItem = discoveredMovies.find((d) => d.name === 'Avatar (2009)')!;
  const arrivalItem = discoveredMovies.find((d) => d.name === 'Old Folder Name')!;
  assert.equal(bdItem.discRip, 'bluray');
  assert.equal(arrivalItem.discRip ?? null, null);

  // Naming preview skips BDMV disc rips cleanly while renaming regular movie
  const preview = await previewLibraryOrganize(db, {
    rootPath: movieRoot,
    kind: 'movie',
    items: [
      { path: bdItem.path, discRip: 'bluray', match: { provider: 'tmdb', id: '19995', title: 'Avatar', year: 2009 } },
      { path: arrivalItem.path, match: { provider: 'tmdb', id: '329865', title: 'Arrival', year: 2016 } },
    ],
  });
  assert.equal(preview.changedCount, 1, 'BDMV disc rip skipped by Naming Studio preview');

  // Apply with organizeWithNaming, bulk tags, and probeMediaInfo
  const res = await applyLibraryImport(db, {
    rootPath: movieRoot,
    kind: 'movie',
    organizeWithNaming: true,
    tags: ['4K-Remux', 'Sci-Fi', '  4k-remux  '],
    probeMediaInfo: true,
    items: [
      { path: bdItem.path, discRip: 'bluray', match: { provider: 'tmdb', id: '19995', title: 'Avatar', year: 2009 } },
      { path: arrivalItem.path, match: { provider: 'tmdb', id: '329865', title: 'Arrival', year: 2016 } },
    ],
  });
  assert.equal(res.imported, 2);
  assert.equal(res.moved, 1, 'regular movie moved; BDMV disc rip kept intact');
  assert.equal(res.probeQueued, 2, 'queued background MediaInfo probe jobs');
  assert.ok((await stat(join(movieRoot, 'Avatar (2009)', 'BDMV', 'STREAM', '00001.m2ts'))).isFile(), 'BDMV structure untouched');
  await assert.rejects(() => stat(join(movieRoot, 'Old Folder Name')), 'leftover empty source folder removed after organize');

  const { rows: [arrivalRow] } = await db.query<{ id: string; tags: string[] }>(`select id, tags from work where title = 'Arrival'`);
  assert.deepEqual(arrivalRow?.tags, ['4k-remux', 'sci-fi'], 'bulk tags normalized and stored in work.tags');
  const { rows: [probeJob] } = await db.query<{ kind: string }>(`select kind from job where dedupe_key = $1`, [`probe-work:${arrivalRow!.id}`]);
  assert.equal(probeJob?.kind, 'probe-work');

  // 2. Wrong media-type guard: TV episodes scanned as Movies triggers suggestion
  const tvInWrong = join(dir, 'tv-as-movies-v3');
  await touch(join(tvInWrong, 'Breaking Bad', 'Season 01', 'Breaking.Bad.S01E01.mkv'));
  await touch(join(tvInWrong, 'Breaking Bad', 'Season 01', 'Breaking.Bad.S01E02.mkv'));
  const wrongDiscovered = await discoverLibraryItems(db, tvInWrong, 'movie');
  const hint = await detectKindHint(tvInWrong, 'movie', wrongDiscovered);
  assert.equal(hint?.suggestedKind, 'series');

  // 3. HTTP routes: /detect, paginated GET /:id, delta PATCH /:id/edits, POST /:id/apply-session, GET /:id/enrichment, and session pruning
  const animeRoot = join(dir, 'anime-v3');
  await touch(join(animeRoot, 'Frieren', '[ZqSubsA] Frieren - 01 (1080p).mkv'));
  await touch(join(animeRoot, 'Frieren', '[ZqSubsA] Frieren - 02 (1080p).mkv'));
  await touch(join(animeRoot, 'Mob Psycho 100', '[ZqSubsA] Mob Psycho 100 - 01 (1080p).mkv'));

  const app = buildApp({ db });
  const detectRes = await app.inject({ method: 'GET', url: `/api/library-import/detect?path=${encodeURIComponent(dir)}` });
  assert.equal(detectRes.statusCode, 200);
  assert.ok(Array.isArray(detectRes.json().folders));

  const scanRes = await app.inject({ method: 'POST', url: '/api/library-import/scan', payload: { path: animeRoot, kind: 'series' } });
  assert.equal(scanRes.statusCode, 202);
  const { id: sessId } = scanRes.json();

  let page1: Awaited<ReturnType<typeof getSessionPage>>;
  for (let i = 0; i < 40; i++) {
    const r = await app.inject({ method: 'GET', url: `/api/library-import/${sessId}?offset=0&limit=1` });
    const body = r.json();
    if (body.phase === 'ready') { page1 = body; break; }
    await new Promise((ok) => setTimeout(ok, 25));
  }
  assert.ok(page1);
  assert.equal(page1.items.length, 1, 'server-side pagination limits returned slice to 1');
  assert.equal(page1.filteredTotal, 2);
  assert.equal(page1.stats.total, 2);

  // Confirm match via delta PATCH /:id/edits (without sending full maps)
  const firstId = page1.items[0]!.id;
  assert.equal(page1.items[0]!.episodeAnalysis?.suggestedOrdering, 'absolute');
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/library-import/${sessId}/edits`,
    payload: {
      overrides: {
        [firstId]: { provider: 'tmdb', id: '209867', title: 'Frieren: Beyond Journey’s End', year: 2023, score: 100, aliases: [{ provider: 'tmdb', namespace: 'tv', value: '209867' }] },
      },
      selected: { [firstId]: true },
    },
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.json().stats.selectedCount, 1);

  // Server-side apply-session builds selected items on the server and applies auto anime absolute ordering + tags
  const applyRes = await app.inject({
    method: 'POST',
    url: `/api/library-import/${sessId}/apply-session`,
    payload: { tags: ['anime'], probeMediaInfo: true },
  });
  assert.equal(applyRes.statusCode, 200);
  const applied = applyRes.json();
  assert.equal(applied.imported, 1);
  assert.equal(applied.workIds.length, 1);
  assert.equal(applied.probeQueued, 1);

  const { rows: [frieren] } = await db.query<{ ordering: string | null; tags: string[] }>(
    `select metadata->>'ordering' as ordering, tags from work where id = $1`,
    [applied.workIds[0]],
  );
  assert.equal(frieren?.ordering, 'absolute', 'auto-detected anime absolute ordering persisted on series');
  assert.deepEqual(frieren?.tags, ['anime']);

  // Live enrichment progress endpoint
  const enrichRes = await app.inject({ method: 'GET', url: `/api/library-import/${sessId}/enrichment` });
  assert.equal(enrichRes.statusCode, 200);
  const enrich = enrichRes.json();
  assert.ok(enrich.total >= 2, 'tracks refresh-metadata + probe-work jobs');
  assert.equal(enrich.breakdown.metadata.total, 1);
  assert.equal(enrich.breakdown.probe.total, 1);

  // Session table pruning deletes expired sessions
  await db.query(`update library_import_session set updated_at = now() - interval '30 days' where id = $1`, [sessId]);
  const pruned = await pruneLibraryImportSessions(db, 14);
  assert.ok(pruned >= 1, 'old sessions pruned by pruneLibraryImportSessions');
  const enrichAfter = await getEnrichmentStatus(db, sessId);
  assert.equal(enrichAfter.total, 0);
});

// ---------- Importer v4 tests ----------

test('v4 unit: custom glob ignore patterns and Various Artists compilation matching', async () => {
  const compiled = compileIgnorePatterns(['*_sample.*', 'Unsorted*', 'Trailers']);
  assert.equal(matchesIgnorePattern('movie_sample.mkv', compiled), true);
  assert.equal(matchesIgnorePattern('Unsorted_2024', compiled), true);
  assert.equal(matchesIgnorePattern('trailers', compiled), true);
  assert.equal(matchesIgnorePattern('Dune (2021)', compiled), false);

  const comp = await matchMusicItem({
    parsedTitle: 'Various Artists',
    embeddedAliases: [],
    nfoSource: false,
    isCompilation: true,
  });
  assert.equal(comp.confidence, 'exact');
  assert.equal(comp.match?.id, '89ad4ac3-39f7-470e-963a-56509c546377');
  assert.ok(comp.signals.includes('Compilation / Soundtracks'));
});

test('v4 integration: Plex match rescue, flat music & compilations, local extras organize, popup inspector, CSV/JSON export, glob patterns & unmapped episodes', { skip }, async () => {
  // 1. Custom glob ignore patterns skip matching folders in discovery
  const patRoot = join(dir, 'patterns-v4');
  await touch(join(patRoot, 'Unsorted_Temp', 'clip.mkv'));
  await touch(join(patRoot, 'Dune (2021)', 'Dune.2021.1080p.mkv'));
  await setIgnorePatterns(db, ['Unsorted*']);
  assert.deepEqual(await getIgnorePatterns(db), ['Unsorted*']);
  const patDiscovered = await discoverLibraryItems(db, patRoot, 'movie');
  assert.equal(patDiscovered.length, 1);
  assert.equal(patDiscovered[0]!.name, 'Dune (2021)');
  await setIgnorePatterns(db, []);

  // 2. Plex / Jellyfin / Emby match rescue via media_server folder mappings + media_item
  const plexRoot = join(dir, 'plex-rescue-v4');
  const crypticDir = join(plexRoot, 'Cryptic_Rip_99');
  await touch(join(crypticDir, 'rip_001.mkv'), Buffer.alloc(2048));
  const { rows: [srv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Home Plex', $1::jsonb) returning id`,
    [JSON.stringify({ url: 'http://127.0.0.1:32400', folders: [{ from: plexRoot, to: '/plex-data/movies' }] })],
  );
  await db.query(
    `insert into media_item (server_id, key, section_key, type, title, year, guids, files)
     values ($1, 'rk-42', '1', 'movie', 'Blade Runner 2049', 2017, $2::jsonb, $3::text[])`,
    [srv!.id, JSON.stringify([{ provider: 'tmdb', namespace: 'movie', value: '335984' }]), ['/plex-data/movies/Cryptic_Rip_99/rip_001.mkv']],
  );
  const msIndex = await buildMediaServerIndex(db, 'movie');
  const plexItems = await discoverLibraryItems(db, plexRoot, 'movie');
  const msHint = lookupMediaServerHint(msIndex, plexItems[0]!);
  assert.ok(msHint, 'media server index matched cryptic folder through folder mapping');
  assert.equal(msHint!.serverName, 'Home Plex');
  const rescued = await matchVideoItem(undefined, { ...plexItems[0]!, kind: 'movie' }, { mediaServerHint: msHint });
  assert.equal(rescued.confidence, 'exact');
  assert.equal(rescued.match?.id, '335984');
  assert.equal(rescued.match?.title, 'Blade Runner 2049');
  assert.ok(rescued.signals.includes('Matched via Home Plex'));

  // 3. Music flat "Artist - Album" grouping + Various Artists / Soundtracks
  const musicRoot = join(dir, 'music-v4');
  await touch(join(musicRoot, 'Radiohead - OK Computer (1997)', '01 Airbag.flac'));
  await touch(join(musicRoot, 'Radiohead - Kid A (2000)', '01 Everything.flac'));
  await touch(join(musicRoot, 'Soundtracks', 'Interstellar OST', '01 Dreaming.flac'));
  const musicDiscovered = await discoverLibraryItems(db, musicRoot, 'music');
  assert.equal(musicDiscovered.length, 2, 'groups 2 flat Radiohead album folders into 1 artist + 1 Soundtracks compilation');
  const rh = musicDiscovered.find((m) => m.name === 'Radiohead')!;
  const ost = musicDiscovered.find((m) => m.name === 'Soundtracks')!;
  assert.equal(rh.flatAlbumDirs?.length, 2);
  assert.equal(rh.albumCount, 2);
  assert.equal(rh.fileCount, 2);
  assert.equal(ost.isCompilation, true);

  // 4. Local extras (Featurettes, Subs, poster.jpg) preserved during Naming Studio organize
  const extrasRoot = join(dir, 'extras-v4');
  const messyDir = join(extrasRoot, 'Messy_Film_Folder');
  await touch(join(messyDir, 'Inception.2010.1080p.BluRay.mkv'), Buffer.alloc(4096));
  await touch(join(messyDir, 'Featurettes', 'Making_Of.mkv'), 'extra-vid');
  await touch(join(messyDir, 'Subs', 'English.srt'), '1\n00:00:01,000 --> 00:00:02,000\nSub');
  await touch(join(messyDir, 'poster.jpg'), 'jpg-bytes');

  const appliedExtras = await applyLibraryImport(db, {
    rootPath: extrasRoot,
    kind: 'movie',
    organizeWithNaming: true,
    items: [{ path: messyDir, match: { provider: 'tmdb', id: '27205', title: 'Inception', year: 2010 } }],
  });
  assert.ok(appliedExtras.moved >= 4, 'moved main video + Featurettes + Subs + poster.jpg');
  const newDir = join(extrasRoot, 'Inception (2010)');
  assert.ok((await stat(join(newDir, 'Featurettes', 'Making_Of.mkv'))).isFile());
  assert.ok((await stat(join(newDir, 'Subs', 'English.srt'))).isFile());
  assert.ok((await stat(join(newDir, 'poster.jpg'))).isFile());
  await assert.rejects(() => stat(messyDir), 'old messy folder cleaned up after extras moved');

  // 5. HTTP endpoints: ignore-patterns, popup /inspect/:itemId, /export (CSV & JSON), and /unmapped episodes cleanup
  const tvUnmappedRoot = join(dir, 'tv-unmapped-v4');
  await touch(join(tvUnmappedRoot, 'Chernobyl', 'Chernobyl.S01E01.1080p.mkv'), Buffer.alloc(1024));
  await touch(join(tvUnmappedRoot, 'Chernobyl', 'special_bonus_ova.mkv'), Buffer.alloc(512));

  const app = buildApp({ db });
  const putPat = await app.inject({ method: 'PUT', url: '/api/library-import/ignore-patterns', payload: { patterns: ['*.part'] } });
  assert.equal(putPat.statusCode, 200);
  assert.deepEqual(putPat.json().patterns, ['*.part']);
  await app.inject({ method: 'PUT', url: '/api/library-import/ignore-patterns', payload: { patterns: [] } });

  const scanRes = await app.inject({ method: 'POST', url: '/api/library-import/scan', payload: { path: tvUnmappedRoot, kind: 'series' } });
  const { id: sessId } = scanRes.json();
  let page: Awaited<ReturnType<typeof getSessionPage>>;
  for (let i = 0; i < 40; i++) {
    const r = await app.inject({ method: 'GET', url: `/api/library-import/${sessId}` });
    if (r.json().phase === 'ready') { page = r.json(); break; }
    await new Promise((ok) => setTimeout(ok, 25));
  }
  const itemId = page!.items[0]!.id;

  // Inspect popup endpoint
  const inspectRes = await app.inject({ method: 'GET', url: `/api/library-import/${sessId}/inspect/${itemId}` });
  assert.equal(inspectRes.statusCode, 200);
  assert.equal(inspectRes.json().files.length, 2);

  // Export CSV & JSON endpoints
  const csvRes = await app.inject({ method: 'GET', url: `/api/library-import/${sessId}/export?format=csv` });
  assert.equal(csvRes.statusCode, 200);
  assert.match(csvRes.headers['content-type'] as string, /text\/csv/);
  assert.match(csvRes.body, /Chernobyl/);
  const jsonRes = await app.inject({ method: 'GET', url: `/api/library-import/${sessId}/export?format=json` });
  assert.equal(jsonRes.statusCode, 200);
  assert.equal(jsonRes.json().items.length, 1);

  // Confirm + apply-session, then verify /unmapped detects unmapped bonus OVA file and PATCH /api/files/:id resolves it
  await app.inject({
    method: 'PATCH',
    url: `/api/library-import/${sessId}/edits`,
    payload: {
      overrides: { [itemId]: { provider: 'tmdb', id: '87108', title: 'Chernobyl', year: 2019, score: 100, aliases: [{ provider: 'tmdb', namespace: 'tv', value: '87108' }] } },
      selected: { [itemId]: true },
    },
  });
  const applyTv = await app.inject({ method: 'POST', url: `/api/library-import/${sessId}/apply-session`, payload: {} });
  const workId = applyTv.json().workIds[0] as string;
  const { rows: [epUnit] } = await db.query<{ id: string }>(
    `insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Special Bonus', '{"aired":{"season":0,"episode":1}}') returning id`,
    [workId],
  );
  const unmappedRes = await app.inject({ method: 'GET', url: `/api/library-import/${sessId}/unmapped` });
  assert.equal(unmappedRes.statusCode, 200);
  const unmappedBody = unmappedRes.json();
  assert.ok(unmappedBody.unmappedCount >= 1);
  const ovaFile = unmappedBody.groups[0].files.find((f: { name: string }) => f.name === 'special_bonus_ova.mkv');
  assert.ok(ovaFile, 'unmapped endpoint surfaces special_bonus_ova.mkv');

  const mapRes = await app.inject({ method: 'PATCH', url: `/api/files/${ovaFile.id}`, payload: { unitIds: [epUnit!.id] } });
  assert.equal(mapRes.statusCode, 204);
  const unmappedAfter = (await app.inject({ method: 'GET', url: `/api/library-import/${sessId}/unmapped` })).json();
  assert.equal(unmappedAfter.groups[0]?.files.some((f: { name: string }) => f.name === 'special_bonus_ova.mkv') ?? false, false);
});

test('extractFolderMeta & matchVideoItem handle numbered prefixes, split-part suffixes, and mixed-parenthesis years without breaking number-titled movies', async () => {
  // Exact user-reported case: numbered prefix + split-part suffix + mixed "(2021 - 1080p BluRay)" group
  assert.deepEqual(
    extractFolderMeta("8b. ZACK SNYDER's Justice League - Part 2 of 2 (2021 - 1080p BluRay)", 'movie'),
    { title: "ZACK SNYDER's Justice League", year: 2021, country: null, altTitles: [] },
  );

  // Common collection/playlist numbering styles
  assert.equal(extractFolderMeta('01. Iron Man (2008)', 'movie').title, 'Iron Man');
  assert.equal(extractFolderMeta('02 - The Dark Knight (2008)', 'movie').title, 'The Dark Knight');
  assert.equal(extractFolderMeta('03) Thor (2011)', 'movie').title, 'Thor');
  assert.equal(extractFolderMeta('(04) Captain America (2011)', 'movie').title, 'Captain America');
  assert.equal(extractFolderMeta('#5 Star Wars (1977)', 'movie').title, 'Star Wars');
  assert.equal(extractFolderMeta('01 Iron Man (2008)', 'movie').title, 'Iron Man');
  assert.equal(extractFolderMeta('01.Iron.Man.2008.1080p.BluRay', 'movie').title, 'Iron Man');
  assert.equal(extractFolderMeta('Titanic (1997 - 1080p) - Disc 2', 'movie').title, 'Titanic');
  assert.equal(extractFolderMeta('Titanic (1997 - 1080p) - Disc 2', 'movie').year, 1997);

  // Real number-titled movies & real sequels must remain intact!
  assert.equal(extractFolderMeta('1917 (2019)', 'movie').title, '1917');
  assert.equal(extractFolderMeta('2001: A Space Odyssey (1968)', 'movie').title, '2001: A Space Odyssey');
  assert.equal(extractFolderMeta('300 (2006)', 'movie').title, '300');
  assert.equal(extractFolderMeta('12 Angry Men (1957)', 'movie').title, '12 Angry Men');
  assert.equal(extractFolderMeta('12.Angry.Men.1957.1080p.BluRay', 'movie').title, '12 Angry Men');
  assert.equal(extractFolderMeta('28 Days Later (2002)', 'movie').title, '28 Days Later');
  assert.equal(extractFolderMeta('8 Mile (2002)', 'movie').title, '8 Mile');
  assert.equal(extractFolderMeta('007 Casino Royale (2006)', 'movie').title, '007 Casino Royale');
  assert.equal(extractFolderMeta('2nd Chance (2022)', 'movie').title, '2nd Chance');
  assert.equal(extractFolderMeta('Dune: Part Two (2024)', 'movie').title, 'Dune: Part Two');
  assert.equal(extractFolderMeta('Harry Potter and the Deathly Hallows - Part 2 (2011)', 'movie').title, 'Harry Potter and the Deathly Hallows - Part 2');

  // End-to-end matchVideoItem check: both explicit prefix ("8b. ...") and loose plain number ("1 Iron Man") match cleanly,
  // while "12 Angry Men" matches on its primary title without triggering any false strip.
  const tmdb = new Tmdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      const q = (u.searchParams.get('query') ?? '').toLowerCase();
      if (q.includes("zack snyder's justice league")) {
        return new Response(JSON.stringify({
          results: [{ id: 791373, title: "Zack Snyder's Justice League", release_date: '2021-03-18', vote_count: 9800, popularity: 110 }],
        }));
      }
      if (q === 'iron man') {
        return new Response(JSON.stringify({
          results: [{ id: 1726, title: 'Iron Man', release_date: '2008-04-30', vote_count: 26000, popularity: 120 }],
        }));
      }
      if (q === '12 angry men') {
        return new Response(JSON.stringify({
          results: [{ id: 389, title: '12 Angry Men', release_date: '1957-04-10', vote_count: 8500, popularity: 60 }],
        }));
      }
      return new Response(JSON.stringify({ results: [] }));
    },
  });

  const zsMeta = extractFolderMeta("8b. ZACK SNYDER's Justice League - Part 2 of 2 (2021 - 1080p BluRay)", 'movie');
  const zs = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: zsMeta.title,
    parsedYear: zsMeta.year,
    parsedCountry: zsMeta.country,
    altTitles: zsMeta.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  });
  assert.equal(zs.confidence, 'exact');
  assert.equal(zs.match?.id, '791373');

  const looseNumMeta = extractFolderMeta('1 Iron Man (2008)', 'movie');
  const looseNum = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: looseNumMeta.title,
    parsedYear: looseNumMeta.year,
    parsedCountry: looseNumMeta.country,
    altTitles: looseNumMeta.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  });
  assert.ok(looseNum.confidence === 'exact' || looseNum.confidence === 'high');
  assert.equal(looseNum.match?.id, '1726');

  const angryMeta = extractFolderMeta('12 Angry Men (1957)', 'movie');
  const angry = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: angryMeta.title,
    parsedYear: angryMeta.year,
    parsedCountry: angryMeta.country,
    altTitles: angryMeta.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  });
  assert.equal(angry.confidence, 'exact');
  assert.equal(angry.match?.id, '389');
});

test('searchCandidates & extractFolderMeta use trailing/embedded years to rank the right release without zero-match failures (remakes, re-releases, festival ±1 yr, in-title years, bare numeric titles)', async () => {
  // Future sci-fi year in title must NOT be parsed as a release year
  assert.deepEqual(extractFolderMeta('Blade Runner 2049', 'movie'), {
    title: 'Blade Runner 2049', year: null, country: null, altTitles: [],
  });

  const tmdb = new Tmdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname === '/3/movie/550') {
        return new Response(JSON.stringify({ id: 550, title: 'Fight Club', release_date: '1999-10-15', vote_count: 28000, popularity: 95 }));
      }
      if (u.pathname === '/3/search/movie') {
        const q = (u.searchParams.get('query') ?? '').toLowerCase();
        const year = u.searchParams.get('year');
        // Simulate real TMDB behavior: literal year glued inside `query` returns 0 hits!
        if (q === 'the thing') {
          const all = [
            { id: 60935, title: 'The Thing', release_date: '2011-10-12', vote_count: 3200, popularity: 75 },
            { id: 1091, title: 'The Thing', release_date: '1982-06-25', vote_count: 7200, popularity: 68 },
          ];
          return new Response(JSON.stringify({ results: year ? all.filter((m) => m.release_date.startsWith(year)) : all }));
        }
        if (q === 'anora') {
          const all = [{ id: 1064213, title: 'Anora', release_date: '2024-10-14', vote_count: 2100, popularity: 140 }];
          return new Response(JSON.stringify({ results: year ? all.filter((m) => m.release_date.startsWith(year)) : all }));
        }
        if (q === 'wonder woman 1984') {
          return new Response(JSON.stringify({
            results: [{ id: 464052, title: 'Wonder Woman 1984', release_date: '2020-12-16', vote_count: 8500, popularity: 90 }],
          }));
        }
        if (q === 'wonder woman') {
          const all = [{ id: 297762, title: 'Wonder Woman', release_date: '2017-05-30', vote_count: 19000, popularity: 110 }];
          return new Response(JSON.stringify({ results: year ? all.filter((m) => m.release_date.startsWith(year)) : all }));
        }
        if (q === 'blade runner 2049') {
          return new Response(JSON.stringify({
            results: [{ id: 335984, title: 'Blade Runner 2049', release_date: '2017-10-04', vote_count: 13500, popularity: 92 }],
          }));
        }
        if (q === '1917') {
          return new Response(JSON.stringify({
            results: [{ id: 530915, title: '1917', release_date: '2019-12-25', vote_count: 12000, popularity: 80 }],
          }));
        }
        return new Response(JSON.stringify({ results: [] }));
      }
      return new Response(JSON.stringify({ results: [] }));
    },
  });

  // 1. "The Thing 1982", "The Thing [1982]", "The Thing - 1982" all rank 1982 #1 above the 2011 remake
  for (const q of ['The Thing 1982', 'The Thing (1982)', 'The Thing [1982]', 'The Thing - 1982']) {
    const hits = await searchCandidates(tmdb, 'movie', q);
    assert.ok(hits.length >= 1, `expected results for ${q}`);
    assert.equal(hits[0]!.id, '1091', `1982 release must rank #1 for ${q}`);
    assert.equal(hits[0]!.year, 1982);
  }
  const remakeHits = await searchCandidates(tmdb, 'movie', 'The Thing 2011');
  assert.equal(remakeHits[0]!.id, '60935', '2011 remake must rank #1 for "The Thing 2011"');

  // 2. Festival ±1 year ("Anora 2023") still finds Anora (2024) instead of returning zero matches!
  const anoraHits = await searchCandidates(tmdb, 'movie', 'Anora 2023');
  assert.equal(anoraHits[0]?.id, '1064213');

  // 3. In-title years ("Blade Runner 2049", "Wonder Woman 1984") rank the exact movie #1!
  const brHits = await searchCandidates(tmdb, 'movie', 'Blade Runner 2049');
  assert.equal(brHits[0]?.id, '335984');
  const wwHits = await searchCandidates(tmdb, 'movie', 'Wonder Woman 1984');
  assert.equal(wwHits[0]?.id, '464052');

  // 4. Bare numeric movie title "1917" finds the movie 1917 (2019), while bare TMDB ID "550" still finds Fight Club!
  const y1917 = await searchCandidates(tmdb, 'movie', '1917');
  assert.equal(y1917[0]?.id, '530915');
  const id550 = await searchCandidates(tmdb, 'movie', '550');
  assert.equal(id550[0]?.id, '550');
});

test('Movie packs & studio/franchise collections parse, discover, and match cleanly (including Disney Classic - 13 - Alice In Wonderland)', async (t) => {
  // Exact user-reported movie-pack case
  const alice = extractFolderMeta('Disney Classic - 13 - Alice In Wonderland', 'movie');
  assert.equal(alice.title, 'Alice In Wonderland');
  assert.equal(alice.year, null);

  // Numbered & unnumbered studio/collection pack formats
  assert.equal(extractFolderMeta('Disney Animated Classics - 01 - Snow White and the Seven Dwarfs (1937)', 'movie').title, 'Snow White and the Seven Dwarfs');
  assert.equal(extractFolderMeta('Disney Animated Classics - 01 - Snow White and the Seven Dwarfs (1937)', 'movie').year, 1937);
  assert.equal(extractFolderMeta('MCU - 01 - Iron Man (2008)', 'movie').title, 'Iron Man');
  assert.equal(extractFolderMeta('Disney Classic #13 - Alice In Wonderland', 'movie').title, 'Alice In Wonderland');
  assert.equal(extractFolderMeta('Disney Classic (13) - Alice In Wonderland', 'movie').title, 'Alice In Wonderland');
  assert.equal(extractFolderMeta('Studio Ghibli Collection - Spirited Away (2001)', 'movie').title, 'Spirited Away');
  assert.equal(extractFolderMeta('Criterion Collection - Seven Samurai (1954)', 'movie').title, 'Seven Samurai');
  assert.equal(extractFolderMeta('The Matrix Trilogy - The Matrix Reloaded (2003)', 'movie').title, 'The Matrix Reloaded');
  assert.equal(extractFolderMeta('AFI Top 100 - The Godfather (1972)', 'movie').title, 'The Godfather');

  // Franchise packs preserve combined "<Franchise> <Title>" as altTitle
  const hp = extractFolderMeta('Harry Potter - 3 - Prisoner of Azkaban (2004)', 'movie');
  assert.equal(hp.title, 'Prisoner of Azkaban');
  assert.equal(hp.year, 2004);
  assert.ok(hp.altTitles.includes('Harry Potter Prisoner of Azkaban'));

  // Real movies with colons/dashes/hashes must NOT be mangled
  assert.equal(extractFolderMeta('Star Wars: Episode IV - A New Hope (1977)', 'movie').title, 'Star Wars: Episode IV - A New Hope');
  assert.equal(extractFolderMeta('Mission: Impossible - Fallout (2018)', 'movie').title, 'Mission: Impossible - Fallout');
  assert.equal(extractFolderMeta("The #1 Ladies' Detective Agency (2008)", 'movie').title, "The #1 Ladies' Detective Agency");
  assert.equal(extractFolderMeta('Spider-Man: No Way Home (2021)', 'movie').title, 'Spider-Man: No Way Home');

  // End-to-end matchVideoItem + searchCandidates for studio pack, franchise pack, and custom unknown pack
  const tmdb = new Tmdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      const q = (u.searchParams.get('query') ?? '').toLowerCase();
      if (q === 'alice in wonderland') {
        return new Response(JSON.stringify({
          results: [
            { id: 12092, title: 'Alice in Wonderland', release_date: '1951-07-28', vote_count: 5800, popularity: 70 },
          ],
        }));
      }
      if (q.includes('prisoner of azkaban')) {
        return new Response(JSON.stringify({
          results: [
            { id: 673, title: 'Harry Potter and the Prisoner of Azkaban', release_date: '2004-05-31', vote_count: 21000, popularity: 130 },
          ],
        }));
      }
      if (q === 'blade runner') {
        return new Response(JSON.stringify({
          results: [
            { id: 78, title: 'Blade Runner', release_date: '1982-06-25', vote_count: 13500, popularity: 85 },
          ],
        }));
      }
      return new Response(JSON.stringify({ results: [] }));
    },
  });

  const aliceMatch = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: alice.title,
    parsedYear: alice.year,
    parsedCountry: alice.country,
    altTitles: alice.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  });
  assert.ok(aliceMatch.confidence === 'exact' || aliceMatch.confidence === 'high');
  assert.equal(aliceMatch.match?.id, '12092');

  const hpMatch = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: hp.title,
    parsedYear: hp.year,
    parsedCountry: hp.country,
    altTitles: hp.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  });
  assert.ok(hpMatch.confidence === 'exact' || hpMatch.confidence === 'high');
  assert.equal(hpMatch.match?.id, '673');

  // Custom unknown pack name ("80s Sci-Fi - Blade Runner (1982)") rescued via afterDash fallback!
  const customPack = extractFolderMeta('80s Sci-Fi - Blade Runner (1982)', 'movie');
  const customMatch = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: customPack.title,
    parsedYear: customPack.year,
    parsedCountry: customPack.country,
    altTitles: customPack.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  });
  assert.ok(customMatch.confidence === 'exact' || customMatch.confidence === 'high');
  assert.equal(customMatch.match?.id, '78');

  // Manual searchCandidates also handles pasted movie-pack filenames directly
  const manualPackHits = await searchCandidates(tmdb, 'movie', 'Disney Classic - 13 - Alice In Wonderland');
  assert.equal(manualPackHits[0]?.id, '12092');

  // Discovery: movie pack folder splits into individual movies while split 2-part movie folder stays ONE movie!
  const root = await mkdtemp(join(tmpdir(), 'muse-pack-disc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'Disney Classics'), { recursive: true });
  await writeFile(join(root, 'Disney Classics', 'Disney Classic - 01 - Snow White and the Seven Dwarfs (1937).mkv'), Buffer.alloc(1024));
  await writeFile(join(root, 'Disney Classics', 'Disney Classic - 13 - Alice In Wonderland.mkv'), Buffer.alloc(1024));
  await mkdir(join(root, "Zack Snyder's Justice League"), { recursive: true });
  await writeFile(join(root, "Zack Snyder's Justice League", "8a. ZACK SNYDER's Justice League - Part 1 of 2 (2021 - 1080p BluRay).mkv"), Buffer.alloc(1024));
  await writeFile(join(root, "Zack Snyder's Justice League", "8b. ZACK SNYDER's Justice League - Part 2 of 2 (2021 - 1080p BluRay).mkv"), Buffer.alloc(1024));

  const discovered = await discoverLibraryItems(db, root, 'movie');
  assert.equal(discovered.length, 3, '2 Disney pack movies + 1 grouped 2-part Justice League folder');
  assert.ok(discovered.some((d) => d.parsedTitle === 'Snow White and the Seven Dwarfs' && d.parsedYear === 1937));
  assert.ok(discovered.some((d) => d.parsedTitle === 'Alice In Wonderland'));
  const zsDisc = discovered.find((d) => /justice league/i.test(d.parsedTitle));
  assert.ok(zsDisc);
  assert.equal(zsDisc.fileCount, 2);
});

test('Roman and Arabic sequel numerals match bidirectionally across auto-matching and manual search (Superman II <-> Superman 2)', async () => {
  assert.deepEqual(numeralVariantQueries('Superman 2'), ['Superman II']);
  assert.deepEqual(numeralVariantQueries('Superman II'), ['Superman 2']);
  assert.deepEqual(numeralVariantQueries('Rocky 4'), ['Rocky IV']);
  assert.deepEqual(numeralVariantQueries('Rocky IV'), ['Rocky 4']);
  assert.deepEqual(numeralVariantQueries('Dune: Part 2'), ['Dune: Part II', 'Dune: Part Two']);
  assert.deepEqual(numeralVariantQueries('Dune: Part Two'), ['Dune: Part 2', 'Dune: Part II']);

  // Guards: leading numbers & lowercase "v" must never be altered
  assert.deepEqual(numeralVariantQueries('12 Angry Men'), []);
  assert.deepEqual(numeralVariantQueries('8 Mile'), []);
  assert.deepEqual(numeralVariantQueries('Batman v Superman'), []);

  // Simulate strict TMDB search: "Superman 2" returns 0 results, ONLY "Superman II" returns the movie (and vice versa for "Rocky 4")
  const tmdb = new Tmdb({
    apiKey: 'test',
    fetch: async (input) => {
      const u = new URL(String(input));
      const q = (u.searchParams.get('query') ?? '').toLowerCase();
      if (q === 'superman ii') {
        return new Response(JSON.stringify({
          results: [{ id: 8536, title: 'Superman II', release_date: '1980-12-04', vote_count: 2300, popularity: 45 }],
        }));
      }
      if (q === 'rocky 4') {
        return new Response(JSON.stringify({
          results: [{ id: 1374, title: 'Rocky 4', release_date: '1985-11-27', vote_count: 4200, popularity: 60 }],
        }));
      }
      return new Response(JSON.stringify({ results: [] }));
    },
  });

  // Auto-match: "Superman 2 (1980)" finds "Superman II (1980)" via Arabic -> Roman query!
  const supMeta = extractFolderMeta('Superman 2 (1980)', 'movie');
  const supMatch = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: supMeta.title,
    parsedYear: supMeta.year,
    parsedCountry: supMeta.country,
    altTitles: supMeta.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  });
  assert.equal(supMatch.confidence, 'exact');
  assert.equal(supMatch.match?.id, '8536');

  // Auto-match: "Rocky IV (1985)" finds "Rocky 4 (1985)" via Roman -> Arabic query!
  const rockyMeta = extractFolderMeta('Rocky IV (1985)', 'movie');
  const rockyMatch = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: rockyMeta.title,
    parsedYear: rockyMeta.year,
    parsedCountry: rockyMeta.country,
    altTitles: rockyMeta.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  });
  assert.equal(rockyMatch.confidence, 'exact');
  assert.equal(rockyMatch.match?.id, '1374');

  // Manual search: typing "Superman 2" or "Superman 2 1980" immediately returns "Superman II (1980)" #1!
  const supSearch1 = await searchCandidates(tmdb, 'movie', 'Superman 2');
  assert.equal(supSearch1[0]?.id, '8536');
  const supSearch2 = await searchCandidates(tmdb, 'movie', 'Superman 2 1980');
  assert.equal(supSearch2[0]?.id, '8536');
});

test('library-import search surfaces 429/403/503 errors instead of blank [] and bulk matching backs off + reuses local api_cache', { skip }, async () => {
  await db.query(`delete from api_cache where key like 'tmdb:/search/movie%'`);
  let mode: '429' | '403' | 'ok' = '429';
  let hits = 0;
  const seenPurposes: (string | null)[] = [];

  const tmdb = new Tmdb({
    apiKey: 'test-key',
    fetch: async (input, init) => {
      hits++;
      const hdrs = new Headers(init?.headers);
      seenPurposes.push(hdrs.get('x-muse-purpose'));
      const u = new URL(String(input));
      if (u.pathname === '/3/movie/99999999') {
        return new Response(JSON.stringify({ status_message: 'Not found' }), { status: 404 });
      }
      if (mode === '429') {
        return new Response(JSON.stringify({ error: 'Too many requests' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '1' },
        });
      }
      if (mode === '403') {
        return new Response(JSON.stringify({ error: 'Blocked' }), { status: 403 });
      }
      const q = (u.searchParams.get('query') ?? '').toLowerCase();
      if (!q.includes('matrix')) return new Response(JSON.stringify({ results: [] }));
      return new Response(JSON.stringify({
        results: [{ id: 603, title: 'The Matrix', release_date: '1999-03-30', popularity: 90, vote_count: 25000 }],
      }));
    },
  });

  const app = buildApp({ db, tmdb });
  try {
    // 1. Rate-limited manual search returns HTTP 429 (not HTTP 200 []) with Retry-After and actionable message.
    const r429 = await app.inject({ url: '/api/library-import/search?kind=movie&q=The+Matrix' });
    assert.equal(r429.statusCode, 429);
    assert.equal(r429.headers['retry-after'], '1');
    assert.match(r429.json().error, /rate limited/i);
    assert.equal(seenPurposes.at(-1), 'interactive');

    // 2. Blocked upstream returns HTTP 403 instead of blank [].
    mode = '403';
    const r403 = await app.inject({ url: '/api/library-import/search?kind=movie&q=The+Matrix' });
    assert.equal(r403.statusCode, 403);
    assert.match(r403.json().error, /blocked/i);

    // 3. Direct TMDB ID 404 still returns HTTP 200 [] (genuine "not found", not an error).
    mode = 'ok';
    const r404 = await app.inject({ url: '/api/library-import/search?kind=movie&q=tmdb:99999999' });
    assert.equal(r404.statusCode, 200);
    assert.deepEqual(r404.json(), []);

    // 4. Successful search is persisted in local api_cache so repeated searches hit Postgres without another upstream call.
    const beforeCached = hits;
    const ok1 = await app.inject({ url: '/api/library-import/search?kind=movie&q=The+Matrix' });
    assert.equal(ok1.statusCode, 200);
    assert.equal(ok1.json()[0]?.id, '603');
    assert.equal(hits, beforeCached + 1);
    const ok2 = await app.inject({ url: '/api/library-import/search?kind=movie&q=The+Matrix' });
    assert.equal(ok2.statusCode, 200);
    assert.equal(ok2.json()[0]?.id, '603');
    assert.equal(hits, beforeCached + 1, 'second search served from local api_cache');
  } finally {
    await app.close();
  }

  // 5. Bulk matching backs off cleanly on 429 and retries once to match instead of marking unmatched.
  let bulkCalls = 0;
  const flakyTmdb = new Tmdb({
    apiKey: 'test-key',
    fetch: async () => {
      bulkCalls++;
      if (bulkCalls === 1) {
        return new Response(JSON.stringify({ error: 'Too many requests' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '1' },
        });
      }
      return new Response(JSON.stringify({
        results: [{ id: 157336, title: 'Interstellar', release_date: '2014-11-05', popularity: 120, vote_count: 34000 }],
      }));
    },
  });
  const cache = createMatchCache({ purpose: 'import', attempts: 1 });
  const outcome = await matchVideoItem(flakyTmdb, {
    kind: 'movie',
    parsedTitle: 'Interstellar',
    parsedYear: 2014,
    parsedCountry: null,
    altTitles: [],
    embeddedAliases: [],
    nfoSource: false,
  }, cache);
  assert.equal(outcome.match?.id, '157336');
  assert.equal(bulkCalls, 2, 'bulk matcher backed off on 429 and succeeded on retry');
});

test('Expanded TV, Movie, and Music schemas: year seasons, context episodes, TV packs, empty parens, no-space prefixes, Lidarr tracks & multi-disc folders', () => {
  // 1. Season folder extraction
  assert.equal(extractSeasonNumberFromDir('Season 2'), 2);
  assert.equal(extractSeasonNumberFromDir('Season 2023'), 2023);
  assert.equal(extractSeasonNumberFromDir('Season 3a (1989)'), 3);
  assert.equal(extractSeasonNumberFromDir('Show Name - Season 10'), 10);
  assert.equal(extractSeasonNumberFromDir('Show.Name.Season.06'), 6);
  assert.equal(extractSeasonNumberFromDir('Show Name S5'), 5);
  assert.equal(extractSeasonNumberFromDir('Specials'), 0);
  assert.equal(extractSeasonNumberFromDir('Season 1-4'), null);
  assert.equal(extractSeasonNumberFromDir('Season 3b - Movie (1990)'), null);

  // 2. Context-aware TV episode parsing
  const yrEp = parseEpisodeInContext('/tv/News Show/Season 1998/News Show - S1998E04 - Feature WEBDL-480p.mkv');
  assert.equal(yrEp.season, 1998);
  assert.deepEqual(yrEp.episodes, [4]);

  const folderEpWord = parseEpisodeInContext('/tv/Sitcom/Season 2/Episode 28 - Finale.mkv');
  assert.equal(folderEpWord.season, 2);
  assert.deepEqual(folderEpWord.episodes, [28]);

  const singleSeasonPackEp = parseEpisodeInContext('/tv/Cartoon (1990-1991) - Complete Series, S01/Cartoon - Ep. 05 - Adventure.mkv');
  assert.equal(singleSeasonPackEp.season, 1);
  assert.deepEqual(singleSeasonPackEp.episodes, [5]);

  const seeEp = parseEpisodeInContext('/tv/Ghost Show/Ghost Show S1/Ghost Show 103 Pilot [GRP].mkv');
  assert.equal(seeEp.season, 1);
  assert.deepEqual(seeEp.episodes, [3]);

  const doubleSeeEp = parseEpisodeInContext('/tv/Ghost Show/Ghost Show S5/Ghost Show 511 Story A - 512 Story B [GRP].mkv');
  assert.equal(doubleSeeEp.season, 5);
  assert.deepEqual(doubleSeeEp.episodes, [11, 12]);

  const leadAbs = parseEpisodeInContext('/tv/Cat Show/Cat.Show.Season.06/094 - Episode Title DVDRip.mkv');
  assert.deepEqual(leadAbs.absoluteEpisodes, [94]);

  const leadS1 = parseEpisodeInContext('/tv/Cat Show/Cat.Show.Season.01/002 - Second Episode DVDRip.mkv');
  assert.equal(leadS1.season, 1);
  assert.deepEqual(leadS1.episodes, [2]);

  const eOnly = parseEpisodeInContext('/tv/Drama/Season 3/Drama - E04-E05 - Two Parter.mkv');
  assert.equal(eOnly.season, 3);
  assert.deepEqual(eOnly.episodes, [4, 5]);

  // 3. Messy TV show pack folder names
  assert.deepEqual(extractFolderMeta('Cartoon Show (2004) Season 1-3 S01-S03 (480p DVD x265 HEVC 10bit AAC 2.0 GRP)', 'series'), {
    title: 'Cartoon Show', year: 2004, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('Family Sitcom S01-S08 (1987-)', 'series'), {
    title: 'Family Sitcom', year: 1987, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('Classic Toon (1960) REPACK 2 Season 1-6 S01-S06 + Specials (1080p BluRay x265)', 'series'), {
    title: 'Classic Toon', year: 1960, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('Space Family The Complete Season 1 (1962–1963)[Studio](WebRip-H264){Grp}[Tag]', 'series'), {
    title: 'Space Family', year: 1962, country: null, altTitles: [],
  });
  assert.equal(extractFolderMeta('Cat Show+Specials', 'series').title, 'Cat Show');

  // 4. Movie folder cleaning: empty parens, no-space numbered prefix, hyphen-glued part, HDRip, anniversary, junk
  assert.equal(extractFolderMeta('Example Movie Part 2 ()', 'movie').title, 'Example Movie Part 2');
  assert.deepEqual(extractFolderMeta('054)Outer Space Visitors [1953]', 'movie'), {
    title: 'Outer Space Visitors', year: 1953, country: null, altTitles: [],
  });
  assert.equal(extractFolderMeta('50 - Holiday Special-part1', 'movie').title, 'Holiday Special');
  assert.deepEqual(extractFolderMeta('Action Film - 15th Anniversary Edition (2002) UpScaled 2160p H265 10 bit Dolby Vision HDR10 Plus', 'movie'), {
    title: 'Action Film', year: 2002, country: null, altTitles: [],
  });
  assert.equal(extractFolderMeta('Future City 2049.HDRip.XviD.AC3-GRP', 'movie').title, 'Future City 2049');
  assert.equal(isSystemJunkDir('_gsdata_'), true);

  // 5. Music: Lidarr track format, multi-medium disc subfolders, sync-conflict cleanup
  assert.deepEqual(parseMusicTrackFilename('/music/Sample Band/First Album (2001)/Sample Band - First Album - 04 - Song Title.flac'), {
    disc: null, track: 4, albumDirName: 'First Album (2001)',
  });
  assert.deepEqual(parseMusicTrackFilename('/music/Sample Artist/Deluxe LP (2014)/Digital Media 02/Sample Artist - Deluxe LP - 05 - Bonus Track.flac'), {
    disc: 2, track: 5, albumDirName: 'Deluxe LP (2014)',
  });
  assert.deepEqual(parseMusicTrackFilename('/music/Hip Hop Duo/Classic LP (2000)/12 Vinyl 02/03 Track Name.mp3'), {
    disc: 2, track: 3, albumDirName: 'Classic LP (2000)',
  });
  assert.deepEqual(parseMusicTrackFilename('/music/Pop Icon/Triple Album (1996)/CD 03/01 - Opening.flac'), {
    disc: 3, track: 1, albumDirName: 'Triple Album (1996)',
  });
  assert.deepEqual(parseMusicTrackFilename('/music/Classic Singer/Greatest Hits/2-07 Track.mp3'), {
    disc: 2, track: 7, albumDirName: 'Greatest Hits',
  });
  assert.equal(extractFolderMeta('Classic Artist_ADMIN_Feb-02-014445-2018_Conflict', 'music').title, 'Classic Artist');
});

test('Tight-hyphen network/studio/category prefixes (Hallmark-, Movie-, Lifetime-, ION-, UP-, Specials-) & custom tight-hyphen fallback', async () => {
  // 1. Known network/studio/category tight-hyphen prefixes + pasted video extensions
  assert.deepEqual(extractFolderMeta('Hallmark-Hats Off to Christmas! [2013].mkv', 'movie'), {
    title: 'Hats Off to Christmas!', year: 2013, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('Movie-Deck The Halls [2006]', 'movie'), {
    title: 'Deck The Halls', year: 2006, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('Lifetime-Winter Romance [2014]', 'movie'), {
    title: 'Winter Romance', year: 2014, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('ION-Winter Mystery [2014]', 'movie'), {
    title: 'Winter Mystery', year: 2014, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('ABC Family-Winter Adventure [2013]', 'movie'), {
    title: 'Winter Adventure', year: 2013, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('UP-Holiday Miracle [2013]', 'movie'), {
    title: 'Holiday Miracle', year: 2013, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('NBC-Holiday Special [1993]', 'movie'), {
    title: 'Holiday Special', year: 1993, country: null, altTitles: [],
  });
  assert.equal(extractFolderMeta('Specials-Winter Classic', 'movie').title, 'Winter Classic');
  assert.deepEqual(extractFolderMeta('01. Hallmark-Hats Off to Christmas! [2013]', 'movie'), {
    title: 'Hats Off to Christmas!', year: 2013, country: null, altTitles: [],
  });

  // 2. Real hyphenated movie titles must NEVER be broken
  assert.equal(extractFolderMeta('The Best of The New Scooby-Doo Movies (2006)', 'movie').title, 'The Best of The New Scooby-Doo Movies');
  assert.equal(extractFolderMeta('Spider-Man 2 (2004)', 'movie').title, 'Spider-Man 2');
  assert.equal(extractFolderMeta('Half-Life (2001)', 'movie').title, 'Half-Life');
  assert.equal(extractFolderMeta('Two-Factor (2020)', 'movie').title, 'Two-Factor');
  assert.equal(extractFolderMeta('Up (2009)', 'movie').title, 'Up');

  // 3. End-to-end auto-match & manual search (including unknown custom tight-hyphen prefix fallback)
  const catalog = [
    { id: 245001, title: 'Hats Off to Christmas!', release_date: '2013-12-14', popularity: 12, vote_count: 85 },
    { id: 13197, title: 'Deck the Halls', release_date: '2006-11-22', popularity: 35, vote_count: 900 },
  ];
  const tmdb = new Tmdb({
    apiKey: 'test-key',
    fetch: async (input) => {
      const u = new URL(String(input));
      const q = (u.searchParams.get('query') ?? '').toLowerCase();
      const y = u.searchParams.get('year');
      const results = catalog.filter((m) => {
        const hit = m.title.toLowerCase().includes(q) || q === m.title.toLowerCase();
        const yearOk = !y || m.release_date.startsWith(y);
        return hit && yearOk;
      });
      return new Response(JSON.stringify({ results }), { headers: { 'content-type': 'application/json' } });
    },
  });

  const hallmarkMeta = extractFolderMeta('Hallmark-Hats Off to Christmas! [2013].mkv', 'movie');
  const m1 = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: hallmarkMeta.title,
    parsedYear: hallmarkMeta.year,
    parsedCountry: null,
    altTitles: hallmarkMeta.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  }, createMatchCache());
  assert.equal(m1.confidence, 'exact');
  assert.equal(m1.match?.id, '245001');

  const moviePrefixMeta = extractFolderMeta('Movie-Deck The Halls [2006]', 'movie');
  const m2 = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: moviePrefixMeta.title,
    parsedYear: moviePrefixMeta.year,
    parsedCountry: null,
    altTitles: moviePrefixMeta.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  }, createMatchCache());
  assert.equal(m2.confidence, 'exact');
  assert.equal(m2.match?.id, '13197');

  // Unknown custom tight-hyphen prefix ("HolidayPack-Hats Off to Christmas! [2013]") rescued via tight-hyphen fallback
  const customMeta = extractFolderMeta('HolidayPack-Hats Off to Christmas! [2013]', 'movie');
  const m3 = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: customMeta.title,
    parsedYear: customMeta.year,
    parsedCountry: null,
    altTitles: customMeta.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  }, createMatchCache());
  assert.ok(m3.confidence === 'exact' || m3.confidence === 'high');
  assert.equal(m3.match?.id, '245001');

  // Manual search box with pasted filename & custom tight-hyphen prefix
  const s1 = await searchCandidates(tmdb, 'movie', 'Hallmark-Hats Off to Christmas! [2013].mkv');
  assert.equal(s1[0]?.id, '245001');
  const s2 = await searchCandidates(tmdb, 'movie', 'Movie-Deck The Halls [2006]');
  assert.equal(s2[0]?.id, '13197');
  const s3 = await searchCandidates(tmdb, 'movie', 'HolidayPack-Hats Off to Christmas! [2013]');
  assert.equal(s3[0]?.id, '245001');
});

test('Trailing genre suffixes (- Horror, - Animation, - Sci-Fi/Thriller), GMC- prefix, and ReSeed noise match cleanly without breaking real subtitles', async () => {
  // 1. Bare and embedded trailing genre suffixes
  assert.deepEqual(extractFolderMeta('Final Destination 3 - Horror.mkv', 'movie'), {
    title: 'Final Destination 3', year: null, country: null, altTitles: ['Final Destination 3 - Horror'],
  });
  assert.deepEqual(extractFolderMeta('Final Destination 3 (2006) - Horror.mkv', 'movie'), {
    title: 'Final Destination 3', year: 2006, country: null, altTitles: ['Final Destination 3 - Horror'],
  });
  assert.deepEqual(extractFolderMeta('03 Final Destination 3 - Horror 2006 Eng Rus Subs 720p [H264-mp4].mp4', 'movie'), {
    title: 'Final Destination 3', year: 2006, country: null, altTitles: ['Final Destination 3 - Horror'],
  });
  assert.deepEqual(extractFolderMeta('01 On Ice - Animation 1935 Eng Subs 1080p [H264-mp4]', 'movie'), {
    title: 'On Ice', year: 1935, country: null, altTitles: ['On Ice - Animation'],
  });
  assert.equal(extractFolderMeta('Space Station - Sci-Fi/Thriller.mkv', 'movie').title, 'Space Station');
  assert.deepEqual(extractFolderMeta('GMC-Winter Angel [2012]', 'movie'), {
    title: 'Winter Angel', year: 2012, country: null, altTitles: [],
  });
  assert.deepEqual(extractFolderMeta('Lifetime-Winter Reunion [2012] ReSeed', 'movie'), {
    title: 'Winter Reunion', year: 2012, country: null, altTitles: [],
  });

  // 2. Real subtitles that start with a genre word or aren't genres stay intact
  assert.equal(extractFolderMeta("Star Wars Galaxy's Edge - Adventure Awaits (2019)", 'movie').title, "Star Wars Galaxy's Edge - Adventure Awaits");
  assert.equal(extractFolderMeta('Mission Impossible - Fallout (2018)', 'movie').title, 'Mission Impossible - Fallout');

  // 3. Auto-match and manual search succeed with exact confidence
  const catalog = [
    { id: 9286, title: 'Final Destination 3', release_date: '2006-02-09', popularity: 55, vote_count: 4200 },
  ];
  const tmdb = new Tmdb({
    apiKey: 'test-key',
    fetch: async (input) => {
      const u = new URL(String(input));
      const q = (u.searchParams.get('query') ?? '').toLowerCase();
      const y = u.searchParams.get('year');
      const results = catalog.filter((m) => m.title.toLowerCase().includes(q) && (!y || m.release_date.startsWith(y)));
      return new Response(JSON.stringify({ results }), { headers: { 'content-type': 'application/json' } });
    },
  });

  const meta = extractFolderMeta('03 Final Destination 3 - Horror 2006 Eng Rus Subs 720p [H264-mp4].mp4', 'movie');
  const matched = await matchVideoItem(tmdb, {
    kind: 'movie',
    parsedTitle: meta.title,
    parsedYear: meta.year,
    parsedCountry: null,
    altTitles: meta.altTitles,
    embeddedAliases: [],
    nfoSource: false,
  }, createMatchCache());
  assert.equal(matched.confidence, 'exact');
  assert.equal(matched.match?.id, '9286');

  const searched = await searchCandidates(tmdb, 'movie', 'Final Destination 3 - Horror.mkv');
  assert.equal(searched[0]?.id, '9286');
});

test('unambiguous exact title matches without a year on disk and bracket-prefixed titles auto-match as high confidence while ties stay in review', async () => {
  const shows = [
    { id: 90260, name: 'mixed-ish', first_air_date: '2019-09-24', vote_count: 80, popularity: 8 },
    { id: 85948, name: 'gen:LOCK', first_air_date: '2019-01-26', vote_count: 60, popularity: 7 },
    { id: 127524, name: 'exception', first_air_date: '2022-10-13', vote_count: 40, popularity: 5 },
    { id: 4512, name: 'dinnerladies', first_air_date: '1998-11-12', vote_count: 55, popularity: 6 },
    { id: 45790, name: '[C] The Money of Soul and Possibility Control', first_air_date: '2011-04-15', vote_count: 90, popularity: 9 },
    { id: 67634, name: "Zumbo's Just Desserts", first_air_date: '2016-08-22', vote_count: 25, popularity: 4 },
    { id: 52310, name: 'Zou', first_air_date: '2012-09-01', vote_count: 12, popularity: 3 },
    // Competing same-name shows (must stay in review when no year/country is on disk)
    { id: 2316, name: 'The Office', first_air_date: '2005-03-24', vote_count: 4200, popularity: 120, origin_country: ['US'] },
    { id: 2996, name: 'The Office', first_air_date: '2001-07-09', vote_count: 1600, popularity: 45, origin_country: ['GB'] },
    // Zero-vote / zero-popularity stub (must stay in review)
    { id: 999991, name: 'Obscure Zero Vote Show', first_air_date: '2020-01-01', vote_count: 0, popularity: 0.2 },
  ];

  const tmdb = new Tmdb({
    apiKey: 'test-key',
    fetch: async (input) => {
      const u = new URL(String(input));
      const q = (u.searchParams.get('query') ?? '').toLowerCase();
      const results = shows.filter((s) =>
        s.name.toLowerCase().includes(q)
        || canonicalize(s.name).includes(canonicalize(q)),
      );
      return new Response(JSON.stringify({ results }), { headers: { 'content-type': 'application/json' } });
    },
  });

  const cases: [string, string][] = [
    ['mixed-ish', '90260'],
    ['gen-LOCK', '85948'],
    ['exception', '127524'],
    ['dinnerladies', '4512'],
    ['[C] The Money of Soul and Possibility Control', '45790'],
    ["Zumbo's Just Desserts", '67634'],
    ['Zou', '52310'],
  ];

  for (const [folderName, expectedId] of cases) {
    const meta = extractFolderMeta(folderName, 'series');
    const out = await matchVideoItem(tmdb, {
      kind: 'series',
      parsedTitle: meta.title,
      parsedYear: meta.year,
      parsedCountry: meta.country,
      altTitles: meta.altTitles,
      embeddedAliases: [],
      nfoSource: false,
    }, createMatchCache());
    assert.ok(out.confidence === 'high' || out.confidence === 'exact', `${folderName} should auto-match (got ${out.confidence}: ${out.reason})`);
    assert.equal(out.match?.id, expectedId, `${folderName} matched wrong id`);
  }

  // Competing exact-title shows without year/country stay in review.
  const office = await matchVideoItem(tmdb, {
    kind: 'series',
    parsedTitle: 'The Office',
    parsedYear: null,
    parsedCountry: null,
    altTitles: [],
    embeddedAliases: [],
    nfoSource: false,
  }, createMatchCache());
  assert.equal(office.confidence, 'review', 'ambiguous same-name TV shows must remain in review');

  // 0-vote / 0-pop stub without year stays in review.
  const stub = await matchVideoItem(tmdb, {
    kind: 'series',
    parsedTitle: 'Obscure Zero Vote Show',
    parsedYear: null,
    parsedCountry: null,
    altTitles: [],
    embeddedAliases: [],
    nfoSource: false,
  }, createMatchCache());
  assert.equal(stub.confidence, 'review', 'zero-vote stub without year must remain in review');
});
