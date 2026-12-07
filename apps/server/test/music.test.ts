import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { mapMusicFiles, musicBrainz, syncAlbumTracks } from '../src/music.ts';
import { scanRoot } from '../src/scanner.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
before(async () => { if (url) ({ db, drop } = await testDb('music')); dir = await mkdtemp(join(tmpdir(), 'muse-music-')); });
after(async () => { if (url) await drop(); await rm(dir, { recursive: true, force: true }); });

const ARTIST = '11111111-1111-1111-1111-111111111111';
const RG = '22222222-2222-2222-2222-222222222222';
const LIVE = '33333333-3333-3333-3333-333333333333';

// Stub MusicBrainz: one artist, one studio album (two tracks), one live album that must be skipped.
const mb = (async (input: string | URL) => {
  const u = new URL(String(input));
  if (u.pathname === `/ws/2/artist/${ARTIST}`) return Response.json({ id: ARTIST, name: 'Glass Harbour', 'sort-name': 'Glass Harbour' });
  if (u.pathname === '/ws/2/artist') return Response.json({ artists: [{ id: ARTIST, name: 'Glass Harbour', score: 100 }] });
  if (u.pathname === '/ws/2/release-group') return Response.json({ 'release-group-count': 2, 'release-groups': [
    { id: RG, title: 'Low Tide', 'primary-type': 'Album', 'first-release-date': '2019-03-01' },
    { id: LIVE, title: 'Low Tide Live', 'primary-type': 'Album', 'secondary-types': ['Live'], 'first-release-date': '2020-01-01' },
  ] });
  if (u.pathname === '/ws/2/release') return Response.json({ 'release-count': 1, releases: [{ id: 'r1', title: 'Low Tide', status: 'Official', date: '2019-03-01', media: [{ position: 1, 'track-count': 2, tracks: [
    { id: 't1', title: 'Undertow', number: '1', position: 1, length: 200000, recording: { id: 'rec1' } },
    { id: 't2', title: 'Breakwater', number: '2', position: 2, length: 210000, recording: { id: 'rec2' } },
  ] }] }] });
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

test('adding an artist creates studio albums, and scanned files land on the right tracks', { skip }, async () => {
  const app = buildApp({ db, fetch: mb });
  const root = join(dir, 'music');
  await mkdir(join(root, 'Glass Harbour', 'Low Tide (2019)'), { recursive: true });
  await writeFile(join(root, 'Glass Harbour', 'Low Tide (2019)', '01 Undertow.flac'), 'x');
  await writeFile(join(root, 'Glass Harbour', 'Low Tide (2019)', '02 Breakwater.flac'), 'x');
  const { rows: [r] } = await db.query(`insert into root_folder (path, kind) values ($1, 'music') returning id, path, kind`, [root]);

  const search = (await app.inject({ url: '/api/music/search?q=glass' })).json();
  assert.equal(search[0].inLibrary, false);
  const add = await app.inject({ method: 'POST', url: '/api/music/artists', payload: { mbid: ARTIST } });
  assert.equal(add.statusCode, 201);
  const artistId = add.json().id;

  const page = (await app.inject({ url: `/api/music/artists/${artistId}` })).json();
  assert.deepEqual(page.albums.map((a: { title: string }) => a.title), ['Low Tide'], 'live album skipped');
  const albumId = page.albums[0].id;
  await syncAlbumTracks(db, musicBrainz(mb), albumId);

  await scanRoot(db, undefined, r);
  const after = (await app.inject({ url: `/api/music/artists/${artistId}` })).json();
  assert.equal(after.albums[0].tracks, 2);
  assert.equal(after.albums[0].have, 2, 'both files mapped to tracks');
  assert.equal((await db.query(`select path from work where id = $1`, [artistId])).rows[0].path, join(root, 'Glass Harbour'), 'artist tied to its folder');
  assert.equal((await app.inject({ url: '/api/music/search?q=glass' })).json()[0].inLibrary, true);
  await app.close();
});

test('files without track numbers match by audio fingerprint, once', { skip }, async () => {
  const { rows: [album] } = await db.query(`insert into work (kind, title) values ('album', 'Quiet Rooms') returning id`);
  const { rows: [track] } = await db.query(`insert into unit (work_id, kind, title, numbering, metadata) values ($1, 'track', 'Hallway', '{"disc":1,"track":4}', '{"recordingMbid":"rec-4"}') returning id`, [album.id]);
  const { rows: [file] } = await db.query(`insert into file (work_id, path, size, facts) values ($1, '/m/Quiet Rooms/hallway.flac', 1, '{}') returning id`, [album.id]);
  let calls = 0;
  const fp = async () => { calls++; return [{ acoustId: 'ac-1', score: 0.95, recordings: [{ mbid: 'rec-4', title: 'Hallway', durationSec: 200, artists: [], releaseGroups: [] }] }]; };
  await mapMusicFiles(db, album.id, fp);
  assert.deepEqual((await db.query(`select unit_ids, facts->>'acoustid' as a from file where id = $1`, [file.id])).rows[0], { unit_ids: [track.id], a: 'ac-1' });
  await db.query(`update file set unit_ids = '{}' where id = $1`, [file.id]);
  await mapMusicFiles(db, album.id, fp);
  assert.equal(calls, 1, 'a file is fingerprinted only once');
});
