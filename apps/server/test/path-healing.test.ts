import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { importDownload } from '../src/acquire.ts';
import { auditDownloadClient, auditIntegrations } from '../src/integration-health.ts';
import {
  deletePathMapping,
  derivePathMapping,
  discoverClientPathMapping,
  findMatchingPathMapping,
  mapPath,
  pathMappings,
  upsertPathMapping,
} from '../src/path-healing.ts';
import { skip, testDb } from './db.ts';

test('findMatchingPathMapping: client-specific rule beats global rule of equal prefix length', () => {
  const mappings = [
    { id: 'global', clientId: null, remote: '/downloads/', local: '/data/torrents' },
    { id: 'sab', clientId: 'sab-1', remote: '/downloads', local: '/downloads' },
  ];
  const winner = findMatchingPathMapping(mappings, 'sab-1', '/downloads/complete/Movie');
  assert.equal(winner?.id, 'sab');
  assert.equal(mapPath(mappings, 'sab-1', '/downloads/complete/Movie'), '/downloads/complete/Movie');
  assert.equal(mapPath(mappings, 'qbt-1', '/downloads/complete/Movie'), '/data/torrents/complete/Movie');
});

test('derivePathMapping: computes minimal safe prefixes for Linux, nested, Windows, and library-adjacent paths', () => {
  assert.deepEqual(
    derivePathMapping('/data/usenet/complete/movies/Dune.2024', '/downloads/complete/movies/Dune.2024', ['/media/movies']),
    { remote: '/data/usenet', local: '/downloads', isIdentity: false, wrapsLibrary: false },
  );
  assert.deepEqual(
    derivePathMapping('/complete/Dune.2024', '/downloads/complete/Dune.2024', ['/media/movies']),
    { remote: '/complete', local: '/downloads/complete', isIdentity: false, wrapsLibrary: false },
  );
  assert.deepEqual(
    derivePathMapping('D:\\Downloads\\complete\\Dune.2024', '/downloads/complete/Dune.2024', ['/media/movies']),
    { remote: 'D:\\Downloads', local: '/downloads', isIdentity: false, wrapsLibrary: false },
  );
  // Preserves leading backslashes for Windows UNC paths so round-trip matching works.
  assert.deepEqual(
    derivePathMapping('\\\\nas\\share\\complete\\Dune.2024', '/downloads/complete/Dune.2024', ['/media/movies']),
    { remote: '\\\\nas\\share', local: '/downloads', isIdentity: false, wrapsLibrary: false },
  );
  // Steps down to avoid wrapping a library root when a tighter download subfolder exists.
  assert.deepEqual(
    derivePathMapping('/usenet/complete/Dune.2024', '/data/complete/Dune.2024', ['/data/movies']),
    { remote: '/usenet/complete', local: '/data/complete', isIdentity: false, wrapsLibrary: false },
  );
  // Refuses to map inside a library root folder.
  assert.equal(
    derivePathMapping('/downloads/Dune.2024', '/media/movies/Dune.2024', ['/media/movies']),
    null,
  );
});

test('unmapped pending SABnzbd subfolder under an existing downloads folder is info (not an unreadable error)', { skip }, async (t) => {
  const { db, drop } = await testDb('path_heal_pending');
  const dir = await mkdtemp(join(tmpdir(), 'muse-path-pending-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  const downloadsRoot = join(dir, 'downloads');
  const moviesRoot = join(dir, 'movies');
  await mkdir(downloadsRoot, { recursive: true });
  await mkdir(moviesRoot, { recursive: true });
  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [moviesRoot]);

  // Create completeDir (the client's reported default folder) while leaving complete/movies absent —
  // works identically inside Docker containers and native hosts without any path mapping.
  const completeDir = join(downloadsRoot, 'complete');
  await mkdir(completeDir, { recursive: true });
  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const mode = u.searchParams.get('mode');
    if (mode === 'version') return Response.json({ version: '4.3.2' });
    if (mode === 'queue') return Response.json({ queue: { slots: [], paused: false, diskspace2: '100' } });
    if (mode === 'history') return Response.json({ history: { slots: [] } });
    if (mode === 'warnings') return Response.json({ warnings: [] });
    if (mode === 'get_config') {
      return Response.json({
        config: {
          misc: { complete_dir: completeDir, download_dir: join(downloadsRoot, 'incomplete') },
          categories: [{ name: '*', dir: '' }, { name: 'movies', dir: 'movies' }],
          servers: [{ name: 'news', host: 'news.example', enable: 1 }],
        },
      });
    }
    return new Response('', { status: 404 });
  };

  const { rows: [client] } = await db.query<{ id: string }>(
    `insert into download_client (name, implementation, settings, options, enabled, category)
     values ('SABnzbd', 'sabnzbd', $1, $2, true, '') returning id`,
    [{ url: 'http://sab.local:8080', apiKey: 'testkey' }, { categories: { movie: 'movies' } }],
  );

  const report = await auditDownloadClient(db, {
    id: client!.id,
    name: 'SABnzbd',
    implementation: 'sabnzbd',
    settings: { url: 'http://sab.local:8080', apiKey: 'testkey' },
    options: { categories: { movie: 'movies' } },
    enabled: true,
    category: '',
  }, fakeFetch, { autoHeal: false });

  assert.equal(report.reachable, true);
  assert.ok(report.directories.length > 0);
  assert.equal(report.directories.every((d) => d.status === 'readable'), true, 'pending subfolders under existing downloads root should be readable');
  assert.equal(report.diagnostics.some((d) => d.code === 'download-dir-unreadable'), false, 'must not raise false unreadable error');
  assert.equal(report.diagnostics.some((d) => d.code === 'download-dir-subdir-pending'), true, 'surfaces helpful pending info note');
});

test('file-verified self-healing: matches live SABnzbd files against shared downloads mount and auto-heals via /api/path-mappings/auto-detect', { skip }, async (t) => {
  const { db, drop } = await testDb('path_heal_live');
  const dir = await mkdtemp(join(tmpdir(), 'muse-path-heal-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  const sharedDownloads = join(dir, 'shared-downloads');
  const moviesRoot = join(dir, 'library-movies');
  const releaseName = 'Arrival.2016.2160p.UHD.BluRay.x265-GRP';
  await mkdir(join(sharedDownloads, 'complete', 'movies', releaseName), { recursive: true });
  await writeFile(join(sharedDownloads, 'complete', 'movies', releaseName, `${releaseName}.mkv`), Buffer.alloc(4096));
  await mkdir(moviesRoot, { recursive: true });
  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [moviesRoot]);

  // Simulate another client (e.g. torrents) already mapped to the shared downloads folder so Muse knows about it.
  const { rows: [qbt] } = await db.query<{ id: string }>(
    `insert into download_client (name, implementation, settings, options, enabled, category)
     values ('qBittorrent', 'qbittorrent', $1, '{}', false, '') returning id`,
    [{ url: 'http://qbt.local:8080', username: 'admin', password: 'pw' }],
  );
  await upsertPathMapping(db, { clientId: qbt!.id, remote: '/torrents', local: sharedDownloads });

  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const mode = u.searchParams.get('mode');
    if (mode === 'version') return Response.json({ version: '4.3.2' });
    if (mode === 'queue') return Response.json({ queue: { slots: [], paused: false, diskspace2: '100' } });
    if (mode === 'warnings') return Response.json({ warnings: [] });
    if (mode === 'get_config') {
      return Response.json({
        config: {
          misc: { complete_dir: '/usenet-remote/complete', download_dir: '/usenet-remote/incomplete' },
          categories: [{ name: '*', dir: '' }, { name: 'movies', dir: 'movies' }],
          servers: [{ name: 'news', host: 'news.example', enable: 1 }],
        },
      });
    }
    if (mode === 'history') {
      return Response.json({
        history: {
          slots: [
            {
              nzo_id: 'SABnzbd_nzo_1',
              name: releaseName,
              category: 'movies',
              bytes: 4096,
              status: 'Completed',
              storage: `/usenet-remote/complete/movies/${releaseName}`,
            },
          ],
        },
      });
    }
    return new Response('', { status: 404 });
  };

  const { rows: [sab] } = await db.query<{ id: string }>(
    `insert into download_client (name, implementation, settings, options, enabled, category)
     values ('SABnzbd', 'sabnzbd', $1, $2, true, '') returning id`,
    [{ url: 'http://sab.local:8080', apiKey: 'testkey' }, { categories: { movie: 'movies' } }],
  );

  const app = buildApp({ db, fetch: fakeFetch });
  t.after(() => app.close());

  // 1. Read-only GET /api/system/integrations/health discovers the file-verified suggestion without mutating DB.
  const getHealth = await app.inject({ url: '/api/system/integrations/health' });
  assert.equal(getHealth.statusCode, 200);
  const sabHealth = getHealth.json().clients.find((c: { id: string }) => c.id === sab!.id);
  assert.equal(sabHealth.directories[0].status, 'unreadable');
  assert.deepEqual(sabHealth.directories[0].suggestedMapping, { remote: '/usenet-remote', local: sharedDownloads });
  assert.equal((await app.inject({ url: '/api/path-mappings' })).json().length, 1, 'GET health must stay read-only');

  // 2. POST /api/path-mappings/auto-detect self-heals SABnzbd automatically!
  const detectRes = await app.inject({ method: 'POST', url: '/api/path-mappings/auto-detect' });
  assert.equal(detectRes.statusCode, 200);
  const body = detectRes.json();
  assert.equal(body.healed.length, 1);
  assert.equal(body.healed[0].clientId, sab!.id);
  assert.equal(body.healed[0].mapping.remote, '/usenet-remote');
  assert.equal(body.healed[0].mapping.local, sharedDownloads);
  assert.equal(body.healed[0].matchedFiles, 1);

  // 3. Subsequent health check sees all SABnzbd directories as readable with zero errors!
  const afterHealth = await auditIntegrations(db, { fetch: fakeFetch, updateAttention: false });
  const sabAfter = afterHealth.clients.find((c) => c.id === sab!.id)!;
  assert.equal(sabAfter.directories.every((d) => d.status === 'readable'), true);
  assert.equal(sabAfter.diagnostics.some((d) => d.severity === 'error'), false);
});

test('global mapping override self-heal: overrides conflicting Every-client mapping when client path is directly readable', { skip }, async (t) => {
  const { db, drop } = await testDb('path_heal_global_override');
  const dir = await mkdtemp(join(tmpdir(), 'muse-path-override-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  const sabRoot = join(dir, 'downloads');
  const sabComplete = join(sabRoot, 'complete');
  const wrongTorrentTarget = join(dir, 'torrents-only');
  const moviesRoot = join(dir, 'movies');
  await mkdir(sabComplete, { recursive: true });
  await mkdir(wrongTorrentTarget, { recursive: true });
  await mkdir(moviesRoot, { recursive: true });
  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [moviesRoot]);

  // Global mapping hijacks sabRoot -> wrongTorrentTarget (where complete/ doesn't exist).
  await upsertPathMapping(db, { clientId: null, remote: sabRoot, local: wrongTorrentTarget });

  const { rows: [sab] } = await db.query<{ id: string }>(
    `insert into download_client (name, implementation, settings, options, enabled, category)
     values ('SABnzbd', 'sabnzbd', $1, '{}', true, '') returning id`,
    [{ url: 'http://sab.local:8080', apiKey: 'testkey' }],
  );

  const discovered = await discoverClientPathMapping(db, sab!.id, [], { remoteDirs: [sabComplete] });
  assert.ok(discovered);
  assert.equal(discovered.confidence, 'direct-path-override');
  assert.equal(discovered.remote, sabRoot);
  assert.equal(discovered.local, sabRoot);
  assert.equal(discovered.ambiguous, false);
});

test('ambiguity guard: refuses to auto-heal when identical release exists under two distinct non-library folders', { skip }, async (t) => {
  const { db, drop } = await testDb('path_heal_ambig');
  const dir = await mkdtemp(join(tmpdir(), 'muse-path-ambig-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  const baseA = join(dir, 'mount-a');
  const baseB = join(dir, 'mount-b');
  const rel = 'Ambiguous.Film.2024.1080p-GRP';
  await mkdir(join(baseA, 'complete', rel), { recursive: true });
  await mkdir(join(baseB, 'complete', rel), { recursive: true });

  const discovered = await discoverClientPathMapping(
    db,
    'client-1',
    [{ remotePath: `/remote-dl/complete/${rel}`, name: rel }],
    { extraBases: [baseA, baseB] },
  );
  assert.ok(discovered);
  assert.equal(discovered.ambiguous, true, 'must flag ambiguous matches so Muse does not blindly auto-save');
});

test('importDownload self-heals mismatched path on the fly and imports immediately without failing', { skip }, async (t) => {
  const { db, drop } = await testDb('path_heal_import');
  const dir = await mkdtemp(join(tmpdir(), 'muse-path-import-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  const moviesRoot = join(dir, 'movies');
  const localDownloads = join(dir, 'downloads');
  const release = 'Blade.Runner.1982.1080p.WEB-DL.H.264-GRP';
  await mkdir(moviesRoot, { recursive: true });
  await mkdir(join(localDownloads, 'complete', release), { recursive: true });
  await writeFile(join(localDownloads, 'complete', release, `${release}.mkv`), Buffer.alloc(2048));

  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [moviesRoot]);
  const { rows: [c] } = await db.query<{ id: string }>(
    `insert into download_client (name, implementation, settings, options, enabled, category)
     values ('SABnzbd', 'sabnzbd', '{"url":"http://sab:8080","apiKey":"k"}', '{}', true, '') returning id`,
  );
  const { rows: [w] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at, monitored, root_folder_id)
     values ('movie', 'Blade Runner', 1982, now(), true, (select id from root_folder limit 1)) returning id`,
  );
  const { rows: [g] } = await db.query<{ id: string }>(
    `insert into grab (work_id, release, client_id, client_item_id, status)
     values ($1, $2, $3, 'nzo-1', 'importing') returning id`,
    [w!.id, { title: release, guid: 'g1', protocol: 'usenet' }, c!.id],
  );

  await importDownload(db, g!.id, `/sab-remote/complete/${release}`);

  const { rows: [grabAfter] } = await db.query<{ status: string }>(`select status from grab where id = $1`, [g!.id]);
  assert.equal(grabAfter?.status, 'imported', 'download should self-heal and import immediately');
  assert.deepEqual(await readdir(join(moviesRoot, 'Blade Runner (1982)')), ['Blade Runner (1982) [1080p WEB-DL].mkv']);

  const app = buildApp({ db });
  t.after(() => app.close());
  const savedMaps = (await app.inject({ url: '/api/path-mappings' })).json();
  assert.equal(savedMaps.length, 1);
  assert.equal(savedMaps[0].clientId, c!.id);
  assert.equal(savedMaps[0].remote, '/sab-remote');
  assert.equal(savedMaps[0].local, localDownloads);
});

test('serialized path mapping writes: concurrent delete of A and upsert of B preserves B and removes A', { skip }, async (t) => {
  const { db, drop } = await testDb('path_heal_tx_serial');
  t.after(async () => { await drop(); });

  const a = await upsertPathMapping(db, { clientId: null, remote: '/dl-a', local: '/mnt/a' });
  await Promise.all([
    deletePathMapping(db, a.id),
    upsertPathMapping(db, { clientId: null, remote: '/dl-b', local: '/mnt/b' }),
  ]);
  const finalList = await pathMappings(db);
  assert.deepEqual(finalList.map((m) => m.remote), ['/dl-b']);
});

test('safety regressions: rejects candidate overlapping library, preserves working sibling dir on global override, and steps past shadowed longer rule', { skip }, async (t) => {
  const { db, drop } = await testDb('path_heal_safety');
  const dir = await mkdtemp(join(tmpdir(), 'muse-path-safety-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Candidate that would map client's /remote/movies into library root <dir>/data/movies must be rejected.
  const dataDir = join(dir, 'data');
  const libraryMovies = join(dataDir, 'movies');
  const rel = 'Overlap.Guard.2024.1080p-GRP';
  await mkdir(libraryMovies, { recursive: true });
  await writeFile(join(dataDir, `${rel}.mkv`), Buffer.alloc(2048));
  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [libraryMovies]);

  const overlapCand = await discoverClientPathMapping(
    db,
    'client-overlap',
    [{ remotePath: `/remote/${rel}.mkv`, name: `${rel}.mkv`, sizeBytes: 2048 }],
    { remoteDirs: ['/remote/movies'], extraBases: [dataDir] },
  );
  assert.equal(overlapCand, null, 'must reject mapping that routes a reported download dir into a library root');

  // 2. Narrow identity override: global rule serves TV at /mnt/shared/tv, while raw movies dir is readable.
  const globalRoot = join(dir, 'global-dl');
  const rawMovies = join(globalRoot, 'movies');
  const rawTv = join(globalRoot, 'tv'); // intentionally NOT created
  const sharedTarget = join(dir, 'shared-target');
  await mkdir(rawMovies, { recursive: true });
  await mkdir(join(sharedTarget, 'tv'), { recursive: true });
  await upsertPathMapping(db, { clientId: null, remote: globalRoot, local: sharedTarget });

  const narrowOverride = await discoverClientPathMapping(db, 'client-narrow', [], { remoteDirs: [rawMovies, rawTv] });
  assert.ok(narrowOverride);
  assert.equal(narrowOverride.confidence, 'direct-path-override');
  assert.equal(narrowOverride.remote, rawMovies, 'must narrow override to verified movies dir so TV keeps using global rule');
  assert.equal(narrowOverride.local, rawMovies);

  // 3. Shadowed longer existing rule: stale /client/complete rule exists, so discovery must produce tighter winning /client/complete rule.
  const realDl = join(dir, 'real-dl');
  const rel2 = 'Shadowed.Rule.2024.1080p-GRP';
  await mkdir(join(realDl, 'complete', rel2), { recursive: true });
  await upsertPathMapping(db, { clientId: 'client-shadow', remote: '/client/complete', local: join(dir, 'missing-old') });

  const shadowWin = await discoverClientPathMapping(
    db,
    'client-shadow',
    [{ remotePath: `/client/complete/${rel2}`, name: rel2 }],
    { extraBases: [realDl] },
  );
  assert.ok(shadowWin);
  assert.equal(shadowWin.remote, '/client/complete', 'must pick tighter rule that wins against existing longer mapping');
  assert.equal(shadowWin.local, join(realDl, 'complete'));
});

test('ENOTDIR guard: file blocking parent path is reported unreadable, not pending', { skip }, async (t) => {
  const { db, drop } = await testDb('path_heal_enotdir');
  const dir = await mkdtemp(join(tmpdir(), 'muse-path-enotdir-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  const downloadsRoot = join(dir, 'downloads');
  await mkdir(downloadsRoot, { recursive: true });
  // Create a regular FILE where "complete" folder is expected!
  const blockingFile = join(downloadsRoot, 'complete');
  await writeFile(blockingFile, 'not a dir');

  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const mode = u.searchParams.get('mode');
    if (mode === 'version') return Response.json({ version: '4.3.2' });
    if (mode === 'queue') return Response.json({ queue: { slots: [], paused: false, diskspace2: '100' } });
    if (mode === 'history') return Response.json({ history: { slots: [] } });
    if (mode === 'warnings') return Response.json({ warnings: [] });
    if (mode === 'get_config') {
      return Response.json({
        config: {
          misc: { complete_dir: blockingFile },
          categories: [{ name: '*', dir: '' }, { name: 'movies', dir: 'movies' }],
          servers: [{ name: 'news', host: 'news.example', enable: 1 }],
        },
      });
    }
    return new Response('', { status: 404 });
  };

  const report = await auditDownloadClient(db, {
    id: '00000000-0000-0000-0000-000000000099',
    name: 'SABnzbd',
    implementation: 'sabnzbd',
    settings: { url: 'http://sab.local:8080', apiKey: 'testkey' },
    options: { categories: { movie: 'movies' } },
    enabled: true,
    category: '',
  }, fakeFetch, { autoHeal: false });

  const moviesDir = report.directories.find((d) => d.remotePath === join(blockingFile, 'movies'));
  assert.ok(moviesDir);
  assert.equal(moviesDir.status, 'unreadable', 'child under a regular file must never be reported as readable/pending');
  assert.equal(report.diagnostics.some((d) => d.code === 'download-dir-subdir-pending'), false);
});
