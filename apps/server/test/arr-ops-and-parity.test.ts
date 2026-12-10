import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { preset } from '@muse/quality';
import { buildApp } from '../src/app.ts';
import { considerRelease, processPendingReleases, recycle, targetFor, wants, workInfo } from '../src/acquire.ts';
import { mergeMediaInfo, parseFfprobeOutput, type FfprobeOutput } from '../src/mediainfo.ts';
import { forgetWanted } from '../src/routes-wanted.ts';
import { scanFolder } from '../src/scanner.ts';
import type pg from 'pg';
import { skip, testDb } from './db.ts';

async function withDb(name: string, fn: (db: pg.Pool) => Promise<void>) {
  const ctx = await testDb(name);
  try {
    await fn(ctx.db);
  } finally {
    await ctx.drop();
  }
}

test('MediaInfo ffprobe parsing, scanner enrichment, and 4K subtitle audit awareness', { skip }, async () => {
  const sample4k: FfprobeOutput = {
    format: { duration: '7200.5', bit_rate: '24500000' },
    streams: [
      {
        codec_type: 'video',
        codec_name: 'hevc',
        width: 3840,
        height: 2160,
        color_transfer: 'smpte2084',
        side_data_list: [{ side_data_type: 'DOVI configuration record' }],
      },
      {
        codec_type: 'audio',
        codec_name: 'truehd',
        profile: 'Dolby TrueHD + Dolby Atmos',
        channels: 8,
        channel_layout: '7.1',
      },
      { codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng' } },
    ],
  };

  const info = parseFfprobeOutput(sample4k);
  assert.equal(info.resolution, '2160p');
  assert.equal(info.videoCodec, 'h265');
  assert.deepEqual(info.hdr, ['dv', 'hdr10']);
  assert.deepEqual(info.audioCodecs, ['truehd']);
  assert.equal(info.audioChannels, '7.1');
  assert.equal(info.atmos, true);
  assert.equal(info.bitrateKbps, 24500);
  assert.equal(info.hasImageSubtitles, true);
  assert.equal(info.hasTextSubtitles, undefined);
  assert.deepEqual(info.subtitleLanguages, ['eng']);

  const flacProbe: FfprobeOutput = {
    format: { duration: '245', bit_rate: '2900000' },
    streams: [
      { codec_type: 'audio', codec_name: 'flac', channels: 2, bits_per_raw_sample: '24', sample_rate: '96000' },
    ],
  };
  const audioInfo = parseFfprobeOutput(flacProbe);
  assert.equal(audioInfo.musicFormat, 'flac-24bit');
  assert.equal(audioInfo.audioBitDepth, 24);
  assert.equal(audioInfo.audioSampleRateKhz, 96);

  const merged = mergeMediaInfo({ title: 'Clean Movie', hdr: [], audioCodecs: [], languages: [] }, info);
  assert.equal(merged.resolution, '2160p');
  assert.equal(merged.videoCodec, 'h265');
  assert.equal(merged.mediaInfo?.hasImageSubtitles, true);

  await withDb('mediainfo', async (db) => {
    const dir = await mkdtemp(join(tmpdir(), 'muse-mediainfo-'));
    try {
      const movieDir = join(dir, 'Clean Movie (2024)');
      await mkdir(movieDir, { recursive: true });
      await writeFile(join(movieDir, 'movie.mkv'), 'fake video bytes');
      const { rows: [root] } = await db.query<{ id: string; path: string; kind: 'movie' }>(
        `insert into root_folder (path, kind) values ($1, 'movie') returning id, path, kind`,
        [dir],
      );
      await scanFolder(db, undefined, root!, movieDir, async () => sample4k);
      const { rows: [fileRow] } = await db.query<{ facts: { resolution?: string; videoCodec?: string; mediaInfo?: { hasImageSubtitles?: boolean; bitrateKbps?: number } } }>(
        `select facts from file where path = $1`,
        [join(movieDir, 'movie.mkv')],
      );
      assert.equal(fileRow?.facts.resolution, '2160p');
      assert.equal(fileRow?.facts.videoCodec, 'h265');
      assert.equal(fileRow?.facts.mediaInfo?.hasImageSubtitles, true);
      assert.equal(fileRow?.facts.mediaInfo?.bitrateKbps, 24500);

      const app = buildApp({ db });
      const audit = await app.inject({ method: 'GET', url: '/api/audit' });
      assert.equal(audit.statusCode, 200);
      const body = audit.json();
      assert.equal(body.missingSrt4k.length, 1);
      assert.equal(body.missingSrt4k[0].hasImageSubtitles, true);
      await app.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test('Music automation parity: album target fallback, missing & lossless upgrade wants, and Wanted?type=music', { skip }, () =>
  withDb('music_parity', async (db) => {
    forgetWanted();
    const { rows: [missingAlbum] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, metadata)
       values ('album', 'In Rainbows', 2007, true, now(), '{"artistName":"Radiohead"}'::jsonb) returning id`,
    );
    const { rows: [mp3Album] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, metadata)
       values ('album', 'Kid A', 2000, true, now(), '{"artistName":"Radiohead"}'::jsonb) returning id`,
    );
    await db.query(
      `insert into file (work_id, path, size, release_title, facts)
       values ($1, '/music/Radiohead/Kid A/01 Everything.mp3', 6000000, 'Radiohead - Kid A (2000) [MP3 128]', '{"audioCodecs":["mp3"],"hdr":[],"languages":[],"mediaInfo":{"musicFormat":"mp3-128"}}'::jsonb)`,
      [mp3Album!.id],
    );

    // Default target for albums falls back to losslessMusic even without an explicit music target row.
    const tgt = await targetFor(db, mp3Album!.id);
    assert.equal(tgt.kind, 'music');

    const wMissing = await workInfo(db, missingAlbum!.id);
    const missingWants = await wants(db, wMissing!);
    assert.equal(missingWants.length, 1);
    assert.equal(missingWants[0]!.upgrade, undefined);

    const wMp3 = await workInfo(db, mp3Album!.id);
    const upgradeWants = await wants(db, wMp3!);
    assert.equal(upgradeWants.length, 1);
    assert.equal(upgradeWants[0]!.upgrade, true);

    forgetWanted();
    const app = buildApp({ db });
    const resMissing = await app.inject({ method: 'GET', url: '/api/wanted?tab=missing&type=music' });
    assert.equal(resMissing.statusCode, 200);
    assert.equal(resMissing.json().rows.some((r: { workId: string }) => r.workId === missingAlbum!.id), true);

    const resUpgrades = await app.inject({ method: 'GET', url: '/api/wanted?tab=upgrades&type=music' });
    assert.equal(resUpgrades.statusCode, 200);
    const upRows = resUpgrades.json().rows as { workId: string; labels: string[] }[];
    const hit = upRows.find((r) => r.workId === mp3Album!.id);
    assert.ok(hit, 'MP3 128 album should appear under Wanted upgrades for Lossless Music target');
    assert.match(hit.labels[0] ?? '', /MP3 128/i);
    await app.close();
  }));

test('Smart Release Delay queue: hold, list, grab-now, cancel, and auto-process due releases', { skip }, () =>
  withDb('delay_queue', async (db) => {
    const delayedTarget = {
      ...preset('balanced1080p'),
      name: 'Delayed 1080p',
      upgrade: { until: { resolution: '1080p', source: 'bluray' } },
      delay: { minutes: 120 },
    };
    const { rows: [qt] } = await db.query<{ id: string }>(
      `insert into quality_target (name, config, is_default) values ('Delayed 1080p', $1, false) returning id`,
      [delayedTarget],
    );
    const { rows: [movie] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, target_id) values ('movie', 'Arrival', 2016, true, now(), $1) returning id`,
      [qt!.id],
    );
    await db.query(
      `insert into download_client (name, implementation, settings, enabled, category)
       values ('MockQbit', 'qbittorrent', '{"url":"http://qbit.local"}'::jsonb, true, 'movies')`,
    );

    const grabbedUrls: string[] = [];
    const mockFetch = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes('/auth/login')) return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=abc' } });
      if (s.includes('/torrents/add')) {
        grabbedUrls.push(s);
        return new Response('Ok.', { status: 200 });
      }
      if (s.includes('/torrents/info')) return Response.json([{ hash: 'deadbeef', name: 'Arrival.2016.720p.WEB-DL-GRP', progress: 0, state: 'downloading', size: 1000 }]);
      return new Response('', { status: 200 });
    }) as typeof fetch;

    // A 720p WEB-DL posted 5 minutes ago doesn't meet the 1080p Blu-ray goal yet -> held in pending_release!
    const grabbedImmediate = await considerRelease(db, movie!.id, {
      guid: 'arrival-720p-1',
      title: 'Arrival.2016.720p.WEB-DL.H.264-GRP',
      downloadUrl: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567',
      indexer: 'TestIdx',
      protocol: 'torrent',
      categories: [2000],
      sizeBytes: 2_500_000_000,
      seeders: 50,
      publishedAt: new Date(Date.now() - 5 * 60_000),
    }, mockFetch);
    assert.equal(grabbedImmediate, false);

    const app = buildApp({ db, fetch: mockFetch });
    const listRes = await app.inject({ method: 'GET', url: '/api/queue/pending' });
    assert.equal(listRes.statusCode, 200);
    const pending = listRes.json() as { id: string; workId: string; releaseTitle: string; reason: string }[];
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.workId, movie!.id);
    assert.match(pending[0]!.reason, /Waiting up to/i);

    // Grab now bypasses delay and clears it from pending!
    const grabNowRes = await app.inject({ method: 'POST', url: `/api/queue/pending/${pending[0]!.id}/grab` });
    assert.equal(grabNowRes.statusCode, 201);
    assert.ok(grabNowRes.json().grabId);
    assert.equal(grabbedUrls.length, 1);

    const afterGrab = await app.inject({ method: 'GET', url: '/api/queue/pending' });
    assert.equal(afterGrab.json().length, 0);

    // Insert a due pending release and verify processPendingReleases() expires it when an active grab exists, or cancels via API.
    const { rows: [p2] } = await db.query<{ id: string }>(
      `insert into pending_release (work_id, want_label, release, verdict, reason, grab_after)
       values ($1, 'Arrival', '{"title":"Arrival.2016.1080p.WEB-DL-GRP","downloadUrl":"magnet:?xt=urn:btih:1111111111111111111111111111111111111111","indexer":"TestIdx","protocol":"torrent"}'::jsonb, 'Accepted', 'Waiting', now() - interval '1 minute')
       returning id`,
      [movie!.id],
    );
    const proc = await processPendingReleases(db, mockFetch);
    assert.equal(proc.expired, 1);
    assert.equal((await db.query(`select status from pending_release where id = $1`, [p2!.id])).rows[0]?.status, 'expired');

    const { rows: [p3] } = await db.query<{ id: string }>(
      `insert into pending_release (work_id, want_label, release, verdict, reason, grab_after)
       values ($1, 'Arrival', '{"title":"Arrival.2016.1080p.WEBRip-GRP","downloadUrl":"magnet:?xt=urn:btih:2222222222222222222222222222222222222222","indexer":"TestIdx","protocol":"torrent"}'::jsonb, 'Accepted', 'Waiting', now() + interval '1 hour')
       returning id`,
      [movie!.id],
    );
    const delRes = await app.inject({ method: 'DELETE', url: `/api/queue/pending/${p3!.id}` });
    assert.equal(delRes.statusCode, 204);
    await app.close();
  }));

test('System Health, Task Runner, Hardlink Verifier, and Recycle Bin Browser', { skip }, () =>
  withDb('system_ops', async (db) => {
    const base = await mkdtemp(join(tmpdir(), 'muse-sys-'));
    try {
      const rootDir = join(base, 'movies');
      const dlDir = join(base, 'downloads');
      const movieDir = join(rootDir, 'Blade Runner (1982)');
      await mkdir(movieDir, { recursive: true });
      await mkdir(dlDir, { recursive: true });
      const mediaFile = join(movieDir, 'Blade Runner (1982) [720p].mkv');
      await writeFile(mediaFile, 'old copy content');

      const { rows: [root] } = await db.query<{ id: string }>(
        `insert into root_folder (path, kind) values ($1, 'movie') returning id`,
        [rootDir],
      );

      // Recycle the old file via the real recycle() helper
      await recycle(db, mediaFile, rootDir);
      assert.equal(await stat(mediaFile).then(() => true, () => false), false);

      const app = buildApp({ db });
      const mapRes = await app.inject({ method: 'POST', url: '/api/path-mappings', payload: { remote: '/downloads', local: dlDir } });
      assert.equal(mapRes.statusCode, 201);

      // 1. System status + manual task runner
      const statusRes = await app.inject({ method: 'GET', url: '/api/system/status' });
      assert.equal(statusRes.statusCode, 200);
      const status = statusRes.json();
      assert.equal(status.disks.length, 1);
      assert.equal(status.disks[0].exists, true);
      assert.ok(status.disks[0].totalBytes > 0);
      assert.ok(status.tasks.some((t: { kind: string }) => t.kind === 'rss-sync'));

      const runRes = await app.inject({ method: 'POST', url: '/api/system/tasks/rss-sync/run' });
      assert.equal(runRes.statusCode, 202);
      const badRun = await app.inject({ method: 'POST', url: '/api/system/tasks/not-a-task/run' });
      assert.equal(badRun.statusCode, 400);

      // 2. Hardlink verifier (both folders under tmpdir share one filesystem)
      const hlRes = await app.inject({ method: 'GET', url: '/api/system/hardlinks' });
      assert.equal(hlRes.statusCode, 200);
      const hl = hlRes.json();
      assert.equal(hl.checks.length, 1);
      assert.equal(hl.checks[0].sameFilesystem, true);
      assert.equal(hl.checks[0].status, 'hardlink-ready');

      const hlCustom = await app.inject({
        method: 'POST',
        url: '/api/system/hardlinks/check',
        payload: { sourcePath: dlDir, targetPath: rootDir },
      });
      assert.equal(hlCustom.statusCode, 200);
      assert.equal(hlCustom.json().sameFilesystem, true);

      // 3. Recycle bin list, traversal guard, restore, and empty
      const binRes = await app.inject({ method: 'GET', url: '/api/system/recycle-bin' });
      assert.equal(binRes.statusCode, 200);
      const bin = binRes.json();
      assert.equal(bin.count, 1);
      assert.equal(bin.items[0].name, 'Blade Runner (1982) [720p].mkv');
      assert.equal(bin.items[0].originalPath, mediaFile);

      // Path traversal outside recycle bin must be rejected
      const badRestore = await app.inject({
        method: 'POST',
        url: '/api/system/recycle-bin/restore',
        payload: { path: join(base, 'escape.txt') },
      });
      assert.equal(badRestore.statusCode, 400);

      // Restore back to original path
      const restoreRes = await app.inject({
        method: 'POST',
        url: '/api/system/recycle-bin/restore',
        payload: { path: bin.items[0].path },
      });
      assert.equal(restoreRes.statusCode, 200);
      assert.equal(await readFile(mediaFile, 'utf8'), 'old copy content');

      // Recycle again and empty bin
      await recycle(db, mediaFile, rootDir);
      const emptyRes = await app.inject({ method: 'DELETE', url: '/api/system/recycle-bin' });
      assert.equal(emptyRes.statusCode, 200);
      assert.equal(emptyRes.json().removed, 1);

      const binAfter = await app.inject({ method: 'GET', url: '/api/system/recycle-bin' });
      assert.equal(binAfter.json().count, 0);

      assert.ok(root!.id);
      await app.close();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }));
