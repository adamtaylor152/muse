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
  await page.getByRole('button', { name: 'Mobile apps' }).click();
  await expect(page.getByText(/Mobile Music Apps/i)).toBeVisible({ timeout: 10_000 });
  expect(pageErrors).toEqual([]);
});

test.describe('an album page', () => {
  // The offline service worker would fetch the page's details itself, past the stand-in below.
  test.use({ serviceWorkers: 'block' });

  test('plays music and holds no searches or download rules; its files have a page of their own', async ({ page }) => {
    const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
    const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
    await db.connect();
    const mbid = '11111111-2222-4333-8444-555555555555';
    const { rows: [album] } = await db.query(`insert into work (kind, title, year, added_at) values ('album', 'Tin Lanterns', 2019, now()) returning id`);
    await db.query(`insert into external_id (work_id, provider, namespace, value, status) values ($1, 'musicbrainz', 'release-group', $2, 'current')`, [album.id, mbid]);
    await db.end();
    // The page's details come from MusicBrainz, which a test must not depend on.
    await page.route(`**/api/music/album/${mbid}`, (route) => route.fulfill({ json: {
      mbid, title: 'Tin Lanterns', artistName: 'The Example Band', artistMbid: null, year: 2019, releaseDate: null, primaryType: 'Album', secondaryTypes: [],
      disambiguation: '', genres: [], rating: null, ratingVotes: 0, coverUrl: '', overview: null, links: [], edition: null, moreByArtist: [], similarArtists: [],
      tracks: [{ track: 1, disc: 1, monitored: true, hasFile: true, title: 'First Light', lengthMs: 180_000, recordingMbid: null, fileId: '22222222-2222-4222-8222-222222222222' }],
      library: { workId: album.id, artistWorkId: null, status: 'available', monitored: true, sizeOnDisk: 1, audioFormat: 'FLAC', audioQuality: null, tracks: { have: 1, total: 1 }, tags: [], play: [] },
    } }));

    await signInAsPowerAdmin(page);
    await page.goto(`/#/music/album/${mbid}`);
    await expect(page.getByRole('heading', { name: 'Tin Lanterns', level: 1 })).toBeVisible();
    const main = page.getByRole('main');
    await expect(main.getByRole('button', { name: /search|acquire|download|upgrade/i })).toHaveCount(0);
    await expect(main.getByText('Download new releases')).toHaveCount(0);
    await expect(main.getByRole('checkbox', { name: /^Monitor/ })).toHaveCount(0);

    await main.getByRole('link', { name: 'Manage files' }).click();
    await expect(page.getByRole('button', { name: 'Search now' })).toBeVisible();
    expect(page.url()).toContain(`/work/${album.id}/files`);
    await expect(page.getByRole('main').getByRole('button', { name: /^(play|preview)/i })).toHaveCount(0);
  });

  test('the Studio links to Manage music for adding, imports and health, and holds none of them', async ({ page }) => {
    await signInAsPowerAdmin(page);
    for (const tab of ['home', 'liked', 'albums', 'lists', 'mobile']) {
      await page.goto(`/#/music?tab=${tab}`);
      const main = page.getByRole('main');
      await expect(main.getByRole('link', { name: 'Manage music' }).first()).toBeVisible();
      await expect(main.getByRole('button', { name: /add music|import|mass edit|acquire|upgrade|search missing/i })).toHaveCount(0);
    }
    await page.getByRole('main').getByRole('link', { name: 'Manage music' }).first().click();
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Manage music', level: 1 })).toBeVisible();
    for (const [tab, holds] of [['Add music', 'Find'], ['Edit in bulk', 'Mass edit']] as const) {
      await main.getByRole('link', { name: tab }).click();
      if (tab === 'Edit in bulk') await main.getByRole('button', { name: 'Albums' }).click();
      await expect(main.getByRole('button', { name: holds })).toBeVisible();
      await expect(main.getByRole('button', { name: /^play/i })).toHaveCount(0);
    }
  });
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
