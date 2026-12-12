import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { setAccountToken } from '../src/identity.ts';
import { setSetting } from '../src/jobs.ts';
import { unsharePlex } from '../src/plex-sharing.ts';
import { syncMediaServerWatched } from '../src/watched.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('ms_phase4')); });
after(async () => { if (url) await drop(); });

test('Phase 4: Plex activities, labels sync, multi-server sharing + friend settings, webhook registration & Jellyfin Favorites two-way sync', { skip }, async () => {
  const plexLabelPuts: string[] = [];
  const shareCalls: { method: string; path: string; url: string; body?: Record<string, any> }[] = [];
  const jfCalls: string[] = [];
  let failWebhookWithBody = false;
  let mid2Unowned = false;
  let registeredWebhooks: string[] = [
    'https://tautulli.example/hook?token=third-party-secret',
    'https://muse.example/other-app/api/webhooks/media?secret=keep-me',
    'https://muse.example/muse/api/webhooks/media?secret=oldsecret',
  ];

  const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
    const urlStr = String(input);
    const method = init?.method ?? 'GET';
    const u = new URL(urlStr);

    if (u.hostname === 'plex.tv') {
      if (u.pathname === '/api/servers/mid-1') {
        return new Response('<MediaContainer><Section id="101" key="1" title="Movies" type="movie"/></MediaContainer>', { status: 200 });
      }
      if (u.pathname === '/api/servers/mid-2') {
        return new Response('<MediaContainer><Section id="201" key="1" title="4K Movies" type="movie"/></MediaContainer>', { status: 200 });
      }
      if (u.pathname === '/api/servers/mid-1/shared_servers' && method === 'GET') {
        return new Response('<MediaContainer><SharedServer id="sh-1" userID="555" username="alex" email="alex@example.com" acceptedAt="1700000000"><Section key="1" shared="1"/></SharedServer></MediaContainer>', { status: 200 });
      }
      if (u.pathname === '/api/servers/mid-2/shared_servers' && method === 'GET') {
        if (mid2Unowned) return new Response('not found', { status: 404 });
        return new Response('<MediaContainer><SharedServer id="sh-2" userID="555" username="alex" email="alex@example.com" acceptedAt="1700000000"><Section key="1" shared="1"/></SharedServer></MediaContainer>', { status: 200 });
      }
      if (/^\/api\/(servers\/mid-[12]\/shared_servers|friends\/555)/.test(u.pathname) && (method === 'PUT' || method === 'POST' || method === 'DELETE')) {
        shareCalls.push({ method, path: u.pathname, url: urlStr, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return new Response('<MediaContainer/>', { status: 200 });
      }
      if (u.pathname === '/api/v2/user/webhooks' && method === 'GET') {
        return Response.json(registeredWebhooks.map((w) => ({ url: w })));
      }
      if (u.pathname === '/api/v2/user/webhooks' && method === 'POST') {
        if (failWebhookWithBody) {
          return new Response(`invalid url: ${String(init?.body ?? '')}`, { status: 422 });
        }
        const params = new URLSearchParams(String(init?.body ?? ''));
        registeredWebhooks = params.getAll('urls[]').filter(Boolean);
        return Response.json(registeredWebhooks.map((w) => ({ url: w })));
      }
    }

    if (u.hostname === 'pms1.local') {
      if (u.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'mid-1', version: '1.41.5' } });
      if (u.pathname === '/updater/status') return Response.json({ MediaContainer: {} });
      if (u.pathname === '/statistics/resources') return Response.json({ MediaContainer: { StatisticsResources: [] } });
      if (u.pathname === '/statistics/bandwidth') return Response.json({ MediaContainer: { StatisticsBandwidth: [] } });
      if (u.pathname === '/library/sections') return Response.json({ MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie', Location: [{ path: '/movies' }] }] } });
      if (u.pathname === '/library/sections/1/all' && method === 'GET') return Response.json({ MediaContainer: { Metadata: [] } });
      if (u.pathname === '/activities') {
        return Response.json({ MediaContainer: { Activity: [{ uuid: 'a1', type: 'media.generate.credits', title: 'Detecting Credits', progress: 55, cancellable: true }] } });
      }
      if (u.pathname === '/library/metadata/101') {
        return Response.json({ MediaContainer: { Metadata: [{ ratingKey: '101', type: 'movie', title: 'Dune', librarySectionID: '1', Label: [{ tag: 'stale' }] }] } });
      }
      if (u.pathname === '/library/sections/1/all' && method === 'PUT') {
        plexLabelPuts.push(urlStr);
        return Response.json({});
      }
    }

    if (u.hostname === 'jf.local') {
      jfCalls.push(`${method} ${u.pathname}${u.search}`);
      if (u.pathname === '/Users/jf-u1/Items') {
        if (u.searchParams.get('IsFavorite') === 'true') {
          return Response.json({ TotalRecordCount: 1, Items: [{ Id: 'jf-m2', Type: 'Movie', Name: 'Arrival', UserData: { IsFavorite: true } }] });
        }
        return Response.json({ TotalRecordCount: 0, Items: [] });
      }
      if (/^\/Users\/jf-u1\/(FavoriteItems|Items)\//.test(u.pathname)) {
        return new Response(null, { status: 204 });
      }
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({ db, fetch: fakeFetch });

  // Seed admin + member with plex_id & jellyfin_id + 2 Plex servers + 1 Jellyfin server + 2 works
  await db.query(`insert into app_user (username, password_hash, roles) values ('admin', $1, '{admin}')`, [await hashPassword('adminpass123')]);
  const { rows: [alex] } = await db.query<{ id: string }>(
    `insert into app_user (username, email, password_hash, plex_id, jellyfin_id, plex_ratings_in, roles)
     values ('alex', 'alex@example.com', $1, '555', 'jf-u1', true, '{request}') returning id`,
    [await hashPassword('alexpass123')],
  );
  await setAccountToken(db, 'owner-plex-tok');
  await setSetting(db, 'publicUrl', 'https://muse.example/muse/#/?foo=1');

  const { rows: [plex1] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Primary Plex', $1) returning id`,
    [{ url: 'http://pms1.local:32400', token: 'p1-tok', machineId: 'mid-1' }],
  );
  const { rows: [plex2] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', '4K Plex', $1) returning id`,
    [{ url: 'http://pms2.local:32400', token: 'p2-tok', machineId: 'mid-2' }],
  );
  const { rows: [jfSrv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('jellyfin', 'Home JF', $1) returning id`,
    [{ url: 'http://jf.local:8096', apiKey: 'jf-key' }],
  );

  const { rows: [dune] } = await db.query<{ id: string }>(
    `insert into work (kind, title, tags) values ('movie', 'Dune', '{4k,family}') returning id`,
  );
  const { rows: [arrival] } = await db.query<{ id: string }>(
    `insert into work (kind, title) values ('movie', 'Arrival') returning id`,
  );
  await db.query(
    `insert into media_item (server_id, key, section_key, type, title, work_id, match) values
     ($1, '101', '1', 'movie', 'Dune', $3, 'matched'),
     ($2, 'jf-m1', 'all', 'movie', 'Dune', $3, 'matched'),
     ($2, 'jf-m2', 'all', 'movie', 'Arrival', $4, 'matched')`,
    [plex1!.id, jfSrv!.id, dune!.id, arrival!.id],
  );

  const adminCookie = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'adminpass123' } })).headers['set-cookie'] as string;
  const alexCookie = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alex', password: 'alexpass123' } })).headers['set-cookie'] as string;

  // 1. Live Plex /activities surfaced in /api/media-servers/:id/health
  const healthRes = await app.inject({ method: 'GET', url: `/api/media-servers/${plex1!.id}/health`, headers: { cookie: adminCookie } });
  assert.equal(healthRes.statusCode, 200);
  assert.equal(healthRes.json().activities.length, 1);
  assert.equal(healthRes.json().activities[0].title, 'Detecting Credits');

  // 2. Plex Labels sync (uses work.tags by default and removes stale label when replace: true)
  const labelRes = await app.inject({ method: 'POST', url: `/api/works/${dune!.id}/plex-labels`, headers: { cookie: adminCookie }, payload: {} });
  assert.equal(labelRes.statusCode, 200);
  assert.deepEqual(labelRes.json().labels, ['4k', 'family']);
  assert.ok(plexLabelPuts[0]!.includes('label%5B0%5D.tag.tag=4k'));
  assert.ok(plexLabelPuts[0]!.includes('label%5B1%5D.tag.tag=family'));
  assert.ok(plexLabelPuts[0]!.includes('label%5B%5D.tag.tag-=stale'));

  // 3. Multi-server Plex sharing (?serverId=), unknown serverId -> 404, libraries:[] + sharingSettings -> 400, existing share calls PUT /api/friends/555
  assert.equal((await app.inject({ method: 'GET', url: '/api/plex/sharing?serverId=00000000-0000-4000-8000-000000000099', headers: { cookie: adminCookie } })).statusCode, 404);
  const sharing2 = await app.inject({ method: 'GET', url: `/api/plex/sharing?serverId=${plex2!.id}`, headers: { cookie: adminCookie } });
  assert.equal(sharing2.statusCode, 200);
  assert.equal(sharing2.json().server, '4K Plex');
  assert.equal(sharing2.json().servers.length, 2);

  assert.equal((await app.inject({
    method: 'PUT',
    url: `/api/users/${alex!.id}/plex-libraries`,
    headers: { cookie: adminCookie },
    payload: { serverId: plex2!.id, libraries: [], sharingSettings: { allowSync: false } },
  })).statusCode, 400);

  const updShare = await app.inject({
    method: 'PUT',
    url: `/api/users/${alex!.id}/plex-libraries`,
    headers: { cookie: adminCookie },
    payload: { serverId: plex2!.id, libraries: ['1'], sharingSettings: { allowSync: false, filterMovies: 'label=family' } },
  });
  assert.equal(updShare.statusCode, 200);
  const friendPut = shareCalls.find((c) => c.method === 'PUT' && c.path === '/api/friends/555');
  assert.ok(friendPut, 'updating sharingSettings on an existing share must call PUT /api/friends/{userId}');
  assert.ok(friendPut!.url.includes('allowSync=0') && friendPut!.url.includes('filterMovies=label%3Dfamily'));

  // unsharePlex across multiple servers ignores 404 on a non-owned server while revoking owned ones
  shareCalls.length = 0;
  mid2Unowned = true;
  assert.equal(await unsharePlex(db, fakeFetch, { plexId: '555', email: 'alex@example.com' }), true);
  assert.equal(shareCalls.filter((c) => c.method === 'DELETE').length, 1);
  mid2Unowned = false;

  // 4. One-click Plex Pass webhook registration: handles subpath/#fragment/query, preserves other subpath hooks, and redacts secrets on 502!
  failWebhookWithBody = true;
  const hookErr = await app.inject({ method: 'POST', url: '/api/plex/webhooks/register', headers: { cookie: adminCookie }, payload: {} });
  assert.equal(hookErr.statusCode, 502);
  assert.ok(!hookErr.json().error.includes('secret=') && !hookErr.json().error.includes('third-party-secret'), '502 must never echo upstream webhook URLs or secrets');
  failWebhookWithBody = false;

  const hookRes = await app.inject({ method: 'POST', url: '/api/plex/webhooks/register', headers: { cookie: adminCookie }, payload: {} });
  assert.equal(hookRes.statusCode, 200);
  assert.equal(hookRes.json().path, '/muse/api/webhooks/media');
  assert.equal(hookRes.json().totalWebhooks, 3);
  assert.ok(registeredWebhooks.includes('https://tautulli.example/hook?token=third-party-secret'), 'must preserve third-party hooks');
  assert.ok(registeredWebhooks.includes('https://muse.example/other-app/api/webhooks/media?secret=keep-me'), 'must not clobber different subpath on same origin');
  assert.ok(!registeredWebhooks.some((w) => w.includes('oldsecret')), 'must replace stale MUSE webhook at same subpath');
  assert.ok(registeredWebhooks.some((w) => w.startsWith('https://muse.example/muse/api/webhooks/media?secret=')));

  // 5. Jellyfin/Emby Favorites & Likes two-way sync + /api/me/plex-ratings jellyfin flag
  const ratingsPref = await app.inject({ method: 'GET', url: '/api/me/plex-ratings', headers: { cookie: alexCookie } });
  assert.equal(ratingsPref.json().jellyfin, true);

  // 9/10 -> Favorite=true, Like=true
  const r9 = await app.inject({ method: 'PUT', url: `/api/works/${dune!.id}/rating`, headers: { cookie: alexCookie }, payload: { rating: 9 } });
  assert.equal(r9.statusCode, 200);
  assert.equal(r9.json().onJellyfin, true);
  assert.ok(jfCalls.includes('POST /Users/jf-u1/FavoriteItems/jf-m1'));
  assert.ok(jfCalls.includes('POST /Users/jf-u1/Items/jf-m1/Rating?likes=true'));

  // 6/10 -> Favorite=false, Like=true
  jfCalls.length = 0;
  await app.inject({ method: 'PUT', url: `/api/works/${dune!.id}/rating`, headers: { cookie: alexCookie }, payload: { rating: 6 } });
  assert.ok(jfCalls.includes('DELETE /Users/jf-u1/FavoriteItems/jf-m1'));
  assert.ok(jfCalls.includes('POST /Users/jf-u1/Items/jf-m1/Rating?likes=true'));

  // 3/10 -> Favorite=false, Like=false
  jfCalls.length = 0;
  await app.inject({ method: 'PUT', url: `/api/works/${dune!.id}/rating`, headers: { cookie: alexCookie }, payload: { rating: 3 } });
  assert.ok(jfCalls.includes('DELETE /Users/jf-u1/FavoriteItems/jf-m1'));
  assert.ok(jfCalls.includes('POST /Users/jf-u1/Items/jf-m1/Rating?likes=false'));

  // null -> Favorite=false, Rating DELETE
  jfCalls.length = 0;
  await app.inject({ method: 'PUT', url: `/api/works/${dune!.id}/rating`, headers: { cookie: alexCookie }, payload: { rating: null } });
  assert.ok(jfCalls.includes('DELETE /Users/jf-u1/FavoriteItems/jf-m1'));
  assert.ok(jfCalls.includes('DELETE /Users/jf-u1/Items/jf-m1/Rating'));

  // Inbound: Jellyfin Favorite on Arrival seeds 9/10 rating in MUSE (and restores null tombstone older than sync start)
  await syncMediaServerWatched(db, fakeFetch, alex!.id, { jellyfinOnly: true });
  const { rows: [arrRating] } = await db.query<{ rating: number | null }>(`select rating from user_rating where user_id = $1 and work_id = $2`, [alex!.id, arrival!.id]);
  assert.equal(arrRating?.rating, 9);
});
