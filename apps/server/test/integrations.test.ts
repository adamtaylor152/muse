import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ImportPlan } from '@muse/importers';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { applyPlan, integrationSettings } from '../src/routes-import.ts';
import { normalizeAliases, syncMediaServers } from '../src/routes-mediaserver.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('integrations')); });
after(async () => { if (url) await drop(); });

const plan: ImportPlan = {
  source: { app: 'sonarr', version: '4.0.0' },
  works: [
    { kind: 'series', title: 'Night Harbor', year: 2024, monitored: true, path: '/tv/Night Harbor', aliases: [{ provider: 'tvdb', namespace: 'series', value: '1001' }, { provider: 'tmdb', namespace: 'tv', value: '77' }], units: [{ season: 1, monitored: false }, { season: 2, monitored: true }], files: [{ path: '/tv/Night Harbor/Season 01/Night.Harbor.S01E01.1080p.WEB-DL-GRP.mkv', size: 1000, addedAt: '2021-03-04T05:06:07Z' }, { path: '/tv/Night Harbor/Season 01/Night.Harbor.S01E02.1080p.WEB-DL-GRP.mkv', size: 1000, addedAt: '0001-01-01T00:00:00Z' }] },
  ],
  rootFolders: [{ path: '/tv/' }],
  indexers: [
    { sourceId: 1, name: 'Good Indexer', implementation: 'Torznab', enabled: true, priority: 10, settings: { baseUrl: 'http://prowlarr:9696/1', apiPath: '/api', apiKey: { masked: true } }, tags: [] },
    { sourceId: 2, name: 'Odd One', implementation: 'OddTracker', enabled: true, settings: {}, tags: [] },
  ],
  downloadClients: [{ sourceId: 1, name: 'qBit', implementation: 'QBittorrent', enabled: true, settings: { host: 'qbit', port: 8080, useSsl: false, urlBase: '', username: 'admin', password: 'secret', tvCategory: 'tv' }, tags: [] }],
  qualityProfiles: [], customFormats: [], tags: [], exclusions: [],
  users: [{ sourceId: 5, displayName: 'Sam', email: 'sam@example.test', plexId: 42, roles: ['request', 'auto_approve', 'admin', 'manage_users', 'manage_settings'], permissions: 0 }],
  requests: [{ sourceId: 9, kind: 'movie', aliases: [{ provider: 'tmdb', namespace: 'movie', value: '550' }], status: 'pending', is4k: false, requestedBy: 5 }],
  issues: [], warnings: [],
  watchlist: [{ user: 5, kind: 'movie', title: 'Fight Club', aliases: [{ provider: 'tmdb', namespace: 'movie', value: '550' }] }],
};

test('integration settings map from *arr shapes', () => {
  assert.deepEqual(integrationSettings(plan.downloadClients[0]!), { url: 'http://qbit:8080', username: 'admin', password: 'secret', apiKey: undefined, category: 'tv' });
  assert.equal(integrationSettings(plan.indexers[0]!).url, 'http://prowlarr:9696/1/api');
});

test('applying an import is idempotent and keeps seasons, files, secrets status, users and requests', { skip }, async () => {
  // What the admin chose for accounts nobody invited (here: no libraries) holds for people brought in from a request manager too.
  await db.query(`insert into setting (key, value) values ('sign-in-defaults', '{"libraryIds": []}')`);
  const first = await applyPlan(db, structuredClone(plan));
  assert.deepEqual(first.works, { created: 1, matched: 0 });
  assert.equal(first.indexers, 1, 'unsupported implementation skipped');
  const again = await applyPlan(db, structuredClone(plan));
  assert.deepEqual(again.works, { created: 0, matched: 1 });
  assert.deepEqual([first.watchlist, again.watchlist], [1, 0], 'Seerr watchlist imported once');
  assert.deepEqual((await db.query(`select title, source from watchlist_item`)).rows, [{ title: 'Fight Club', source: 'seerr' }]);
  assert.equal(again.indexers + again.downloadClients, 0);

  const { rows: [w] } = await db.query(`select w.path, w.metadata->'importedMonitoring' as m, r.path as root from work w join root_folder r on r.id = w.root_folder_id where w.kind = 'series'`);
  assert.deepEqual(w, { path: '/tv/Night Harbor', m: { 1: false, 2: true }, root: '/tv' });
  assert.equal((await db.query(`select facts->>'resolution' as r from file`)).rows[0].r, '1080p');
  const dates = (await db.query(`select imported_at from file order by path`)).rows.map((r) => r.imported_at as Date);
  assert.equal(dates[0]!.toISOString(), '2021-03-04T05:06:07.000Z', 'a file keeps the date the old app got it');
  assert.ok(Date.now() - dates[1]!.getTime() < 60_000, 'a zero date falls back to now');
  assert.deepEqual((await db.query(`select enabled from indexer`)).rows, [{ enabled: false }], 'masked secret → imported switched off');
  assert.equal((await db.query(`select count(*)::int as n from attention where kind = 'masked-secret'`)).rows[0].n, 1);
  const { rows: [req] } = await db.query(`select r.status, u.username, w.added_at from request r join app_user u on u.id = r.user_id join work w on w.id = r.work_id`);
  assert.equal(req.status, 'pending');
  assert.equal(req.username, 'sam@example.test');
  assert.equal(req.added_at, null, 'a pending request is not in the library');
  assert.deepEqual((await db.query(`select library_access as access, plex_id as plex from app_user`)).rows, [{ access: 'selected', plex: '42' }], 'one account, with the sign-in defaults');
  assert.deepEqual((await db.query(`select roles from app_user`)).rows, [{ roles: ['request', 'auto_approve'] }], 'nobody is made an admin by being brought over');
  await db.query(`delete from setting where key = 'sign-in-defaults'`);
});

test('media server sync matches by GUIDs and records the Plex item', { skip }, async () => {
  assert.deepEqual(normalizeAliases([{ provider: 'tmdb', namespace: 'series', value: '77' }, { provider: 'plex', namespace: 'series', value: 'abc' }]), [{ provider: 'tmdb', namespace: 'tv', value: '77' }]);
  await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Living room', '{"url":"http://plex:32400","token":"t"}')`);
  const fakePlex: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '2', title: 'TV', type: 'show', Location: [{ path: '/tv' }] }] } });
    if (u.pathname === '/library/sections/2/all') return Response.json({ MediaContainer: { totalSize: 2, size: 2, Metadata: [
      { ratingKey: '500', type: 'show', title: 'Night Harbor', year: 2024, viewCount: 3, Guid: [{ id: 'tmdb://77' }] },
      { ratingKey: '501', type: 'show', title: 'Mystery', Guid: [] },
    ] } });
    return new Response('nope', { status: 404 });
  };
  await syncMediaServers(db, { fetch: fakePlex });
  const { rows } = await db.query(`select e.value, w.title, w.metadata->'watch'->>'viewCount' as views from external_id e join work w on w.id = e.work_id where e.provider = 'plex'`);
  assert.deepEqual(rows, [{ value: '500', title: 'Night Harbor', views: '3' }]);
  assert.equal((await db.query(`select count(*)::int as n from attention where kind = 'media-server-unmatched'`)).rows[0].n, 1);
});

test('webhook needs the secret; media server secrets never reach the browser', { skip }, async () => {
  await db.query(`delete from app_user`); // back to setup mode, so the admin API is open
  const app = buildApp({ db });
  assert.equal((await app.inject({ method: 'POST', url: '/api/webhooks/media?secret=wrong', payload: { event: 'library.new' } })).statusCode, 401);
  const { path } = (await app.inject({ method: 'GET', url: '/api/webhooks/url' })).json();
  assert.equal((await app.inject({ method: 'POST', url: path, payload: { event: 'library.new', Metadata: { type: 'movie', Guid: [] } } })).statusCode, 204);
  const servers = (await app.inject({ method: 'GET', url: '/api/media-servers' })).json();
  assert.deepEqual(servers[0].settings, { url: 'http://plex:32400', token: { set: true } });
  await app.close();
});

test('two titles sharing one folder in the old app: the second comes in without a folder, the import carries on', { skip }, async () => {
  const { emptyPlan } = await import('../../../packages/importers/src/types.ts');
  const plan: ImportPlan = { ...emptyPlan({ app: 'radarr', version: '5' }), works: [
    { kind: 'movie', title: 'Chaos', year: 2005, monitored: true, path: '/m/Chaos (2005)/', aliases: [{ provider: 'tmdb', namespace: 'movie', value: '5289' }] },
    { kind: 'movie', title: 'Chaos', year: 2005, monitored: true, path: '/m/Chaos (2005)', aliases: [{ provider: 'tmdb', namespace: 'movie', value: '39914' }] },
    { kind: 'movie', title: 'After', year: 2010, monitored: true, path: '/m/After (2010)', aliases: [{ provider: 'tmdb', namespace: 'movie', value: '111' }] },
  ] };
  const r = await applyPlan(db, plan);
  assert.equal(r.works.created, 3);
  const { rows } = await db.query(`select w.path from work w join external_id e on e.work_id = w.id where e.provider = 'tmdb' and e.value = any ($1) order by e.value`, [['111', '39914', '5289']]);
  assert.deepEqual(rows.map((x) => x.path), ['/m/After (2010)', null, '/m/Chaos (2005)']);
  assert.equal((await db.query(`select count(*)::int as n from attention where kind = 'shared-folder'`)).rows[0].n, 1);
  await applyPlan(db, plan);
  assert.equal((await db.query(`select count(*)::int as n from work where title = 'Chaos'`)).rows[0].n, 2, 're-running matches both by ID, no duplicates');
});
