import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDownloadClient } from '@muse/acquire';
import { checkQueue, canSafelyDeleteDownloadData, importDownload, importFile, mediaFiles, normTitle, workInfo } from '../src/acquire.ts';
import { classifySampleOrCorrupt } from '../src/import-decision.ts';
import { getDownloadsOverview, importTrackedDownload, syncTrackedDownloads } from '../src/tracked-downloads.ts';
import { skip, testDb } from './db.ts';

const exists = (p: string) => stat(p).then(() => true, () => false);

test('qBittorrent queuedUP maps to seeding (never completed) and captures speed/peers', async () => {
  const mockFetch = (async (input: string | URL) => {
    const u = String(input);
    if (u.endsWith('/api/v2/auth/login')) {
      return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=abc; Path=/' } });
    }
    if (u.includes('/api/v2/torrents/info')) {
      return Response.json([
        {
          hash: 'aabbccdd',
          name: 'Dune.Part.Two.2024.2160p.WEB-DL',
          size: 10_000_000_000,
          completed: 10_000_000_000,
          progress: 1,
          eta: 8640000,
          state: 'queuedUP',
          save_path: '/downloads/torrents',
          content_path: '/downloads/torrents/Dune.Part.Two.2024.2160p.WEB-DL',
          category: 'movies',
          ratio: 0,
          seeding_time: 5,
          num_seeds: 14,
          num_leechs: 3,
          dlspeed: 0,
          upspeed: 2_500_000,
        },
      ]);
    }
    return new Response('Not found', { status: 404 });
  }) as typeof fetch;

  const cli = createDownloadClient('qbittorrent', { url: 'http://qbit.local:8080', username: 'u', password: 'p', fetch: mockFetch });
  const list = await cli.list('movies');
  assert.equal(list.length, 1);
  assert.equal(list[0]!.state, 'seeding', 'queuedUP must be treated as seeding so removeCompleted never deletes before H&R');
  assert.equal(list[0]!.uploadSpeedBps, 2_500_000);
  assert.equal(list[0]!.seeders, 14);
  assert.equal(list[0]!.leechers, 3);
});

test('sample classification protects real titles containing Sample and rejects short clips', () => {
  assert.equal(
    classifySampleOrCorrupt({ filePath: '/dl/The.Sample.2024.1080p.mkv', sizeBytes: 4_000_000_000, durationSec: 5400 }),
    null,
    'real 90m movie titled The Sample must not be rejected',
  );
  assert.equal(
    classifySampleOrCorrupt({ filePath: '/dl/Show.S01E03.Blood.Sample.1080p.mkv', sizeBytes: 1_200_000_000 }),
    null,
    'large episode >300 MiB containing Sample in title must not be rejected without probe',
  );
  assert.equal(
    classifySampleOrCorrupt({ filePath: '/dl/Movie.Sample.mkv', sizeBytes: 25_000_000 })?.code,
    'sample',
  );
  assert.equal(
    classifySampleOrCorrupt({ filePath: '/dl/clip.mkv', sizeBytes: 50_000_000, durationSec: 45, expectedRuntimeMin: 60 })?.code,
    'sample',
  );
  assert.equal(
    classifySampleOrCorrupt({ filePath: '/dl/broken.mkv', sizeBytes: 500_000_000, durationSec: 0 })?.code,
    'corrupt',
  );
  assert.equal(normTitle("Schindler's List"), normTitle('Schindlers List'));
  assert.equal(normTitle("It's Always Sunny"), normTitle('Its Always Sunny'));
});

test('canSafelyDeleteDownloadData allows deleting sibling download folder when savePath is shared parent /data', () => {
  const safe = canSafelyDeleteDownloadData(
    [],
    'c1',
    { contentPath: '/data/downloads/Movie.2024', savePath: '/data', name: 'Movie.2024' },
    ['/data/movies/Movie (2024)/Movie (2024).mkv'],
    ['/data/movies'],
  );
  assert.equal(safe, true, 'root folder /data/movies inside /data must not block deleting /data/downloads/Movie.2024');

  const unsafe = canSafelyDeleteDownloadData(
    [],
    'c1',
    { contentPath: '/data/movies/Movie (2024)', savePath: '/data/movies', name: 'Movie (2024)' },
    ['/data/movies/Movie (2024)/Movie (2024).mkv'],
    ['/data/movies'],
  );
  assert.equal(unsafe, false, 'overlapping library folder must always be blocked');
});

test('external SABnzbd backlog is polled & adopted with 0 Muse grabs, moves file, cleans job folder & SAB history, and surfaces unmatched items', { skip }, async () => {
  const ctx = await testDb('tracked_ext');
  const { db } = ctx;
  const base = await mkdtemp(join(tmpdir(), 'muse-tracked-'));
  try {
    const moviesRoot = join(base, 'media', 'movies');
    const dlComplete = join(base, 'downloads', 'complete');
    const matchedJob = join(dlComplete, 'Dune.Part.Two.2024.2160p.WEB-DL');
    const unmatchedJob = join(dlComplete, 'a8f92d4c10e7b2');
    await mkdir(moviesRoot, { recursive: true });
    await mkdir(matchedJob, { recursive: true });
    await mkdir(unmatchedJob, { recursive: true });
    await writeFile(join(matchedJob, 'Dune.Part.Two.2024.2160p.WEB-DL.mkv'), Buffer.alloc(4096, 1));
    await writeFile(join(unmatchedJob, 'mystery_video.mkv'), Buffer.alloc(4096, 2));

    const { rows: [root] } = await db.query<{ id: string }>(
      `insert into root_folder (path, kind) values ($1, 'movie') returning id`,
      [moviesRoot],
    );
    const { rows: [work] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, root_folder_id, added_at, monitored, status)
       values ('movie', 'Dune: Part Two', 2024, $1, now(), true, 'active') returning id`,
      [root!.id],
    );
    await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, category, enabled)
       values ('SABnzbd', 'sabnzbd', '{"url":"http://sab.local:8080","apiKey":"k"}'::jsonb, 'movies', true) returning id`,
    );

    const removedHistoryIds: string[] = [];
    const mockFetch = (async (input: string | URL) => {
      const u = new URL(String(input));
      const mode = u.searchParams.get('mode');
      if (mode === 'queue') {
        return Response.json({ queue: { slots: [], kbpersec: '0', paused: false } });
      }
      if (mode === 'history' && u.searchParams.get('name') === 'delete') {
        removedHistoryIds.push(u.searchParams.get('value') ?? '');
        return Response.json({ status: true });
      }
      if (mode === 'history') {
        return Response.json({
          history: {
            slots: [
              { nzo_id: 'SABnzbd_nzo_match1', name: 'Dune.Part.Two.2024.2160p.WEB-DL', category: 'movies', bytes: 4096, status: 'Completed', storage: matchedJob },
              { nzo_id: 'SABnzbd_nzo_unmatched1', name: 'a8f92d4c10e7b2', category: 'movies', bytes: 4096, status: 'Completed', storage: unmatchedJob },
            ],
          },
        });
      }
      return Response.json({ status: true });
    }) as typeof fetch;

    const pollRes = await syncTrackedDownloads(db, mockFetch);
    assert.equal(pollRes.polledClients, 1);
    assert.equal(pollRes.trackedCount, 2);

    const overviewBefore = await getDownloadsOverview(db, { isAdmin: true });
    assert.equal(overviewBefore.clients.length, 1);
    assert.equal(overviewBefore.items.length, 2);

    const matchedTd = overviewBefore.items.find((i) => i.clientItemId === 'SABnzbd_nzo_match1');
    const unmatchedTd = overviewBefore.items.find((i) => i.clientItemId === 'SABnzbd_nzo_unmatched1');
    assert.equal(matchedTd?.origin, 'external');
    assert.equal(matchedTd?.workId, work!.id);
    assert.equal(matchedTd?.state, 'import_pending');
    assert.equal(unmatchedTd?.origin, 'external');
    assert.equal(unmatchedTd?.state, 'import_blocked');

    const imp = await importTrackedDownload(db, matchedTd!.id, { fetch: mockFetch });
    assert.equal(imp.imported.length, 1);
    assert.equal(await exists(imp.imported[0]!), true);
    assert.equal(await exists(matchedJob), false, 'Usenet job folder should be cleaned after move');
    assert.deepEqual(removedHistoryIds, ['SABnzbd_nzo_match1'], 'Usenet history slot should be removed immediately');

    const { rows: [tdAfter] } = await db.query<{ state: string }>(`select state from tracked_download where id = $1`, [matchedTd!.id]);
    assert.equal(tdAfter?.state, 'imported');
  } finally {
    await rm(base, { recursive: true, force: true });
    await ctx.drop();
  }
});

test('pre-import gatekeeper blocks downgrades before touching disk, extras never overwrite real episodes, and replaceOlder preserves multi-episode files', { skip }, async () => {
  const ctx = await testDb('tracked_safe');
  const { db } = ctx;
  const base = await mkdtemp(join(tmpdir(), 'muse-safe-import-'));
  try {
    const tvRoot = join(base, 'media', 'tv');
    const dlDir = join(base, 'downloads');
    await mkdir(tvRoot, { recursive: true });
    await mkdir(dlDir, { recursive: true });

    const { rows: [root] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'series') returning id`, [tvRoot]);
    const { rows: [target4k] } = await db.query<{ id: string }>(
      `insert into quality_target (name, is_default, config) values ('4K Cinema', true, $1::jsonb) returning id`,
      [JSON.stringify({
        name: '4K Cinema',
        kind: 'video',
        resolutions: { '2160p': 'prefer', '1080p': 'prefer', '720p': 'never', '576p': 'never', '480p': 'never' },
        sources: { webdl: 'prefer', bluray: 'prefer', webrip: 'prefer', web: 'prefer', remux: 'prefer', hdtv: 'avoid', dvd: 'never', cam: 'never', telesync: 'never' },
        hdr: { dv: 'prefer', hdr10plus: 'prefer', hdr10: 'prefer', hdr: 'prefer', hlg: 'prefer', sdr: 'avoid' },
        videoCodecs: { h265: 'prefer', h264: 'prefer' },
        audio: { atmos: 'prefer', truehd: 'prefer', ddp: 'prefer' },
        languages: { original: 'prefer' },
        criteriaOrder: ['resolution', 'hdr', 'source', 'audio'],
      })],
    );
    const { rows: [work] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, root_folder_id, target_id, added_at, monitored, status)
       values ('series', 'Andor', 2022, $1, $2, now(), true, 'active') returning id`,
      [root!.id, target4k!.id],
    );
    const { rows: [ep1] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Kassa', '{"aired":{"season":1,"episode":1}}'::jsonb) returning id`,
      [work!.id],
    );
    const { rows: [ep2] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'That Would Be Me', '{"aired":{"season":1,"episode":2}}'::jsonb) returning id`,
      [work!.id],
    );
    const { rows: [ep5] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'The Axe Forgets', '{"aired":{"season":1,"episode":5}}'::jsonb) returning id`,
      [work!.id],
    );
    const { rows: [cli] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled) values ('qBit', 'qbittorrent', '{"url":"http://qbit.local:8080"}'::jsonb, true) returning id`,
    );

    const wInfo = (await workInfo(db, work!.id))!;

    // 1. Seed a multi-episode 2160p file covering S01E01-E02.
    const multiSrc = join(dlDir, 'Andor.S01E01E02.2160p.WEB-DL.mkv');
    await writeFile(multiSrc, 'multi-ep-2160p-data');
    const importedMulti = await importFile(db, wInfo, multiSrc, 'Andor.S01E01E02.2160p.WEB-DL', {
      title: 'Andor', season: 1, episodes: [1, 2], resolution: '2160p', source: 'webdl', hdr: ['hdr10'], audioCodecs: [], languages: [], seasonPack: false, proper: false, repack: false, atmos: false, threeD: false, hardcodedSubs: false,
    }, 'keep');
    assert.equal(await exists(importedMulti), true);

    // 2. Attempt to import a 720p downgrade for S01E01 via importDownload — must be BLOCKED and leave 2160p file intact!
    const downDir = join(dlDir, 'Andor.S01E01.720p');
    await mkdir(downDir, { recursive: true });
    await writeFile(join(downDir, 'Andor.S01E01.720p.WEB-DL.mkv'), '720p-downgrade-data');
    const { rows: [downGrab] } = await db.query<{ id: string }>(
      `insert into grab (work_id, unit_ids, client_id, client_item_id, status, release)
       values ($1, $2, $3, 'hash-down', 'downloading', '{"guid":"g-down","title":"Andor.S01E01.720p.WEB-DL","downloadUrl":"http://x","protocol":"torrent","categories":[],"indexer":"ix"}'::jsonb) returning id`,
      [work!.id, [ep1!.id], cli!.id],
    );
    await importDownload(db, downGrab!.id, downDir, downDir);
    const { rows: [downAfter] } = await db.query<{ status: string; error: string | null }>(`select status, error from grab where id = $1`, [downGrab!.id]);
    assert.equal(downAfter?.status, 'failed');
    assert.match(downAfter?.error ?? '', /Downgrade blocked/i);
    assert.equal(await exists(importedMulti), true, 'existing 2160p file must NOT be touched on downgrade');

    // 3. Even if a forced 2160p single-episode S01E01 is imported, replaceOlder must NOT delete S01E01-E02 (which also holds ep2)!
    const singleEp1Src = join(dlDir, 'Andor.S01E01.2160p.WEB-DL.mkv');
    await writeFile(singleEp1Src, 'single-ep1-2160p');
    await importFile(db, wInfo, singleEp1Src, 'Andor.S01E01.2160p.WEB-DL', {
      title: 'Andor', season: 1, episodes: [1], resolution: '2160p', source: 'webdl', hdr: ['dv'], audioCodecs: [], languages: [], seasonPack: false, proper: false, repack: false, atmos: false, threeD: false, hardcodedSubs: false,
    }, 'keep');
    assert.equal(await exists(importedMulti), true, 'S01E01-E02 must survive when only S01E01 is imported');
    const { rows: multiDb } = await db.query(`select id from file where path = $1`, [importedMulti]);
    assert.equal(multiDb.length, 1, 'S01E01-E02 DB row must not be deleted');

    // 4. Multi-file single-episode release with an extra (`Making.Of.mkv`) & `Extras/` folder must NOT overwrite S01E05!
    const ep5Dir = join(dlDir, 'Andor.S01E05.1080p');
    await mkdir(join(ep5Dir, 'Extras'), { recursive: true });
    await writeFile(join(ep5Dir, 'Andor.S01E05.1080p.WEB-DL.mkv'), 'REAL-EPISODE-5-CONTENT');
    await writeFile(join(ep5Dir, 'Making.Of.mkv'), 'EXTRA-BONUS-CLIP');
    await writeFile(join(ep5Dir, 'Extras', 'BehindTheScenes.mkv'), 'EXCLUDED-DIR-CLIP');
    const scanned = await mediaFiles(ep5Dir);
    assert.equal(scanned.some((p) => p.includes('BehindTheScenes')), false, 'Extras/ dir must be excluded');

    const { rows: [ep5Grab] } = await db.query<{ id: string }>(
      `insert into grab (work_id, unit_ids, client_id, client_item_id, status, release)
       values ($1, $2, $3, 'hash-ep5', 'downloading', '{"guid":"g-ep5","title":"Andor.S01E05.1080p.WEB-DL","downloadUrl":"http://x","protocol":"torrent","categories":[],"indexer":"ix"}'::jsonb) returning id`,
      [work!.id, [ep5!.id], cli!.id],
    );
    await importDownload(db, ep5Grab!.id, ep5Dir, ep5Dir);
    const { rows: ep5Files } = await db.query<{ path: string; size: number }>(`select path, size from file where work_id = $1 and $2 = any(unit_ids)`, [work!.id, ep5!.id]);
    assert.equal(ep5Files.length, 1);
    assert.equal(Number(ep5Files[0]!.size), Buffer.byteLength('REAL-EPISODE-5-CONTENT'), 'real episode must NOT be overwritten by Making.Of.mkv');
    void ep2;
  } finally {
    await rm(base, { recursive: true, force: true });
    await ctx.drop();
  }
});

test('stale importing watchdog reclaims crash-orphaned tracked_download and grab rows', { skip }, async () => {
  const ctx = await testDb('tracked_stale');
  const { db } = ctx;
  try {
    const { rows: [work] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored, status) values ('movie', 'Stale Film', 2024, now(), true, 'active') returning id`);
    const { rows: [cli] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled) values ('SAB', 'sabnzbd', '{"url":"http://sab.local:8080","apiKey":"k"}'::jsonb, true) returning id`,
    );
    const { rows: [grabRow] } = await db.query<{ id: string }>(
      `insert into grab (work_id, client_id, client_item_id, status, release, updated_at)
       values ($1, $2, 'nzo-stale', 'importing', '{"guid":"g","title":"Stale.Film.2024","downloadUrl":"http://x","protocol":"usenet","categories":[],"indexer":"ix"}'::jsonb, now() - interval '30 minutes') returning id`,
      [work!.id, cli!.id],
    );
    await db.query(
      `insert into tracked_download (client_id, client_item_id, protocol, origin, grab_id, work_id, title, state, importing_started_at, updated_at)
       values ($1, 'nzo-stale', 'usenet', 'muse', $2, $3, 'Stale.Film.2024', 'importing', now() - interval '30 minutes', now() - interval '30 minutes')`,
      [cli!.id, grabRow!.id, work!.id],
    );

    const mockFetch = (async (input: string | URL) => {
      const u = new URL(String(input));
      if (u.searchParams.get('mode') === 'queue') return Response.json({ queue: { slots: [] } });
      return Response.json({ history: { slots: [] } });
    }) as typeof fetch;

    await checkQueue(db, mockFetch);
    const { rows: [td] } = await db.query<{ state: string }>(`select state from tracked_download where grab_id = $1`, [grabRow!.id]);
    const { rows: [g] } = await db.query<{ status: string }>(`select status from grab where id = $1`, [grabRow!.id]);
    assert.notEqual(td?.state, 'importing', 'stale tracked_download must be reclaimed out of importing');
    assert.notEqual(g?.status, 'importing', 'stale grab must be reclaimed out of importing');
  } finally {
    await ctx.drop();
  }
});
