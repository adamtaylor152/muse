import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { allClientCategories, autoMatchCategories, checkQueue, clientCategoryFor, downloadRemotePath, findReleases, grab, importDownload } from '../src/acquire.ts';
import { auditIntegrations } from '../src/integration-health.ts';
import { applyPlanSettings } from '../src/routes-import.ts';
import { probeLocalServices } from '../src/routes-system.ts';
import { skip, testDb } from './db.ts';

test('Integration deepening: client config audit, download dir visibility, 1-click path mapping, and auto-resolve', { skip }, async (t) => {
  const { db, drop } = await testDb('integ_deep_1');
  const dir = await mkdtemp(join(tmpdir(), 'muse-integ-deep-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  const mediaRoot = join(dir, 'movies');
  const localDownloads = join(dir, 'downloads');
  const localCatDir = join(localDownloads, 'muse');
  await mkdir(mediaRoot, { recursive: true });
  await mkdir(localCatDir, { recursive: true });

  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [mediaRoot]);

  let autoRemoveAct = 3;
  let savePath = '/remote-missing/downloads';

  const fakeFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.hostname === 'qb.local') {
      if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=s1; Path=/' } });
      if (u.pathname.endsWith('/app/version')) return new Response('v5.0.2');
      if (u.pathname.endsWith('/app/webapiVersion')) return new Response('2.11.0');
      if (u.pathname.endsWith('/app/preferences')) {
        return Response.json({
          save_path: savePath,
          auto_tmm_enabled: true,
          max_ratio_enabled: true,
          max_ratio: 1.0,
          max_ratio_act: autoRemoveAct,
        });
      }
      if (u.pathname.endsWith('/torrents/categories')) return Response.json({ muse: { name: 'muse', savePath: `${savePath}/muse` } });
      if (u.pathname.endsWith('/transfer/info')) return Response.json({ connection_status: 'connected' });
      if (u.pathname.endsWith('/sync/maindata')) return Response.json({ server_state: { free_space_on_disk: 50 * 1024 * 1024 * 1024 } });
      return new Response('', { status: 404 });
    }
    return new Response('', { status: 404 });
  };

  const app = buildApp({ db, fetch: fakeFetch });
  t.after(() => app.close());

  // 1. Add qBittorrent — succeeds with warnings for auto-remove & unreadable directory!
  const addRes = await app.inject({
    method: 'POST',
    url: '/api/download-clients',
    payload: {
      name: 'qBit Main',
      implementation: 'qbittorrent',
      category: 'muse',
      settings: { url: 'http://qb.local:8080', username: 'admin', password: 'secret' },
    },
  });
  assert.equal(addRes.statusCode, 201);
  const added = addRes.json();
  assert.equal(added.ok, true);
  assert.equal(added.version, 'v5.0.2');
  const warnCodes = (added.warnings ?? []).map((w: { code: string }) => w.code);
  assert.ok(warnCodes.includes('qbt-auto-remove'), 'surfaces auto-remove hazard on add');
  assert.ok(warnCodes.includes('download-dir-unreadable'), 'surfaces unreadable download dir on add');

  // 2. Run proactive health audit with updateAttention=true -> raises Needs Attention alerts!
  const runRes = await app.inject({ method: 'POST', url: '/api/system/integrations/health/run' });
  assert.equal(runRes.statusCode, 200);
  const report = runRes.json();
  assert.equal(report.summary.status, 'error');
  assert.equal(report.clients[0].reachable, true);
  assert.equal(report.clients[0].directories[0].status, 'unreadable');
  assert.ok(report.globalDiagnostics.some((d: { code: string }) => d.code === 'missing-torrent-indexer'));

  const attention1 = (await app.inject({ url: '/api/attention' })).json();
  const kinds1 = attention1.map((a: { kind: string }) => a.kind);
  assert.ok(kinds1.includes('client-config'), 'raises client-config alert for auto-remove');
  assert.ok(kinds1.includes('path-mismatch'), 'raises path-mismatch alert for unreadable download dir');

  // 3. Fix auto-remove AND add a path mapping -> re-running health audit auto-resolves both alerts!
  autoRemoveAct = 0; // Pause/Stop instead of Remove+Delete
  const mapRes = await app.inject({
    method: 'POST',
    url: '/api/path-mappings',
    payload: { clientId: added.id, remote: '/remote-missing/downloads', local: localDownloads },
  });
  assert.equal(mapRes.statusCode, 201);

  const report2 = await auditIntegrations(db, { fetch: fakeFetch, updateAttention: true });
  assert.equal(report2.clients[0]!.directories.every((d) => d.status === 'readable'), true);
  assert.equal(report2.clients[0]!.diagnostics.some((d) => d.code === 'qbt-auto-remove'), false);

  const attention2 = (await app.inject({ url: '/api/attention' })).json();
  assert.equal(attention2.some((a: { kind: string }) => a.kind === 'client-config' || a.kind === 'path-mismatch'), false);

  // 4. Download dir overlapping library root folder is caught as an error!
  savePath = mediaRoot;
  const overlapReport = await auditIntegrations(db, { fetch: fakeFetch, updateAttention: false });
  assert.ok(overlapReport.clients[0]!.diagnostics.some((d) => d.code === 'download-dir-inside-library'));

  // 5. Editing existing client via PATCH updates name/category while preserving sealed password!
  savePath = localDownloads;
  const patchRes = await app.inject({
    method: 'PATCH',
    url: `/api/download-clients/${added.id}`,
    payload: { name: 'qBit Renamed', category: 'muse', settings: { url: 'http://qb.local:8080', username: 'admin', password: '' } },
  });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.json().ok, true);
  const clientsList = (await app.inject({ url: '/api/download-clients' })).json();
  assert.equal(clientsList[0].name, 'qBit Renamed');
});

test('SABnzbd completed import uses contentPath without doubling folder name, and checkQueue catches disappearing & miscategorized grabs', { skip }, async (t) => {
  const { db, drop } = await testDb('integ_deep_2');
  const dir = await mkdtemp(join(tmpdir(), 'muse-sab-path-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  const movieRoot = join(dir, 'movies');
  const sabComplete = join(dir, 'complete', 'muse', 'Arrival.2016.1080p.WEB-DL');
  await mkdir(movieRoot, { recursive: true });
  await mkdir(sabComplete, { recursive: true });
  await writeFile(join(sabComplete, 'Arrival.2016.1080p.WEB-DL.mkv'), Buffer.alloc(4096));

  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [movieRoot]);
  const { rows: [work] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at, monitored) values ('movie', 'Arrival', 2016, now(), true) returning id`,
  );
  const { rows: [sabRow] } = await db.query<{ id: string }>(
    `insert into download_client (name, implementation, settings, category) values ('SAB', 'sabnzbd', '{"url":"http://sab.local:8080","apiKey":"k"}', 'muse') returning id`,
  );

  // Grab 1: Completed in SABnzbd (storage ALREADY includes the job folder!).
  const { rows: [g1] } = await db.query<{ id: string }>(
    `insert into grab (work_id, unit_ids, release, client_id, client_item_id, status)
     values ($1, '{}', '{"title":"Arrival.2016.1080p.WEB-DL","guid":"g1","protocol":"usenet","indexer":"Geek"}', $2, 'SABnzbd_nzo_1', 'downloading') returning id`,
    [work!.id, sabRow!.id],
  );
  // Grab 2: Disappeared > 5 minutes ago (simulates SABnzbd history auto-delete).
  const { rows: [g2] } = await db.query<{ id: string }>(
    `insert into grab (work_id, unit_ids, release, client_id, client_item_id, status, grabbed_at, updated_at)
     values ($1, '{}', '{"title":"Missing.2016.1080p","guid":"g2","protocol":"usenet","indexer":"Geek"}', $2, 'SABnzbd_nzo_gone', 'downloading', now() - interval '10 minutes', now() - interval '10 minutes') returning id`,
    [work!.id, sabRow!.id],
  );
  // Grab 3: Placed in wrong category ('tv' instead of 'muse') — found via unfiltered fallback!
  const { rows: [g3] } = await db.query<{ id: string }>(
    `insert into grab (work_id, unit_ids, release, client_id, client_item_id, status)
     values ($1, '{}', '{"title":"WrongCat.2016.1080p","guid":"g3","protocol":"usenet","indexer":"Geek"}', $2, 'SABnzbd_nzo_cat', 'grabbed') returning id`,
    [work!.id, sabRow!.id],
  );

  const fakeSab: typeof fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const mode = u.searchParams.get('mode');
    const cat = u.searchParams.get('cat');
    if (mode === 'queue') {
      const slots = cat === 'muse'
        ? []
        : [{ nzo_id: 'SABnzbd_nzo_cat', filename: 'WrongCat.2016.1080p', cat: 'tv', mb: '100', mbleft: '50', percentage: '50', status: 'Downloading' }];
      return Response.json({ queue: { slots } });
    }
    if (mode === 'history') {
      return Response.json({
        history: {
          slots: [
            { nzo_id: 'SABnzbd_nzo_1', name: 'Arrival.2016.1080p.WEB-DL', category: 'muse', bytes: 4096, status: 'Completed', storage: sabComplete },
          ],
        },
      });
    }
    return Response.json({ status: true });
  };

  // Sanity check helper directly:
  assert.equal(downloadRemotePath({ name: 'Arrival', savePath: sabComplete, contentPath: sabComplete }), sabComplete);

  await checkQueue(db, fakeSab);

  // Verify Grab 1 enqueued import-download with the exact non-doubled path and imports cleanly!
  const { rows: [job] } = await db.query<{ payload: { grabId: string; path: string; remote: string } }>(
    `select payload from job where kind = 'import-download' and payload->>'grabId' = $1`,
    [g1!.id],
  );
  assert.equal(job!.payload.path, sabComplete, 'SABnzbd path must not be doubled');
  await importDownload(db, g1!.id, job!.payload.path, job!.payload.remote);
  const { rows: [g1After] } = await db.query<{ status: string }>(`select status from grab where id = $1`, [g1!.id]);
  assert.equal(g1After!.status, 'imported');

  // Verify Grab 2 was marked failed (no longer stuck forever) and raised client-auto-removed alert!
  const { rows: [g2After] } = await db.query<{ status: string; error: string }>(`select status, error from grab where id = $1`, [g2!.id]);
  assert.equal(g2After!.status, 'failed');
  assert.match(g2After!.error, /Disappeared from SAB/i);

  // Verify Grab 3 transitioned to downloading and raised category-mismatch alert!
  const { rows: [g3After] } = await db.query<{ status: string }>(`select status from grab where id = $1`, [g3!.id]);
  assert.equal(g3After!.status, 'downloading');

  const { rows: alerts } = await db.query<{ kind: string }>(`select kind from attention where resolved_at is null`);
  assert.ok(alerts.some((a) => a.kind === 'client-auto-removed'));
  assert.ok(alerts.some((a) => a.kind === 'category-mismatch'));
});

test('Jackett individual import, live sync, local probe, /all/ warning, and password-protected NZB rejection', { skip }, async (t) => {
  const { db, drop } = await testDb('integ_deep_3');
  t.after(() => drop());

  let syncCall = 0;
  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (u.host === 'jackett.local:9117' && u.searchParams.get('t') === 'indexers') {
      syncCall++;
      const xml = syncCall <= 2
        ? `<?xml version="1.0"?><indexers>
             <indexer id="trackerone" configured="true"><title>trackerone</title><type>public</type></indexer>
             <indexer id="tl" configured="true"><title>TrackerTwo</title><type>private</type></indexer>
           </indexers>`
        : `<?xml version="1.0"?><indexers>
             <indexer id="tl" configured="true"><title>TrackerTwo</title><type>private</type></indexer>
           </indexers>`;
      return new Response(xml, { headers: { 'content-type': 'application/xml' } });
    }
    if (u.host === 'jackett.local:9117' && u.searchParams.get('t') === 'caps') {
      return new Response(`<caps><searching><search available="yes" supportedParams="q"/></searching><categories><category id="2000" name="Movies"/></categories></caps>`, {
        headers: { 'content-type': 'application/xml' },
      });
    }
    if (u.host === 'jackett.local:9117') {
      return new Response(`<rss version="2.0"><channel></channel></rss>`, { headers: { 'content-type': 'application/xml' } });
    }
    return new Response('', { status: 404 });
  };

  const app = buildApp({ db, fetch: fakeFetch });
  t.after(() => app.close());

  // 1. Adding Jackett /all/ URL manually returns a clear warning.
  const allRes = await app.inject({
    method: 'POST',
    url: '/api/indexers',
    payload: {
      name: 'Jackett All',
      implementation: 'torznab',
      settings: { url: 'http://jackett.local:9117/api/v2.0/indexers/all/results/torznab/api', apiKey: 'jkey' },
    },
  });
  assert.equal(allRes.statusCode, 201);
  assert.ok(allRes.json().warnings?.some((w: { code: string }) => w.code === 'jackett-all-endpoint'));

  // 2. One-click Jackett import adds both individual trackers cleanly and persists auto-sync.
  const impRes = await app.inject({
    method: 'POST',
    url: '/api/indexers/jackett',
    payload: { url: 'http://jackett.local:9117', apiKey: 'jkey' },
  });
  assert.equal(impRes.statusCode, 200);
  assert.deepEqual(impRes.json(), { added: 2, total: 2 });

  const jackSyncCfg = await app.inject({ url: '/api/indexers/jackett/sync' });
  assert.equal(jackSyncCfg.statusCode, 200);
  assert.equal(jackSyncCfg.json().enabled, true);
  assert.equal(jackSyncCfg.json().url, 'http://jackett.local:9117');
  assert.equal(jackSyncCfg.json().hasApiKey, true);

  // 3. Jackett live sync disables removed tracker when removeMissing is on.
  await app.inject({
    method: 'PUT',
    url: '/api/indexers/jackett/sync',
    payload: { enabled: true, url: 'http://jackett.local:9117', apiKey: 'jkey', intervalHours: 6, removeMissing: true },
  });
  const sync1 = await app.inject({ method: 'POST', url: '/api/indexers/jackett/sync/run', payload: {} });
  assert.equal(sync1.statusCode, 200);
  assert.equal(sync1.json().total, 2);
  const sync2 = await app.inject({ method: 'POST', url: '/api/indexers/jackett/sync/run', payload: {} });
  assert.equal(sync2.statusCode, 200);
  assert.equal(sync2.json().disabled, 1);

  const jackDisc = await app.inject({ method: 'DELETE', url: '/api/indexers/jackett/sync?removeIndexers=true' });
  assert.equal(jackDisc.statusCode, 200);
  assert.equal(jackDisc.json().ok, true);
  assert.equal(jackDisc.json().removedIndexers, 2);

  // 4. probeLocalServices detects Jackett on 127.0.0.1:9117.
  const probed = await probeLocalServices((async (input) => {
    const url = String(input);
    if (url === 'http://127.0.0.1:9117/UI/Login') return new Response('<html><title>Jackett</title></html>', { status: 200 });
    throw new Error('refused');
  }) as typeof fetch);
  assert.ok(probed.some((s) => s.kind === 'jackett' && s.url === 'http://127.0.0.1:9117'));

  // 5. Password-protected NZB releases are rejected automatically in findReleases.
  const { rows: [w] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at, monitored) values ('movie', 'Dune', 2021, now(), true) returning id`,
  );
  const { decisions } = await findReleases(db, w!.id, undefined, undefined, null, 'interactive', {
    raw: [
      {
        guid: 'pw-1',
        title: 'Dune.2021.1080p.WEB-DL-GRP',
        downloadUrl: 'https://nzb.example/1',
        protocol: 'usenet',
        categories: [2000],
        indexer: 'Usenet',
        passwordProtected: true,
      },
    ],
  });
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]!.accepted, false);
  assert.ok(decisions[0]!.rejections.some((r) => /password-protected/i.test(r)));
});

test('Multi-category download clients: autoMatchCategories, inspect endpoint, per-media grab routing, queue polling, and *arr category merging', { skip }, async (t) => {
  // Pure unit assertions on category matching & resolution
  assert.deepEqual(autoMatchCategories(['movies', 'tv', 'music', 'other']), {
    movie: 'movies',
    series: 'tv',
    music: 'music',
  });
  assert.deepEqual(autoMatchCategories(['radarr', 'tv-sonarr', 'lidarr-flac']), {
    movie: 'radarr',
    series: 'tv-sonarr',
    music: 'lidarr-flac',
  });
  const sampleRow = { category: 'muse', options: { categories: { movie: 'movies', series: 'tv', music: 'music' } } };
  assert.equal(clientCategoryFor(sampleRow, 'movie'), 'movies');
  assert.equal(clientCategoryFor(sampleRow, 'series'), 'tv');
  assert.equal(clientCategoryFor(sampleRow, 'album'), 'music');
  assert.equal(clientCategoryFor(sampleRow, 'track'), 'music');
  // When all 3 media types are mapped, unused fallback 'muse' is excluded from active audit list!
  assert.deepEqual(allClientCategories(sampleRow), ['movies', 'tv', 'music']);
  assert.deepEqual(
    allClientCategories({ category: 'muse', options: { categories: { movie: 'movies' } } }),
    ['movies', 'muse'],
  );

  const { db, drop } = await testDb('integ_multi_cat');
  const dir = await mkdtemp(join(tmpdir(), 'muse-multicat-'));
  t.after(async () => {
    await drop();
    await rm(dir, { recursive: true, force: true });
  });

  const mediaRoot = join(dir, 'library');
  const dlComplete = join(dir, 'complete');
  await mkdir(mediaRoot, { recursive: true });
  await mkdir(join(dlComplete, 'movies'), { recursive: true });
  await mkdir(join(dlComplete, 'tv'), { recursive: true });
  await mkdir(join(dlComplete, 'music'), { recursive: true });
  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [mediaRoot]);

  const grabbedCats: string[] = [];
  let sabListCatParams: (string | null)[] = [];

  const fakeFetch: typeof fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (u.hostname === 'sab.multi') {
      const mode = u.searchParams.get('mode');
      if (mode === 'version') return Response.json({ version: '4.4.1' });
      if (mode === 'warnings') return Response.json({ warnings: [] });
      if (mode === 'get_config') {
        return Response.json({
          config: {
            misc: { complete_dir: dlComplete },
            categories: [
              { name: '*', dir: '' },
              { name: 'movies', dir: 'movies' },
              { name: 'tv', dir: 'tv' },
              { name: 'music', dir: 'music' },
            ],
            servers: [{ name: 'main', host: 'news.example', enable: 1 }],
          },
        });
      }
      if (mode === 'addurl') {
        grabbedCats.push(u.searchParams.get('cat') ?? '');
        return Response.json({ status: true, nzo_ids: [`nzo_${grabbedCats.length}`] });
      }
      if (mode === 'queue') {
        sabListCatParams.push(u.searchParams.get('cat'));
        return Response.json({
          queue: {
            paused: false,
            diskspace2: '500.0',
            slots: [
              { nzo_id: 'nzo_1', filename: 'Movie.2024', cat: 'movies', mb: '100', mbleft: '50', percentage: '50', status: 'Downloading' },
              { nzo_id: 'nzo_2', filename: 'Show.S01E01', cat: 'tv', mb: '100', mbleft: '50', percentage: '50', status: 'Downloading' },
              { nzo_id: 'nzo_3', filename: 'Album.FLAC', cat: 'music', mb: '100', mbleft: '50', percentage: '50', status: 'Downloading' },
            ],
          },
        });
      }
      if (mode === 'history') return Response.json({ history: { slots: [] } });
      return Response.json({ status: true });
    }
    return new Response('', { status: 404 });
  };

  const app = buildApp({ db, fetch: fakeFetch });
  t.after(() => app.close());

  // 1. Live inspect endpoint discovers client categories and auto-matches Movies/TV/Music before saving!
  const inspectRes = await app.inject({
    method: 'POST',
    url: '/api/download-clients/inspect',
    payload: { implementation: 'sabnzbd', settings: { url: 'http://sab.multi:8080', apiKey: 'sabkey' } },
  });
  assert.equal(inspectRes.statusCode, 200);
  const inspected = inspectRes.json();
  assert.equal(inspected.ok, true);
  assert.deepEqual(inspected.categories, ['movies', 'tv', 'music']);
  assert.deepEqual(inspected.suggested, { movie: 'movies', series: 'tv', music: 'music' });

  // 2. Create download client with per-media categories (no forced 'muse' category warning!)
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/download-clients',
    payload: {
      name: 'SABnzbd Multi',
      implementation: 'sabnzbd',
      category: '',
      options: { categories: { movie: 'movies', series: 'tv', music: 'music' } },
      settings: { url: 'http://sab.multi:8080', apiKey: 'sabkey' },
    },
  });
  assert.equal(createRes.statusCode, 201);
  const created = createRes.json();
  assert.equal(created.ok, true);
  assert.equal((created.warnings ?? []).some((w: { code: string }) => w.code === 'sab-category-missing'), false);
  assert.deepEqual(created.info.availableCategories, ['movies', 'tv', 'music']);
  assert.deepEqual(created.info.categories, { movie: 'movies', series: 'tv', music: 'music' });

  // 3. Onboarding and Storage Audit expose per-media categories and audit all 3 category directories!
  const onb = (await app.inject({ url: '/api/system/onboarding' })).json();
  assert.deepEqual(onb.summary.clients[0].categories, { movie: 'movies', series: 'tv', music: 'music' });
  const audit = (await app.inject({ url: '/api/system/storage-audit' })).json();
  assert.deepEqual(audit.clients[0].availableCategories, ['movies', 'tv', 'music']);
  assert.equal(audit.clients[0].directories.length >= 3, true);
  assert.equal(audit.clients[0].directories.every((d: { status: string }) => d.status === 'readable'), true);

  // 4. grab() routes Movie -> 'movies', Series -> 'tv', Album -> 'music' on the SAME client!
  const { rows: [movieW] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Dune', 2021, now(), true) returning id`);
  const { rows: [tvW] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('series', 'Severance', 2022, now(), true) returning id`);
  const { rows: [musicW] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('album', 'Random Access Memories', 2013, now(), true) returning id`);

  await grab(db, movieW!.id, [], { release: { guid: 'm1', title: 'Dune.2021.1080p', downloadUrl: 'https://nzb.example/m1', protocol: 'usenet', categories: [2000], indexer: 'Geek' } }, fakeFetch);
  await grab(db, tvW!.id, [], { release: { guid: 't1', title: 'Severance.S01E01.1080p', downloadUrl: 'https://nzb.example/t1', protocol: 'usenet', categories: [5000], indexer: 'Geek' } }, fakeFetch);
  await grab(db, musicW!.id, [], { release: { guid: 'a1', title: 'Daft.Punk.RAM.FLAC', downloadUrl: 'https://nzb.example/a1', protocol: 'usenet', categories: [3000], indexer: 'Geek' } }, fakeFetch);
  assert.deepEqual(grabbedCats, ['movies', 'tv', 'music']);

  // 5. checkQueue polls unfiltered for multi-category clients and raises ZERO category-mismatch alerts!
  sabListCatParams = [];
  await checkQueue(db, fakeFetch);
  assert.deepEqual(sabListCatParams, [null]);
  const { rows: alerts } = await db.query<{ kind: string }>(`select kind from attention where kind = 'category-mismatch' and resolved_at is null`);
  assert.equal(alerts.length, 0);

  // 6. applyPlanSettings merges Radarr + Sonarr + Lidarr categories onto a shared download client!
  const makePlan = (appKind: 'radarr' | 'sonarr' | 'lidarr', catField: string, catVal: string) => ({
    source: { app: appKind, version: '5.0' },
    rootFolders: [],
    qualityProfiles: [],
    customFormats: [],
    indexers: [],
    downloadClients: [{
      name: 'Shared SAB',
      implementation: 'Sabnzbd',
      enabled: true,
      settings: { host: 'sab.shared', port: 8080, apiKey: 'secret', [catField]: catVal },
    }],
    remotePathMappings: [],
    works: [],
    warnings: [],
  });
  await applyPlanSettings(db, makePlan('radarr', 'movieCategory', 'radarr-movies') as never);
  await applyPlanSettings(db, makePlan('sonarr', 'tvCategory', 'sonarr-tv') as never);
  await applyPlanSettings(db, makePlan('lidarr', 'musicCategory', 'lidarr-music') as never);

  const { rows: [shared] } = await db.query<{ options: { categories?: Record<string, string> } }>(
    `select options from download_client where name = 'Shared SAB'`,
  );
  assert.deepEqual(shared!.options.categories, {
    movie: 'radarr-movies',
    series: 'sonarr-tv',
    music: 'lidarr-music',
  });
});
