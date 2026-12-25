// Collections and playlists, as a person meets them: an admin makes a collection and puts it in order, it plays as a
// queue, and an episode goes onto a playlist from its row. Real little films made with ffmpeg, like player.spec.ts.
// Named to sort after muse.spec.ts, whose first-run test needs a database with no accounts in it.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { hashPassword } from '../apps/server/src/auth.ts';
import { resolveBin } from '../apps/server/src/bins.ts';

test.describe.configure({ mode: 'serial' });

const username = 'e2e_curator';
const password = `e2e-collections-${crypto.randomUUID()}`; // throwaway account in a throwaway database
let dir: string;
let show: string;

test.beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'muse-e2e-collections-'));
  const make = (name: string) => {
    execFileSync(resolveBin('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=12:duration=20', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
      '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-g', '12', '-b:v', '150k', '-c:a', 'libopus', join(dir, name)]);
    return join(dir, name);
  };
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  await db.query(`insert into app_user (username, password_hash, roles, onboarded_at) values ($1, $2, '{admin}', now())`, [username, await hashPassword(password)]);
  const work = async (kind: string, title: string, year: number) => (await db.query(`insert into work (kind, title, year, added_at) values ($1, $2, $3, now()) returning id`, [kind, title, year])).rows[0].id as string;
  const add = (workId: string, path: string, unit?: string) => db.query(`insert into file (work_id, path, size, unit_ids) values ($1, $2, 1000, $3)`, [workId, path, unit ? [unit] : []]);
  await add(await work('movie', 'Queue Alder', 2021), make('Alder.webm'));
  await add(await work('movie', 'Queue Birch', 2019), make('Birch.webm'));
  show = await work('series', 'Queue Cedar', 2022);
  const { rows: [season] } = await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'season', 'Season 1', '{"aired":{"season":1}}') returning id`, [show]);
  const { rows: [ep] } = await db.query(`insert into unit (work_id, parent_id, kind, title, numbering) values ($1, $2, 'episode', 'Sapling', '{"aired":{"season":1,"episode":1}}') returning id`, [show, season.id]);
  await add(show, make('Cedar S01E01.webm'), ep.id);
  await db.end();
});
test.afterAll(async () => rm(dir, { recursive: true, force: true }));

// One sign-in for the whole file: sign-ins are limited per address, and the other specs need theirs.
let session: Awaited<ReturnType<Page['context']>['cookies']> | undefined;
async function signIn(page: Page) {
  if (session) return page.context().addCookies(session);
  const res = await page.request.post('/api/auth/login', { data: { username, password } });
  expect(res.ok(), `login failed with ${res.status()}`).toBeTruthy();
  session = await page.context().cookies();
}

test('an admin makes a collection, orders it, and it plays as a queue', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/collections');
  await page.getByRole('button', { name: 'New collection' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Tree films');
  await page.getByRole('button', { name: 'Make collection' }).click();

  // It opens ready to fill: titles are found in the library and added in the order they are picked.
  const picker = page.getByLabel('Add a film or show');
  for (const title of ['Queue Alder', 'Queue Birch']) {
    await picker.fill(title);
    await page.getByRole('button', { name: `Add ${title}` }).click();
    await expect(page.locator('.col-order-row .row-title', { hasText: title })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Move Queue Birch up' }).click();
  await expect(page.locator('.col-order-row .row-title')).toHaveText(['Queue Birch', 'Queue Alder']);
  // Keyboard focus stays with the row that moved: it is first now, so its up button is off and focus goes to its other one.
  await expect(page.getByRole('button', { name: 'Move Queue Birch down' })).toBeFocused();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('2 titles')).toBeVisible();

  // The list of collections shows it, and playing it starts at the top with the rest queued behind.
  await page.goto('/#/collections');
  await expect(page.getByRole('link', { name: 'Tree films' })).toBeVisible();
  await page.getByRole('button', { name: 'Play Tree films' }).click();
  await expect(page.locator('.pl-title')).toContainText('Queue Birch');
  await page.getByRole('button', { name: 'Audio, subtitles and speed' }).click();
  await expect(page.getByRole('heading', { name: 'Queue: Tree films' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Left to finish, it counts down once and moves to the next title; the last one has nothing after it.
  await expect(page.locator('video.pl-video')).toHaveJSProperty('readyState', 4);
  await page.locator('video.pl-video').evaluate((v: HTMLVideoElement) => { v.currentTime = v.duration - 0.5; void v.play(); });
  await expect(page.getByRole('button', { name: 'Play now' })).toBeVisible();
  await expect(page.locator('.pl-title')).toContainText('Queue Alder', { timeout: 20_000 });
  await expect(page.locator('video.pl-video')).toHaveJSProperty('readyState', 4);
  await expect(page.locator('.pl-title')).toContainText('Queue Alder'); // still there: it moved on once, not round and round
  await expect(page.getByRole('button', { name: 'Next in the queue' })).toHaveCount(0);

  // Leaving the player ends the queue: the same film opened from elsewhere plays alone.
  await page.goBack();
  await expect(page.locator('.pl-video')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('muse.playQueue'))).toBeNull();
});

test('an episode goes onto a new playlist from its row', async ({ page }) => {
  await signIn(page);
  await page.goto(`/#/work/${show}/season/1`);
  await page.getByRole('button', { name: 'Add to', exact: true }).click();
  await page.getByLabel('New playlist name').fill('Saturday');
  await page.keyboard.press('Enter');
  await expect(page.getByText('Added to Saturday')).toBeVisible();

  await page.goto('/#/playlists');
  await page.getByRole('link', { name: 'Saturday' }).click();
  await expect(page.locator('.col-order-row .row-title')).toHaveText(['Queue Cedar']);
  await expect(page.locator('.col-order-row .row-sub')).toContainText('Sapling');
});

// Moving in from a connected server (Settings → Move from another app). It lives in this file to share its one sign-in,
// and uses the stand-in Plex that muse.spec.ts connected; that Plex is only ever read.
test('an admin checks what moving in from Plex would change, then brings in the parts they chose', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/settings?s=import');
  const panel = page.locator('.move-in');
  await panel.getByRole('button', { name: 'Check what will change' }).click();

  await expect(panel.getByRole('heading', { name: 'What bringing in Mock Plex will do' })).toBeVisible();
  await expect(panel.getByRole('region', { name: 'Libraries and folders' })).toContainText('its folder is the whole disk');
  await expect(panel.getByRole('region', { name: 'Collections' })).toContainText('Mock shelf: none of its 1 title is in Muse 360');
  await expect(panel.getByRole('region', { name: 'Playlists' })).toContainText('Nobody in Muse 360 is linked to a Plex account yet');

  // Leave out the parts that would start work in the background; the run does only what is still ticked.
  for (const part of ['Libraries and folders', 'People', 'Library access', 'Watched and resume points', 'Ratings and favourites']) await panel.getByRole('checkbox', { name: part }).uncheck();
  await expect(panel.getByText('Only collections, playlists.')).toBeVisible();
  await panel.getByRole('button', { name: 'Bring it in' }).click();

  await expect(panel.getByRole('heading', { name: 'What was brought in from Mock Plex' })).toBeVisible();
  await expect(panel.getByRole('region')).toHaveCount(2);
  await expect(panel.getByRole('region', { name: 'Collections' })).toContainText('Nothing changed');
  await expect(panel).toContainText('Last brought in on');
});

// Home from the library (Settings → Libraries → Home screen). Here for the shared sign-in, like the test above.
test('Home is built from library titles once an admin turns that on', async ({ page }) => {
  await signIn(page);
  await page.goto('/#/settings?s=libraries');
  const toggle = page.getByRole('switch', { name: 'Build Home from your libraries' });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();

  try {
    // Nothing is asked of the trending catalogue while Home loads.
    const outside: string[] = [];
    page.on('request', (r) => { if (/\/api\/(tmdb|popular)\b/.test(r.url())) outside.push(r.url()); });
    await page.goto('/#/');
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Films', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Recently added' })).toBeVisible();
    for (const row of ['Trending this week', 'Coming soon', /^Popular on Muse 360/, /^Because you watched/]) await expect(page.getByRole('heading', { name: row })).toHaveCount(0);
    expect(outside).toEqual([]);

    // Each person arranges their own Home (Settings → Home): a row turned off is gone, a row moved up is drawn earlier,
    // and the usual rows come back with one button.
    const rowsOnHome = async () => { await page.goto('/#/'); await page.reload(); for (const name of ['Films', 'Shows']) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible(); return (await page.locator('section.shelf h2').allTextContents()).filter((h) => ['Recently added', 'Films', 'Shows'].includes(h)); };
    expect(await rowsOnHome()).toEqual(['Recently added', 'Films', 'Shows']);
    await page.goto('/#/settings?s=home');
    await page.getByRole('switch', { name: 'Show Recently added on Home' }).click();
    await expect(page.getByRole('switch', { name: 'Show Recently added on Home' })).not.toBeChecked();
    await page.getByRole('button', { name: 'Move Shows up' }).click();
    await expect(page.getByRole('button', { name: 'Move Shows up' })).toBeFocused();
    expect(await rowsOnHome()).toEqual(['Shows', 'Films']);
    await page.goto('/#/settings?s=home');
    await page.getByRole('button', { name: 'Use the usual rows' }).click();
    await expect(page.getByRole('switch', { name: 'Show Recently added on Home' })).toBeChecked();
    expect(await rowsOnHome()).toEqual(['Recently added', 'Films', 'Shows']);
  } finally {
    await page.request.delete('/api/me/home');
    // Off again, for the specs that follow and for a second run of this one.
    expect((await page.request.put('/api/settings/home', { data: { libraryOnly: false } })).ok()).toBeTruthy();
  }
});
