import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JellyfinServer, parseJellyfinWebhook } from '../src/index.ts';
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
