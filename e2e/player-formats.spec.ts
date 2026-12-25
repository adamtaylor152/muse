// What direct plays: for each kind of file, the browser under test is asked whether it plays it, and Muse must agree.
// Where the browser says yes the file is played as it is; where it says no Muse names the reason and converts it. The
// clips are generated here (a test pattern and a tone).
import { expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashPassword, hashToken } from '../apps/server/src/auth.ts';
import { resolveBin } from '../apps/server/src/bins.ts';

test.use({ serviceWorkers: 'block' }); // it hides the page's requests from the test
test.describe.configure({ timeout: 90_000 });

const x265 = (more = '') => ['-c:v', 'libx265', '-preset', 'ultrafast', '-tag:v', 'hvc1', '-x265-params', `log-level=error${more}`];
const hdr10 = ['-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc'];
const av1 = ['-c:v', 'libsvtav1', '-preset', '12'];
const h264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
const small = '320x180', uhd = '3840x2160';
const sound = (codec: string, channels: number) => ['-c:a', codec, '-ac', String(channels), ...(codec === 'flac' || codec === 'libopus' ? ['-strict', '-2'] : [])];
/** `asks`: what the browser has to say yes to for the file to play as it is. */
const CLIPS = [
  { name: 'H.264 in 4K', size: uhd, args: [...h264, ...sound('aac', 2)], asks: ['video/mp4; codecs="avc1.640033"'] },
  { name: 'HEVC', size: small, args: [...x265(), '-pix_fmt', 'yuv420p', ...sound('aac', 2)], asks: ['video/mp4; codecs="hvc1.1.6.L120.90"'] },
  { name: 'HEVC in 4K HDR10', size: uhd, args: [...x265(':hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400'), '-pix_fmt', 'yuv420p10le', ...hdr10, ...sound('aac', 2)], asks: ['video/mp4; codecs="hvc1.2.4.L150.90"'], pq: true },
  { name: 'AV1', size: small, args: [...av1, '-pix_fmt', 'yuv420p', ...sound('aac', 2)], asks: ['video/mp4; codecs="av01.0.08M.08"'] },
  { name: 'AV1 in 4K HDR10', size: uhd, args: [...av1, '-pix_fmt', 'yuv420p10le', ...hdr10, ...sound('aac', 2)], asks: ['video/mp4; codecs="av01.0.12M.10"'], pq: true },
  { name: 'VP9 in HDR10', ext: 'webm', size: small, args: ['-c:v', 'libvpx-vp9', '-profile:v', '2', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuv420p10le', ...hdr10, ...sound('libopus', 2)], asks: ['video/webm; codecs="vp09.02.40.10.01.09.16.09.00"'], pq: true },
  { name: 'AAC 5.1', size: small, args: [...h264, ...sound('aac', 6)], asks: ['video/mp4; codecs="avc1.640028"', 'audio/mp4; codecs="mp4a.40.2"'] },
  { name: 'FLAC 5.1', size: small, args: [...h264, ...sound('flac', 6)], asks: ['video/mp4; codecs="avc1.640028"', 'audio/mp4; codecs="flac"'] },
  { name: 'Opus 5.1', size: small, args: [...h264, ...sound('libopus', 6)], asks: ['video/mp4; codecs="avc1.640028"', 'audio/webm; codecs="opus"'] }, // (WebKit says no to Opus in MP4 and plays it)
  { name: 'Dolby Digital Plus 5.1', size: small, args: [...h264, ...sound('eac3', 6)], asks: ['video/mp4; codecs="avc1.640028"', 'audio/mp4; codecs="ec-3"'] },
];

let dir: string;
let cookie: { name: string; value: string; url: string };
const ids: Record<string, string> = {};

test.beforeAll(async () => {
  test.setTimeout(180_000);
  dir = await mkdtemp(join(tmpdir(), 'muse-e2e-formats-'));
  const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
  const db = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await db.connect();
  const { rows: [me] } = await db.query(`insert into app_user (username, password_hash, roles, onboarded_at) values ($1, $2, '{request}', now()) returning id`, [`e2e_formats_${crypto.randomUUID().slice(0, 8)}`, await hashPassword(crypto.randomUUID())]);
  cookie = { name: 'muse_session', value: crypto.randomUUID(), url: `http://127.0.0.1:${process.env.E2E_PORT}` };
  await db.query(`insert into session (token, user_id, expires_at) values ($1, $2, now() + interval '1 day')`, [hashToken(cookie.value), me.id]);
  for (const c of CLIPS) {
    const path = join(dir, `${c.name}.${'ext' in c ? c.ext : 'mp4'}`);
    execFileSync(resolveBin('ffmpeg'), ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${c.size}:rate=5:duration=8`, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', '-map', '0:v', '-map', '1:a', ...c.args, '-g', '10', '-movflags', '+faststart', path], { stdio: ['ignore', 'ignore', 'inherit'] });
    ids[c.name] = (await db.query(`insert into work (kind, title, year, added_at) values ('movie', $1, 2024, now()) returning id`, [c.name])).rows[0].id;
    await db.query(`insert into file (work_id, path, size) values ($1, $2, 1000)`, [ids[c.name], path]);
  }
  await db.end();
});
test.afterAll(async () => rm(dir, { recursive: true, force: true }));

const video = (page: Page) => page.locator('video.pl-video');
type Answer = { decision: string; reasons: { code: string }[] };
/** Opens a title and gives back every decision Muse makes for it. */
async function open(page: Page, name: string) {
  await page.context().addCookies([cookie]);
  const answers: Answer[] = [];
  page.on('response', async (r) => { if (r.url().endsWith('/api/playback/decision')) answers.push(await r.json()); });
  await page.goto(`/#/play/${ids[name]}`);
  return answers;
}
async function plays(page: Page) {
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 40_000 }).toBeGreaterThanOrEqual(3);
  if (await video(page).evaluate((v: HTMLVideoElement) => v.paused && !v.ended)) await page.keyboard.press('k');
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 20_000 }).toBeGreaterThan(0.3);
}

for (const clip of CLIPS) {
  test(`${clip.name}: played as it is where the browser says it can be`, async ({ page }) => {
    const answers = await open(page, clip.name);
    await expect.poll(() => answers.length).toBeGreaterThan(0);
    const says = await page.evaluate(async ({ asks, pq }) => {
      const v = document.createElement('video');
      if (!asks.every((t) => v.canPlayType(t) !== '')) return false;
      if (!pq) return true;
      try { return (await navigator.mediaCapabilities.decodingInfo({ type: 'file', video: { contentType: asks[0]!, width: 1920, height: 1080, bitrate: 1e7, framerate: 24, transferFunction: 'pq' } })).supported; } catch { return true; }
    }, { asks: clip.asks, pq: 'pq' in clip });
    test.info().annotations.push({ type: 'direct play', description: String(says) });
    console.log(`FORMAT ${test.info().project.name} | ${clip.name} | ${says ? 'direct' : answers[0]!.reasons.map((r) => r.code).join(',')}`);
    if (says) expect(answers[0]).toMatchObject({ decision: 'direct play', reasons: [] });
    else expect(answers[0]!.reasons.map((r) => r.code).filter((code) => !code.endsWith('-copy'))).toEqual([clip.asks.some((a) => a.includes('ec-3')) ? 'audio-codec' : expect.stringMatching(/^(video-codec|hdr)$/)]);
    await plays(page);
    const got = await video(page).evaluate((v: HTMLVideoElement) => ({ src: v.currentSrc, width: v.videoWidth }));
    if (says) expect(got).toEqual({ src: expect.stringMatching(/\/stream$/), width: Number(clip.size.split('x')[0]) });
    else expect(got.src).not.toMatch(/\/stream$/);
    expect(answers).toHaveLength(1); // it never had to ask again
  });
}

test('a file that was said to play and does not is repackaged, and converted if that does not play either', async ({ page }) => {
  test.setTimeout(150_000); // Safari says nothing about a stream it cannot play: it is given 70 seconds
  // The file, and then the first converted stream, arrive as something no browser can decode.
  let streams = 0;
  await page.route('**/api/video/files/*/stream', (r) => r.fulfill({ status: 200, contentType: 'video/mp4', body: 'not a video' }));
  await page.route(/\/api\/video\/transcodes$/, async (r) => { streams++; await r.continue(); });
  await page.route(/\/api\/video\/transcodes\/[\w-]+\/(init\.mp4|\d+\.m4s)/, (r) => (streams < 2 ? r.fulfill({ status: 200, contentType: 'video/mp4', body: 'not a video' }) : r.continue()));
  const answers = await open(page, 'AAC 5.1');
  await expect.poll(() => answers.map((a) => a.decision), { timeout: 110_000 }).toEqual(['direct play', 'remux', 'transcode']);
  await plays(page);
  expect(answers[2]!.reasons.map((r) => r.code)).toContain('refused');
});

test('a file that could not be fetched at first is tried again as it is', async ({ page }) => {
  // The first request fails, as when the server is just back: nothing is converted for that.
  let asked = 0;
  await page.route('**/api/video/files/*/stream', (r) => (++asked === 1 ? r.fulfill({ status: 502, body: 'bad gateway' }) : r.continue()));
  const answers = await open(page, 'AAC 5.1');
  await plays(page);
  expect(answers.map((a) => a.decision)).toEqual(['direct play']);
  expect(await video(page).evaluate((v: HTMLVideoElement) => v.currentSrc)).toMatch(/\/stream$/);
});
