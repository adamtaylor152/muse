import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

const username = 'owner';
const password = `e2e-${crypto.randomUUID()}`; // throwaway account in a throwaway database
let movies: string;

test.beforeAll(async () => {
  movies = await mkdtemp(join(tmpdir(), 'muse-e2e-'));
  await mkdir(join(movies, 'Paper Lanterns (2001)'));
  await writeFile(join(movies, 'Paper Lanterns (2001)', 'Paper.Lanterns.2001.1080p.WEB-DL.mkv'), Buffer.alloc(1024));
});
test.afterAll(async () => rm(movies, { recursive: true, force: true }));

test('first run creates the owner account', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome to MUSE' })).toBeVisible();
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome to MUSE' })).toBeHidden();
});

test('adding a folder scans it, and an unknown title shows in library health', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/settings');
  await page.getByRole('button', { name: 'Add a folder' }).click();
  await page.getByLabel('Folder').fill(movies);
  await page.getByLabel('Holds').selectOption('movie');
  await page.getByRole('button', { name: 'Add folder' }).click();
  await expect(page.getByText(movies, { exact: true })).toBeVisible();
  await expect(page.getByText('Movies, 1 title')).toBeVisible({ timeout: 15_000 });

  await page.goto('/#/attention');
  const health = page.getByRole('region', { name: 'Library health' });
  await expect(health.getByText('Not identified (1)')).toBeVisible();
  await expect(health.getByRole('link', { name: 'Paper Lanterns (2001)' })).toBeVisible();
});

test('big libraries load a page at a time and filter on the server', async ({ page }) => {
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  await db.query(`insert into work (kind, title, year, added_at) select 'movie', 'Paging ' || lpad(g::text, 3, '0'), 1950 + g % 70, now() - make_interval(mins => g) from generate_series(1, 150) g`);
  await db.end();

  await signIn(page);
  await page.evaluate(() => localStorage.setItem('muse.view', 'posters'));
  await page.goto('/#/movies');
  await expect(page.getByText('151 titles')).toBeVisible();
  const cards = page.locator('.grid > *');
  await expect(cards).toHaveCount(60);
  await page.locator('.load-more').scrollIntoViewIfNeeded();
  await expect(cards).toHaveCount(120);
  await page.locator('.load-more').scrollIntoViewIfNeeded();
  await expect(cards).toHaveCount(151);
  await expect(page.locator('.load-more')).toHaveCount(0);

  await page.getByLabel('Filter movies').fill('paging 14');
  await expect(page.getByText('10 titles')).toBeVisible();
  await page.getByRole('button', { name: 'List' }).click();
  await page.getByRole('button', { name: 'Title' }).click();
  await expect(page.locator('.lib-table tbody tr').first()).toContainText('Paging 140');
  await page.getByRole('button', { name: 'Title' }).click();
  await expect(page.locator('.lib-table tbody tr').first()).toContainText('Paging 149');
});

test('connect an indexer and a client, pick a release, and it downloads and lands in the library', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.goto('/#/settings?s=indexers');
  await page.getByRole('button', { name: 'Add one by hand' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Mock indexer');
  await page.getByLabel('Address').fill('http://127.0.0.1:4200/torznab/api');
  await page.getByLabel('API key').fill('e2e');
  await page.getByRole('button', { name: 'Test and add' }).click();
  await expect(page.getByText('Torrent, 127.0.0.1:4200')).toBeVisible();

  await page.goto('/#/settings?s=clients');
  await page.getByRole('button', { name: 'qBittorrent' }).click();
  await page.getByLabel('Address').fill('http://127.0.0.1:4200/qbit');
  await page.getByLabel('Username').fill('admin');
  await page.getByRole('button', { name: 'Test and add' }).click();
  await expect(page.getByText('qBittorrent, 127.0.0.1:4200')).toBeVisible();

  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, added_at) values ('movie', 'Quiet Harbour', 2003, now()) returning id`);
  await db.end();

  await page.goto(`/#/work/${w.id}`);
  await page.getByRole('button', { name: 'Choose a release' }).click();
  await expect(page.getByText('Quiet.Harbour.2003.1080p.WEB-DL.DDP5.1.H.264-GRP')).toBeVisible();
  const grabbed = page.waitForResponse((r) => r.url().endsWith('/grab'));
  await page.getByRole('button', { name: 'Download' }).first().click();
  expect((await grabbed).status()).toBe(201);

  // The queue is checked every 30 seconds; the mock client reports the download finished straight away.
  await expect(async () => {
    await page.reload();
    await expect(page.getByText('Quiet Harbour (2003) [1080p WEB-DL].mkv')).toBeVisible({ timeout: 2000 });
  }).toPass({ timeout: 90_000, intervals: [3000] });
  await page.goto('/#/activity');
  await expect(page.getByText('Imported Quiet.Harbour.2003.1080p.WEB-DL.DDP5.1.H.264-GRP')).toBeVisible();
});

test('signing out returns to the sign-in screen, and signing back in works', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/settings?s=account');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.getByLabel('Password').fill('wrong-password');
  await page.getByLabel('Username').fill(username);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeHidden();
});

async function signIn(page: import('@playwright/test').Page) {
  await page.goto('/');
  const heading = page.getByRole('heading', { name: 'Sign in' });
  if (!(await heading.isVisible().catch(() => false))) {
    await page.waitForLoadState('networkidle');
    if (!(await heading.isVisible())) return;
  }
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(heading).toBeHidden();
}
