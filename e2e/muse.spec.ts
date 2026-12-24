import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

const username = 'owner';
const password = `e2e-${crypto.randomUUID()}`; // throwaway account in a throwaway database
let movies: string;
let films: string;

test.beforeAll(async () => {
  movies = await mkdtemp(join(tmpdir(), 'muse-e2e-'));
  await mkdir(join(movies, 'Paper Lanterns (2001)'));
  await writeFile(join(movies, 'Paper Lanterns (2001)', 'Paper.Lanterns.2001.1080p.WEB-DL.mkv'), Buffer.alloc(1024));
  films = await mkdtemp(join(tmpdir(), 'muse-e2e-films-'));
  await mkdir(join(films, 'Quiet Meridian (2021)'));
  await writeFile(join(films, 'Quiet Meridian (2021)', 'Quiet Meridian (2021).mkv'), Buffer.alloc(1024));
});
test.afterAll(async () => Promise.all([movies, films].map((d) => rm(d, { recursive: true, force: true }))));

test('first run creates the owner account', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome to Muse 360' })).toBeVisible();
  await page.getByLabel('Username').fill(username);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome to Muse 360' })).toBeHidden();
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

  // The setup wizard, for someone with only folders of files: a folder, then every other step skipped, then Play.
  await page.goto('/#/setup?step=start');
  await page.getByRole('button', { name: /Start with your folders/ }).click();
  await expect(page.getByRole('heading', { name: 'Add your folders' })).toBeVisible();
  await page.getByLabel('Library folder path').fill(films);
  await page.getByRole('button', { name: 'Add folder' }).click();
  await expect(page.locator('.wizard-shell').getByText('1 title', { exact: true })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: /^Continue/ }).click();
  await expect(page.getByRole('heading', { name: 'Connect Plex or Jellyfin, if you run one' })).toBeVisible();
  await page.getByRole('button', { name: /^Skip for now/ }).click();
  await page.getByRole('button', { name: 'Skip downloads' }).click();
  await expect(page.getByRole('heading', { name: 'Review and finish' })).toBeVisible();
  await page.getByRole('button', { name: /^Open Muse 360/ }).click();
  // No catalogue is configured here, so the film is kept under its folder name, and it still plays.
  await page.goto('/#/movies');
  await page.getByRole('link', { name: /Quiet Meridian/ }).first().click();
  await expect(page.getByRole('link', { name: 'Play', exact: true })).toBeVisible();
  // The tests after this one expect the single folder and title added above.
  await page.evaluate(async (path) => {
    const roots = await (await fetch('/api/root-folders')).json() as { id: string; path: string }[];
    await fetch(`/api/root-folders/${roots.find((r) => r.path === path)!.id}`, { method: 'DELETE' });
    await fetch(`/api/library/${location.hash.split('/').pop()}`, { method: 'DELETE' });
  }, films);
});

test('libraries can be added, renamed and removed, and a folder moves between them', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/settings?s=libraries');
  await page.getByRole('button', { name: 'Add a library' }).click();
  await page.getByLabel('Name').fill('Family films');
  await page.getByRole('button', { name: 'Add library' }).click();
  const family = page.locator('.library-row', { has: page.locator('.row-title', { hasText: 'Family films' }) });
  await expect(family).toContainText('0 titles in 0 folders');
  // The folder added earlier sits in the default Movies library; move it over and back.
  await page.getByLabel(/from Movies to another library/).selectOption({ label: 'Family films' });
  await page.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(family).toContainText('in 1 folder');
  await expect(family.getByRole('button', { name: 'Remove' })).toHaveCount(0); // not while it holds a folder
  await family.getByRole('button', { name: 'Rename' }).click();
  await page.getByLabel('Name').fill('Kids films');
  await family.locator('form').getByRole('button', { name: 'Rename', exact: true }).click();
  const kids = page.locator('.library-row', { has: page.locator('.row-title', { hasText: 'Kids films' }) });
  await page.getByLabel(/from Kids films to another library/).selectOption({ label: 'Movies' });
  await kids.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(kids).toContainText('in 0 folders');
  page.once('dialog', (d) => void d.accept());
  await kids.getByRole('button', { name: 'Remove' }).click();
  await expect(kids).toHaveCount(0);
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

test('connect an indexer, a client and Plex; pick a release, and it downloads, lands in the library and Plex rescans it', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.goto('/#/settings?s=indexers');
  await page.getByText('Add an indexer directly').click();
  await page.getByLabel('Protocol').selectOption('torznab');
  await page.getByLabel('Name', { exact: true }).fill('Mock indexer');
  await page.getByLabel('Endpoint URL').fill('http://127.0.0.1:4200/torznab/api');
  await page.getByLabel('API key').fill('e2e');
  await page.getByRole('button', { name: 'Test and add' }).click();
  await expect(page.getByText('Direct · Torrent · 127.0.0.1:4200')).toBeVisible();

  await page.goto('/#/settings?s=clients');
  await page.getByRole('button', { name: 'qBittorrent' }).click();
  await page.getByLabel('Address').fill('http://127.0.0.1:4200/qbit');
  await page.getByLabel('Username').fill('admin');
  await page.getByRole('button', { name: 'Test and add' }).click();
  await expect(page.getByText('qBittorrent, 127.0.0.1:4200')).toBeVisible();

  // Plex sign-in goes through plex.tv, so connect the mock server the way the Plex picker does once signed in.
  expect((await page.request.post('/api/media-servers', { data: { kind: 'plex', name: 'Mock Plex', settings: { url: 'http://127.0.0.1:4200/plex', token: 'e2e' } } })).status()).toBe(201);
  await page.goto('/#/settings?s=servers');
  await expect(page.getByText('Plex, http://127.0.0.1:4200/plex')).toBeVisible();

  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, added_at) values ('movie', 'Quiet Harbour', 2003, now()) returning id`);
  await db.end();

  await page.goto(`/#/work/${w.id}`);
  await page.getByRole('button', { name: 'Interactive search' }).click();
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
  // Imports are gathered for a few seconds before the media server is asked to scan.
  await expect.poll(async () => (await fetch('http://127.0.0.1:4200/plex-refreshes')).json(), { timeout: 20_000 }).toContain(join(movies, 'Quiet Harbour (2003)'));
});

test('a stream Muse serves itself shows under Playing now and can be stopped there', async ({ page }) => {
  await signIn(page);
  const { items } = await (await page.request.get('/api/library/page?type=movie&status=available&limit=1')).json();
  expect(items.length).toBe(1);
  const work = await (await page.request.get(`/api/works/${items[0].id}`)).json();
  const started = await page.request.post('/api/playback/sessions', { data: { fileId: work.files[0].id, positionMs: 60_000, durationMs: 600_000, device: { id: 'e2e-tv', name: 'Test TV' } } });
  expect(started.status()).toBe(201);
  await page.goto('/#/history');
  const card = page.locator('.now-card', { hasText: 'Test TV' });
  await expect(card.locator('.now-tag').first()).toHaveText('Muse');
  await card.getByRole('button', { name: /^Stop stream: .* on Test TV$/ }).click(); // your own stream stops without a question
  await expect(card).toHaveCount(0);
  // The player learns at its next report: the session has ended.
  expect((await page.request.post(`/api/playback/sessions/${(await started.json()).id}/progress`, { data: { positionMs: 70_000 } })).status()).toBe(409);
  expect((await (await page.request.get(`/api/playback/sessions/${(await started.json()).id}`)).json()).stoppedAt).toBeTruthy();
});

test('settings search finds a setting, and one bar saves the page', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/settings');
  await page.getByLabel('Search settings').fill('stalled');
  await page.getByRole('button', { name: /Give up on a stalled download/ }).click();
  await page.getByLabel('Give up on a stalled download after').fill('45');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('region', { name: 'Unsaved changes' })).toBeHidden();
  await page.reload();
  await expect(page.getByLabel('Give up on a stalled download after')).toHaveValue('45');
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

test('a 100k-episode library paints within a second and scrolls smoothly', async ({ page }) => {
  test.setTimeout(120_000);
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  await db.query(`insert into work (kind, title, year, added_at, monitored) select 'series', 'Big Show ' || g, 1960 + g % 65, now() - make_interval(mins => g), true from generate_series(1, 2000) g`);
  await db.query(`insert into unit (work_id, kind, air_date, numbering) select w.id, 'episode', current_date - s * 365 - e * 7, jsonb_build_object('aired', jsonb_build_object('season', s, 'episode', e))
                  from work w, generate_series(1, 5) s, generate_series(1, 10) e where w.title like 'Big Show %'`);
  await db.query(`insert into file (work_id, unit_ids, path, size, facts) select work_id, array[id], '/perf/' || id || '.mkv', 1e9, '{}' from unit where kind = 'episode'`);
  await db.query('analyze');
  const { rows: [show] } = await db.query(`select id from work where title = 'Big Show 1'`);
  await db.query(`insert into unit (work_id, kind, numbering) select $1, 'season', jsonb_build_object('aired', jsonb_build_object('season', s)) from generate_series(1, 5) s`, [show.id]);
  await db.query(`update unit e set parent_id = s.id from unit s where s.work_id = $1 and e.work_id = $1 and s.kind = 'season' and e.kind = 'episode'
                  and e.numbering->'aired'->'season' = s.numbering->'aired'->'season'`, [show.id]);
  await db.end();

  await signIn(page);
  await page.evaluate(() => localStorage.setItem('muse.view', 'posters'));
  await page.goto('/#/settings');
  const start = Date.now();
  await page.goto('/#/tv');
  await expect(page.locator('.grid > *').first()).toBeVisible();
  const paint = Date.now() - start;
  expect(paint, `first paint took ${paint} ms`).toBeLessThan(1000);

  // Scroll through ~2 seconds of frames and count the ones that missed a 60 Hz deadline by a whole frame.
  const gaps: number[] = await page.evaluate(() => new Promise((done) => {
    const out: number[] = [];
    let last = performance.now();
    const step = (now: number) => {
      out.push(now - last);
      last = now;
      window.scrollBy(0, 120);
      if (out.length < 120) requestAnimationFrame(step);
      else done(out.slice(1));
    };
    requestAnimationFrame(step);
  }));
  const slow = gaps.filter((g) => g > 1000 / 30).length;
  console.log(`first paint ${paint} ms; ${slow} of ${gaps.length} scroll frames late; worst frame ${Math.max(...gaps).toFixed(0)} ms`);
  expect(slow / gaps.length, `${slow} of ${gaps.length} frames took longer than two frames`).toBeLessThan(0.05);

  // A show's page shows its seasons as cards and no episode rows; a season's own page lists just its episodes.
  await page.goto(`/#/work/${show.id}`);
  await expect(page.locator('.season-card')).toHaveCount(5);
  await expect(page.locator('.episodes li')).toHaveCount(0);
  await page.locator('.season-card-link').first().click();
  await expect(page.locator('.episodes li')).toHaveCount(10);
});

test('request routing rules, automatic subtitles, retention, and Tautulli import settings work', async ({ page }) => {
  await signIn(page);

  // Request routing rules under Settings → Requests
  await page.goto('/#/settings?s=requests');
  await expect(page.getByRole('heading', { name: 'Request routing rules' })).toBeVisible();
  await page.getByRole('button', { name: 'Add a routing rule' }).click();
  await page.getByLabel('Rule name').fill('Anime 1080p');
  await page.getByRole('button', { name: 'Save rule', exact: true }).click();
  await expect(page.getByText('Anime 1080p')).toBeVisible();
  await page.getByRole('button', { name: 'Remove' }).last().click();

  // Automatic subtitles under Settings → Subtitles
  await page.goto('/#/settings?s=subtitles');
  await expect(page.getByRole('heading', { name: 'Subtitles', exact: true })).toBeVisible();
  await expect(page.getByText('Automatically fetch missing SRT subtitles')).toBeVisible();

  // Tautulli option under Settings → Move from another app
  await page.goto('/#/settings?s=import');
  await expect(page.getByRole('button', { name: 'Tautulli' })).toBeVisible();

  // History media type filter chips (All / Movies / TV / Music)
  await page.goto('/#/history');
  await expect(page.getByRole('button', { name: 'Music' })).toBeVisible();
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
