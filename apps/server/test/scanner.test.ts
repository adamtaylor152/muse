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
  await touch(join(movies, 'Unknowable Film (2003)', 'x.mkv'));
  await touch(join(tv, 'Night Harbor (2024) {tvdb-1001}', 'Season 01', 'Night.Harbor.S01E01.1080p.WEB-DL.DDP5.1.H.264-GRP.mkv'));

  const { rows: [m] } = await db.query<RootFolder>(`insert into root_folder (path, kind) values ($1, 'movie') returning id, path, kind`, [movies]);
  const { rows: [t] } = await db.query<RootFolder>(`insert into root_folder (path, kind) values ($1, 'series') returning id, path, kind`, [tv]);

  const r = await scanRoot(db, tmdb, m!);
  assert.equal(r.added, 2, 'two movie files, sample and txt skipped, unknown folder not imported');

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

  const { rows: facts } = await db.query(`select facts from file where path like '%Fight.Club%'`);
  assert.equal(facts[0].facts.resolution, '1080p');
  assert.equal(facts[0].facts.source, 'bluray');
  const { rows: arrival } = await db.query(`select facts from file where path like '%Arrival%'`);
  assert.equal(arrival[0].facts.year, 2016, 'thin file names borrow facts from the folder');

  const { rows: att } = await db.query(`select title, actions from attention where resolved_at is null`);
  assert.equal(att.length, 1);
  assert.match(att[0].title, /Unknowable Film/);
  assert.equal(att[0].actions[0].action, 'match-folder');

  // A renamed file seen again (no mtime stamped) keeps the facts recorded from its release name,
  // and an already-flagged unmatched folder does not re-query TMDB on subsequent scans.
  const searchesBeforeRescan = tmdbSearchCalls;
  await db.query(`update file set mtime = null, facts = facts || '{"videoCodec":"h265","releaseGroup":"GRP"}' where path like '%Arrival%'`);
  await scanRoot(db, tmdb, m!);
  assert.equal(tmdbSearchCalls, searchesBeforeRescan, 'already-flagged unmatched folder must not re-query TMDB on rescan');
  const { rows: kept } = await db.query(`select facts from file where path like '%Arrival%'`);
  assert.equal(kept[0].facts.releaseGroup, 'GRP');

  await rm(join(movies, 'Fight Club (1999) {tmdb-550}'), { recursive: true });
  const again = await scanRoot(db, tmdb, m!);
  assert.equal(again.removed, 1);
  assert.equal((await listLibrary(db)).find((e) => e.title === 'Fight Club')?.status, 'wanted', 'the work stays, now wanted');
});
