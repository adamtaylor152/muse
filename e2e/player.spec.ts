// Muse's own player, in a real browser: play, seek, resume, subtitle tracks, the next episode, and the plain message
// for a file the browser cannot play. The clips are made here (a test pattern and a tone), in formats the test browser
// plays without licensed codecs: VP9 and Opus.
import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { hashPassword, hashToken } from '../apps/server/src/auth.ts';
import { resolveBin } from '../apps/server/src/bins.ts';
import { pgsTrack } from '../scripts/preview/pgs.ts';

test.describe.configure({ mode: 'serial' });

let username = 'e2e_viewer'; // one for each browser the file is run in: they share the database
const APP = `http://127.0.0.1:${process.env.E2E_PORT}`;
const password = `e2e-player-${crypto.randomUUID()}`; // throwaway account in a throwaway database
let session: Parameters<BrowserContext['addCookies']>[0];
let dir: string;
let film: string;
let filmPath: string;
let show: string;
let surround: string;
let marked: string;
let markedNext: string;
let long: string;
let showFirst: string;
let versions: string;

test.beforeAll(async ({ browserName }) => {
  if (browserName !== 'chromium') username = `e2e_viewer_${browserName}`;
  dir = await mkdtemp(join(tmpdir(), 'muse-e2e-player-'));
  const ffmpeg = resolveBin('ffmpeg');
  const pattern = ['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=12:duration=30'];
  const tone = (hz: number) => ['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=30`];
  // What the browser under test plays as it is: VP9 and Opus in WebM or Matroska, or for WebKit (as Safari) H.264 and
  // AAC in MP4. Playwright's WebKit says it plays VP9 in WebM and then stalls on it.
  const apple = browserName === 'webkit';
  const vp9 = apple ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '12'] : ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-g', '12', '-b:v', '150k'];
  const sound = apple ? 'aac' : 'libopus';
  const [box, boxed] = apple ? ['mp4', 'mp4'] : ['webm', 'mkv'];
  const make = (name: string, args: string[]) => { execFileSync(ffmpeg, ['-v', 'error', '-y', ...args, join(dir, name)]); return join(dir, name); };
  const srt = (say: string) => Array.from({ length: 7 }, (_, i) => `${i + 1}\n00:00:${String(i * 4 + 1).padStart(2, '0')},000 --> 00:00:${String(i * 4 + 4).padStart(2, '0')},000\n${say} ${i + 1}\n`).join('\n');
  await writeFile(join(dir, 'in.srt'), srt('English line'));
  await writeFile(join(dir, 'box.sup'), pgsTrack(30, 320, 180));
  const episode = (n: number) => make(`Show S01E0${n}.${boxed}`, [...pattern, ...tone(440), ...tone(880), '-i', join(dir, 'in.srt'), '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s',
    ...vp9, '-c:a', sound, '-c:s', apple ? 'mov_text' : 'srt', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=fra', '-metadata:s:s:0', 'language=eng']);
  const files = {
    film: make(`Film.${box}`, [...pattern, ...tone(440), ...vp9, '-c:a', sound]),
    e1: episode(1), e2: episode(2),
    // Dolby Digital sound, and subtitles that are pictures (as on a disc).
    surround: make('Surround.mkv', [...pattern, ...tone(440), '-i', join(dir, 'box.sup'), '-map', '0:v', '-map', '1:a', '-map', '2:s', ...vp9, '-c:a', 'ac3', '-c:s', 'copy', '-metadata:s:s:0', 'language=eng']),
  };
  await writeFile(join(dir, 'Show S01E01.es.srt'), srt('Línea en español'));
  // The same episode again with chapters, two of them named for what they are.
  const chapter = (start: number, end: number, title: string) => `[CHAPTER]\nTIMEBASE=1/1\nSTART=${start}\nEND=${end}\ntitle=${title}\n`;
  await writeFile(join(dir, 'chapters.txt'), `;FFMETADATA1\n${chapter(0, 4, 'Cold open')}${chapter(4, 12, 'Intro')}${chapter(12, 24, 'The story')}${chapter(24, 30, 'End Credits')}`);
  const chaptered = (n: number) => make(`Marked S01E0${n}.${boxed}`, ['-i', files.e1, '-i', join(dir, 'chapters.txt'), '-map', '0:v', '-map', '0:a:0', '-map_metadata', '1', '-c', 'copy']);

  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  // Already onboarded: the other specs leave a Plex server behind, and the welcome dialog for it would sit over the player.
  const { rows: [me] } = await db.query(`insert into app_user (username, password_hash, roles, onboarded_at) values ($1, $2, '{request}', now()) returning id`, [username, await hashPassword(password)]);
  // Signed in by a row in the database, not the sign-in page: sign-ins are limited per address, and the other specs use them up.
  const token = crypto.randomUUID();
  await db.query(`insert into session (token, user_id, expires_at) values ($1, $2, now() + interval '1 day')`, [hashToken(token), me.id]);
  await db.query(`insert into auth_event (user_id, kind, device) values ($1, 'sign-in', 'Browser test')`, [me.id]);
  session = [{ name: 'muse_session', value: token, url: APP }];
  const work = async (kind: string, title: string) => (await db.query(`insert into work (kind, title, year, added_at) values ($1, $2, 2024, now()) returning id`, [kind, title])).rows[0].id as string;
  const add = (workId: string, path: string, unit?: string) => db.query(`insert into file (work_id, path, size, unit_ids) values ($1, $2, 1000, $3)`, [workId, path, unit ? [unit] : []]);
  film = await work('movie', 'Test Pattern');
  await add(film, files.film);
  filmPath = files.film;
  // An extra of the film, larger than the film itself: it must be listed as an extra and never be what Play starts.
  copyFileSync(files.film, join(dir, 'Making of-featurette.mkv'));
  await db.query(`insert into file (work_id, path, size, extra) values ($1, $2, 5000, 'featurette')`, [film, join(dir, 'Making of-featurette.mkv')]);
  // One film in two sizes: the bigger file is what plays until another is chosen.
  versions = await work('movie', 'Two Sizes');
  copyFileSync(files.film, join(dir, `Two Sizes 180p.${box}`));
  await db.query(`insert into file (work_id, path, size, facts) values ($1, $2, 5000, '{"resolution":"180p"}'), ($1, $3, 1000, '{"resolution":"90p"}')`, [versions, join(dir, `Two Sizes 180p.${box}`),
    make(`Two Sizes 90p.${box}`, ['-i', files.film, '-vf', 'scale=160:90', ...vp9, '-c:a', 'copy'])]);
  surround = await work('movie', 'Surround Test');
  await add(surround, files.surround);
  show = await work('series', 'Colour Bars');
  const { rows: [season] } = await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'season', 'Season 1', '{"aired":{"season":1}}') returning id`, [show]);
  for (const [n, path] of [[1, files.e1], [2, files.e2]] as const) {
    const { rows: [u] } = await db.query(`insert into unit (work_id, parent_id, kind, title, numbering) values ($1, $2, 'episode', $3, $4) returning id`, [show, season.id, `Part ${n}`, { aired: { season: 1, episode: n } }]);
    await add(show, path, u.id);
    if (n === 1) showFirst = u.id;
  }
  // Twenty-one minutes with no chapters, made small enough to encode in a moment.
  long = await work('movie', 'Long Pattern');
  await add(long, make(`Long.${box}`, ['-f', 'lavfi', '-i', 'testsrc=size=64x36:rate=1:duration=1260', ...(apple ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '10'] : ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-g', '10', '-b:v', '20k'])]));
  marked = await work('series', 'Chapter Marks');
  for (const n of [1, 2]) {
    const { rows: [u] } = await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', $2, $3) returning id`, [marked, `Part ${n}`, { aired: { season: 1, episode: n } }]);
    await add(marked, chaptered(n), u.id);
    if (n === 2) markedNext = u.id;
  }
  await db.end();
});
test.afterAll(async () => rm(dir, { recursive: true, force: true }));

const signIn = (page: Page) => page.context().addCookies(session);
/** Safari's own ways: it has AirPlay, plays HLS itself and is never sent hls.js. (WebKit has them on a Mac; its Linux build may not.) */
const safari = (page: Page) => page.evaluate(() => 'WebKitPlaybackTargetAvailabilityEvent' in window);
async function open(page: Page, path: string) {
  await signIn(page);
  await page.goto(`/#/play/${path}`);
}
const video = (page: Page) => page.locator('video.pl-video');
const time = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => v.currentTime);
/** Whether this browser plays what Muse converts to (H.264 and AAC). Builds without licensed codecs do not. */
const converts = (page: Page) => page.evaluate(() => 'MediaSource' in window && MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028"') && MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"'));
/** Playing for real: the clock moves. A browser that will not start by itself gets the key a person would press. */
async function playing(page: Page) {
  await expect(video(page)).toHaveJSProperty('readyState', 4);
  if (await video(page).evaluate((v: HTMLVideoElement) => v.paused)) await page.keyboard.press('k');
  const from = await time(page);
  await expect.poll(() => time(page)).toBeGreaterThan(from + 0.3);
}

test('a film plays, seeks from the keyboard and the bar, and pauses', async ({ page }) => {
  await open(page, film);
  await expect(page.locator('.pl-title')).toContainText('Test Pattern');
  await playing(page);
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();

  await page.keyboard.press('5'); // half way
  await expect.poll(() => time(page)).toBeGreaterThan(14.5);
  expect(await time(page)).toBeLessThan(20);
  // The arrows skip by the person's own choice: 10 seconds back unless they change it.
  const before = await time(page);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => time(page)).toBeLessThan(before - 8);
  await expect(page.getByRole('button', { name: 'Back 10 seconds' })).toBeVisible();

  const bar = page.getByRole('slider', { name: 'Seek' });
  // A click on the bar four fifths of the way along. The locator's own click waits for the bar to be still and to be the
  // thing under the pointer (the controls slide away while nothing is touched, and the pointer brings them back).
  await page.mouse.move(200, 200, { steps: 4 });
  const box = (await bar.boundingBox())!;
  await bar.click({ position: { x: box.width * 0.8, y: box.height / 2 } });
  await expect.poll(() => time(page)).toBeGreaterThan(23);
  expect(await time(page)).toBeLessThan(28);
  await expect(bar).toHaveAttribute('aria-valuetext', /of 0:30/);

  await page.keyboard.press(' ');
  await expect(video(page)).toHaveJSProperty('paused', true);
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  // (Paused first, so the film does not end while the pictures are waited for.) With the pointer on the bar, a small picture of that moment shows over it, once Muse has made them (it starts when
  // the film is first opened). Four fifths of the way through thirty seconds is the third picture on the sheet.
  const preview = page.locator('.pl-seek-preview');
  await expect.poll(async () => {
    const at = (await bar.boundingBox())!;
    await page.mouse.move(at.x + at.width * 0.8 + Math.random(), at.y + at.height / 2);
    return preview.count();
  }, { timeout: 50_000 }).toBe(1); // the player asks again at 4, 8, 12 and then 42 seconds
  await expect(preview).toHaveCSS('background-position', '-480px 0px');
  const sheet = (await preview.evaluate((el) => getComputedStyle(el).backgroundImage)).match(/url\("(.+\/trickplay\/0\.jpg\?v=\d+)"\)/)?.[1];
  const got = await page.request.get(sheet!);
  expect([got.status(), got.headers()['content-type']]).toEqual([200, 'image/jpeg']);
});

test('full screen and picture-in-picture: the buttons do it and say so', async ({ page, browserName }) => {
  await open(page, film);
  await playing(page);
  await page.keyboard.press(' ');
  await page.getByRole('button', { name: 'Full screen', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Leave full screen' })).toBeVisible();
  expect(await page.evaluate(() => (document.fullscreenElement ?? (document as unknown as { webkitFullscreenElement?: Element }).webkitFullscreenElement)?.className)).toBe('pl'); // the whole player, controls and all, not the bare video
  await page.getByRole('button', { name: 'Leave full screen' }).click();
  await expect(page.getByRole('button', { name: 'Full screen', exact: true })).toBeVisible();
  // Picture-in-picture is offered only where the browser has it.
  const has = await page.evaluate(() => document.pictureInPictureEnabled);
  await expect(page.getByRole('button', { name: 'Picture-in-picture' })).toHaveCount(has ? 1 : 0);
  // (Playwright's WebKit has no window to put the small picture in, so there the button is only seen to be offered.)
  if (has && browserName !== 'webkit') {
    await page.getByRole('button', { name: 'Picture-in-picture' }).click();
    await expect(page.getByText('Playing in picture-in-picture')).toBeVisible();
    await page.keyboard.press('p');
    await expect(page.getByText('Playing in picture-in-picture')).toHaveCount(0);
  }
});

test('Back while it plays stops the session and keeps the place', async ({ page }) => {
  await open(page, film);
  await playing(page);
  await page.keyboard.press('7');
  await expect.poll(() => time(page)).toBeGreaterThan(20.5);
  await playing(page); // a session is open once it plays
  await expect.poll(async () => (await (await page.request.get(`/api/works/${film}/watch-state`)).json()).positionMs).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Back', exact: true }).click(); // without pausing first
  await expect(video(page)).toHaveCount(0);
  await expect.poll(async () => (await (await page.request.get(`/api/works/${film}/watch-state`)).json()).positionMs).toBeGreaterThan(20_500);
  // Tab reaches the controls, and they show themselves for it.
  await open(page, film);
  await playing(page);
  await page.waitForTimeout(3500); // the controls have slid away
  await expect(page.locator('.pl')).toHaveAttribute('data-hidden', 'true');
  await page.keyboard.press('Tab');
  await expect(page.locator('.pl')).not.toHaveAttribute('data-hidden', 'true');
});

test('leaving part way and coming back resumes there, natively', async ({ page }) => {
  await open(page, film);
  await playing(page);
  await page.keyboard.press('4'); // 12 seconds in
  await expect.poll(() => time(page)).toBeGreaterThan(12);
  await page.keyboard.press('k'); // pausing reports where it stopped
  await expect.poll(async () => (await (await page.request.get(`/api/works/${film}/watch-state`)).json()).positionMs).toBeGreaterThan(11_000);

  // The title's own page says the same before Play is pressed: where it resumes, and that this browser plays the file as it is.
  await page.goto(`/#/work/${film}`);
  const before = page.getByRole('group', { name: 'Before you play' });
  await expect(before).toContainText(/Resumes\s*from 0:1\d/);
  await expect(before).toContainText('Plays as it is');
  await expect(before).toContainText('Audio');

  // Its extra plays in the same player, from the start, and leaves the film's own place alone.
  await page.getByRole('link', { name: 'Making of' }).click();
  await expect(page.getByText('Test Pattern: Making of')).toBeVisible();
  await playing(page);
  await page.keyboard.press('k');

  await page.goto(`/#/play/${film}`);
  await page.reload();
  await expect(page.getByText(/Resumed at 0:1\d/)).toBeVisible();
  expect(await time(page)).toBeGreaterThan(11);
  await page.getByRole('button', { name: 'Start from the beginning' }).click();
  await expect.poll(() => time(page)).toBeLessThan(5);
});

test('subtitle tracks switch and can be moved in time, and the choice carries to the next episode on any device', async ({ page, browser }) => {
  await open(page, show);
  await expect(page.locator('.pl-title')).toContainText('S1 · E1 — Part 1');
  await playing(page);
  // Playback information: what is playing and how it is going, on a key.
  await page.keyboard.press('i');
  const info = page.getByLabel('Playback information', { exact: true });
  await expect(info).toContainText(/The file as it is|as it plays/);
  await expect(info).toContainText(/\d+ s loaded/);
  await expect(info).toContainText(/\d+ × \d+ shown/);
  await page.keyboard.press('i');
  await expect(info).toBeHidden();
  await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
  const menu = page.getByRole('dialog', { name: 'Quality, audio, subtitles and speed' });
  // Two audio tracks. A browser that can neither switch between them nor play a converted stream says so instead of
  // offering a dead button.
  await expect(menu.getByRole('radio', { name: /English.*(Opus|AAC)/ })).toHaveAttribute('aria-checked', 'true');
  if (!(await video(page).evaluate((v) => 'audioTracks' in v)) && !(await converts(page))) {
    await expect(menu.getByRole('radio', { name: /French/ })).toBeDisabled();
    await expect(menu.getByText('This browser plays only what a file holds as it is')).toBeVisible();
  }
  await expect(menu.getByRole('radiogroup', { name: 'Subtitles' }).getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true');

  await menu.getByRole('radio', { name: /Spanish/ }).click();
  await page.keyboard.press('1'); // 3 seconds in: the first line is on screen
  await expect(page.locator('.pl-cues')).toContainText('Línea en español 1');
  // Subtitles that run early are moved later: the first line (1 to 4 seconds) is not due at 2.5 once it is 2 seconds later.
  await video(page).evaluate((v: HTMLVideoElement) => { v.pause(); v.currentTime = 2.5; });
  await expect(page.locator('.pl-cues')).toContainText('Línea en español 1');
  const timing = menu.getByRole('group', { name: 'Subtitle timing' });
  for (let i = 0; i < 8; i++) await timing.getByRole('button', { name: 'Later' }).click();
  await expect(timing).toContainText('2 s later');
  await expect(page.locator('.pl-cues')).toBeEmpty();
  await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = 4.5; });
  await expect(page.locator('.pl-cues')).toContainText('Línea en español 1');
  // A track turned on with a move already set gets all of it at once, more than the gap between two lines: every
  // line still moves once.
  for (let i = 0; i < 12; i++) await timing.getByRole('button', { name: 'Later' }).click();
  await expect(timing).toContainText('5 s later');
  // The move stays as the track changes: the English track's second line (5 to 8 seconds) is on at 11, five late.
  await menu.getByRole('radio', { name: /English.*In the video/ }).click();
  await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = 11; });
  await expect(page.locator('.pl-cues')).toContainText('English line 2');
  await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = 4.5; });
  await expect(page.locator('.pl-cues')).toBeEmpty(); // the first line is not due until 6
  await menu.getByRole('radio', { name: /Spanish/ }).click();
  await menu.getByRole('group', { name: 'Subtitle timing' }).getByRole('button', { name: 'Reset' }).click();
  await expect(timing).toContainText('In time');
  await expect(page.locator('.pl-cues')).toBeEmpty(); // 4.5 is between the first line and the second
  await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = 3; });
  await expect(page.locator('.pl-cues')).toContainText('Línea en español 1'); // back where the file has it
  await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = 3; void v.play(); });
  await menu.getByRole('radio', { name: /English.*In the video/ }).click();
  await expect(page.locator('.pl-cues')).toContainText('English line');
  await expect(page.locator('.pl-cues')).not.toContainText('español');
  await menu.getByRole('radiogroup', { name: 'Subtitles' }).getByRole('radio', { name: 'Off' }).click();
  await expect(page.locator('.pl-cues')).toBeEmpty();
  await menu.getByRole('radio', { name: /English.*In the video/ }).click();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  // The end of the episode offers the next one; taking it keeps the subtitle language and marks this one watched.
  await video(page).evaluate((v: HTMLVideoElement) => { v.currentTime = v.duration - 1; });
  await expect(page.getByText(/Up next in \d+/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Play now' }).click();
  await expect(page.locator('.pl-title')).toContainText('S1 · E2 — Part 2');
  await playing(page);
  await page.keyboard.press('1');
  await expect(page.locator('.pl-cues')).toContainText('English line');
  // It is kept for the show on the server, not in this tab: another browser signed in as the same person gets it too.
  const elsewhere = await browser.newContext({ storageState: await page.context().storageState() });
  const tv = await elsewhere.newPage();
  await tv.goto(`/#/play/${show}`);
  await playing(tv);
  await tv.keyboard.press('1');
  await expect(tv.locator('.pl-cues')).toContainText('English line');
  await elsewhere.close();
  await page.request.put(`/api/works/${show}/playback-choice`, { data: { audioLanguage: null, subtitleLanguage: null } }); // as it was, for the tests after this
  const state = await (await page.request.get(`/api/works/${show}/watch-state`)).json();
  expect(state.units.find((u: { episode: number }) => u.episode === 1)?.watched).toBe(true);
});

test('a file the browser cannot play says why instead of failing', async ({ page, browserName }) => {
  // As on a plain http address, where Chromium does not give its brand list: it must still not be taken for Safari.
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'userAgentData', { value: undefined, configurable: true }));
  await open(page, surround);
  if (await converts(page)) {
    // Dolby Digital sound, which the browser cannot play: Muse converts it as it plays, and seeking and the place hold.
    await playing(page);
    // Through hls.js, except in WebKit, which is handed the stream itself (as Safari is) and never fetches hls.js.
    expect(await video(page).evaluate((v: HTMLVideoElement) => v.currentSrc)).toMatch((await safari(page)) ? /index\.m3u8/ : /^blob:/);
    expect(await page.evaluate(() => performance.getEntriesByType('resource').some((r) => /hls/i.test(r.name) && r.name.endsWith('.js')))).toBe(!(await safari(page)));
    await page.keyboard.press('5');
    await expect.poll(() => time(page)).toBeGreaterThan(14.5);
    await playing(page);
    await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
    // (WebKit plays Dolby Digital, as Safari does; what it cannot open is the Matroska file around it.)
    await expect(page.getByText(browserName === 'webkit' ? /repackaged/i : /The sound is converted|The picture is converted/).first()).toBeVisible();
    const sessions = (await (await page.request.get('/api/playback/sessions')).json()) as { decision: string; decisionReasons: string[] }[];
    expect(sessions.some((s) => s.decision !== 'direct play' && s.decisionReasons.includes(browserName === 'webkit' ? 'container' : 'audio-codec'))).toBeTruthy();
    // Its subtitles are pictures: choosing them has Muse draw them into the video, and turning them off undoes it.
    const drawn = page.getByText('with the subtitles drawn into it');
    await expect(drawn).toHaveCount(0);
    await page.getByRole('radio', { name: /Picture subtitles/ }).click();
    await expect(drawn).toBeVisible();
    await page.keyboard.press('Escape');
    await playing(page);
    expect(await time(page)).toBeGreaterThan(14);
    await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
    await page.getByRole('radiogroup', { name: 'Subtitles' }).getByRole('radio', { name: 'Off' }).click();
    await expect(drawn).toHaveCount(0);
    return;
  }
  // No licensed codecs: it plays neither the file's sound nor the H.264 and AAC Muse converts to.
  await expect(page.getByRole('heading', { name: 'This can’t be played in this browser' })).toBeVisible();
  await expect(page.getByText('The sound is Dolby Digital, which this browser cannot play.')).toBeVisible();
  await expect(page.getByText('which this browser cannot play either')).toBeVisible();
  await expect(page.locator('video')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Go back' })).toBeVisible();
});

test('someone who may not have titles converted is told so, plainly', async ({ page }) => {
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  try {
    await db.query(`update app_user set playback = '{"transcode": false}' where username = $1`, [username]);
    await open(page, surround);
    await expect(page.getByRole('heading', { name: 'This can’t be played on your account' })).toBeVisible();
    await expect(page.getByText('converting is turned off for your account')).toBeVisible();
    await expect(page.getByText('Whoever runs this server can change that for you')).toBeVisible();
    await expect(page.locator('video')).toHaveCount(0);
  } finally {
    await db.query(`update app_user set playback = '{}' where username = $1`, [username]);
    await db.end();
  }
});

test('choices in Settings reach the player, and the quality menu is there only where converted streams can play', async ({ page }) => {
  await signIn(page);
  const set = await page.request.patch('/api/me/playback-preferences', { data: { skipForwardSeconds: 60, subtitleSize: 'large', autoPlayNext: false } });
  expect(set.ok()).toBeTruthy();
  try {
    await open(page, film);
    await playing(page);
    await expect(page.getByRole('button', { name: 'Forward 60 seconds' })).toBeVisible();
    await expect(page.locator('.pl-cues')).toHaveAttribute('data-size', 'large');
    await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
    await expect(page.getByRole('heading', { name: 'Audio', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Quality', exact: true })).toHaveCount((await converts(page)) ? 1 : 0);
  } finally {
    await page.request.patch('/api/me/playback-preferences', { data: { skipForwardSeconds: 30, subtitleSize: 'medium', autoPlayNext: true } });
  }
});

test('Settings, Transcoder: an admin runs the self-test and sees what converted it', async ({ page }) => {
  await signIn(page);
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  try {
    await db.query(`update app_user set roles = '{admin}' where username = $1`, [username]);
    await page.goto('/#/settings?s=transcoder');
    await expect(page.getByRole('combobox', { name: 'Hardware acceleration' })).toHaveValue('auto');
    await page.getByRole('button', { name: 'Run a test' }).click();
    await expect(page.getByRole('status').filter({ hasText: /Converted with .+, at \d+ frames a second/ })).toBeVisible({ timeout: 40_000 });
    // A setting is saved as it is changed, and is still there after a reload.
    // (The reload waits for the save: a page that leaves at once can leave before it is sent.)
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/settings/transcoder') && r.request().method() !== 'GET'),
      page.getByRole('combobox', { name: 'Keep behind the viewer' }).selectOption('300'),
    ]);
    await page.reload();
    await expect(page.getByRole('combobox', { name: 'Keep behind the viewer' })).toHaveValue('300');
    await page.getByRole('combobox', { name: 'Keep behind the viewer' }).selectOption('60');
    await expect(page.getByRole('combobox', { name: 'Keep behind the viewer' })).toHaveValue('60');
    // The Dashboard shows the admin a stream that is playing now, how it plays, and lets them end it with a message.
    const fileId = (await db.query(`select f.id from file f join work w on w.id = f.work_id where w.kind = 'movie' order by w.title limit 1`)).rows[0].id as string;
    expect((await page.request.post('/api/playback/sessions', { data: { fileId, positionMs: 5000, state: 'playing', decision: 'direct play', device: { id: 'e2e-dashboard', name: 'Front room TV' } } })).status()).toBe(201);
    await page.goto('/#/settings?s=dashboard');
    const row = page.locator('#streams').getByRole('row').filter({ hasText: 'Front room TV' });
    await expect(row).toContainText('Plays as it is');
    await expect(page.locator('#recent-sign-ins').getByRole('cell', { name: 'Signed in' }).first()).toBeVisible();
    await row.getByRole('button', { name: /^Stop / }).click();
    await page.getByRole('button', { name: 'Stop the stream' }).click();
    await expect(row).toHaveCount(0);
  } finally {
    await db.query(`update app_user set roles = '{request}' where username = $1`, [username]);
    await db.end();
  }
});

test('Play buttons: an episode from its season page, for someone who is not an admin', async ({ page }) => {
  await signIn(page);
  await page.goto(`/#/work/${show}/season/1`);
  await page.getByRole('link', { name: 'Play episode 2: Part 2' }).click();
  await expect(page.locator('.pl-title')).toContainText('S1 · E2 — Part 2');
  await playing(page);

  // What Home's shelf is told: finishing episode 1 leaves episode 2 next, and Muse can play it.
  // ponytail: the shelf card itself is checked in the seeded preview; this made-up show has no TMDB id for Home to find it by.
  const detail = await (await page.request.get(`/api/works/${show}`)).json();
  const [first, second] = detail.seasons[0].episodes.map((e: { id: string }) => e.id);
  await page.goto('/#/tv'); // leaving the player reports where episode 2 stopped
  await expect(page.locator('.pl-video')).toHaveCount(0);
  await expect.poll(async () => {
    for (const watched of [false, true]) await page.request.put(`/api/works/${show}/watched`, { data: { watched, unitId: first } });
    return (await (await page.request.get('/api/me/continue')).json()).find((c: { workId: string }) => c.workId === show);
  }).toMatchObject({ kind: 'next', unitId: second, playable: true });

  // The person's own choice of player is kept on the server, and Muse comes first until they change it.
  expect((await (await page.request.get('/api/me/play-target')).json()).target).toBe('muse');
  expect((await (await page.request.get(`/api/works/${show}/play`)).json())[0]).toMatchObject({ kind: 'muse' });
});

test('a stream Muse ended says why, and plays again only when asked', async ({ page }) => {
  await open(page, film);
  await playing(page);
  await expect.poll(async () => ((await (await page.request.get('/api/playback/sessions')).json()) as unknown[]).length).toBeGreaterThan(0);
  // What a playback rule (or an admin) does: the session is ended with a reason.
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  await db.query(`update playback_session set state = 'stopped', stopped_at = now(), end_message = 'Paused for a while, so the stream was closed.' where stopped_at is null`);
  await db.end();

  await page.keyboard.press('k'); // the pause is reported, and the answer says the session was ended
  const panel = page.getByRole('alertdialog', { name: 'Playback stopped' });
  await expect(panel).toContainText('Paused for a while, so the stream was closed.');
  await expect(video(page)).toHaveJSProperty('paused', true);
  await expect(panel.getByRole('button', { name: 'Keep watching' })).toBeFocused();

  await panel.getByRole('button', { name: 'Keep watching' }).click();
  await expect(panel).toBeHidden();
  await playing(page);
  await expect.poll(async () => ((await (await page.request.get('/api/playback/sessions')).json()) as { endMessage: string | null }[]).map((s) => s.endMessage)).toEqual([null]);
});

test('Skip intro jumps past the intro, Skip credits moves to the next episode, and chapters are marked on the bar', async ({ page }) => {
  await open(page, marked);
  await playing(page);
  await expect(page.locator('.pl-seek-mark')).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'Skip intro' })).toHaveCount(0); // the cold open comes first
  await page.keyboard.press(' '); // paused, so nothing here depends on how fast the machine is
  await page.keyboard.press('2'); // six seconds in: the chapter named "Intro" runs from four to twelve
  await page.getByRole('button', { name: 'Skip intro' }).click();
  await expect.poll(() => time(page)).toBeGreaterThanOrEqual(12);
  expect(await time(page)).toBeLessThan(17);
  await expect(page.getByRole('button', { name: 'Skip intro' })).toHaveCount(0);
  // The chapters are listed, and one is a way to get there.
  await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
  await page.getByRole('button', { name: /^End Credits/ }).click();
  await page.keyboard.press('Escape');
  await expect.poll(() => time(page)).toBeGreaterThanOrEqual(24);
  // These credits run to the end, so skipping them is the next episode.
  await page.getByRole('button', { name: 'Skip credits' }).click();
  await expect(page).toHaveURL(new RegExp(`/play/${marked}/${markedNext}$`));
});

test('an admin sets a file’s intro from the player, and it is offered at once', async ({ page }) => {
  await signIn(page);
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  try {
    await db.query(`update app_user set roles = '{admin}' where username = $1`, [username]);
    await page.goto(`/#/play/${film}`);
    await playing(page);
    await page.keyboard.press(' ');
    await page.keyboard.press('1'); // three seconds in
    await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
    const intro = page.getByRole('group', { name: 'Intro' });
    await expect(intro).toContainText('None found');
    await intro.getByRole('button', { name: 'Starts here' }).click();
    await expect(intro).toContainText('0:03 to 0:30, set by hand'); // half a minute unless told where it ends, and this film ends first
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Skip intro' })).toBeVisible();
    await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
    await intro.getByRole('button', { name: 'Clear' }).click();
    await expect(intro).toContainText('None, cleared by hand');
    await intro.getByRole('button', { name: 'Automatic' }).click();
    await expect(intro).toContainText('None found');
  } finally {
    await db.query(`update app_user set roles = '{request}' where username = $1`, [username]);
    await db.query(`delete from file_marker m using file f where f.id = m.file_id and f.work_id = $1`, [film]); // if it stopped part way
    await db.query(`update file set markers_fixed = '{}' where work_id = $1`, [film]);
    await db.end();
  }
});

test('someone who chose to skip intros has them skipped once, with a way back', async ({ page }) => {
  await signIn(page);
  const choose = (skipIntro: string) => page.request.patch('/api/me/playback-preferences', { data: { skipIntro } });
  expect((await choose('auto')).ok()).toBeTruthy();
  try {
    await open(page, marked);
    await playing(page);
    await expect(page.getByRole('status').filter({ hasText: 'Skipped the intro' })).toBeVisible({ timeout: 15_000 }); // after the four-second cold open
    expect(await time(page)).toBeGreaterThanOrEqual(12);
    await page.keyboard.press(' ');
    await page.getByRole('button', { name: 'Watch it' }).click();
    await expect.poll(() => time(page)).toBeLessThan(6);
    // Back in the intro on purpose: it is not skipped again, and the button is there instead.
    await expect(page.getByRole('button', { name: 'Skip intro' })).toBeVisible();
  } finally {
    await choose('ask');
  }
});

// Chromecast, as far as it can be shown without one: Google's Cast sender is replaced by a stand-in that records what
// the player hands it. What a real Chromecast then does with that link is not tested here.
const fakeCastSender = `
  window.__cast = { loaded: null, toggled: 0, sought: null, listeners: {} };
  const fire = (name) => (window.__cast.listeners[name] || []).forEach((f) => f());
  const player = { currentTime: 0, isPaused: false, isConnected: true };
  window.__cast.player = player;
  window.__cast.fire = fire;
  window.chrome = window.chrome || {};
  window.chrome.cast = {
    AutoJoinPolicy: { ORIGIN_SCOPED: 'origin_scoped' },
    media: {
      DEFAULT_MEDIA_RECEIVER_APP_ID: 'CC1AD845', HlsSegmentFormat: { FMP4: 'fmp4' }, HlsVideoSegmentFormat: { FMP4: 'fmp4' },
      MediaInfo: function (url, type) { this.contentId = url; this.contentType = type; },
      GenericMediaMetadata: function () {},
      LoadRequest: function (media) { this.media = media; },
    },
  };
  const session = {
    loadMedia: async (request) => { window.__cast.loaded = JSON.parse(JSON.stringify(request)); player.currentTime = request.currentTime; },
    getCastDevice: () => ({ friendlyName: 'Living room' }),
  };
  const context = { setOptions() {}, requestSession: async () => null, getCurrentSession: () => session, endCurrentSession() { player.isConnected = false; fire('connected'); } };
  window.cast = { framework: {
    CastContext: { getInstance: () => context },
    RemotePlayer: function () { return player; },
    RemotePlayerController: function () {
      this.addEventListener = (name, f) => { (window.__cast.listeners[name] = window.__cast.listeners[name] || []).push(f); };
      this.playOrPause = () => { window.__cast.toggled++; player.isPaused = !player.isPaused; fire('paused'); };
      this.seek = () => { window.__cast.sought = player.currentTime; fire('time'); };
    },
    RemotePlayerEventType: { CURRENT_TIME_CHANGED: 'time', IS_PAUSED_CHANGED: 'paused', IS_CONNECTED_CHANGED: 'connected', PLAYER_STATE_CHANGED: 'state' },
  } };
  window.__onGCastApiAvailable(true);
`;

test('casting: Google’s script loads only when the cast menu is opened, and the device is handed a link that plays with no sign-in', async ({ page, playwright }) => {
  let asked = 0;
  await page.route('https://www.gstatic.com/**', (route) => { asked++; return route.fulfill({ contentType: 'text/javascript', body: fakeCastSender }); });
  await page.addInitScript(() => { (window as unknown as { chrome?: object }).chrome ??= {}; });
  await open(page, film);
  await playing(page);
  await page.keyboard.press(' ');
  await page.keyboard.press('2'); // six seconds in
  expect(asked).toBe(0);
  await page.getByRole('button', { name: 'Play on another screen' }).click();
  const menu = page.getByRole('dialog', { name: 'Play on another screen' });
  if (await safari(page)) {
    // As Safari: AirPlay is the browser's own, so it is what is offered, and Google's script is never fetched.
    await expect(menu.getByRole('button', { name: 'AirPlay' })).toBeEnabled();
    await expect(menu.getByRole('button', { name: 'Chromecast' })).toHaveCount(0);
    expect(asked).toBe(0);
    return;
  }
  await expect(menu).toContainText('loaded from gstatic.com when this list is opened');
  await expect(menu.getByRole('button', { name: 'Chromecast' })).toBeEnabled();
  expect(asked).toBe(1);

  // The test server listens on this computer only, so no device could reach it: said plainly, and nothing is cast.
  await menu.getByRole('button', { name: 'Chromecast' }).click();
  await expect(menu.getByRole('alert')).toContainText('only listening on this computer');
  expect(await page.evaluate(() => (window as unknown as { __cast: { loaded: unknown } }).__cast.loaded)).toBeNull();

  // Reached by an address on the network (as a proxy in front of Muse would say), the device gets a link there.
  await page.route('**/api/video/cast', (route) => route.continue({ headers: { ...route.request().headers(), 'x-forwarded-host': '192.168.1.50:4100' } }));
  await menu.getByRole('button', { name: 'Chromecast' }).click();
  await expect(page.getByText('Playing on Living room', { exact: true })).toBeVisible({ timeout: 20_000 });
  const loaded = await page.evaluate(() => (window as unknown as { __cast: { loaded: { currentTime: number; autoplay: boolean; media: { contentId: string; contentType: string; hlsSegmentFormat?: string } } } }).__cast.loaded);
  expect(loaded.currentTime).toBeGreaterThanOrEqual(5.5);
  expect(loaded.autoplay).toBe(true);
  // This film is VP9 in WebM, which a cast device is not counted on to play: it gets a converted stream.
  expect(loaded.media.contentType).toBe('application/vnd.apple.mpegurl');
  expect(loaded.media.hlsSegmentFormat).toBe('fmp4');
  const link = new URL(loaded.media.contentId);
  expect(link.origin).toBe('http://192.168.1.50:4100');
  const device = await playwright.request.newContext({ baseURL: APP }); // no cookie, like the device
  const playlist = await device.get(link.pathname);
  expect(playlist.status()).toBe(200);
  expect(await playlist.text()).toContain('#EXTM3U');
  expect((await device.get(link.pathname.replace('index.m3u8', 'init.mp4'))).status()).toBe(200);

  // The player's own controls drive the device, and its place is the one shown.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Pause' }).click();
  expect(await page.evaluate(() => (window as unknown as { __cast: { toggled: number } }).__cast.toggled)).toBe(1);
  await page.evaluate(() => { const c = (window as unknown as { __cast: { player: { currentTime: number }; fire: (n: string) => void } }).__cast; c.player.currentTime = 14; c.fire('time'); });
  await expect(page.locator('.pl-time')).toContainText('0:14');

  // Back in this browser, where the device left off; the link the device had ends with its stream.
  await page.getByRole('button', { name: 'Play here again' }).click();
  await expect(page.getByText('Playing on Living room', { exact: true })).toHaveCount(0);
  await expect.poll(() => time(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(13.5);
  await expect.poll(async () => (await device.get(link.pathname)).status()).toBe(404);
  await device.dispose();
});

test('the chapter list has a picture for each chapter, and a long file with none is offered in equal parts', async ({ page }) => {
  await open(page, marked);
  await playing(page);
  await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
  const menu = page.getByRole('dialog', { name: 'Quality, audio, subtitles and speed' });
  const chapters = menu.locator('section', { has: page.getByRole('heading', { name: 'Chapters' }) });
  await expect(chapters.getByRole('button')).toHaveCount(4);
  // The pictures are made the first time a file is played, so they arrive a little after the list does.
  await expect(chapters.locator('.pl-place-shot')).toHaveCount(4, { timeout: 30_000 });
  const shots = await chapters.locator('.pl-place-shot').evaluateAll((all) => all.map((e) => { const c = getComputedStyle(e); return { image: c.backgroundImage, at: c.backgroundPosition, size: c.backgroundSize, width: e.getBoundingClientRect().width }; }));
  for (const shot of shots) { expect(shot.image).toContain('/trickplay/'); expect(shot.width).toBe(96); expect(shot.size).toMatch(/^960px/); } // ten across, each 96 wide
  // The sheet they are cut from is really there.
  expect((await page.request.get(new URL(/url\("?([^")]+)/.exec(shots[0]!.image)![1]!, page.url()).href)).status()).toBe(200);
  expect(new Set(shots.map((x) => x.at)).size).toBe(3); // a picture is kept every ten seconds, and the first two chapters start inside one
  await chapters.getByRole('button', { name: /The story/ }).click();
  await expect.poll(() => time(page)).toBeGreaterThanOrEqual(12);

  await open(page, long);
  await expect(video(page)).toHaveJSProperty('readyState', 4);
  await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
  const parts = page.getByRole('dialog', { name: 'Quality, audio, subtitles and speed' }).locator('section', { has: page.getByRole('heading', { name: 'Jump to' }) });
  await expect(parts.getByRole('button')).toHaveCount(8);
  await parts.getByRole('button').nth(4).click(); // the fifth of eight: half way
  await expect.poll(() => time(page)).toBeGreaterThanOrEqual(625);
  // A short film with no chapters is offered nothing.
  await open(page, film);
  await expect(video(page)).toHaveJSProperty('readyState', 4);
  await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
  await expect(page.getByRole('heading', { name: 'Speed' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Jump to' })).toHaveCount(0);
});

test('subtitles remembered by one code for a language are found under another', async ({ page }) => {
  await signIn(page);
  // Kept as "spa" (as a track inside a file says it); this episode's Spanish is a file beside it named ".es.srt".
  expect((await page.request.put(`/api/works/${show}/playback-choice`, { data: { subtitleLanguage: 'spa' } })).ok()).toBeTruthy();
  try {
    await page.goto(`/#/play/${show}/${showFirst}`);
    await expect(video(page)).toHaveJSProperty('readyState', 4);
    await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
    await expect(page.getByRole('radio', { name: /Spanish/ })).toBeChecked();
  } finally {
    await page.request.put(`/api/works/${show}/playback-choice`, { data: { subtitleLanguage: null } }); // as it was, for the tests after this
  }
});

test('on a phone: the controls fit, a tap shows and hides them, two taps skip, and the menu is a sheet', async ({ page, browser }) => {
  await signIn(page);
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, storageState: await page.context().storageState() });
  const p = await phone.newPage();
  await p.goto(`/#/play/${film}`);
  await expect(video(p)).toHaveJSProperty('readyState', 4);
  if (await video(p).evaluate((v: HTMLVideoElement) => v.paused)) await p.getByRole('button', { name: 'Play', exact: true }).first().tap();
  await expect(video(p)).toHaveJSProperty('paused', false);

  // Every button is on the screen and big enough for a finger; the sound is left to the phone's own buttons.
  const boxes = await p.locator('.pl-row .pl-icon:visible').evaluateAll((all) => all.map((b) => { const r = b.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height }; }));
  expect(boxes.length).toBeGreaterThanOrEqual(5);
  for (const b of boxes) {
    expect(b.left).toBeGreaterThanOrEqual(0);
    expect(b.right).toBeLessThanOrEqual(390);
    expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(44);
  }
  expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await expect(p.getByRole('button', { name: 'Mute' })).toBeHidden();

  // The controls go away by themselves; a tap on the picture brings them back without pausing, and another puts them away.
  const player = p.locator('.pl');
  await expect(player).toHaveAttribute('data-hidden', 'true', { timeout: 8000 });
  await p.touchscreen.tap(195, 300);
  await expect(player).not.toHaveAttribute('data-hidden', 'true');
  await expect(video(p)).toHaveJSProperty('paused', false);
  await p.touchscreen.tap(195, 300);
  await expect(player).toHaveAttribute('data-hidden', 'true');
  await expect(video(p)).toHaveJSProperty('paused', false);

  // Two quick taps on the left of the picture go back ten seconds.
  await video(p).evaluate((v: HTMLVideoElement) => { v.currentTime = 21; });
  await expect.poll(() => time(p)).toBeGreaterThan(20.5);
  await p.touchscreen.tap(50, 300);
  await p.touchscreen.tap(50, 300);
  await expect.poll(() => time(p)).toBeLessThan(15);
  expect(await time(p)).toBeGreaterThan(10);

  // The menu is a sheet across the bottom, and a tap on the picture above it puts it away.
  await p.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).tap();
  const sheet = p.getByRole('dialog', { name: 'Quality, audio, subtitles and speed' });
  const box = (await sheet.boundingBox())!;
  expect(box.x).toBe(0);
  expect(box.width).toBe(390);
  expect(Math.round(box.y + box.height)).toBe(844);
  await p.touchscreen.tap(195, 120);
  await expect(sheet).toBeHidden();
  await phone.close();
});

// These two cut the stream's requests from the test, which only reaches requests the page makes itself: once the
// app's service worker has the page they go through it instead, so it is kept out.
test.describe('when the stream breaks off', () => {
  test.use({ serviceWorkers: 'block' });

  test('a file whose connection drops carries on from the same place, and after giving up it can be tried again', async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, film);
    await playing(page);
    await page.keyboard.press('4');
    await expect.poll(() => time(page)).toBeGreaterThan(11.5);
    // The connection is cut and the browser lets go of the file.
    const cut = async () => {
      await page.route('**/api/video/files/*/stream', (r) => r.abort());
      await video(page).evaluate((v: HTMLVideoElement) => v.load());
    };
    await cut();
    const trying = page.getByRole('status').filter({ hasText: 'Trying again from the same place' });
    await expect(trying).toBeVisible();
    await expect(page.getByRole('heading', { name: 'This stopped playing' })).toHaveCount(0);
    await page.unroute('**/api/video/files/*/stream');
    await playing(page);
    expect(await time(page)).toBeGreaterThan(11.5);
    await expect(trying).toBeHidden();

    // It stays cut: after a few tries the player says so, keeps the place, and one button starts it again there.
    await cut();
    await expect(page.getByRole('heading', { name: 'This stopped playing' })).toBeVisible({ timeout: 40_000 });
    await page.unroute('**/api/video/files/*/stream');
    await page.getByRole('button', { name: 'Try again' }).click();
    await playing(page);
    expect(await time(page)).toBeGreaterThan(11.5);
  });

  test('a converted stream that dies part way is started again where it stopped', async ({ page }) => {
    test.setTimeout(240_000); // it plays what it has, waits for the stream to give up on the next piece, and starts another
    await signIn(page);
    await page.goto('/');
    if (await safari(page)) expect(await converts(page)).toBe(true); // never skipped where Safari's own way is what is tested
    test.skip(!(await converts(page)), 'this browser plays nothing Muse converts to');
    // The first two pieces arrive and every later one fails, as when the converter dies under the stream.
    let dead = true; // (the first two: Safari wants a second piece in hand before it starts, and a browser may ask for one twice)
    const served = new Set<string>();
    const starts: number[] = [];
    page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/video/transcodes')) starts.push((r.postDataJSON() as { startMs: number }).startMs); });
    await page.route(/\/api\/video\/transcodes\/[\w-]+\/\d+\.m4s/, (r) => (dead && !served.has(r.request().url()) && (served.size >= 2 || !served.add(r.request().url())) ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Muse could not convert this part of the file."}' }) : r.continue()));
    const seen: string[] = [];
    page.on('response', (r) => { if (r.url().includes('/api/video/transcodes')) seen.push(`${r.request().method()} ${r.url().split('/api/video/transcodes')[1]} ${r.status()}`); });
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') seen.push(`console ${m.text().slice(0, 200)}`); });
    await page.goto(`/#/play/${surround}`);
    await playing(page);
    await expect(page.getByRole('status').filter({ hasText: 'Trying again from the same place' })).toBeVisible({ timeout: 120_000 }).catch(async (e: Error) => {
      // What the page was doing instead, for the log of a run that cannot be watched.
      const v = await video(page).evaluate((el: HTMLVideoElement) => `t=${el.currentTime} ready=${el.readyState} paused=${el.paused} ended=${el.ended} dur=${el.duration} buffered=${el.buffered.length ? el.buffered.end(el.buffered.length - 1) : 0}`).catch((x: Error) => x.message);
      throw new Error(`${e.message.split('\n')[0]} | the page said: ${(await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 400)} | video ${v} | starts ${starts.join(',')} | ${seen.join(' ; ')}`);
    });
    dead = false;
    // A new stream is asked for from where the last one stopped (an earlier test may have left a place to resume
    // from, so that is measured from where this one began), and it plays.
    await expect.poll(() => starts.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
    expect(starts.at(-1)).toBeGreaterThan(starts[0]! + 1000);
    await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 60_000 });
    await playing(page);
    expect(await time(page)).toBeGreaterThan(starts[0]! / 1000 + 1);
    await expect(page.getByRole('heading', { name: 'This stopped playing' })).toHaveCount(0);
  });
});

test('an admin changes a film’s title and overview on its page, and they stay through a refresh', async ({ page }) => {
  await signIn(page);
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  const entry = async () => (await (await page.request.get(`/api/works/${film}`)).json()).entry as { title: string; custom?: { title?: string; overview?: string } };
  const was = (await entry()).title;
  try {
    await db.query(`update app_user set roles = '{admin}' where username = $1`, [username]);
    await page.goto(`/#/work/${film}`);
    await page.getByRole('button', { name: 'Edit details' }).click();
    const sheet = page.getByRole('dialog', { name: `Details of ${was}` });
    await sheet.getByLabel('Title').fill('The long way home');
    await sheet.getByLabel('Overview').fill('Two friends walk back from the coast.');
    await sheet.getByRole('button', { name: 'Save details' }).click();
    await expect(page.getByText('Saved. Your details are kept when the title is refreshed.')).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Details of The long way home' })).toContainText('Yours, kept when the title is refreshed.');
    expect((await page.request.post(`/api/works/${film}/refresh`)).ok()).toBe(true);
    expect((await entry()).custom).toEqual({ title: 'The long way home', overview: 'Two friends walk back from the coast.' });
    expect((await entry()).title).toBe('The long way home');
  } finally {
    // Back as it was for anything that runs after this; the catalogue's title comes back at once.
    await page.request.patch(`/api/works/${film}`, { data: { custom: { title: null, overview: null } } });
    expect((await entry()).title).toBe(was);
    await db.query(`update app_user set roles = '{request}' where username = $1`, [username]);
    await db.end();
  }
});

test('another version of a film is chosen in the player, carries on from the same place, and is the one resumed', async ({ page }) => {
  await open(page, versions);
  await playing(page);
  await expect(video(page)).toHaveJSProperty('videoWidth', 320);
  await page.keyboard.press('5');
  await expect.poll(() => time(page)).toBeGreaterThan(14.5);
  await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
  const choice = page.getByRole('radiogroup', { name: 'Version' });
  await expect(choice.getByRole('radio', { name: /^180p/ })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('k'); // paused, and it stays so
  await expect(video(page)).toHaveJSProperty('paused', true);
  await choice.getByRole('radio', { name: /^90p/ }).click();
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.videoWidth).catch(() => 0)).toBe(160);
  await expect.poll(() => time(page)).toBeGreaterThan(13);
  await expect(video(page)).toHaveJSProperty('paused', true);
  await page.keyboard.press('k');
  await playing(page);
  await page.goto('/#/library');
  await expect(video(page)).toHaveCount(0);
  // Part way through it, so it is that file which plays on.
  await open(page, versions);
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.videoWidth).catch(() => 0)).toBe(160);
});

test('the sleep timer pauses when its time is up, and at the end of an episode nothing follows', async ({ page }) => {
  await page.clock.install();
  await open(page, `${show}/${showFirst}`);
  await playing(page);
  const menu = page.getByRole('button', { name: 'Quality, audio, subtitles and speed' });
  await menu.click();
  const sleep = page.getByRole('radiogroup', { name: 'Sleep timer' });
  await sleep.getByRole('radio', { name: '15 minutes' }).click();
  await expect(sleep.getByRole('status')).toHaveText(/^Pauses at /);
  await page.keyboard.press('0'); // from the start, so the episode does not end first
  await page.clock.fastForward('15:01');
  await expect(video(page)).toHaveJSProperty('paused', true);
  await expect(sleep.getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true');
  await sleep.getByRole('radio', { name: 'At the end of this episode' }).click();
  await menu.click();
  await page.keyboard.press('9');
  await page.keyboard.press('k');
  await expect(video(page)).toHaveJSProperty('ended', true, { timeout: 15_000 });
  await expect(page.getByText('Stopped by the sleep timer')).toBeVisible();
  await expect(page.getByText(/^Up next in/)).toHaveCount(0);
});

test('a season is shuffled into a queue of all its episodes', async ({ page }) => {
  await signIn(page);
  await page.goto(`/#/work/${show}/season/1`);
  await page.getByRole('button', { name: 'Shuffle season' }).click();
  await playing(page);
  await page.getByRole('button', { name: 'Quality, audio, subtitles and speed' }).click();
  const queue = page.locator('.pl-queue');
  await expect(queue.getByRole('heading')).toHaveText('Queue: Colour Bars, shuffled');
  expect((await queue.locator('li').allInnerTexts()).map((t) => /Part (\d)/.exec(t)?.[1]).sort()).toEqual(['1', '2']);
});

test.describe('with nothing between the page and its requests', () => {
// (After a reload the app's service worker makes the requests, and WebKit does not show those to the test.)
test.use({ serviceWorkers: 'block' });
test('an admin finds subtitles online from the player, and they show at once; nobody else is offered it', async ({ page }) => {
  await open(page, film);
  await playing(page);
  const menu = page.getByRole('button', { name: 'Quality, audio, subtitles and speed' });
  await menu.click();
  await expect(page.getByRole('button', { name: 'Find subtitles online' })).toHaveCount(0);

  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  // The provider is stood in for; the file its download leaves beside the video is real, and Muse finds and sends it.
  const asked: string[] = [];
  let there = false;
  await page.route('**/api/works/*/subtitles/search?*', (r) => {
    asked.push(new URL(r.request().url()).searchParams.get('language')!);
    return r.fulfill({ json: { results: asked.length === 1 ? [] : [{ id: 'opensubtitles:1', provider: 'opensubtitles', release: 'Test Pattern', language: 'fr', format: 'srt', hearingImpaired: true, downloadCount: 1200, ratings: 0, fromTrusted: true }] } });
  });
  await page.route('**/api/works/*/subtitles/download', async (r) => {
    const body = r.request().postDataJSON() as { force?: boolean; candidateId: string };
    if (there && !body.force) return r.fulfill({ status: 409, json: { error: 'Subtitle file already exists. Confirm to replace it.', exists: true } });
    await writeFile(join(dir, `${basename(filmPath).replace(/\.\w+$/, '')}.fr.srt`), `1\n00:00:00,000 --> 00:00:30,000\n${there ? 'Deuxième' : 'Première'} version\n`);
    there = true;
    return r.fulfill({ json: { ok: true } });
  });
  try {
    await db.query(`update app_user set roles = '{admin}' where username = $1`, [username]);
    await page.reload();
    await playing(page);
    await menu.click();
    await page.getByRole('button', { name: 'Find subtitles online' }).click();
    const find = page.getByRole('group', { name: 'Find subtitles online' });
    await expect(find.getByRole('status')).toHaveText('None found in this language.');
    await find.getByRole('combobox', { name: 'Find in' }).selectOption('fr');
    await expect(find.getByRole('status')).toHaveText('1 found');
    expect(asked).toEqual(['en', 'fr']);
    await find.getByRole('button', { name: /^Test Pattern/ }).click();
    const chosen = page.getByRole('radiogroup', { name: 'Subtitles', exact: true }).getByRole('radio', { name: /^French/ });
    await expect(chosen).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.pl-cues')).toContainText('Première version');
    // A second one for the same language is asked about first, and is what shows once it has replaced the first.
    await page.getByRole('button', { name: 'Find subtitles online' }).click();
    await find.getByRole('button', { name: /^Test Pattern/ }).click();
    await find.getByRole('button', { name: 'Replace it' }).click();
    await expect(page.locator('.pl-cues')).toContainText('Deuxième version');
  } finally {
    await db.query(`update app_user set roles = '{request}' where username = $1`, [username]);
    await db.end();
    await rm(join(dir, `${basename(filmPath).replace(/\.\w+$/, '')}.fr.srt`), { force: true });
  }
});
});
