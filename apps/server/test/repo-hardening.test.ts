import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError as MsHttpError, PlexServer } from '@muse/mediaserver';
import { HttpError as MetaHttpError } from '@muse/metadata';
import { buildMessage, notify } from '@muse/notify';
import { isBlockedSpeakerIp } from '@muse/players';
import { buildApp } from '../src/app.ts';
import { hashToken } from '../src/auth.ts';
import { testDb } from './db.ts';

test('Repo hardening: package-level secret redaction, cross-origin token isolation, IPv6 SSRF, SMTP injection & Telegram HTML truncation', async () => {
  // 1. Metadata & MediaServer HttpError URL secret redaction
  const metaErr = new MetaHttpError(401, 'https://api.themoviedb.org/3/movie/1?api_key=SUPERSECRET&language=en', 'denied');
  assert.ok(!metaErr.message.includes('SUPERSECRET'));
  assert.ok(!metaErr.url.includes('SUPERSECRET'));
  assert.match(metaErr.url, /api_key=%5Bredacted%5D|api_key=\[redacted\]/);

  const msErr = new MsHttpError(403, 'https://plex.tv/api/v2/home/users/1/switch?pin=9876&X-Plex-Token=TOK123', 'nope');
  assert.ok(!msErr.message.includes('9876'));
  assert.ok(!msErr.message.includes('TOK123'));

  // 2. PlexServer.downloadThumb strips X-Plex-Token on cross-origin URLs
  const seenHeaders: Record<string, string | undefined>[] = [];
  const plex = new PlexServer({
    url: 'http://plex.local:32400',
    token: 'PLEX_SECRET_TOKEN',
    fetch: async (_input, init) => {
      const h = new Headers(init?.headers);
      seenHeaders.push({ token: h.get('x-plex-token') ?? undefined });
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    },
  });
  await plex.downloadThumb('/library/metadata/1/thumb/2');
  await plex.downloadThumb('https://evil.example.test/steal.jpg');
  assert.equal(seenHeaders[0]?.token, 'PLEX_SECRET_TOKEN');
  assert.equal(seenHeaders[1]?.token, undefined);

  // 3. Canonical IPv6 SSRF filter in @muse/players
  assert.equal(isBlockedSpeakerIp('0:0:0:0:0:0:0:0'), true);
  assert.equal(isBlockedSpeakerIp('0000::0001'), true);
  assert.equal(isBlockedSpeakerIp('::ffff:7f00:0001'), true);
  assert.equal(isBlockedSpeakerIp('::ffff:a9fe:a9fe'), true);
  assert.equal(isBlockedSpeakerIp('::ffff:169.254.169.254'), true);
  assert.equal(isBlockedSpeakerIp('fe80::1'), true);
  assert.equal(isBlockedSpeakerIp('fd00:0ec2::0254'), true);
  assert.equal(isBlockedSpeakerIp('ff02::1'), true);
  assert.equal(isBlockedSpeakerIp('2001:4860:4860::8888'), false);

  // 4. SMTP header / CRLF injection rejected
  assert.throws(
    () => buildMessage({ host: 'smtp.local', from: 'a@b.com\r\nBcc: evil@b.com', to: ['c@d.com'], subject: 'hi', text: 'body' }, false),
    /control characters/i,
  );
  assert.throws(
    () => buildMessage({ host: 'smtp.local', from: 'a@b.com', to: ['c@d.com'], subject: 'hi\nInjected: 1', text: 'body' }, false),
    /control characters/i,
  );

  // 5. Telegram HTML caption truncation never exceeds 1024 chars or splits tags/entities
  let capturedCaption = '';
  await notify(
    { type: 'telegram', botToken: 'bot', chatId: '123' },
    { type: 'imported', title: 'Title & <Check>', message: 'A & <B> '.repeat(300), imageUrl: 'https://img.example/a.jpg', url: 'https://muse.example/w/1' },
    { title: '{{title}}', body: '{{message}}' },
    {
      fetch: async (_u, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { caption?: string };
        capturedCaption = parsed.caption ?? '';
        return new Response('{}', { status: 200 });
      },
    },
  );
  assert.ok(capturedCaption.length <= 1024, `caption length ${capturedCaption.length} <= 1024`);
  assert.ok(capturedCaption.startsWith('<b>'));
  assert.ok(capturedCaption.endsWith('</a>'));
  assert.ok(!capturedCaption.includes('&amp;…') && !/&[a-z]{0,4}$/.test(capturedCaption));
});

test('Repo hardening: auth lockdowns, calendar token isolation, VAPID/push SSRF, IDORs, Jam & ratingCap', async () => {
  const { db, drop } = await testDb('repo_hardening');
  try {
    const app = buildApp({ db });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'password1234' } });
    assert.equal(setup.statusCode, 201);
    const adminCookie = String(setup.headers['set-cookie']).split(';')[0]!;

    // Create two non-admin users: alice (standard) and kid (PG-13 cap)
    const u1 = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie: adminCookie },
      payload: { username: 'alice', password: 'password1234', roles: ['request', 'create_issues'] },
    });
    assert.equal(u1.statusCode, 201);
    const aliceId = u1.json().id as string;

    const u2 = await app.inject({
      method: 'POST',
      url: '/api/users',
      headers: { cookie: adminCookie },
      payload: { username: 'kid', password: 'password1234', roles: ['request', 'create_issues'], ratingCap: 'PG-13' },
    });
    assert.equal(u2.statusCode, 201);

    const aliceLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'password1234' } });
    const aliceCookie = String(aliceLogin.headers['set-cookie']).split(';')[0]!;
    const kidLogin = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'kid', password: 'password1234' } });
    const kidCookie = String(kidLogin.headers['set-cookie']).split(';')[0]!;

    // 1. Calendar subscribe-key does NOT overwrite personal API key & cannot authenticate regular API routes
    const apiKeyRes = await app.inject({ method: 'POST', url: '/api/me/api-key', headers: { cookie: adminCookie } });
    const realApiKey = apiKeyRes.json().apiKey as string;
    const calRes = await app.inject({ method: 'POST', url: '/api/calendar/subscribe-key', headers: { cookie: adminCookie } });
    assert.equal(calRes.statusCode, 200);
    const calFeed = calRes.json().feeds.all as string;
    const calToken = new URL(`http://local${calFeed}`).searchParams.get('key')!;

    assert.equal((await app.inject({ method: 'GET', url: calFeed })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/api/users', headers: { 'x-api-key': calToken } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: '/api/users', headers: { 'x-api-key': realApiKey } })).statusCode, 200);

    // 2. Admin-only GET endpoints reject non-admin members with 403
    for (const path of [
      '/api/backup',
      '/api/settings/backup',
      '/api/webhooks/url',
      '/api/users',
      '/api/settings/auth',
      '/api/settings/playback',
      '/api/media-servers',
      '/api/root-folders',
      '/api/activity',
      '/api/attention',
    ]) {
      const r = await app.inject({ method: 'GET', url: path, headers: { cookie: aliceCookie } });
      assert.equal(r.statusCode, 403, `Expected 403 for member on GET ${path}, got ${r.statusCode}`);
    }
    // 2b. /api/plex/pin/:id is POST-only (blocks GET CSRF) and requires admin + matching PIN cookie
    assert.equal((await app.inject({ method: 'GET', url: '/api/plex/pin/123', headers: { cookie: adminCookie } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/plex/pin/123', headers: { cookie: aliceCookie } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/plex/pin/123', headers: { cookie: adminCookie } })).statusCode, 403);

    // 3. Push subscribe SSRF rejection & VAPID isolation + recursive redaction
    const ssrf1 = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers: { cookie: aliceCookie },
      payload: { subscription: { endpoint: 'http://169.254.169.254/latest/meta-data', keys: { p256dh: 'A'.repeat(32), auth: 'B'.repeat(16) } } },
    });
    assert.equal(ssrf1.statusCode, 400);

    const ssrf2 = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers: { cookie: aliceCookie },
      payload: { subscription: { endpoint: 'https://127.0.0.1/push', keys: { p256dh: 'A'.repeat(32), auth: 'B'.repeat(16) } } },
    });
    assert.equal(ssrf2.statusCode, 400);

    const goodPush = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers: { cookie: aliceCookie },
      payload: { subscription: { endpoint: 'https://1.1.1.1/push/abc', keys: { p256dh: 'P256DH_SECRET_VALUE_123456', auth: 'AUTH_SECRET_VALUE' } } },
    });
    assert.equal(goodPush.statusCode, 201);

    const aliceNotifs = (await app.inject({ method: 'GET', url: '/api/notifications', headers: { cookie: aliceCookie } })).json();
    const serialized = JSON.stringify(aliceNotifs);
    assert.ok(!serialized.includes('privateKey'), 'VAPID privateKey must never appear in user notification channels');
    assert.ok(!serialized.includes('P256DH_SECRET_VALUE_123456'), 'nested p256dh must be redacted');
    assert.ok(!serialized.includes('AUTH_SECRET_VALUE'), 'nested auth must be redacted');

    // 4. Smart-home presets strip webhookToken for non-admin callers
    const presetRes = await app.inject({
      method: 'POST',
      url: '/api/smart-home/presets',
      headers: { cookie: adminCookie },
      payload: { name: 'Living Room', playerIds: ['p1'], volume: 50 },
    });
    assert.equal(presetRes.statusCode, 200);
    const adminPresets = (await app.inject({ method: 'GET', url: '/api/smart-home/presets', headers: { cookie: adminCookie } })).json().presets;
    const memberPresets = (await app.inject({ method: 'GET', url: '/api/smart-home/presets', headers: { cookie: aliceCookie } })).json().presets;
    assert.ok(adminPresets[0].webhookToken);
    assert.equal(memberPresets[0].webhookToken, undefined);

    // 5. Issue comments IDOR blocked
    const { rows: [work] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status) values ('movie', 'Test Film', 2024, now(), 'active') returning id`,
    );
    const iss = await app.inject({
      method: 'POST',
      url: '/api/issues',
      headers: { cookie: aliceCookie },
      payload: { workId: work!.id, kind: 'audio', message: 'No audio' },
    });
    assert.equal(iss.statusCode, 201);
    const issueId = iss.json().id as string;
    assert.equal((await app.inject({ method: 'GET', url: `/api/issues/${issueId}/comments`, headers: { cookie: kidCookie } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: `/api/issues/${issueId}/comments`, headers: { cookie: kidCookie }, payload: { message: 'snooping' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: `/api/issues/${issueId}/comments`, headers: { cookie: aliceCookie }, payload: { message: 'my comment' } })).statusCode, 201);

    // 6. POST /api/works/:id/subtitles/search requires admin
    assert.equal(
      (await app.inject({ method: 'POST', url: `/api/works/${work!.id}/subtitles/search`, headers: { cookie: aliceCookie }, payload: { language: 'en' } })).statusCode,
      403,
    );

    // 7. Muse Jam hides join codes from non-participants & GET does not auto-join
    const jamCreate = await app.inject({
      method: 'POST',
      url: '/api/music/jam',
      headers: { cookie: adminCookie },
      payload: { title: 'Private Jam' },
    });
    assert.equal(jamCreate.statusCode, 201);
    const jamCode = jamCreate.json().code as string;
    const aliceList = (await app.inject({ method: 'GET', url: '/api/music/jam', headers: { cookie: aliceCookie } })).json().sessions;
    assert.equal(aliceList.length, 0, 'non-participant must not see other users Jam join codes');

    const getJam = await app.inject({ method: 'GET', url: `/api/music/jam/${jamCode}`, headers: { cookie: aliceCookie } });
    assert.equal(getJam.statusCode, 200);
    assert.ok(!getJam.json().participants.some((p: { id: string }) => p.id === aliceId), 'GET must not auto-join');

    const postJoin = await app.inject({ method: 'POST', url: `/api/music/jam/${jamCode}/join`, headers: { cookie: aliceCookie }, payload: {} });
    assert.equal(postJoin.statusCode, 200);
    assert.ok(postJoin.json().participants.some((p: { id: string }) => p.id === aliceId), 'POST /join adds participant');

    // 8. Capped user GET /api/household/activity succeeds without SQL error and filters R-rated titles
    const { rows: [rMovie] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status) values ('movie', 'Restricted Film', 2024, now(), 'active') returning id`,
    );
    await db.query(`insert into external_id (work_id, provider, namespace, value, status) values ($1, 'tmdb', 'movie', '999901', 'current')`, [rMovie!.id]);
    await db.query(
      `insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '999901', $1::jsonb)`,
      [JSON.stringify({ id: 999901, release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'R' }] }] } })],
    );
    await db.query(`insert into user_rating (user_id, work_id, rating) values ($1, $2, 9)`, [aliceId, rMovie!.id]);

    const kidFeed = await app.inject({ method: 'GET', url: '/api/household/activity', headers: { cookie: kidCookie } });
    assert.equal(kidFeed.statusCode, 200);
    assert.ok(!kidFeed.json().items.some((i: { title: string }) => i.title === 'Restricted Film'), 'R-rated title hidden from PG-13 profile');

    // 9. OpenSubsonic private playlist IDOR blocked
    const { rows: [privPl] } = await db.query<{ id: string }>(
      `insert into music_playlist (owner_id, title, is_shared, collaborative) values ($1, 'Alice Secret', false, true) returning id`,
      [aliceId],
    );
    const kidPl = await app.inject({
      method: 'GET',
      url: `/rest/getPlaylist.view?u=kid&p=password1234&v=1.16.1&c=test&f=json&id=${privPl!.id}`,
    });
    assert.equal(kidPl.json()['subsonic-response'].status, 'failed');

    // Verify password hash helper still imported cleanly
    assert.ok(hashToken('x').length === 64);

    await app.close();
  } finally {
    await drop();
  }
});
