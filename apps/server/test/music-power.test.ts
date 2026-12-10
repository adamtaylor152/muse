import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { createDownloadClient, createIndexer, decodeSlskdUrl, encodeSlskdUrl } from '@muse/acquire';
import { aggregator, AGGREGATOR_HEADER, musicAggregatorPath } from '@muse/cache';
import { SubsonicServer } from '@muse/mediaserver';
import { MusicBrainz } from '@muse/metadata';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { fetchPublicPlaylistLines, isPublicIp, parsePlaylistText, postProcessMusicImport, syncMusicListPlaylists } from '../src/music-power.ts';
import { refreshPlays } from '../src/plays.ts';

const url = process.env.DATABASE_URL;
const skip = !url && 'DATABASE_URL not set';
let db: pg.Pool;
let schema = '';
let dir = '';

before(async () => {
  if (!url) return;
  schema = `test_music_power_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create schema ${schema}`);
  await admin.end();
  db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const c = await db.connect();
  try {
    await migrate(c);
  } finally {
    c.release();
  }
  dir = await mkdtemp(join(tmpdir(), 'muse-music-power-'));
});

after(async () => {
  if (db) await db.end();
  if (url && schema) {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

const ARTIST = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const RG_ALBUM = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const REC_1 = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const REC_2 = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const PRODUCER = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const PL_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const recentDay = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
const scrobbledPayloads: unknown[] = [];

const stubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (u.hostname === 'api.listenbrainz.org') {
    if (u.pathname.includes(`/popularity/top-recordings-for-artist/${ARTIST}`)) {
      return Response.json([
        { recording_mbid: REC_1, recording_name: 'Night Drive', release_name: 'Neon Coast', release_group_mbid: RG_ALBUM, artist_name: 'Echo Bay', length: 230000, total_listen_count: 9400 },
      ]);
    }
    if (u.pathname.includes('/popularity/top-release-groups-for-artist/')) return Response.json([{ release_group_mbid: RG_ALBUM, total_listen_count: 15000 }]);
    if (u.pathname.includes('/explore/fresh-releases/')) {
      return Response.json({
        payload: {
          releases: [{
            release_group_mbid: RG_ALBUM, release_name: 'Neon Coast', artist_credit_name: 'Echo Bay',
            artist_mbids: [ARTIST], release_date: recentDay, release_group_primary_type: 'Album',
          }],
        },
      });
    }
    if (u.pathname.includes(`/playlist/${PL_ID}`)) {
      return Response.json({
        playlist: {
          identifier: `https://listenbrainz.org/playlist/${PL_ID}`, title: 'Late Night Mix', creator: 'alex',
          track: [{
            title: 'Night Drive', creator: 'Echo Bay', album: 'Neon Coast',
            identifier: [`https://musicbrainz.org/recording/${REC_1}`],
            extension: { 'https://musicbrainz.org/doc/jspf#track': { additional_metadata: { artists: [{ artist_mbid: ARTIST }] } } },
          }],
        },
      });
    }
    if (u.pathname.includes('/listen-count')) return Response.json({ payload: { count: 42 } });
    if (u.pathname.includes('/submit-listens')) {
      scrobbledPayloads.push(JSON.parse(String(init?.body ?? '{}')));
      return Response.json({ status: 'ok' });
    }
    return Response.json({ payload: {} });
  }
  if (u.hostname === 'labs.api.listenbrainz.org') return Response.json([]);
  if (u.hostname === 'lrclib.net') {
    return Response.json({
      id: 77, trackName: 'Night Drive', artistName: 'Echo Bay', albumName: 'Neon Coast', duration: 230,
      instrumental: false, plainLyrics: 'Driving through the neon rain', syncedLyrics: '[00:05.00] Driving through the neon rain',
    });
  }
  if (u.hostname === 'itunes.apple.com') {
    return Response.json({
      results: [{ trackName: 'Night Drive', artistName: 'Echo Bay', collectionName: 'Neon Coast', previewUrl: 'https://audio-ssl.itunes.apple.com/preview.m4a' }],
    });
  }
  if (u.hostname === 'coverartarchive.org') {
    return new Response(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1024, 1)]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }
  if (u.hostname === 'subsonic.local') {
    if (u.pathname.endsWith('/ping.view')) return Response.json({ 'subsonic-response': { status: 'ok', version: '1.16.1', type: 'navidrome', serverVersion: '0.52.5' } });
    if (u.pathname.endsWith('/getMusicFolders.view')) return Response.json({ 'subsonic-response': { status: 'ok', musicFolders: { musicFolder: [{ id: 1, name: 'Music' }] } } });
    if (u.pathname.endsWith('/getAlbumList2.view')) return Response.json({ 'subsonic-response': { status: 'ok', albumList2: { album: [{ id: 'alb-1' }] } } });
    if (u.pathname.endsWith('/getAlbum.view')) {
      return Response.json({ 'subsonic-response': { status: 'ok', album: { song: [{ id: 'song-1', title: 'Night Drive', artist: 'Echo Bay', album: 'Neon Coast', albumId: 'alb-1', artistId: 'art-1', duration: 230, track: 1 }] } } });
    }
    if (u.pathname.endsWith('/createPlaylist.view')) return Response.json({ 'subsonic-response': { status: 'ok', playlist: { id: 'pl-1' } } });
    if (u.pathname.endsWith('/deletePlaylist.view')) return Response.json({ 'subsonic-response': { status: 'ok' } });
  }
  if (u.hostname === 'slskd.local') {
    if (u.pathname === '/api/v0/application') return Response.json({ version: { full: '0.22.0' } });
    if (u.pathname === '/api/v0/searches' && init?.method === 'POST') {
      return Response.json({
        id: 's1', isComplete: true,
        responses: [{
          username: 'vinylpeer', fileCount: 1, hasFreeUploadSlot: true, queueLength: 0,
          files: [{ filename: 'Music/Echo Bay/Neon Coast/01 Night Drive.flac', size: 35_000_000, bitDepth: 24 }],
        }],
      });
    }
    if (u.pathname.startsWith('/api/v0/searches/')) {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json({
        id: 's1', isComplete: true, state: 'Completed',
        responses: [{
          username: 'vinylpeer', fileCount: 1, hasFreeUploadSlot: true, queueLength: 0,
          files: [{ filename: 'Music/Echo Bay/Neon Coast/01 Night Drive.flac', size: 35_000_000, bitDepth: 24 }],
        }],
      });
    }
    if (u.pathname.startsWith('/api/v0/transfers/downloads') && init?.method === 'POST') return new Response('', { status: 201 });
    if (u.pathname === '/api/v0/transfers/downloads') {
      return Response.json([{
        username: 'vinylpeer',
        directories: [{ directory: 'Music/Echo Bay/Neon Coast', files: [{ id: 'f1', filename: 'Music/Echo Bay/Neon Coast/01 Night Drive.flac', size: 35_000_000, bytesTransferred: 35_000_000, state: 'Completed, Succeeded' }] }],
      }]);
    }
  }
  // MusicBrainz
  if (u.pathname === `/ws/2/artist/${ARTIST}`) {
    return Response.json({ id: ARTIST, name: 'Echo Bay', 'sort-name': 'Echo Bay', type: 'Group', country: 'US', genres: [{ name: 'synthwave', count: 8 }] });
  }
  if (u.pathname === `/ws/2/release-group/${RG_ALBUM}`) {
    return Response.json({ id: RG_ALBUM, title: 'Neon Coast', 'primary-type': 'Album', 'first-release-date': recentDay, 'artist-credit': [{ name: 'Echo Bay', artist: { id: ARTIST } }], genres: [{ name: 'synthwave', count: 8 }] });
  }
  if (u.pathname === '/ws/2/release-group' && u.searchParams.get('artist') === ARTIST) {
    return Response.json({ 'release-group-count': 1, 'release-groups': [{ id: RG_ALBUM, title: 'Neon Coast', 'primary-type': 'Album', 'first-release-date': recentDay }] });
  }
  if (u.pathname === '/ws/2/release') {
    return Response.json({
      'release-count': 1,
      releases: [{
        id: 'rel-nc', title: 'Neon Coast', status: 'Official', date: recentDay, country: 'US',
        media: [{
          position: 1, format: 'Digital Media', 'track-count': 2,
          tracks: [
            { id: 'tr-1', title: 'Night Drive', number: '1', position: 1, length: 230000, recording: { id: REC_1 } },
            { id: 'tr-2', title: 'Harbor Lights', number: '2', position: 2, length: 210000, recording: { id: REC_2 } },
          ],
        }],
      }],
    });
  }
  if (u.pathname === `/ws/2/recording/${REC_1}` || u.pathname === `/ws/2/recording/${REC_2}`) {
    const isFirst = u.pathname.endsWith(REC_1);
    return Response.json({
      id: isFirst ? REC_1 : REC_2, title: isFirst ? 'Night Drive' : 'Harbor Lights', length: isFirst ? 230000 : 210000, 'first-release-date': recentDay,
      'artist-credit': [{ name: 'Echo Bay', artist: { id: ARTIST } }],
      relations: [{ type: 'producer', artist: { id: PRODUCER, name: 'Nova Synth' } }],
      releases: [{ id: 'rel-nc', title: 'Neon Coast', status: 'Official', date: recentDay, 'release-group': { id: RG_ALBUM, 'primary-type': 'Album' } }],
    });
  }
  if (u.pathname === '/ws/2/recording' && u.searchParams.get('query')) {
    return Response.json({
      recordings: [{
        id: REC_1, title: 'Night Drive', length: 230000, 'first-release-date': recentDay,
        'artist-credit': [{ name: 'Echo Bay', artist: { id: ARTIST } }],
        releases: [{ id: 'rel-nc', title: 'Neon Coast', status: 'Official', date: recentDay, 'release-group': { id: RG_ALBUM, 'primary-type': 'Album' } }],
      }],
    });
  }
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

test('Soulseek (slskd) indexer & download client + Subsonic/Navidrome client + M3U parser', async () => {
  const encoded = encodeSlskdUrl('vinylpeer', [{ filename: 'a.flac', size: 1234 }]);
  assert.deepEqual(decodeSlskdUrl(encoded), { username: 'vinylpeer', files: [{ filename: 'a.flac', size: 1234 }] });

  const idx = createIndexer('slskd', { url: 'http://slskd.local', apiKey: 'k', fetch: stubFetch });
  const hits = await idx.search({ type: 'music', q: 'Echo Bay Night Drive', artist: 'Echo Bay' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.protocol, 'soulseek');
  assert.match(hits[0]!.title, /FLAC 24bit/);

  const client = createDownloadClient('slskd', { url: 'http://slskd.local', apiKey: 'k', fetch: stubFetch });
  assert.equal((await client.test()).ok, true);
  const added = await client.add({ url: hits[0]!.downloadUrl });
  assert.ok(added.id.startsWith('vinylpeer::'));
  const queue = await client.list();
  assert.equal(queue[0]!.state, 'completed');

  const sub = new SubsonicServer({ url: 'http://subsonic.local', username: 'u', password: 'p', fetch: stubFetch });
  assert.equal((await sub.ping()).serverName, 'navidrome');
  assert.equal((await sub.librarySongs()).length, 1);
  assert.equal(await sub.savePlaylist({ name: 'Favorites', songIds: ['song-1'] }), 'pl-1');

  const lines = parsePlaylistText('#EXTM3U\n#EXTINF:230,Echo Bay - Night Drive\n/music/01.flac\n2. Daft Punk - Instant Crush');
  assert.deepEqual(lines, [{ artist: 'Echo Bay', title: 'Night Drive' }, { artist: 'Daft Punk', title: 'Instant Crush' }]);
});

test('music power suite: top songs, preview, lyrics, credits, radar, single->album fold, health, post-process, playlist import, scrobble & stats', { skip }, async () => {
  const app = buildApp({ db, fetch: stubFetch });
  await db.query(`insert into app_user (username, password_hash, plex_id, roles) values ('alex', $1, 'plex-alex', '{admin}')`, [await hashPassword('secret-pass')]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alex', password: 'secret-pass' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const get = (u: string) => app.inject({ url: u, headers: { cookie } });
  const post = (u: string, payload?: Record<string, unknown>) => app.inject({ method: 'POST', url: u, headers: { cookie }, ...(payload ? { payload } : {}) });
  const put = (u: string, payload?: Record<string, unknown>) => app.inject({ method: 'PUT', url: u, headers: { cookie }, ...(payload ? { payload } : {}) });

  const root = join(dir, 'music');
  await mkdir(root, { recursive: true });
  await db.query(`insert into root_folder (path, kind) values ($1, 'music')`, [root]);

  // 1. Add Navidrome/Subsonic media server + Plex media server for verified scrobbling
  const msRes = await post('/api/media-servers', { kind: 'subsonic', name: 'Navidrome', settings: { url: 'http://subsonic.local', username: 'u', password: 'p' } });
  assert.equal(msRes.statusCode, 201);
  const subSrvId = msRes.json().id as string;
  const { rows: [plexSrv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Plex', '{}') returning id`,
  );

  // 2. Artist top tracks, Song credits, LRCLIB lyrics, & 30s audio preview
  const artistDetail = (await get(`/api/music/artist/${ARTIST}`)).json();
  assert.equal(artistDetail.topTracks[0].title, 'Night Drive');

  const songDetail = (await get(`/api/music/track/${REC_1}`)).json();
  assert.equal(songDetail.credits[0].role, 'Producer');
  assert.equal(songDetail.credits[0].artistName, 'Nova Synth');

  const lyrics = (await get('/api/music/lyrics?artist=Echo%20Bay&title=Night%20Drive')).json();
  assert.equal(lyrics.found, true);
  assert.match(lyrics.syncedLyrics, /neon rain/);

  const preview = (await get('/api/music/preview?artist=Echo%20Bay&title=Night%20Drive')).json();
  assert.match(preview.previewUrl, /itunes\.apple\.com/);

  // 3. Add two standalone songs from Neon Coast, attach a file without track number to one, then test Single → Album Folding
  const s1 = (await post('/api/music/tracks', { mbid: REC_1 })).json().id as string;
  await post('/api/music/tracks', { mbid: REC_2 });
  const songDir = join(root, 'Echo Bay', 'Neon Coast');
  await mkdir(songDir, { recursive: true });
  const songFile = join(songDir, 'Night Drive.mp3');
  await writeFile(songFile, 'x'.repeat(2048));
  await db.query(`update work set path = $2 where id = $1`, [s1, songDir]);
  await db.query(`insert into file (work_id, path, size, release_title, facts) values ($1, $2, 2048, 'Echo Bay - Night Drive [MP3 320]', '{"audioFormat":"MP3"}')`, [s1, songFile]);

  const folds = (await get('/api/music/fold-suggestions')).json();
  assert.equal(folds.items.length, 1);
  assert.equal(folds.items[0].songCount, 2);

  // Music health flags lossy song & foldable singles
  const healthBefore = (await get('/api/music/health')).json();
  assert.equal(healthBefore.lossyAlbums.length, 1);
  assert.equal(healthBefore.foldableSingles.length, 1);

  // Complete the album & fold standalone songs onto it (maps unit by recording MBID even without track number in filename)
  const completed = (await post(`/api/music/albums/${RG_ALBUM}/complete`)).json();
  assert.equal(completed.foldedSongs, 2);
  assert.equal(completed.movedFiles, 1);
  const { rows: [foldedFile] } = await db.query<{ unit_ids: string[] }>(`select unit_ids from file where path = $1`, [songFile]);
  assert.equal(foldedFile?.unit_ids.length, 1);

  // Atomic post-processing settings merge preserves sibling keys
  assert.deepEqual((await put('/api/settings/music-postprocess', { writeTags: true })).json(), { writeTags: true, fetchCoverArt: true, fetchLyrics: true });
  assert.deepEqual((await put('/api/settings/music-postprocess', { fetchLyrics: false })).json(), { writeTags: true, fetchCoverArt: true, fetchLyrics: false });
  assert.deepEqual((await put('/api/settings/music-postprocess', { writeTags: false, fetchLyrics: true })).json(), { writeTags: false, fetchCoverArt: true, fetchLyrics: true });

  // 4. Post-processing writes cover.jpg and synced .lrc lyrics on import
  const pp = await postProcessMusicImport(db, completed.albumId, [songFile], stubFetch);
  assert.equal(pp.cover, true);
  assert.equal(pp.lyrics, 1);
  assert.match(await readFile(songFile.replace(/\.mp3$/, '.lrc'), 'utf8'), /neon rain/);

  // 5. Release Radar picks up Neon Coast for followed artist Echo Bay
  await post('/api/music/artists', { mbid: ARTIST });
  const radar = (await get('/api/music/radar')).json();
  assert.ok(radar.releases.some((r: { mbid: string }) => r.mbid === RG_ALBUM));

  // 6. Playlist Import (text) + Song-level subscription + Playlist Mirroring on migrated DB
  const imp = (await post('/api/music/playlists/import', { text: 'Echo Bay - Night Drive' })).json();
  assert.equal(imp.matchedCount, 1);
  assert.equal(imp.items[0].match.mbid, REC_1);

  // Seed Subsonic album + child song in media_item and verify playlist mirroring expands album to song IDs and reconciles empty lists
  await db.query(
    `insert into media_item (server_id, key, section_key, type, title, work_id, match)
     values ($1, 'album:alb-1', 'all', 'album', 'Neon Coast', $2, 'matched')
     on conflict (server_id, key) do update set work_id = excluded.work_id, match = 'matched'`,
    [subSrvId, completed.albumId],
  );
  await db.query(
    `insert into media_item (server_id, key, section_key, type, parent_key, title, work_id, unit_id, match)
     values ($1, 'song-1', 'all', 'track', 'album:alb-1', 'Night Drive', $2, $3, 'matched')
     on conflict (server_id, key) do update set work_id = excluded.work_id, unit_id = excluded.unit_id, match = 'matched'`,
    [subSrvId, completed.albumId, foldedFile!.unit_ids[0]!],
  );
  const subPlaylistCalls: { endpoint: string; songIds: string[] }[] = [];
  const subMirrorFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (u.hostname === 'subsonic.local') {
      subPlaylistCalls.push({ endpoint: u.pathname, songIds: u.searchParams.getAll('songId') });
    }
    return stubFetch(input, init);
  }) as unknown as typeof fetch;

  const sub = (await post('/api/music/lists/subscriptions', { listId: `lb-playlist-${PL_ID}`, mode: 'add', options: { addAsSongs: true, syncPlaylist: true } })).json();
  const synced = (await post(`/api/music/lists/subscriptions/${sub.id}/sync`)).json();
  assert.equal(synced.added + synced.owned >= 1, true);

  // Directly verify Subsonic mirroring expands album/artist/recording to song-1 (never album:alb-1) and deletes when empty
  const mirrorRes = await syncMusicListPlaylists(db, { id: sub.id, title: 'Late Night Mix', options: { syncPlaylist: true } }, [{ kind: 'artist', mbid: ARTIST }], subMirrorFetch);
  assert.deepEqual(mirrorRes.servers, ['Navidrome']);
  assert.deepEqual(subPlaylistCalls.at(-1)?.songIds, ['song-1']);
  const emptyMirrorRes = await syncMusicListPlaylists(db, { id: sub.id, title: 'Late Night Mix', options: { syncPlaylist: true } }, [], subMirrorFetch);
  assert.deepEqual(emptyMirrorRes.servers, ['Navidrome']);
  assert.ok(subPlaylistCalls.at(-1)?.endpoint.endsWith('/deletePlaylist.view'));

  // 7. ListenBrainz Scrobbling (scoped strictly to verified media account ID) + Music Stats (viewer visibility & identity grouping)
  await db.query(
    `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, album_title, state, position_ms, duration_ms, at)
     values
       ($1, 'sess-1', 'tr-1', 'plex-alex', 'alex', 'track', 'Night Drive', 'Echo Bay', 'Neon Coast', 'playing', 0, 230000, now() - interval '1 hour'),
       ($1, 'sess-1', 'tr-1', 'plex-alex', 'alex', 'track', 'Night Drive', 'Echo Bay', 'Neon Coast', 'stopped', 230000, 230000, now() - interval '56 minutes'),
       ($1, 'sess-spoof', 'tr-2', 'other-plex-id', 'alex', 'track', 'Spoofed Track', 'Other Artist', 'Other Album', 'playing', 0, 200000, now() - interval '50 minutes'),
       ($1, 'sess-spoof', 'tr-2', 'other-plex-id', 'alex', 'track', 'Spoofed Track', 'Other Artist', 'Other Album', 'stopped', 200000, 200000, now() - interval '46 minutes'),
       ($1, 'sess-noartist', 'tr-3', 'plex-alex', 'alex', 'track', 'Mystery', null, null, 'stopped', 180000, 180000, now() - interval '2 hours')`,
    [plexSrv!.id],
  );
  await refreshPlays(db);
  assert.equal((await put('/api/me/listenbrainz', { username: 'alex', token: 'lb-secret-tok', scrobble: true })).statusCode, 200);
  const scrob = (await post('/api/me/listenbrainz/scrobble')).json();
  assert.equal(scrob.scrobbled, 1);
  assert.equal(scrobbledPayloads.length, 1);

  const mstats = (await get('/api/stats/music?days=30')).json();
  assert.equal(mstats.topArtists[0].name, 'Echo Bay');
  assert.equal(mstats.topTracks.some((t: { title: string; artist: string }) => t.title === 'Night Drive' && t.artist === 'Echo Bay'), true);
  assert.equal(mstats.listening.plays >= 2, true);

  // Non-admin user cannot see private listening history in /api/stats/music and cannot use URL playlist import
  await db.query(`insert into app_user (username, password_hash, plex_id, roles, share_activity) values ('sam', $1, 'plex-sam', '{request}', false)`, [await hashPassword('secret-pass')]);
  const samLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'sam', password: 'secret-pass' } });
  const samCookie = String(samLogin.headers['set-cookie']).split(';')[0]!;
  const samStats = (await app.inject({ url: '/api/stats/music?days=30', headers: { cookie: samCookie } })).json();
  assert.equal(samStats.listening.plays, 0);
  assert.equal(samStats.topTracks.length, 0);
  const samUrlImport = await app.inject({ method: 'POST', url: '/api/music/playlists/import', headers: { cookie: samCookie }, payload: { url: 'https://example.com/list.m3u' } });
  assert.equal(samUrlImport.statusCode, 403);
});

test('music aggregator routing, unimplemented fallback & series release_group parsing', async () => {
  // 1. musicAggregatorPath maps all public music providers to /v1/music/*
  assert.equal(musicAggregatorPath(new URL('https://musicbrainz.org/ws/2/artist/abc?fmt=json')), '/v1/music/mb/artist/abc?fmt=json');
  assert.equal(musicAggregatorPath(new URL('https://api.listenbrainz.org/1/stats/sitewide/release-groups?range=week')), '/v1/music/lb/stats/sitewide/release-groups?range=week');
  assert.equal(musicAggregatorPath(new URL('https://labs.api.listenbrainz.org/similar-artists/json?artist_mbids=abc')), '/v1/music/lb-labs/similar-artists/json?artist_mbids=abc');
  assert.equal(musicAggregatorPath(new URL('https://lrclib.net/api/get?track_name=X')), '/v1/music/lrclib/get?track_name=X');
  assert.equal(musicAggregatorPath(new URL('https://en.wikipedia.org/api/rest_v1/page/summary/Radiohead')), '/v1/music/wiki/page/summary/Radiohead');
  assert.equal(musicAggregatorPath(new URL('https://www.wikidata.org/wiki/Special:EntityData/Q44190.json')), '/v1/music/wikidata/Q44190.json');
  assert.equal(musicAggregatorPath(new URL('https://itunes.apple.com/search?term=test&media=music')), '/v1/music/preview?term=test&media=music');
  assert.equal(musicAggregatorPath(new URL('https://api.themoviedb.org/3/movie/1')), null);

  // 2. agg.musicFetch routes public GETs to aggregator, keeps POST & user-authenticated GETs direct
  const aggHits: string[] = [];
  const directHits: string[] = [];
  const aggFetch: typeof fetch = (async (input) => {
    const u = String(input);
    aggHits.push(u);
    if (u.includes('/v1/music/mb/')) {
      return new Response(JSON.stringify({ id: 'a1', name: 'From Agg' }), { status: 200, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } });
    }
    return new Response(JSON.stringify({ message: 'Route GET:/v1/music/discover not found', statusCode: 404 }), { status: 404, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } });
  }) as typeof fetch;
  const directFetch: typeof fetch = (async (input) => {
    directHits.push(String(input));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const agg = aggregator('https://api.ajtaylor.net', { token: 'tok', fetch: aggFetch });
  const mf = agg.musicFetch(directFetch);

  const mbRes = await mf('https://musicbrainz.org/ws/2/artist/a1?fmt=json');
  assert.equal((await mbRes.json() as { name: string }).name, 'From Agg');
  assert.equal(aggHits[0], 'https://api.ajtaylor.net/v1/music/mb/artist/a1?fmt=json');
  assert.equal(directHits.length, 0);

  // Authenticated GET & POST stay direct (never sent to shared aggregator)
  await mf('https://api.listenbrainz.org/1/playlist/p1', { headers: { authorization: 'Token user-secret' } });
  await mf('https://api.listenbrainz.org/1/submit-listens', { method: 'POST', body: '{}' });
  assert.equal(directHits.length, 2);
  assert.equal(aggHits.length, 1);

  // Unimplemented /v1/music/* route returns undefined from musicJson & falls back cleanly without breaking main aggregator
  const disc = await agg.musicJson('/v1/music/discover');
  assert.equal(disc, undefined);

  // 3. MusicBrainz.series parses underscore `release_group` relations (Rolling Stone 500, Mercury Prize, Grammy)
  const mb = new MusicBrainz({
    userAgent: 'MUSE-Test/0.1',
    minIntervalMs: 0,
    fetch: (async () => new Response(JSON.stringify({
      id: 'bb3d9d84-75b8-4e67-8ad7-dcc38f764bf3',
      name: 'Rolling Stone 500',
      type: 'Release group series',
      relations: [{
        type: 'part of',
        'ordering-key': 1,
        release_group: { id: 'b1392450-e666-3926-a536-22c65f834433', title: 'OK Computer', 'first-release-date': '1997-05-21', 'primary-type': 'Album' },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
  });
  const s = await mb.series('bb3d9d84-75b8-4e67-8ad7-dcc38f764bf3');
  assert.equal(s.items?.length, 1);
  assert.equal(s.items?.[0]?.title, 'OK Computer');
  assert.equal(s.items?.[0]?.position, 1);
});

test('public playlist URL fetch enforces public-only IPs, redirect re-validation, and streaming byte cap', async () => {
  // IP classification
  assert.equal(isPublicIp('93.184.216.34'), true);
  assert.equal(isPublicIp('2606:2800:220:1:248:1893:25c8:1946'), true);
  for (const bad of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '2001:db8::1']) {
    assert.equal(isPublicIp(bad), false, `expected ${bad} to be rejected`);
  }

  // Reject private/local URLs and non-http schemes before fetching
  let fetchCalled = 0;
  const mockFetch = (async () => { fetchCalled++; return new Response('ok'); }) as unknown as typeof fetch;
  await assert.rejects(() => fetchPublicPlaylistLines('http://127.0.0.1/list.m3u', { fetch: mockFetch }), /Private or local/);
  await assert.rejects(() => fetchPublicPlaylistLines('http://localhost:8080/list.m3u', { fetch: mockFetch }), /Private or local/);
  await assert.rejects(() => fetchPublicPlaylistLines('file:///etc/passwd', { fetch: mockFetch }), /Only http/);
  await assert.rejects(
    () => fetchPublicPlaylistLines('https://internal.example/list.m3u', { fetch: mockFetch, lookup: async () => [{ address: '10.1.2.3', family: 4 }] }),
    /Private or local/,
  );
  assert.equal(fetchCalled, 0);

  // Re-validate redirect target and reject redirect to loopback/private host
  const redirectFetch = (async (input: string | URL | Request) => {
    const u = String(input);
    if (u === 'https://public.example/start') {
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    }
    throw new Error('should not fetch private redirect target');
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => fetchPublicPlaylistLines('https://public.example/start', { fetch: redirectFetch, lookup: async () => [{ address: '93.184.216.34', family: 4 }] }),
    /Private or local/,
  );

  // Enforce streaming byte cap and cancel oversized stream
  let cancelled = false;
  const bigStreamFetch = (async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64).fill(65));
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/plain' } });
  }) as unknown as typeof fetch;
  await assert.rejects(
    () => fetchPublicPlaylistLines('https://public.example/huge.m3u', { fetch: bigStreamFetch, lookup: async () => [{ address: '93.184.216.34', family: 4 }], maxBytes: 100 }),
    /too large/,
  );
  assert.equal(cancelled, true);

  // Valid public M3U parses cleanly
  const okFetch = (async () => new Response('#EXTM3U\n#EXTINF:230,Echo Bay - Night Drive\n', { status: 200, headers: { 'content-type': 'audio/mpegurl' } })) as unknown as typeof fetch;
  const res = await fetchPublicPlaylistLines('https://public.example/mix.m3u', { fetch: okFetch, lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.deepEqual(res.tracks, [{ artist: 'Echo Bay', title: 'Night Drive' }]);
});
