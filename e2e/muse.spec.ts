import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
