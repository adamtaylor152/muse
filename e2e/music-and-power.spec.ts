import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { expect, test, type Page } from '@playwright/test';
import { hashPassword } from '../apps/server/src/auth.ts';

test.describe.configure({ mode: 'serial' });

const e2eUser = 'e2e_power_admin';
const e2ePass = `e2e-power-${crypto.randomUUID()}`;

test.beforeAll(async () => {
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  const pwHash = await hashPassword(e2ePass);
  await db.query(
    `insert into app_user (username, password_hash, roles)
     values ($1, $2, array['admin'])
     on conflict (username) do update set password_hash = excluded.password_hash, roles = array['admin']`,
    [e2eUser, pwHash],
  );
  await db.end();
});

async function signInAsPowerAdmin(page: Page) {
  const res = await page.request.post('/api/auth/login', {
    data: { username: e2eUser, password: e2ePass },
  });
  expect(res.ok(), `login failed with ${res.status()}`).toBeTruthy();
}

test('Music Studio, OpenSubsonic API, Daily Mixes & Multi-Room Players work end-to-end', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await signInAsPowerAdmin(page);

  // 1. OpenSubsonic per-user app password + JSON & XML salted MD5 ping
  const credRes = await page.request.post('/api/me/subsonic-credentials', { data: {} });
  expect(credRes.ok()).toBeTruthy();
  const { username, password } = (await credRes.json()) as { username: string; password: string };
  const salt = 'e2esalt';
  const token = createHash('md5').update(`${password}${salt}`).digest('hex');

  const jsonPing = await page.request.get(`/rest/ping.view?u=${encodeURIComponent(username)}&t=${token}&s=${salt}&v=1.16.1&c=Playwright&f=json`);
  expect(jsonPing.ok()).toBeTruthy();
  const jsonBody = await jsonPing.json();
  expect(jsonBody['subsonic-response'].status).toBe('ok');
  expect(jsonBody['subsonic-response'].openSubsonic).toBe(true);

  const xmlPing = await page.request.get(`/rest/ping.view?u=${encodeURIComponent(username)}&t=${token}&s=${salt}&v=1.16.1&c=Playwright&f=xml`);
  expect(xmlPing.ok()).toBeTruthy();
  expect(await xmlPing.text()).toContain('status="ok"');

  // 2. Daily Mixes & Multi-Room Players API respond cleanly
  const mixes = await page.request.get('/api/music/daily-mixes');
  expect(mixes.ok()).toBeTruthy();
  expect(Array.isArray((await mixes.json()).mixes)).toBeTruthy();

  const players = await page.request.get('/api/music/players');
  expect(players.ok()).toBeTruthy();

  // 3. Music Studio 3-column UI loads cleanly with zero uncaught errors & switches studio tabs
  await page.goto('/#/music');
  await expect(page.getByRole('navigation', { name: 'Music sections' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('complementary', { name: 'Now playing studio panel' })).toBeVisible();
  await page.getByRole('button', { name: 'Health and Mobile' }).click();
  await expect(page.getByText(/Mobile Music Apps/i)).toBeVisible({ timeout: 10_000 });
  expect(pageErrors).toEqual([]);
});

test('Movies & TV Power Upgrades (Request Rules, Storage Autopilot, .ics Calendar) & Settings UI work end-to-end', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await signInAsPowerAdmin(page);

  // 1. Request Rules dry-run evaluator
  const evalRes = await page.request.post('/api/requests/evaluate-rule', {
    data: { rating: 8.1, year: 2024, genres: ['Sci-Fi'], is4k: false },
  });
  expect(evalRes.ok()).toBeTruthy();
  const evalJson = await evalRes.json();
  expect(['auto_approve', 'manual_review', 'over_budget']).toContain(evalJson.decision);

  // 2. Storage Autopilot dry-run preview
  const apRes = await page.request.post('/api/storage/autopilot/run', { data: { dryRun: true } });
  expect(apRes.ok()).toBeTruthy();
  const apJson = await apRes.json();
  expect(apJson.dryRun).toBe(true);
  expect(typeof apJson.reclaimableBytes).toBe('number');

  // 3. Subscribable .ics release calendar feed
  const calKeyRes = await page.request.post('/api/calendar/subscribe-key');
  expect(calKeyRes.ok()).toBeTruthy();
  const { feeds } = (await calKeyRes.json()) as { feeds: { all: string } };
  const icsRes = await page.request.get(feeds.all);
  expect(icsRes.ok()).toBeTruthy();
  const icsText = await icsRes.text();
  expect(icsText).toContain('BEGIN:VCALENDAR');
  expect(icsText).toContain('END:VCALENDAR');

  // 4. Requests & Settings UI render cleanly with zero uncaught page errors
  await page.goto('/#/requests');
  await expect(page.getByRole('heading', { name: /Requests/i }).first()).toBeVisible({ timeout: 15_000 });
  await page.goto('/#/settings');
  await expect(page.getByRole('heading', { name: /Settings/i }).first()).toBeVisible({ timeout: 15_000 });
  expect(pageErrors).toEqual([]);
});
