import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  checkPin,
  createPin,
  parsePlexWebhook,
  plexResources,
  setPlexClientId,
  plexUser,
  plexHomeUsers,
  plexHomeSwitch,
  findPlexConnection,
  plexWatchlist,
  plexWatchlistCheck,
  PlexServer,
  HttpError,
} from '../src/index.ts';
import { stubFetch } from './stub.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('createPin posts strong pin with client headers and builds auth url', async () => {
  const { fetch, calls } = stubFetch({ '/api/v2/pins': { id: 123, code: 'abcd1234' } });
  const pin = await createPin({ clientId: 'muse-client', product: 'MUSE', fetch });
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.url, 'https://plex.tv/api/v2/pins?strong=true');
  assert.equal(calls[0]!.headers['x-plex-client-identifier'], 'muse-client');
  assert.equal(calls[0]!.headers['x-plex-product'], 'MUSE');
  assert.equal(calls[0]!.headers.accept, 'application/json');
  assert.equal(pin.id, 123);
  assert.equal(pin.code, 'abcd1234');
  assert.ok(pin.authUrl.startsWith('https://app.plex.tv/auth#?'));
  const params = new URLSearchParams(pin.authUrl.split('#?')[1]);
  assert.equal(params.get('clientID'), 'muse-client');
  assert.equal(params.get('code'), 'abcd1234');
  assert.equal(params.get('context[device][product]'), 'MUSE');
});

test('checkPin returns null until approved, then the token', async () => {
  let approved = false;
  const { fetch, calls } = stubFetch({ '/api/v2/pins/123': () => ({ id: 123, authToken: approved ? 'tok-1' : null }) });
  assert.equal(await checkPin(123, { clientId: 'c', fetch }), null);
  approved = true;
  assert.equal(await checkPin(123, { clientId: 'c', fetch }), 'tok-1');
  assert.equal(calls[1]!.headers['x-plex-client-identifier'], 'c');
});

test('plexUser sends X-Plex-Token header, never in the url', async () => {
  const { fetch, calls } = stubFetch({
    '/api/v2/user': { id: 7, uuid: 'u-7', username: 'alice', email: 'a@example.com', thumb: 'https://plex.tv/t.png', authToken: 'x' },
  });
  const u = await plexUser('secret-token', { clientId: 'c', fetch });
  assert.deepEqual(u, { id: 7, uuid: 'u-7', username: 'alice', email: 'a@example.com', thumb: 'https://plex.tv/t.png' });
  assert.equal(calls[0]!.headers['x-plex-token'], 'secret-token');
  assert.ok(!calls[0]!.url.includes('secret-token'));
});

test('http errors do not leak the token', async () => {
  const { fetch } = stubFetch({});
  await assert.rejects(plexUser('secret-token', { fetch }), (e: unknown) => e instanceof HttpError && !e.message.includes('secret-token'));
});

test('plexResources keeps servers and orders connections local, https, relay last', async () => {
  const { fetch } = stubFetch({
    '/api/v2/resources': [
      { name: 'Phone', provides: 'player', clientIdentifier: 'p', connections: [] },
      {
        name: 'Home',
        provides: 'server',
        clientIdentifier: 'srv',
        owned: true,
        accessToken: 'srv-token',
        connections: [
          { protocol: 'https', uri: 'https://relay.plex.direct:8443', local: false, relay: true },
          { protocol: 'https', uri: 'https://1-2-3-4.plex.direct:32400', local: false, relay: false },
          { protocol: 'http', uri: 'http://192.168.1.5:32400', local: true, relay: false },
          { protocol: 'https', uri: 'https://192-168-1-5.plex.direct:32400', local: true, relay: false },
        ],
      },
    ],
  });
  const res = await plexResources('t', { fetch });
  assert.equal(res.length, 1);
  assert.equal(res[0]!.accessToken, 'srv-token');
  assert.deepEqual(
    res[0]!.connections.map((c) => c.uri),
    [
      'https://192-168-1-5.plex.direct:32400',
      'http://192.168.1.5:32400',
      'https://1-2-3-4.plex.direct:32400',
      'https://relay.plex.direct:8443',
    ],
  );
});

test('plex.tv calls carry the installation client ID when none is given (plex.tv refuses resources without it)', async () => {
  const { fetch, calls } = stubFetch({ '/api/v2/resources': [] });
  setPlexClientId('install-id');
  await plexResources('t', { fetch });
  assert.equal(calls[0]!.headers['x-plex-client-identifier'], 'install-id');
});

const server = (fetch: typeof globalThis.fetch) => new PlexServer({ url: 'http://pms:32400/', token: 'pms-token', clientId: 'muse-client', fetch });

test('PlexServer identity and sections', async () => {
  const { fetch, calls } = stubFetch({
    '/identity': { MediaContainer: { machineIdentifier: 'mid', version: '1.41.0' } },
    '/library/sections': {
      MediaContainer: {
        Directory: [{ key: '1', title: 'TV', type: 'show', agent: 'tv.plex.agents.series', Location: [{ id: 1, path: '/tv' }] }],
      },
    },
  });
  const s = server(fetch);
  assert.deepEqual(await s.identity(), { machineIdentifier: 'mid', version: '1.41.0' });
  assert.deepEqual(await s.sections(), [{ key: '1', title: 'TV', type: 'show', agent: 'tv.plex.agents.series', locations: ['/tv'] }]);
  for (const c of calls) {
    assert.equal(c.headers['x-plex-token'], 'pms-token');
    assert.equal(c.headers['x-plex-client-identifier'], 'muse-client');
    assert.equal(c.headers['x-plex-product'], 'MUSE');
    assert.equal(c.headers.accept, 'application/json');
  }
  assert.equal(calls[0]!.url, 'http://pms:32400/identity');
});

test('items pages with X-Plex-Container-Start/Size and includeGuids', async () => {
  const all = Array.from({ length: 5 }, (_, i) => ({
    ratingKey: String(100 + i),
    type: 'movie',
    title: `Movie ${i}`,
    guid: `plex://movie/m${i}`,
    Guid: [{ id: `tmdb://${i}` }],
    viewCount: i,
    lastViewedAt: i ? 1_700_000_000 + i : undefined,
    Media: [{ Part: [{ file: `/movies/m${i}.mkv` }] }],
  }));
  const { fetch, calls } = stubFetch({
    '/library/sections/2/all': (c) => {
      const start = Number(c.headers['x-plex-container-start']);
      const size = Number(c.headers['x-plex-container-size']);
      return { MediaContainer: { totalSize: all.length, offset: start, Metadata: all.slice(start, start + size) } };
    },
  });
  const s = server(fetch);
  const page = await s.items('2', { type: 'movie', offset: 2, size: 2 });
  assert.equal(page.total, 5);
  assert.deepEqual(page.items.map((i) => i.ratingKey), ['102', '103']);
  assert.ok(calls[0]!.url.includes('type=1'));
  assert.ok(calls[0]!.url.includes('includeGuids=1'));
  assert.equal(page.items[0]!.viewCount, 2);
  assert.equal(page.items[0]!.lastViewedAt, 1_700_000_002);
  assert.deepEqual(page.items[0]!.files, ['/movies/m2.mkv']);
  assert.deepEqual(page.items[0]!.aliases, [
    { provider: 'tmdb', namespace: 'movie', value: '2' },
    { provider: 'plex', namespace: 'movie', value: 'm2' },
  ]);

  calls.length = 0;
  const keys: string[] = [];
  for await (const it of s.allItems('2', { size: 2 })) keys.push(it.ratingKey);
  assert.deepEqual(keys, ['100', '101', '102', '103', '104']);
  assert.deepEqual(calls.map((c) => c.headers['x-plex-container-start']), ['0', '2', '4']);
});

test('allEpisodes, refreshPath, sessions, users', async () => {
  const { fetch, calls } = stubFetch({
    '/library/metadata/55/allLeaves': {
      MediaContainer: { Metadata: [{ ratingKey: '56', type: 'episode', title: 'E1', index: 1, parentIndex: 1, Guid: [{ id: 'tvdb://9001' }] }] },
    },
    '/library/sections/1/refresh': undefined,
    '/status/sessions': {
      MediaContainer: {
        Metadata: [{ ratingKey: '56', type: 'episode', title: 'E1', viewOffset: 1000, User: { id: 3, title: 'bob' }, Player: { state: 'playing' } }],
      },
    },
    'plex.tv/api/v2/friends': [{ id: 3, uuid: 'u-3', username: 'bob', email: 'b@example.com', thumb: 'x' }],
  });
  const s = server(fetch);
  const eps = await s.allEpisodes('55');
  assert.deepEqual(eps[0]!.aliases, [{ provider: 'tvdb', namespace: 'episode', value: '9001' }]);
  assert.ok(calls[0]!.url.includes('includeGuids=1'));

  await s.refreshPath('1', '/tv/Show Name (2020)/Season 01');
  assert.equal(calls[1]!.url, 'http://pms:32400/library/sections/1/refresh?path=%2Ftv%2FShow+Name+%282020%29%2FSeason+01');

  const sess = await s.sessions();
  assert.deepEqual(sess[0]!.user, { id: '3', title: 'bob' });
  assert.equal(sess[0]!.state, 'playing');

  const users = await s.users();
  assert.equal(users[0]!.username, 'bob');
  assert.equal(calls[3]!.headers['x-plex-token'], 'pms-token');
});

test('plexWatchlist pages the discover provider', async () => {
  const items = [
    { ratingKey: 'a', type: 'movie', title: 'A', year: 2001, guid: 'plex://movie/aaa', Guid: [{ id: 'imdb://tt1' }] },
    { ratingKey: 'b', type: 'show', title: 'B', guid: 'plex://show/bbb' },
    { ratingKey: 'c', type: 'movie', title: 'C', guid: 'plex://movie/ccc' },
  ];
  const { fetch, calls } = stubFetch({
    'discover.provider.plex.tv/library/sections/watchlist/all': (c) => {
      const start = Number(c.headers['x-plex-container-start']);
      return { MediaContainer: { totalSize: 3, Metadata: items.slice(start, start + 2) } };
    },
  });
  const list = await plexWatchlist('user-token', { fetch, pageSize: 2 });
  assert.deepEqual(list.map((i) => i.title), ['A', 'B', 'C']);
  assert.deepEqual(list[0]!.aliases, [
    { provider: 'imdb', namespace: 'movie', value: 'tt1' },
    { provider: 'plex', namespace: 'movie', value: 'aaa' },
  ]);
  assert.equal(list[1]!.aliases[0]!.namespace, 'series');
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.headers['x-plex-token'], 'user-token');
});

test('parsePlexWebhook handles multipart body, JSON string, and object', () => {
  const json = fixture('plex-webhook-payload.json');
  const boundary = '------------------------abc123';
  const multipart = [
    `--${boundary}`,
    'Content-Disposition: form-data; name="payload"',
    'Content-Type: application/json',
    '',
    json,
    `--${boundary}`,
    'Content-Disposition: form-data; name="thumb"; filename="image.jpg"',
    'Content-Type: image/jpeg',
    '',
    '\xff\xd8binary',
    `--${boundary}--`,
    '',
  ].join('\r\n');

  const expected = {
    event: 'library.new',
    ratingKey: '4242',
    type: 'episode',
    title: 'Pilot',
    guids: [
      { provider: 'imdb', namespace: 'episode', value: 'tt0959621' },
      { provider: 'tmdb', namespace: 'episode', value: '62085' },
      { provider: 'tvdb', namespace: 'episode', value: '349232' },
      { provider: 'plex', namespace: 'episode', value: '5d9c0874ffd9ef001e99607a' },
    ],
    user: { id: '1', title: 'owner' },
    serverId: 'srv-uuid-1',
  };
  assert.deepEqual(parsePlexWebhook(multipart), expected);
  assert.deepEqual(parsePlexWebhook(new TextEncoder().encode(multipart)), expected);
  assert.deepEqual(parsePlexWebhook(json), expected);
  assert.deepEqual(parsePlexWebhook(JSON.parse(json)), expected);
  const scrobble = parsePlexWebhook({ ...JSON.parse(json), event: 'media.scrobble' });
  assert.equal(scrobble.event, 'media.scrobble');
  assert.throws(() => parsePlexWebhook('--x\r\nContent-Disposition: form-data; name="other"\r\n\r\nhi\r\n--x--'));
});

test('plexHomeUsers reads the XML list, keeps managed users and decodes entities', async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<MediaContainer friendlyName="myPlexAccount" size="2">
  <User id="11" uuid="u-11" admin="1" restricted="0" title="Owner" username="owner" email="o@example.com" thumb="https://plex.tv/users/u-11/avatar?c=1&amp;x=2"/>
  <User id="12" uuid="u-12" admin="0" restricted="1" title="Kids &amp; Co" username="" email="" thumb="" restrictionProfile="older_kid" protected="1"/>
</MediaContainer>`;
  const calls: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => { calls.push(new Headers(init.headers).get('x-plex-token')!); return new Response(xml); }) as typeof globalThis.fetch;
  const users = await plexHomeUsers('owner-token', { fetch });
  assert.deepEqual(users, [
    { id: 11, uuid: 'u-11', username: 'owner', email: 'o@example.com', thumb: 'https://plex.tv/users/u-11/avatar?c=1&x=2', managed: false, admin: true, pin: false, restrictionProfile: undefined },
    { id: 12, uuid: 'u-12', username: 'Kids & Co', email: undefined, thumb: undefined, managed: true, admin: false, pin: true, restrictionProfile: 'older_kid' },
  ]);
  assert.deepEqual(calls, ['owner-token']);
});

test('plexHomeSwitch posts the PIN and returns the profile token; a wrong PIN is an HttpError', async () => {
  const calls: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url} ${new Headers(init.headers).get('x-plex-token')}`);
    return new URL(url).searchParams.get('pin') === '4321' || !url.includes('pin')
      ? new Response('<?xml version="1.0" encoding="UTF-8"?>\n<user id="12" authenticationToken="kid-token" title="Kids"/>')
      : new Response('<Response code="1041"/>', { status: 401 });
  }) as typeof globalThis.fetch;
  assert.equal(await plexHomeSwitch('owner-token', 12, '4321', { fetch }), 'kid-token');
  assert.equal(await plexHomeSwitch('owner-token', 12, undefined, { fetch }), 'kid-token');
  await assert.rejects(plexHomeSwitch('owner-token', 12, '0000', { fetch }), (e: unknown) => e instanceof HttpError && e.status === 401);
  assert.deepEqual(calls, [
    'POST https://plex.tv/api/home/users/12/switch?pin=4321 owner-token',
    'POST https://plex.tv/api/home/users/12/switch owner-token',
    'POST https://plex.tv/api/home/users/12/switch?pin=0000 owner-token',
  ]);
});

test('findPlexConnection tries every address at once and keeps the best-ranked one that answers as this server', async () => {
  const seen: string[] = [];
  const fetch = (async (url: string) => {
    seen.push(url);
    if (url.startsWith('http://10.0.0.5')) throw new TypeError('fetch failed');
    if (url.startsWith('http://imposter')) return Response.json({ MediaContainer: { machineIdentifier: 'other' } });
    await new Promise((r) => setTimeout(r, url.includes('relay') ? 1 : 30)); // the relay answers first but ranks last
    return Response.json({ MediaContainer: { machineIdentifier: 'm1' } });
  }) as typeof globalThis.fetch;
  const uris = ['http://10.0.0.5:32400', 'http://imposter:32400', 'https://remote.plex.direct:32400/', 'https://relay.plex.direct:8443'];
  assert.equal(await findPlexConnection(uris, 't', { machineId: 'm1', fetch }), 'https://remote.plex.direct:32400');
  assert.equal(seen.length, 4, 'all at once');
  assert.equal(await findPlexConnection(uris.slice(0, 2), 't', { machineId: 'm1', fetch }), undefined);
});

test('creditsAt reads the earliest credits marker', async () => {
  const { fetch } = stubFetch({
    '/library/metadata/77': { MediaContainer: { Metadata: [{ ratingKey: '77', Marker: [{ type: 'intro', startTimeOffset: 1000 }, { type: 'credits', startTimeOffset: 5_400_000 }, { type: 'credits', startTimeOffset: 5_900_000 }] }] } },
    '/library/metadata/78': { MediaContainer: { Metadata: [{ ratingKey: '78' }] } },
  });
  const s = new PlexServer({ url: 'http://pms:32400', token: 't', fetch });
  assert.equal(await s.creditsAt('77'), 5_400_000);
  assert.equal(await s.creditsAt('78'), undefined);
});

test('sessions captures rich stream diagnostics and track album titles', async () => {
  const { fetch } = stubFetch({
    '/status/sessions': {
      MediaContainer: {
        Metadata: [{
          sessionKey: '9',
          ratingKey: '501',
          type: 'movie',
          title: 'Dune',
          User: { id: '42', title: 'Sam' },
          Player: { state: 'playing', title: 'Apple TV 4K', product: 'Plex for Apple TV', platform: 'tvOS', address: '203.0.113.5', local: false, relayed: false },
          Session: { id: 'sess-uuid-9', bandwidth: 28400, location: 'wan' },
          Media: [{ videoCodec: 'hevc', audioCodec: 'truehd', videoResolution: '4k', audioChannels: 8, container: 'mkv', Part: [{ Stream: [{ streamType: 1, decision: 'transcode', codec: 'hevc' }, { streamType: 2, selected: true, decision: 'transcode', codec: 'truehd' }, { streamType: 3, selected: true, decision: 'burn' }] }] }],
          TranscodeSession: { videoDecision: 'transcode', audioDecision: 'transcode', videoCodec: 'h264', audioCodec: 'eac3', height: 1080, transcodeHwFullPipeline: true },
        }, {
          sessionKey: '10',
          ratingKey: '502',
          type: 'track',
          title: 'Weird Fishes/Arpeggi',
          parentTitle: 'In Rainbows',
          grandparentTitle: 'Radiohead',
          User: { id: '43', title: 'Riley' },
          Player: { state: 'playing', title: 'iPhone', product: 'Plexamp', platform: 'iOS', local: false },
          Session: { id: 'sess-uuid-10', bandwidth: 920, location: 'wan' },
          Media: [{ audioCodec: 'flac', Part: [{ Stream: [{ streamType: 2, selected: true, decision: 'directplay', codec: 'flac' }] }] }],
        }],
      },
    },
  });
  const s = new PlexServer({ url: 'http://pms:32400', token: 't', fetch });
  const [live, track] = await s.sessions();
  assert.equal(live!.sessionId, 'sess-uuid-9');
  assert.equal(live!.decision, 'transcode');
  assert.equal(live!.stream?.bandwidth, 28400);
  assert.equal(live!.stream?.location, 'wan');
  assert.equal(live!.stream?.videoResolution, '4k');
  assert.equal(live!.stream?.transcodeVideoCodec, 'h264');
  assert.equal(live!.stream?.transcodeResolution, '1080p');
  assert.equal(live!.stream?.transcodeHw, true);
  assert.equal(live!.stream?.subtitleDecision, 'burn');
  assert.equal(track!.albumTitle, 'In Rainbows');
  assert.equal(track!.stream?.audioCodec, 'flac');
});

test('collections lists collections in a library section', async () => {
  const { fetch } = stubFetch({
    '/library/sections/1/collections': { MediaContainer: { Metadata: [{ ratingKey: '900', title: 'Leaving Soon', childCount: 2 }] } },
  });
  const s = new PlexServer({ url: 'http://pms:32400', token: 't', fetch });
  assert.deepEqual(await s.collections('1'), [{ ratingKey: '900', title: 'Leaving Soon', subtype: undefined, childCount: 2 }]);
});

test('mediaInfo parses HDR, audio, burn-risk subtitles, accessibility, and item actions', async () => {
  const { fetch, calls } = stubFetch({
    '/library/metadata/101/analyze': {},
    '/library/metadata/101/refresh': {},
    '/library/metadata/101': {
      MediaContainer: {
        Metadata: [{
          ratingKey: '101', type: 'movie', title: 'Dune', titleSort: 'Dune', editionTitle: 'IMAX', librarySectionID: '1',
          Media: [{
            id: '1', videoResolution: '4k', videoCodec: 'hevc', audioCodec: 'truehd', audioChannels: 8, bitrate: 62000, container: 'mkv',
            Part: [{
              id: '2', file: '/movies/Dune.mkv', size: 50_000_000_000, accessible: true, exists: true,
              Stream: [
                { id: '10', streamType: 1, codec: 'hevc', DOVIPresent: true, displayTitle: '4K DoVi (HEVC)' },
                { id: '11', streamType: 2, codec: 'truehd', language: 'English', languageCode: 'eng', channels: 8, default: true },
                { id: '12', streamType: 3, codec: 'pgs', language: 'English', languageCode: 'eng', forced: false },
              ],
            }],
          }],
        }],
      },
    },
  });
  const s = new PlexServer({ url: 'http://pms:32400', token: 't', fetch });
  const info = await s.mediaInfo('101');
  assert.equal(info?.editionTitle, 'IMAX');
  assert.equal(info?.unavailable, false);
  assert.equal(info?.analyzed, true);
  assert.equal(info?.media[0]!.streams[0]!.hdr, 'Dolby Vision');
  assert.equal(info?.media[0]!.streams[2]!.burnRisk, true);
  await s.analyze('101');
  await s.refreshMetadata('101');
  assert.equal(calls[1]!.method, 'PUT');
  assert.ok(calls[1]!.url.endsWith('/library/metadata/101/analyze'));
  assert.ok(calls[2]!.url.endsWith('/library/metadata/101/refresh'));
});

test('artwork, metadata curation, server health, bandwidth, and maintenance calls', async () => {
  const { fetch, calls } = stubFetch({
    '/library/metadata/101/posters': { MediaContainer: { Metadata: [{ key: '/p1', thumb: '/t1', provider: 'tmdb', selected: true }] } },
    '/library/metadata/101/arts': { MediaContainer: { Metadata: [{ key: '/a1', thumb: '/at1', selected: false }] } },
    '/library/sections/1/emptyTrash': {},
    '/library/sections/1/all': { MediaContainer: { Metadata: [{ ratingKey: '202', type: 'movie', title: 'Missing Film', Media: [{ Part: [{ accessible: false, exists: false, file: '/gone.mkv' }] }] }] } },
    '/library/clean/bundles': {},
    '/library/optimize': {},
    '/statistics/resources': { MediaContainer: { StatisticsResources: [{ at: 1700000000, hostCpuUtilization: 18.5, processCpuUtilization: 4.2, hostMemoryUtilization: 52.1, processMemoryUtilization: 6.4 }] } },
    '/statistics/bandwidth': { MediaContainer: { StatisticsBandwidth: [{ at: 1700000000, accountID: 1, lan: false, bytes: 120_000_000 }] } },
    '/updater/status': { MediaContainer: { Release: [{ version: '1.41.5.9522', added: 1700000100 }] } },
  });
  const s = new PlexServer({ url: 'http://pms:32400', token: 't', fetch });
  assert.equal((await s.posters('101'))[0]!.selected, true);
  assert.equal((await s.arts('101')).length, 1);
  await s.setPoster('101', 'https://image.tmdb.org/t/p/original/p.jpg');
  await s.setArt('101', 'https://image.tmdb.org/t/p/original/b.jpg');
  await s.updateMetadata('1', '101', 'movie', { titleSort: 'Dune 2', editionTitle: 'Director Cut' });
  assert.equal((await s.unavailableItems('1'))[0]!.ratingKey, '202');
  assert.equal((await s.resources(6))[0]!.hostCpuUtilization, 18.5);
  assert.equal((await s.bandwidth(4))[0]!.bytes, 120_000_000);
  assert.equal((await s.checkUpdate()).version, '1.41.5.9522');
  await s.emptyTrash('1');
  await s.cleanBundles();
  await s.optimizeDatabase();
  assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('/library/metadata/101/posters?url=')));
  assert.ok(calls.some((c) => c.method === 'PUT' && c.url.includes('editionTitle.value=Director+Cut') && c.url.includes('editionTitle.locked=1')));
  assert.ok(calls.some((c) => c.method === 'PUT' && c.url.includes('/library/sections/1/emptyTrash')));
  assert.ok(calls.some((c) => c.method === 'PUT' && c.url.includes('/library/clean/bundles')));
  assert.ok(calls.some((c) => c.method === 'PUT' && c.url.includes('/library/optimize?async=1')));
});

test('replaceAudioPlaylist preserves existing entries until PUT succeeds, handles empty clear, and recreates on 404', async () => {
  const ops: string[] = [];
  let putFails = true;
  let playlistGone = false;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    ops.push(`${method} ${u.pathname}`);
    if (u.pathname === '/playlists' && method === 'POST') {
      return Response.json({ MediaContainer: { Metadata: [{ ratingKey: 'pl-new' }] } });
    }
    if (playlistGone && u.pathname.startsWith('/playlists/pl-1')) {
      return new Response('Not found', { status: 404 });
    }
    if (u.pathname === '/playlists/pl-1/items' && method === 'GET') {
      return Response.json({ MediaContainer: { Metadata: [{ ratingKey: '10', playlistItemID: 1001 }, { ratingKey: '11', playlistItemID: 1002 }] } });
    }
    if (u.pathname === '/playlists/pl-1/items' && method === 'PUT') {
      if (putFails) return new Response('Boom', { status: 500 });
      return Response.json({ MediaContainer: { leafCountAdded: 2 } });
    }
    if (u.pathname.startsWith('/playlists/pl-1/items') && method === 'DELETE') {
      return new Response('', { status: 200 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const s = new PlexServer({ url: 'http://pms:32400', token: 't', fetch: fetchImpl });

  // #102: Failed PUT must NOT delete existing items
  await assert.rejects(() => s.replaceAudioPlaylist('pl-1', 'mid', ['20', '21'], { title: 'Mix' }), HttpError);
  assert.ok(!ops.some((op) => op.startsWith('DELETE ')), 'existing playlist must stay untouched when PUT fails');

  // #102: Successful PUT appends replacement tracks BEFORE deleting superseded playlistItemIDs
  ops.length = 0;
  putFails = false;
  const kept = await s.replaceAudioPlaylist('pl-1', 'mid', ['20', '21'], { title: 'Mix' });
  assert.equal(kept, 'pl-1');
  assert.deepEqual(ops, [
    'GET /playlists/pl-1/items',
    'PUT /playlists/pl-1/items',
    'DELETE /playlists/pl-1/items/1001',
    'DELETE /playlists/pl-1/items/1002',
  ]);

  // #102: Empty keys list deliberately clears the playlist
  ops.length = 0;
  await s.replaceAudioPlaylist('pl-1', 'mid', []);
  assert.deepEqual(ops, ['DELETE /playlists/pl-1/items']);

  // #47: Deleted (404) playlist is recreated when title is provided and returns new ratingKey
  ops.length = 0;
  playlistGone = true;
  const recreated = await s.replaceAudioPlaylist('pl-1', 'mid', ['20', '21'], { title: 'Mix' });
  assert.equal(recreated, 'pl-new');
  assert.ok(ops.includes('POST /playlists'));

  // Without title, 404 propagates so callers without title still know it is missing
  await assert.rejects(() => s.replaceAudioPlaylist('pl-1', 'mid', ['20']), (e: unknown) => e instanceof HttpError && e.status === 404);
});

test('unavailableItems pages large sections and stops at limit; plexWatchlistCheck honors ETag 304; createCollection supports album', async () => {
  const seenOffsets: string[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const h = new Headers(init?.headers);
    if (u.pathname === '/library/sections/2/allLeaves') {
      const start = Number(h.get('x-plex-container-start') ?? 0);
      seenOffsets.push(String(start));
      const items = [
        { ratingKey: `ep-${start + 1}`, type: 'episode', title: `Ep ${start + 1}`, Media: [{ Part: [{ accessible: false, exists: false, file: `/gone-${start + 1}.mkv` }] }] },
        { ratingKey: `ep-${start + 2}`, type: 'episode', title: `Ep ${start + 2}`, Media: [{ Part: [{ accessible: true, exists: true, file: `/ok-${start + 2}.mkv` }] }] },
      ];
      return Response.json({ MediaContainer: { totalSize: 100, size: items.length, Metadata: items } });
    }
    if (u.pathname === '/library/collections' && init?.method === 'POST') {
      assert.equal(u.searchParams.get('type'), '9');
      return Response.json({ MediaContainer: { Metadata: [{ ratingKey: 'col-alb-1' }] } });
    }
    if (u.host === 'discover.provider.plex.tv') {
      if (h.get('if-none-match') === '"wl-v1"') return new Response(null, { status: 304, headers: { etag: '"wl-v1"' } });
      return new Response(
        JSON.stringify({ MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: 'rk1', type: 'movie', title: 'Dune', Guid: [{ id: 'tmdb://438631' }] }] } }),
        { status: 200, headers: { 'content-type': 'application/json', etag: '"wl-v1"' } },
      );
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const s = new PlexServer({ url: 'http://pms:32400', token: 't', fetch: fetchImpl });
  const missing = await s.unavailableItems('2', 'show', { limit: 2, pageSize: 2 });
  assert.deepEqual(missing.map((m) => m.ratingKey), ['ep-1', 'ep-3']);
  assert.deepEqual(seenOffsets, ['0', '2']);

  assert.equal(await s.createCollection({ machineId: 'm1', sectionKey: '3', type: 'album', title: 'Top Albums', keys: ['a1'] }), 'col-alb-1');

  const first = await plexWatchlistCheck('tok', { fetch: fetchImpl });
  assert.equal(first.notModified, false);
  assert.equal(first.etag, '"wl-v1"');
  assert.equal(first.items.length, 1);

  const second = await plexWatchlistCheck('tok', { fetch: fetchImpl, etag: first.etag });
  assert.equal(second.notModified, true);
  assert.deepEqual(second.items, []);

  // Multi-page watchlist must NOT return an etag (otherwise page 2+ edits would be hidden behind page 0's 304)
  const multiFetch = (async (_input: string | URL, init?: RequestInit) => {
    const start = Number(new Headers(init?.headers).get('x-plex-container-start') ?? 0);
    const meta = start === 0
      ? [{ ratingKey: 'a', type: 'movie', title: 'A' }, { ratingKey: 'b', type: 'movie', title: 'B' }]
      : [{ ratingKey: 'c', type: 'movie', title: 'C' }];
    return new Response(
      JSON.stringify({ MediaContainer: { totalSize: 3, Metadata: meta } }),
      { status: 200, headers: { 'content-type': 'application/json', etag: '"page0-only"' } },
    );
  }) as typeof fetch;
  const multi = await plexWatchlistCheck('tok', { fetch: multiFetch, pageSize: 2 });
  assert.equal(multi.items.length, 3);
  assert.equal(multi.etag, undefined);
});

test('Phase 3: incremental delta filters, Fix Match, duplicates, merge/split, and prefs redaction', async () => {
  const seenUrls: { method: string; url: string }[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    seenUrls.push({ method, url });
    const u = new URL(url);
    if (u.pathname === '/library/sections/1/all') {
      return Response.json({
        MediaContainer: {
          totalSize: 1,
          Metadata: [{ ratingKey: '77', type: 'movie', title: 'Alien', year: 1979, Media: [{ Part: [{ file: '/m/a1.mkv' }] }, { Part: [{ file: '/m/a2.mkv' }] }] }],
        },
      });
    }
    if (u.pathname === '/library/metadata/77/matches') {
      return Response.json({ MediaContainer: { SearchResult: [{ guid: 'plex://movie/5d776824', name: 'Alien', year: 1979, score: 100 }] } });
    }
    if (u.pathname === '/library/metadata/77/match' && method === 'PUT') return Response.json({});
    if (u.pathname === '/library/metadata/77/merge' && method === 'PUT') return Response.json({});
    if (u.pathname === '/library/metadata/77/split' && method === 'PUT') return Response.json({});
    if (u.pathname === '/:/prefs') {
      return Response.json({
        MediaContainer: {
          Setting: [
            { id: 'autoEmptyTrash', value: 'true', type: 'bool' },
            { id: 'HardwareAcceleratedCodecs', value: '0', type: 'bool' },
            { id: 'TranscoderThrottleBuffer', value: '60', type: 'int' },
            { id: 'PlexOnlineToken', value: 'super-secret', type: 'text' },
            { id: 'PlexOnlineMail', value: 'owner@example.com', type: 'text' },
            { id: 'HiddenThing', value: 'nope', type: 'text', hidden: '1' },
          ],
        },
      });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const s = new PlexServer({ url: 'http://pms:32400', token: 't', fetch: fetchImpl });
  const delta = await s.items('1', { type: 'movie', updatedSince: 1700000000, addedSince: 1699999000 });
  assert.equal(delta.items.length, 1);
  assert.ok(seenUrls[0]!.url.includes('updatedAt>>=1700000000'));
  assert.ok(seenUrls[0]!.url.includes('addedAt>>=1699999000'));

  assert.deepEqual(await s.duplicates('1', 'movie', { limit: 0 }), []);
  const dups = await s.duplicates('1', 'movie');
  assert.equal(dups.length, 1);
  assert.ok(seenUrls[1]!.url.includes('duplicate=1'));

  const cands = await s.matches('77', { title: 'Alien', year: 1979 });
  assert.equal(cands[0]!.guid, 'plex://movie/5d776824');
  assert.equal(cands[0]!.score, 100);

  await s.fixMatch('77', 'plex://movie/5d776824', 'Alien');
  await s.mergeItems('77', ['78', '79']);
  await s.splitItem('77');
  assert.ok(seenUrls.some((c) => c.method === 'PUT' && c.url.includes('/library/metadata/77/match?guid=plex%3A%2F%2Fmovie%2F5d776824')));
  assert.ok(seenUrls.some((c) => c.method === 'PUT' && c.url.includes('/library/metadata/77/merge?ids=78,79')));
  assert.ok(seenUrls.some((c) => c.method === 'PUT' && c.url.endsWith('/library/metadata/77/split')));

  const prefs = await s.prefs();
  assert.equal(prefs.autoEmptyTrash, true);
  assert.equal(prefs.HardwareAcceleratedCodecs, false);
  assert.equal(prefs.TranscoderThrottleBuffer, 60);
  assert.equal(prefs.PlexOnlineToken, undefined, 'sensitive prefs must be stripped');
  assert.equal(prefs.PlexOnlineMail, undefined, 'email prefs must be stripped');
  assert.equal(prefs.HiddenThing, undefined, 'hidden prefs must be stripped');
});

test('Phase 4: activities, rich transcode telemetry, markers, labels (merge & comma-safe replace), sharing_settings, friend settings & webhooks', async () => {
  let shareBody: Record<string, any> | undefined;
  let friendPutUrl = '';
  let webhookPostBody = '';
  const labelPutUrls: string[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const u = new URL(url);
    if (u.pathname === '/activities') {
      return Response.json({
        MediaContainer: {
          Activity: [{ uuid: 'act-1', type: 'library.update.section', title: 'Scanning Movies', subtitle: 'Dune', progress: 42.5, cancellable: '0' }],
        },
      });
    }
    if (u.pathname === '/status/sessions') {
      return Response.json({
        MediaContainer: {
          Metadata: [{
            sessionKey: '9', ratingKey: '101', type: 'movie', title: 'Dune',
            TranscodeSession: {
              videoDecision: 'transcode', audioDecision: 'copy', videoCodec: 'h264', height: 1080,
              speed: '2.3', throttled: '1', progress: 65.4,
              transcodeHwDecoding: 'nvdec', transcodeHwDecodingTitle: 'NVIDIA NVDEC',
              transcodeHwEncoding: 'nvenc', transcodeHwEncodingTitle: 'NVIDIA NVENC',
            },
            Media: [{ videoResolution: '4k', videoCodec: 'hevc', Part: [{ Stream: [] }] }],
          }],
        },
      });
    }
    if (u.pathname === '/library/metadata/101') {
      return Response.json({
        MediaContainer: {
          Metadata: [{
            ratingKey: '101', type: 'movie', title: 'Dune', librarySectionID: '1',
            Marker: [{ type: 'intro', startTimeOffset: 5000 }, { type: 'credits', startTimeOffset: 9000000 }, { type: 'commercial', startTimeOffset: 20000 }],
            Label: [{ tag: 'old, comma' }, { tag: 'kids' }],
            Media: [{ Part: [{ accessible: true, exists: true, Stream: [{ id: '1', streamType: 1, codec: 'hevc' }] }] }],
          }],
        },
      });
    }
    if (u.pathname === '/library/sections/1/all' && method === 'PUT') {
      labelPutUrls.push(url);
      return Response.json({});
    }
    if (u.pathname === '/api/servers/mid-1/shared_servers' && method === 'POST') {
      shareBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response('<MediaContainer/>', { status: 200 });
    }
    if (u.pathname === '/api/friends/555' && method === 'PUT') {
      friendPutUrl = url;
      return new Response('<MediaContainer/>', { status: 200 });
    }
    if (u.pathname === '/api/v2/user/webhooks' && method === 'GET') {
      return Response.json([{ url: 'https://other.example/hook' }]);
    }
    if (u.pathname === '/api/v2/user/webhooks' && method === 'POST') {
      webhookPostBody = String(init?.body ?? '');
      return Response.json([{ url: 'https://other.example/hook' }, { url: 'https://muse.example/api/webhooks/media?secret=abc' }]);
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const { plexShare, plexUpdateFriendSettings, plexWebhooks, plexSetWebhooks } = await import('../src/plex.ts');
  const s = new PlexServer({ url: 'http://pms:32400', token: 't', fetch: fetchImpl });

  const acts = await s.activities();
  assert.equal(acts.length, 1);
  assert.equal(acts[0]!.progress, 42.5);
  assert.equal(acts[0]!.cancellable, false, 'string "0" must parse as false');

  const [sess] = await s.sessions();
  assert.equal(sess!.stream?.transcodeSpeed, 2.3);
  assert.equal(sess!.stream?.transcodeThrottled, true);
  assert.equal(sess!.stream?.transcodeProgress, 65.4);
  assert.equal(sess!.stream?.transcodeHwDecoder, 'NVIDIA NVDEC');
  assert.equal(sess!.stream?.transcodeHwEncoder, 'NVIDIA NVENC');

  const info = await s.mediaInfo('101');
  assert.deepEqual(info?.markers, { hasIntro: true, hasCredits: true, count: 2 }, 'commercial markers excluded from count');
  assert.deepEqual(info?.labels, ['old, comma', 'kids']);

  // replace: false preserves existing labels and appends new ones without clobbering slot 0
  await s.setLabels('1', '101', 'movie', ['Kids', '4k'], { replace: false });
  const mergeUrl = new URL(labelPutUrls[0]!);
  assert.equal(mergeUrl.searchParams.get('label[0].tag.tag'), 'old, comma');
  assert.equal(mergeUrl.searchParams.get('label[1].tag.tag'), 'kids');
  assert.equal(mergeUrl.searchParams.get('label[2].tag.tag'), '4k');

  // replace: true removes old labels individually (safe for commas)
  await s.setLabels('1', '101', 'movie', ['kids', '4k'], { replace: true });
  const replaceUrl = new URL(labelPutUrls[1]!);
  assert.deepEqual(replaceUrl.searchParams.getAll('label[].tag.tag-'), ['old, comma']);

  await plexShare('tok', 'mid-1', { email: 'a@b.com' }, ['10'], {
    fetch: fetchImpl,
    sharingSettings: { allowSync: true, filterMovies: 'label=kids' },
  });
  assert.equal(shareBody?.sharing_settings?.allowSync, '1');
  assert.equal(shareBody?.sharing_settings?.filterMovies, 'label=kids');

  await plexUpdateFriendSettings('tok', 555, { allowSync: false, filterMovies: 'label=family' }, { fetch: fetchImpl });
  assert.ok(friendPutUrl.includes('/api/friends/555?') && friendPutUrl.includes('allowSync=0') && friendPutUrl.includes('filterMovies=label%3Dfamily'));

  assert.deepEqual(await plexWebhooks('tok', { fetch: fetchImpl }), ['https://other.example/hook']);
  const savedHooks = await plexSetWebhooks('tok', ['https://other.example/hook', 'https://muse.example/api/webhooks/media?secret=abc'], { fetch: fetchImpl });
  assert.equal(savedHooks.length, 2);
  assert.ok(webhookPostBody.includes('urls%5B%5D=https%3A%2F%2Fother.example%2Fhook'));
});
