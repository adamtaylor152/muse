import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { setSetting } from '../src/jobs.ts';
import { folderFor, queueRefresh, refreshMediaServers, suggestMappings, toServerPath } from '../src/routes-mediaserver.ts';
import { skip, testDb, url } from './db.ts';

test('folder mappings turn MUSE paths into the server’s paths', () => {
  const maps = [{ from: '/mnt/media', to: '/data' }, { from: '/mnt/media/tv/', to: '/tv' }];
  assert.equal(toServerPath('/mnt/media/movies/Dune (2021)', maps), '/data/movies/Dune (2021)');
  assert.equal(toServerPath('/mnt/media/tv/Severance/Season 01', maps), '/tv/Severance/Season 01', 'longest mapping wins');
  assert.equal(toServerPath('/mnt/mediathing/x', maps), '/mnt/mediathing/x', 'whole folder names only');
  assert.equal(toServerPath('/mnt/media/movies/Up (2009)', [{ from: '/mnt/media', to: 'D:\\Media' }]), 'D:\\Media\\movies\\Up (2009)', 'Windows server');
  assert.equal(folderFor('D:\\Media\\movies\\Up (2009)', ['D:\\Media\\movies']), 'D:\\Media\\movies');
  assert.equal(folderFor('/data/moviesX/a', ['/data/movies/']), undefined);
  assert.deepEqual(suggestMappings(['/mnt/media/Movies', '/mnt/media/tv', '/data/music'], ['/data/movies', '/data/tv', '/data/music']), [
    { from: '/mnt/media/Movies', to: '/data/movies' },
    { from: '/mnt/media/tv', to: '/data/tv' },
  ]);
});

// A fake Plex account with one server "m1". Addresses can be switched off to test failover.
const down = new Set<string>(['http://10.0.0.5:32400']);
let addresses = ['http://10.0.0.5:32400', 'https://remote.plex.direct:32400'];
const scans: string[] = [];
const fakePlex = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  if (u.pathname === '/Library/VirtualFolders') return Response.json([{ ItemId: 'f1', Name: 'Films', CollectionType: 'movies', Locations: ['/media/films'] }]);
  if (u.host === 'plex.tv' && u.pathname === '/api/v2/resources') {
    return Response.json([{ name: 'Home', provides: 'server', clientIdentifier: 'm1', owned: true, accessToken: 'srv-tok', connections: addresses.map((a) => ({ uri: a, protocol: a.split(':')[0], local: a.includes('10.0.0'), relay: false })) }]);
  }
  if (down.has(u.origin)) throw new TypeError('fetch failed');
  if (u.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'm1', version: '1' } });
  if (u.pathname === '/library/sections') {
    return Response.json({ MediaContainer: { Directory: [
      { key: '1', title: 'Movies', type: 'movie', Location: [{ path: '/data/movies' }] },
      { key: '2', title: 'TV', type: 'show', Location: [{ path: '/data/tv' }] },
    ] } });
  }
  const refresh = /^\/library\/sections\/(\d+)\/refresh$/.exec(u.pathname)?.[1];
  if (refresh) { scans.push(`${u.host} ${refresh} ${u.searchParams.get('path') ?? '(all)'}`); return new Response(''); }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('msscan'));
  app = buildApp({ db, fetch: fakePlex });
});
after(async () => { if (url) { await app.close(); await drop(); } });

test('a Plex server keeps all its addresses, maps folders, scans in the right library and moves when its address dies', { skip }, async () => {
  await setSetting(db, 'plex.token', 'acct');
  assert.equal((await app.inject({ method: 'POST', url: '/api/media-servers', payload: { kind: 'plex', name: 'Gone', settings: { machineId: 'nope' } } })).statusCode, 400);
  const added = await app.inject({ method: 'POST', url: '/api/media-servers', payload: { kind: 'plex', name: 'Home', settings: { machineId: 'm1' } } });
  assert.equal(added.statusCode, 201);
  const { id } = added.json();
  const settings = async () => (await db.query(`select settings from media_server where id = $1`, [id])).rows[0].settings;
  assert.deepEqual(await settings(), { url: 'https://remote.plex.direct:32400', token: 'srv-tok', machineId: 'm1', connections: addresses }, 'the local address is down, so the remote one');

  // Folders: MUSE sees /mnt/media/…, Plex sees /data/….
  await db.query(`insert into root_folder (path, kind) values ('/mnt/media/movies', 'movie'), ('/mnt/media/tv', 'series')`);
  const before = (await app.inject({ method: 'GET', url: `/api/media-servers/${id}/folders` })).json();
  assert.deepEqual(before.suggestions, [{ from: '/mnt/media/movies', to: '/data/movies' }, { from: '/mnt/media/tv', to: '/data/tv' }]);
  assert.deepEqual(before.roots.map((r: { covered: boolean }) => r.covered), [false, false]);
  assert.equal((await app.inject({ method: 'PUT', url: `/api/media-servers/${id}/folders`, payload: [{ from: 'relative', to: '/x' }] })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: `/api/media-servers/${id}/folders`, payload: [{ from: '/mnt/media', to: '/data' }] })).statusCode, 200);
  const afterMap = (await app.inject({ method: 'GET', url: `/api/media-servers/${id}/folders` })).json();
  assert.deepEqual(afterMap.suggestions, []);
  assert.deepEqual(afterMap.roots, [{ path: '/mnt/media/movies', seenAs: '/data/movies', covered: true }, { path: '/mnt/media/tv', seenAs: '/data/tv', covered: true }]);
  assert.ok(!JSON.stringify((await app.inject({ method: 'GET', url: '/api/media-servers' })).json()).includes('srv-tok'), 'token stays server-side');

  // A new download is scanned at the path Plex knows, in the right library.
  await refreshMediaServers(db, ['/mnt/media/movies/Dune (2021)'], fakePlex);
  assert.deepEqual(scans.splice(0), ['remote.plex.direct:32400 1 /data/movies/Dune (2021)']);

  // A folder Plex has no library for: scan everything and say so.
  await refreshMediaServers(db, ['/srv/other/Up (2009)'], fakePlex);
  assert.deepEqual(scans.splice(0), ['remote.plex.direct:32400 1 (all)', 'remote.plex.direct:32400 2 (all)']);
  const { rows: [notice] } = await db.query(`select title, detail from attention where kind = 'media-server-paths'`);
  assert.match(notice.title, /no library folder for “Up \(2009\)”/);
  assert.match(notice.detail, /The folder is \/srv\/other\/Up \(2009\)\./);

  // Its address stops working; plex.tv has a new one.
  down.add('https://remote.plex.direct:32400');
  addresses = ['http://10.0.0.5:32400', 'https://remote.plex.direct:32400', 'https://new.plex.direct:32400'];
  await refreshMediaServers(db, ['/mnt/media/tv/Severance/Season 01'], fakePlex);
  assert.deepEqual(scans.splice(0), ['new.plex.direct:32400 2 /data/tv/Severance/Season 01']);
  assert.equal((await settings()).url, 'https://new.plex.direct:32400');
  assert.equal((await db.query(`select count(*)::int as n from attention where kind = 'media-server-down'`)).rows[0].n, 0, 'moved, not down');

  // A season pack: many imports, one scan per folder, inner folders left to the outer one.
  queueRefresh(db, ['/mnt/media/tv/Severance/Season 02'], { delayMs: 30, fetch: fakePlex });
  queueRefresh(db, ['/mnt/media/tv/Severance/Season 02', '/mnt/media/tv/Severance'], { delayMs: 30, fetch: fakePlex });
  queueRefresh(db, ['/mnt/media/movies/Up (2009)'], { delayMs: 30, fetch: fakePlex });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(scans.splice(0).sort(), ['new.plex.direct:32400 1 /data/movies/Up (2009)', 'new.plex.direct:32400 2 /data/tv/Severance']);
});

test('a Jellyfin server lists its library folders', { skip }, async () => {
  const id = (await db.query(`insert into media_server (kind, name, settings) values ('jellyfin', 'JF', '{"url":"http://jf:8096","apiKey":"k"}') returning id`)).rows[0].id;
  const r = (await app.inject({ method: 'GET', url: `/api/media-servers/${id}/folders` })).json();
  assert.deepEqual(r.libraries, [{ name: 'Films', kind: 'movie', locations: ['/media/films'] }]);
});
