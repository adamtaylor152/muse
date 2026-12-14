import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { isPathInside } from '../src/paths.ts';
import { redactUrlCredentials, sanitizeErrorMessage, sealFields, openFields } from '../src/secrets.ts';
import { isAllowedInMusicOnlyMode, clientIpForRateLimit, isRemoteRequest } from '../src/music-remote.ts';
import { assertSafeTorrentUrl } from '../../../packages/acquire/src/torrent.ts';
import { assertSafeSpeakerUrl } from '@muse/players';
import { sendWebPush, generateVapidKeys } from '@muse/notify';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;

let nextPinId = 100;
const stubFetch = (async (input: string | URL | Request) => {
  const u = new URL(String(input));
  if (u.pathname === '/api/v2/pins') return Response.json({ id: nextPinId, code: 'code' });
  const pin = /^\/api\/v2\/pins\/(\d+)$/.exec(u.pathname)?.[1];
  if (pin) return Response.json({ authToken: `tok-${pin}` });
  if (u.pathname === '/api/v2/user') return Response.json({ id: 999, uuid: 'u999', username: 'plexuser', email: 'plex@example.com' });
  if (u.pathname === '/api/v2/friends') return Response.json([]);
  if (u.pathname === '/api/home/users') return new Response('<MediaContainer/>');
  return new Response('not found', { status: 404 });
}) as typeof fetch;

before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('wave2_security'));
  app = buildApp({ db, fetch: stubFetch, allowLoopbackSpeakers: true });
});

after(async () => {
  if (url) {
    await app.close();
    await drop();
  }
});

const extractCookie = (res: { headers: Record<string, unknown> }, name = 'muse_session') => {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  const found = list.find((c) => c.startsWith(`${name}=`));
  return found ? found.split(';')[0]! : '';
};

test('L1: isPathInside canonicalizes .. segments before prefix check', () => {
  assert.equal(isPathInside('/media', '/media/movies/../../etc/passwd'), false);
  assert.equal(isPathInside('/media', '/media/movies/../tv/show.mkv'), true);
  assert.equal(isPathInside('/media', '/media-other/movie.mkv'), false);
});

test('M3: URL credential redaction covers non-HTTP schemes and secrets sealing', () => {
  assert.equal(redactUrlCredentials('mqtt://user:supersecret@10.0.0.5:1883'), 'mqtt://user:***@10.0.0.5:1883');
  assert.equal(redactUrlCredentials('postgres://admin:p4ss@db.local:5432/muse'), 'postgres://admin:***@db.local:5432/muse');
  assert.equal(
    sanitizeErrorMessage('failed connecting to mqtt://alice:topsecret@broker.local:1883'),
    'failed connecting to mqtt://***:***@broker.local:1883',
  );
  const sealed = sealFields({ url: 'https://hook.test', headers: { Authorization: 'Bearer secret-123' }, brokerUrl: 'mqtt://u:p@host:1883' });
  assert.notEqual(JSON.stringify(sealed), JSON.stringify({ url: 'https://hook.test', headers: { Authorization: 'Bearer secret-123' }, brokerUrl: 'mqtt://u:p@host:1883' }));
  const opened = openFields(sealed) as { brokerUrl?: string };
  assert.equal(opened.brokerUrl, 'mqtt://u:p@host:1883');
});

test('H2: Music-Only Remote Mode blocks percent-encoded paths, LAN-only music paths, and spoofed XFF', () => {
  assert.equal(isAllowedInMusicOnlyMode('/%61pi/users', 'GET'), false);
  assert.equal(isAllowedInMusicOnlyMode('/api/music/surgery/123', 'POST'), false);
  assert.equal(isAllowedInMusicOnlyMode('/api/music/players/homeassistant', 'PUT'), false);
  assert.equal(isAllowedInMusicOnlyMode('/api/music/players/static', 'POST'), false);
  assert.equal(isAllowedInMusicOnlyMode('/api/music/spotify/config', 'PUT'), false);
  assert.equal(isAllowedInMusicOnlyMode('/api/music/radio/stations', 'GET'), true);
  assert.equal(isAllowedInMusicOnlyMode('/api/bad%ZZpath', 'GET'), false);

  // Spoofed leftmost XFF entry must NOT override rightmost real client IP
  const reqSpoof = {
    ip: '127.0.0.1',
    headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' },
  };
  assert.equal(clientIpForRateLimit(reqSpoof), '203.0.113.9');
  // Spoofed CF-Connecting-IP without cf-ray must not be trusted
  const reqFakeCf = {
    ip: '127.0.0.1',
    headers: { 'cf-connecting-ip': '1.1.1.1', 'x-forwarded-for': '203.0.113.42' },
  };
  assert.equal(clientIpForRateLimit(reqFakeCf), '203.0.113.42');
  // Spoofed private leftmost XFF cannot mask a real public rightmost XFF in isRemoteRequest
  const reqRemoteMask = {
    ip: '127.0.0.1',
    headers: { 'x-forwarded-for': '192.168.1.5, 198.51.100.7' },
  };
  assert.equal(isRemoteRequest(reqRemoteMask, null), true);
});

test('H3 & M4: SSRF guards block RFC1918 for publicOnly, uncompressed IPv4-mapped IPv6, and WebPush redirects', async () => {
  await assert.rejects(assertSafeSpeakerUrl('http://192.168.1.10/stream.mp3', { publicOnly: true }), /Blocked speaker destination IP/);
  await assert.rejects(assertSafeSpeakerUrl('http://10.0.0.5/stream.mp3', { publicOnly: true }), /Blocked speaker destination IP/);
  await assert.rejects(assertSafeSpeakerUrl('http://[fd12:3456::1]/stream.mp3', { publicOnly: true }), /Blocked speaker destination IP/);

  assert.throws(() => assertSafeTorrentUrl('http://[0:0:0:0:0:ffff:169.254.169.254]/latest'), /Blocked link-local or metadata/);
  assert.throws(() => assertSafeTorrentUrl('http://0.0.0.0/secret'), /Blocked link-local or metadata/);
  assert.throws(() => assertSafeTorrentUrl('http://[::]/secret'), /Blocked link-local or metadata/);
  assert.throws(() => assertSafeTorrentUrl('http://127.0.0.1:4000/api/users', { blockLoopback: true }), /Blocked link-local or metadata/);

  // WebPush passes redirect: 'error'
  let seenRedirect: RequestRedirect | undefined;
  const vapid = { ...generateVapidKeys(), subject: 'mailto:test@example.com' };
  const dummyKeys = generateVapidKeys();
  await sendWebPush({
    subscription: { endpoint: 'https://push.example.test/sub/1', keys: { p256dh: dummyKeys.publicKey, auth: Buffer.alloc(16, 1).toString('base64url') } },
    vapid,
    payload: JSON.stringify({ title: 'hi' }),
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      seenRedirect = init?.redirect;
      return new Response('', { status: 201 });
    }) as typeof fetch,
  });
  assert.equal(seenRedirect, 'error');
});

test('H1, H3, H6, M2, M6, L2: end-to-end API security & RBAC hardening', { skip }, async () => {
  // Setup admin and a non-admin member
  const setupRes = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    headers: { 'x-forwarded-proto': 'https' },
    payload: { username: 'secadmin', password: 'password1234' },
  });
  assert.equal(setupRes.statusCode, 201);
  assert.match(String(setupRes.headers['set-cookie']), /;\s*Secure/i, 'Secure flag set when x-forwarded-proto is https');
  const adminCookie = extractCookie(setupRes);

  const memberRes = await app.inject({
    method: 'POST',
    url: '/api/users',
    headers: { cookie: adminCookie },
    payload: { username: 'secmember', password: 'memberpassword', roles: ['request'] },
  });
  assert.equal(memberRes.statusCode, 201);
  const memberId = (memberRes.json() as { id: string }).id;

  const login1 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'secmember', password: 'memberpassword' } });
  const login2 = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'secmember', password: 'memberpassword' } });
  const memberCookie1 = extractCookie(login1);
  const memberCookie2 = extractCookie(login2);

  // H1: GET /api/me/plex/:id is rejected (404) and POST without PIN ownership is 403
  assert.equal((await app.inject({ method: 'GET', url: '/api/me/plex/100', headers: { cookie: memberCookie1 } })).statusCode, 404);
  nextPinId = 201;
  const adminPin = await app.inject({ method: 'POST', url: '/api/me/plex', headers: { cookie: adminCookie } });
  assert.equal(adminPin.statusCode, 200);
  // Member cannot hijack admin's PIN
  const hijack = await app.inject({ method: 'POST', url: '/api/me/plex/201', headers: { cookie: memberCookie1 } });
  assert.equal(hijack.statusCode, 403);

  // H1: GET /api/auth/plex/:id is rejected and POST without pin cookie is 403
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/plex/201' })).statusCode, 404);
  nextPinId = 202;
  await app.inject({ method: 'POST', url: '/api/auth/plex' });
  const noPinCookie = await app.inject({ method: 'POST', url: '/api/auth/plex/202' });
  assert.equal(noPinCookie.statusCode, 403);

  // M6: Changing password revokes other sessions while keeping current session valid
  const pwRes = await app.inject({
    method: 'POST',
    url: '/api/me/password',
    headers: { cookie: memberCookie1 },
    payload: { current: 'memberpassword', password: 'newmemberpassword' },
  });
  assert.equal(pwRes.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: memberCookie1 } })).json().id, memberId);
  assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: memberCookie2 } })).statusCode, 401);

  // H6: GET /api/works/:id hides activity, file paths, releaseTitle, and other users' requests/issues from non-admins
  const { rows: [work] } = await db.query<{ id: string }>(
    `insert into work (kind, title, status, added_at) values ('movie', 'Secret Movie', 'active', now()) returning id`,
  );
  await db.query(
    `insert into file (work_id, path, size, release_title) values ($1, '/secret/root/Secret.Movie.2025.2160p.REMUX.mkv', 1000, 'Secret.Movie.2025.REMUX')`,
    [work!.id],
  );
  await db.query(`insert into activity (kind, work_id, message) values ('imported', $1, 'Internal grab detail')`, [work!.id]);
  const { rows: [adminRow] } = await db.query<{ id: string }>(`select id from app_user where username = 'secadmin'`);
  await db.query(`insert into request (work_id, user_id, status) values ($1, $2, 'pending')`, [work!.id, adminRow!.id]);

  const memberWork = (await app.inject({ method: 'GET', url: `/api/works/${work!.id}`, headers: { cookie: memberCookie1 } })).json();
  assert.deepEqual(memberWork.activity, []);
  assert.deepEqual(memberWork.requests, []);
  assert.equal(memberWork.files[0].path, undefined);
  assert.equal(memberWork.files[0].releaseTitle, undefined);

  const adminWork = (await app.inject({ method: 'GET', url: `/api/works/${work!.id}`, headers: { cookie: adminCookie } })).json();
  assert.equal(adminWork.activity.length, 1);
  assert.equal(adminWork.requests.length, 1);
  assert.equal(adminWork.files[0].path, '/secret/root/Secret.Movie.2025.2160p.REMUX.mkv');

  // M2: Hook secrets are sealed in DB and redacted in GET /api/hooks
  const hookCreate = await app.inject({
    method: 'POST',
    url: '/api/hooks',
    headers: { cookie: adminCookie },
    payload: {
      name: 'Secret Hook',
      kind: 'webhook',
      events: ['import'],
      config: { url: 'https://user:pass@hook.example.com/in', headers: { Authorization: 'Bearer top-secret-token' } },
    },
  });
  assert.equal(hookCreate.statusCode, 201);
  const hookId = (hookCreate.json() as { id: string }).id;
  const hooksPayload = (await app.inject({ method: 'GET', url: '/api/hooks', headers: { cookie: adminCookie } })).json() as { hooks?: Array<{ id: string; config: { url?: string; headers?: Record<string, string> } }> } | Array<{ id: string; config: { url?: string; headers?: Record<string, string> } }>;
  const hooksList = Array.isArray(hooksPayload) ? hooksPayload : (hooksPayload.hooks ?? []);
  const listedHook = hooksList.find((h) => h.id === hookId)!;
  assert.equal(listedHook.config.url, 'https://user:***@hook.example.com/in');
  assert.equal(listedHook.config.headers?.Authorization, '***');

  // L2: Non-admin cannot delete a shared 'local' radio station
  const { rows: [sharedSt] } = await db.query<{ id: string }>(
    `insert into music_radio_station (user_id, name, stream_url) values ('local', 'Shared Jazz', 'https://stream.example.com/jazz.mp3') returning id`,
  );
  const delShared = await app.inject({ method: 'DELETE', url: `/api/music/radio/stations/${sharedSt!.id}`, headers: { cookie: memberCookie1 } });
  assert.equal(delShared.statusCode, 403);

  // H3: Radio relay blocks empty Content-Type (415) and RFC1918 IPs (400)
  const rfc1918Relay = await app.inject({
    method: 'GET',
    url: `/api/music/radio/relay?url=${encodeURIComponent('http://192.168.1.50/secret')}`,
    headers: { cookie: memberCookie1 },
  });
  assert.equal(rfc1918Relay.statusCode, 400);

  const noCtServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('plain payload');
  });
  await new Promise<void>((r) => noCtServer.listen(0, '127.0.0.1', r));
  try {
    const port = (noCtServer.address() as { port: number }).port;
    const emptyCtRelay = await app.inject({
      method: 'GET',
      url: `/api/music/radio/relay?url=${encodeURIComponent(`http://127.0.0.1:${port}/no-ct`)}`,
      headers: { cookie: memberCookie1 },
    });
    assert.equal(emptyCtRelay.statusCode, 415);
  } finally {
    await new Promise<void>((r) => noCtServer.close(() => r()));
  }

  // H2: Music-Only Remote Mode blocks percent-encoded /%61pi/users over remote requests
  const cfgRes = await app.inject({
    method: 'PUT',
    url: '/api/music/remote/config',
    headers: { cookie: adminCookie },
    payload: { mode: 'custom', publicUrl: 'https://music.example.com', musicOnly: true },
  });
  assert.equal(cfgRes.statusCode, 200);
  const encodedBypass = await app.inject({
    method: 'GET',
    url: '/%61pi/users',
    headers: { cookie: adminCookie, host: 'music.example.com', 'x-forwarded-for': '203.0.113.5' },
  });
  assert.equal(encodedBypass.statusCode, 403);
});
