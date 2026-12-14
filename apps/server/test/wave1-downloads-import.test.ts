import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDownloadClient } from '@muse/acquire';
import { parse } from '@muse/parser';
import { PRESETS } from '@muse/quality';
import { buildApp } from '../src/app.ts';
import { rankRawReleases } from '../src/acquire.ts';
import { evaluatePreImportQuality } from '../src/import-decision.ts';
import { syncTrackedDownloads } from '../src/tracked-downloads.ts';
import { skip, testDb } from './db.ts';

test('H12: NZBGet post-processing and SABnzbd history Queued/QuickCheck expose stage to prevent false stalls', async () => {
  const nzbgetFetch = (async (_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.method === 'listgroups') {
      return Response.json({
        result: [
          { NZBID: 10, NZBName: 'Movie.2024', Category: 'movies', FileSizeLo: 1000, FileSizeHi: 0, RemainingSizeLo: 0, RemainingSizeHi: 0, Status: 'UNPACKING' },
          { NZBID: 11, NZBName: 'Show.S01E01', Category: 'tv', FileSizeLo: 1000, FileSizeHi: 0, RemainingSizeLo: 0, RemainingSizeHi: 0, Status: 'REPAIRING' },
        ],
      });
    }
    return Response.json({ result: [] });
  }) as typeof fetch;

  const ng = createDownloadClient('nzbget', { url: 'http://ng.local:6789', username: 'u', password: 'p', fetch: nzbgetFetch });
  const ngItems = await ng.list();
  assert.equal(ngItems[0]!.stage, 'extracting');
  assert.equal(ngItems[1]!.stage, 'repairing');

  const sabFetch = (async (url: string | URL) => {
    const mode = new URL(String(url)).searchParams.get('mode');
    if (mode === 'queue') return Response.json({ queue: { slots: [] } });
    return Response.json({
      history: {
        slots: [
          { nzo_id: 's1', name: 'Job1', category: 'movies', bytes: 1000, status: 'Queued' },
          { nzo_id: 's2', name: 'Job2', category: 'movies', bytes: 1000, status: 'QuickCheck' },
        ],
      },
    });
  }) as typeof fetch;

  const sab = createDownloadClient('sabnzbd', { url: 'http://sab.local:8080', apiKey: 'k', fetch: sabFetch });
  const sabItems = await sab.list();
  assert.equal(sabItems[0]!.stage, 'queued');
  assert.equal(sabItems[1]!.stage, 'quickcheck');
});

test('C1: blocked Muse grabs and blocked external items stay import_blocked across polls (no 30s re-import loop)', { skip }, async () => {
  const { db, drop } = await testDb('wave1_c1');
  const root = await mkdtemp(join(tmpdir(), 'muse-w1-c1-'));
  try {
    const dlDir = join(root, 'downloads');
    const movieFileDir = join(dlDir, 'Blocked.Film.2024.720p-GRP');
    await mkdir(movieFileDir, { recursive: true });
    await writeFile(join(movieFileDir, 'Blocked.Film.2024.720p-GRP.mkv'), 'x'.repeat(2048));

    const { rows: [work] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status) values ('movie', 'Blocked Film', 2024, now(), 'active') returning id`,
    );
    const { rows: [client] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, options, enabled, category)
       values ('SAB', 'sabnzbd', '{"url":"http://sab.local:8080","apiKey":"k"}', '{"categories":{"movie":"movies"}}', true, 'movies') returning id`,
    );
    const { rows: [grab] } = await db.query<{ id: string }>(
      `insert into grab (work_id, client_id, client_item_id, status, error, release)
       values ($1, $2, 'nzo_muse_blocked', 'failed', 'Downgrade blocked', '{"title":"Blocked.Film.2024.720p-GRP","guid":"g1","protocol":"usenet","indexer":"idx","downloadUrl":"http://x","categories":[2000]}')
       returning id`,
      [work!.id, client!.id],
    );
    await db.query(
      `insert into tracked_download (client_id, client_item_id, protocol, origin, grab_id, work_id, title, category, state, status, status_messages, output_path, local_path)
       values ($1, 'nzo_muse_blocked', 'usenet', 'muse', $2, $3, 'Blocked.Film.2024.720p-GRP', 'movies', 'import_blocked', 'warning', '[{"code":"downgrade","message":"Downgrade blocked"}]'::jsonb, $4, $4)`,
      [client!.id, grab!.id, work!.id, movieFileDir],
    );
    await db.query(
      `insert into tracked_download (client_id, client_item_id, protocol, origin, work_id, title, category, state, status, status_messages, output_path, local_path)
       values ($1, 'nzo_ext_blocked', 'usenet', 'external', $2, 'Blocked.Film.2024.720p-GRP', 'movies', 'import_blocked', 'warning', '[{"code":"downgrade","message":"Downgrade blocked"}]'::jsonb, $3, $3)`,
      [client!.id, work!.id, movieFileDir],
    );

    const mockFetch = (async (url: string | URL) => {
      const mode = new URL(String(url)).searchParams.get('mode');
      if (mode === 'queue') return Response.json({ queue: { slots: [] } });
      return Response.json({
        history: {
          slots: [
            { nzo_id: 'nzo_muse_blocked', name: 'Blocked.Film.2024.720p-GRP', category: 'movies', bytes: 2048, status: 'Completed', storage: movieFileDir },
            { nzo_id: 'nzo_ext_blocked', name: 'Blocked.Film.2024.720p-GRP', category: 'movies', bytes: 2048, status: 'Completed', storage: movieFileDir },
          ],
        },
      });
    }) as typeof fetch;

    await syncTrackedDownloads(db, mockFetch);

    const { rows } = await db.query<{ client_item_id: string; state: string; status_messages: { code: string }[] }>(
      `select client_item_id, state, status_messages from tracked_download order by client_item_id`,
    );
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.state, 'import_blocked', `${r.client_item_id} must remain import_blocked`);
      assert.equal(r.status_messages[0]?.code, 'downgrade', `${r.client_item_id} must preserve downgrade message`);
    }
    const { rows: jobs } = await db.query(`select * from job where kind in ('import-tracked-download', 'import-download')`);
    assert.equal(jobs.length, 0, 'blocked items must not re-enqueue import jobs');
  } finally {
    await drop();
    await rm(root, { recursive: true, force: true });
  }
});

test('H13 & H14: evaluatePreImportQuality handles empty {} facts + strips indexerFlags; rankRawReleases prefers clean copy over passwordProtected duplicate', { skip }, async () => {
  const { db, drop } = await testDb('wave1_h13');
  const root = await mkdtemp(join(tmpdir(), 'muse-w1-h13-'));
  try {
    const incomingPath = join(root, 'Dune.2021.2160p.WEB-DL.mkv');
    await writeFile(incomingPath, 'x'.repeat(4096));

    const { rows: [work] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status) values ('movie', 'Dune', 2021, now(), 'active') returning id`,
    );
    // Insert existing file with empty `{}` facts (default JSONB) and 1080p filename.
    await db.query(
      `insert into file (work_id, path, size, mtime, release_title, facts)
       values ($1, '/media/movies/Dune (2021)/Dune.2021.1080p.WEB-DL.mkv', 2000, now(), 'Dune.2021.1080p.WEB-DL-GRP', '{}'::jsonb)`,
      [work!.id],
    );

    const targetWithSearchRule = {
      ...PRESETS.best4kHdr,
      sizeMbPerHour: undefined,
      indexerFlags: { freeleech: 'must' as const },
    };
    const dec = await evaluatePreImportQuality(db, {
      workId: work!.id,
      workKind: 'movie',
      runtimeMin: 155,
      filePath: incomingPath,
      releaseTitle: 'Dune.2021.2160p.WEB-DL-GRP',
      facts: parse('Dune.2021.2160p.WEB-DL-GRP'),
      target: targetWithSearchRule,
    });
    assert.equal(dec.allowed, true, `2160p upgrade over 1080p with empty {} facts and search-only indexerFlags must succeed (got: ${JSON.stringify(dec)})`);

    // H14: passwordProtected copy from Indexer A must NOT shadow clean copy from Indexer B.
    const ranked = await rankRawReleases(
      db,
      { id: work!.id, kind: 'movie', title: 'Dune', year: 2021, path: null, root_folder_id: null, runtime: 155, original_language: 'en', artist: null, aliases: [], alt_titles: [], release: null },
      { label: 'Dune', unitIds: [] },
      PRESETS.best4kHdr,
      [
        {
          guid: 'pw-1',
          title: 'Dune.2021.1080p.BluRay.x264-GRP',
          downloadUrl: 'http://idx-a/dl/1',
          protocol: 'usenet',
          sizeBytes: 10_000_000_000,
          categories: [2000],
          indexer: 'IdxA',
          passwordProtected: true,
        },
        {
          guid: 'clean-1',
          title: 'Dune.2021.1080p.BluRay.x264-GRP',
          downloadUrl: 'http://idx-b/dl/1',
          protocol: 'usenet',
          sizeBytes: 10_000_000_000,
          categories: [2000],
          indexer: 'IdxB',
          passwordProtected: false,
        },
      ],
      {},
    );
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0]!.accepted, true, 'clean duplicate must survive post-score deduplication');
    assert.equal(ranked[0]!.release.indexer, 'IdxB');
  } finally {
    await drop();
    await rm(root, { recursive: true, force: true });
  }
});

test('H16, M13 & H19: /api/downloads/* enforces admin RBAC, refuses deleteData on library overlap in single & bulk, and populates multi-key blocklist', { skip }, async () => {
  const { db, drop } = await testDb('wave1_http');
  const root = await mkdtemp(join(tmpdir(), 'muse-w1-http-'));
  const libRoot = join(root, 'media');
  const dlRoot = join(root, 'downloads');
  await mkdir(libRoot, { recursive: true });
  await mkdir(dlRoot, { recursive: true });

  const removedCalls: { hash: string; deleteFiles: string }[] = [];
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/v2/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=ok; Path=/' } });
    if (u.includes('/api/v2/torrents/info')) {
      return Response.json([
        { hash: 'deadbeef11111111111111111111111111111111', name: 'Safe.Item.2024', size: 1000, progress: 1, eta: 0, state: 'pausedUP', save_path: dlRoot, content_path: join(dlRoot, 'Safe.Item.2024') },
        { hash: 'cafebabe22222222222222222222222222222222', name: 'Unsafe.LibOverlap.2024', size: 1000, progress: 1, eta: 0, state: 'pausedUP', save_path: libRoot, content_path: join(libRoot, 'Unsafe.LibOverlap.2024') },
      ]);
    }
    if (u.endsWith('/api/v2/torrents/delete')) {
      const p = new URLSearchParams(String(init?.body ?? ''));
      removedCalls.push({ hash: p.get('hashes') ?? '', deleteFiles: p.get('deleteFiles') ?? '' });
      return new Response('');
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({ db, fetch: mockFetch });
  try {
    // Create admin & non-admin users.
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'password123' } });
    assert.equal(setup.statusCode, 201);
    const adminCookie = setup.cookies.find((c) => c.name === 'muse_session')!.value;

    const createMember = await app.inject({
      method: 'POST',
      url: '/api/users',
      cookies: { muse_session: adminCookie },
      payload: { username: 'member', password: 'password123', roles: ['request'] },
    });
    assert.equal(createMember.statusCode, 201);
    const loginMember = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'member', password: 'password123' },
    });
    assert.equal(loginMember.statusCode, 200);
    const memberCookie = loginMember.cookies.find((c) => c.name === 'muse_session')!.value;

    await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [libRoot]);
    const { rows: [work] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status) values ('movie', 'Safe Item', 2024, now(), 'active') returning id`,
    );
    const { rows: [client] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled) values ('qBit', 'qbittorrent', '{"url":"http://qb.local:8080","username":"u","password":"p"}', true) returning id`,
    );
    const { rows: [tdSafe] } = await db.query<{ id: string }>(
      `insert into tracked_download (client_id, client_item_id, protocol, origin, work_id, title, state, size_bytes, output_path, local_path)
       values ($1, 'deadbeef11111111111111111111111111111111', 'torrent', 'external', $2, 'Safe.Item.2024.1080p-GRP', 'import_pending', 1000, $3, $3) returning id`,
      [client!.id, work!.id, join(dlRoot, 'Safe.Item.2024')],
    );
    const { rows: [tdUnsafe] } = await db.query<{ id: string }>(
      `insert into tracked_download (client_id, client_item_id, protocol, origin, work_id, title, state, size_bytes, output_path, local_path)
       values ($1, 'cafebabe22222222222222222222222222222222', 'torrent', 'external', $2, 'Unsafe.LibOverlap.2024.1080p-GRP', 'import_pending', 1000, $3, $3) returning id`,
      [client!.id, work!.id, join(libRoot, 'Unsafe.LibOverlap.2024')],
    );

    // Non-admin RBAC checks (403 on mutating routes).
    const rPoll = await app.inject({ method: 'POST', url: '/api/downloads/poll', cookies: { muse_session: memberCookie } });
    assert.equal(rPoll.statusCode, 403);
    const rDel = await app.inject({ method: 'DELETE', url: `/api/downloads/${tdSafe!.id}`, cookies: { muse_session: memberCookie } });
    assert.equal(rDel.statusCode, 403);
    const rBulk = await app.inject({ method: 'POST', url: '/api/downloads/bulk', cookies: { muse_session: memberCookie }, payload: { action: 'ignore', ids: [tdSafe!.id] } });
    assert.equal(rBulk.statusCode, 403);

    // Single DELETE refuses 409 on library overlap.
    const rOverlap = await app.inject({ method: 'DELETE', url: `/api/downloads/${tdUnsafe!.id}?deleteData=true`, cookies: { muse_session: adminCookie } });
    assert.equal(rOverlap.statusCode, 409);

    // Bulk remove with deleteData=true refuses the unsafe item (without removing it from qBit) and removes+blocklists the safe item with info_hash!
    const rBulkDel = await app.inject({
      method: 'POST',
      url: '/api/downloads/bulk',
      cookies: { muse_session: adminCookie },
      payload: { action: 'remove', ids: [tdSafe!.id, tdUnsafe!.id], deleteData: true, blocklist: true },
    });
    assert.equal(rBulkDel.statusCode, 200);
    const body = rBulkDel.json();
    assert.equal(body.processed, 1);
    assert.equal(body.errors.length, 1);
    assert.equal(body.errors[0].id, tdUnsafe!.id);
    assert.deepEqual(removedCalls, [{ hash: 'deadbeef11111111111111111111111111111111', deleteFiles: 'true' }]);

    const { rows: bl } = await db.query<{ info_hash: string | null; normalized_title: string | null; protocol: string | null }>(
      `select info_hash, normalized_title, protocol from blocklist where work_id = $1`,
      [work!.id],
    );
    assert.equal(bl.length, 1);
    assert.equal(bl[0]!.info_hash, 'deadbeef11111111111111111111111111111111');
    assert.ok(bl[0]!.normalized_title, 'normalized_title must be populated via addToBlocklist');
    assert.equal(bl[0]!.protocol, 'torrent');
  } finally {
    await app.close();
    await drop();
    await rm(root, { recursive: true, force: true });
  }
});
