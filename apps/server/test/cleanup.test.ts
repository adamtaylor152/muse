import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { contentKey } from '../src/cleanup.ts';
import { fromServerPath } from '../src/routes-mediaserver.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let dir: string;
const p = (...parts: string[]) => join(dir, ...parts);

test('server paths map back to MUSE paths', () => {
  assert.equal(fromServerPath('/data/movies/Dune/Dune.mkv', [{ from: '/mnt/movies', to: '/data/movies' }]), '/mnt/movies/Dune/Dune.mkv');
  assert.equal(fromServerPath('D:\\Movies\\Dune\\Dune.mkv', [{ from: '/mnt/movies', to: 'D:\\Movies' }]), '/mnt/movies/Dune/Dune.mkv');
  assert.equal(fromServerPath('/elsewhere/a.mkv', [{ from: '/mnt/movies', to: '/data/movies' }]), '/elsewhere/a.mkv');
});

test('episodes and discs filed under one movie are different content, not copies', () => {
  const key = (name: string, facts: object = {}) => contentKey(`/movies/Pack/${name}`, facts);
  assert.notEqual(key('Show - S1E02 1080p.mkv', { season: 1, episodes: [2] }), key('Show - S1E03 1080p.mkv', { season: 1, episodes: [3] }));
  assert.notEqual(key('Show - S4E01 (pt1) 1080p.mkv', { season: 4, episodes: [1] }), key('Show - S4E01 (pt2) 1080p.mkv', { season: 4, episodes: [1] }));
  assert.notEqual(key('Film.CD1.2000.DVDrip.mkv'), key('Film.CD2.2000.DVDrip.mkv'));
  assert.notEqual(key('Film Disc 1.mkv'), key('Film Disc 2.mkv'));
  // Same film, different release: still copies. A part number in the title matches itself; years and "Party" aren't parts.
  assert.equal(key('Film (2021) WEBRip-720p.mp4'), key('Film.2021.1080p.BluRay.x264.mkv'));
  assert.equal(key('Hallows Part 2 (2011) 720p.mp4'), key('Hallows.Part.2.2011.1080p.mkv'));
  assert.equal(key('Party 7 (2000).mkv'), key('Party 7 2000 DVD.mkv'));
  assert.equal(key('Party 7 (2000).mkv'), key('Other.mkv'));
});

before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('cleanup'));
  app = buildApp({ db });
  dir = await mkdtemp(join(tmpdir(), 'muse-cleanup-'));
  const files = [
    'movies/Dune (2021)/Dune.2021.720p.WEB-DL.mkv', 'movies/Dune (2021)/Dune.2021.1080p.BluRay.x264.mkv',
    'movies/Dune (2021)/Dune.2021.Directors.Cut.720p.WEB-DL.mkv',
    'tv/Severance/Severance.S01E01.720p.HDTV.mkv', 'tv/Severance/Severance.S01E01.1080p.WEB-DL.mkv', 'tv/Severance/Severance.S01E01E02.1080p.WEB-DL.mkv',
    'old/Dune.2021.480p.DVDRip.avi',
  ];
  for (const f of files) {
    await mkdir(join(dir, f, '..'), { recursive: true });
    await writeFile(p(f), 'x');
  }
  const root = (await db.query(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [p('movies')])).rows[0].id;
  const dune = (await db.query(`insert into work (kind, title, year, added_at, path, root_folder_id) values ('movie', 'Dune', 2021, now(), $1, $2) returning id`, [p('movies', 'Dune (2021)'), root])).rows[0].id;
  const sev = (await db.query(`insert into work (kind, title, year, added_at, path) values ('series', 'Severance', 2022, now(), $1) returning id`, [p('tv', 'Severance')])).rows[0].id;
  const units: string[] = [];
  for (const ep of [1, 2]) units.push((await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', $2, $3) returning id`, [sev, `E${ep}`, { aired: { season: 1, episode: ep } }])).rows[0].id);
  const file = (work: string, path: string, unitIds: string[], facts: object) =>
    db.query(`insert into file (work_id, path, size, unit_ids, release_title, facts) values ($1, $2, 2000000000, $3, $4, $5)`, [work, p(path), unitIds, path.split('/').pop(), facts]);
  const v = { hdr: [], languages: [], audioCodecs: [] };
  await file(dune, 'movies/Dune (2021)/Dune.2021.720p.WEB-DL.mkv', [], { ...v, resolution: '720p', source: 'webdl' });
  await file(dune, 'movies/Dune (2021)/Dune.2021.1080p.BluRay.x264.mkv', [], { ...v, resolution: '1080p', source: 'bluray', videoCodec: 'h264' });
  await file(dune, 'movies/Dune (2021)/Dune.2021.Directors.Cut.720p.WEB-DL.mkv', [], { ...v, resolution: '720p', source: 'webdl', edition: "Director's Cut" });
  await file(sev, 'tv/Severance/Severance.S01E01.720p.HDTV.mkv', [units[0]!], { ...v, resolution: '720p', source: 'hdtv', season: 1, episodes: [1] });
  await file(sev, 'tv/Severance/Severance.S01E01.1080p.WEB-DL.mkv', [units[0]!], { ...v, resolution: '1080p', source: 'webdl', season: 1, episodes: [1] });
  await file(sev, 'tv/Severance/Severance.S01E01E02.1080p.WEB-DL.mkv', units, { ...v, resolution: '1080p', source: 'webdl', season: 1, episodes: [1, 2] });

  // Plex sees the library under /data and also holds an old copy MUSE never imported.
  const server = (await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', $1) returning id`, [{ url: 'http://plex', folders: [{ from: dir, to: '/data' }] }])).rows[0].id;
  await db.query(`insert into media_item (server_id, key, section_key, type, title, files, work_id, match) values ($1, '10', '1', 'movie', 'Dune', $2, $3, 'matched')`,
    [server, ['/data/movies/Dune (2021)/Dune.2021.1080p.BluRay.x264.mkv', '/data/old/Dune.2021.480p.DVDRip.avi', '/data/gone/Dune.mkv'], dune]);
});

after(async () => {
  if (!url) return;
  await app.close();
  await drop();
  await rm(dir, { recursive: true, force: true });
});

test('finds extra copies and keeps the best by the quality target', { skip }, async () => {
  const res = await app.inject({ method: 'GET', url: '/api/library/duplicates' });
  assert.equal(res.statusCode, 200);
  const { groups } = res.json() as { groups: { title: string; label: string; keep: { path: string; servers: string[] }; remove: { path: string; why: string; inLibrary: boolean }[] }[] };
  // The director's cut, the two-episode file and the copy Plex lists but MUSE can't reach are not duplicates.
  assert.deepEqual(groups.map((g) => `${g.title} ${g.label}`), ['Dune ', 'Severance S01E01']);
  const [dune, sev] = groups;
  assert.equal(dune!.keep.path, p('movies/Dune (2021)/Dune.2021.1080p.BluRay.x264.mkv'));
  assert.deepEqual(dune!.keep.servers, ['Home']);
  assert.deepEqual(dune!.remove.map((r) => [r.path, r.inLibrary]).sort(), [[p('movies/Dune (2021)/Dune.2021.720p.WEB-DL.mkv'), true], [p('old/Dune.2021.480p.DVDRip.avi'), false]]);
  assert.match(dune!.remove.find((r) => r.inLibrary)!.why, /resolution/);
  assert.equal(sev!.keep.path, p('tv/Severance/Severance.S01E01.1080p.WEB-DL.mkv'));
});

test('cleaning moves only the extras to the recycle folder, and undo puts them back', { skip }, async () => {
  // A kept copy named by hand is refused: only extras move.
  const one = await app.inject({ method: 'POST', url: '/api/library/duplicates/clean', payload: { paths: [p('tv/Severance/Severance.S01E01.1080p.WEB-DL.mkv'), p('tv/Severance/Severance.S01E01.720p.HDTV.mkv')] } });
  assert.deepEqual(one.json(), { removed: 1, freedBytes: 2_000_000_000 });
  assert.ok(await stat(p('tv/Severance/Severance.S01E01.1080p.WEB-DL.mkv')));

  const all = await app.inject({ method: 'POST', url: '/api/library/duplicates/clean', payload: {} });
  assert.equal(all.json().removed, 2);
  assert.deepEqual((await readdir(p('movies/Dune (2021)'))).sort(), ['Dune.2021.1080p.BluRay.x264.mkv', 'Dune.2021.Directors.Cut.720p.WEB-DL.mkv']);
  assert.deepEqual(await readdir(p('movies/.recycle/Dune (2021)')), ['Dune.2021.720p.WEB-DL.mkv']);
  assert.deepEqual(await readdir(p('old/.recycle')), ['Dune.2021.480p.DVDRip.avi']);
  assert.equal((await db.query(`select count(*)::int as n from file`)).rows[0].n, 4);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/library/duplicates' })).json().groups, []);

  const { rows: [a] } = await db.query(`select id from activity where kind = 'cleanup' and message like '%Dune%'`);
  assert.equal((await app.inject({ method: 'POST', url: `/api/activity/${a.id}/undo` })).statusCode, 200);
  assert.ok(await stat(p('movies/Dune (2021)/Dune.2021.720p.WEB-DL.mkv')));
  assert.ok(await stat(p('old/Dune.2021.480p.DVDRip.avi')));
});
