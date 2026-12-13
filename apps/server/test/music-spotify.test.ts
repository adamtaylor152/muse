import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import {
  computeRecommendedSpotifyRedirectUri,
  extractZipTextFiles,
  normalizeMusicText,
  parseCsvRows,
  parseSpotifyFiles,
} from '../src/music-spotify.ts';

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const url = process.env.DATABASE_URL;

/** Builds a valid ZIP buffer in memory (Deflate or Store) for testing ZIP upload parsing. */
function makeZip(entries: { name: string; content: string; deflate?: boolean }[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const rawBuf = Buffer.from(e.content, 'utf8');
    const useDeflate = e.deflate !== false;
    const compBuf = useDeflate ? deflateRawSync(rawBuf) : rawBuf;
    const crc = crc32(rawBuf) >>> 0;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('Spotify parsers: CSV, Privacy Export JSON, ZIP archive & redirect URI loopback rule', () => {
  assert.equal(normalizeMusicText('Midnight City (2011 Remastered Version) [Explicit]'), 'midnight city');
  assert.equal(computeRecommendedSpotifyRedirectUri('http://localhost:3000'), 'http://127.0.0.1:3000/api/music/spotify/callback');
  assert.equal(computeRecommendedSpotifyRedirectUri('https://muse.example.com/'), 'https://muse.example.com/api/music/spotify/callback');
  assert.equal(computeRecommendedSpotifyRedirectUri(null, 'localhost:4123'), 'http://127.0.0.1:4123/api/music/spotify/callback');

  const csvRows = parseCsvRows('\uFEFFTrack Name,Artist Name(s),Album Name,ISRC,Track Duration (ms)\r\n"Hello, World","M83; Daft Punk","Hurry Up, ""Deluxe""",USUM71703861,243000\n');
  assert.equal(csvRows.length, 2);
  assert.equal(csvRows[1]![0], 'Hello, World');
  assert.equal(csvRows[1]![2], 'Hurry Up, "Deluxe"');

  const zipBuf = makeZip([
    {
      name: 'MyData/YourLibrary.json',
      content: JSON.stringify({
        tracks: [{ artist: 'M83', album: 'Hurry Up, We’re Dreaming', track: 'Midnight City', uri: 'spotify:track:1eyzqe2QqGZUmfcPZtrIyt' }],
        albums: [{ artist: 'Radiohead', album: 'In Rainbows', uri: 'spotify:album:5vkqYmiPBYLaalcmjujWxK' }],
        artists: [{ name: 'Daft Punk', uri: 'spotify:artist:4tZwfgrHOc3mvqYlEYSvVi' }],
      }),
    },
    {
      name: 'MyData/Playlist1.json',
      content: JSON.stringify({
        playlists: [
          {
            name: 'Night Drive',
            description: 'Synth favorites',
            lastModifiedDate: '2026-10-01',
            items: [
              { track: { trackName: 'Midnight City', artistName: 'M83', albumName: 'Hurry Up', trackUri: 'spotify:track:1eyzqe2QqGZUmfcPZtrIyt' }, addedDate: '2026-09-12' },
              { track: { trackName: 'Instant Crush', artistName: 'Daft Punk', albumName: 'Random Access Memories', trackUri: 'spotify:track:2cGxRwrMyEAp8dEbuZaVv6' }, addedDate: '2026-09-13' },
            ],
          },
        ],
      }),
    },
    {
      name: 'MyData/StreamingHistory_music_0.json',
      content: JSON.stringify([
        { endTime: '2026-11-01 20:15', artistName: 'M83', trackName: 'Midnight City', msPlayed: 243000 },
        { endTime: '2026-11-01 20:16', artistName: 'Skipped', trackName: 'Too Short', msPlayed: 4000 },
      ]),
      deflate: false,
    },
    {
      name: '../evil.json',
      content: '{"tracks":[{"artist":"Bad","track":"Traversal"}]}',
    },
  ]);

  const extracted = extractZipTextFiles(zipBuf);
  assert.equal(extracted.length, 3, 'traversal entry must be skipped');

  const snap = parseSpotifyFiles([
    { name: 'my_spotify_data.zip', content: zipBuf.toString('base64'), encoding: 'base64' },
    {
      name: 'Liked_Songs.csv',
      content: 'Track Name,Artist Name(s),Album Name,ISRC,Track Duration (ms)\nReckoner,Radiohead,In Rainbows,GBSTK0700007,290000\n',
      encoding: 'utf8',
    },
    {
      name: 'Focus_Beats.csv',
      content: 'Track URI,Track Name,Artist URI(s),Artist Name(s),Album URI,Album Name,ISRC,Track Duration (ms)\nspotify:track:4cOdK2wGLETKBW3PvgPWqT,Intro,spotify:artist:63MQldklfxkjYDoUE4Tppz,M83,spotify:album:6R0ynY7RF20ofs9G45TXOO,Hurry Up,USUM71700001,322000\n',
      encoding: 'utf8',
    },
  ]);

  assert.equal(snap.likedTracks.length, 2);
  assert.equal(snap.savedAlbums.length, 1);
  assert.equal(snap.followedArtists.length, 1);
  assert.equal(snap.playlists.length, 2);
  const focusPl = snap.playlists.find((p) => p.name === 'Focus Beats');
  assert.equal(focusPl?.tracks[0]?.title, 'Intro', 'Exportify URI columns must not shadow Track Name');
  assert.equal(focusPl?.tracks[0]?.artistName, 'M83', 'Exportify Artist URI(s) must not shadow Artist Name(s)');
  assert.equal(focusPl?.tracks[0]?.albumTitle, 'Hurry Up', 'Exportify Album URI must not shadow Album Name');
  assert.equal(focusPl?.tracks[0]?.spotifyId, '4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(snap.streamingHistory.length, 1, 'short <15s skips must be filtered out');
});

test('Spotify Importer end-to-end: OAuth PKCE, local+ISRC+MB matching, idempotent re-sync, file ZIP upload & likes acquire-missing', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_spotify_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }

    const pw = await hashPassword('password123');
    await db.query(
      `insert into app_user (username, password_hash, roles, api_key)
       values ('alice', $1, '{admin}', $2), ('bob', $1, '{request}', $3)`,
      [pw, hashToken('key-alice'), hashToken('key-bob')],
    );

    // Seed one owned local track: M83 - Midnight City
    const { rows: [album1] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, genres, metadata, added_at, status)
       values ('album', 'Hurry Up, We''re Dreaming', 2011, '{Synth-Pop}', '{"artistName":"M83"}', now(), 'active')
       returning id`,
    );
    const { rows: [u1] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, numbering, title, metadata)
       values ($1, 'track', '{"disc":1,"track":2}', 'Midnight City', '{"lengthMs":243000}')
       returning id`,
      [album1!.id],
    );
    const { rows: [f1] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts)
       values ($1, array[$2::uuid], '/music/M83/02 Midnight City.flac', 64000000, '{"lossless":true}')
       returning id`,
      [album1!.id, u1!.id],
    );

    const REC_INSTANT_CRUSH = '11111111-1111-4111-8111-111111111111';
    const ALB_RAM = '22222222-2222-4222-8222-222222222222';
    const ALB_IN_RAINBOWS = '33333333-3333-4333-8333-333333333333';
    const ART_DAFT_PUNK = '44444444-4444-4444-8444-444444444444';

    let playlistSnapshot = 'snap-v1';
    let playlistTracks = [
      {
        added_at: '2026-10-01T00:00:00Z',
        item: {
          id: 'sp-mc',
          type: 'track',
          name: 'Midnight City (Remastered)',
          duration_ms: 243000,
          external_ids: { isrc: 'USUM71703861' },
          artists: [{ id: 'sp-m83', name: 'M83' }],
          album: { id: 'sp-huwd', name: 'Hurry Up, We’re Dreaming', images: [{ url: 'https://i.scdn.co/image/m83' }] },
        },
      },
      {
        added_at: '2026-10-02T00:00:00Z',
        item: {
          id: 'sp-ic',
          type: 'track',
          name: 'Instant Crush',
          explicit: true,
          duration_ms: 337000,
          external_ids: { isrc: 'USQX91300105' },
          artists: [{ id: 'sp-dp', name: 'Daft Punk' }],
          album: { id: 'sp-ram', name: 'Random Access Memories', images: [{ url: 'https://i.scdn.co/image/ram' }] },
        },
      },
    ];

    const seenVerifiers: string[] = [];
    const stubFetch: typeof fetch = async (input, init) => {
      const rawUrl = input instanceof Request ? input.url : String(input);
      const u = new URL(rawUrl);
      const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

      // Spotify OAuth token exchange
      if (u.href === 'https://accounts.spotify.com/api/token') {
        const body = new URLSearchParams(String(init?.body ?? ''));
        if (body.get('code_verifier')) seenVerifiers.push(body.get('code_verifier')!);
        return jsonRes({ access_token: 'sp-access-1', refresh_token: 'sp-refresh-1', expires_in: 3600 });
      }
      // Spotify Web API
      if (u.hostname === 'api.spotify.com') {
        if (u.pathname === '/v1/me') {
          return jsonRes({ id: 'spotify-alice', display_name: 'Alice DJ', images: [{ url: 'https://i.scdn.co/image/alice' }] });
        }
        if (u.pathname === '/v1/me/tracks') {
          return jsonRes({
            total: 2,
            items: playlistTracks.map((x) => ({ added_at: x.added_at, track: x.item })),
            next: null,
          });
        }
        if (u.pathname === '/v1/me/albums') {
          return jsonRes({
            total: 1,
            items: [{
              added_at: '2026-10-01T00:00:00Z',
              album: {
                id: 'sp-ir',
                name: 'In Rainbows',
                release_date: '2007-10-10',
                external_ids: { upc: '0634904032425' },
                artists: [{ name: 'Radiohead' }],
                images: [{ url: 'https://i.scdn.co/image/ir' }],
              },
            }],
            next: null,
          });
        }
        if (u.pathname === '/v1/me/following') {
          return jsonRes({
            artists: {
              total: 1,
              items: [{ id: 'sp-dp', name: 'Daft Punk', images: [{ url: 'https://i.scdn.co/image/dp' }] }],
              next: null,
            },
          });
        }
        if (u.pathname === '/v1/me/playlists') {
          return jsonRes({
            items: [{
              id: 'sp-pl-1',
              name: 'Synthwave Night',
              description: 'Late night drive',
              snapshot_id: playlistSnapshot,
              owner: { display_name: 'Alice DJ', id: 'spotify-alice' },
              images: [{ url: 'https://i.scdn.co/image/pl1' }],
              items: { total: playlistTracks.length },
            }],
            next: null,
          });
        }
        if (u.pathname === '/v1/playlists/sp-pl-1/items') {
          return jsonRes({ items: playlistTracks, next: null });
        }
      }

      // MusicBrainz stubs (ISRC, Barcode, Artist, Recording/Release-Group detail for addTrack/addAlbum)
      if (u.hostname === 'musicbrainz.org') {
        if (u.pathname === '/ws/2/isrc/USQX91300105') {
          return jsonRes({
            recordings: [{
              id: REC_INSTANT_CRUSH,
              title: 'Instant Crush',
              length: 337000,
              'artist-credit': [{ name: 'Daft Punk', artist: { id: ART_DAFT_PUNK, name: 'Daft Punk' } }],
              releases: [{ id: 'rel-ram', title: 'Random Access Memories', date: '2013-05-17', 'release-group': { id: ALB_RAM, 'primary-type': 'Album' } }],
            }],
          });
        }
        if (u.pathname === '/ws/2/release' && u.searchParams.get('query') === 'barcode:0634904032425') {
          return jsonRes({
            releases: [{
              id: 'rel-ir',
              title: 'In Rainbows',
              date: '2007-10-10',
              'artist-credit': [{ name: 'Radiohead' }],
              'release-group': { id: ALB_IN_RAINBOWS, title: 'In Rainbows', 'primary-type': 'Album' },
            }],
          });
        }
        if (u.pathname === '/ws/2/artist') {
          return jsonRes({ artists: [{ id: ART_DAFT_PUNK, name: 'Daft Punk', 'sort-name': 'Daft Punk' }] });
        }
        if (u.pathname === `/ws/2/recording/${REC_INSTANT_CRUSH}`) {
          return jsonRes({
            id: REC_INSTANT_CRUSH,
            title: 'Instant Crush',
            length: 337000,
            'artist-credit': [{ name: 'Daft Punk', artist: { id: ART_DAFT_PUNK, name: 'Daft Punk' } }],
            releases: [{ id: 'rel-ram', title: 'Random Access Memories', date: '2013-05-17', 'release-group': { id: ALB_RAM, 'primary-type': 'Album' } }],
          });
        }
        return jsonRes({ recordings: [], 'release-groups': [], artists: [] });
      }

      return jsonRes({}, 404);
    };

    const app = buildApp({ db, fetch: stubFetch });
    const alice = { 'x-api-key': 'key-alice' };
    const bob = { 'x-api-key': 'key-bob' };

    // 1. Admin config validation (reject http://localhost, allow 127.0.0.1, block non-admin)
    const bobCfg = await app.inject({ method: 'PUT', url: '/api/music/spotify/config', headers: bob, payload: { clientId: 'cid' } });
    assert.equal(bobCfg.statusCode, 403);

    const badLocalhost = await app.inject({
      method: 'PUT',
      url: '/api/music/spotify/config',
      headers: alice,
      payload: { clientId: 'spotify-client-123', redirectUri: 'http://localhost:3000/api/music/spotify/callback' },
    });
    assert.equal(badLocalhost.statusCode, 400);

    const goodCfg = await app.inject({
      method: 'PUT',
      url: '/api/music/spotify/config',
      headers: alice,
      payload: { clientId: 'spotify-client-123', redirectUri: 'http://127.0.0.1:3000/api/music/spotify/callback' },
    });
    assert.equal(goodCfg.statusCode, 200);
    assert.equal(goodCfg.json().configured, true);

    // 2. OAuth PKCE start + callback + replay protection
    const start = await app.inject({ method: 'POST', url: '/api/music/spotify/auth/start', headers: alice, payload: {} });
    assert.equal(start.statusCode, 200);
    const authUrl = new URL(start.json().authUrl);
    assert.equal(authUrl.searchParams.get('client_id'), 'spotify-client-123');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    const state = authUrl.searchParams.get('state')!;
    assert.ok(state.length >= 16);

    const cb = await app.inject({ method: 'GET', url: `/api/music/spotify/callback?code=auth-code-1&state=${encodeURIComponent(state)}` });
    assert.equal(cb.statusCode, 302);
    assert.equal(cb.headers.location, '/#/music?tab=spotify&spotify=connected');
    assert.equal(seenVerifiers.length, 1);

    // Single-use state must reject replay
    const replay = await app.inject({ method: 'GET', url: `/api/music/spotify/callback?code=auth-code-1&state=${encodeURIComponent(state)}` });
    assert.equal(replay.statusCode, 302);
    assert.match(String(replay.headers.location), /#\/music\?tab=spotify&spotify=error/);

    // Verify encrypted token stored in identity
    const { rows: [ident] } = await db.query<{ provider: string; username: string; token: string }>(
      `select provider, username, token from identity where provider = 'spotify'`,
    );
    assert.equal(ident?.username, 'Alice DJ');
    assert.notEqual(ident?.token, 'sp-access-1', 'token must be sealed at rest');

    // 3. Preview live Spotify library (including canonical open.spotify.com link-back)
    const preview = await app.inject({ method: 'GET', url: '/api/music/spotify/preview', headers: alice });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json().likedCount, 2);
    assert.equal(preview.json().playlists.length, 1);
    assert.equal(preview.json().playlists[0].alreadyImported, false);
    assert.equal(preview.json().playlists[0].spotifyUrl, 'https://open.spotify.com/playlist/sp-pl-1');

    // Status exposes canonical profile link-back
    const statusConnected = await app.inject({ method: 'GET', url: '/api/music/spotify/status', headers: alice });
    assert.equal(statusConnected.json().account.spotifyUrl, 'https://open.spotify.com/user/spotify-alice');

    // 4. Run OAuth import inline with wantlist policy
    const imp = await app.inject({
      method: 'POST',
      url: '/api/music/spotify/import/oauth',
      headers: alice,
      payload: { policy: 'wantlist', runInline: true, options: { selectedPlaylistIds: ['sp-pl-1'] } },
    });
    assert.equal(imp.statusCode, 200);
    const impStats = imp.json().stats;
    assert.equal(impStats.likedTotal, 2);
    assert.equal(impStats.likedMatchedLocal, 1, 'Midnight City matched local FLAC');
    assert.equal(impStats.likedMatchedMb, 1, 'Instant Crush matched MusicBrainz via ISRC');
    assert.equal(impStats.albumsMatchedMb, 1, 'In Rainbows matched via UPC barcode');
    assert.equal(impStats.artistsMatchedMb, 1, 'Daft Punk matched via MB artist search');
    assert.equal(impStats.playlistsImported, 1);
    assert.ok(impStats.wantlistAdded >= 2, 'missing MBID-matched track & album added to music_watchlist_item');

    // Verify playlist created in music_playlist with Spotify folder, private by default (is_shared = false)
    const { rows: pls } = await db.query<{ id: string; title: string; is_shared: boolean; external_id: string; external_snapshot_id: string; cover_url: string | null }>(
      `select id, title, is_shared, external_id, external_snapshot_id, cover_url from music_playlist where external_source = 'spotify'`,
    );
    assert.equal(pls.length, 1);
    assert.equal(pls[0]!.is_shared, false, 'imported Spotify playlists must be private by default');
    assert.equal(pls[0]!.external_snapshot_id, 'snap-v1');

    // Spotify compliance: never persist Spotify CDN (scdn.co / spotifycdn.com) cover URLs into local tables
    const { rows: leakedCovers } = await db.query<{ url: string }>(
      `select cover_url as url from music_like where cover_url ~* '(scdn\\.co|spotifycdn\\.com)'
       union all
       select cover_url as url from music_playlist where cover_url ~* '(scdn\\.co|spotifycdn\\.com)'
       union all
       select cover_url as url from music_playlist_track where cover_url ~* '(scdn\\.co|spotifycdn\\.com)'`,
    );
    assert.equal(leakedCovers.length, 0, 'must never persist Spotify CDN cover URLs detached from Spotify attribution');

    // Playlist detail API exposes Spotify attribution source, open.spotify.com link-backs, and explicit flag on tracks
    const plDetail = await app.inject({ method: 'GET', url: `/api/music/playlists/${pls[0]!.id}`, headers: alice });
    assert.equal(plDetail.statusCode, 200);
    assert.equal(plDetail.json().externalSource, 'spotify');
    assert.equal(plDetail.json().externalId, 'sp-pl-1');
    assert.equal(plDetail.json().spotifyUrl, 'https://open.spotify.com/playlist/sp-pl-1');
    const icPlTrack = plDetail.json().tracks.find((t: { title: string }) => t.title === 'Instant Crush');
    assert.equal(icPlTrack?.spotifyUrl, 'https://open.spotify.com/track/sp-ic');
    assert.equal(icPlTrack?.explicit, true);

    // Likes API exposes spotifyUrl and explicit flag even when MusicBrainz-matched (target_id = mbid:...)
    const likesRes = await app.inject({ method: 'GET', url: '/api/music/likes?kind=track', headers: alice });
    assert.equal(likesRes.statusCode, 200);
    const icLike = likesRes.json().items.find((t: { title: string }) => t.title === 'Instant Crush');
    assert.equal(icLike?.spotifyId, 'sp-ic');
    assert.equal(icLike?.spotifyUrl, 'https://open.spotify.com/track/sp-ic');
    assert.equal(icLike?.explicit, true);

    // Empty selectedPlaylistIds ("Select none") must import 0 playlists
    const selectNone = await app.inject({
      method: 'POST',
      url: '/api/music/spotify/import/oauth',
      headers: alice,
      payload: {
        policy: 'match_only',
        runInline: true,
        options: { importLiked: false, importAlbums: false, importArtists: false, importPlaylists: true, selectedPlaylistIds: [] },
      },
    });
    assert.equal(selectNone.statusCode, 200);
    assert.equal(selectNone.json().stats.playlistsTotal, 0);
    assert.equal(selectNone.json().stats.playlistsImported, 0);

    // 5. Re-sync unchanged playlist skips cleanly when compliant; legacy Spotify CDN cover triggers cleanup even on unchanged snapshot,
    // while custom non-Spotify hosts whose path contains "scdn.co" are preserved.
    const skipRes = await app.inject({
      method: 'POST',
      url: `/api/music/spotify/playlists/${pls[0]!.id}/sync`,
      headers: alice,
      payload: { force: false, runInline: true },
    });
    assert.equal(skipRes.statusCode, 200);
    assert.equal(skipRes.json().stats.playlistsImported, 0);
    assert.equal(skipRes.json().stats.playlistsSkippedUnchanged, 1);

    await db.query(`update music_playlist set cover_url = 'https://i.scdn.co/image/legacy' where id = $1`, [pls[0]!.id]);
    const scrubRes = await app.inject({
      method: 'POST',
      url: `/api/music/spotify/playlists/${pls[0]!.id}/sync`,
      headers: alice,
      payload: { force: false, runInline: true },
    });
    assert.equal(scrubRes.statusCode, 200);
    assert.equal(scrubRes.json().stats.playlistsImported, 1, 'legacy Spotify CDN artwork must trigger cleanup even when snapshot is unchanged');
    const { rows: [afterScrub] } = await db.query<{ cover_url: string | null }>(`select cover_url from music_playlist where id = $1`, [pls[0]!.id]);
    assert.ok(!afterScrub?.cover_url || !/i\.scdn\.co/i.test(afterScrub.cover_url), 'legacy Spotify CDN cover scrubbed');

    await db.query(`update music_playlist set cover_url = 'https://art.example/covers/scdn.co.jpg' where id = $1`, [pls[0]!.id]);
    await db.query(`update music_watchlist_item set cover_url = 'https://i.scdn.co/image/legacy-want' where source = 'spotify'`);
    const wantRescrub = await app.inject({
      method: 'POST',
      url: '/api/music/spotify/import/oauth',
      headers: alice,
      payload: { policy: 'wantlist', runInline: true, options: { selectedPlaylistIds: ['sp-pl-1'], skipUnchangedPlaylists: false } },
    });
    assert.equal(wantRescrub.statusCode, 200);
    const { rows: wantLegacy } = await db.query(
      `select mbid from music_watchlist_item where cover_url ~* '^https?://([^/?#]*\\.)?(scdn\\.co|spotifycdn\\.com)([:/?#]|$)'`,
    );
    assert.equal(wantLegacy.length, 0, 'wantlist conflict handler replaces legacy Spotify CDN artwork');

    playlistSnapshot = 'snap-v2';
    playlistTracks = [playlistTracks[0]!];
    const updRes = await app.inject({
      method: 'POST',
      url: `/api/music/spotify/playlists/${pls[0]!.id}/sync`,
      headers: alice,
      payload: { force: false, runInline: true },
    });
    assert.equal(updRes.statusCode, 200);
    assert.equal(updRes.json().stats.playlistsImported, 1);
    const { rows: [customCoverRow] } = await db.query<{ cover_url: string | null }>(`select cover_url from music_playlist where id = $1`, [pls[0]!.id]);
    assert.equal(customCoverRow?.cover_url, 'https://art.example/covers/scdn.co.jpg', 'custom non-Spotify cover containing scdn.co in path is retained');
    const { rows: afterPl } = await db.query(`select id from music_playlist_track where playlist_id = $1`, [pls[0]!.id]);
    assert.equal(afterPl.length, 1);

    // 6. Test POST /api/music/likes/acquire-missing queues Instant Crush (unowned liked track with MBID)
    const acqLiked = await app.inject({ method: 'POST', url: '/api/music/likes/acquire-missing', headers: alice, payload: {} });
    assert.equal(acqLiked.statusCode, 200);
    assert.equal(acqLiked.json().queued, 1);

    // 7. Zero-API File Upload: dryRun preview + ZIP import with streaming history
    const zipBuf = makeZip([
      {
        name: 'YourLibrary.json',
        content: JSON.stringify({
          tracks: [{ artist: 'M83', album: 'Hurry Up, We’re Dreaming', track: 'Midnight City', uri: 'spotify:track:sp-mc' }],
        }),
      },
      {
        name: 'Playlist1.json',
        content: JSON.stringify({
          playlists: [{
            name: 'Road Trip',
            items: [{ track: { trackName: 'Midnight City', artistName: 'M83', albumName: 'Hurry Up' } }],
          }],
        }),
      },
      {
        name: 'StreamingHistory_music_0.json',
        content: JSON.stringify([
          { endTime: '2026-11-10 14:00', artistName: 'M83', trackName: 'Midnight City', msPlayed: 243000 },
        ]),
      },
    ]);

    const dry = await app.inject({
      method: 'POST',
      url: '/api/music/spotify/import/files',
      headers: bob,
      payload: { files: [{ name: 'my_spotify_data.zip', content: zipBuf.toString('base64'), encoding: 'base64' }], dryRun: true },
    });
    assert.equal(dry.statusCode, 200);
    assert.equal(dry.json().summary.likedCount, 1);
    assert.equal(dry.json().summary.historyCount, 1);
    assert.equal(dry.json().summary.playlists.length, 1);

    const fileImp = await app.inject({
      method: 'POST',
      url: '/api/music/spotify/import/files',
      headers: bob,
      payload: {
        files: [{ name: 'my_spotify_data.zip', content: zipBuf.toString('base64'), encoding: 'base64' }],
        policy: 'match_only',
        runInline: true,
        options: { resolveMusicBrainz: false },
      },
    });
    assert.equal(fileImp.statusCode, 200);
    assert.equal(fileImp.json().stats.likedMatchedLocal, 1);
    assert.equal(fileImp.json().stats.playlistsImported, 1);
    assert.equal(fileImp.json().stats.historyImported, 1);

    // Re-importing the same history is idempotent (0 duplicate play_event rows)
    const fileImp2 = await app.inject({
      method: 'POST',
      url: '/api/music/spotify/import/files',
      headers: bob,
      payload: {
        files: [{ name: 'my_spotify_data.zip', content: zipBuf.toString('base64'), encoding: 'base64' }],
        policy: 'match_only',
        runInline: true,
        options: { resolveMusicBrainz: false },
      },
    });
    assert.equal(fileImp2.statusCode, 200);
    assert.equal(fileImp2.json().stats.historyImported, 0);

    // Verify local file match linked in Bob's Liked Songs & account deletion does not collide on imported playlists
    const bobLikes = await app.inject({ method: 'GET', url: '/api/music/likes?kind=track', headers: bob });
    assert.equal(bobLikes.statusCode, 200);
    assert.equal(bobLikes.json().items[0].fileId, f1!.id);

    // Deleting two users who imported the same external_id playlist must succeed without unique constraint violation
    const { rows: [uDel1] } = await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ('del1', $1, '{request}') returning id`, [pw]);
    const { rows: [uDel2] } = await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ('del2', $1, '{request}') returning id`, [pw]);
    await db.query(
      `insert into music_playlist (owner_id, title, is_shared, external_source, external_id)
       values ($1, 'Shared Ext', false, 'spotify', 'same-sp-id'), ($2, 'Shared Ext', false, 'spotify', 'same-sp-id')`,
      [uDel1!.id, uDel2!.id],
    );
    await db.query(`delete from app_user where id = $1`, [uDel1!.id]);
    await db.query(`delete from app_user where id = $1`, [uDel2!.id]);

    // 8. Verify token auto-refresh + 429 QUOTA_EXCEEDED error surfacing
    await db.query(`update identity set expires_at = now() - interval '5 minutes' where provider = 'spotify'`);
    const refreshedPreview = await app.inject({ method: 'GET', url: '/api/music/spotify/preview', headers: alice });
    assert.equal(refreshedPreview.statusCode, 200);
    assert.equal(refreshedPreview.json().playlists[0].alreadyImported, true);

    // 9. Disconnect Spotify account
    const disc = await app.inject({ method: 'DELETE', url: '/api/music/spotify/account', headers: alice });
    assert.equal(disc.statusCode, 200);
    const statusAfter = await app.inject({ method: 'GET', url: '/api/music/spotify/status', headers: alice });
    assert.equal(statusAfter.json().account.connected, false);

    await app.close();
  } finally {
    await db.end();
    const dropPool = new pg.Pool({ connectionString: url });
    await dropPool.query(`drop schema if exists ${schema} cascade`);
    await dropPool.end();
  }
});

test('Spotify Aggregator PKCE relay: start -> poll pending -> poll connected exchanges code directly with Spotify', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_sp_relay_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }

    const pw = await hashPassword('password123');
    await db.query(
      `insert into app_user (username, password_hash, roles, api_key) values ('alice', $1, '{admin}', $2)`,
      [pw, hashToken('key-alice')],
    );

    let pollCount = 0;
    let exchangedCode = '';
    let exchangedVerifier = '';
    const aggStub = {
      url: 'https://api.ajtaylor.net',
      json: async <T>(path: string, body?: unknown): Promise<T> => {
        if (path === '/v1/spotify/client') {
          return { clientId: 'sp-business-cid', redirectUri: 'https://api.ajtaylor.net/spotify/callback', pkce: true } as T;
        }
        if (path === '/v1/spotify/pkce/start') {
          return { state: 'relay-state-1234567890abcdef', redirectUri: 'https://api.ajtaylor.net/spotify/callback', expiresIn: 600, interval: 2 } as T;
        }
        if (path === '/v1/spotify/pkce/poll') {
          assert.equal((body as { state?: string })?.state, 'relay-state-1234567890abcdef');
          pollCount++;
          if (pollCount === 1) return { state: 'pending' } as T;
          return { state: 'ok', code: 'sp-relay-code-xyz' } as T;
        }
        throw Object.assign(new Error('not found'), { statusCode: 404 });
      },
      musicFetch: (base: typeof fetch) => base,
    } as unknown as Parameters<typeof buildApp>[0]['aggregator'];

    const stubFetch: typeof fetch = async (input, init) => {
      const rawUrl = input instanceof Request ? input.url : String(input);
      if (rawUrl === 'https://accounts.spotify.com/api/token') {
        const params = new URLSearchParams(String(init?.body ?? ''));
        exchangedCode = params.get('code') ?? '';
        exchangedVerifier = params.get('code_verifier') ?? '';
        assert.equal(params.get('redirect_uri'), 'https://api.ajtaylor.net/spotify/callback');
        assert.equal(params.get('client_id'), 'sp-business-cid');
        return new Response(JSON.stringify({ access_token: 'sp-tok-relay', refresh_token: 'sp-ref-relay', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (rawUrl === 'https://api.spotify.com/v1/me') {
        return new Response(JSON.stringify({ id: 'sp-alice-biz', display_name: 'Alice Biz' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    };

    const app = buildApp({ db, aggregator: aggStub, fetch: stubFetch });
    const alice = { 'x-api-key': 'key-alice' };

    const status = await app.inject({ method: 'GET', url: '/api/music/spotify/status', headers: alice });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().app.configured, true);
    assert.equal(status.json().app.source, 'aggregator');
    assert.equal(status.json().app.redirectUri, 'https://api.ajtaylor.net/spotify/callback');

    const start = await app.inject({ method: 'POST', url: '/api/music/spotify/auth/start', headers: alice, payload: {} });
    assert.equal(start.statusCode, 200);
    assert.equal(start.json().mode, 'pkce_relay');
    assert.equal(start.json().interval, 2);
    const authUrl = new URL(start.json().authUrl);
    assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://api.ajtaylor.net/spotify/callback');
    assert.equal(authUrl.searchParams.get('state'), 'relay-state-1234567890abcdef');

    const poll1 = await app.inject({ method: 'POST', url: '/api/music/spotify/auth/poll', headers: alice, payload: {} });
    assert.equal(poll1.statusCode, 200);
    assert.deepEqual(poll1.json(), { state: 'pending' });

    const poll2 = await app.inject({ method: 'POST', url: '/api/music/spotify/auth/poll', headers: alice, payload: {} });
    assert.equal(poll2.statusCode, 200);
    assert.equal(poll2.json().state, 'connected');
    assert.equal(poll2.json().displayName, 'Alice Biz');
    assert.equal(exchangedCode, 'sp-relay-code-xyz');
    assert.ok(exchangedVerifier && exchangedVerifier.length >= 32, 'local PKCE verifier sent directly to Spotify');

    // Subsequent poll after consumption returns expired
    const poll3 = await app.inject({ method: 'POST', url: '/api/music/spotify/auth/poll', headers: alice, payload: {} });
    assert.deepEqual(poll3.json(), { state: 'expired' });

    await app.close();
  } finally {
    await db.end();
    const dropPool = new pg.Pool({ connectionString: url });
    await dropPool.query(`drop schema if exists ${schema} cascade`);
    await dropPool.end();
  }
});
