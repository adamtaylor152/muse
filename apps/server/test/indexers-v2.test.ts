import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IndexerError, isLiveFetch, markLiveFetch, NewznabIndexer, type IndexerRelease } from '@muse/acquire';
import { activeIndexers, addToBlocklist, findReleases, grab, resolveIndexerCategories, wrapIndexerFetch, type IntegrationRow } from '../src/acquire.ts';
import { buildApp } from '../src/app.ts';
import { listIndexerHealth, recordIndexerOutcome } from '../src/indexer-health.ts';
import { syncProwlarrIndexers } from '../src/indexer-ops.ts';
import { setSetting } from '../src/jobs.ts';
import { sealFields } from '../src/secrets.ts';
import { coreHandlers } from '../src/worker.ts';
import { skip, testDb } from './db.ts';

const CAPS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <server title="TestNab" version="1.0"/>
  <limits max="100" default="50"/>
  <searching>
    <search available="yes" supportedParams="q"/>
    <tv-search available="yes" supportedParams="q,tvdbid,tmdbid,imdbid,season,ep"/>
    <movie-search available="yes" supportedParams="q,tmdbid,imdbid"/>
  </searching>
  <categories>
    <category id="2000" name="Movies"/>
    <category id="5000" name="TV"/>
  </categories>
</caps>`;

const EMPTY_RSS = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel></channel></rss>`;

test('NewznabIndexer sends single best ID and falls back to text q when ID search returns empty', async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = (async (input) => {
    const u = new URL(String(input));
    seenUrls.push(u.toString());
    if (u.searchParams.get('t') === 'caps') {
      return new Response(CAPS_XML, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (u.searchParams.get('tvdbid')) {
      return new Response(EMPTY_RSS, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item>
      <title>Severance.S02E06.1080p.WEB-DL.DDP5.1-ZQb</title>
      <guid>guid-fallback-1</guid>
      <link>https://idx.example/dl/1</link>
      <torznab:attr name="size" value="2200000000"/>
      <torznab:attr name="seeders" value="42"/>
    </item></channel></rss>`;
    return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
  }) as typeof fetch;

  const idx = new NewznabIndexer({ url: 'https://idx.example', apiKey: 'key1', kind: 'torznab', fetch: fakeFetch });
  const hits = await idx.search({
    type: 'tvsearch',
    q: 'Severance',
    tvdbId: 371980,
    tmdbId: 95396,
    imdbId: 'tt11280740',
    season: 2,
    episode: 6,
  });

  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.guid, 'guid-fallback-1');
  assert.equal(seenUrls.length, 3, 'caps + ID search + text fallback');
  const idSearch = new URL(seenUrls[1]!);
  assert.equal(idSearch.searchParams.get('tvdbid'), '371980');
  assert.equal(idSearch.searchParams.get('tmdbid'), null, 'must not AND multiple external IDs simultaneously');
  assert.equal(idSearch.searchParams.get('imdbid'), null, 'must not AND multiple external IDs simultaneously');
  const fallbackSearch = new URL(seenUrls[2]!);
  assert.equal(fallbackSearch.searchParams.get('q'), 'Severance');
  assert.equal(fallbackSearch.searchParams.get('season'), '2');
  assert.equal(fallbackSearch.searchParams.get('ep'), '6');
  assert.equal(fallbackSearch.searchParams.get('tvdbid'), null);
});

test('NewznabIndexer parses HTTP 429 Retry-After header and markLiveFetch preserves live transport detection', async () => {
  const fakeFetch: typeof fetch = (async () =>
    new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '180' } })) as typeof fetch;
  const idx = new NewznabIndexer({ url: 'https://idx.example', apiKey: 'k', kind: 'newznab', fetch: fakeFetch });
  await assert.rejects(
    () => idx.caps(true),
    (err: unknown) => err instanceof IndexerError && err.kind === 'rate-limit' && err.retryAfterSeconds === 180,
  );

  const liveBase = markLiveFetch((async () => new Response('ok')) as typeof fetch);
  assert.equal(isLiveFetch(liveBase), true);
  const wrapped = wrapIndexerFetch(liveBase, { flaresolverrUrl: 'http://flaresolverr:8191/v1' });
  assert.equal(isLiveFetch(wrapped), true);
});

test('unified cooldowns honor Retry-After, skip param errors, and persist caps across searches', { skip }, async () => {
  const t = await testDb('indexers_v2_cooldowns_caps');
  try {
    const { rows: [ix] } = await t.db.query<{ id: string }>(
      `insert into indexer (name, implementation, settings, options, enabled)
       values ('CachedIdx', 'torznab', $1, '{}', true) returning id`,
      [JSON.stringify({ url: 'https://cached.example', apiKey: 'abc' })],
    );

    // 1. Param error (200-203) must NOT put indexer into cooldown.
    await recordIndexerOutcome(t.db, ix!.id, {
      ok: false,
      latencyMs: 50,
      error: 'Unsupported parameter',
      errorKind: 'param',
      countRequest: true,
    });
    let health = await listIndexerHealth(t.db);
    assert.equal(health[0]?.status, 'healthy');
    assert.equal(health[0]?.cooldownUntil, null);

    // 2. HTTP 429 Retry-After sets BOTH indexer_health.cooldown_until AND indexer.disabled_until / retry_after_until.
    await recordIndexerOutcome(t.db, ix!.id, {
      ok: false,
      latencyMs: 80,
      error: 'Rate limit reached (HTTP 429)',
      errorKind: 'rate-limit',
      retryAfterSeconds: 300,
      countRequest: true,
    });
    health = await listIndexerHealth(t.db);
    assert.equal(health[0]?.status, 'cooldown');
    const { rows: [ixRow] } = await t.db.query<{ disabled_until: Date | null; retry_after_until: Date | null }>(
      `select disabled_until, retry_after_until from indexer where id = $1`,
      [ix!.id],
    );
    assert.ok(ixRow?.disabled_until && ixRow.disabled_until.getTime() > Date.now() + 200_000);
    assert.ok(ixRow?.retry_after_until && ixRow.retry_after_until.getTime() > Date.now() + 200_000);

    // Clear cooldown and verify persistent DB caps cache skips `t=caps` on second search.
    await recordIndexerOutcome(t.db, ix!.id, { ok: true, latencyMs: 25 });
    const { rows: [movie] } = await t.db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at) values ('movie', 'Arrival', 2016, true, now()) returning id`,
    );
    let capsCalls = 0;
    const mockFetch: typeof fetch = (async (input) => {
      const u = new URL(String(input));
      if (u.searchParams.get('t') === 'caps') {
        capsCalls++;
        return new Response(CAPS_XML, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      return new Response(EMPTY_RSS, { status: 200, headers: { 'content-type': 'application/xml' } });
    }) as typeof fetch;

    await findReleases(t.db, movie!.id, undefined, mockFetch, null, 'interactive');
    await findReleases(t.db, movie!.id, undefined, mockFetch, null, 'interactive');
    assert.equal(capsCalls, 1, 'second search must reuse cached DB caps instead of calling t=caps again');
  } finally {
    await t.drop();
  }
});

test('post-score deduplication keeps best copy with alternates and multi-key blocklist matches hash/guid/normTitle', { skip }, async () => {
  const t = await testDb('indexers_v2_dedupe_blocklist');
  try {
    const { rows: [movie] } = await t.db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at) values ('movie', 'Dune Part Two', 2024, true, now()) returning id`,
    );

    // Blocklist one bad release by infoHash + normalized title.
    await addToBlocklist(t.db, {
      workId: movie!.id,
      title: 'Dune.Part.Two.2024.1080p.WEB-DL-BADGRP',
      guid: 'bad-guid-1',
      infoHash: 'deadbeef00001111222233334444555566667777',
      reason: 'Corrupt archive',
      reasonCode: 'corrupt',
    });

    const raw: IndexerRelease[] = [
      // Duplicate pair sharing same infoHash: low-seeder copy comes FIRST, high-seeder copy comes SECOND.
      {
        guid: 'g-low',
        title: 'Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1-ZQFA',
        downloadUrl: 'https://idx-a.example/dl/1',
        protocol: 'torrent',
        categories: [2000],
        indexer: 'IdxA',
        infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        sizeBytes: 8_000_000_000,
        seeders: 2,
      },
      {
        guid: 'g-high',
        title: 'Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1-ZQFA',
        downloadUrl: 'https://idx-b.example/dl/2',
        protocol: 'torrent',
        categories: [2000],
        indexer: 'IdxB',
        infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        sizeBytes: 8_000_000_000,
        seeders: 120,
      },
      // Re-posted bad release with different title punctuation but SAME infoHash!
      {
        guid: 'different-guid',
        title: 'Dune Part Two 2024 1080p WEB-DL BADGRP',
        downloadUrl: 'https://idx-c.example/dl/3',
        protocol: 'torrent',
        categories: [2000],
        indexer: 'IdxC',
        infoHash: 'DEADBEEF00001111222233334444555566667777',
        sizeBytes: 6_000_000_000,
        seeders: 50,
      },
    ];

    // Automatic mode skips blocklisted release completely and keeps higher-seeded duplicate with alternates.
    const autoRes = await findReleases(t.db, movie!.id, undefined, undefined, null, 'automatic', { raw });
    assert.equal(autoRes.decisions.length, 1);
    assert.equal(autoRes.decisions[0]?.release.indexer, 'IdxB', 'post-score dedupe must keep the higher-seeded/ranked copy');
    assert.equal(autoRes.decisions[0]?.alternates?.length, 1);
    assert.equal(autoRes.decisions[0]?.alternates?.[0]?.indexer, 'IdxA');

    // Interactive mode shows the blocklisted release with `blocklisted: true` and `accepted: false`.
    const interRes = await findReleases(t.db, movie!.id, undefined, undefined, null, 'interactive', { raw });
    const blocked = interRes.decisions.find((d) => d.release.indexer === 'IdxC');
    assert.ok(blocked, 'interactive search must surface blocklisted releases instead of silently hiding them');
    assert.equal(blocked?.blocklisted, true);
    assert.equal(blocked?.accepted, false);
  } finally {
    await t.drop();
  }
});

test('parallel cursor RSS sync matches by external ID and advances rss_cursor_guid', { skip }, async () => {
  const t = await testDb('indexers_v2_rss_cursor');
  try {
    const { rows: [movie] } = await t.db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, status) values ('movie', 'Obscure Original Title', 2023, true, now(), 'active') returning id`,
    );
    await t.db.query(
      `insert into external_id (provider, namespace, value, work_id, status) values ('imdb', 'movie', 'tt9876543', $1, 'current')`,
      [movie!.id],
    );
    const { rows: [ix] } = await t.db.query<{ id: string }>(
      `insert into indexer (name, implementation, settings, options, enabled)
       values ('RssIdx', 'newznab', $1, '{}', true) returning id`,
      [JSON.stringify({ url: 'https://rss.example', apiKey: 'k' })],
    );

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/">
        <channel>
          <item>
            <title>Obscure.Original.Title.2023.1080p.WEB-DL.DDP5.1-ZQb</title>
            <guid>rss-newest-guid</guid>
            <pubDate>Mon, 14 Dec 2026 12:00:00 GMT</pubDate>
            <link>https://rss.example/nzb/1</link>
            <newznab:attr name="imdbid" value="9876543"/>
            <newznab:attr name="size" value="5000000000"/>
          </item>
        </channel>
      </rss>`;

    const mockFetch: typeof fetch = (async () =>
      new Response(rssXml, { status: 200, headers: { 'content-type': 'application/xml' } })) as typeof fetch;

    const handlers = coreHandlers(t.db, undefined, mockFetch);
    await handlers['rss-sync']!({ manual: true }, {} as never);

    const { rows: [after] } = await t.db.query<{ rss_cursor_guid: string | null }>(
      `select rss_cursor_guid from indexer where id = $1`,
      [ix!.id],
    );
    assert.equal(after?.rss_cursor_guid, 'rss-newest-guid', 'RSS sync must persist newest cursor GUID');
  } finally {
    await t.drop();
  }
});

test('grab does not burn daily grab quota on client.add failure, and Prowlarr sync preserves local overrides', { skip }, async () => {
  const t = await testDb('indexers_v2_grab_prowlarr');
  try {
    const { rows: [movie] } = await t.db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at) values ('movie', 'Quota Test', 2024, true, now()) returning id`,
    );
    const { rows: [ix] } = await t.db.query<{ id: string }>(
      `insert into indexer (name, implementation, settings, options, enabled)
       values ('QuotaIdx', 'newznab', $1, $2, true) returning id`,
      [
        JSON.stringify({ url: 'https://prowlarr.local/1', apiKey: 'oldkey' }),
        JSON.stringify({ dailyGrabLimit: 1, proxyUrl: 'http://proxy:8080', categories: [2000, 2040], managedBy: 'prowlarr' }),
      ],
    );
    await t.db.query(
      `insert into download_client (name, implementation, settings, options, enabled)
       values ('BrokenSAB', 'sabnzbd', $1, '{}', true)`,
      [JSON.stringify({ url: 'http://sab.invalid:8080', apiKey: 'sabkey' })],
    );

    const failingFetch: typeof fetch = (async () => new Response('Server error', { status: 500 })) as typeof fetch;
    await assert.rejects(() =>
      grab(t.db, movie!.id, [], {
        release: {
          guid: 'g1',
          title: 'Quota.Test.2024.1080p.WEB-DL-ZQb',
          downloadUrl: 'https://idx.example/nzb/1',
          protocol: 'usenet',
          categories: [2000],
          indexer: 'QuotaIdx',
          indexerId: ix!.id,
        },
      }, failingFetch),
    );
    const healthAfterFail = await listIndexerHealth(t.db);
    assert.equal(healthAfterFail[0]?.grabsToday, 0, 'failed client.add must NOT burn daily grab quota');

    // Prowlarr sync with uppercase URL & trailing slash must match existing row and preserve local proxyUrl & categories.
    await setSetting(t.db, 'prowlarr.sync', sealFields({ url: 'http://prowlarr:9696', apiKey: 'pkey', enabled: true }));
    const prowlarrFetch: typeof fetch = (async (input) => {
      const u = String(input);
      if (u.includes('/system/status')) return new Response(JSON.stringify({ version: '1.25.0' }), { status: 200 });
      if (u.includes('/health')) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes('/appprofile')) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes('/indexerstatus')) return new Response(JSON.stringify([]), { status: 200 });
      if (u.includes('/indexer')) {
        return new Response(JSON.stringify([{
          id: 1,
          name: 'QuotaIdx Renamed',
          enable: true,
          protocol: 'usenet',
          priority: 15,
          fields: [{ name: 'seedCriteria.seedRatio', value: 1.5 }],
        }]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    // Seed matching URL key (`http://prowlarr:9696/1/`) on existing row to test case/slash-insensitive match & override preservation.
    await t.db.query(`update indexer set settings = $2 where id = $1`, [
      ix!.id,
      JSON.stringify({ url: 'HTTP://PROWLARR:9696/1/', apiKey: 'oldkey' }),
    ]);
    const syncRes = await syncProwlarrIndexers(t.db, { force: true, fetch: prowlarrFetch });
    assert.equal(syncRes.added, 0, 'must match existing indexer case-insensitively without duplicating');
    assert.equal(syncRes.updated, 1);
    const { rows: [synced] } = await t.db.query<{ options: Record<string, unknown> }>(`select options from indexer where id = $1`, [ix!.id]);
    assert.equal(synced?.options?.proxyUrl, 'http://proxy:8080', 'must preserve local proxyUrl override');
    assert.deepEqual(synced?.options?.categories, [2000, 2040], 'must preserve local categories override');
  } finally {
    await t.drop();
  }
});

test('Prowlarr sync stores disabledTill and activeIndexers skips the indexer until it passes (MUSE-125)', { skip }, async () => {
  const t = await testDb('prowlarr_disabled_till');
  try {
    await setSetting(t.db, 'prowlarr.sync', sealFields({ url: 'http://prowlarr:9696', apiKey: 'pkey', enabled: true }));
    let status: unknown[] = [{ id: 9, indexerId: 1, disabledTill: new Date(Date.now() + 3_600_000).toISOString() }];
    const prowlarrFetch: typeof fetch = (async (input) => {
      const u = String(input);
      if (u.includes('/indexerstatus')) return new Response(JSON.stringify(status), { status: 200 });
      if (u.includes('/indexer')) return new Response(JSON.stringify([{ id: 1, name: 'Backoff', enable: true, protocol: 'torrent' }]), { status: 200 });
      return new Response(JSON.stringify(u.includes('/system/status') ? {} : []), { status: 200 });
    }) as typeof fetch;

    await syncProwlarrIndexers(t.db, { force: true, fetch: prowlarrFetch });
    assert.deepEqual((await activeIndexers(t.db, 'automatic')).map((i) => i.name), [], 'skipped while Prowlarr backs it off');

    status = [];
    await syncProwlarrIndexers(t.db, { force: true, fetch: prowlarrFetch });
    assert.deepEqual((await activeIndexers(t.db, 'automatic')).map((i) => i.name), ['Backoff'], 'back once the backoff clears');
  } finally {
    await t.drop();
  }
});

test('resolveIndexerCategories uses media-kind defaults (2000/5000/3000) when custom categories are blank (MUSE-139)', () => {
  const base = (over: Partial<IntegrationRow> = {}): IntegrationRow => ({
    id: '00000000-0000-0000-0000-000000000001',
    name: 'NZBexample',
    implementation: 'newznab',
    settings: { url: 'https://api.nzbexample.info', apiKey: 'k' },
    options: {},
    enabled: true,
    ...over,
  });

  // Newznab without cached caps still defaults to standard parent categories by media kind.
  assert.deepEqual(resolveIndexerCategories(base(), 'series'), [5000]);
  assert.deepEqual(resolveIndexerCategories(base(), 'movie'), [2000]);
  assert.deepEqual(resolveIndexerCategories(base(), 'album'), [3000]);
  assert.equal(resolveIndexerCategories(base(), null), undefined, 'RSS/unscoped searches stay broad');

  // With caps: matches parent category when present, or subcategories when only subcats exist (e.g. anime trackers).
  const animeCaps = {
    modes: {
      search: { available: true, supportedParams: ['q'] },
      tvsearch: { available: true, supportedParams: ['q', 'season', 'ep'] },
      movie: { available: false, supportedParams: [] },
      music: { available: false, supportedParams: [] },
    },
    categories: [{ id: 5070, name: 'TV/Anime', subcategories: [] }],
  };
  assert.deepEqual(resolveIndexerCategories(base({ implementation: 'torznab', caps: animeCaps }), 'series'), [5070]);
  assert.equal(resolveIndexerCategories(base({ implementation: 'torznab', caps: animeCaps }), 'movie'), undefined, 'do not force unsupported categories when caps list none in range');

  // Custom configured categories still win and scope to the active media range when applicable.
  assert.deepEqual(resolveIndexerCategories(base({ options: { categories: [2040, 5040, 5045] } }), 'series'), [5040, 5045]);
  assert.deepEqual(resolveIndexerCategories(base({ options: { categories: [2040, 5040] } }), null), [2040, 5040]);
});

test('POST /api/indexers/test-search sends default media-kind cat=5000 to Newznab TV searches (MUSE-139)', { skip }, async () => {
  const t = await testDb('indexers_v2_diag_cat');
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = (async (input) => {
    const u = new URL(String(input));
    seenUrls.push(u.toString());
    if (u.searchParams.get('t') === 'caps') {
      return new Response(CAPS_XML, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    return new Response(EMPTY_RSS, { status: 200, headers: { 'content-type': 'application/xml' } });
  }) as typeof fetch;
  const app = buildApp({ db: t.db, fetch: fakeFetch });
  try {
    await t.db.query(
      `insert into indexer (name, implementation, settings, options, enabled)
       values ('NZBexample', 'newznab', $1, '{}', true)`,
      [JSON.stringify({ url: 'https://api.nzbexample.info', apiKey: 'k' })],
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/indexers/test-search',
      payload: { query: 'Severance', kind: 'series' },
    });
    assert.equal(res.statusCode, 200);
    const searchUrl = seenUrls.map((u) => new URL(u)).find((u) => u.searchParams.get('t') === 'tvsearch');
    assert.ok(searchUrl, 'expected tvsearch request');
    assert.equal(searchUrl.searchParams.get('cat'), '5000', 'diagnostic TV search must send cat=5000');
  } finally {
    await app.close();
    await t.drop();
  }
});
