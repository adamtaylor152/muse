import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../src/app.ts';
import { testDb } from './db.ts';

test('Track 3: Franchise request-missing, Storage Autopilot, Household Webhooks, and .ics calendar subscription', async () => {
  const { db, drop } = await testDb('track3_collections_reclaim_notify');
  const webhookCalls: { url: string; body: string }[] = [];
  try {
    const app = buildApp({
      db,
      fetch: async (url, init) => {
        webhookCalls.push({ url: String(url), body: String(init?.body ?? '') });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'password1234' } });
    assert.equal(setup.statusCode, 201);
    const cookie = String(setup.headers['set-cookie']).split(';')[0]!;

    // 1. Configure & test Household Webhooks (Discord + Telegram + ntfy)
    const saveNotify = await app.inject({
      method: 'PUT',
      url: '/api/settings/household-notifications',
      headers: { cookie },
      payload: {
        enabled: true,
        discord: { enabled: true, webhookUrl: 'https://discord.example.test/hook' },
        telegram: { enabled: true, botToken: 'tg-tok', chatId: '12345' },
        ntfy: { enabled: true, url: 'https://ntfy.example.test', topic: 'muse-home' },
      },
    });
    assert.equal(saveNotify.statusCode, 200);

    const testNotify = await app.inject({ method: 'POST', url: '/api/settings/household-notifications/test', headers: { cookie } });
    assert.equal(testNotify.statusCode, 200);
    assert.deepEqual(testNotify.json().sent.sort(), ['discord', 'ntfy', 'telegram']);
    assert.equal(webhookCalls.length, 3);

    // 2. Franchise "Complete the Set" request-missing (dedupes open requests)
    const reqMissing = await app.inject({
      method: 'POST',
      url: '/api/franchises/726871/request-missing',
      headers: { cookie },
      payload: {
        parts: [
          { tmdbId: 438631, title: 'Dune', year: 2021 },
          { tmdbId: 693134, title: 'Dune: Part Two', year: 2024 },
        ],
      },
    });
    assert.equal(reqMissing.statusCode, 200);
    assert.equal(reqMissing.json().requested, 2);

    // Second call skips already-open requests
    const reqAgain = await app.inject({
      method: 'POST',
      url: '/api/franchises/726871/request-missing',
      headers: { cookie },
      payload: { parts: [{ tmdbId: 438631, title: 'Dune', year: 2021 }] },
    });
    assert.equal(reqAgain.json().requested, 0);
    assert.equal(reqAgain.json().skipped, 1);

    // 3. Storage Reclaim Autopilot config & dry-run preview
    const saveAp = await app.inject({
      method: 'PUT',
      url: '/api/storage/autopilot',
      headers: { cookie },
      payload: { enabled: true, dryRunOnly: true, minAgeDays: 90, targetGb: 25, downgrade4kTo1080p: true },
    });
    assert.equal(saveAp.statusCode, 200);
    assert.equal(saveAp.json().minAgeDays, 90);

    const runAp = await app.inject({
      method: 'POST',
      url: '/api/storage/autopilot/run',
      headers: { cookie },
      payload: { dryRun: true },
    });
    assert.equal(runAp.statusCode, 200);
    assert.equal(runAp.json().dryRun, true);
    assert.equal(typeof runAp.json().reclaimableBytes, 'number');

    // 4. Personal subscribable .ics calendar feed key + live .ics endpoint verification
    const calKey = await app.inject({ method: 'POST', url: '/api/calendar/subscribe-key', headers: { cookie } });
    assert.equal(calKey.statusCode, 200);
    const feedUrl = calKey.json().feeds.all as string;
    assert.match(feedUrl, /^\/api\/calendar\.ics\?key=muse_cal_/);

    const ics = await app.inject({ method: 'GET', url: feedUrl });
    assert.equal(ics.statusCode, 200);
    assert.match(ics.body, /BEGIN:VCALENDAR/);
    assert.match(ics.body, /END:VCALENDAR/);

    await app.close();
  } finally {
    await drop();
  }
});
