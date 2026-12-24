import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type pg from 'pg';
import type { Tmdb } from '@muse/metadata';
import { buildApp } from '../src/app.ts';
import { applyDownloadThrottle, removeServerStreamThrottle, syncServerStreamThrottle, syncStreamThrottle } from '../src/acquire.ts';
import { syncMonitoredFranchises } from '../src/franchises.ts';
import { setSetting } from '../src/jobs.ts';
import { addToLibrary } from '../src/library.ts';
import { skip, testDb } from './db.ts';

async function withDb(name: string, fn: (db: pg.Pool) => Promise<void>) {
  const ctx = await testDb(name);
  try {
    await fn(ctx.db);
  } finally {
    await ctx.drop();
  }
}

test('Streaming-aware Download Throttling: toggles qBittorrent/SABnzbd on remote streams and restores on stop', { skip }, () =>
  withDb('stream_qos', async (db) => {
    await db.query(
      `insert into download_client (name, implementation, settings, enabled) values
         ('Qbit', 'qbittorrent', '{"url":"http://qbit.local"}'::jsonb, true),
         ('SAB', 'sabnzbd', '{"url":"http://sab.local","apiKey":"k"}'::jsonb, true)`,
    );

    const calls: string[] = [];
    let qbitAltMode = 0;
    const mockFetch = (async (url: string | URL) => {
      const s = String(url);
      calls.push(s);
      if (s.includes('/auth/login')) return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=1' } });
      if (s.includes('transfer/speedLimitsMode')) return new Response(String(qbitAltMode), { status: 200 });
      if (s.includes('transfer/toggleSpeedLimitsMode')) { qbitAltMode = qbitAltMode ? 0 : 1; return new Response('Ok.', { status: 200 }); }
      if (s.includes('sab.local')) return Response.json({ status: true });
      return new Response('Ok.', { status: 200 });
    }) as typeof fetch;

    const app = buildApp({ db, fetch: mockFetch });
    await app.inject({
      method: 'PUT',
      url: '/api/settings/config/downloads',
      payload: { throttleWhileStreaming: true, throttleRemoteOnly: true, throttleLimitKbps: 0 },
    });

    // Local LAN stream should NOT throttle when throttleRemoteOnly = true
    await syncStreamThrottle(db, [{ state: 'playing', local: true }], mockFetch);
    assert.equal(qbitAltMode, 0);

    // Remote WAN stream triggers throttling on both clients!
    const s1 = await syncStreamThrottle(db, [{ state: 'playing', local: false }], mockFetch);
    assert.equal(s1?.limited, true);
    assert.equal(s1?.clientsUpdated, 2);
    assert.equal(qbitAltMode, 1);
    assert.ok(calls.some((c) => c.includes('sab.local') && c.includes('speedlimit') && c.includes('value=2000K')));

    // No active streams restores full speed!
    const s2 = await syncStreamThrottle(db, [], mockFetch);
    assert.equal(s2?.limited, false);
    assert.equal(qbitAltMode, 0);
    assert.ok(calls.some((c) => c.includes('sab.local') && c.includes('speedlimit') && c.includes('value=0')));

    // GET / POST /api/downloads/throttle manual override works
    const manual = await app.inject({ method: 'POST', url: '/api/downloads/throttle', payload: { limited: true } });
    assert.equal(manual.statusCode, 200);
    assert.equal(manual.json().limited, true);
    assert.equal(qbitAltMode, 1);

    const status = await app.inject({ method: 'GET', url: '/api/downloads/throttle' });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().limited, true);
    assert.equal(status.json().enabled, true);

    // Release manual override, then engage with explicit cap 500 (when configured default is 0) and release via { limited: false }
    await app.inject({ method: 'POST', url: '/api/downloads/throttle', payload: { limited: false } });
    let lastQbitCap: string | null = null;
    const capFetch = (async (url: string | URL, init?: RequestInit) => {
      const s = String(url);
      if (s.includes('/auth/login')) return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=1' } });
      if (s.includes('transfer/setDownloadLimit')) {
        lastQbitCap = String(init?.body ?? '');
        return new Response('Ok.', { status: 200 });
      }
      if (s.includes('sab.local')) return Response.json({ status: true });
      return new Response('Ok.', { status: 200 });
    }) as typeof fetch;
    const appCap = buildApp({ db, fetch: capFetch });
    await appCap.inject({ method: 'POST', url: '/api/downloads/throttle', payload: { limited: true, limitKbps: 500 } });
    assert.equal(lastQbitCap, 'limit=512000');
    const getCap = await appCap.inject({ method: 'GET', url: '/api/downloads/throttle' });
    assert.equal(getCap.json().limitKbps, 500);
    await appCap.inject({ method: 'POST', url: '/api/downloads/throttle', payload: { limited: false } });
    assert.equal(lastQbitCap, 'limit=0');

    // Multi-server aggregation: server A playing + server B idle stays throttled until server A stops/is removed
    await syncServerStreamThrottle(db, 'srv-a', [{ state: 'playing', local: false }], mockFetch);
    const afterIdleB = await syncServerStreamThrottle(db, 'srv-b', [], mockFetch);
    assert.equal(afterIdleB?.limited, true);
    const afterRemoveA = await removeServerStreamThrottle(db, 'srv-a', mockFetch);
    assert.equal(afterRemoveA?.limited, false);
    await removeServerStreamThrottle(db, 'srv-b', mockFetch);

    await appCap.close();
    await app.close();
  }));

test('Interactive Subtitle Manager per work: list embedded/sidecars, search, download, and safe delete', { skip }, () =>
  withDb('interactive_subs', async (db) => {
    const dir = await mkdtemp(join(tmpdir(), 'muse-subs-'));
    try {
      const movieDir = join(dir, 'Dune (2021)');
      await mkdir(movieDir, { recursive: true });
      const videoPath = join(movieDir, 'Dune (2021) [2160p].mkv');
      await writeFile(videoPath, 'fake video');
      const existingSrt = join(movieDir, 'Dune (2021) [2160p].es.srt');
      await writeFile(existingSrt, '1\n00:00:01,000 --> 00:00:02,000\nHola\n');
      // Prefix-collision decoy (missing '.' separator after stem) must NOT attach to this file!
      const decoySrt = join(movieDir, 'Dune (2021) [2160p]0.fr.srt');
      await writeFile(decoySrt, '1\n00:00:01,000 --> 00:00:02,000\nBonjour\n');

      const { rows: [work] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, monitored, added_at) values ('movie', 'Dune', 2021, true, now()) returning id`,
      );
      await db.query(
        `insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'movie', '438631', $1, 'current')`,
        [work!.id],
      );
      const { rows: [fileRow] } = await db.query<{ id: string }>(
        `insert into file (work_id, path, size, facts)
         values ($1, $2, 5000, '{"resolution":"2160p","mediaInfo":{"subtitleLanguages":["eng"],"embeddedSubCodecs":["hdmv_pgs_subtitle"],"hasImageSubtitles":true}}'::jsonb)
         returning id`,
        [work!.id, videoPath],
      );
      await setSetting(db, 'metadataKeys', { opensubtitles: 'test-os-key' });

      const mockFetch = (async (url: string | URL) => {
        const s = String(url);
        if (s.includes('/subtitles?')) {
          return Response.json({
            data: [
              {
                attributes: {
                  release: 'Dune.2021.2160p.WEB-DL-ZQFA',
                  language: 'en',
                  hearing_impaired: false,
                  download_count: 9001,
                  ratings: 9.5,
                  from_trusted: true,
                  files: [{ file_id: 777 }],
                },
              },
            ],
          });
        }
        if (s.includes('/download')) {
          return Response.json({ link: 'https://dl.opensubtitles.test/dune-en.srt' });
        }
        if (s.includes('dune-en.srt')) {
          return new Response('1\n00:00:01,000 --> 00:00:03,000\nDreams are messages from the deep.\n', { status: 200 });
        }
        return new Response('', { status: 404 });
      }) as typeof fetch;

      const app = buildApp({ db, fetch: mockFetch });

      // 1. List embedded + sidecar subtitles
      const listRes = await app.inject({ method: 'GET', url: `/api/works/${work!.id}/subtitles` });
      assert.equal(listRes.statusCode, 200);
      const list = listRes.json();
      assert.equal(list.configured, true);
      assert.equal(list.files.length, 1);
      assert.equal(list.files[0].hasImageSubtitles, true);
      assert.equal(list.files[0].sidecars.length, 1);
      assert.equal(list.files[0].sidecars[0].language, 'es');

      // 2. Search OpenSubtitles interactively
      const searchRes = await app.inject({ method: 'GET', url: `/api/works/${work!.id}/subtitles/search?language=en` });
      assert.equal(searchRes.statusCode, 200);
      assert.equal(searchRes.json().results.length, 1);
      assert.equal(searchRes.json().results[0].fileId, 777);

      // 3. Download chosen SRT next to video file
      const dlRes = await app.inject({
        method: 'POST',
        url: `/api/works/${work!.id}/subtitles/download`,
        payload: { targetFileId: fileRow!.id, fileId: 777, language: 'en' },
      });
      assert.equal(dlRes.statusCode, 200);
      const enPath = join(movieDir, 'Dune (2021) [2160p].en.srt');
      assert.match(await readFile(enPath, 'utf8'), /Dreams are messages/);

      // 4. Delete guard rejects files outside work's folder; valid delete removes sidecar
      const badDel = await app.inject({ method: 'DELETE', url: `/api/works/${work!.id}/subtitles`, payload: { path: join(dir, 'outside.srt') } });
      assert.equal(badDel.statusCode, 400);

      const okDel = await app.inject({ method: 'DELETE', url: `/api/works/${work!.id}/subtitles`, payload: { path: existingSrt } });
      assert.equal(okDel.statusCode, 204);
      assert.equal(await stat(existingSrt).then(() => true, () => false), false);
      await app.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }));

test('Automatic Franchise Sequel Sync (syncMonitoredFranchises)', { skip }, () =>
  withDb('franchise_sync', async (db) => {
    const mockTmdb = {
      async movie(id: number) {
        return { id, title: id === 202 ? 'Sequel Two' : 'Movie One', release_date: '2026-05-01' };
      },
      async get(path: string) {
        if (path === '/collection/9001') {
          return {
            id: 9001,
            name: 'Test Trilogy',
            parts: [
              { id: 201, title: 'Movie One', release_date: '2023-05-01' },
              { id: 202, title: 'Sequel Two', release_date: '2026-05-01' },
            ],
          };
        }
        return {};
      },
    } as unknown as Tmdb;

    const { rows: [m1] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at) values ('movie', 'Movie One', 2023, true, now()) returning id`,
    );
    await db.query(
      `insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'movie', '201', $1, 'current')`,
      [m1!.id],
    );
    await db.query(
      `insert into movie_collection_monitor (tmdb_collection_id, name, monitored) values (9001, 'Test Trilogy', true)`,
    );

    const res = await syncMonitoredFranchises(db, mockTmdb);
    assert.equal(res.franchises, 1);
    assert.equal(res.added, 1);

    // Second run is idempotent (already in library)
    const res2 = await syncMonitoredFranchises(db, mockTmdb);
    assert.equal(res2.added, 0);
  }));

test('Batch B [42.2] & [42.7]: throttle all-client failure preserves limited state & retries; addToLibrary known path commits target/root/monitored/searchAfterSync atomically', { skip }, () =>
  withDb('batch_b_qos_lib', async (db) => {
    // [42.2] All-client failure keeps limited=false, sets desiredLimited=true + pendingClients, retries on next poll.
    const { rows: [cli] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled) values ('QbitFail', 'qbittorrent', '{"url":"http://qbit.local"}'::jsonb, true) returning id`,
    );
    await setSetting(db, 'config.downloads', { throttleWhileStreaming: true, throttleRemoteOnly: false, throttleLimitKbps: 0 });
    let fail = true;
    let qbitAlt = 0;
    const flakyFetch = (async (url: string | URL) => {
      const s = String(url);
      if (fail) throw new Error('ECONNREFUSED');
      if (s.includes('/auth/login')) return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=1' } });
      if (s.includes('transfer/speedLimitsMode')) return new Response(String(qbitAlt), { status: 200 });
      if (s.includes('transfer/toggleSpeedLimitsMode')) { qbitAlt = qbitAlt ? 0 : 1; return new Response('Ok.', { status: 200 }); }
      return new Response('Ok.', { status: 200 });
    }) as typeof fetch;

    const failedState = await syncStreamThrottle(db, [{ state: 'playing', local: false }], flakyFetch);
    assert.equal(failedState?.limited, false, 'must not falsely report limited=true when all clients failed');
    assert.equal(failedState?.desiredLimited, true);
    assert.deepEqual(failedState?.pendingClients, [cli!.id]);
    assert.equal(failedState?.clientsUpdated, 0);

    // Client recovers -> next poll retries pending client toward desiredLimited=true.
    fail = false;
    const recoveredState = await syncStreamThrottle(db, [{ state: 'playing', local: false }], flakyFetch);
    assert.equal(recoveredState?.limited, true);
    assert.deepEqual(recoveredState?.pendingClients, []);
    assert.equal(recoveredState?.clientsUpdated, 1);
    assert.equal(qbitAlt, 1);

    // [42.7] & Shared Contract: addToLibrary known path commits targetId, rootFolderId, monitored=false, and TV searchAfterSync.
    const { rows: [qt] } = await db.query<{ id: string }>(
      `insert into quality_target (name, config) values ('CustomTarget', '{"name":"CustomTarget","criteriaOrder":[]}'::jsonb) returning id`,
    );
    const { rows: [rf] } = await db.query<{ id: string }>(
      `insert into root_folder (path, kind) values ('/tmp/tv-root-test', 'series') returning id`,
    );
    const { rows: [knownTv] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at) values ('series', 'Severance', 2022, true, null) returning id`,
    );
    await db.query(
      `insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'tv', '95396', $1, 'current')`,
      [knownTv!.id],
    );

    const dummyTmdb = {} as unknown as Tmdb;
    const added = await addToLibrary(db, dummyTmdb, 'tv', 95396, {
      targetId: qt!.id,
      rootFolderId: rf!.id,
      monitored: false,
      searchAfterSync: true,
    });
    assert.equal(added.monitored, false);
    assert.equal(added.targetId, qt!.id);
    const { rows: jobs } = await db.query<{ kind: string; payload: { searchAfter?: boolean }; priority: number }>(
      `select kind, payload, priority from job where payload->>'workId' = $1`,
      [knownTv!.id],
    );
    const syncJob = jobs.find((j) => j.kind === 'sync-episodes');
    const searchJob = jobs.find((j) => j.kind === 'search-work');
    assert.ok(syncJob, 'sync-episodes enqueued on known TV path');
    assert.equal(syncJob.payload.searchAfter, true);
    assert.equal(syncJob.priority, 10);
    assert.equal(searchJob, undefined, 'immediate search-work skipped when searchAfterSync=true');
  }));

test('Throttle release restores each client’s own speed limit, even after the cap changes while throttled (MUSE-125)', { skip }, () =>
  withDb('stream_qos_restore', async (db) => {
    await db.query(`insert into download_client (name, implementation, settings, enabled) values ('Qbit', 'qbittorrent', '{"url":"http://qbit.local"}'::jsonb, true)`);
    let limitBps = 2000 * 1024; // the user's own global limit
    const f = (async (url: string | URL, init?: RequestInit) => {
      const s = String(url);
      if (s.includes('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=1' } });
      if (s.includes('transfer/downloadLimit')) return new Response(String(limitBps));
      if (s.includes('transfer/setDownloadLimit')) limitBps = Number(new URLSearchParams(String(init?.body)).get('limit'));
      return new Response('Ok.');
    }) as typeof fetch;

    const engaged = await applyDownloadThrottle(db, true, { limitKbps: 500, fetch: f });
    assert.equal(limitBps, 500 * 1024);
    assert.equal(Object.values(engaged.priorKbps ?? {})[0], 2000);
    await applyDownloadThrottle(db, true, { limitKbps: 300, fetch: f }); // cap change must not record Muse's own 500
    assert.equal(limitBps, 300 * 1024);
    const released = await applyDownloadThrottle(db, false, { fetch: f });
    assert.equal(limitBps, 2000 * 1024, 'user limit restored, not unlimited');
    assert.equal(released.priorKbps, undefined);
  }));
