// Power Intelligence Suite end-to-end integration tests:
// 1. TRaSH Guides Quality Packs (Aggregator sync, diff preview, apply) + Interactive Release Debugger
// 2. Interactive Queue Rescue & Manual Import Studio (inspect, manual import, blocklist & retry-next)
// 3. Storage Intelligence & Disk Runway Planner (statfs, growth forecast, orphan detection, H&R/keep-forever-safe reclaim)
// 4. Anime & Scene Numbering Engine (Aggregator XEM sync, manual overrides, mapFileUnits scene→TVDB translation)
// 5. Personalized "For You" Discovery & Household Movie Night Picker (strictest rating cap intersection, unwatched-by-all, live ballots)
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { AGGREGATOR_HEADER } from '@muse/cache';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { strictestRatingCap } from '../src/discovery-personal.ts';
import { migrate } from '../src/migrate.ts';
import { BUILTIN_QUALITY_PACKS } from '../src/quality-packs.ts';
import { computeRunwayForecast } from '../src/storage-intel.ts';
import { canonicalToScene, sceneToCanonical } from '../src/xem.ts';

const url = process.env.DATABASE_URL;
const skip = !url && 'DATABASE_URL not set';
let db: pg.Pool;
let schema = '';
let workDir = '';

before(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'muse-power-intel-'));
  if (!url) return;
  schema = `test_intel_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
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

test('pure helpers: XEM scene translation, storage runway forecast, and Movie Night strictest rating cap', () => {
  // XEM split-cour mapping: Scene S02E01-E09 → TVDB S01E14-E22 (Abs 14+)
  const rules = [
    { source: 'xem' as const, sceneSeason: 2, sceneEpisodeStart: 1, sceneEpisodeEnd: 9, canonicalSeason: 1, canonicalEpisodeStart: 14, absoluteStart: 14 },
    { source: 'manual' as const, sceneSeason: 2, sceneEpisodeStart: 1, sceneEpisodeEnd: 1, canonicalSeason: 1, canonicalEpisodeStart: 15, absoluteStart: 15 },
  ];
  // Manual rule overrides XEM for S02E01; XEM handles S02E02 and absolute #16
  assert.deepEqual(sceneToCanonical(rules, { season: 2, episode: 1 }), { season: 1, episode: 15, matched: true });
  assert.deepEqual(sceneToCanonical(rules, { season: 2, episode: 2 }), { season: 1, episode: 15, matched: true });
  assert.deepEqual(sceneToCanonical(rules, { absolute: 16 }), { season: 1, episode: 16, matched: true });
  assert.deepEqual(canonicalToScene([rules[0]!], 1, 16), { sceneSeason: 2, sceneEpisode: 3, absolute: 16 });
  // Reverse lookup skips XEM candidate S02E01 that is shadowed by manual override (S02E01 -> S01E15)
  assert.equal(canonicalToScene(rules, 1, 14), null);
  assert.deepEqual(canonicalToScene(rules, 1, 15), { sceneSeason: 2, sceneEpisode: 1, absolute: 15 });

  // Runway forecast: +100 GB over 10 days = 10 GB/day; 150 GB free of 1000 GB → 100 GB until 95% (10d), 15d until full
  const GB = 1024 ** 3;
  const now = Date.now();
  const forecast = computeRunwayForecast(
    [
      { at: new Date(now - 10 * 86_400_000), bytes: 500 * GB },
      { at: new Date(now), bytes: 600 * GB },
    ],
    1000 * GB,
    150 * GB,
  );
  assert.equal(forecast.bytesPerDay, 10 * GB);
  assert.equal(forecast.daysTo95Pct, 10);
  assert.equal(forecast.daysToFull, 15);

  // Strictest rating cap intersection (MPAA + TV caps)
  assert.equal(strictestRatingCap(['R', 'PG-13', 'PG']), 'PG');
  assert.equal(strictestRatingCap(['R', 'TV-PG']), 'PG');
  assert.equal(strictestRatingCap(['TV-14', 'R']), 'PG-13');
  assert.equal(strictestRatingCap([null, 'R', undefined]), 'R');
  assert.equal(strictestRatingCap([null, undefined]), null);
});

test('Power Intelligence Suite: TRaSH Packs, Queue Rescue, Storage Intel, XEM Numbering, For You & Movie Night', { skip }, async () => {
  const movieRoot = join(workDir, 'movies');
  const tvRoot = join(workDir, 'tv');
  const dlDir = join(workDir, 'downloads', 'rescue-release');
  await mkdir(movieRoot, { recursive: true });
  await mkdir(tvRoot, { recursive: true });
  await mkdir(dlDir, { recursive: true });

  const stubFetch: typeof fetch = (async (input) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    const aggJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } });
    if (u.hostname === 'agg.test') {
      if (u.pathname === '/v1/quality-packs') {
        return aggJson({ version: '2026.12.1', packs: BUILTIN_QUALITY_PACKS });
      }
      if (u.pathname === '/v1/xem/map') {
        return aggJson({
          tvdbId: 327417,
          source: 'xem',
          rules: [
            { sceneSeason: 2, sceneEpisodeStart: 1, sceneEpisodeEnd: 9, canonicalSeason: 1, canonicalEpisodeStart: 14, absoluteStart: 14 },
          ],
        });
      }
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const app = buildApp({ db, fetch: stubFetch, aggregator: 'https://agg.test' });

  try {
    // 1. TRaSH Guides Quality Packs + Release Decision Debugger
    const packsRes = await app.inject({ url: '/api/quality-packs' });
    assert.equal(packsRes.statusCode, 200);
    assert.equal(packsRes.json().source, 'aggregator');
    assert.ok(packsRes.json().packs.length >= 5);

    const previewRes = await app.inject({ method: 'POST', url: '/api/quality-packs/trash-4k-remux-hdr/preview', payload: {} });
    assert.equal(previewRes.statusCode, 200);
    assert.equal(previewRes.json().mode, 'create');
    assert.ok(previewRes.json().changedFields > 0);
    const previewHash = previewRes.json().configHash as string;
    assert.ok(previewHash && previewHash.length >= 16);

    // Stale expectedHash returns 409
    const staleApply = await app.inject({
      method: 'POST',
      url: '/api/quality-packs/trash-4k-remux-hdr/apply',
      payload: { expectedHash: '0000000000000000' },
    });
    assert.equal(staleApply.statusCode, 409);

    const applyRes = await app.inject({
      method: 'POST',
      url: '/api/quality-packs/trash-4k-remux-hdr/apply',
      payload: { expectedHash: previewHash },
    });
    assert.equal(applyRes.statusCode, 200);
    const targetId = applyRes.json().targetId as string;

    // An admin's own release groups survive a re-sync: packs carry none of their own.
    await db.query(`update quality_target set config = jsonb_set(config::jsonb, '{groups}', '{"blocked":["ZQOWN"]}')::json where id = $1`, [targetId]);
    const resyncPreview = await app.inject({ method: 'POST', url: '/api/quality-packs/trash-4k-remux-hdr/preview', payload: { targetId } });
    assert.ok(!resyncPreview.json().diffs.some((d: { field: string }) => d.field === 'groups'));
    const resync = await app.inject({ method: 'POST', url: '/api/quality-packs/trash-4k-remux-hdr/apply', payload: { targetId, expectedHash: resyncPreview.json().configHash } });
    assert.equal(resync.statusCode, 200);
    assert.deepEqual((await db.query(`select config->'groups' as g from quality_target where id = $1`, [targetId])).rows[0].g, { blocked: ['ZQOWN'] });

    // Duplicate create without targetId returns 409 instead of silently overwriting
    const dupApply = await app.inject({ method: 'POST', url: '/api/quality-packs/trash-4k-remux-hdr/apply', payload: {} });
    assert.equal(dupApply.statusCode, 409);

    // Verify 4K WEB-DL rejects DV-only without HDR10 and Hi-Res Music requires lossless (rejects MP3 V2)
    const webdlApply = await app.inject({ method: 'POST', url: '/api/quality-packs/trash-4k-webdl/apply', payload: {} });
    assert.equal(webdlApply.statusCode, 200);
    const webdlDvOnly = await app.inject({
      method: 'POST',
      url: `/api/quality-targets/${webdlApply.json().targetId}/test-release`,
      payload: { releaseTitle: 'Dune.Part.Two.2024.2160p.WEB-DL.DV.DDP5.1.H.265-ZQFA' },
    });
    assert.equal(webdlDvOnly.statusCode, 200);
    assert.equal(webdlDvOnly.json().evaluation.accepted, false);

    const musicApply = await app.inject({ method: 'POST', url: '/api/quality-packs/trash-hires-music/apply', payload: {} });
    assert.equal(musicApply.statusCode, 200);
    const musicMp3 = await app.inject({
      method: 'POST',
      url: `/api/quality-targets/${musicApply.json().targetId}/test-release`,
      payload: { releaseTitle: 'Radiohead - In Rainbows (2007) [MP3 V2]' },
    });
    assert.equal(musicMp3.statusCode, 200);
    assert.equal(musicMp3.json().evaluation.accepted, false);

    const testGood = await app.inject({
      method: 'POST',
      url: `/api/quality-targets/${targetId}/test-release`,
      payload: {
        releaseTitle: 'Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10.TrueHD.Atmos-ZqMiXeDa',
        sizeGb: 65,
        currentTitle: 'Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1-ZQFA',
        currentSizeGb: 6,
      },
    });
    assert.equal(testGood.statusCode, 200);
    assert.equal(testGood.json().evaluation.accepted, true);
    assert.equal(testGood.json().wouldUpgrade, true);

    const testBad = await app.inject({
      method: 'POST',
      url: `/api/quality-targets/${targetId}/test-release`,
      payload: { releaseTitle: 'Dune.Part.Two.2024.2160p.BluRay.BR-DISK-ZQLB' },
    });
    assert.equal(testBad.statusCode, 200);
    assert.equal(testBad.json().evaluation.accepted, false);

    // 2. Interactive Queue Rescue & Manual Import Studio
    const { rows: [rMovie] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [movieRoot]);
    const { rows: [rTv] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'series') returning id`, [tvRoot]);

    const { rows: [m1] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, root_folder_id, added_at, metadata)
       values ('movie', 'Interstellar', 2014, $1, now() - interval '120 days', '{"certification":"PG-13","genres":["Science Fiction","Adventure"]}') returning id`,
      [rMovie!.id],
    );
    const rescueSrc = join(dlDir, 'Interstellar.2014.1080p.BluRay.mkv');
    await writeFile(rescueSrc, Buffer.alloc(4096, 0x42));
    const rescueTxt = join(dlDir, 'readme.txt');
    await writeFile(rescueTxt, 'not a video');

    const { rows: [gFailed] } = await db.query<{ id: string }>(
      `insert into grab (work_id, status, error, release) values ($1, 'failed', 'Ambiguous file match', '{"title":"Interstellar.2014.1080p.BluRay-ZQSA"}') returning id`,
      [m1!.id],
    );
    const inspectRes = await app.inject({ url: `/api/queue/rescue/${gFailed!.id}?path=${encodeURIComponent(dlDir)}` });
    assert.equal(inspectRes.statusCode, 200);
    assert.equal(inspectRes.json().files.length, 1);

    // Rejects non-media files with 400
    const badMediaImp = await app.inject({
      method: 'POST',
      url: `/api/queue/rescue/${gFailed!.id}/import`,
      payload: { downloadPath: dlDir, mode: 'keep', items: [{ filePath: rescueTxt }] },
    });
    assert.equal(badMediaImp.statusCode, 400);

    // Rejects foreign unitId with 400
    const badUnitImp = await app.inject({
      method: 'POST',
      url: `/api/queue/rescue/${gFailed!.id}/import`,
      payload: { downloadPath: dlDir, mode: 'keep', items: [{ filePath: rescueSrc, unitIds: ['00000000-0000-4000-8000-000000000099'] }] },
    });
    assert.equal(badUnitImp.statusCode, 400);

    const manualImp = await app.inject({
      method: 'POST',
      url: `/api/queue/rescue/${gFailed!.id}/import`,
      payload: { downloadPath: dlDir, mode: 'keep', items: [{ filePath: rescueSrc }] },
    });
    assert.equal(manualImp.statusCode, 200);
    assert.equal(manualImp.json().imported.length, 1);
    const { rows: [gAfter] } = await db.query<{ status: string }>(`select status from grab where id = $1`, [gFailed!.id]);
    assert.equal(gAfter!.status, 'imported');

    const { rows: [gBad] } = await db.query<{ id: string }>(
      `insert into grab (work_id, status, error, release) values ($1, 'failed', 'Corrupt', '{"title":"Interstellar.2014.BAD-RIP","guid":"bad-guid-1"}') returning id`,
      [m1!.id],
    );
    const retryRes = await app.inject({ method: 'POST', url: `/api/queue/rescue/${gBad!.id}/retry-next`, payload: {} });
    assert.equal(retryRes.statusCode, 200);
    const blCount = (await db.query<{ n: number }>(`select count(*)::int as n from blocklist where work_id = $1`, [m1!.id])).rows[0]!.n;
    assert.equal(blCount, 1);

    // 3. Storage Intelligence & Disk Runway Planner (with orphan + keep-forever protection)
    const keepDir = join(movieRoot, 'Keep Me (2020)');
    await mkdir(keepDir, { recursive: true });
    const keepFile = join(keepDir, 'Keep Me (2020).mkv');
    await writeFile(keepFile, Buffer.alloc(6000, 0x55));
    const { rows: [mKeep] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, path, root_folder_id, added_at, tags, metadata)
       values ('movie', 'Keep Me', 2020, $1, $2, now() - interval '200 days', array['keep-forever'], '{"certification":"PG","genres":["Science Fiction"]}') returning id`,
      [keepDir, rMovie!.id],
    );
    await db.query(
      `insert into file (work_id, path, size, facts) values ($1, $2, 6000, '{"resolution":"2160p","source":"remux"}')`,
      [mKeep!.id, keepFile],
    );

    const orphanFile = join(movieRoot, 'untracked-orphan.mkv');
    await writeFile(orphanFile, Buffer.alloc(5000, 0x77));

    // Seed real library_snapshot rows (day, bytes) to verify growth runway reads the live schema
    await db.query(
      `insert into library_snapshot (day, titles, by_kind, episodes, files, bytes, by_resolution)
       values (current_date - 10, 5, '{}'::jsonb, 0, 5, 1000000000, '{}'::jsonb),
              (current_date, 8, '{}'::jsonb, 0, 8, 2000000000, '{}'::jsonb)
       on conflict (day) do update set bytes = excluded.bytes`,
    );

    const storageRes = await app.inject({ url: '/api/storage/overview' });
    assert.equal(storageRes.statusCode, 200);
    assert.ok(storageRes.json().roots.length >= 2);
    assert.ok(storageRes.json().orphans.some((o: { path: string }) => o.path === orphanFile));
    assert.ok(storageRes.json().runway.bytesPerDay > 0, 'runway forecast computed from real library_snapshot day/bytes columns');

    const planRes = await app.inject({
      method: 'POST',
      url: '/api/storage/reclaim/plan',
      payload: { strategies: ['unwatched-4k', 'orphan-files'], minAgeDays: 30 },
    });
    assert.equal(planRes.statusCode, 200);
    assert.equal(planRes.json().skippedProtected, 1, 'keep-forever 4K title protected from reclaim');
    const orphanCandidate = planRes.json().items.find((i: { strategy: string }) => i.strategy === 'orphan-files');
    assert.ok(orphanCandidate);

    const execRes = await app.inject({
      method: 'POST',
      url: '/api/storage/reclaim/execute',
      payload: { items: [{ strategy: 'orphan-files', path: orphanFile }] },
    });
    assert.equal(execRes.statusCode, 200);
    assert.equal(execRes.json().processed, 1);
    assert.equal(await access(orphanFile).then(() => true, () => false), false, 'orphan file recycled');

    // 4. Anime & Scene Numbering (XEM sync + mapFileUnits translation)
    const { rows: [series] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, root_folder_id, added_at) values ('series', 'Money Heist', 2017, $1, now()) returning id`,
      [rTv!.id],
    );
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tvdb', 'series', '327417', $1)`, [series!.id]);
    const { rows: [ep14] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Episode 14', '{"aired":{"season":1,"episode":14}}') returning id`,
      [series!.id],
    );
    const { rows: [sceneFile] } = await db.query<{ id: string }>(
      `insert into file (work_id, path, size, facts) values ($1, $2, 2048, '{"season":2,"episodes":[1]}') returning id`,
      [series!.id, join(tvRoot, 'Money.Heist.S02E01.mkv')],
    );
    const xemSync = await app.inject({ method: 'POST', url: `/api/works/${series!.id}/scene-mappings/sync`, payload: {} });
    assert.equal(xemSync.statusCode, 200);
    assert.equal(xemSync.json().source, 'aggregator');
    assert.equal(xemSync.json().synced, 1);
    const { rows: [mappedFile] } = await db.query<{ unit_ids: string[] }>(`select unit_ids from file where id = $1`, [sceneFile!.id]);
    assert.deepEqual(mappedFile!.unit_ids, [ep14!.id], 'scene S02E01 automatically linked to TVDB S01E14 via XEM');

    // 5. Personalized "For You" Discovery & Household Movie Night Picker
    const rDir = join(movieRoot, 'Alien (1979)');
    await mkdir(rDir, { recursive: true });
    const rFile = join(rDir, 'Alien (1979).mkv');
    await writeFile(rFile, Buffer.alloc(3000, 0x88));
    const { rows: [mR] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, path, root_folder_id, added_at, metadata)
       values ('movie', 'Alien', 1979, $1, $2, now(), '{"certification":"R","genres":["Science Fiction","Horror"]}') returning id`,
      [rDir, rMovie!.id],
    );
    await db.query(`insert into file (work_id, path, size) values ($1, $2, 3000)`, [mR!.id, rFile]);

    const alexKeyHash = createHash('sha256').update('alex-test-key').digest('hex');
    const { rows: [uAdult] } = await db.query<{ id: string }>(
      `insert into app_user (username, roles, rating_cap, plex_id, api_key) values ('alex', array['admin'], 'R', 'plex-alex', $1) returning id`,
      [alexKeyHash],
    );
    const samKeyHash = createHash('sha256').update('sam-test-key').digest('hex');
    const { rows: [uKid] } = await db.query<{ id: string }>(
      `insert into app_user (username, roles, rating_cap, plex_id, api_key) values ('sam', array['request'], 'PG', 'plex-sam', $1) returning id`,
      [samKeyHash],
    );
    const authHeaders = { 'x-api-key': 'alex-test-key' };
    const kidHeaders = { 'x-api-key': 'sam-test-key' };
    // Alex already watched Interstellar (Sci-Fi) via real play_event → play_history materialized view
    const { rows: [ms] } = await db.query<{ id: string }>(
      `insert into media_server (name, kind, settings) values ('Home Plex', 'plex', '{"url":"http://plex.test:32400","token":"t","machineId":"m1"}') returning id`,
    );
    await db.query(
      `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, work_id, state, position_ms, duration_ms, source, at)
       values ($1, 'history:1', '101', 'plex-alex', 'alex', 'movie', 'Interstellar', $2, 'stopped', 9000000, 9000000, 'plex_history', now() - interval '1 hour')`,
      [ms!.id, m1!.id],
    );
    await db.query(`refresh materialized view play_history`);

    const forYou = await app.inject({ url: '/api/discover/for-you', headers: authHeaders });
    assert.equal(forYou.statusCode, 200);
    assert.ok(forYou.json().topGenres.includes('Science Fiction'));
    assert.ok(forYou.json().unwatchedForYou.some((u: { workId: string }) => u.workId === mKeep!.id));

    // Movie Night with Alex (R) + Sam (PG): enforces PG cap (excludes Alien R & Interstellar PG-13), keeps PG Keep Me!
    const pickRes = await app.inject({
      method: 'POST',
      url: '/api/movie-night/pick',
      headers: authHeaders,
      payload: { userIds: [uAdult!.id, uKid!.id], kind: 'movie', unwatchedByAll: true },
    });
    assert.equal(pickRes.statusCode, 200);
    assert.equal(pickRes.json().effectiveRatingCap, 'PG');
    assert.equal(pickRes.json().tonightsPick.workId, mKeep!.id);
    assert.ok(!pickRes.json().candidates.some((c: { workId: string }) => c.workId === mR!.id), 'R-rated movie excluded by kid rating cap');

    // "Not this one": passed titles never come back in the next pick
    const passRes = await app.inject({
      method: 'POST',
      url: '/api/movie-night/pick',
      headers: authHeaders,
      payload: { userIds: [uAdult!.id, uKid!.id], kind: 'movie', excludeWorkIds: [mKeep!.id] },
    });
    assert.equal(passRes.statusCode, 200);
    assert.ok(!passRes.json().candidates.some((c: { workId: string }) => c.workId === mKeep!.id), 'passed title excluded');

    // Household ballot creation & voting (enforces participant + viewer rating caps)
    const badBallot = await app.inject({
      method: 'POST',
      url: '/api/movie-night/sessions',
      headers: authHeaders,
      payload: { title: 'Blocked Kid Ballot', participantIds: [uAdult!.id, uKid!.id], candidateWorkIds: [mKeep!.id, mR!.id] },
    });
    assert.equal(badBallot.statusCode, 400, 'ballot with R-rated title rejected when PG participant is included');

    const ballotRes = await app.inject({
      method: 'POST',
      url: '/api/movie-night/sessions',
      headers: authHeaders,
      payload: { title: 'Friday Night', candidateWorkIds: [mKeep!.id, m1!.id] },
    });
    assert.equal(ballotRes.statusCode, 201);
    const sessId = ballotRes.json().id as string;

    // PG viewer only sees PG-eligible ballot candidates (PG-13 Interstellar hidden from Sam)
    const kidSessions = await app.inject({ url: '/api/movie-night/sessions', headers: kidHeaders });
    assert.equal(kidSessions.statusCode, 200);
    const fridayForKid = kidSessions.json().sessions.find((s: { id: string }) => s.id === sessId);
    assert.ok(fridayForKid);
    assert.deepEqual(fridayForKid.candidates.map((c: { workId: string }) => c.workId), [mKeep!.id]);

    const voteRes = await app.inject({
      method: 'POST',
      url: `/api/movie-night/sessions/${sessId}/vote`,
      headers: authHeaders,
      payload: { workId: mKeep!.id, voterName: 'alex' },
    });
    assert.equal(voteRes.statusCode, 200);
    assert.equal(voteRes.json().winnerWorkId, mKeep!.id);
    assert.equal(voteRes.json().tallies[mKeep!.id], 1);
  } finally {
    await app.close();
  }
});
