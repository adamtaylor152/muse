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
import { parsePlaylistText, postProcessMusicImport } from '../src/music-power.ts';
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
    if (u.pathname.startsWith('/api/v0/searches/')) return new Response('', { status: 204 });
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
  await db.query(`insert into app_user (username, password_hash, roles) values ('alex', $1, '{admin}')`, [await hashPassword('secret-pass')]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alex', password: 'secret-pass' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const get = (u: string) => app.inject({ url: u, headers: { cookie } });
  const post = (u: string, payload?: Record<string, unknown>) => app.inject({ method: 'POST', url: u, headers: { cookie }, ...(payload ? { payload } : {}) });
  const put = (u: string, payload?: Record<string, unknown>) => app.inject({ method: 'PUT', url: u, headers: { cookie }, ...(payload ? { payload } : {}) });

  const root = join(dir, 'music');
  await mkdir(root, { recursive: true });
  await db.query(`insert into root_folder (path, kind) values ($1, 'music')`, [root]);

  // 1. Add Navidrome/Subsonic media server
  const msRes = await post('/api/media-servers', { kind: 'subsonic', name: 'Navidrome', settings: { url: 'http://subsonic.local', username: 'u', password: 'p' } });
  assert.equal(msRes.statusCode, 201);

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

  // 3. Add two standalone songs from Neon Coast, attach a file to one, then test Single → Album Folding
  const s1 = (await post('/api/music/tracks', { mbid: REC_1 })).json().id as string;
  await post('/api/music/tracks', { mbid: REC_2 });
  const songDir = join(root, 'Echo Bay', 'Neon Coast');
  await mkdir(songDir, { recursive: true });
  const songFile = join(songDir, '01 Night Drive.mp3');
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

  // Complete the album & fold standalone songs onto it
  const completed = (await post(`/api/music/albums/${RG_ALBUM}/complete`)).json();
  assert.equal(completed.foldedSongs, 2);
  assert.equal(completed.movedFiles, 1);

  // 4. Post-processing writes cover.jpg and synced .lrc lyrics on import
  const pp = await postProcessMusicImport(db, completed.albumId, [songFile], stubFetch);
  assert.equal(pp.cover, true);
  assert.equal(pp.lyrics, 1);
  assert.match(await readFile(songFile.replace(/\.mp3$/, '.lrc'), 'utf8'), /neon rain/);

  // 5. Release Radar picks up Neon Coast for followed artist Echo Bay
  await post('/api/music/artists', { mbid: ARTIST });
  const radar = (await get('/api/music/radar')).json();
  assert.ok(radar.releases.some((r: { mbid: string }) => r.mbid === RG_ALBUM));

  // 6. Playlist Import (text) + Song-level subscription
  const imp = (await post('/api/music/playlists/import', { text: 'Echo Bay - Night Drive' })).json();
  assert.equal(imp.matchedCount, 1);
  assert.equal(imp.items[0].match.mbid, REC_1);

  const sub = (await post('/api/music/lists/subscriptions', { listId: `lb-playlist-${PL_ID}`, mode: 'add', options: { addAsSongs: true } })).json();
  const synced = (await post(`/api/music/lists/subscriptions/${sub.id}/sync`)).json();
  assert.equal(synced.added + synced.owned >= 1, true);

  // 7. ListenBrainz Scrobbling + Music Stats
  const { rows: [srv] } = await db.query<{ id: string }>(`select id from media_server limit 1`);
  await db.query(
    `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, album_title, state, position_ms, duration_ms, at)
     values
       ($1, 'sess-1', 'tr-1', 'alex', 'alex', 'track', 'Night Drive', 'Echo Bay', 'Neon Coast', 'playing', 0, 230000, now() - interval '1 hour'),
       ($1, 'sess-1', 'tr-1', 'alex', 'alex', 'track', 'Night Drive', 'Echo Bay', 'Neon Coast', 'stopped', 230000, 230000, now() - interval '56 minutes')`,
    [srv!.id],
  );
  await refreshPlays(db);
  assert.equal((await put('/api/me/listenbrainz', { username: 'alex', token: 'lb-secret-tok', scrobble: true })).statusCode, 200);
  const scrob = (await post('/api/me/listenbrainz/scrobble')).json();
  assert.equal(scrob.scrobbled, 1);
  assert.equal(scrobbledPayloads.length, 1);

  const mstats = (await get('/api/stats/music?days=30')).json();
  assert.equal(mstats.topArtists[0].name, 'Echo Bay');
  assert.equal(mstats.topTracks[0].title, 'Night Drive');
  assert.equal(mstats.listening.plays, 1);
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
