// Media Ops Power Suite integration tests:
// 1. Direct-Play Media Optimizer (audit, atomic remux/compat-audio, integrity check)
// 2. Bazarr-grade Subtitle Studio pulling from MUSE Aggregator API (search, download, clean HI/ads, ±ms shift, extract)
// 3. Private Tracker Resilience (H&R floor protection, Indexer Health/Budgets/Cooldowns, Auto-Unpack ZIP)
// 4. Unified Bulk Library Editor (on-disk root folder move, bulk monitor-preset)
// 5. Custom Automation Hooks (templated JSON webhook + local script runner + run logs)
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { AGGREGATOR_HEADER } from '@muse/cache';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { dispatchAutomationHooks } from '../src/hooks.ts';
import { canQueryIndexer, evaluateHitAndRun, recordIndexerCall, reserveIndexerSlot } from '../src/indexer-health.ts';
import { migrate } from '../src/migrate.ts';
import { cleanSubtitleContent, shiftSubtitleContent } from '../src/subtitles.ts';
import { unpackDownloadArchives } from '../src/unpack.ts';

const url = process.env.DATABASE_URL;
const skip = !url && 'DATABASE_URL not set';
let db: pg.Pool;
let schema = '';
let workDir = '';

function makeZip(entries: { name: string; data: Buffer; corruptCrc?: boolean; symlink?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const cds: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const comp = deflateRawSync(e.data);
    const crc = e.corruptCrc ? ((crc32(e.data) ^ 0xffffffff) >>> 0) : (crc32(e.data) >>> 0);
    const local = Buffer.alloc(30 + nameBuf.length + comp.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    comp.copy(local, 30 + nameBuf.length);
    locals.push(local);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0314, 4); // Unix made-by
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(((e.symlink ? 0o120777 : 0o100644) << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cds.push(cd);
    offset += local.length;
  }
  const cdBuf = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

before(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'muse-ops-suite-'));
  if (!url) return;
  schema = `test_ops_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`create schema ${schema}`);
  await admin.end();
  db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const c = await db.connect();
  try { await migrate(c); } finally { c.release(); }
});

after(async () => {
  await rm(workDir, { recursive: true, force: true });
  if (!db) return;
  await db.end();
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`drop schema if exists ${schema} cascade`);
  await admin.end();
});

test('pure helpers: subtitle HI/ad cleaning, ±ms timestamp shifting, and safe ZIP archive unpack', async () => {
  const dirty = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    '[music playing]',
    'PAUL: The sleeper must awaken.',
    '',
    '2',
    '00:00:05,500 --> 00:00:07,000',
    'Advertise your product or brand here - OpenSubtitles.org',
    '',
    '3',
    '00:00:10,000 --> 00:00:12,250',
    '(sighs) Fear is the mind-killer.',
    '',
  ].join('\n');

  const cleaned = cleanSubtitleContent(dirty);
  assert.equal(cleaned.removedCues, 1);
  assert.ok(cleaned.content.includes('The sleeper must awaken.'));
  assert.ok(!cleaned.content.includes('PAUL:'));
  assert.ok(!cleaned.content.includes('[music playing]'));
  assert.ok(!cleaned.content.includes('OpenSubtitles.org'));
  const ad = cleanSubtitleContent(['1', '00:00:01,000 --> 00:00:02,000', 'Downloaded from ExampleSite Subtitles', '', '2', '00:00:03,000 --> 00:00:04,000', 'Hello there.', ''].join('\n'));
  assert.equal(ad.removedCues, 1);
  assert.ok(ad.content.includes('Hello there.'));
  // A cue that is only "<name> Subtitles" is a watermark; dialogue that mentions subtitles is kept.
  const mark = cleanSubtitleContent(['1', '00:00:01,000 --> 00:00:02,000', 'ExampleSite Subtitles', '', '2', '00:00:03,000 --> 00:00:04,000', 'Turn the subtitles on, please.', ''].join('\n'));
  assert.equal(mark.removedCues, 1);
  assert.ok(mark.content.includes('Turn the subtitles on, please.'));
  assert.ok(cleaned.content.includes('Fear is the mind-killer.'));

  const shifted = shiftSubtitleContent(cleaned.content, 1500);
  assert.equal(shifted.shiftedCues, 2);
  assert.ok(shifted.content.includes('00:00:02,500 --> 00:00:04,500'));
  assert.ok(shifted.content.includes('00:00:11,500 --> 00:00:13,750'));

  // WebVTT timestamps without hours also shift properly
  const vttShifted = shiftSubtitleContent('WEBVTT\n\n00:01.000 --> 00:03.000\nHello\n', 1500);
  assert.equal(vttShifted.shiftedCues, 1);
  assert.ok(vttShifted.content.includes('00:02.500 --> 00:04.500'));

  // H&R requires BOTH minSeedRatio AND minSeedTimeMinutes when both are configured
  assert.equal(evaluateHitAndRun(2.0, 60, { minSeedRatio: 1.0, minSeedTimeMinutes: 240 }).protected, true);
  assert.equal(evaluateHitAndRun(0.5, 300, { minSeedRatio: 1.0, minSeedTimeMinutes: 240 }).protected, true);
  assert.equal(evaluateHitAndRun(1.0, 240, { minSeedRatio: 1.0, minSeedTimeMinutes: 240 }).protected, false);

  // Auto-unpack test with zip-slip, symlink, and CRC-32 guards
  const dlDir = await mkdtemp(join(workDir, 'dl-zip-'));
  const zipPath = join(dlDir, 'release.zip');
  await writeFile(zipPath, makeZip([
    { name: '../escaped.mkv', data: Buffer.from('evil') },
    { name: 'link.mkv', data: Buffer.from('/etc/passwd'), symlink: true },
    { name: 'Dune.2021.mkv', data: Buffer.from('valid-mkv-bytes') },
  ]));
  const unpacked = await unpackDownloadArchives(dlDir);
  assert.ok(unpacked);
  assert.equal(unpacked.archives, 1);
  assert.equal(await readFile(join(unpacked.stagingDir, '0', 'Dune.2021.mkv'), 'utf8'), 'valid-mkv-bytes');
  assert.equal(await access(join(dlDir, 'escaped.mkv')).then(() => true, () => false), false, 'zip-slip blocked');
  assert.equal(await access(join(unpacked.stagingDir, '0', 'link.mkv')).then(() => true, () => false), false, 'symlink blocked');
  await unpacked.cleanup();
  assert.equal(await access(unpacked.stagingDir).then(() => true, () => false), false, 'staging cleaned up');

  // Corrupt CRC-32 ZIP is rejected with ARCHIVE_CORRUPT
  const badDir = await mkdtemp(join(workDir, 'dl-badzip-'));
  await writeFile(join(badDir, 'corrupt.zip'), makeZip([{ name: 'bad.mkv', data: Buffer.from('corrupt-payload'), corruptCrc: true }]));
  await assert.rejects(
    () => unpackDownloadArchives(badDir),
    (err: Error & { code?: string }) => err.code === 'ARCHIVE_CORRUPT',
    'corrupt CRC-32 archive rejected',
  );
});

test('Media Ops Power Suite: Optimizer, Aggregator Subtitles, H&R + Indexer Health, Bulk Root Move, and Automation Hooks', { skip }, async () => {
  const rootA = join(workDir, 'root-a');
  const rootB = join(workDir, 'root-b');
  const movieDir = join(rootA, 'Dune (2021)');
  await mkdir(movieDir, { recursive: true });
  await mkdir(rootB, { recursive: true });

  const aviPath = join(movieDir, 'Dune (2021).avi');
  const mkvPath = join(movieDir, 'Dune (2021) TrueHD.mkv');
  await writeFile(aviPath, Buffer.alloc(4096, 0x11));
  await writeFile(mkvPath, Buffer.alloc(8192, 0x22));

  const webhookCalls: { url: string; body: string }[] = [];
  const scriptCalls: { path: string; env: Record<string, string> }[] = [];
  const optimizerCalls: string[][] = [];

  const stubFetch: typeof fetch = (async (input, init) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    const aggJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } });

    if (u.hostname === 'agg.test') {
      if (u.pathname === '/v1/subtitles/providers') {
        return aggJson({
          providers: [
            { name: 'opensubtitles', configured: true, available: true, cooldownRemainingSec: 0 },
            { name: 'subdl', configured: true, available: true, cooldownRemainingSec: 0 },
          ],
        });
      }
      if (u.pathname === '/v1/subtitles/search') {
        return aggJson({
          language: u.searchParams.get('language') ?? 'en',
          providersQueried: ['opensubtitles', 'subdl'],
          results: [{
            id: 'subdl:/subtitle/999.zip',
            provider: 'subdl',
            release: 'Dune.2021.2160p.REMUX',
            language: 'en',
            format: 'srt',
            hearingImpaired: false,
            downloadCount: 500,
            ratings: 9.0,
            fromTrusted: true,
            score: 85,
          }],
        });
      }
      if (u.pathname === '/v1/subtitles/download') {
        return aggJson({
          id: 'subdl:/subtitle/999.zip',
          provider: 'subdl',
          format: 'srt',
          cached: true,
          content: '1\n00:00:01,000 --> 00:00:03,000\n[wind blows]\nPAUL: Dreams are messages.\n',
        });
      }
    }

    if (u.hostname === 'qbit.test') {
      if (u.pathname === '/api/v2/auth/login') return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=abc' } });
      if (u.pathname === '/api/v2/torrents/info') {
        return new Response(JSON.stringify([{
          hash: 'hnr-hash-1',
          name: 'Dune.2021.2160p.REMUX',
          size: 8192,
          progress: 1,
          state: 'uploading',
          ratio: 0.4,
          seeding_time: 60 * 60, // 60 minutes seeded (below 240m H&R floor!)
          save_path: '/downloads',
          category: 'muse',
        }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.pathname === '/api/v2/torrents/trackers') {
        return new Response(JSON.stringify([{ url: 'https://tracker.private', status: 2, msg: '' }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.pathname === '/api/v2/torrents/delete') {
        throw new Error('H&R protected torrent should never be deleted!');
      }
    }

    if (u.hostname === 'hooks.test') {
      webhookCalls.push({ url: u.href, body: String(init?.body ?? '') });
      return new Response('accepted', { status: 200 });
    }

    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const app = buildApp({
    db,
    fetch: stubFetch,
    aggregator: 'https://agg.test',
    optimizerRunner: async (bin, args) => {
      optimizerCalls.push([bin, ...args]);
      if (bin === 'ffprobe') {
        return { stdout: JSON.stringify({ streams: [{ index: 1, codec_type: 'audio' }] }), stderr: '' };
      }
      const outPath = args[args.length - 1];
      if (outPath && outPath !== '-') await writeFile(outPath, Buffer.alloc(4200, 0x33));
      return { stdout: '', stderr: '' };
    },
    subtitleRunner: async (bin, args) => {
      if (bin === 'ffprobe') {
        return { stdout: JSON.stringify({ streams: [{ codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng' } }, { codec_name: 'subrip', tags: { language: 'spa' } }] }), stderr: '' };
      }
      const outPath = args[args.length - 1];
      if (outPath) await writeFile(outPath, '1\n00:00:02,000 --> 00:00:04,000\nExtracted embedded line.\n', 'utf8');
      return { stdout: '', stderr: '' };
    },
    hookScriptRunner: async (scriptPath, _args, env) => {
      scriptCalls.push({ path: scriptPath, env });
      return { stdout: `ran ${env.MUSE_EVENT} for ${env.MUSE_TITLE}`, stderr: '' };
    },
  });

  try {
    // Seed roots, movie, show, files, private tracker indexer, torrent client, and active grab
    const { rows: [rA] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [rootA]);
    const { rows: [rB] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [rootB]);

    const { rows: [movie] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, path, root_folder_id, added_at, tags)
       values ('movie', 'Dune', 2021, $1, $2, now(), array['4k']) returning id`,
      [movieDir, rA!.id],
    );
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('imdb', 'movie', 'tt1160419', $1)`, [movie!.id]);

    const { rows: [fAvi] } = await db.query<{ id: string }>(
      `insert into file (work_id, path, size, facts) values ($1, $2, 4096, '{}') returning id`,
      [movie!.id, aviPath],
    );
    const { rows: [fMkv] } = await db.query<{ id: string }>(
      `insert into file (work_id, path, size, facts)
       values ($1, $2, 8192, '{"mediaInfo":{"audioCodecs":["TrueHD"],"hasImageSubtitles":true,"hasTextSubtitles":true,"subtitleLanguages":["eng"]}}') returning id`,
      [movie!.id, mkvPath],
    );

    // 1. Direct-Play Media Optimizer audit + remux + integrity check
    const auditRes = await app.inject({ url: '/api/optimizer/audit' });
    assert.equal(auditRes.statusCode, 200);
    const auditBody = auditRes.json() as { summary: { legacyContainers: number; losslessAudioOnly: number }; items: { fileId: string }[] };
    assert.equal(auditBody.summary.legacyContainers, 1);
    assert.equal(auditBody.summary.losslessAudioOnly, 1);

    const optRes = await app.inject({ method: 'POST', url: '/api/optimizer/run', payload: { fileId: fAvi!.id, action: 'remux-mkv' } });
    assert.equal(optRes.statusCode, 200);
    assert.ok(optRes.json().path.endsWith('.mkv'));
    assert.equal(await access(aviPath).then(() => true, () => false), false, 'old .avi replaced cleanly');

    const intRes = await app.inject({ method: 'POST', url: `/api/optimizer/integrity/${fMkv!.id}` });
    assert.equal(intRes.statusCode, 200);
    assert.equal(intRes.json().ok, true);

    // Compat audio uses numeric stream index (never :a:last) and respects addCompatAudio='off'
    const compatRes = await app.inject({ method: 'POST', url: '/api/optimizer/run', payload: { fileId: fMkv!.id, action: 'add-compat-audio' } });
    assert.equal(compatRes.statusCode, 200);
    const compatFfmpegCall = optimizerCalls.find((c) => c[0] === 'ffmpeg' && c.includes('-c:a:1'));
    assert.ok(compatFfmpegCall, 'add-compat-audio targets numeric stream index -c:a:1');
    assert.ok(!compatFfmpegCall.some((a) => a.includes(':last')), 'never passes invalid :last specifier');
    await app.inject({ method: 'PUT', url: '/api/settings/optimizer', payload: { addCompatAudio: 'off' } });
    const compatOffRes = await app.inject({ method: 'POST', url: '/api/optimizer/run', payload: { fileId: fMkv!.id, action: 'add-compat-audio' } });
    assert.equal(compatOffRes.statusCode, 400);

    // 2. Subtitle Studio via Aggregator API (ZERO local API key!) + clean + shift + extract
    const subSettings = (await app.inject({ url: '/api/settings/subtitles' })).json();
    assert.equal(subSettings.configured, true);
    assert.equal(subSettings.source, 'aggregator');

    const subSearch = await app.inject({ url: `/api/works/${movie!.id}/subtitles/search?language=en` });
    assert.equal(subSearch.statusCode, 200);
    assert.equal(subSearch.json().source, 'aggregator');
    assert.equal(subSearch.json().results[0].id, 'subdl:/subtitle/999.zip');

    const subDl = await app.inject({
      method: 'POST',
      url: `/api/works/${movie!.id}/subtitles/download`,
      payload: { candidateId: 'subdl:/subtitle/999.zip', targetFileId: fMkv!.id, language: 'en' },
    });
    assert.equal(subDl.statusCode, 200);
    assert.equal(subDl.json().provider, 'subdl');
    assert.equal(subDl.json().cached, true);
    const srtPath = subDl.json().path as string;

    const cleanRes = await app.inject({ method: 'POST', url: `/api/works/${movie!.id}/subtitles/clean`, payload: { path: srtPath } });
    assert.equal(cleanRes.statusCode, 200);
    const cleanedOnDisk = await readFile(srtPath, 'utf8');
    assert.ok(cleanedOnDisk.includes('Dreams are messages.'));
    assert.ok(!cleanedOnDisk.includes('[wind blows]'));

    const shiftRes = await app.inject({ method: 'POST', url: `/api/works/${movie!.id}/subtitles/shift`, payload: { path: srtPath, offsetMs: 1000 } });
    assert.equal(shiftRes.statusCode, 200);
    assert.ok((await readFile(srtPath, 'utf8')).includes('00:00:02,000 --> 00:00:04,000'));

    const extractRes = await app.inject({
      method: 'POST',
      url: `/api/works/${movie!.id}/subtitles/extract`,
      payload: { targetFileId: fMkv!.id, language: 'es' },
    });
    assert.equal(extractRes.statusCode, 200);
    assert.equal(extractRes.json().streamIndex, 1, 'resolved matching spa text stream index #1');
    assert.ok((await readFile(extractRes.json().path, 'utf8')).includes('Extracted embedded line.'));

    // Extracting a language with no embedded text track returns 404
    const extractMissing = await app.inject({
      method: 'POST',
      url: `/api/works/${movie!.id}/subtitles/extract`,
      payload: { targetFileId: fMkv!.id, language: 'fr' },
    });
    assert.equal(extractMissing.statusCode, 404);

    // Cleaning non-.srt sidecars (e.g. .ass) is rejected with 400
    const assPath = mkvPath.replace(/\.mkv$/, '.ja.ass');
    await writeFile(assPath, '[Script Info]\nTitle: Anime\n', 'utf8');
    const cleanAssRes = await app.inject({ method: 'POST', url: `/api/works/${movie!.id}/subtitles/clean`, payload: { path: assPath } });
    assert.equal(cleanAssRes.statusCode, 400);

    // 3. Private Tracker H&R Protection + Indexer Health/Budgets
    const { rows: [ix] } = await db.query<{ id: string }>(
      `insert into indexer (name, implementation, settings, options)
       values ('PrivateTracker', 'torznab', '{"url":"https://pt.test","apiKey":"k"}', '{"seedRatioLimit":0.1,"minSeedRatio":1.0,"minSeedTimeMinutes":240,"dailyApiLimit":2}') returning id`,
    );
    const { rows: [dc] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, category)
       values ('qBit', 'qbittorrent', '{"url":"https://qbit.test","username":"a","password":"b"}', 'muse') returning id`,
    );
    await db.query(
      `insert into grab (work_id, client_id, client_item_id, status, release)
       values ($1, $2, 'hnr-hash-1', 'imported', '{"indexer":"PrivateTracker","title":"Dune.2021.2160p.REMUX"}')`,
      [movie!.id, dc!.id],
    );

    // Seeding audit shows H&R protected with 180m remaining; enforceSeedingGoals must NOT remove it even though seedRatioLimit=0.1 is met!
    const seedAudit = (await app.inject({ url: '/api/seeding/audit' })).json();
    assert.equal(seedAudit.summary.hnrProtected, 1);
    assert.equal(seedAudit.torrents[0].hnrProtected, true);
    assert.equal(seedAudit.torrents[0].hnrRemainingMinutes, 180);

    const enforceRes = (await app.inject({ method: 'POST', url: '/api/seeding/enforce' })).json();
    assert.equal(enforceRes.removed, 0, 'H&R floor prevented premature removal');
    assert.equal(enforceRes.skipped, 1);

    // Indexer health: daily budget + 429 cooldown + reset
    await recordIndexerCall(db, ix!.id, { ok: true, latencyMs: 120 });
    await recordIndexerCall(db, ix!.id, { ok: true, latencyMs: 80 });
    const overBudget = await canQueryIndexer(db, ix!.id, { dailyApiLimit: 2 }, 'api');
    assert.equal(overBudget.allowed, false);
    await recordIndexerCall(db, ix!.id, { ok: false, latencyMs: 50, error: 'HTTP 429 Too Many Requests' });
    const healthRes = (await app.inject({ url: '/api/indexers/health' })).json();
    assert.equal(healthRes.indexers[0].status, 'cooldown');
    await app.inject({ method: 'POST', url: `/api/indexers/${ix!.id}/reset-health` });
    const healthAfter = (await app.inject({ url: '/api/indexers/health' })).json();
    assert.equal(healthAfter.indexers[0].consecutiveFailures, 0);

    // Atomic grab slot reservation enforces dailyGrabLimit
    const grab1 = await reserveIndexerSlot(db, ix!.id, { dailyGrabLimit: 1 }, 'grab');
    assert.equal(grab1.allowed, true);
    const grab2 = await reserveIndexerSlot(db, ix!.id, { dailyGrabLimit: 1 }, 'grab');
    assert.equal(grab2.allowed, false);

    // 4. Unified Bulk Library Editor: on-disk root folder move (with sidecars!) + bulk monitor-preset
    const moveRes = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: { workIds: [movie!.id], action: 'set-root', rootFolderId: rB!.id, moveFiles: true },
    });
    assert.equal(moveRes.statusCode, 200);
    assert.equal(moveRes.json().movedFiles, 2);
    const { rows: movedRows } = await db.query<{ path: string }>(`select path from file where work_id = $1`, [movie!.id]);
    assert.ok(movedRows.every((r) => r.path.startsWith(rootB)), 'both files physically moved into root-b');
    assert.equal(
      await access(join(rootB, 'Dune (2021)', 'Dune (2021) TrueHD.en.srt')).then(() => true, () => false),
      true,
      'subtitle sidecar moved alongside video file',
    );

    const { rows: [show] } = await db.query<{ id: string }>(`insert into work (kind, title, added_at) values ('series', 'Severance', now()) returning id`);
    await db.query(
      `insert into unit (work_id, kind, title, numbering, monitored) values
         ($1, 'season', 'Season 1', '{"aired":{"season":1}}', true),
         ($1, 'season', 'Season 2', '{"aired":{"season":2}}', true)`,
      [show!.id],
    );
    const presetRes = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: { workIds: [show!.id], action: 'monitor-preset', preset: 'latest-season' },
    });
    assert.equal(presetRes.statusCode, 200);
    const { rows: seasons } = await db.query<{ s: number; monitored: boolean }>(
      `select (numbering->'aired'->>'season')::int as s, monitored from unit where work_id = $1 order by 1`,
      [show!.id],
    );
    assert.deepEqual(seasons, [{ s: 1, monitored: false }, { s: 2, monitored: true }]);

    // 5. Custom Automation Hooks (webhook template + local script + test + dispatch + run logs)
    const whCreate = await app.inject({
      method: 'POST',
      url: '/api/hooks',
      payload: {
        name: 'Discord custom',
        kind: 'webhook',
        events: ['import'],
        filters: { mediaKinds: ['movie'] },
        config: { url: 'https://hooks.test/notify', bodyTemplate: '{"text":"Imported {{title}} ({{year}})"}' },
      },
    });
    assert.equal(whCreate.statusCode, 201);
    const whId = whCreate.json().id as string;

    const scCreate = await app.inject({
      method: 'POST',
      url: '/api/hooks',
      payload: {
        name: 'NAS script',
        kind: 'script',
        events: ['import'],
        config: { scriptPath: '/usr/local/bin/on-import.sh' },
      },
    });
    assert.equal(scCreate.statusCode, 201);

    const whTest = await app.inject({ method: 'POST', url: `/api/hooks/${whId}/test`, payload: {} });
    assert.equal(whTest.statusCode, 200);
    assert.equal(whTest.json().status, 'ok');
    assert.equal(webhookCalls[0]?.body, '{"text":"Imported Tears of Steel (2012)"}');

    // Tag filter reads real work.tags column (['4k']); targetIds filter rejects works with null target_id
    const tagHook = await app.inject({
      method: 'POST',
      url: '/api/hooks',
      payload: {
        name: '4K only',
        kind: 'webhook',
        events: ['import'],
        filters: { tags: ['4k'] },
        config: { url: 'https://hooks.test/4k' },
      },
    });
    assert.equal(tagHook.statusCode, 201);
    const targetFilterHook = await app.inject({
      method: 'POST',
      url: '/api/hooks',
      payload: {
        name: 'Specific target only',
        kind: 'webhook',
        events: ['import'],
        filters: { targetIds: ['00000000-0000-0000-0000-000000000001'] },
        config: { url: 'https://hooks.test/target' },
      },
    });
    assert.equal(targetFilterHook.statusCode, 201);

    const dispatched = await dispatchAutomationHooks(
      db,
      { event: 'import', workId: movie!.id, quality: '2160p REMUX' },
      {
        fetch: stubFetch,
        scriptRunner: async (p, _a, env) => { scriptCalls.push({ path: p, env }); return { stdout: 'ok', stderr: '' }; },
      },
    );
    assert.equal(dispatched, 3, 'matched generic webhook, script, and 4k tag hook, while skipping unmatched targetIds hook');
    assert.equal(scriptCalls[0]?.env.MUSE_TITLE, 'Dune');
    assert.equal(scriptCalls[0]?.env.MUSE_TAGS, '4k');

    const runsRes = (await app.inject({ url: `/api/hooks/${whId}/runs` })).json();
    assert.equal(runsRes.runs.length, 2);
  } finally {
    await app.close();
  }
});
