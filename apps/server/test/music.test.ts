import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { mapMusicFiles, musicBrainz, parseCue, syncAlbums, syncAlbumTracks } from '../src/music.ts';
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
const DELUXE = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

// Stub MusicBrainz: one artist, one studio album (two tracks), one live album that must be skipped.
const mb = (async (input: string | URL) => {
  const u = new URL(String(input));
  if (u.pathname === `/ws/2/artist/${ARTIST}`) return Response.json({ id: ARTIST, name: 'Glass Harbour', 'sort-name': 'Glass Harbour' });
  if (u.pathname === '/ws/2/artist') return Response.json({ artists: [{ id: ARTIST, name: 'Glass Harbour', score: 100 }] });
  if (u.pathname === '/ws/2/release-group') return Response.json({ 'release-group-count': 2, 'release-groups': [
    { id: RG, title: 'Low Tide', 'primary-type': 'Album', 'first-release-date': '2019-03-01' },
    { id: LIVE, title: 'Low Tide Live', 'primary-type': 'Album', 'secondary-types': ['Live'], 'first-release-date': '2020-01-01' },
  ] });
  if (u.pathname === '/ws/2/release') return Response.json({ 'release-count': 2, releases: [{ id: 'r1', title: 'Low Tide', status: 'Official', date: '2019-03-01', media: [{ position: 1, 'track-count': 2, tracks: [
    { id: 't1', title: 'Undertow', number: '1', position: 1, length: 200000, recording: { id: 'rec1' } },
    { id: 't2', title: 'Breakwater', number: '2', position: 2, length: 210000, recording: { id: 'rec2' } },
  ] }] }, { id: DELUXE, title: 'Low Tide (Deluxe)', status: 'Official', date: '2021-05-01', media: [{ position: 1, format: 'Digital Media', 'track-count': 3, tracks: [
    { id: 't1', title: 'Undertow', number: '1', position: 1, length: 200000, recording: { id: 'rec1' } },
    { id: 't2', title: 'Breakwater', number: '2', position: 2, length: 210000, recording: { id: 'rec2' } },
    { id: 't3', title: 'Riptide', number: '3', position: 3, length: 190000, recording: { id: 'rec3' } },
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

  // Picking the deluxe edition brings its extra track; the files stay matched.
  const editions = (await app.inject({ url: `/api/music/albums/${albumId}/editions` })).json();
  assert.deepEqual(editions.map((e: { title: string; current: boolean; tracks: number }) => [e.title, e.current, e.tracks]), [['Low Tide', true, 2], ['Low Tide (Deluxe)', false, 3]]);
  assert.equal((await app.inject({ method: 'PUT', url: `/api/music/albums/${albumId}/edition`, payload: { mbid: DELUXE } })).statusCode, 204);
  let al = (await app.inject({ url: `/api/music/artists/${artistId}` })).json().albums[0];
  assert.deepEqual([al.tracks, al.have], [3, 2]);
  await syncAlbumTracks(db, musicBrainz(mb), albumId);
  assert.equal((await app.inject({ url: `/api/music/artists/${artistId}` })).json().albums[0].tracks, 3, 'a chosen edition sticks on refresh');
  assert.equal((await app.inject({ method: 'PUT', url: `/api/music/albums/${albumId}/edition`, payload: { mbid: null } })).statusCode, 204);
  al = (await app.inject({ url: `/api/music/artists/${artistId}` })).json().albums[0];
  assert.deepEqual([al.tracks, al.have], [2, 2], 'back to the automatic choice');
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

test('a single-file album with a cue sheet covers every track the sheet lists', { skip }, async () => {
  const cue = ['REM GENRE Ambient', 'PERFORMER "Glass Harbour"', 'TITLE "Tide Tables"', 'FILE "Tide Tables.flac" WAVE',
    '  TRACK 01 AUDIO', '    TITLE "Neap"', '    INDEX 01 00:00:00', '  TRACK 02 AUDIO', '    TITLE "Spring"', '    INDEX 00 04:10:00', '    INDEX 01 04:12:37',
    '  TRACK 03 AUDIO', '    TITLE "Slack Water"', '    INDEX 01 09:01:00', 'FILE "bonus.flac" WAVE', '  TRACK 04 AUDIO', '    INDEX 01 00:00:00'].join('\r\n');
  assert.deepEqual(parseCue(cue, 'tide tables.flac').map((t) => [t.track, t.title, Math.round(t.startSec * 10) / 10]), [[1, 'Neap', 0], [2, 'Spring', 252.5], [3, 'Slack Water', 541]]);

  const folder = join(dir, 'cue', 'Tide Tables (2020)');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'Tide Tables.flac'), 'x');
  await writeFile(join(folder, 'Tide Tables.cue'), cue);
  const { rows: [album] } = await db.query(`insert into work (kind, title) values ('album', 'Tide Tables') returning id`);
  const ids = [];
  for (const n of [1, 2, 3, 4]) ids.push((await db.query(`insert into unit (work_id, kind, numbering) values ($1, 'track', $2) returning id`, [album.id, { disc: 1, track: n }])).rows[0].id);
  const { rows: [file] } = await db.query(`insert into file (work_id, path, size, facts) values ($1, $2, 1, '{}') returning id`, [album.id, join(folder, 'Tide Tables.flac')]);
  await mapMusicFiles(db, album.id, null);
  const row = (await db.query(`select unit_ids, jsonb_array_length(facts->'cue') as n from file where id = $1`, [file.id])).rows[0];
  assert.deepEqual([[...row.unit_ids].sort(), row.n], [ids.slice(0, 3).sort(), 3]);
});

test('MusicBrainz merges: an artist and an album asked for by old MBIDs follow to the new ones, without duplicate albums', { skip }, async () => {
  const OLD_A = 'aaaaaaaa-0000-0000-0000-000000000001', NEW_A = 'aaaaaaaa-0000-0000-0000-000000000002';
  const OLD_RG = 'bbbbbbbb-0000-0000-0000-000000000001', NEW_RG = 'bbbbbbbb-0000-0000-0000-000000000002';
  const merged = (async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.pathname.startsWith('/ws/2/artist/')) return Response.json({ id: NEW_A, name: 'Tin Lantern', 'sort-name': 'Tin Lantern' });
    if (u.pathname === `/ws/2/release-group/${OLD_RG}`) return Response.json({ id: NEW_RG, title: 'Salt Roads', 'primary-type': 'Album' });
    if (u.pathname === '/ws/2/release-group') return Response.json({ 'release-group-count': 1, 'release-groups': [{ id: NEW_RG, title: 'Salt Roads', 'primary-type': 'Album', 'first-release-date': '2018-01-01' }] });
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  const { rows: [artist] } = await db.query(`insert into work (kind, title, added_at) values ('artist', 'Tin Lantern', now()) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'artist', $1, $2)`, [OLD_A, artist.id]);
  const { rows: [album] } = await db.query(`insert into work (kind, title, added_at, metadata) values ('album', 'Salt Roads', now(), $1) returning id`, [{ parentWorkId: artist.id }]);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'release_group', $1, $2)`, [OLD_RG, album.id]);
  await db.query(`insert into file (work_id, path, size, facts) values ($1, '/music/salt.flac', 1, '{}')`, [album.id]);

  await syncAlbums(db, musicBrainz(merged), artist.id);
  const { rows: ids } = await db.query(`select namespace, value, status, work_id from external_id where provider = 'musicbrainz' order by namespace, value`);
  assert.deepEqual(ids.filter((r) => r.value === OLD_A || r.value === NEW_A).map((r) => [r.value, r.status, r.work_id]), [[OLD_A, 'redirected', artist.id], [NEW_A, 'current', artist.id]]);
  const { rows: albums } = await db.query(`select id, (select count(*)::int from file f where f.work_id = w.id) as files from work w where kind = 'album' and status = 'active' and metadata->>'parentWorkId' = $1`, [artist.id]);
  assert.equal(albums.length, 1, 'one album card');
  assert.equal(albums[0].files, 1, 'the file followed the merge');
});

test('music search caches results in api_cache, serves stale on 503, and returns accurate music errors on uncached 503', { skip }, async () => {
  let fail = false;
  let calls = 0;
  const flakyMb = (async (input: string | URL) => {
    calls++;
    if (fail) {
      return new Response(JSON.stringify({ error: 'Music metadata service is temporarily unavailable via the aggregator.' }), {
        status: 503,
        headers: { 'content-type': 'application/json', 'x-muse-no-retry': '1', 'x-muse-routed-url': 'https://api.ajtaylor.net/v1/music/mb/artist?query=fail&fmt=json' },
      });
    }
    const u = new URL(String(input));
    if (u.pathname === '/ws/2/artist') return Response.json({ artists: [{ id: ARTIST, name: 'Glass Harbour', score: 100 }] });
    return Response.json({ 'release-groups': [], recordings: [] });
  }) as unknown as typeof fetch;

  const app = buildApp({ db, fetch: flakyMb });
  // First search populates api_cache.
  const first = await app.inject({ url: '/api/music/search?q=Cached+Harbour&type=artist' });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json()[0].name, 'Glass Harbour');
  assert.equal(calls, 1);

  // Second search (different case/spacing) hits local api_cache without calling upstream.
  const second = await app.inject({ url: '/api/music/search?q=cached+harbour&type=artist' });
  assert.equal(second.statusCode, 200);
  assert.equal(calls, 1);

  // When the cached entry expires and upstream fails with 503, stale cached results are served.
  await db.query(`update api_cache set fetched_at = now() - interval '7 hours' where key like 'musicbrainz:/search/artist%'`);
  fail = true;
  const staleRes = await app.inject({ url: '/api/music/search?q=cached+harbour&type=artist' });
  assert.equal(staleRes.statusCode, 200);
  assert.equal(calls, 2);
  assert.equal(staleRes.json()[0].name, 'Glass Harbour');

  // When upstream fails with 503 on an uncached query, server returns a music-specific error (not TMDB).
  const errRes = await app.inject({ url: '/api/music/search?q=Uncached+Artist&type=artist' });
  assert.equal(errRes.statusCode, 502);
  assert.match(errRes.json().error, /Music metadata/i);
  assert.doesNotMatch(errRes.json().error, /TMDB/i);
  await app.close();
});
