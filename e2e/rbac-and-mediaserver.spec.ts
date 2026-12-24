import { createRequire } from 'node:module';
import { expect, test, type Page } from '@playwright/test';
import { hashPassword } from '../apps/server/src/auth.ts';
import { seal } from '../apps/server/src/secrets.ts';

test.describe.configure({ mode: 'serial' });

const adminUser = 'e2e_rbac_admin';
const adminPass = `e2e-admin-${crypto.randomUUID()}`;
const memberUser = 'e2e_rbac_member';
const memberPass = `e2e-member-${crypto.randomUUID()}`;
const kidUser = 'e2e_rbac_kid';
const kidPass = `e2e-kid-${crypto.randomUUID()}`;

let adminId = '';
let memberId = '';
let pgWorkId = '';
let rWorkId = '';
let matchedWorkId = '';

const pgMod = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');

async function withDb<T>(fn: (db: import('pg').Client) => Promise<T>): Promise<T> {
  const db = new pgMod.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

async function login(page: Page, username: string, password: string) {
  const res = await page.request.post('/api/auth/login', { data: { username, password } });
  expect(res.ok(), `login failed for ${username}: ${res.status()}`).toBeTruthy();
}

/** Navigates with a fresh document load (clearing cached AuthGate state) and dismisses Direct Play onboarding if /api/me/onboarding requests it. */
async function freshGotoAndDismissOnboarding(page: Page, path: string) {
  await page.goto('about:blank');
  const onboardPromise = page.waitForResponse((r) => r.url().endsWith('/api/me/onboarding') && r.request().method() === 'GET').catch(() => null);
  await page.goto(path);
  const onboardRes = await onboardPromise;
  const onboardJson = onboardRes?.ok() ? ((await onboardRes.json().catch(() => null)) as { needed?: boolean } | null) : null;
  if (onboardJson?.needed) {
    const dialog = page.locator('dialog.onboard-dialog[open]');
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole('button', { name: 'Got it, start watching' }).click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  }
}

test.beforeAll(async () => {
  await withDb(async (db) => {
    const [adminHash, memberHash, kidHash] = await Promise.all([
      hashPassword(adminPass),
      hashPassword(memberPass),
      hashPassword(kidPass),
    ]);
    const a = await db.query<{ id: string }>(
      `insert into app_user (username, email, password_hash, roles)
       values ($1, 'admin@e2e.local', $2, array['admin'])
       on conflict (username) do update set password_hash = excluded.password_hash, roles = array['admin']
       returning id`,
      [adminUser, adminHash],
    );
    adminId = a.rows[0]!.id;

    const m = await db.query<{ id: string }>(
      `insert into app_user (username, email, password_hash, roles)
       values ($1, 'member@e2e.local', $2, array['request', 'create_issues'])
       on conflict (username) do update set password_hash = excluded.password_hash, roles = array['request', 'create_issues']
       returning id`,
      [memberUser, memberHash],
    );
    memberId = m.rows[0]!.id;

    await db.query(
      `insert into app_user (username, email, password_hash, roles, rating_cap)
       values ($1, 'kid@e2e.local', $2, array['request'], 'PG-13')
       on conflict (username) do update set password_hash = excluded.password_hash, roles = array['request'], rating_cap = 'PG-13'`,
      [kidUser, kidHash],
    );

    // Seed two movies with US certifications (PG and R) via source_record + external_id for rating-cap checks.
    const pgWork = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, tags)
       values ('movie', 'Family Adventure E2E', 2023, now(), array['family-night', 'award-winner'])
       returning id`,
    );
    pgWorkId = pgWork.rows[0]!.id;
    matchedWorkId = pgWorkId;

    const rWork = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at)
       values ('movie', 'Midnight Slasher E2E', 2024, now())
       returning id`,
    );
    rWorkId = rWork.rows[0]!.id;

    await db.query(
      `insert into external_id (work_id, provider, namespace, value, status)
       values ($1, 'tmdb', 'movie', '991001', 'current'), ($2, 'tmdb', 'movie', '991002', 'current')
       on conflict do nothing`,
      [pgWorkId, rWorkId],
    );
    await db.query(
      `insert into source_record (provider, namespace, value, payload)
       values
         ('tmdb', 'movie', '991001', '{"release_dates":{"results":[{"iso_3166_1":"US","release_dates":[{"certification":"PG"}]}]}}'::jsonb),
         ('tmdb', 'movie', '991002', '{"release_dates":{"results":[{"iso_3166_1":"US","release_dates":[{"certification":"R"}]}]}}'::jsonb)
       on conflict do nothing`,
    );

    // Seed active grabs with internal release/error/verdict metadata to verify non-admin redaction & kid rating-cap filtering.
    await db.query(
      `insert into grab (work_id, status, release, verdict, error, grabbed_at)
       values
         ($1, 'downloading', '{"guid":"g-pg","title":"Family.Adventure.2023.1080p-SECRET","downloadUrl":"http://x","protocol":"torrent","categories":[2000],"indexer":"PrivateTracker"}'::jsonb, 'Best 1080p match', null, now()),
         ($2, 'failed', '{"guid":"g-r","title":"Midnight.Slasher.2024.REMUX-SECRET","downloadUrl":"http://y","protocol":"torrent","categories":[2000],"indexer":"PrivateTracker"}'::jsonb, '4K Remux', 'Tracker passkey=topsecret failed', now())`,
      [pgWorkId, rWorkId],
    );

    // Seed household ratings for both works so Household Activity includes both a PG and an R title.
    await db.query(
      `insert into user_rating (user_id, work_id, rating, rated_at)
       values ($1, $2, 9, now()), ($1, $3, 8, now())
       on conflict do nothing`,
      [adminId, pgWorkId, rWorkId],
    );
  });
});

test('Multi-user RBAC & non-admin flows: Settings, Music, Queue redaction, Calendar .ics, Smart Home, and PG-13 rating cap', async ({ page }) => {
  const pageErrors: string[] = [];
  const forbiddenResponses: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('response', (res) => {
    if (res.status() === 403 && res.url().includes('/api/')) forbiddenResponses.push(res.url());
  });

  // 1. Admin creates a Smart Home preset with a webhookToken
  await login(page, adminUser, adminPass);
  const presetCreate = await page.request.post('/api/smart-home/presets', {
    data: { name: 'Living Room Chill', playerIds: [], sourceKind: 'resume', volume: 40 },
  });
  expect(presetCreate.ok(), `preset create failed: ${presetCreate.status()}`).toBeTruthy();
  const adminPresets = (await (await page.request.get('/api/smart-home/presets')).json()) as {
    presets: { name: string; webhookToken?: string | null }[];
  };
  const createdPreset = adminPresets.presets.find((p) => p.name === 'Living Room Chill');
  expect(createdPreset?.webhookToken).toBeTruthy();

  // 2. Switch to standard non-admin member
  await login(page, memberUser, memberPass);
  forbiddenResponses.length = 0;

  // Settings defaults cleanly to Your account with zero 403 errors after its data requests complete
  const loginsDone = page.waitForResponse((r) => r.url().endsWith('/api/me/logins'));
  await freshGotoAndDismissOnboarding(page, '/#/settings');
  await loginsDone;
  await expect(page.getByRole('heading', { name: 'Your account' })).toBeVisible({ timeout: 15_000 });
  expect(forbiddenResponses).toEqual([]);

  // Music Health & Mobile renders cleanly for non-admins, hiding admin-only Remote Access & Alexa cards
  await page.goto('/#/music');
  await expect(page.getByRole('navigation', { name: 'Music sections' })).toBeVisible({ timeout: 15_000 });
  const mobileDevicesDone = page.waitForResponse((r) => r.url().includes('/api/music/mobile/devices'));
  const subsonicCredsDone = page.waitForResponse((r) => r.url().includes('/api/me/subsonic-credentials'));
  await page.getByRole('button', { name: 'Health and Mobile' }).click();
  await Promise.all([mobileDevicesDone, subsonicCredsDone]);
  await expect(page.getByText(/Mobile Music Apps/i)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/Remote Access \(WAN \/ Cellular\)/i)).toHaveCount(0);
  await expect(page.getByText(/Amazon Alexa \(Echo AudioPlayer\)/i)).toHaveCount(0);
  expect(forbiddenResponses).toEqual([]);

  // Downloads page renders cleanly without admin-only 403s, and both /api/downloads/overview and /api/queue scrub internal fields
  const overviewDone = page.waitForResponse((r) => r.url().endsWith('/api/downloads/overview'));
  await page.goto('/#/downloads');
  await overviewDone;
  await expect(page.getByText('Family Adventure E2E').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Midnight Slasher E2E').first()).toBeVisible({ timeout: 15_000 });
  const downloadsText = (await page.locator('main').textContent()) ?? '';
  expect(downloadsText).not.toContain('topsecret');
  expect(downloadsText).not.toContain('SECRET');
  expect(forbiddenResponses).toEqual([]);

  const memberQueue = (await (await page.request.get('/api/queue')).json()) as {
    title: string;
    release: string | null;
    error: string | null;
    verdict: string | null;
    client: string | null;
  }[];
  for (const title of ['Family Adventure E2E', 'Midnight Slasher E2E']) {
    const grab = memberQueue.find((q) => q.title === title);
    expect(grab, `expected queue item ${title}`).toBeTruthy();
    expect(grab?.release).toBeNull();
    expect(grab?.error).toBeNull();
    expect(grab?.verdict).toBeNull();
    expect(grab?.client).toBeNull();
  }

  // Smart Home presets hide webhookToken from non-admins
  const memberPresets = (await (await page.request.get('/api/smart-home/presets')).json()) as {
    presets: { name: string; webhookToken?: string | null }[];
  };
  const memberPreset = memberPresets.presets.find((p) => p.name === 'Living Room Chill');
  expect(memberPreset).toBeTruthy();
  expect(memberPreset?.webhookToken ?? null).toBeNull();

  // Dedicated .ics calendar subscription key preserves personal X-Api-Key
  const keyRes = await page.request.post('/api/me/api-key');
  expect(keyRes.ok()).toBeTruthy();
  const { apiKey } = (await keyRes.json()) as { apiKey: string };
  expect(apiKey).toBeTruthy();

  const calRes = await page.request.post('/api/calendar/subscribe-key');
  expect(calRes.ok()).toBeTruthy();
  const { feeds } = (await calRes.json()) as { feeds: { all: string } };
  const ics = await fetch(`http://127.0.0.1:4100${feeds.all}`);
  expect(ics.ok).toBe(true);
  expect(await ics.text()).toContain('BEGIN:VCALENDAR');

  // Verify X-Api-Key authenticates independently without any session cookie
  const apiKeyCheck = await fetch('http://127.0.0.1:4100/api/me', { headers: { 'X-Api-Key': apiKey } });
  expect(apiKeyCheck.ok).toBe(true);
  expect(((await apiKeyCheck.json()) as { username: string }).username).toBe(memberUser);

  // Confirm no unexpected 403s accumulated across any UI screen before running intentional 403 checks
  expect(forbiddenResponses).toEqual([]);

  // Admin-only GET routes hardened in MUSE-5, MUSE-23 & Music Remote/Alexa return 403 for non-admins
  for (const adminPath of [
    '/api/settings/media',
    '/api/settings/config/media',
    '/api/search/bulk',
    '/api/queue/pending',
    '/api/music/remote/status',
    '/api/music/alexa/config',
  ]) {
    const res = await page.request.get(adminPath);
    expect(res.status(), `expected 403 on ${adminPath}`).toBe(403);
  }

  // 3. Switch to PG-13 kid user: rating cap enforced across Library, Household Activity, and Queue
  await login(page, kidUser, kidPass);

  const kidLib = (await (await page.request.get('/api/library')).json()) as { title: string }[];
  expect(kidLib.some((w) => w.title === 'Family Adventure E2E')).toBe(true);
  expect(kidLib.some((w) => w.title === 'Midnight Slasher E2E')).toBe(false);

  const kidActivity = (await (await page.request.get('/api/household/activity')).json()) as { items: { title: string }[] };
  expect(kidActivity.items.some((i) => i.title === 'Family Adventure E2E')).toBe(true);
  expect(kidActivity.items.some((i) => i.title === 'Midnight Slasher E2E')).toBe(false);

  const kidQueue = (await (await page.request.get('/api/queue')).json()) as { title: string; release: string | null }[];
  expect(kidQueue.some((q) => q.title === 'Family Adventure E2E')).toBe(true);
  expect(kidQueue.some((q) => q.title === 'Midnight Slasher E2E')).toBe(false);
  expect(kidQueue.find((q) => q.title === 'Family Adventure E2E')?.release).toBeNull();

  expect(pageErrors).toEqual([]);
});

test('Profiles and devices: a member adds a profile with a PIN, switches to it and back, and sees this device', async ({ page }) => {
  const pin = String(1000 + Math.floor(Math.random() * 9000));
  const kid = `E2E Kid ${crypto.randomUUID().slice(0, 6)}`;
  const me = async () => ((await (await page.request.get('/api/me')).json()) as { username: string }).username;
  try {
    await login(page, memberUser, memberPass);
    await freshGotoAndDismissOnboarding(page, '/#/settings?s=profiles');
    await page.getByRole('button', { name: 'Add a profile' }).click();
    await page.getByLabel('Name', { exact: true }).fill(kid);
    await page.getByPlaceholder('4 to 8 digits').fill(pin);
    await page.getByRole('button', { name: 'Add profile' }).click();

    // The picker appears once there is someone to switch to; a profile with a PIN asks for it, and a wrong one is refused.
    await page.locator('.profile-tile', { hasText: kid }).click();
    await page.getByLabel(`PIN for ${kid}`).fill(pin === '0000' ? '1111' : '0000');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByLabel(`PIN for ${kid}`)).toHaveValue('', { timeout: 10_000 });
    expect(await me()).toBe(memberUser);
    await page.getByLabel(`PIN for ${kid}`).fill(pin);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect.poll(me, { timeout: 15_000 }).toBe(kid);
    await page.waitForLoadState('load');

    // The profile sees its own device, and cannot manage profiles.
    await freshGotoAndDismissOnboarding(page, '/#/settings?s=devices');
    await expect(page.getByText('This device')).toBeVisible({ timeout: 15_000 });
    await freshGotoAndDismissOnboarding(page, '/#/settings?s=profiles');
    await expect(page.locator('.profile-tile', { hasText: kid })).toContainText('In use', { timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Add a profile' })).toHaveCount(0);

    // Going back to the account's own profile takes the account password.
    await page.locator('.profile-tile', { hasText: memberUser }).click();
    await page.getByLabel(/Account password/).fill(memberPass);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect.poll(me, { timeout: 15_000 }).toBe(memberUser);
  } finally {
    // Whatever happened above, the profile made here does not outlive the test.
    await withDb((db) => db.query(`delete from app_user where username = $1 and parent_id is not null`, [kid]));
  }
});

test('Media Server Phases 1–4: Jellyfin Quick Connect, Favorites sync UI, Plex Fix Match, Labels, Multi-Server Sharing & Webhooks', async ({ page }) => {
  const pageErrors: string[] = [];
  const forbiddenResponses: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('response', (res) => {
    if (res.status() === 403 && res.url().includes('/api/')) forbiddenResponses.push(res.url());
  });

  // Reset mock server ops state so retries start clean
  expect((await fetch('http://127.0.0.1:4200/reset-ops', { method: 'POST' })).ok).toBe(true);

  await login(page, adminUser, adminPass);

  // 1. Connect Mock Plex #1 (with machineId), Mock Plex #2 (multi-server sharing), and Mock Jellyfin
  const plex1Res = await page.request.post('/api/media-servers', {
    data: { kind: 'plex', name: 'Mock Plex Primary', settings: { url: 'http://127.0.0.1:4200/plex', token: 'e2e', machineId: 'e2e' } },
  });
  expect(plex1Res.status()).toBe(201);
  const plex1 = (await plex1Res.json()) as { id: string };

  const plex2Res = await page.request.post('/api/media-servers', {
    data: { kind: 'plex', name: 'Mock Plex Kids', settings: { url: 'http://127.0.0.1:4200/plex2', token: 'e2e', machineId: 'e2e-2' } },
  });
  expect(plex2Res.status()).toBe(201);
  const plex2 = (await plex2Res.json()) as { id: string };

  const jfRes = await page.request.post('/api/media-servers', {
    data: { kind: 'jellyfin', name: 'Mock Jellyfin', settings: { url: 'http://127.0.0.1:4200/jellyfin', apiKey: 'jf-admin-key' } },
  });
  expect(jfRes.status()).toBe(201);

  // Seed owner plex.tv token, publicUrl, and a matched Plex media_item (seen_at in future so background media-sync cannot prune it)
  await withDb(async (db) => {
    await db.query(
      `insert into setting (key, value) values
         ('plex.token', to_jsonb($1::text)),
         ('publicUrl', to_jsonb('https://muse.e2e.local'::text))
       on conflict (key) do update set value = excluded.value`,
      [seal('owner-plex-tv-token')],
    );
    await db.query(
      `insert into media_item (server_id, work_id, section_key, type, key, title, year, seen_at)
       values ($1, $2, '1', 'movie', '9001', 'Family Adventure E2E', 2023, now() + interval '1 hour')
       on conflict (server_id, key) do update set work_id = excluded.work_id, seen_at = excluded.seen_at`,
      [plex1.id, matchedWorkId],
    );
  });

  // 2. Plex Fix Match: search candidates & apply chosen GUID
  const matchesRes = await page.request.get(`/api/media-servers/${plex1.id}/items/9001/matches?title=Quiet%20Harbour&year=2003`);
  expect(matchesRes.ok()).toBeTruthy();
  const { candidates } = (await matchesRes.json()) as { candidates: { guid: string; name: string }[] };
  expect(candidates.length).toBeGreaterThan(0);

  const fixRes = await page.request.post(`/api/media-servers/${plex1.id}/items/9001/fix-match`, {
    data: { guid: candidates[0]!.guid, name: candidates[0]!.name },
  });
  expect(fixRes.ok()).toBeTruthy();

  // 3. Plex Labels sync: push work tags onto matched Plex item (replaces 'old-label')
  const labelsRes = await page.request.post(`/api/works/${matchedWorkId}/plex-labels`, {
    data: { serverId: plex1.id },
  });
  expect(labelsRes.ok(), `plex-labels failed: ${labelsRes.status()} ${await labelsRes.text()}`).toBeTruthy();
  const labelsBody = (await labelsRes.json()) as { ok: boolean; labels: string[]; updated: string[] };
  expect(labelsBody.ok).toBe(true);
  expect(labelsBody.labels).toEqual(['family-night', 'award-winner']);

  // 4. Multi-Server Sharing & granular sharingSettings (on Plex server #2)
  const shareRead = await page.request.get(`/api/plex/sharing?serverId=${plex2.id}`);
  expect(shareRead.ok(), `plex/sharing failed: ${shareRead.status()} ${await shareRead.text()}`).toBeTruthy();
  const shareJson = (await shareRead.json()) as { available: boolean; serverId: string; servers: { id: string; name: string }[]; libraries: { key: string; title: string }[] };
  expect(shareJson.available).toBe(true);
  expect(shareJson.serverId).toBe(plex2.id);
  expect(shareJson.servers.length).toBeGreaterThanOrEqual(2);
  expect(shareJson.libraries.some((l) => l.title === 'Kids Movies')).toBe(true);

  const sharePut = await page.request.put(`/api/users/${memberId}/plex-libraries`, {
    data: {
      serverId: plex2.id,
      libraries: ['1'],
      sharingSettings: { allowSync: true, filterMovies: 'label=family-night' },
    },
  });
  expect(sharePut.ok(), `plex-libraries PUT failed: ${sharePut.status()} ${await sharePut.text()}`).toBeTruthy();

  // 5. One-Click Webhook Registration (preserves existing third-party webhook)
  const whRes = await page.request.post('/api/plex/webhooks/register', { data: {} });
  expect(whRes.ok(), `webhooks/register failed: ${whRes.status()} ${await whRes.text()}`).toBeTruthy();
  const whBody = (await whRes.json()) as { ok: boolean; origin: string; totalWebhooks: number };
  expect(whBody.ok).toBe(true);
  expect(whBody.origin).toBe('https://muse.e2e.local');
  expect(whBody.totalWebhooks).toBe(2);

  // Verify Settings → People loads real user & sharing data cleanly
  const usersDone = page.waitForResponse((r) => r.url().endsWith('/api/users'));
  await freshGotoAndDismissOnboarding(page, '/#/settings?s=people');
  await usersDone;
  await expect(page.getByRole('heading', { name: 'People', exact: true, level: 2 })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#people').getByText(memberUser)).toBeVisible({ timeout: 15_000 });

  // Verify mock Plex & plex.tv received all Phase 1–4 outbound calls faithfully
  const opsState = (await (await fetch('http://127.0.0.1:4200/plex-ops-state')).json()) as {
    fixMatches: { key: string; guid: string }[];
    labelUpdates: { id: string; labels: string[]; removed: string[] }[];
    webhooks: string[];
    sharingSettingsCalls: { target: string; settings: Record<string, string> }[];
  };
  expect(opsState.fixMatches.some((m) => m.key === '9001' && m.guid === candidates[0]!.guid)).toBe(true);
  expect(
    opsState.labelUpdates.some(
      (u) => u.id === '9001' && u.labels.includes('family-night') && u.labels.includes('award-winner') && u.removed.includes('old-label'),
    ),
  ).toBe(true);
  expect(opsState.webhooks).toContain('https://thirdparty.example/hook');
  expect(opsState.webhooks.some((w) => w.startsWith('https://muse.e2e.local/api/webhooks/media?secret='))).toBe(true);
  expect(opsState.sharingSettingsCalls.some((c) => c.target === 'e2e-2' && c.settings.allowSync === '1' && c.settings.filterMovies === 'label=family-night')).toBe(true);

  // 6. Jellyfin Quick Connect passwordless sign-in flow (pending -> approved -> signed in)
  await page.request.post('/api/auth/logout');
  const qcStatus = (await (await page.request.get('/api/auth/jellyfin/quick-connect')).json()) as { enabled: boolean; serverName?: string };
  expect(qcStatus.enabled).toBe(true);
  expect(qcStatus.serverName).toBe('Mock Jellyfin');

  const qcStart = await page.request.post('/api/auth/jellyfin/quick-connect');
  expect(qcStart.ok()).toBeTruthy();
  const { secret, code } = (await qcStart.json()) as { secret: string; code: string };
  expect(code).toBe('482910');

  const qcPending = (await (await page.request.post('/api/auth/jellyfin/quick-connect/check', { data: { secret } })).json()) as { done: boolean };
  expect(qcPending.done).toBe(false);

  // Approve code on mock Jellyfin and complete sign-in
  expect((await fetch('http://127.0.0.1:4200/jellyfin-qc-approve', { method: 'POST' })).ok).toBe(true);
  const qcDone = await page.request.post('/api/auth/jellyfin/quick-connect/check', { data: { secret } });
  expect(qcDone.ok(), `quick-connect check failed: ${qcDone.status()} ${await qcDone.text()}`).toBeTruthy();
  expect(((await qcDone.json()) as { done: boolean }).done).toBe(true);

  const meAfterQc = (await (await page.request.get('/api/me')).json()) as { username: string };
  expect(meAfterQc.username).toBe('jf_quick_user');

  // 7. Jellyfin Favorites & Ratings sync toggle in Settings → Your account UI (fresh document load so AuthGate reflects jf_quick_user with zero 403s)
  forbiddenResponses.length = 0;
  await freshGotoAndDismissOnboarding(page, '/#/settings?s=account');
  await expect(page.getByText('jf_quick_user')).toBeVisible({ timeout: 15_000 });
  const favToggle = page.getByLabel(/Bring my ratings and favorites from Jellyfin\/Emby into Muse 360/i);
  await expect(favToggle).toBeVisible({ timeout: 15_000 });
  await expect(favToggle).not.toBeChecked();
  const putDone = page.waitForResponse((r) => r.url().endsWith('/api/me/plex-ratings') && r.request().method() === 'PUT');
  await favToggle.click();
  expect((await putDone).ok()).toBeTruthy();
  await expect(favToggle).toBeChecked({ timeout: 10_000 });

  await page.reload();
  await expect(page.getByLabel(/Bring my ratings and favorites from Jellyfin\/Emby into Muse 360/i)).toBeChecked({ timeout: 15_000 });
  const ratingsPref = (await (await page.request.get('/api/me/plex-ratings')).json()) as { in: boolean; jellyfin?: boolean };
  expect(ratingsPref.in).toBe(true);
  expect(ratingsPref.jellyfin).toBe(true);

  expect(forbiddenResponses).toEqual([]);
  expect(pageErrors).toEqual([]);
});
