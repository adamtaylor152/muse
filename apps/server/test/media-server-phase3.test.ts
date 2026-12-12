import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { auditIntegrations } from '../src/integration-health.ts';
import { removeDeletedPlexItems } from '../src/plays.ts';
import { enforceShareExpiries } from '../src/plex-sharing.ts';
import { syncMediaServers } from '../src/routes-mediaserver.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('ms_phase3')); });
after(async () => { if (url) await drop(); });

test('Phase 3: Jellyfin provisioning, rollback, UserPolicy control, guest expiry disable, Quick Connect & self-service linking', { skip }, async () => {
  const policies = new Map<string, Record<string, any>>();
  policies.set('jf-guest', {
    IsAdministrator: false,
    IsDisabled: false,
    EnableAllFolders: true,
    EnabledFolders: [],
    EnableLiveTvAccess: true,
    MaxActiveSessions: 2,
  });
  let qcApproved = false;
  let qcExpired = false;
  let qcBroken = false;
  let failNextPolicy = false;
  const deletedRemoteUsers: string[] = [];

  const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (u.pathname === '/Library/VirtualFolders') {
      return Response.json([
        { ItemId: 'lib-movies', Name: 'Movies', CollectionType: 'movies', Locations: ['/media/movies'] },
        { ItemId: 'lib-tv', Name: 'TV', CollectionType: 'tvshows', Locations: ['/media/tv'] },
      ]);
    }
    if (u.pathname === '/Users' && method === 'GET') {
      return Response.json(
        [...policies.entries()].map(([id, Policy]) => ({
          Id: id,
          Name: id === 'jf-guest' ? 'guest' : id.replace(/^jf-/, ''),
          PrimaryImageTag: 'av1',
          Policy,
        })),
      );
    }
    if (u.pathname === '/Users/New' && method === 'POST') {
      const b = JSON.parse(String(init?.body ?? '{}'));
      const newId = `jf-${b.Name}`;
      policies.set(newId, { IsAdministrator: false, IsDisabled: false, EnableAllFolders: true, EnabledFolders: [] });
      return Response.json({ Id: newId, Name: b.Name, Policy: policies.get(newId) });
    }
    const userGet = /^\/Users\/([^/]+)$/.exec(u.pathname);
    if (userGet && method === 'GET') {
      const pol = policies.get(userGet[1]!);
      if (!pol) return new Response('', { status: 404 });
      return Response.json({ Id: userGet[1]!, Name: userGet[1]!, Policy: pol });
    }
    if (userGet && method === 'DELETE') {
      deletedRemoteUsers.push(userGet[1]!);
      policies.delete(userGet[1]!);
      return new Response(null, { status: 204 });
    }
    const polPost = /^\/Users\/([^/]+)\/Policy$/.exec(u.pathname);
    if (polPost && method === 'POST') {
      if (failNextPolicy) {
        failNextPolicy = false;
        return new Response('policy error', { status: 500 });
      }
      policies.set(polPost[1]!, JSON.parse(String(init?.body ?? '{}')));
      return new Response(null, { status: 204 });
    }
    if (/^\/Users\/[^/]+\/Images\/Primary$/.test(u.pathname)) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }
    if (u.pathname === '/QuickConnect/Enabled') return Response.json(true);
    if (u.pathname === '/QuickConnect/Initiate' && method === 'POST') {
      return Response.json({ Secret: 'qc-sec-1', Code: '112233', Authenticated: false });
    }
    if (u.pathname === '/QuickConnect/Connect') {
      if (qcBroken) return new Response('internal upstream trace', { status: 500 });
      if (qcExpired) return new Response('expired', { status: 404 });
      return Response.json({ Secret: 'qc-sec-1', Code: '112233', Authenticated: qcApproved });
    }
    if (u.pathname === '/Users/AuthenticateWithQuickConnect' && method === 'POST') {
      return Response.json({
        AccessToken: 'qc-user-token',
        User: { Id: 'jf-qc-user', Name: 'jordan', PrimaryImageTag: 'tag-qc', Policy: { IsAdministrator: false, MaxParentalRating: 5 } },
      });
    }
    if (u.pathname === '/Users/AuthenticateByName' && method === 'POST') {
      const b = JSON.parse(String(init?.body ?? '{}'));
      if (b.Pw !== 'correct') return new Response('', { status: 401 });
      return Response.json({
        AccessToken: 'pw-user-token',
        User: { Id: b.Username === 'dup_jf' ? 'jf-qc-user' : 'jf-linked-1', Name: b.Username, PrimaryImageTag: 'tag-l1', Policy: { IsAdministrator: false, MaxParentalRating: 5 } },
      });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({ db, fetch: fakeFetch });

  // Seed admin user + members + Jellyfin server
  await db.query(
    `insert into app_user (username, password_hash, roles) values ('admin', $1, '{admin}')`,
    [await hashPassword('adminpass123')],
  );
  const { rows: [guest] } = await db.query<{ id: string }>(
    `insert into app_user (username, password_hash, jellyfin_id, roles) values ('guest', $1, 'jf-guest', '{request}') returning id`,
    [await hashPassword('guestpass123')],
  );
  const { rows: [member] } = await db.query<{ id: string }>(
    `insert into app_user (username, password_hash, roles, rating_cap) values ('alice', $1, '{request}', 'PG') returning id`,
    [await hashPassword('alicepass123')],
  );
  const { rows: [rollbackUser] } = await db.query<{ id: string }>(
    `insert into app_user (username, password_hash, roles) values ('charlie', $1, '{request}') returning id`,
    [await hashPassword('charliepass123')],
  );
  const { rows: [deletedOnJf] } = await db.query<{ id: string }>(
    `insert into app_user (username, password_hash, jellyfin_id, roles) values ('ghost', $1, 'jf-already-gone', '{request}') returning id`,
    [await hashPassword('ghostpass123')],
  );
  await db.query(
    `insert into media_server (kind, name, settings) values ('jellyfin', 'Home JF', $1)`,
    [{ url: 'http://jf.local:8096', apiKey: 'admin-key' }],
  );

  // Sign in as admin and as non-admin member
  const adminCookie = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'adminpass123' } })).headers['set-cookie'] as string;
  const memberCookie = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'alicepass123' } })).headers['set-cookie'] as string;

  // Non-admin 403 authorization checks
  assert.equal((await app.inject({ method: 'GET', url: '/api/jellyfin/sharing', headers: { cookie: memberCookie } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PUT', url: `/api/users/${guest!.id}/jellyfin-libraries`, headers: { cookie: memberCookie }, payload: { enableAll: true } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/users/${member!.id}/jellyfin-provision`, headers: { cookie: memberCookie }, payload: {} })).statusCode, 403);

  // 1. GET /api/jellyfin/sharing
  const sharingRes = await app.inject({ method: 'GET', url: '/api/jellyfin/sharing', headers: { cookie: adminCookie } });
  assert.equal(sharingRes.statusCode, 200);
  const sharing = sharingRes.json();
  assert.equal(sharing.available, true);
  assert.equal(sharing.libraries.length, 2);
  assert.equal(sharing.users[0].userId, guest!.id);

  // 2. PUT /api/users/:id/jellyfin-libraries preserves unrelated Policy fields & supports enableAll: false alone
  const updRes = await app.inject({
    method: 'PUT',
    url: `/api/users/${guest!.id}/jellyfin-libraries`,
    headers: { cookie: adminCookie },
    payload: { libraries: ['lib-movies'], maxActiveSessions: 1, enableVideoPlaybackTranscoding: false },
  });
  assert.equal(updRes.statusCode, 200);
  assert.equal(updRes.json().enableAll, false);
  assert.deepEqual(updRes.json().libraries, ['lib-movies']);
  let guestPol = policies.get('jf-guest')!;
  assert.deepEqual(guestPol.EnabledFolders, ['lib-movies']);
  assert.equal(guestPol.EnableAllFolders, false);
  assert.equal(guestPol.MaxActiveSessions, 1);
  assert.equal(guestPol.EnableVideoPlaybackTranscoding, false);
  assert.equal(guestPol.EnableLiveTvAccess, true, 'existing Policy flags must not be clobbered');

  // Toggle enableAll true then enableAll false without libraries
  await app.inject({ method: 'PUT', url: `/api/users/${guest!.id}/jellyfin-libraries`, headers: { cookie: adminCookie }, payload: { enableAll: true } });
  assert.equal(policies.get('jf-guest')!.EnableAllFolders, true);
  const disableAllRes = await app.inject({ method: 'PUT', url: `/api/users/${guest!.id}/jellyfin-libraries`, headers: { cookie: adminCookie }, payload: { enableAll: false } });
  assert.equal(disableAllRes.statusCode, 200);
  assert.equal(policies.get('jf-guest')!.EnableAllFolders, false);

  // 3. POST /api/users/:id/jellyfin-provision: invalid library -> 400; policy failure -> rolls back remote user; happy path -> 201 + rating_cap
  const badLibProv = await app.inject({
    method: 'POST',
    url: `/api/users/${member!.id}/jellyfin-provision`,
    headers: { cookie: adminCookie },
    payload: { libraries: ['nonexistent-lib'] },
  });
  assert.equal(badLibProv.statusCode, 400);

  failNextPolicy = true;
  const failProv = await app.inject({
    method: 'POST',
    url: `/api/users/${rollbackUser!.id}/jellyfin-provision`,
    headers: { cookie: adminCookie },
    payload: { libraries: ['lib-movies'] },
  });
  assert.equal(failProv.statusCode, 502);
  assert.ok(deletedRemoteUsers.includes('jf-charlie'), 'failed provision must delete orphaned remote account');

  const provRes = await app.inject({
    method: 'POST',
    url: `/api/users/${member!.id}/jellyfin-provision`,
    headers: { cookie: adminCookie },
    payload: { password: 'new-jf-password', libraries: ['lib-movies', 'lib-tv'] },
  });
  assert.equal(provRes.statusCode, 201);
  assert.equal(provRes.json().jellyfinId, 'jf-alice');
  assert.equal(policies.get('jf-alice')?.MaxParentalRating, 5);
  // Duplicate provision returns 409
  assert.equal((await app.inject({ method: 'POST', url: `/api/users/${member!.id}/jellyfin-provision`, headers: { cookie: adminCookie }, payload: {} })).statusCode, 409);

  // 4. Expiring guest disable works for Jellyfin-only users AND marks 404-deleted remote users revoked so they don't loop forever
  await db.query(
    `insert into plex_share_expiry (user_id, expires_at, note) values ($1, now() - interval '1 hour', '7-day guest'), ($2, now() - interval '1 hour', 'already gone')`,
    [guest!.id, deletedOnJf!.id],
  );
  const enforced = await enforceShareExpiries(db, fakeFetch);
  assert.equal(enforced.checked, 2);
  assert.equal(enforced.revoked, 2);
  assert.equal(policies.get('jf-guest')?.IsDisabled, true);

  // 5. Quick Connect POST /check flow, secret redaction on 502, 410 on expired, avatar + ratingCap sync
  const qcStatus = await app.inject({ method: 'GET', url: '/api/auth/jellyfin/quick-connect' });
  assert.equal(qcStatus.json().enabled, true);
  const qcInit = await app.inject({ method: 'POST', url: '/api/auth/jellyfin/quick-connect' });
  assert.equal(qcInit.json().code, '112233');
  const qcPending = await app.inject({ method: 'POST', url: '/api/auth/jellyfin/quick-connect/check', payload: { secret: 'qc-sec-1' } });
  assert.equal(qcPending.json().done, false);

  qcBroken = true;
  const qcErr = await app.inject({ method: 'POST', url: '/api/auth/jellyfin/quick-connect/check', payload: { secret: 'qc-sec-1' } });
  assert.equal(qcErr.statusCode, 502);
  assert.ok(!qcErr.json().error.includes('qc-sec-1') && !qcErr.json().error.includes('jf.local'), '502 must not leak secret or internal URL');
  qcBroken = false;

  qcExpired = true;
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/jellyfin/quick-connect/check', payload: { secret: 'qc-sec-1' } })).statusCode, 410);
  qcExpired = false;

  qcApproved = true;
  const qcDone = await app.inject({ method: 'POST', url: '/api/auth/jellyfin/quick-connect/check', payload: { secret: 'qc-sec-1' } });
  assert.equal(qcDone.statusCode, 200);
  assert.equal(qcDone.json().done, true);
  assert.ok(qcDone.headers['set-cookie']);
  const jordanCookie = qcDone.headers['set-cookie'] as string;
  const { rows: [jordan] } = await db.query<{ jellyfin_id: string; rating_cap: string | null; avatar: string | null }>(
    `select jellyfin_id, rating_cap, avatar from app_user where username = 'jordan'`,
  );
  assert.equal(jordan!.jellyfin_id, 'jf-qc-user');
  assert.equal(jordan!.rating_cap, 'PG');
  assert.ok(jordan!.avatar?.startsWith('data:image/png;base64,'));
  // Unlinking last sign-in method is blocked (400)
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/me/jellyfin', headers: { cookie: jordanCookie } })).statusCode, 400);

  // 6. Self-service /api/me/jellyfin: duplicate -> 409, happy link syncs ratingCap + avatar, unlink -> 200
  const { rows: [bob] } = await db.query<{ id: string }>(
    `insert into app_user (username, password_hash, roles) values ('bob', $1, '{request}') returning id`,
    [await hashPassword('bobpass123')],
  );
  const bobCookie = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'bob', password: 'bobpass123' } })).headers['set-cookie'] as string;

  const dupLink = await app.inject({
    method: 'POST',
    url: '/api/me/jellyfin',
    headers: { cookie: bobCookie },
    payload: { username: 'dup_jf', password: 'correct' },
  });
  assert.equal(dupLink.statusCode, 409);

  const linkRes = await app.inject({
    method: 'POST',
    url: '/api/me/jellyfin',
    headers: { cookie: bobCookie },
    payload: { username: 'bob_jf', password: 'correct' },
  });
  assert.equal(linkRes.statusCode, 200);
  const { rows: [bobRow] } = await db.query<{ jellyfin_id: string | null; avatar: string | null; rating_cap: string | null }>(
    `select jellyfin_id, avatar, rating_cap from app_user where id = $1`,
    [bob!.id],
  );
  assert.equal(bobRow!.jellyfin_id, 'jf-linked-1');
  assert.equal(bobRow!.rating_cap, 'PG', 'linking restricted Jellyfin account must sync stricter rating cap');
  assert.ok(bobRow!.avatar?.startsWith('data:image/png;base64,'));

  const unlinkRes = await app.inject({ method: 'DELETE', url: '/api/me/jellyfin', headers: { cookie: bobCookie } });
  assert.equal(unlinkRes.statusCode, 200);
  assert.equal((await db.query<{ jellyfin_id: string | null }>(`select jellyfin_id from app_user where id = $1`, [bob!.id])).rows[0]!.jellyfin_id, null);

  // 7. DELETE /api/users/:id?jellyfin=delete removes remote Jellyfin user
  const delRes = await app.inject({
    method: 'DELETE',
    url: `/api/users/${member!.id}?jellyfin=delete`,
    headers: { cookie: adminCookie },
  });
  assert.equal(delRes.statusCode, 204);
  assert.ok(deletedRemoteUsers.includes('jf-alice'));
});

test('Phase 3: Plex clock-anchored incremental delta sync, WebSocket state-9 delete, Fix Match, duplicates, and proactive integration health audit', { skip }, async () => {
  const plexUrls: { method: string; url: string }[] = [];
  let sectionUpdatedAt = 1_700_000_100;
  let includeOldMovie = true;
  let jfDown = false;

  const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
    const urlStr = String(input);
    const method = init?.method ?? 'GET';
    plexUrls.push({ method, url: urlStr });
    const u = new URL(urlStr);

    if (u.hostname === 'pms.local') {
      if (u.pathname === '/identity') return Response.json({ MediaContainer: { machineIdentifier: 'm-p3', version: '1.41.0' } });
      if (u.pathname === '/library/sections') {
        return Response.json({
          MediaContainer: {
            Directory: [{ key: '1', title: 'Movies', type: 'movie', updatedAt: sectionUpdatedAt, Location: [{ path: '/plex/movies' }] }],
          },
        });
      }
      if (u.pathname === '/library/sections/1/all') {
        if (u.searchParams.get('duplicate') === '1') {
          return Response.json({
            MediaContainer: {
              totalSize: 1,
              Metadata: [{ ratingKey: '10', type: 'movie', title: 'Dune', year: 2021, Media: [{ Part: [{ file: '/plex/movies/Dune.1080p.mkv' }] }, { Part: [{ file: '/plex/movies/Dune.4K.mkv' }] }] }],
            },
          });
        }
        const deltaMatch = /updatedAt>>=(\d+)/.exec(urlStr);
        const allRows = [
          ...(includeOldMovie ? [{ ratingKey: '10', type: 'movie', title: 'Dune', year: 2021, updatedAt: 1_700_000_050, Guid: [{ id: 'tmdb://438631' }] }] : []),
          { ratingKey: '20', type: 'movie', title: 'Arrival', year: 2016, updatedAt: 1_700_000_500, Guid: [{ id: 'tmdb://329865' }] },
        ];
        const rows = deltaMatch ? allRows.filter((r) => r.updatedAt >= Number(deltaMatch[1])) : allRows;
        return Response.json({ MediaContainer: { totalSize: rows.length, Metadata: rows } });
      }
      if (u.pathname === '/library/metadata/10/matches') {
        return Response.json({ MediaContainer: { SearchResult: [{ guid: 'plex://movie/dune-2021', name: 'Dune', year: 2021, score: 100 }] } });
      }
      if (u.pathname === '/library/metadata/10/match' && method === 'PUT') return Response.json({});
      if (u.pathname === '/library/metadata/10/split' && method === 'PUT') return Response.json({});
      if (u.pathname === '/library/metadata/10/merge' && method === 'PUT') return Response.json({});
      if (u.pathname === '/:/prefs') {
        return Response.json({
          MediaContainer: {
            Setting: [
              { id: 'autoEmptyTrash', value: 'true', type: 'bool' },
              { id: 'HardwareAcceleratedCodecs', value: 'false', type: 'bool' },
            ],
          },
        });
      }
      if (u.pathname === '/updater/status') {
        return Response.json({ MediaContainer: { Release: [{ version: '1.42.0' }] } });
      }
    }
    if (u.hostname === 'jf2.local') {
      if (jfDown) throw new TypeError('fetch failed: http://jf2.local:8096/System/Info?api_key=super-secret-key');
      if (u.pathname === '/System/Info') {
        return Response.json({ Id: 'jf-2', ServerName: 'Second JF', Version: '10.10.3', HasPendingRestart: true, HasUpdateAvailable: true });
      }
      if (u.pathname === '/ScheduledTasks') {
        return Response.json([{ Id: 't1', Name: 'Scan Media Library', State: 'Idle', LastExecutionResult: { Status: 'Failed' } }]);
      }
      if (u.pathname === '/Library/VirtualFolders') {
        return Response.json([{ ItemId: 'l1', Name: 'Movies', CollectionType: 'movies', Locations: ['/jf/movies'] }]);
      }
      if (u.pathname === '/System/Configuration/encoding') {
        return Response.json({ HardwareAccelerationType: 'none', EnableTonemapping: false });
      }
    }
    if (u.hostname === 'emby.local') {
      if (u.pathname === '/System/Info') {
        return Response.json({ Id: 'emby-1', ServerName: 'Auto Emby', Version: '4.8.10', HasPendingRestart: false, HasUpdateAvailable: false });
      }
      if (u.pathname === '/ScheduledTasks') return Response.json([]);
      if (u.pathname === '/Library/VirtualFolders') return Response.json([{ ItemId: 'el1', Name: 'Movies', CollectionType: 'movies', Locations: ['/unmapped/movies'] }]);
      // Emby Auto HW accel (Mode=1) with Type='none' must NOT false-positive!
      if (u.pathname === '/System/Configuration/encoding') return Response.json({ HardwareAccelerationMode: 1, HardwareAccelerationType: 'none' });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  await db.query(`delete from media_server`);
  const { rows: [plexSrv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Main Plex', $1) returning id`,
    [{ url: 'http://pms.local:32400', token: 'plex-tok', machineId: 'm-p3' }],
  );
  const { rows: [jfSrv] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('jellyfin', 'Second JF', $1) returning id`,
    [{ url: 'http://jf2.local:8096', apiKey: 'jf-key' }],
  );
  await db.query(
    `insert into media_server (kind, name, settings) values ('emby', 'Auto Emby', $1)`,
    [{ url: 'http://emby.local:8096', apiKey: 'emby-key' }],
  );
  // Movie root is uncovered on Plex/JF, while music root should NOT trigger false warning on video-only servers!
  await db.query(`insert into root_folder (kind, path) values ('movie', '/unmapped/movies'), ('music', '/unmapped/music')`);

  // 1. Full sync seeds both items & records Plex-clock cursor (max(1_700_000_100, 1_700_000_500) = 1_700_000_500)
  await syncMediaServers(db, { serverId: plexSrv!.id, fetch: fakeFetch });
  let keys = (await db.query<{ key: string }>(`select key from media_item where server_id = $1 order by key`, [plexSrv!.id])).rows.map((r) => r.key);
  assert.deepEqual(keys, ['10', '20']);

  // 2. Large-section quick sync uses Plex's own clock cursor - 300 (1_700_000_200), NOT MUSE's 2026 clock, and preserves untouched item '10'!
  sectionUpdatedAt = 1_700_000_500;
  plexUrls.length = 0;
  await syncMediaServers(db, { serverId: plexSrv!.id, quick: true, deltaThreshold: 2, fetch: fakeFetch });
  assert.ok(plexUrls.some((c) => c.url.includes('updatedAt>>=1700000200')), 'quick sync must anchor updatedAt>>= to Plex server clock minus 300s');
  keys = (await db.query<{ key: string }>(`select key from media_item where server_id = $1 order by key`, [plexSrv!.id])).rows.map((r) => r.key);
  assert.deepEqual(keys, ['10', '20'], 'incremental quick sync must NOT delete untouched items');

  // forceDelta runs even when section.updatedAt did not change
  plexUrls.length = 0;
  await syncMediaServers(db, { serverId: plexSrv!.id, quick: true, forceDelta: true, fetch: fakeFetch });
  assert.ok(plexUrls.some((c) => c.url.includes('/library/sections/1/all') && c.url.includes('updatedAt>>=')), 'forceDelta must bypass section.updatedAt skip');

  // 3. WebSocket timeline state 9 removes show, child episodes, and both external_id rows atomically
  const { rows: [work] } = await db.query<{ id: string }>(`insert into work (kind, title) values ('series', 'Test Show') returning id`);
  await db.query(
    `insert into media_item (server_id, key, section_key, type, parent_key, title) values
     ($1, '500', '2', 'show', null, 'Test Show'),
     ($1, '501', '2', 'episode', '500', 'Pilot'),
     ($2, '500', '2', 'show', null, 'Other Server Same Key')`,
    [plexSrv!.id, jfSrv!.id],
  );
  await db.query(
    `insert into external_id (provider, namespace, value, work_id) values ('plex', $1, '500', $2), ('plex', $1, '501', $2)`,
    [plexSrv!.id, work!.id],
  );
  const removed = await removeDeletedPlexItems(db, plexSrv!.id, ['500']);
  assert.equal(removed, 2);
  assert.equal((await db.query(`select 1 from external_id where provider = 'plex' and namespace = $1 and value in ('500', '501')`, [plexSrv!.id])).rowCount, 0);
  assert.equal((await db.query(`select 1 from media_item where server_id = $1 and key = '500'`, [jfSrv!.id])).rowCount, 1, 'other servers must be isolated');

  // 4. Full sync deletion sweep still cleans up removed items
  includeOldMovie = false;
  await syncMediaServers(db, { serverId: plexSrv!.id, quick: false, fetch: fakeFetch });
  keys = (await db.query<{ key: string }>(`select key from media_item where server_id = $1 order by key`, [plexSrv!.id])).rows.map((r) => r.key);
  assert.deepEqual(keys, ['20']);

  // 5. Fix Match, Duplicates, Split & Merge routes (+ non-admin 403)
  const app = buildApp({ db, fetch: fakeFetch });
  const adminCookie = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'adminpass123' } })).headers['set-cookie'] as string;
  const bobCookie = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'bob', password: 'bobpass123' } })).headers['set-cookie'] as string;
  assert.equal((await app.inject({ method: 'GET', url: `/api/media-servers/${plexSrv!.id}/duplicates`, headers: { cookie: bobCookie } })).statusCode, 403);

  const matchesRes = await app.inject({
    method: 'GET',
    url: `/api/media-servers/${plexSrv!.id}/items/10/matches?title=Dune&year=2021`,
    headers: { cookie: adminCookie },
  });
  assert.equal(matchesRes.statusCode, 200);
  assert.equal(matchesRes.json().candidates[0].guid, 'plex://movie/dune-2021');

  assert.equal((await app.inject({
    method: 'POST',
    url: `/api/media-servers/${plexSrv!.id}/items/10/fix-match`,
    headers: { cookie: adminCookie },
    payload: { guid: 'plex://movie/dune-2021', name: 'Dune' },
  })).statusCode, 200);

  const dupRes = await app.inject({
    method: 'GET',
    url: `/api/media-servers/${plexSrv!.id}/duplicates`,
    headers: { cookie: adminCookie },
  });
  assert.equal(dupRes.statusCode, 200);
  assert.equal(dupRes.json().duplicates.length, 1);
  assert.equal(dupRes.json().duplicates[0].files.length, 2);

  assert.equal((await app.inject({ method: 'POST', url: `/api/media-servers/${plexSrv!.id}/items/10/split`, headers: { cookie: adminCookie } })).statusCode, 200);

  // Merge removes merged-away secondary items immediately from media_item
  await db.query(`insert into media_item (server_id, key, section_key, type, title) values ($1, '11', '1', 'movie', 'Dup Copy')`, [plexSrv!.id]);
  assert.equal((await app.inject({
    method: 'POST',
    url: `/api/media-servers/${plexSrv!.id}/items/10/merge`,
    headers: { cookie: adminCookie },
    payload: { ids: ['11', '12'] },
  })).statusCode, 200);
  assert.equal((await db.query(`select 1 from media_item where server_id = $1 and key = '11'`, [plexSrv!.id])).rowCount, 0);

  // 6. Proactive Media Server audit in auditIntegrations(): alerts, priority, Emby Auto HW, kind-filtered roots, secret redaction
  await db.query(
    `insert into play_event (server_id, session, item_key, account, media_type, title, state, decision, stream)
     values ($1, 'relayed-s1', '20', '1', 'movie', 'Arrival', 'playing', 'transcode', '{"videoDecision":"transcode","transcodeHw":false,"relayed":true}'::jsonb),
            ($1, 'relayed-s1', '20', '1', 'movie', 'Arrival', 'playing', 'transcode', '{"videoDecision":"transcode","transcodeHw":false,"relayed":true}'::jsonb)`,
    [plexSrv!.id],
  );
  jfDown = true;
  const downReport = await auditIntegrations(db, { fetch: fakeFetch, updateAttention: true });
  const downJf = downReport.mediaServers.find((m) => m.id === jfSrv!.id)!;
  assert.equal(downJf.reachable, false);
  assert.ok(!downJf.error?.includes('super-secret-key'), 'unreachable error must redact api_key');
  assert.equal((await db.query(`select 1 from attention where dedupe_key = $1 and resolved_at is null`, [`ms-down:${jfSrv!.id}`])).rowCount, 1);

  // Recovery auto-resolves ms-down:${jfSrv.id}
  jfDown = false;
  const report = await auditIntegrations(db, { fetch: fakeFetch, updateAttention: true });
  assert.equal(report.summary.mediaServersTotal, 3);
  assert.equal(report.summary.mediaServersReachable, 3);
  assert.equal((await db.query(`select 1 from attention where dedupe_key = $1 and resolved_at is null`, [`ms-down:${jfSrv!.id}`])).rowCount, 0);

  const plexReport = report.mediaServers.find((m) => m.kind === 'plex')!;
  const plexCodes = plexReport.diagnostics.map((d) => d.code);
  assert.ok(plexCodes.includes('plex-auto-empty-trash'));
  assert.ok(plexCodes.includes('plex-hw-transcode-disabled'));
  assert.ok(plexCodes.includes('plex-relay-active'));
  assert.ok(plexCodes.includes('plex-update-available'));
  assert.deepEqual(plexReport.uncoveredRoots, ['/unmapped/movies'], 'video-only Plex server must not flag uncovered music root');
  // distinct session count = 1, not 2 rows
  assert.ok(plexReport.diagnostics.find((d) => d.code === 'plex-hw-transcode-disabled')!.detail.includes('1 software video transcode session'));
  // ms-config alert prioritizes plex-relay-active over plex-auto-empty-trash
  const { rows: [msAlert] } = await db.query<{ title: string }>(`select title from attention where dedupe_key = $1 and resolved_at is null`, [`ms-config:${plexSrv!.id}`]);
  assert.ok(msAlert?.title.includes('Plex Relay'));

  const jfReport = report.mediaServers.find((m) => m.kind === 'jellyfin')!;
  const jfCodes = jfReport.diagnostics.map((d) => d.code);
  assert.ok(jfCodes.includes('jf-pending-restart'));
  assert.ok(jfCodes.includes('jf-update-available'));
  assert.ok(jfCodes.includes('jf-failed-tasks'));
  assert.ok(jfCodes.includes('jf-hw-transcode-disabled'));
  assert.deepEqual(jfReport.uncoveredRoots, ['/unmapped/movies']);

  const embyReport = report.mediaServers.find((m) => m.kind === 'emby')!;
  assert.ok(!embyReport.diagnostics.some((d) => d.code === 'jf-hw-transcode-disabled'), 'Emby Auto HW mode (1) must not false-positive');
  assert.deepEqual(embyReport.uncoveredRoots, []);
});
