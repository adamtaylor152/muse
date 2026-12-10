// Autonomy & Ops Suite end-to-end integration tests:
// 1. Smart Missing & Upgrade Backlog Hunter (quiet hours, remote stream pause, budget cap, dry-run & live hunt + cooldown)
// 2. Dual-Version 4K + 1080p Companion Manager (transcode hotspots, auto-sync by tag/transcode, enable, prune)
// 3. Rich Weekly Household Newsletter & Digest Studio (HTML escaping, multipart SMTP message, rating-cap preview, webhook send & log)
// 4. Actionable Media Issue Auto-Fix Studio (contextual recommendations, integrity check, replace + auto-resolve on import)
// 5. Prowlarr Live Auto-Sync, Aggregator Indexer Presets, FlareSolverr Fallback & Multi-Indexer Diagnostic Search
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { AGGREGATOR_HEADER } from '@muse/cache';
import { buildMessage } from '@muse/notify';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { isWithinQuietHours } from '../src/backlog-hunter.ts';
import { wrapIndexerFetch } from '../src/indexer-ops.ts';
import { autoResolveIssuesOnImport, recommendedFixesForIssue } from '../src/issue-remediation.ts';
import { migrate } from '../src/migrate.ts';
import { DEFAULT_NEWSLETTER_CONFIG, renderNewsletterHtml } from '../src/newsletter.ts';

const url = process.env.DATABASE_URL;
const skip = !url && 'DATABASE_URL not set';
let db: pg.Pool;
let schema = '';
let workDir = '';

before(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'muse-autonomy-ops-'));
  if (!url) return;
  schema = `test_autonomy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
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

test('pure helpers: quiet hours, FlareSolverr fallback, SMTP multipart HTML, newsletter XSS escaping, and issue fix recommendations', async () => {
  // Quiet hours (normal and midnight wrap)
  assert.equal(isWithinQuietHours(3, 1, 6), true);
  assert.equal(isWithinQuietHours(7, 1, 6), false);
  assert.equal(isWithinQuietHours(23, 22, 6), true);
  assert.equal(isWithinQuietHours(4, 22, 6), true);
  assert.equal(isWithinQuietHours(12, 22, 6), false);
  assert.equal(isWithinQuietHours(12, null, null), false);

  // Multipart HTML email builder
  const rawMime = buildMessage({
    host: 'smtp.example.com',
    from: 'muse@example.com',
    to: ['family@example.com'],
    subject: 'Weekly Digest',
    text: 'Plain body',
    html: '<h1>Rich HTML</h1>',
  }, true);
  assert.ok(rawMime.includes('multipart/alternative'));
  assert.ok(rawMime.includes('text/plain; charset=utf-8'));
  assert.ok(rawMime.includes('text/html; charset=utf-8'));

  // Newsletter HTML escapes untrusted titles
  const html = renderNewsletterHtml({
    subject: 'Test <script>alert(1)</script>',
    generatedAt: new Date().toISOString(),
    ratingCap: 'PG',
    itemCount: 1,
    movies: [{
      workId: 'w1',
      kind: 'movie',
      title: 'Evil <img src=x onerror=alert(1)>',
      year: 2025,
      certification: 'PG',
      rating: 8.2,
      overview: 'Overview & details',
      posterUrl: 'javascript:alert(1)',
      playUrl: 'https://plex.example/play',
      addedAt: new Date().toISOString(),
    }],
    shows: [],
    albums: [],
    leavingSoon: [],
  }, DEFAULT_NEWSLETTER_CONFIG);
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('javascript:alert'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));

  // Contextual issue fix recommendations
  const subFixes = recommendedFixesForIssue({ kind: 'subtitles', message: 'English subs out of sync', hasFile: true, filePath: '/movies/a.mkv' });
  assert.equal(subFixes[0]!.action, 'fetch-subtitles');
  assert.equal(subFixes[0]!.primary, true);

  const audioFixes = recommendedFixesForIssue({ kind: 'audio', message: 'No sound on TV', hasFile: true, filePath: '/movies/a.mkv', facts: { audioCodecs: ['truehd'] } });
  assert.equal(audioFixes[0]!.action, 'optimize-direct-play');
  assert.equal(audioFixes[0]!.optimizerAction, 'add-compat-audio');

  // FlareSolverr fallback triggers on CF 403 challenge and returns solved XML
  let solverCalled = false;
  const cfFetch: typeof fetch = (async (input, init) => {
    const u = String(input);
    if (u === 'http://flaresolverr.test:8191/v1') {
      solverCalled = true;
      const body = JSON.parse(String(init?.body)) as { cmd: string; url: string };
      assert.equal(body.cmd, 'request.get');
      return new Response(JSON.stringify({ status: 'ok', solution: { status: 200, response: '<rss><channel/></rss>' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('<html>Just a moment... cloudflare</html>', {
      status: 403,
      headers: { 'cf-mitigated': 'challenge' },
    });
  }) as typeof fetch;
  const wrapped = wrapIndexerFetch(cfFetch, { flaresolverrUrl: 'http://flaresolverr.test:8191/v1' });
  const solvedRes = await wrapped('https://tracker.test/api?t=search&q=dune');
  assert.equal(solverCalled, true);
  assert.equal(solvedRes.status, 200);
  assert.equal(await solvedRes.text(), '<rss><channel/></rss>');
});

test('Autonomy & Ops Suite: Hunter, 4K Companions, Newsletter, Issue Auto-Fix, Prowlarr Live Sync & Diagnostic Search', { skip }, async () => {
  const movieRoot = join(workDir, 'movies');
  await mkdir(movieRoot, { recursive: true });

  const webhookPayloads: unknown[] = [];
  let prowlarrCalls = 0;

  const stubFetch: typeof fetch = (async (input, init) => {
    const u = new URL(input instanceof Request ? input.url : String(input));
    const aggJson = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } });

    if (u.hostname === 'agg.test' && u.pathname === '/v1/indexer-presets') {
      return aggJson({
        version: '2026.12.1',
        count: 1,
        presets: [{
          id: 'nzbgeek',
          name: 'NZBgeek',
          implementation: 'newznab',
          privacy: 'private',
          url: 'https://api.nzbgeek.info',
          description: 'Usenet indexer',
          categories: ['movies', 'tv'],
          defaultCategories: [2000, 5000],
          requiresApiKey: true,
          needsFlareSolverr: false,
          recommendedOptions: { apiDailyLimit: 2000, grabDailyLimit: 500 },
        }],
      });
    }
    if (u.hostname === 'prowlarr.test' && u.pathname.endsWith('/api/v1/indexer')) {
      prowlarrCalls++;
      const list = prowlarrCalls === 1
        ? [
            { id: 1, name: 'Tracker One', enable: true, protocol: 'torrent', supportsSearch: true },
            { id: 2, name: 'Usenet One', enable: true, protocol: 'usenet', supportsSearch: true },
          ]
        : [
            { id: 1, name: 'Tracker One Renamed', enable: true, protocol: 'torrent', supportsSearch: true },
          ];
      return new Response(JSON.stringify(list), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.hostname === 'prowlarr.test' && u.pathname.includes('/api')) {
      // Torznab/Newznab search XML response for multi-indexer diagnostic search
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
          <channel>
            <item>
              <title>Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1.H.265-FLUX</title>
              <guid>guid-1</guid>
              <link>https://prowlarr.test/dl/1</link>
              <enclosure url="https://prowlarr.test/dl/1" length="5368709120" type="application/x-bittorrent" />
              <torznab:attr name="seeders" value="42" />
            </item>
          </channel>
        </rss>`;
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (u.hostname === 'hook.test') {
      webhookPayloads.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response('ok', { status: 200 });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const stubOptimizerRunner = async () => ({ stdout: '', stderr: '' });
  const app = buildApp({ db, fetch: stubFetch, aggregator: 'https://agg.test', optimizerRunner: stubOptimizerRunner });

  try {
    const { rows: [root] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [movieRoot]);
    const { rows: [t1080] } = await db.query<{ id: string }>(
      `insert into quality_target (name, config, is_default) values ('1080p Direct Play', '{"name":"1080p Direct Play","kind":"video","resolutions":{"1080p":"prefer","2160p":"never"},"sources":{"webdl":"prefer"},"criteriaOrder":["resolution","source"]}', true) returning id`,
    );

    // Seed: 1 missing monitored movie + 1 4K movie with remote transcode plays + 1 R-rated movie
    const { rows: [mMissing] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, root_folder_id, added_at, monitored, metadata)
       values ('movie', 'Arrival', 2016, $1, now() - interval '3 days', true, '{"certification":"PG-13"}') returning id`,
      [root!.id],
    );

    const f4kPath = join(movieRoot, 'Dune.Part.Two.2024.2160p.REMUX.mkv');
    await writeFile(f4kPath, Buffer.alloc(8192, 0x33));
    const { rows: [m4k] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, root_folder_id, added_at, monitored, tags, metadata)
       values ('movie', 'Dune: Part Two', 2024, $1, now() - interval '2 days', true, array['4k-dual'], '{"certification":"PG-13"}') returning id`,
      [root!.id],
    );
    const { rows: [f4k] } = await db.query<{ id: string }>(
      `insert into file (work_id, path, size, release_title, facts)
       values ($1, $2, 8192, 'Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX-FraMeSToR', '{"resolution":"2160p","source":"remux","audioCodecs":["truehd"]}') returning id`,
      [m4k!.id, f4kPath],
    );

    const fRPath = join(movieRoot, 'Alien.1979.1080p.mkv');
    await writeFile(fRPath, Buffer.alloc(4096, 0x22));
    const { rows: [mR] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, root_folder_id, added_at, monitored, metadata)
       values ('movie', 'Alien', 1979, $1, now() - interval '1 day', true, '{"certification":"R"}') returning id`,
      [root!.id],
    );
    await db.query(`insert into file (work_id, path, size, facts) values ($1, $2, 4096, '{"resolution":"1080p"}')`, [mR!.id, fRPath]);

    // 1. Smart Backlog Hunter: dry-run, live hunt, and cooldown skip
    const hunterCfg = await app.inject({
      method: 'PUT',
      url: '/api/hunter/config',
      payload: { enabled: true, missingPerRun: 5, upgradesPerRun: 2, recheckDays: 7, pauseOnRemoteStreams: false },
    });
    assert.equal(hunterCfg.statusCode, 200);

    const dryHunt = await app.inject({ method: 'POST', url: '/api/hunter/run', payload: { dryRun: true } });
    assert.equal(dryHunt.statusCode, 200);
    assert.ok(dryHunt.json().missing.some((m: { workId: string }) => m.workId === mMissing!.id));

    const liveHunt = await app.inject({ method: 'POST', url: '/api/hunter/run', payload: { dryRun: false, force: true } });
    assert.equal(liveHunt.statusCode, 200);
    assert.equal(liveHunt.json().ran, true);
    assert.equal(liveHunt.json().missing.length, 1);

    // Second dry-run respects cooldown (Arrival is now in cooldown)
    const dryAgain = await app.inject({ method: 'POST', url: '/api/hunter/run', payload: { dryRun: true } });
    assert.equal(dryAgain.json().missing.length, 0);

    const hunterStatus = await app.inject({ url: '/api/hunter/status' });
    assert.equal(hunterStatus.statusCode, 200);
    assert.equal(hunterStatus.json().backlog.inCooldown, 1);
    assert.ok(hunterStatus.json().runs.length >= 1);

    // 2. Dual-Version 4K + 1080p Companion Manager
    const c4kOverview = await app.inject({ url: '/api/companion-4k/overview' });
    assert.equal(c4kOverview.statusCode, 200);
    assert.equal(c4kOverview.json().summary.total4kWorks, 1);
    assert.equal(c4kOverview.json().hotspots[0].workId, m4k!.id);

    await app.inject({
      method: 'PUT',
      url: '/api/companion-4k/config',
      payload: { enabled: true, companionTargetId: t1080!.id, autoTag: '4k-dual' },
    });
    const c4kSync = await app.inject({ method: 'POST', url: '/api/companion-4k/sync', payload: {} });
    assert.equal(c4kSync.statusCode, 200);
    assert.equal(c4kSync.json().added.length, 1);
    assert.equal(c4kSync.json().added[0].workId, m4k!.id);

    // Verify prune removes companion target from work.metadata->versions
    const pruneRes = await app.inject({ method: 'POST', url: `/api/companion-4k/works/${m4k!.id}/prune`, payload: {} });
    assert.equal(pruneRes.statusCode, 200);
    const afterOverview = await app.inject({ url: '/api/companion-4k/overview' });
    assert.equal(afterOverview.json().summary.withCompanion, 0);

    // 3. Rich Weekly Household Newsletter & Digest Studio
    const prevAll = await app.inject({ url: '/api/newsletter/preview' });
    assert.equal(prevAll.statusCode, 200);
    assert.equal(prevAll.json().movies.length, 2);
    assert.ok(prevAll.json().html.includes('Dune: Part Two'));
    assert.ok(prevAll.json().html.includes('Alien'));

    const prevKid = await app.inject({ url: '/api/newsletter/preview?ratingCap=PG-13' });
    assert.equal(prevKid.statusCode, 200);
    assert.equal(prevKid.json().movies.length, 1);
    assert.ok(!prevKid.json().html.includes('Alien'), 'R-rated title filtered out of PG-13 newsletter preview');

    await db.query(
      `insert into notification_channel (name, kind, config, event_types, enabled)
       values ('Household Webhook', 'webhook', '{"type":"webhook","url":"http://hook.test/digest"}', array['media.digest'], true)`,
    );
    const sendRes = await app.inject({ method: 'POST', url: '/api/newsletter/send', payload: { force: true } });
    assert.equal(sendRes.statusCode, 200);
    assert.equal(sendRes.json().sent, 1);
    assert.equal(webhookPayloads.length, 1);

    // 4. Actionable Media Issue Auto-Fix Studio
    const { rows: [iss] } = await db.query<{ id: string }>(
      `insert into issue (work_id, file_id, kind, message) values ($1, $2, 'audio', 'No sound on Apple TV') returning id`,
      [m4k!.id, f4k!.id],
    );
    const remList = await app.inject({ url: `/api/issues/${iss!.id}/remediations` });
    assert.equal(remList.statusCode, 200);
    assert.equal(remList.json().fixes[0].action, 'optimize-direct-play');

    const chkRes = await app.inject({
      method: 'POST',
      url: `/api/issues/${iss!.id}/remediate`,
      payload: { action: 'check-integrity' },
    });
    assert.equal(chkRes.statusCode, 200);
    assert.equal(chkRes.json().resolved, false);

    // Queue replacement (keeps issue open until fresh import arrives), then simulate import auto-resolve
    const repRes = await app.inject({
      method: 'POST',
      url: `/api/issues/${iss!.id}/remediate`,
      payload: { action: 'replace-release' },
    });
    assert.equal(repRes.statusCode, 200);
    assert.equal(repRes.json().resolved, false);

    const autoResolved = await autoResolveIssuesOnImport(db, m4k!.id, stubFetch);
    assert.equal(autoResolved, 1);
    const { rows: [issAfter] } = await db.query<{ status: string }>(`select status from issue where id = $1`, [iss!.id]);
    assert.equal(issAfter!.status, 'resolved');

    // 5. Prowlarr Live Auto-Sync, Aggregator Presets & Multi-Indexer Diagnostic Search
    const presetsRes = await app.inject({ url: '/api/indexers/presets' });
    assert.equal(presetsRes.statusCode, 200);
    assert.equal(presetsRes.json().source, 'aggregator');
    assert.equal(presetsRes.json().presets[0].id, 'nzbgeek');

    const installPreset = await app.inject({
      method: 'POST',
      url: '/api/indexers/presets/nzbgeek/install',
      payload: { apiKey: 'geek-secret-123' },
    });
    assert.equal(installPreset.statusCode, 201);
    assert.equal(installPreset.json().options.dailyApiLimit, 2000);

    await app.inject({
      method: 'PUT',
      url: '/api/indexers/prowlarr/sync',
      payload: { enabled: true, url: 'http://prowlarr.test:9696', apiKey: 'prowlarr-key', intervalHours: 6, removeMissing: true },
    });
    const sync1 = await app.inject({ method: 'POST', url: '/api/indexers/prowlarr/sync/run', payload: {} });
    assert.equal(sync1.statusCode, 200);
    assert.equal(sync1.json().added, 2);

    // Second Prowlarr sync renames Tracker One and disables removed Usenet One
    const sync2 = await app.inject({ method: 'POST', url: '/api/indexers/prowlarr/sync/run', payload: {} });
    assert.equal(sync2.statusCode, 200);
    assert.equal(sync2.json().updated, 1);
    assert.equal(sync2.json().disabled, 1);

    // Multi-indexer diagnostic search queries active Prowlarr indexer & scores against 1080p target
    const { rows: [prowlarrIdx] } = await db.query<{ id: string }>(`select id from indexer where name = 'Tracker One Renamed'`);
    const diagRes = await app.inject({
      method: 'POST',
      url: '/api/indexers/test-search',
      payload: { query: 'Dune Part Two 2024', kind: 'movie', targetId: t1080!.id, indexerIds: [prowlarrIdx!.id] },
    });
    assert.equal(diagRes.statusCode, 200);
    assert.equal(diagRes.json().queriedCount, 1);
    assert.equal(diagRes.json().totalHits, 1);
    assert.equal(diagRes.json().totalAccepted, 1);
  } finally {
    await app.close();
  }
});
