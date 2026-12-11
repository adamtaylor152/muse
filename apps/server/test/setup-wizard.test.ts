import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { defaultQualityTargets, targetFor } from '../src/acquire.ts';
import { buildApp } from '../src/app.ts';
import { setAccountToken } from '../src/identity.ts';
import { migrate } from '../src/migrate.ts';
import { probeLocalServices } from '../src/routes-system.ts';

const url = process.env.DATABASE_URL;
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function withDb(fn: (db: pg.Pool) => Promise<void>) {
  const schema = `wiz_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const setup = new pg.Client({ connectionString: url });
  await setup.connect();
  await setup.query(`create schema ${schema}`);
  await setup.query(`set search_path to ${schema}, public`);
  await migrate(setup);
  await setup.end();
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    await fn(db);
  } finally {
    await db.end();
    const drop = new pg.Client({ connectionString: url });
    await drop.connect();
    await drop.query(`drop schema if exists ${schema} cascade`);
    await drop.end();
  }
}

test('probeLocalServices strictly probes 127.0.0.1 loopback ports and classifies detected apps accurately', async () => {
  const probedUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    probedUrls.push(u.href);
    assert.equal(u.hostname, '127.0.0.1', `probe must only touch loopback, got ${u.hostname}`);

    if (u.port === '32400' && u.pathname === '/identity') {
      return new Response('<MediaContainer machineIdentifier="abc123" version="1.41.0"/>', { status: 200 });
    }
    if (u.port === '8096' && u.pathname === '/System/Info/Public') {
      return jsonRes({ ProductName: 'Jellyfin Server', ServerName: 'Living Room JF', Version: '10.10.3' });
    }
    if (u.port === '9696' && u.pathname === '/ping') {
      return jsonRes({ status: 'OK' });
    }
    if (u.port === '8080' && u.pathname === '/api/v2/app/version') {
      return new Response('v5.0.3', { status: 200 });
    }
    if (u.port === '8080' && u.pathname === '/api') {
      // qBittorrent on 8080 returns 404 for SABnzbd path -> must NOT false-positive SABnzbd
      return new Response('Not Found', { status: 404 });
    }
    if (u.port === '8085' && u.pathname === '/api') {
      return jsonRes({ version: '4.3.2' });
    }
    if (u.port === '9091' && u.pathname === '/transmission/rpc') {
      return new Response('409 Conflict', { status: 409 });
    }
    if (u.port === '8989' && u.pathname === '/ping') {
      return jsonRes({ status: 'OK' });
    }
    if (u.port === '7878' && u.pathname === '/ping') {
      return jsonRes({ status: 'OK' });
    }
    if (u.port === '5055' && u.pathname === '/api/v1/status') {
      return jsonRes({ version: '2.1.0' });
    }
    throw new Error('ECONNREFUSED');
  };

  const services = await probeLocalServices(fakeFetch, 200);
  assert.ok(probedUrls.length >= 12);
  const byKind = new Map(services.map((s) => [s.kind, s]));

  assert.equal(byKind.get('plex')?.url, 'http://127.0.0.1:32400');
  assert.equal(byKind.get('jellyfin')?.name, 'Living Room JF');
  assert.equal(byKind.get('prowlarr')?.category, 'indexer');
  assert.equal(byKind.get('qbittorrent')?.detail, 'qBittorrent v5.0.3');
  assert.equal(byKind.get('sabnzbd')?.url, 'http://127.0.0.1:8085');
  assert.equal(byKind.get('transmission')?.url, 'http://127.0.0.1:9091');
  assert.equal(byKind.get('sonarr')?.category, 'import');
  assert.equal(byKind.get('radarr')?.category, 'import');
  assert.equal(byKind.get('seerr')?.detail, 'v2.1.0 on port 5055');
  assert.equal(byKind.has('emby'), false);
  assert.equal(byKind.has('lidarr'), false);
});

test('probeLocalServices distinguishes Emby from Jellyfin on port 8096', async () => {
  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.port === '8096' && u.pathname === '/System/Info/Public') {
      return jsonRes({ ProductName: 'Emby Server', ServerName: 'Home Emby', Version: '4.8.10' });
    }
    throw new Error('ECONNREFUSED');
  };
  const services = await probeLocalServices(fakeFetch, 200);
  assert.equal(services.length, 1);
  assert.equal(services[0]!.kind, 'emby');
  assert.equal(services[0]!.name, 'Home Emby');
});

test('First-run setup wizard lifecycle, zero-reauth Plex server listing, and admin guards', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const stubFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.hostname === 'plex.tv' && u.pathname === '/api/v2/user') {
      return jsonRes({ id: 42, username: 'plexowner', email: 'owner@example.com', thumb: 'https://plex.tv/avatar.png' });
    }
    if (u.hostname === 'plex.tv' && u.pathname === '/api/v2/resources') {
      return jsonRes([
        {
          name: 'Living Room Plex',
          clientIdentifier: 'machine-1',
          provides: 'server',
          owned: true,
          accessToken: 'srv-tok',
          connections: [{ uri: 'http://192.168.1.50:32400', local: true, relay: false }],
        },
      ]);
    }
    if (u.hostname === '127.0.0.1' && u.port === '9696' && u.pathname === '/ping') {
      return jsonRes({ status: 'OK' });
    }
    throw new Error('ECONNREFUSED');
  };

  await withDb(async (db) => {
    const app = buildApp({ db, fetch: stubFetch });

    // 1. First-run account setup initializes wizard state to in_progress
    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'owner', password: 'password123' },
    });
    assert.equal(setupRes.statusCode, 201);
    const adminCookie = setupRes.headers['set-cookie']!.toString().split(';')[0]!;

    // Create a non-admin member to verify admin guards
    const memRes = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie: adminCookie },
      payload: { username: 'guest', password: 'password123', roles: ['request'] },
    });
    assert.equal(memRes.statusCode, 201);
    const loginGuest = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'guest', password: 'password123' },
    });
    const guestCookie = loginGuest.headers['set-cookie']!.toString().split(';')[0]!;

    // 2. Onboarding payload includes both legacy checklist fields and rich wizard state
    const ob1 = await app.inject({ method: 'GET', url: '/api/system/onboarding', headers: { cookie: adminCookie } });
    assert.equal(ob1.statusCode, 200);
    const body1 = ob1.json();
    assert.equal(body1.dismissed, false);
    assert.equal(body1.complete, false);
    assert.equal(body1.wizard.status, 'in_progress');
    assert.equal(body1.wizard.step, 'start');
    assert.deepEqual(body1.wizard.media, ['movie', 'tv', 'music']);
    assert.equal(body1.environment.hasPlexToken, false);

    // 3. Updating wizard progress persists cleanly and blocks non-admins
    const forbid = await app.inject({
      method: 'PUT',
      url: '/api/system/onboarding/wizard',
      headers: { cookie: guestCookie },
      payload: { status: 'skipped' },
    });
    assert.equal(forbid.statusCode, 403);

    const upd = await app.inject({
      method: 'PUT',
      url: '/api/system/onboarding/wizard',
      headers: { cookie: adminCookie },
      payload: { path: 'migrate', step: 'import', media: ['movie', 'tv'] },
    });
    assert.equal(upd.statusCode, 200);
    assert.equal(upd.json().path, 'migrate');
    assert.equal(upd.json().step, 'import');
    assert.deepEqual(upd.json().media, ['movie', 'tv']);

    const skip = await app.inject({
      method: 'PUT',
      url: '/api/system/onboarding/wizard',
      headers: { cookie: adminCookie },
      payload: { status: 'skipped' },
    });
    assert.equal(skip.statusCode, 200);
    assert.equal(skip.json().status, 'skipped');
    const skippedRev = skip.json().revision;

    // Stale in_progress write must NOT reopen a finished/skipped wizard
    const lateProgress = await app.inject({
      method: 'PUT',
      url: '/api/system/onboarding/wizard',
      headers: { cookie: adminCookie },
      payload: { status: 'in_progress', step: 'ready' },
    });
    assert.equal(lateProgress.statusCode, 200);
    assert.equal(lateProgress.json().status, 'skipped');

    // Outdated expectedRevision returns 409 Conflict with current server state
    const conflict = await app.inject({
      method: 'PUT',
      url: '/api/system/onboarding/wizard',
      headers: { cookie: adminCookie },
      payload: { status: 'completed', expectedRevision: skippedRev - 1 },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().wizard.revision, skippedRev);

    // 4. GET /api/plex/servers returns connected:false before token, then lists servers with zero re-auth after token is saved
    const plexNone = await app.inject({ method: 'GET', url: '/api/plex/servers', headers: { cookie: adminCookie } });
    assert.equal(plexNone.statusCode, 200);
    assert.equal(plexNone.json().connected, false);

    await setAccountToken(db, 'owner-plex-token');
    const plexSome = await app.inject({ method: 'GET', url: '/api/plex/servers', headers: { cookie: adminCookie } });
    assert.equal(plexSome.statusCode, 200);
    assert.equal(plexSome.json().connected, true);
    assert.equal(plexSome.json().user.username, 'plexowner');
    assert.equal(plexSome.json().servers.length, 1);
    assert.equal(plexSome.json().servers[0].name, 'Living Room Plex');

    // Non-admin cannot call /api/plex/servers or /api/system/probe-local
    const plexForbid = await app.inject({ method: 'GET', url: '/api/plex/servers', headers: { cookie: guestCookie } });
    assert.equal(plexForbid.statusCode, 403);
    const probeForbid = await app.inject({ method: 'GET', url: '/api/system/probe-local', headers: { cookie: guestCookie } });
    assert.equal(probeForbid.statusCode, 403);

    // Admin probe-local returns detected local Prowlarr
    const probeOk = await app.inject({ method: 'GET', url: '/api/system/probe-local', headers: { cookie: adminCookie } });
    assert.equal(probeOk.statusCode, 200);
    assert.equal(probeOk.json().services.length, 1);
    assert.equal(probeOk.json().services[0].kind, 'prowlarr');

    // 5. Quality target defaults: make-default preserves custom config and tracks music default separately from video default
    const v1 = await app.inject({
      method: 'POST',
      url: '/api/quality/targets',
      headers: { cookie: adminCookie },
      payload: { name: '1080p Balanced', config: { name: '1080p Balanced', kind: 'video', sizeMbPerHour: { max: 2500 }, criteriaOrder: ['resolution', 'source'] }, isDefault: true },
    });
    assert.equal(v1.statusCode, 201);
    const v1Id = v1.json().id as string;

    const m1 = await app.inject({
      method: 'POST',
      url: '/api/quality/targets',
      headers: { cookie: adminCookie },
      payload: { name: 'Lossless Music', config: { name: 'Lossless Music', kind: 'music', audio: { flac: 'must' }, criteriaOrder: ['audio'] }, isDefault: false },
    });
    assert.equal(m1.statusCode, 201);
    const m1Id = m1.json().id as string;

    const m2 = await app.inject({
      method: 'POST',
      url: '/api/quality/targets',
      headers: { cookie: adminCookie },
      payload: { name: 'Portable Music', config: { name: 'Portable Music', kind: 'music', audio: { 'mp3-320': 'prefer' }, criteriaOrder: ['audio'] }, isDefault: false },
    });
    assert.equal(m2.statusCode, 201);
    const m2Id = m2.json().id as string;

    const setMusicDef = await app.inject({ method: 'POST', url: `/api/quality/targets/${m2Id}/make-default`, headers: { cookie: adminCookie } });
    assert.equal(setMusicDef.statusCode, 200);
    const setVidDef = await app.inject({ method: 'POST', url: `/api/quality/targets/${v1Id}/make-default`, headers: { cookie: adminCookie } });
    assert.equal(setVidDef.statusCode, 200);

    // Custom video config was preserved, and music work resolves Portable Music while movie work resolves 1080p Balanced
    const { rows: [movieWork] } = await db.query<{ id: string }>(`insert into work (kind, title, added_at) values ('movie', 'Test Film', now()) returning id`);
    const { rows: [albumWork] } = await db.query<{ id: string }>(`insert into work (kind, title, added_at) values ('album', 'Test Album', now()) returning id`);
    const effVideo = await targetFor(db, movieWork!.id);
    const effMusic = await targetFor(db, albumWork!.id);
    assert.equal(effVideo.name, '1080p Balanced');
    assert.equal(effVideo.sizeMbPerHour?.max, 2500);
    assert.equal(effMusic.name, 'Portable Music');
    const sharedDefs = await defaultQualityTargets(db);
    assert.equal(sharedDefs.video.name, '1080p Balanced');
    assert.equal(sharedDefs.music.name, 'Portable Music');

    const ob2 = await app.inject({ method: 'GET', url: '/api/system/onboarding', headers: { cookie: adminCookie } });
    const targets = ob2.json().summary.targets as { name: string; isDefault: boolean; isMusicDefault: boolean }[];
    assert.equal(targets.find((t) => t.name === '1080p Balanced')?.isDefault, true);
    assert.equal(targets.find((t) => t.name === 'Portable Music')?.isMusicDefault, true);
    assert.equal(targets.find((t) => t.name === 'Lossless Music')?.isMusicDefault, false);

    // Marking another music target default via PUT (Settings -> Quality) updates quality.defaultMusicTargetId in sync
    const putMusicDef = await app.inject({
      method: 'PUT',
      url: `/api/quality/targets/${m1Id}`,
      headers: { cookie: adminCookie },
      payload: { name: 'Lossless Music', config: { name: 'Lossless Music', kind: 'music', audio: { flac: 'must' }, criteriaOrder: ['audio'] }, isDefault: true },
    });
    assert.equal(putMusicDef.statusCode, 200);
    assert.equal((await targetFor(db, albumWork!.id)).name, 'Lossless Music');
    assert.equal((await defaultQualityTargets(db)).music.name, 'Lossless Music');
    // Deleting the non-default music target preserves the active default pointer
    const delM2 = await app.inject({ method: 'DELETE', url: `/api/quality/targets/${m2Id}`, headers: { cookie: adminCookie } });
    assert.equal(delM2.statusCode, 204);
    assert.equal((await defaultQualityTargets(db)).music.name, 'Lossless Music');

    // 6. Media server folders: accepts Windows drive paths (trimmed on storage) on PUT and includes machineId in onboarding summary
    const { rows: [srv] } = await db.query<{ id: string }>(
      `insert into media_server (kind, name, settings) values ('plex', 'Living Room Plex', '{"url":"http://127.0.0.1:32400","token":"t","machineId":"machine-1"}') returning id`,
    );
    const winMap = await app.inject({
      method: 'PUT',
      url: `/api/media-servers/${srv!.id}/folders`,
      headers: { cookie: adminCookie },
      payload: [{ from: '  D:\\Media\\Movies  ', to: ' /data/movies ' }],
    });
    assert.equal(winMap.statusCode, 200);
    const { rows: [storedSrv] } = await db.query<{ folders: { from: string; to: string }[] }>(
      `select settings->'folders' as folders from media_server where id = $1`,
      [srv!.id],
    );
    assert.deepEqual(storedSrv?.folders, [{ from: 'D:\\Media\\Movies', to: '/data/movies' }]);
    const badMap = await app.inject({
      method: 'PUT',
      url: `/api/media-servers/${srv!.id}/folders`,
      headers: { cookie: adminCookie },
      payload: [{ from: 'relative/movies', to: '/data/movies' }],
    });
    assert.equal(badMap.statusCode, 400);

    const ob3 = await app.inject({ method: 'GET', url: '/api/system/onboarding', headers: { cookie: adminCookie } });
    assert.equal(ob3.json().summary.servers[0].machineId, 'machine-1');

    await app.close();
  });
});

test('GET /api/plex/servers sanitizes upstream Plex errors and probeFetch bypasses throttled fetch', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const failingPlexFetch: typeof fetch = async () => new Response('Sensitive upstream body secret=123', { status: 500 });
  const fastProbeFetch: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.port === '8989' && u.pathname === '/ping') return jsonRes({ status: 'OK' });
    throw new Error('ECONNREFUSED');
  };

  await withDb(async (db) => {
    const app = buildApp({ db, fetch: failingPlexFetch, probeFetch: fastProbeFetch });
    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'owner', password: 'password123' },
    });
    const adminCookie = setupRes.headers['set-cookie']!.toString().split(';')[0]!;
    await setAccountToken(db, 'bad-token');

    const plexErr = await app.inject({ method: 'GET', url: '/api/plex/servers', headers: { cookie: adminCookie } });
    assert.equal(plexErr.statusCode, 200);
    assert.equal(plexErr.json().connected, false);
    assert.equal(plexErr.json().error, 'Could not load Plex servers.');
    assert.ok(!JSON.stringify(plexErr.json()).includes('secret=123'));

    // probe-local uses dedicated probeFetch (unthrottled transport), not failingPlexFetch
    const probeRes = await app.inject({ method: 'GET', url: '/api/system/probe-local', headers: { cookie: adminCookie } });
    assert.equal(probeRes.statusCode, 200);
    assert.equal(probeRes.json().services[0].kind, 'sonarr');

    await app.close();
  });
});
