import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { musicBrainz, syncAlbumTracks } from '../src/music.ts';
import { scanRoot } from '../src/scanner.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
before(async () => { if (url) ({ db, drop } = await testDb('music_parity')); dir = await mkdtemp(join(tmpdir(), 'muse-music-parity-')); });
after(async () => { if (url) await drop(); await rm(dir, { recursive: true, force: true }); });

const ARTIST = '11111111-1111-4111-8111-111111111111';
const SIMILAR = '22222222-2222-4222-8222-222222222222';
const RG_STUDIO = '33333333-3333-4333-8333-333333333333';
const RG_UPCOMING = '44444444-4444-4444-8444-444444444444';
const RG_SIMILAR = '55555555-5555-4555-8555-555555555555';
const SERIES_ID = '66666666-6666-4666-8666-666666666666';
const PLAYLIST_ID = '77777777-7777-4777-8777-777777777777';

const upcomingDay = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);

const stubFetch = (async (input: string | URL) => {
  const u = new URL(String(input));
  if (u.hostname === 'en.wikipedia.org') {
    return Response.json({
      extract: 'Glass Harbour is a British post-rock band formed in Bristol.',
      thumbnail: { source: 'https://upload.wikimedia.org/wikipedia/commons/glass-harbour.jpg' },
      content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Glass_Harbour' } },
    });
  }
  if (u.hostname === 'api.listenbrainz.org') {
    if (u.pathname.endsWith('/stats/sitewide/release-groups')) {
      return Response.json({
        payload: {
          release_groups: [
            { release_group_mbid: RG_STUDIO, release_group_name: 'Low Tide', artist_name: 'Glass Harbour', artist_mbids: [ARTIST], listen_count: 4200 },
            { release_group_mbid: RG_SIMILAR, release_group_name: 'Night Beacon', artist_name: 'Salt Fog', artist_mbids: [SIMILAR], listen_count: 3100 },
          ],
        },
      });
    }
    if (u.pathname.endsWith('/stats/sitewide/artists')) {
      return Response.json({ payload: { artists: [{ artist_mbid: ARTIST, artist_name: 'Glass Harbour', listen_count: 8400 }, { artist_mbid: SIMILAR, artist_name: 'Salt Fog', listen_count: 5100 }] } });
    }
    if (u.pathname.endsWith('/explore/fresh-releases/')) {
      return Response.json({
        payload: {
          releases: [{ release_group_mbid: RG_UPCOMING, release_name: 'High Water', artist_credit_name: 'Glass Harbour', artist_mbids: [ARTIST], release_date: upcomingDay, release_group_primary_type: 'Album' }],
        },
      });
    }
    if (u.pathname.includes('/popularity/top-release-groups-for-artist/')) {
      return Response.json([{ release_group_mbid: RG_STUDIO, total_listen_count: 4200 }]);
    }
    if (u.pathname.endsWith('/user/alex/listen-count')) return Response.json({ payload: { count: 1200 } });
    if (u.pathname.endsWith('/user/alex/playlists/createdfor')) {
      return Response.json({
        playlists: [{
          playlist: {
            identifier: `https://listenbrainz.org/playlist/${PLAYLIST_ID}`,
            title: 'Weekly Exploration for alex',
            annotation: '<p>Curated picks</p>',
            creator: 'listenbrainz',
            extension: { 'https://musicbrainz.org/doc/jspf#playlist': { additional_metadata: { algorithm_metadata: { source_patch: 'weekly-exploration' } } } },
          },
        }],
      });
    }
    if (u.pathname.endsWith('/user/alex/playlists')) return Response.json({ playlists: [] });
    if (u.pathname.endsWith('/stats/user/alex/artists')) return Response.json({ payload: { artists: [{ artist_mbid: ARTIST, artist_name: 'Glass Harbour', listen_count: 500 }] } });
    if (u.pathname.endsWith('/stats/user/alex/release-groups')) return Response.json({ payload: { release_groups: [{ release_group_mbid: RG_SIMILAR, release_group_name: 'Night Beacon', artist_name: 'Salt Fog', artist_mbids: [SIMILAR], listen_count: 300 }] } });
    if (u.pathname.endsWith(`/playlist/${PLAYLIST_ID}`)) {
      return Response.json({
        playlist: {
          identifier: `https://listenbrainz.org/playlist/${PLAYLIST_ID}`,
          title: 'Weekly Exploration for alex',
          annotation: '<p>Curated picks</p>',
          creator: 'listenbrainz',
          track: [{
            title: 'Beacon Light',
            creator: 'Salt Fog',
            album: 'Night Beacon',
            extension: { 'https://musicbrainz.org/doc/jspf#track': { additional_metadata: { release_group_mbid: RG_SIMILAR, artists: [{ artist_mbid: SIMILAR, artist_credit_name: 'Salt Fog' }] } } },
          }],
        },
      });
    }
    return Response.json({}, { status: 404 });
  }
  if (u.hostname === 'labs.api.listenbrainz.org') {
    return Response.json([{ artist_mbid: SIMILAR, name: 'Salt Fog', score: 91 }]);
  }
  // MusicBrainz
  if (u.pathname === `/ws/2/artist/${ARTIST}`) {
    return Response.json({
      id: ARTIST, name: 'Glass Harbour', 'sort-name': 'Glass Harbour', type: 'Group', country: 'GB',
      area: { name: 'Bristol' }, 'life-span': { begin: '2015' },
      genres: [{ name: 'post-rock', count: 14 }, { name: 'ambient', count: 8 }],
      rating: { value: 4.5, 'votes-count': 42 },
      relations: [{ type: 'wikipedia', url: { resource: 'https://en.wikipedia.org/wiki/Glass_Harbour' } }],
    });
  }
  if (u.pathname === `/ws/2/artist/${SIMILAR}`) {
    return Response.json({ id: SIMILAR, name: 'Salt Fog', 'sort-name': 'Salt Fog', type: 'Group', country: 'IS', genres: [{ name: 'post-rock', count: 10 }] });
  }
  if (u.pathname === `/ws/2/release-group/${RG_STUDIO}`) {
    return Response.json({
      id: RG_STUDIO, title: 'Low Tide', 'primary-type': 'Album', 'first-release-date': '2019-03-01',
      'artist-credit': [{ name: 'Glass Harbour', artist: { id: ARTIST } }],
      genres: [{ name: 'post-rock', count: 9 }],
      rating: { value: 4.4, 'votes-count': 18 },
    });
  }
  if (u.pathname === `/ws/2/release-group/${RG_SIMILAR}`) {
    return Response.json({
      id: RG_SIMILAR, title: 'Night Beacon', 'primary-type': 'Album', 'first-release-date': '2022-06-10',
      'artist-credit': [{ name: 'Salt Fog', artist: { id: SIMILAR } }],
      genres: [{ name: 'post-rock', count: 7 }],
    });
  }
  if (u.pathname === '/ws/2/release-group' && u.searchParams.get('artist') === ARTIST) {
    return Response.json({
      'release-group-count': 2,
      'release-groups': [
        { id: RG_STUDIO, title: 'Low Tide', 'primary-type': 'Album', 'first-release-date': '2019-03-01' },
        { id: RG_UPCOMING, title: 'High Water', 'primary-type': 'Album', 'first-release-date': upcomingDay },
      ],
    });
  }
  if (u.pathname === '/ws/2/release-group' && u.searchParams.get('artist') === SIMILAR) {
    return Response.json({ 'release-group-count': 1, 'release-groups': [{ id: RG_SIMILAR, title: 'Night Beacon', 'primary-type': 'Album', 'first-release-date': '2022-06-10' }] });
  }
  if (u.pathname === '/ws/2/release-group' && u.searchParams.get('query')) {
    return Response.json({
      'release-groups': [{ id: RG_SIMILAR, title: 'Night Beacon', 'primary-type': 'Album', 'first-release-date': '2022-06-10', 'artist-credit': [{ name: 'Salt Fog', artist: { id: SIMILAR } }] }],
    });
  }
  if (u.pathname === '/ws/2/artist' && u.searchParams.get('query')) {
    return Response.json({ artists: [{ id: SIMILAR, name: 'Salt Fog', country: 'IS', type: 'Group' }] });
  }
  if (u.pathname === '/ws/2/release') {
    return Response.json({
      'release-count': 1,
      releases: [{
        id: 'rel-1', title: 'Low Tide', status: 'Official', date: '2019-03-01', country: 'GB',
        media: [{
          position: 1, format: 'CD', 'track-count': 2,
          tracks: [
            { id: 't1', title: 'Undertow', number: '1', position: 1, length: 240000, recording: { id: 'rec1' } },
            { id: 't2', title: 'Breakwater', number: '2', position: 2, length: 215000, recording: { id: 'rec2' } },
          ],
        }],
      }],
    });
  }
  if (u.pathname === `/ws/2/series/${SERIES_ID}`) {
    return Response.json({
      id: SERIES_ID, name: 'Post-Rock Essentials', type: 'Release group',
      relations: [{ type: 'part of', 'ordering-key': 1, 'release-group': { id: RG_SIMILAR, title: 'Night Beacon', 'primary-type': 'Album', 'first-release-date': '2022-06-10', 'artist-credit': [{ name: 'Salt Fog', artist: { id: SIMILAR } }] } }],
    });
  }
  if (u.pathname === '/ws/2/series') {
    return Response.json({ series: [{ id: SERIES_ID, name: 'Post-Rock Essentials', type: 'Release group' }] });
  }
  if (u.pathname === '/ws/2/recording' && u.searchParams.get('query')) {
    return Response.json({
      recordings: [{
        id: '88888888-8888-8888-8888-888888888888', title: 'Lanterns', length: 245000, 'first-release-date': '2022-06-10',
        'artist-credit': [{ name: 'Salt Fog', artist: { id: SIMILAR } }],
        releases: [{ id: 'rel-sf-1', title: 'Night Beacon', status: 'Official', date: '2022-06-10', 'release-group': { id: RG_SIMILAR, 'primary-type': 'Album' } }],
      }],
    });
  }
  if (u.pathname === '/ws/2/recording/88888888-8888-8888-8888-888888888888') {
    return Response.json({
      id: '88888888-8888-8888-8888-888888888888', title: 'Lanterns', length: 245000, 'first-release-date': '2022-06-10',
      'artist-credit': [{ name: 'Salt Fog', artist: { id: SIMILAR } }],
      genres: [{ name: 'post-rock', count: 5 }],
      rating: { value: 4.5, 'votes-count': 12 },
      releases: [{ id: 'rel-sf-1', title: 'Night Beacon', status: 'Official', date: '2022-06-10', 'release-group': { id: RG_SIMILAR, 'primary-type': 'Album' } }],
    });
  }
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

test('music parity: library rollups, album view, rich detail pages, discover, recommendations, lists, wantlist, calendar & smart collections', { skip }, async () => {
  const app = buildApp({ db, fetch: stubFetch });
  await db.query(`insert into app_user (username, password_hash, roles) values ('alex', $1, '{admin}')`, [await hashPassword('secret-pass')]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alex', password: 'secret-pass' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const get = (u: string) => app.inject({ url: u, headers: { cookie } });
  const post = (u: string, payload?: Record<string, unknown>) => app.inject({ method: 'POST', url: u, headers: { cookie }, ...(payload ? { payload } : {}) });
  const put = (u: string, payload?: Record<string, unknown>) => app.inject({ method: 'PUT', url: u, headers: { cookie }, ...(payload ? { payload } : {}) });
  const del = (u: string) => app.inject({ method: 'DELETE', url: u, headers: { cookie } });

  // 1. Add artist & scan audio files onto one album
  const root = join(dir, 'music');
  await mkdir(join(root, 'Glass Harbour', 'Low Tide (2019)'), { recursive: true });
  await writeFile(join(root, 'Glass Harbour', 'Low Tide (2019)', '01 Undertow.flac'), 'x'.repeat(2048));
  await writeFile(join(root, 'Glass Harbour', 'Low Tide (2019)', '02 Breakwater.flac'), 'x'.repeat(2048));
  const { rows: [rf] } = await db.query(`insert into root_folder (path, kind) values ($1, 'music') returning id, path, kind`, [root]);

  const addRes = await post('/api/music/artists', { mbid: ARTIST });
  assert.equal(addRes.statusCode, 201);
  const artistWorkId = addRes.json().id as string;

  const artistAlbums = (await get(`/api/music/artists/${artistWorkId}`)).json().albums as { id: string; title: string }[];
  const lowTide = artistAlbums.find((a) => a.title === 'Low Tide')!;
  await syncAlbumTracks(db, musicBrainz(stubFetch), lowTide.id);
  await scanRoot(db, undefined, rf);

  // 2. Artist library page rolls up child album files, bytes, status, cover & genres; Albums view works with filters
  const artistPage = (await get('/api/library/page?type=music&genre=Post-Rock')).json();
  assert.equal(artistPage.total, 1);
  assert.equal(artistPage.items[0].status, 'available', 'artist status reflects files on child albums');
  assert.ok(artistPage.items[0].sizeOnDisk >= 4096, 'artist sizeOnDisk aggregates child albums');
  assert.equal(artistPage.items[0].albums.have, 1);
  assert.equal(artistPage.items[0].posterPath, 'https://upload.wikimedia.org/wikipedia/commons/glass-harbour.jpg');
  assert.ok(artistPage.genres.includes('Post-Rock'));

  const albumPage = (await get('/api/library/page?type=music&kind=album&q=Glass%20Harbour')).json();
  assert.equal(albumPage.total, 2, 'album search matches artistName');
  const lowTideEntry = albumPage.items.find((x: { title: string }) => x.title === 'Low Tide');
  assert.equal(lowTideEntry.audioFormat, 'FLAC');
  assert.deepEqual(lowTideEntry.tracks, { have: 2, total: 2 });

  // libraryLookup resolves artist-<mbid> and album-<mbid>
  const lookup = (await post('/api/library/lookup', { keys: [`artist-${ARTIST}`, `album-${RG_STUDIO}`] })).json();
  assert.equal(lookup[`artist-${ARTIST}`].id, artistWorkId);
  assert.equal(lookup[`album-${RG_STUDIO}`].id, lowTide.id);

  // /api/works/:id returns tracks and music metadata for album
  const workDetail = (await get(`/api/works/${lowTide.id}`)).json();
  assert.equal(workDetail.tracks.length, 2);
  assert.equal(workDetail.tracks[0].title, 'Undertow');
  assert.equal(workDetail.tracks[0].hasFile, true);
  assert.equal(workDetail.music.artistMbid, ARTIST);

  // 3. Discovery, Genre browsing, Recommendations, and Rich Artist & Album Detail endpoints
  const discover = (await get('/api/music/discover')).json();
  assert.equal(discover.trendingAlbums[0].inLibrary, true);
  assert.equal(discover.trendingAlbums[1].inLibrary, false);
  assert.equal(discover.freshReleases[0].title, 'High Water');

  const genreRes = (await get('/api/music/genre/Post-Rock')).json();
  assert.equal(genreRes.albums[0].title, 'Night Beacon');
  assert.equal(genreRes.artists[0].title, 'Salt Fog');

  const recs = (await get('/api/music/recommended')).json();
  assert.ok(recs.forYou.some((x: { title: string }) => x.title === 'Salt Fog'), 'similar artist suggested');
  assert.ok(recs.rediscover.some((x: { title: string }) => x.title === 'Low Tide'), 'library album surfaced for rediscovery');
  assert.equal(recs.similarGroups[0].seed.name, 'Glass Harbour');

  const artistDetail = (await get(`/api/music/artist/${ARTIST}`)).json();
  assert.equal(artistDetail.library.workId, artistWorkId);
  assert.match(artistDetail.overview, /British post-rock band/);
  assert.equal(artistDetail.discography.albums.length, 2);
  assert.equal(artistDetail.similar[0].title, 'Salt Fog');

  const unownedAlbum = (await get(`/api/music/album/${RG_SIMILAR}`)).json();
  assert.equal(unownedAlbum.library, null);
  assert.equal(unownedAlbum.artistName, 'Salt Fog');
  assert.ok(unownedAlbum.tracks.length > 0, 'unowned album previews tracklist from MusicBrainz');

  // 4. Calendar includes upcoming album releases
  const cal = (await get('/api/calendar')).json() as { kind: string; title: string | null }[];
  assert.ok(cal.some((c) => c.kind === 'album' && c.title === 'High Water'), 'upcoming album on calendar');
  const ics = await get('/api/calendar.ics?type=music');
  assert.equal(ics.statusCode, 200);
  assert.match(ics.body, /High Water/);

  // 5. Smart Collections support music albums & lossless rules
  const scRes = await post('/api/smart-collections', { name: 'Lossless Post-Rock', mediaType: 'album', rules: { lossless: true, genres: ['Post-Rock'] } });
  assert.equal(scRes.statusCode, 201);
  assert.equal(scRes.json().matchCount, 1);

  // 6. Music Lists, URL Resolve, Subscriptions, Sync, Exclusions, ListenBrainz & Wantlist
  const resolved = (await get(`/api/music/lists/resolve?url=${encodeURIComponent(`https://musicbrainz.org/series/${SERIES_ID}`)}`)).json();
  assert.equal(resolved.id, `mb-series-${SERIES_ID}`);

  const seriesList = (await get(`/api/music/lists/mb-series-${SERIES_ID}`)).json();
  assert.equal(seriesList.items[0].title, 'Night Beacon');

  const pre = (await post('/api/music/lists/subscriptions/preview', { listId: `mb-series-${SERIES_ID}`, mode: 'add' })).json();
  assert.equal(pre.toAct, 1);

  const sub = (await post('/api/music/lists/subscriptions', { listId: `mb-series-${SERIES_ID}`, mode: 'add' })).json();
  const synced = (await post(`/api/music/lists/subscriptions/${sub.id}/sync`)).json();
  assert.equal(synced.added, 1, 'subscription sync added the album from the MusicBrainz series');

  // Removing an album added by a list adds it to music_list_exclusion
  const addedWork = (await db.query<{ work_id: string }>(`select work_id from external_id where provider = 'musicbrainz' and namespace = 'release_group' and value = $1`, [RG_SIMILAR])).rows[0]!;
  assert.equal((await del(`/api/library/${addedWork.work_id}`)).statusCode, 204);
  const excl = (await get('/api/music/lists/exclusions')).json();
  assert.equal(excl.length, 1);
  assert.equal(excl[0].mbid, RG_SIMILAR);

  // ListenBrainz personal connection & lists
  const lbConn = await put('/api/me/listenbrainz', { username: 'alex' });
  assert.equal(lbConn.statusCode, 200);
  const lbLists = (await get('/api/me/listenbrainz/lists')).json().lists as { id: string }[];
  assert.ok(lbLists.some((l) => l.id === 'lb-me-exploration'));
  const exp = (await get('/api/music/lists/lb-me-exploration')).json();
  assert.equal(exp.items[0].title, 'Night Beacon');

  // Music Wantlist
  assert.equal((await put(`/api/music/watchlist/artist/${SIMILAR}`, { title: 'Salt Fog' })).statusCode, 200);
  const wl = (await get('/api/music/watchlist')).json();
  assert.equal(wl.length, 1);
  assert.equal(wl[0].title, 'Salt Fog');
  assert.equal((await del(`/api/music/watchlist/artist/${SIMILAR}`)).statusCode, 204);

  // 7. Individual songs: search, add standalone song, library page, detail page, lookup & wantlist
  const REC_SINGLE = '88888888-8888-8888-8888-888888888888';
  const trackSearch = (await get('/api/music/search?q=Lanterns&type=track')).json();
  assert.equal(trackSearch.length, 1);
  assert.equal(trackSearch[0].title, 'Lanterns');
  assert.equal(trackSearch[0].artistName, 'Salt Fog');
  assert.equal(trackSearch[0].albumMbid, RG_SIMILAR);
  assert.equal(trackSearch[0].inLibrary, false);

  const addTrackRes = await post('/api/music/tracks', { mbid: REC_SINGLE });
  assert.equal(addTrackRes.statusCode, 201);
  const trackWorkId = addTrackRes.json().id as string;

  const songPage = (await get('/api/library/page?type=music&kind=track&q=Salt%20Fog')).json();
  assert.equal(songPage.total, 1);
  assert.equal(songPage.items[0].id, trackWorkId);
  assert.equal(songPage.items[0].kind, 'track');
  assert.equal(songPage.items[0].albumTitle, 'Night Beacon');
  assert.equal(songPage.items[0].lengthMs, 245000);

  const trackLookup = (await post('/api/library/lookup', { keys: [`track-${REC_SINGLE}`] })).json();
  assert.equal(trackLookup[`track-${REC_SINGLE}`].id, trackWorkId);

  const songDetail = (await get(`/api/music/track/${REC_SINGLE}`)).json();
  assert.equal(songDetail.title, 'Lanterns');
  assert.equal(songDetail.library.workId, trackWorkId);
  assert.equal(songDetail.appearsOn[0].mbid, RG_SIMILAR);

  assert.equal((await put(`/api/music/watchlist/track/${REC_SINGLE}`, { title: 'Lanterns', artistName: 'Salt Fog' })).statusCode, 200);
  const songWl = (await get('/api/music/watchlist')).json();
  assert.equal(songWl[0].kind, 'track');
  assert.equal((await del(`/api/music/watchlist/track/${REC_SINGLE}`)).statusCode, 204);

  await app.close();
});
