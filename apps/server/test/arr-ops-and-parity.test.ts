import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { preset } from '@muse/quality';
import { buildApp } from '../src/app.ts';
import { considerRelease, findReleases, grabPendingNow, importDownload, matchesMusicRelease, processPendingReleases, recycle, targetFor, wants, workInfo } from '../src/acquire.ts';
import { buildRedactedDiagnostics, clearLogs, recordLog } from '../src/diagnostics.ts';
import { enqueue, setSetting } from '../src/jobs.ts';
import { mergeMediaInfo, parseFfprobeOutput, type FfprobeOutput } from '../src/mediainfo.ts';
import { forgetWanted } from '../src/routes-wanted.ts';
import { scanFolder } from '../src/scanner.ts';
import { coreHandlers } from '../src/worker.ts';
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

test('Batch B fixes: authoritative music probe, SDR clear, scanner same-size probe, subtitle lang audit, album matcher, Soulseek delay, slskd addPaused & diagnostics email redaction', { skip }, () =>
  withDb('batch_b_1', async (db) => {
    // [39.8] SDR bt709 clears filename HDR claim; unknown transfer retains fallback.
    const sdrInfo = parseFfprobeOutput({
      streams: [{ codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, color_transfer: 'bt709' }],
    });
    assert.deepEqual(sdrInfo.hdr, []);
    const sdrMerged = mergeMediaInfo({ title: 'Movie', hdr: ['hdr10'], audioCodecs: [], languages: [] }, sdrInfo);
    assert.deepEqual(sdrMerged.hdr, []);

    const unknownInfo = parseFfprobeOutput({
      streams: [{ codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160 }],
    });
    assert.equal(unknownInfo.hdr, undefined);
    const unknownMerged = mergeMediaInfo({ title: 'Movie', hdr: ['hdr10'], audioCodecs: [], languages: [] }, unknownInfo);
    assert.deepEqual(unknownMerged.hdr, ['hdr10']);

    // [39.17] Album identity matcher rejects substring collisions like "Kid A Mnesia" for "Kid A".
    assert.equal(matchesMusicRelease('Radiohead - Kid A (2000) [FLAC]', 'Kid A', 'Radiohead', 'album'), true);
    assert.equal(matchesMusicRelease('Radiohead - Kid A Mnesia (2021) [FLAC]', 'Kid A', 'Radiohead', 'album'), false);

    // [39.2] & [39.23] Probed musicFormat is authoritative across wants, Wanted, and GET /api/works/:id.
    const { rows: [mislabeled] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, metadata)
       values ('album', 'Kid A', 2000, true, now(), '{"artistName":"Radiohead"}'::jsonb) returning id`,
    );
    await db.query(
      `insert into file (work_id, path, size, release_title, facts)
       values ($1, '/music/Radiohead/Kid A/01.mp3', 4000000, 'Radiohead - Kid A (2000) [FLAC]', '{"audioCodecs":["mp3"],"hdr":[],"languages":[],"mediaInfo":{"musicFormat":"mp3-128"}}'::jsonb)`,
      [mislabeled!.id],
    );
    const wMis = await workInfo(db, mislabeled!.id);
    const misWants = await wants(db, wMis!);
    assert.equal(misWants.length, 1, 'probed mp3-128 overrides [FLAC] filename claim');
    assert.equal(misWants[0]!.upgrade, true);

    const hiResTarget = {
      ...preset('losslessMusic'),
      name: 'Hi-Res 24-bit',
      upgrade: { until: { audio: 'flac-24bit' as const } },
    };
    const { rows: [hrQt] } = await db.query<{ id: string }>(
      `insert into quality_target (name, config, is_default) values ('Hi-Res 24-bit', $1, false) returning id`,
      [hiResTarget],
    );
    const { rows: [hiResAlbum] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, target_id, metadata)
       values ('album', 'In Rainbows', 2007, true, now(), $1, '{"artistName":"Radiohead"}'::jsonb) returning id`,
      [hrQt!.id],
    );
    await db.query(
      `insert into file (work_id, path, size, release_title, facts)
       values ($1, '/music/Radiohead/In Rainbows/01 Track.flac', 40000000, '01 Track.flac', '{"audioCodecs":["flac"],"hdr":[],"languages":[],"mediaInfo":{"musicFormat":"flac-24bit"}}'::jsonb)`,
      [hiResAlbum!.id],
    );

    const app = buildApp({ db });
    const misWorkRes = await app.inject({ method: 'GET', url: `/api/works/${mislabeled!.id}` });
    assert.equal(misWorkRes.json().upgradeStatus?.wanted, true);

    const hrWorkRes = await app.inject({ method: 'GET', url: `/api/works/${hiResAlbum!.id}` });
    assert.equal(hrWorkRes.json().upgradeStatus?.wanted, false, 'probed flac-24bit satisfies 24-bit target even with untagged filename');

    // [39.15] 4K audit skips only when embedded text subtitle matches primary language (normalizing eng -> en).
    const dir = await mkdtemp(join(tmpdir(), 'muse-batchb-'));
    try {
      const { rows: [mJpn] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, monitored, added_at) values ('movie', 'Jpn Sub Movie', 2024, true, now()) returning id`,
      );
      const { rows: [mEng] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, monitored, added_at) values ('movie', 'Eng Sub Movie', 2024, true, now()) returning id`,
      );
      await db.query(
        `insert into file (work_id, path, size, facts) values
         ($1, $2, 1000, '{"resolution":"2160p","mediaInfo":{"hasTextSubtitles":true,"subtitleLanguages":["jpn"],"textSubtitleLanguages":["jpn"]}}'::jsonb),
         ($3, $4, 1000, '{"resolution":"2160p","mediaInfo":{"hasTextSubtitles":true,"subtitleLanguages":["eng"],"textSubtitleLanguages":["eng"]}}'::jsonb)`,
        [mJpn!.id, join(dir, 'jpn.mkv'), mEng!.id, join(dir, 'eng.mkv')],
      );
      const auditRes = await app.inject({ method: 'GET', url: '/api/audit' });
      const missingIds = (auditRes.json().missingSrt4k as { workId: string }[]).map((r) => r.workId);
      assert.ok(missingIds.includes(mJpn!.id), 'Japanese-only embedded text sub must NOT skip English SRT audit');
      assert.ok(!missingIds.includes(mEng!.id), 'English embedded text sub (eng) skips English SRT audit');

      // [39.16] Scanner persists fresh probe results for same-size touched files while preserving release provenance.
      const movieDir = join(dir, 'Touched Movie (2024)');
      await mkdir(movieDir, { recursive: true });
      const mvFile = join(movieDir, 'movie.mkv');
      await writeFile(mvFile, 'same-size-bytes');
      const { rows: [root] } = await db.query<{ id: string; path: string; kind: 'movie' }>(
        `insert into root_folder (path, kind) values ($1, 'movie') returning id, path, kind`,
        [dir],
      );
      await scanFolder(db, undefined, root!, movieDir, async () => null);
      await db.query(
        `update file set facts = facts || '{"releaseGroup":"FLUX","source":"webdl"}'::jsonb where path = $1`,
        [mvFile],
      );
      const future = new Date(Date.now() + 10_000);
      await utimes(mvFile, future, future);
      await scanFolder(db, undefined, root!, movieDir, async () => ({
        streams: [{ codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, color_transfer: 'bt709' }],
      }));
      const { rows: [afterTouch] } = await db.query<{ facts: { releaseGroup?: string; resolution?: string; videoCodec?: string; hdr?: string[] } }>(
        `select facts from file where path = $1`,
        [mvFile],
      );
      assert.equal(afterTouch?.facts.releaseGroup, 'FLUX', 'release-name provenance preserved');
      assert.equal(afterTouch?.facts.resolution, '2160p', 'fresh probe resolution persisted');
      assert.equal(afterTouch?.facts.videoCodec, 'h265', 'fresh probe codec persisted');
      assert.deepEqual(afterTouch?.facts.hdr, [], 'fresh probe SDR persisted');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    // [46.46] Soulseek honors all-protocol quality delays via persisted first-seen timestamp in api_cache.
    const delayedMusicTarget = {
      ...preset('losslessMusic'),
      name: 'Delayed Music',
      audio: { flac: 'prefer' as const, 'mp3-320': 'prefer' as const },
      upgrade: { until: { audio: 'flac' as const } },
      delay: { minutes: 30 },
    };
    const { rows: [dmQt] } = await db.query<{ id: string }>(
      `insert into quality_target (name, config, is_default) values ('Delayed Music', $1, false) returning id`,
      [delayedMusicTarget],
    );
    const { rows: [slskAlbum] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, target_id, metadata)
       values ('album', 'OK Computer', 1997, true, now(), $1, '{"artistName":"Radiohead"}'::jsonb) returning id`,
      [dmQt!.id],
    );
    const slskRelease = {
      guid: 'slskd:peer1:/music/Radiohead/OK Computer',
      title: 'Radiohead - OK Computer [MP3 320] (@peer1)',
      downloadUrl: 'slskd://peer1?f=W10',
      protocol: 'soulseek' as const,
      categories: [3000],
      indexer: 'Soulseek',
      sizeBytes: 120_000_000,
    };
    const firstEval = await findReleases(db, slskAlbum!.id, undefined, undefined, null, 'automatic', { raw: [slskRelease] });
    assert.equal(firstEval.decisions[0]?.accepted, false, 'Soulseek MP3 320 held on first sighting under 30m all-protocol delay');
    assert.match(firstEval.decisions[0]?.rejections[0] ?? '', /^Waiting up to 30 min/);

    // Backdate persisted first-seen timestamp past 30 min -> now accepted!
    await db.query(
      `update api_cache set body = jsonb_build_object('firstSeen', $1::text) where key like 'slskd:first-seen:%'`,
      [new Date(Date.now() - 45 * 60_000).toISOString()],
    );
    const laterEval = await findReleases(db, slskAlbum!.id, undefined, undefined, null, 'automatic', { raw: [slskRelease] });
    assert.equal(laterEval.decisions[0]?.accepted, true, 'Soulseek release accepted after persisted delay elapses');

    // [46.91] Reject slskd with addPaused: true on POST and PATCH.
    const postSlskd = await app.inject({
      method: 'POST',
      url: '/api/download-clients',
      payload: { name: 'Slsk', implementation: 'slskd', settings: { url: 'http://slskd.local' }, options: { addPaused: true } },
    });
    assert.equal(postSlskd.statusCode, 400);
    assert.match(postSlskd.json().error, /does not support adding downloads paused/i);

    const { rows: [slskRow] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled) values ('Slsk', 'slskd', '{"url":"http://slskd.local"}'::jsonb, true) returning id`,
    );
    const patchSlskd = await app.inject({
      method: 'PATCH',
      url: `/api/download-clients/${slskRow!.id}`,
      payload: { options: { addPaused: true } },
    });
    assert.equal(patchSlskd.statusCode, 400);

    // [52.53] Diagnostics export anonymizes email addresses in recentLogs.
    clearLogs();
    recordLog('info', 'request', 'alice.smith@example.com requested Dune (2021)');
    const bundle = await buildRedactedDiagnostics(db);
    assert.ok(bundle.recentLogs.some((l) => l.source === 'request' && l.message.includes('[REDACTED_EMAIL]') && !l.message.includes('alice.smith@example.com')));

    await app.close();
  }));

test('Batch B fixes: pending hold quality comparison, atomic claim, backoff, revalidation, album track coverage, manual RSS & recycle bin guards', { skip }, () =>
  withDb('batch_b_2', async (db) => {
    const delayedTarget = {
      ...preset('balanced1080p'),
      name: 'Delayed Compare',
      sources: { bluray: 'prefer' as const, webdl: 'prefer' as const, webrip: 'prefer' as const },
      upgrade: { until: { resolution: '1080p' as const, source: 'bluray' as const } },
      delay: { minutes: 120 },
    };
    const { rows: [qt] } = await db.query<{ id: string }>(
      `insert into quality_target (name, config, is_default) values ('Delayed Compare', $1, false) returning id`,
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

    let addCalls = 0;
    const mockFetch = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes('/auth/login')) return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=abc' } });
      if (s.includes('/torrents/add')) { addCalls++; return new Response('Ok.', { status: 200 }); }
      if (s.includes('/torrents/info')) return Response.json([]);
      return new Response('', { status: 200 });
    }) as typeof fetch;

    // [39.3] 1080p WEB-DL held first; subsequent worse 720p WEB-DL must NOT replace it.
    await considerRelease(db, movie!.id, {
      guid: 'arr-1080',
      title: 'Arrival.2016.1080p.WEB-DL.H.264-GRP',
      downloadUrl: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      indexer: 'Idx', protocol: 'torrent', categories: [2000], seeders: 30,
      publishedAt: new Date(Date.now() - 5 * 60_000),
    }, mockFetch);
    await considerRelease(db, movie!.id, {
      guid: 'arr-720',
      title: 'Arrival.2016.720p.WEB-DL.H.264-GRP',
      downloadUrl: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      indexer: 'Idx', protocol: 'torrent', categories: [2000], seeders: 100,
      publishedAt: new Date(Date.now() - 2 * 60_000),
    }, mockFetch);
    const { rows: [held] } = await db.query<{ id: string; title: string }>(
      `select id, release->>'title' as title from pending_release where work_id = $1 and status = 'pending'`,
      [movie!.id],
    );
    assert.equal(held?.title, 'Arrival.2016.1080p.WEB-DL.H.264-GRP', 'worse 720p must not replace held 1080p');

    // [39.4] Concurrent grabPendingNow creates only 1 grab row.
    const [g1, g2] = await Promise.all([
      grabPendingNow(db, held!.id, mockFetch),
      grabPendingNow(db, held!.id, mockFetch),
    ]);
    const winners = [g1, g2].filter((r) => r?.grabId);
    assert.equal(winners.length, 1);
    assert.equal(addCalls, 1);

    // [39.6] Unmonitoring a movie expires its due pending release instead of grabbing it.
    await db.query(`delete from grab where work_id = $1`, [movie!.id]);
    await db.query(`update work set monitored = false where id = $1`, [movie!.id]);
    const { rows: [pUnmon] } = await db.query<{ id: string }>(
      `insert into pending_release (work_id, want_label, release, verdict, reason, grab_after)
       values ($1, 'Arrival', '{"guid":"u1","title":"Arrival.2016.1080p.WEB-DL.H.264-GRP","downloadUrl":"magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc","indexer":"Idx","protocol":"torrent"}'::jsonb, 'Accepted', 'Waiting', now() - interval '1 minute')
       returning id`,
      [movie!.id],
    );
    const procUnmon = await processPendingReleases(db, mockFetch);
    assert.equal(procUnmon.expired, 1);
    assert.equal(procUnmon.grabbed, 0);
    assert.equal((await db.query(`select status from pending_release where id = $1`, [pUnmon!.id])).rows[0]?.status, 'expired');

    // [39.5] Failed Usenet holds (no Usenet client) back off so a later Torrent hold still proceeds.
    await db.query(`update work set monitored = true where id = $1`, [movie!.id]);
    const { rows: [m2] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, target_id) values ('movie', 'Dune', 2021, true, now(), $1) returning id`,
      [qt!.id],
    );
    for (let i = 0; i < 26; i++) {
      await db.query(
        `insert into pending_release (work_id, want_label, release, verdict, reason, grab_after)
         values ($1, 'Arrival', $2::jsonb, 'Accepted', 'Waiting', now() - interval '10 minutes' + make_interval(secs => $3))`,
        [movie!.id, JSON.stringify({ guid: `nzb-${i}`, title: 'Arrival.2016.1080p.WEB-DL.H.264-GRP', downloadUrl: `http://nzb/${i}`, indexer: 'Nzb', protocol: 'usenet' }), i],
      );
    }
    await db.query(
      `insert into pending_release (work_id, want_label, release, verdict, reason, grab_after)
       values ($1, 'Dune', '{"guid":"tor-dune","title":"Dune.2021.1080p.WEB-DL.H.264-GRP","downloadUrl":"magnet:?xt=urn:btih:dddddddddddddddddddddddddddddddddddddddd","indexer":"Idx","protocol":"torrent"}'::jsonb, 'Accepted', 'Waiting', now() - interval '1 minute')`,
      [m2!.id],
    );
    const procBackoff = await processPendingReleases(db, mockFetch);
    assert.equal(procBackoff.grabbed, 1, 'torrent hold behind 26 unconfigured Usenet holds must proceed');

    // [39.11] Manual rss-sync bypasses cooldown while scheduled run honors cooldown.
    let rssHits = 0;
    const rssFetch = (async () => {
      rssHits++;
      return new Response('<rss><channel></channel></rss>', { status: 200, headers: { 'content-type': 'application/xml' } });
    }) as typeof fetch;
    await db.query(`insert into indexer (name, implementation, settings, enabled) values ('RssIdx', 'torznab', '{"url":"http://idx.local/api","apiKey":"k"}'::jsonb, true)`);
    await setSetting(db, 'rss.lastRun', Date.now());
    const handlers = coreHandlers(db, undefined, rssFetch);
    await handlers['rss-sync']!({});
    assert.equal(rssHits, 0, 'scheduled rss-sync respects interval cooldown');
    await handlers['rss-sync']!({ manual: true });
    assert.equal(rssHits, 1, 'manual rss-sync bypasses interval cooldown');

    // [39.7] Partial album import preserves uncovered deluxe bonus track while recycling replaced tracks.
    const base = await mkdtemp(join(tmpdir(), 'muse-batchb2-'));
    try {
      const musicRoot = join(base, 'music');
      const albumDir = join(musicRoot, 'Radiohead', 'OK Computer (1997)');
      const dlDir = join(base, 'dl');
      await mkdir(albumDir, { recursive: true });
      await mkdir(dlDir, { recursive: true });
      const oldT1 = join(albumDir, '01 Airbag.mp3');
      const oldBonus = join(albumDir, '13 Bonus Track.mp3');
      await writeFile(oldT1, 'old mp3 t1');
      await writeFile(oldBonus, 'deluxe bonus track');
      await writeFile(join(dlDir, '01 Airbag.flac'), 'new flac t1');

      const { rows: [mRoot] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'music') returning id`, [musicRoot]);
      const { rows: [alb] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, monitored, added_at, path, root_folder_id, metadata)
         values ('album', 'OK Computer', 1997, true, now(), $1, $2, '{"artistName":"Radiohead"}'::jsonb) returning id`,
        [albumDir, mRoot!.id],
      );
      await db.query(
        `insert into file (work_id, path, size) values ($1, $2, 10), ($1, $3, 18)`,
        [alb!.id, oldT1, oldBonus],
      );
      const { rows: [gr] } = await db.query<{ id: string }>(
        `insert into grab (work_id, release, status) values ($1, '{"title":"Radiohead - OK Computer [FLAC]","protocol":"torrent"}'::jsonb, 'importing') returning id`,
        [alb!.id],
      );
      await importDownload(db, gr!.id, dlDir, dlDir);
      assert.equal(await stat(oldT1).then(() => true, () => false), false, 'covered track 01 MP3 recycled');
      assert.equal(await stat(oldBonus).then(() => true, () => false), true, 'uncovered bonus track 13 preserved');
      assert.equal(await stat(join(albumDir, '01 Airbag.flac')).then(() => true, () => false), true, 'new FLAC track imported');

      // [39.10], [39.12], [39.13], [39.14] Recycle bin symlink escape, explicit dest root check, no-clobber 409, and retention reactivation.
      const moviesRoot = join(base, 'movies');
      const outsideDir = join(base, 'outside');
      const movieDir = join(moviesRoot, 'Interstellar (2014)');
      await mkdir(movieDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      const victim = join(outsideDir, 'victim.mkv');
      await writeFile(victim, 'do not delete');
      const origFile = join(movieDir, 'Interstellar (2014).mkv');
      await writeFile(origFile, 'recycled copy');

      const { rows: [mvRoot] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [moviesRoot]);
      const { rows: [retWork] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, monitored, added_at, path, root_folder_id)
         values ('movie', 'Interstellar', 2014, false, null, $1, $2) returning id`,
        [movieDir, mvRoot!.id],
      );

      const recycledPath = await recycle(db, origFile, moviesRoot);
      const symlinkInBin = join(moviesRoot, '.recycle', 'escape-link');
      await symlink(outsideDir, symlinkInBin);

      const app = buildApp({ db });
      // [39.10] Symlink escape blocked on DELETE and restore.
      const delEscape = await app.inject({ method: 'DELETE', url: '/api/system/recycle-bin', payload: { path: join(symlinkInBin, 'victim.mkv') } });
      assert.equal(delEscape.statusCode, 400);
      assert.equal(await stat(victim).then(() => true, () => false), true, 'outside symlink target untouched');

      // [39.12] Explicit destination outside configured roots rejected.
      const badDest = await app.inject({
        method: 'POST',
        url: '/api/system/recycle-bin/restore',
        payload: { path: recycledPath, destination: join(outsideDir, 'stolen.mkv') },
      });
      assert.equal(badDest.statusCode, 400);

      // [39.13] Occupied destination returns 409 without overwriting or removing recycled source.
      await mkdir(movieDir, { recursive: true });
      await writeFile(origFile, 'newer replacement');
      const conflictRes = await app.inject({
        method: 'POST',
        url: '/api/system/recycle-bin/restore',
        payload: { path: recycledPath },
      });
      assert.equal(conflictRes.statusCode, 409);
      assert.equal(await readFile(origFile, 'utf8'), 'newer replacement');
      assert.equal(await stat(recycledPath).then(() => true, () => false), true, 'recycled source kept after 409');

      // [39.14] Restoring into vacant path succeeds and reactivates title whose added_at was cleared by retention.
      await rm(origFile);
      const okRestore = await app.inject({
        method: 'POST',
        url: '/api/system/recycle-bin/restore',
        payload: { path: recycledPath },
      });
      assert.equal(okRestore.statusCode, 200);
      assert.equal(await readFile(origFile, 'utf8'), 'recycled copy');
      const { rows: [reactivated] } = await db.query<{ added_at: Date | null }>(`select added_at from work where id = $1`, [retWork!.id]);
      assert.ok(reactivated?.added_at, 'restored retention-cleaned work must have added_at restored');

      // [52.7] enqueue merges payload flags on dedupe conflict.
      await enqueue(db, 'sync-episodes', { workId: retWork!.id }, { dedupeKey: `sync-episodes:${retWork!.id}` });
      await enqueue(db, 'sync-episodes', { workId: retWork!.id, searchAfter: true }, { dedupeKey: `sync-episodes:${retWork!.id}`, priority: 10 });
      const { rows: [mergedJob] } = await db.query<{ payload: { searchAfter?: boolean }; priority: number }>(
        `select payload, priority from job where dedupe_key = $1`,
        [`sync-episodes:${retWork!.id}`],
      );
      assert.equal(mergedJob?.payload.searchAfter, true);
      assert.equal(mergedJob?.priority, 10);

      await app.close();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }));
