import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JellyfinServer, parseEmbyWebhook, parseJellyfinWebhook } from '../src/index.ts';
import { stubFetch } from './stub.ts';

const authResponse = { AccessToken: 'access-1', User: { Id: 'user-1', Name: 'alice', Policy: { IsAdministrator: true } } };

test('Jellyfin api key goes in the Authorization MediaBrowser header', async () => {
  const { fetch, calls } = stubFetch({ '/System/Info': { Id: 'srv', ServerName: 'Jelly', Version: '10.10.3' } });
  const s = new JellyfinServer({ url: 'http://jf:8096/', apiKey: 'key-1', deviceId: 'dev-1', fetch });
  assert.deepEqual(await s.system(), { id: 'srv', name: 'Jelly', version: '10.10.3' });
  assert.equal(calls[0]!.url, 'http://jf:8096/System/Info');
  assert.equal(
    calls[0]!.headers.authorization,
    'MediaBrowser Client="MUSE", Device="MUSE", DeviceId="dev-1", Version="0.1.0", Token="key-1"',
  );
  assert.equal(calls[0]!.headers['x-emby-authorization'], undefined);
  assert.equal(calls[0]!.headers.accept, 'application/json');
});

test('Emby uses X-Emby-Authorization and X-Emby-Token', async () => {
  const { fetch, calls } = stubFetch({ '/System/Info': { Id: 'srv', ServerName: 'Emby', Version: '4.8' } });
  const s = new JellyfinServer({ url: 'http://emby:8096/emby', apiKey: 'key-2', flavor: 'emby', fetch });
  await s.system();
  assert.equal(calls[0]!.url, 'http://emby:8096/emby/System/Info');
  assert.equal(calls[0]!.headers['x-emby-authorization'], 'MediaBrowser Client="MUSE", Device="MUSE", DeviceId="muse", Version="0.1.0"');
  assert.equal(calls[0]!.headers['x-emby-token'], 'key-2');
  assert.equal(calls[0]!.headers.authorization, undefined);
});

for (const flavor of ['jellyfin', 'emby'] as const) {
  test(`${flavor}: username/password authenticates lazily, then uses the token`, async () => {
    const { fetch, calls } = stubFetch({ '/Users/AuthenticateByName': authResponse, '/Users': [authResponse.User] });
    const s = new JellyfinServer({ url: 'http://jf', username: 'alice', password: 'pw', flavor, fetch });
    const users = await s.users();
    assert.deepEqual(users, [{ id: 'user-1', name: 'alice', isAdmin: true }]);
    assert.equal(s.userId, 'user-1');
    const [auth, list] = calls;
    assert.equal(auth!.method, 'POST');
    assert.deepEqual(JSON.parse(auth!.body!), { Username: 'alice', Pw: 'pw' });
    const authKey = flavor === 'emby' ? 'x-emby-authorization' : 'authorization';
    assert.ok(auth!.headers[authKey]!.startsWith('MediaBrowser Client="MUSE"'));
    assert.ok(!auth!.headers[authKey]!.includes('Token='));
    if (flavor === 'emby') assert.equal(list!.headers['x-emby-token'], 'access-1');
    else assert.ok(list!.headers.authorization!.endsWith('Token="access-1"'));
  });
}

test('libraries, items with ProviderIds and played state, refresh', async () => {
  const { fetch, calls } = stubFetch({
    '/Library/VirtualFolders': [{ Name: 'Movies', ItemId: 'lib-1', CollectionType: 'movies', Locations: ['/movies'] }],
    '/Users/user-1/Items': {
      TotalRecordCount: 1,
      Items: [
        {
          Id: 'm1',
          Type: 'Movie',
          Name: 'The Matrix',
          ProductionYear: 1999,
          Path: '/movies/The Matrix (1999)/m.mkv',
          DateCreated: '2026-01-01T00:00:00Z',
          ProviderIds: { Tmdb: '603', Imdb: 'tt0133093' },
          UserData: { Played: true, PlayCount: 2, LastPlayedDate: '2026-11-01T00:00:00Z' },
        },
      ],
    },
    '/Library/Refresh': undefined,
    '/Library/Media/Updated': undefined,
  });
  const s = new JellyfinServer({ url: 'http://jf', apiKey: 'k', fetch });
  assert.deepEqual(await s.libraries(), [{ id: 'lib-1', name: 'Movies', collectionType: 'movies', locations: ['/movies'] }]);

  const page = await s.items({ parentId: 'lib-1', includeItemTypes: ['Movie'], startIndex: 0, limit: 50, userId: 'user-1' });
  const url = new URL(calls[1]!.url);
  assert.equal(url.searchParams.get('ParentId'), 'lib-1');
  assert.equal(url.searchParams.get('IncludeItemTypes'), 'Movie');
  assert.equal(url.searchParams.get('Limit'), '50');
  assert.equal(url.searchParams.get('Recursive'), 'true');
  assert.ok(url.searchParams.get('Fields')!.includes('ProviderIds'));
  assert.equal(page.total, 1);
  const m = page.items[0]!;
  assert.deepEqual(m.aliases, [
    { provider: 'tmdb', namespace: 'movie', value: '603' },
    { provider: 'imdb', namespace: 'movie', value: 'tt0133093' },
  ]);
  assert.equal(m.played, true);
  assert.equal(m.playCount, 2);

  await s.refreshLibrary();
  assert.equal(calls[2]!.method, 'POST');
  await s.refreshPaths(['/movies/New (2026)']);
  assert.deepEqual(JSON.parse(calls[3]!.body!), { Updates: [{ Path: '/movies/New (2026)', UpdateType: 'Modified' }] });
  assert.equal(calls[3]!.headers['content-type'], 'application/json');
});

test('parseJellyfinWebhook maps generic payload', () => {
  const raw = readFileSync(new URL('./fixtures/jellyfin-webhook.json', import.meta.url), 'utf8');
  assert.deepEqual(parseJellyfinWebhook(raw), {
    event: 'media.scrobble',
    ratingKey: 'a1b2c3',
    type: 'Movie',
    title: 'Example Movie',
    guids: [
      { provider: 'tmdb', namespace: 'movie', value: '603' },
      { provider: 'imdb', namespace: 'movie', value: 'tt0133093' },
    ],
    user: { id: 'user-1', title: 'alice' },
    serverId: 'jf-server-1',
  });
  const added = parseJellyfinWebhook({ NotificationType: 'ItemAdded', ItemId: 'e1', ItemType: 'Episode', Provider_tvdb: '9001' });
  assert.equal(added.event, 'library.new');
  assert.deepEqual(added.guids, [{ provider: 'tvdb', namespace: 'episode', value: '9001' }]);
  assert.equal(added.user, undefined);
  assert.equal(parseJellyfinWebhook({ NotificationType: 'PlaybackStop', PlayedToCompletion: 'False' }).event, 'media.stop');
});

test('Jellyfin parity: rich session telemetry, audio tracks, terminate, BoxSet collections, mediaInfo, and health', async () => {
  const { fetch, calls } = stubFetch({
    '/Sessions': [
      {
        Id: 'sess-1',
        UserId: 'u1',
        UserName: 'sam',
        DeviceName: 'Apple TV',
        Client: 'Swiftfin',
        RemoteEndPoint: '203.0.113.10',
        PlayState: { IsPaused: false, PositionTicks: 600_000_000, PlayMethod: 'Transcode', AudioStreamIndex: 1, SubtitleStreamIndex: 2 },
        TranscodingInfo: {
          IsVideoDirect: false,
          IsAudioDirect: false,
          VideoCodec: 'h264',
          AudioCodec: 'aac',
          Width: 1920,
          Height: 1080,
          Bitrate: 12_000_000,
          HardwareAccelerationType: 'vaapi',
          TranscodeReasons: ['SubtitleCodecNotSupported'],
        },
        NowPlayingItem: {
          Id: 'm-4k',
          Type: 'Movie',
          Name: 'Dune',
          Container: 'mkv',
          RunTimeTicks: 90_000_000_000,
          ProviderIds: { Tmdb: '438631' },
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'hevc', Width: 3840, Height: 2160 },
            { Type: 'Audio', Index: 1, Codec: 'truehd', Channels: 8 },
            { Type: 'Subtitle', Index: 2, Codec: 'pgssub', Language: 'eng' },
          ],
        },
      },
      {
        Id: 'sess-2',
        UserId: 'u2',
        UserName: 'jordan',
        DeviceName: 'iPhone',
        Client: 'Finamp',
        RemoteEndPoint: '192.168.1.42',
        PlayState: { IsPaused: false, PositionTicks: 300_000_000, PlayMethod: 'DirectPlay' },
        NowPlayingItem: {
          Id: 'tr-1',
          Type: 'Audio',
          Name: 'Weird Fishes',
          Album: 'In Rainbows',
          AlbumArtist: 'Radiohead',
          RunTimeTicks: 3_180_000_000,
        },
      },
    ],
    '/Sessions/sess-1/Message': undefined,
    '/Sessions/sess-1/Playing/Stop': undefined,
    '/Collections': { Id: 'box-1' },
    '/Collections/box-1/Items': undefined,
    '/Items': {
      Items: [
        {
          Id: 'm-4k',
          Type: 'Movie',
          Name: 'Dune',
          SortName: 'dune',
          Path: '/movies/Dune.mkv',
          MediaSources: [
            {
              Id: 'src-1',
              Path: '/movies/Dune.mkv',
              Size: 50_000_000_000,
              Container: 'mkv',
              Bitrate: 45_000_000,
              MediaStreams: [
                { Type: 'Video', Index: 0, Codec: 'hevc', Width: 3840, Height: 2160, VideoRangeType: 'DOVI' },
                { Type: 'Audio', Index: 1, Codec: 'truehd', Channels: 8, Language: 'eng' },
                { Type: 'Subtitle', Index: 2, Codec: 'pgssub', Language: 'eng' },
              ],
            },
          ],
        },
      ],
    },
    '/System/Info': { Id: 'srv', ServerName: 'Jelly', Version: '10.10.6', OperatingSystemDisplayName: 'Linux', HasPendingRestart: false, HasUpdateAvailable: true },
    '/ScheduledTasks': [{ Id: 't1', Name: 'Clean Cache Directory', Key: 'CleanCache', State: 'Idle', LastExecutionResult: { Status: 'Completed' } }],
    '/ScheduledTasks/Running/t1': undefined,
  });

  const s = new JellyfinServer({ url: 'http://jf:8096', apiKey: 'k', fetch });
  const sessions = await s.sessions();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0]!.sessionId, 'sess-1');
  assert.equal(sessions[0]!.decision, 'transcode');
  assert.equal(sessions[0]!.stream?.videoResolution, '4k');
  assert.equal(sessions[0]!.stream?.transcodeResolution, '1080p');
  assert.equal(sessions[0]!.stream?.transcodeHw, true);
  assert.equal(sessions[0]!.stream?.subtitleDecision, 'burn');
  assert.equal(sessions[0]!.stream?.location, 'wan');
  assert.equal(sessions[0]!.stream?.bandwidth, 12_000);
  assert.equal(sessions[1]!.type, 'track');
  assert.equal(sessions[1]!.showTitle, 'Radiohead');
  assert.equal(sessions[1]!.albumTitle, 'In Rainbows');
  assert.equal(sessions[1]!.stream?.location, 'lan');

  await s.terminate('sess-1', 'Stopping 4K transcode');
  const msgCall = calls.find((c) => c.url.endsWith('/Sessions/sess-1/Message'));
  const stopCall = calls.find((c) => c.url.endsWith('/Sessions/sess-1/Playing/Stop'));
  assert.ok(msgCall && JSON.parse(msgCall.body!).Text === 'Stopping 4K transcode');
  assert.ok(stopCall && stopCall.method === 'POST');

  const colId = await s.createCollection('Leaving Soon', ['m-4k']);
  assert.equal(colId, 'box-1');
  await s.addToCollection('box-1', ['m-2']);
  await s.removeFromCollection('box-1', ['m-4k']);

  const info = await s.mediaInfo('m-4k');
  assert.ok(info?.analyzed);
  assert.equal(info?.media[0]!.videoResolution, '4k');
  assert.equal(info?.media[0]!.streams[0]!.hdr, 'DOVI');
  assert.equal(info?.media[0]!.streams[2]!.burnRisk, true);

  const health = await s.systemHealth();
  assert.equal(health.version, '10.10.6');
  assert.equal(health.hasUpdateAvailable, true);
  assert.equal(health.tasks[0]!.name, 'Clean Cache Directory');
  await s.runTask('t1');
});

test('Emby creditsAt uses Chapters MarkerType=CreditsStart, Jellyfin falls back on 404, and parseEmbyWebhook handles native payloads', async () => {
  const { fetch: embyFetch, calls: embyCalls } = stubFetch({
    '/Items': {
      Items: [{
        Id: 'ep-1',
        Chapters: [
          { MarkerType: 'IntroStart', StartPositionTicks: 600_000_000 },
          { MarkerType: 'CreditsStart', StartPositionTicks: 24_000_000_000 },
        ],
      }],
    },
    '/Playlists': { Id: 'pl-emby-1' },
  });
  const emby = new JellyfinServer({ url: 'http://emby:8096', apiKey: 'k', flavor: 'emby', fetch: embyFetch });
  assert.equal(await emby.creditsAt('ep-1'), 2_400_000);
  assert.ok(embyCalls[0]!.url.includes('/Items?Ids=ep-1&Fields=Chapters'));

  await emby.createAudioPlaylist('Road Trip', ['t1', 't2']);
  const plCall = embyCalls.find((c) => c.url.endsWith('/Playlists'));
  assert.equal(JSON.parse(plCall!.body!).IsPublic, true);

  // Jellyfin < 10.10 fallback when /MediaSegments returns 404
  const jfFetch = (async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.pathname.startsWith('/MediaSegments/')) return new Response('Not Found', { status: 404 });
    if (u.pathname === '/Items') {
      return Response.json({ Items: [{ Chapters: [{ MarkerType: 'CreditsStart', StartPositionTicks: 30_000_000_000 }] }] });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
  const jf = new JellyfinServer({ url: 'http://jf:8096', apiKey: 'k', flavor: 'jellyfin', fetch: jfFetch });
  assert.equal(await jf.creditsAt('ep-2'), 3_000_000);

  // Native Emby webhook payloads
  assert.deepEqual(
    parseEmbyWebhook({
      Event: 'playback.start',
      Server: { Id: 'srv-emby' },
      User: { Id: 'u-1', Name: 'Alex' },
      Item: { Id: '1234', Type: 'Movie', Name: 'The Matrix', ProviderIds: { Tmdb: '603', Imdb: 'tt0133093' } },
    }),
    {
      event: 'media.play',
      ratingKey: '1234',
      type: 'Movie',
      title: 'The Matrix',
      guids: [
        { provider: 'tmdb', namespace: 'movie', value: '603' },
        { provider: 'imdb', namespace: 'movie', value: 'tt0133093' },
      ],
      user: { id: 'u-1', title: 'Alex' },
      serverId: 'srv-emby',
    },
  );
  assert.equal(parseEmbyWebhook({ Event: 'playback.stop', PlaybackInfo: { PlayedToCompletion: true }, Item: { Id: '1' } }).event, 'media.scrobble');
  assert.equal(parseEmbyWebhook({ Event: 'playback.stop', PlaybackInfo: { PlayedToCompletion: false }, Item: { Id: '1' } }).event, 'media.stop');
  assert.equal(parseEmbyWebhook({ Event: 'library.new', Item: { Id: '99', Type: 'Episode' } }).event, 'library.new');
  assert.equal(parseEmbyWebhook({ Event: 'item.markplayed', Item: { Id: '99', Type: 'Movie' } }).event, 'media.scrobble');
  assert.equal(parseEmbyWebhook({ Event: 'item.markunplayed', Item: { Id: '99', Type: 'Movie' } }).event, 'media.unscrobble');
});

test('Phase 2: websocketUrl, in-place replaceAudioPlaylist, Base64 uploadImage, remoteImages, updateMetadata, and activityLog', async () => {
  const ops: string[] = [];
  let failAdd = true;
  let plGone = false;
  let postedBody: string | undefined;
  let updatedDto: Record<string, any> | undefined;

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    ops.push(`${method} ${u.pathname}`);
    if (u.pathname === '/Users') return Response.json([{ Id: 'admin-1', Name: 'Admin', Policy: { IsAdministrator: true } }]);
    if (u.pathname === '/Playlists' && method === 'POST') return Response.json({ Id: 'pl-new' });
    if (u.pathname === '/Playlists/pl-1/Items' && method === 'GET') {
      if (plGone) return new Response('Not Found', { status: 404 });
      return Response.json({ Items: [{ Id: 't1', PlaylistItemId: 'e1' }, { Id: 't2', PlaylistItemId: 'e2' }] });
    }
    if (u.pathname === '/Playlists/pl-1/Items' && method === 'POST') {
      if (failAdd) return new Response('Boom', { status: 500 });
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Playlists/pl-1/Items' && method === 'DELETE') return new Response(null, { status: 204 });
    if (u.pathname === '/Items/m1/Images/Primary' && method === 'GET') {
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    if (u.pathname === '/Items/m1/Images/Primary' && method === 'POST') {
      postedBody = String(init?.body ?? '');
      assert.equal(new Headers(init?.headers).get('content-type'), 'image/jpeg');
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Items/m1/RemoteImages' && method === 'GET') {
      return Response.json({ Images: [{ Url: 'https://img/p.jpg', ThumbnailUrl: 'https://img/p-sm.jpg', ProviderName: 'TheMovieDb' }] });
    }
    if (u.pathname === '/Items/m1/RemoteImages/Download' && method === 'POST') return new Response(null, { status: 204 });
    if (u.pathname === '/Users/admin-1/Items/m1' && method === 'GET') {
      return Response.json({ Id: 'm1', Name: 'Dune', Overview: 'Old', LockedFields: ['Genres'] });
    }
    if (u.pathname === '/Items/m1' && method === 'POST') {
      updatedDto = JSON.parse(String(init?.body ?? '{}'));
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/ActivityLog/Entries') {
      return Response.json({ Items: [{ Id: 7, Name: 'Played Dune', Type: 'VideoPlaybackStopped', ItemId: 'm1', UserId: 'u1', Date: '2026-12-01T12:00:00Z' }] });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const jf = new JellyfinServer({ url: 'https://jf.local:8920', apiKey: 'k1', deviceId: 'dev1', fetch: fetchImpl });
  assert.equal(await jf.websocketUrl(), 'wss://jf.local:8920/socket?api_key=k1&deviceId=dev1');
  const emby = new JellyfinServer({ url: 'http://emby:8096', apiKey: 'k2', flavor: 'emby', deviceId: 'dev2', fetch: fetchImpl });
  assert.equal(await emby.websocketUrl(), 'ws://emby:8096/embywebsocket?api_key=k2&deviceId=dev2');

  // Exact match is a no-op
  ops.length = 0;
  assert.equal(await jf.replaceAudioPlaylist('pl-1', ['t1', 't2'], { name: 'Mix' }), 'pl-1');
  assert.ok(!ops.some((o) => o.startsWith('POST ') || o.startsWith('DELETE ')));

  // Failed POST preserves old entries
  ops.length = 0;
  await assert.rejects(() => jf.replaceAudioPlaylist('pl-1', ['t3'], { name: 'Mix' }));
  assert.ok(!ops.some((o) => o.startsWith('DELETE ')));

  // Successful POST appends before DELETE
  ops.length = 0;
  failAdd = false;
  assert.equal(await jf.replaceAudioPlaylist('pl-1', ['t3'], { name: 'Mix' }), 'pl-1');
  assert.deepEqual(ops, ['GET /Playlists/pl-1/Items', 'POST /Playlists/pl-1/Items', 'DELETE /Playlists/pl-1/Items']);

  // 404 recreates when name provided
  plGone = true;
  assert.equal(await jf.replaceAudioPlaylist('pl-1', ['t3'], { name: 'Mix' }), 'pl-new');

  // Artwork & metadata
  const dl = await jf.downloadImage('m1', 'Primary');
  assert.deepEqual([...dl!.bytes], [1, 2, 3, 4]);
  await jf.uploadImage('m1', 'Primary', new Uint8Array([10, 20, 30]), 'image/jpeg');
  assert.equal(postedBody, Buffer.from([10, 20, 30]).toString('base64'));
  const remote = await jf.remoteImages('m1', 'Primary');
  assert.equal(remote[0]!.provider, 'TheMovieDb');
  await jf.setRemoteImage('m1', 'Primary', 'https://img/p.jpg');
  await jf.updateMetadata('m1', { sortName: 'Dune 01', overview: 'Spice' });
  assert.equal(updatedDto?.ForcedSortName, 'Dune 01');
  assert.equal(updatedDto?.Overview, 'Spice');
  assert.ok(updatedDto?.LockedFields.includes('Genres') && updatedDto?.LockedFields.includes('Overview'));
  assert.ok(!updatedDto?.LockedFields.includes('Name'), 'must not lock display Name when setting ForcedSortName');

  // Reverse-order chunking for removeFromPlaylist (>50 entries keeps Jellyfin PlaylistItem{N} indices invariant)
  const deletedChunks: string[] = [];
  const chunkFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (init?.method === 'DELETE' && u.pathname === '/Playlists/pl-big/Items') {
      deletedChunks.push(u.searchParams.get('entryIds') ?? '');
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const jfChunk = new JellyfinServer({ url: 'http://jf:8096', apiKey: 'k', fetch: chunkFetch });
  const ids = Array.from({ length: 65 }, (_, i) => `PlaylistItem${i}`);
  await jfChunk.removeFromPlaylist('pl-big', ids);
  assert.equal(deletedChunks.length, 2);
  assert.ok(deletedChunks[0]!.startsWith('PlaylistItem50,'), 'tail chunk must be deleted first');
  assert.ok(deletedChunks[1]!.startsWith('PlaylistItem0,'), 'head chunk must be deleted last');

  const log = await jf.activityLog();
  assert.equal(log[0]!.itemId, 'm1');
});

test('Phase 3: user provisioning, full-DTO updateUserPolicy, Quick Connect, avatar, encodingConfig & plugins', async () => {
  let savedPolicy: Record<string, any> | undefined;
  let embyPwBody: Record<string, any> | undefined;
  let deleted = false;
  let qcAuth = false;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (u.pathname === '/Users/New' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      return Response.json({ Id: 'u-new', Name: body.Name, Policy: { IsAdministrator: false, EnableAllFolders: false, EnabledFolders: [] } });
    }
    if (u.pathname === '/Users/u-new/Password' && method === 'POST') {
      embyPwBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Users/u-new' && method === 'GET') {
      return Response.json({
        Id: 'u-new',
        Name: 'Sam',
        PrimaryImageTag: 'tag1',
        Policy: {
          IsAdministrator: false,
          IsDisabled: false,
          EnableAllFolders: false,
          EnabledFolders: ['lib-1'],
          EnableLiveTvAccess: true, // existing unrelated flag must be preserved!
          MaxActiveSessions: 2,
          MaxParentalRatingScore: null, // must NOT be overwritten with { Value: ... } when null
        },
      });
    }
    if (u.pathname === '/Users/u-new/Policy' && method === 'POST') {
      savedPolicy = JSON.parse(String(init?.body ?? '{}'));
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Users/u-new' && method === 'DELETE') {
      deleted = true;
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Users/u-new/Images/Primary') {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }
    if (u.pathname === '/QuickConnect/Enabled') return Response.json(true);
    if (u.pathname === '/QuickConnect/Initiate' && method === 'POST') {
      return Response.json({ Secret: 'sec-123', Code: '654321', Authenticated: false });
    }
    if (u.pathname === '/QuickConnect/Connect') {
      return Response.json({ Secret: 'sec-123', Code: '654321', Authenticated: qcAuth });
    }
    if (u.pathname === '/Users/AuthenticateWithQuickConnect' && method === 'POST') {
      return Response.json({ AccessToken: 'qc-tok', User: { Id: 'u-qc', Name: 'Casey', Policy: { IsAdministrator: false } } });
    }
    if (u.pathname === '/System/Configuration/encoding') {
      return Response.json({ HardwareAccelerationType: 'none', EnableTonemapping: false });
    }
    if (u.pathname === '/Plugins') {
      return Response.json([{ Id: 'p1', Name: 'Webhook', Version: '10.0', Status: 'Active' }]);
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const jf = new JellyfinServer({ url: 'http://jf:8096', apiKey: 'k', fetch: fetchImpl });
  const created = await jf.createUser('Sam', 'secret123');
  assert.equal(created.id, 'u-new');
  const fetched = await jf.getUser('u-new');
  assert.equal(fetched?.maxActiveSessions, 2);
  assert.equal(fetched?.hasAvatar, true);

  await jf.updateUserPolicy('u-new', { isDisabled: true, enabledFolders: ['lib-1', 'lib-2'], maxParentalRating: 5 });
  assert.equal(savedPolicy?.IsDisabled, true);
  assert.deepEqual(savedPolicy?.EnabledFolders, ['lib-1', 'lib-2']);
  assert.equal(savedPolicy?.MaxParentalRating, 5);
  assert.equal(savedPolicy?.MaxParentalRatingScore, null, 'null MaxParentalRatingScore must not become an object');
  assert.equal(savedPolicy?.EnableLiveTvAccess, true, 'unrelated Policy fields must be preserved');

  await jf.updateUserPolicy('u-new', { maxParentalRating: null });
  assert.equal(savedPolicy?.MaxParentalRating, null);
  assert.equal(savedPolicy?.MaxParentalRatingScore, null);

  const avatar = await jf.downloadUserAvatar('u-new');
  assert.equal(avatar?.contentType, 'image/png');
  assert.equal(avatar?.bytes[0], 0x89);

  // Emby createUser sets password via POST /Users/{id}/Password
  const emby = new JellyfinServer({ url: 'http://emby:8096', apiKey: 'k', flavor: 'emby', fetch: fetchImpl });
  await emby.createUser('Sam', 'emby-pw');
  assert.equal(embyPwBody?.NewPw, 'emby-pw');
  assert.equal(await emby.quickConnectEnabled(), false);

  // Quick Connect (works without an API key)
  const anonJf = new JellyfinServer({ url: 'http://jf:8096', fetch: fetchImpl });
  assert.equal(await anonJf.quickConnectEnabled(), true);
  const init = await anonJf.quickConnectInitiate();
  assert.equal(init.code, '654321');
  assert.equal((await anonJf.quickConnectCheck(init.secret)).authenticated, false);
  qcAuth = true;
  assert.equal((await anonJf.quickConnectCheck(init.secret)).authenticated, true);
  const auth = await anonJf.authenticateWithQuickConnect(init.secret);
  assert.equal(auth.token, 'qc-tok');
  assert.equal(auth.user.id, 'u-qc');

  const enc = await jf.encodingConfig();
  assert.equal(enc?.hardwareAccelerationType, 'none');
  const plugs = await jf.plugins();
  assert.equal(plugs[0]!.name, 'Webhook');

  await jf.deleteUser('u-new');
  assert.equal(deleted, true);
});

test('Phase 4: Jellyfin/Emby transcodeReasons, mediaInfo markers, setFavorite & setLike', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${u.pathname}${u.search}`);
    if (u.pathname === '/Sessions') {
      return Response.json([{
        Id: 's1', UserId: 'u1', UserName: 'sam', DeviceName: 'TV', Client: 'Web',
        PlayState: { PlayMethod: 'Transcode', PositionTicks: 10_000_000, IsPaused: false },
        TranscodingInfo: {
          IsVideoDirect: false, IsAudioDirect: true, VideoCodec: 'h264', Width: 1920, Height: 1080,
          CompletionPercentage: 33.5, TranscodeReasons: ['VideoCodecNotSupported', 'SubtitleCodecNotSupported'],
        },
        NowPlayingItem: { Id: 'i1', Type: 'Movie', Name: 'Dune', RunTimeTicks: 90_000_000, MediaStreams: [{ Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160 }] },
      }]);
    }
    if (u.pathname === '/Items' && u.searchParams.get('Ids') === 'i1') {
      return Response.json({
        Items: [{
          Id: 'i1', Type: 'Movie', Name: 'Dune',
          Chapters: [{ MarkerType: 'IntroStart', StartPositionTicks: 10000 }],
          MediaSources: [{ Id: 'ms1', MediaStreams: [{ Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160 }] }],
        }],
      });
    }
    if (u.pathname === '/MediaSegments/i1') {
      return Response.json({ Items: [{ Type: 'Intro', StartTicks: 10000 }, { Type: 'Outro', StartTicks: 8000000 }] });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const jf = new JellyfinServer({ url: 'http://jf:8096', apiKey: 'k', fetch: fetchImpl });
  const [sess] = await jf.sessions();
  assert.equal(sess!.stream?.transcodeProgress, 33.5);
  assert.deepEqual(sess!.stream?.transcodeReasons, ['VideoCodecNotSupported', 'SubtitleCodecNotSupported']);

  const info = await jf.mediaInfo('i1');
  assert.deepEqual(info?.markers, { hasIntro: true, hasCredits: true, count: 2 });

  await jf.setFavorite('u1', 'i1', true);
  await jf.setFavorite('u1', 'i1', false);
  await jf.setLike('u1', 'i1', true);
  await jf.setLike('u1', 'i1', null);
  assert.ok(calls.includes('POST /Users/u1/FavoriteItems/i1'));
  assert.ok(calls.includes('DELETE /Users/u1/FavoriteItems/i1'));
  assert.ok(calls.includes('POST /Users/u1/Items/i1/Rating?likes=true'));
  assert.ok(calls.includes('DELETE /Users/u1/Items/i1/Rating'));

  // UserData.Likes: null must stay undefined, not false!
  const { toJellyfinItem } = await import('../src/jellyfin.ts');
  const unrated = toJellyfinItem({ Id: 'i2', Type: 'Movie', Name: 'Unrated', UserData: { IsFavorite: false, Likes: null } });
  assert.equal(unrated.isFavorite, false);
  assert.equal(unrated.likes, undefined, 'null UserData.Likes must not parse as false');
});

test('Emby’s tag list turned around means only those tags, not none of them', async () => {
  const fetch = (async () => Response.json([
    { Id: 'a', Name: 'Block', Policy: { BlockedTags: ['scary'], IsTagBlockingModeInclusive: false } },
    { Id: 'b', Name: 'Only', Policy: { BlockedTags: ['kids'], IncludeTags: ['family'], IsTagBlockingModeInclusive: true } },
  ])) as typeof globalThis.fetch;
  const users = await new JellyfinServer({ url: 'http://emby.test', apiKey: 'k', flavor: 'emby', fetch }).users();
  assert.deepEqual(users.map((u) => [u.blockedTags, u.allowedTags]), [[['scary'], undefined], [undefined, ['family', 'kids']]]);
});
