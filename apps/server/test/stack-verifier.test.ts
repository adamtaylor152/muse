import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { saveStagedService } from '../src/import-queue.ts';
import { applyVerifiedStackMappings, sampleArrRootFolders, verifyConnectedStack } from '../src/stack-verifier.ts';
import { skip, testDb } from './db.ts';

test('Cross-app verifier matches mismatched Plex, Sonarr, Radarr & qBittorrent paths by real files, detects custom libraries (/cartoons, /documentaries), checks R/W & temp dir, and applies mappings atomically', { skip }, async (t) => {
  const { db, drop } = await testDb('stack_verify_1');
  const base = await mkdtemp(join(tmpdir(), 'muse-stack-verify-'));
  const mediaRoot = join(base, 'media');
  const filmsDir = join(mediaRoot, 'films');
  const toonsDir = join(mediaRoot, 'toons');
  const docsDir = join(mediaRoot, 'docs');
  const readOnlyDir = join(mediaRoot, 'readonly-archive');
  const dlComplete = join(base, 'dl', 'complete');
  const dlCompleteMovies = join(dlComplete, 'movies');
  const dlTemp = join(base, 'dl', 'temp');

  t.after(async () => {
    await chmod(readOnlyDir, 0o755).catch(() => undefined);
    await drop();
    await rm(base, { recursive: true, force: true });
  });

  // Create real files inside arbitrarily-named Muse folders
  await mkdir(join(filmsDir, 'Arrival (2016)'), { recursive: true });
  await writeFile(join(filmsDir, 'Arrival (2016)', 'Arrival.2016.mkv'), Buffer.alloc(128));
  await mkdir(join(toonsDir, 'Bluey', 'Season 01'), { recursive: true });
  await writeFile(join(toonsDir, 'Bluey', 'Season 01', 'Bluey - S01E01.mkv'), Buffer.alloc(128));
  await mkdir(join(docsDir, 'Free Solo (2018)'), { recursive: true });
  await writeFile(join(docsDir, 'Free Solo (2018)', 'Free Solo.mkv'), Buffer.alloc(128));
  await mkdir(readOnlyDir, { recursive: true });
  await chmod(readOnlyDir, 0o555);
  await mkdir(dlCompleteMovies, { recursive: true });
  await mkdir(dlTemp, { recursive: true });

  // Existing root folder (read-only) to test R/W detection + seed media base parent
  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [filmsDir]);
  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [readOnlyDir]);

  // Connect Plex with completely different container paths + custom /cartoons and /documentaries libraries
  const { rows: [plexRow] } = await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Home Plex', $1) returning id`,
    [JSON.stringify({ url: 'http://plex.verify:32400', token: 'plex-tok' })],
  );

  // Connect qBittorrent with separate completed + temp/incomplete directories
  const { rows: [qbtRow] } = await db.query<{ id: string }>(
    `insert into download_client (name, implementation, settings, options, enabled, category)
     values ('qBittorrent', 'qbittorrent', $1, $2, true, '') returning id`,
    [
      JSON.stringify({ url: 'http://qbt.verify:8080', username: 'admin', password: 'pw' }),
      JSON.stringify({ categories: { movie: 'movies' } }),
    ],
  );

  // Map qBittorrent's /qbt/done -> dlComplete and /qbt/temp -> dlTemp
  await db.query(
    `insert into setting (key, value) values ('pathMappings', $1::jsonb)`,
    [JSON.stringify([
      { id: 'm1', clientId: qbtRow!.id, remote: '/qbt/done', local: dlComplete },
      { id: 'm2', clientId: qbtRow!.id, remote: '/qbt/temp', local: dlTemp },
    ])],
  );

  // Stage Sonarr & Radarr with completely different container paths
  const sonarrStaged = await saveStagedService(db, {
    app: 'sonarr',
    label: 'Sonarr',
    url: 'http://sonarr.verify:8989',
    apiKey: 'sonarr-key',
    rootFolders: ['/tv-shows/animated'],
  });
  const radarrStaged = await saveStagedService(db, {
    app: 'radarr',
    label: 'Radarr',
    url: 'http://radarr.verify:7878',
    apiKey: 'radarr-key',
    rootFolders: ['/arr-movies', '/arr-docs'],
  });

  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);

    // Plex API
    if (u.hostname === 'plex.verify') {
      if (u.pathname === '/library/sections') {
        return Response.json({
          MediaContainer: {
            Directory: [
              { key: '1', title: 'Movies', type: 'movie', Location: [{ path: '/plex-data/cinema' }] },
              { key: '2', title: 'Cartoons', type: 'show', Location: [{ path: '/plex-data/cartoons' }] },
              { key: '3', title: 'Documentaries', type: 'movie', Location: [{ path: '/plex-data/documentaries' }] },
              { key: '4', title: 'Home Videos', type: 'movie', Location: [{ path: '/plex-unmounted/home-vids' }] },
            ],
          },
        });
      }
      if (u.pathname === '/library/sections/1/all') {
        return Response.json({
          MediaContainer: {
            totalSize: 1,
            Metadata: [{ ratingKey: 'm1', type: 'movie', title: 'Arrival', Media: [{ Part: [{ file: '/plex-data/cinema/Arrival (2016)/Arrival.2016.mkv' }] }] }],
          },
        });
      }
      if (u.pathname === '/library/sections/2/all') {
        return Response.json({
          MediaContainer: {
            totalSize: 1,
            Metadata: [{ ratingKey: 'e1', type: 'episode', title: 'Magic Xylophone', Media: [{ Part: [{ file: '/plex-data/cartoons/Bluey/Season 01/Bluey - S01E01.mkv' }] }] }],
          },
        });
      }
      if (u.pathname === '/library/sections/3/all') {
        return Response.json({
          MediaContainer: {
            totalSize: 1,
            Metadata: [{ ratingKey: 'd1', type: 'movie', title: 'Free Solo', Media: [{ Part: [{ file: '/plex-data/documentaries/Free Solo (2018)/Free Solo.mkv' }] }] }],
          },
        });
      }
      if (u.pathname === '/library/sections/4/all') {
        return Response.json({
          MediaContainer: {
            totalSize: 1,
            Metadata: [{ ratingKey: 'h1', type: 'movie', title: 'Beach Trip', Media: [{ Part: [{ file: '/plex-unmounted/home-vids/Beach/clip.mp4' }] }] }],
          },
        });
      }
    }

    // Sonarr API
    if (u.hostname === 'sonarr.verify') {
      if (u.pathname.endsWith('/rootfolder')) return Response.json([{ id: 1, path: '/tv-shows/animated' }]);
      if (u.pathname.endsWith('/series')) return Response.json([{ id: 1, title: 'Bluey', path: '/tv-shows/animated/Bluey' }]);
    }

    // Radarr API
    if (u.hostname === 'radarr.verify') {
      if (u.pathname.endsWith('/rootfolder')) {
        return Response.json([
          { id: 1, path: '/arr-movies' },
          { id: 2, path: '/arr-docs' },
        ]);
      }
      if (u.pathname.endsWith('/movie')) {
        return Response.json([
          { id: 1, title: 'Arrival', path: '/arr-movies/Arrival (2016)', movieFile: { path: '/arr-movies/Arrival (2016)/Arrival.2016.mkv' } },
          { id: 2, title: 'Free Solo', path: '/arr-docs/Free Solo (2018)', movieFile: { path: '/arr-docs/Free Solo (2018)/Free Solo.mkv' } },
        ]);
      }
    }

    // qBittorrent API
    if (u.hostname === 'qbt.verify') {
      if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=s1; Path=/' } });
      if (u.pathname.endsWith('/app/version')) return new Response('v5.0.3');
      if (u.pathname.endsWith('/app/webapiVersion')) return new Response('2.11.2');
      if (u.pathname.endsWith('/app/preferences')) {
        return Response.json({
          save_path: '/qbt/done',
          temp_path_enabled: true,
          temp_path: '/qbt/temp',
          auto_tmm_enabled: true,
        });
      }
      if (u.pathname.endsWith('/torrents/categories')) {
        return Response.json({ movies: { name: 'movies', savePath: '/qbt/done/movies' } });
      }
      if (u.pathname.endsWith('/transfer/info')) return Response.json({ connection_status: 'connected' });
      if (u.pathname.endsWith('/sync/maindata')) return Response.json({ server_state: { free_space_on_disk: 100 * 1024 * 1024 * 1024 } });
    }

    return new Response('', { status: 404 });
  };

  // Sanity test streaming sampler directly
  const sampledRadarr = await sampleArrRootFolders('radarr', 'http://radarr.verify:7878', 'radarr-key', fakeFetch);
  assert.equal(sampledRadarr.length, 2);
  assert.ok(sampledRadarr[0]!.samplePaths.some((p) => p.includes('Arrival')));

  const report = await verifyConnectedStack(db, { fetch: fakeFetch, extraBases: [mediaRoot] });

  // 1. Verify Movies matched Plex (/plex-data/cinema) AND Radarr (/arr-movies) to Muse's filmsDir by REAL FILE!
  const moviesLoc = report.mediaLocations.find((l) => l.musePath === filmsDir);
  assert.ok(moviesLoc, 'Movies location verified');
  assert.equal(moviesLoc.confidence, 'file-verified');
  assert.equal(moviesLoc.matchedFiles >= 1, true);
  assert.equal(moviesLoc.readWriteStatus, 'read-write');
  assert.equal(moviesLoc.hardlinkReady, true);
  assert.equal(moviesLoc.mediaServers[0]?.remotePath, '/plex-data/cinema');
  assert.equal(moviesLoc.arrApps[0]?.remotePath, '/arr-movies');

  // 2. Verify custom Plex "Cartoons" (/plex-data/cartoons) AND Sonarr (/tv-shows/animated) matched Muse's `toons` folder!
  const toonsLoc = report.mediaLocations.find((l) => l.musePath === toonsDir);
  assert.ok(toonsLoc, 'Custom Cartoons location verified despite completely different folder names');
  assert.equal(toonsLoc.displayName, 'Cartoons');
  assert.equal(toonsLoc.kind, 'series');
  assert.equal(toonsLoc.isCustomLibrary, true);
  assert.equal(toonsLoc.alreadyRootFolder, false);
  assert.equal(toonsLoc.confidence, 'file-verified');
  assert.equal(toonsLoc.mediaServers[0]?.remotePath, '/plex-data/cartoons');
  assert.equal(toonsLoc.arrApps[0]?.remotePath, '/tv-shows/animated');

  // 3. Verify custom Plex "Documentaries" (/plex-data/documentaries) AND Radarr (/arr-docs) matched Muse's `docs` folder!
  const docsLoc = report.mediaLocations.find((l) => l.musePath === docsDir);
  assert.ok(docsLoc, 'Custom Documentaries location verified');
  assert.equal(docsLoc.displayName, 'Documentaries');
  assert.equal(docsLoc.isCustomLibrary, true);
  assert.equal(docsLoc.confidence, 'file-verified');
  assert.equal(docsLoc.arrApps[0]?.remotePath, '/arr-docs');

  // 4. Verify unmatched Plex library is surfaced clearly
  const unmatched = report.mediaLocations.find((l) => l.displayName === 'Home Videos');
  assert.ok(unmatched);
  assert.equal(unmatched.musePath, null);
  assert.equal(unmatched.confidence, 'unmatched');

  // 5. Verify read-only media folder is caught (unless running as root where W_OK always passes)
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    const roLoc = report.mediaLocations.find((l) => l.musePath === readOnlyDir);
    assert.ok(roLoc);
    assert.equal(roLoc.readWriteStatus, 'read-only');
    assert.equal(report.summary.mediaReadOnly >= 1, true);
  }

  // 6. Verify qBittorrent completed + temp/incomplete directory checks & R/W!
  const qbtReport = report.downloadClients[0]!;
  assert.equal(qbtReport.readWriteStatus, 'read-write');
  assert.equal(qbtReport.hardlinkReady, true);
  assert.equal(qbtReport.incompleteDownloadDir, '/qbt/temp');
  assert.equal(qbtReport.incompleteDirCheck?.visibleInMuse, true);
  assert.equal(qbtReport.incompleteDirCheck?.writable, true);
  assert.equal(qbtReport.incompleteDirCheck?.sameFsAsComplete, true);

  // 7. Apply all verified mappings atomically via HTTP route!
  const app = buildApp({ db, fetch: fakeFetch });
  t.after(() => app.close());

  const applyRes = await app.inject({
    method: 'POST',
    url: '/api/system/verify-stack/apply',
    payload: {
      addRootFolders: [
        { path: toonsDir, kind: 'series' },
        { path: docsDir, kind: 'movie' },
      ],
      mediaServerMappings: [
        { serverId: plexRow!.id, from: filmsDir, to: '/plex-data/cinema' },
        { serverId: plexRow!.id, from: toonsDir, to: '/plex-data/cartoons' },
        { serverId: plexRow!.id, from: docsDir, to: '/plex-data/documentaries' },
      ],
      arrRootFolderMaps: [
        { stagedId: sonarrStaged.item.id, remotePath: '/tv-shows/animated', musePath: toonsDir },
        { stagedId: radarrStaged.item.id, remotePath: '/arr-movies', musePath: filmsDir },
        { stagedId: radarrStaged.item.id, remotePath: '/arr-docs', musePath: docsDir },
      ],
      startStagedImports: false,
    },
  });
  assert.equal(applyRes.statusCode, 200, applyRes.body);
  const applied = applyRes.json();
  assert.equal(applied.rootsAdded, 2);
  assert.equal(applied.serverMappingsSaved, 3);
  assert.equal(applied.arrMapsUpdated, 2);

  // Verify DB state persisted cleanly!
  const rootsAfter = (await db.query<{ path: string; kind: string }>(`select path, kind from root_folder order by path`)).rows;
  assert.ok(rootsAfter.some((r) => r.path === toonsDir && r.kind === 'series'));
  assert.ok(rootsAfter.some((r) => r.path === docsDir && r.kind === 'movie'));

  const plexAfter = (await db.query<{ settings: { folders?: { from: string; to: string }[] } }>(`select settings from media_server where id = $1`, [plexRow!.id])).rows[0]!;
  assert.equal(plexAfter.settings.folders?.length, 3);

  const stagedRes = (await app.inject({ url: '/api/import/staged' })).json() as { items: { app: string; rootFolderMap?: Record<string, string> }[] };
  assert.deepEqual(stagedRes.items.find((i) => i.app === 'sonarr')?.rootFolderMap, { '/tv-shows/animated': toonsDir });
  assert.deepEqual(stagedRes.items.find((i) => i.app === 'radarr')?.rootFolderMap, { '/arr-movies': filmsDir, '/arr-docs': docsDir });
});
