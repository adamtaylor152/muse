import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { aggregatorImageUrl, isAggregatorImageUrl } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';

const url = process.env.DATABASE_URL;
// Minimal valid 1x1 JPEG bytes for local proxy assertions.
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

test('isAggregatorImageUrl & aggregatorImageUrl allowlist and rewrite widths safely', () => {
  assert.equal(isAggregatorImageUrl('https://image.tmdb.org/t/p/w500/abc.jpg'), true);
  assert.equal(isAggregatorImageUrl('https://coverartarchive.org/release-group/abc/front-500'), true);
  assert.equal(isAggregatorImageUrl('https://assets.fanart.tv/fanart/movies/1/hdmovielogo/x.png'), true);
  assert.equal(isAggregatorImageUrl('https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/x.jpg'), true);
  // Private per-user hosts and arbitrary/non-HTTPS URLs must never redirect to the public CDN.
  assert.equal(isAggregatorImageUrl('https://plex.tv/users/123/avatar'), false);
  assert.equal(isAggregatorImageUrl('http://image.tmdb.org/t/p/w500/abc.jpg'), false);
  assert.equal(isAggregatorImageUrl('https://evil.example/x.jpg'), false);
  assert.equal(isAggregatorImageUrl('not-a-url'), false);

  assert.equal(
    aggregatorImageUrl('https://api.ajtaylor.net/', 'https://image.tmdb.org/t/p/original/poster.jpg', 342),
    'https://api.ajtaylor.net/v1/img?u=https%3A%2F%2Fimage.tmdb.org%2Ft%2Fp%2Fw342%2Fposter.jpg',
  );
  assert.equal(
    aggregatorImageUrl('https://api.ajtaylor.net', 'https://coverartarchive.org/release/abc/front-1200.jpg', 250),
    'https://api.ajtaylor.net/v1/img?u=https%3A%2F%2Fcoverartarchive.org%2Frelease%2Fabc%2Ffront-250.jpg',
  );
});

test('Direct edge image delivery toggles via /api/system/aggregator/settings, exposes imageCdn on /api/auth/status, and 302s eligible /api/img requests', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_cdn_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const cacheDir = mkdtempSync(join(tmpdir(), 'muse-cdn-img-'));
  let proxiedCalls = 0;

  const fakeFetch: typeof fetch = async (input) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (href.includes('/v1/quotas')) {
      return new Response(JSON.stringify({ day: '2026-12-10', buckets: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-muse-aggregator': '1' },
      });
    }
    if (href.includes('/v1/admin/stats')) {
      return new Response(JSON.stringify({ uptimeSec: 1, memoryMb: { rss: 1, heapUsed: 1 }, providers: {}, apiCache: [], artistArt: {}, images: { files: 0, bytes: 0 }, installs: { activeToday: 0, active7d: 0, flagged: 0, revoked: 0 }, jobs: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-muse-aggregator': '1' },
      });
    }
    proxiedCalls += 1;
    return new Response(TINY_JPEG, { status: 200, headers: { 'content-type': 'image/jpeg', 'x-muse-aggregator': '1' } });
  };

  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }
    const app = await buildApp({
      db,
      aggregator: 'https://api.ajtaylor.net',
      aggregatorToken: 'tok-test',
      images: cacheDir,
      fetch: fakeFetch,
    });

    // Disabled by default (unless MUSE_DIRECT_IMAGES=1).
    const status0 = (await app.inject({ method: 'GET', url: '/api/auth/status' })).json();
    assert.deepEqual(status0.imageCdn, { enabled: false, aggregatorUrl: null });

    // Enable direct edge image delivery.
    const put = await app.inject({
      method: 'PUT',
      url: '/api/system/aggregator/settings',
      payload: { directImages: true },
    });
    assert.equal(put.statusCode, 200);
    assert.deepEqual(put.json(), { ok: true, directImages: true, aggregatorUrl: 'https://api.ajtaylor.net' });

    // Auth status and aggregator telemetry both reflect enabled state.
    const status1 = (await app.inject({ method: 'GET', url: '/api/auth/status' })).json();
    assert.deepEqual(status1.imageCdn, { enabled: true, aggregatorUrl: 'https://api.ajtaylor.net' });
    const aggInfo = (await app.inject({ method: 'GET', url: '/api/system/aggregator' })).json();
    assert.equal(aggInfo.directImages, true);
    assert.equal(aggInfo.aggregatorUrl, 'https://api.ajtaylor.net');

    // Eligible TMDB artwork redirects 302 straight to the aggregator/R2 edge endpoint with width rewritten.
    const r302 = await app.inject({
      method: 'GET',
      url: '/api/img?u=' + encodeURIComponent('https://image.tmdb.org/t/p/original/abc.jpg') + '&w=342',
    });
    assert.equal(r302.statusCode, 302);
    assert.equal(
      r302.headers.location,
      'https://api.ajtaylor.net/v1/img?u=https%3A%2F%2Fimage.tmdb.org%2Ft%2Fp%2Fw342%2Fabc.jpg',
    );
    assert.equal(proxiedCalls, 0);

    // Explicit ?proxy=1 bypasses the redirect and serves locally cached bytes.
    const rProxy = await app.inject({
      method: 'GET',
      url: '/api/img?proxy=1&u=' + encodeURIComponent('https://image.tmdb.org/t/p/w500/abc.jpg'),
    });
    assert.equal(rProxy.statusCode, 200);
    assert.equal(proxiedCalls, 1);

    // Private plex.tv avatars never redirect to the public aggregator CDN.
    const rPlex = await app.inject({
      method: 'GET',
      url: '/api/img?u=' + encodeURIComponent('https://plex.tv/users/123/avatar'),
    });
    assert.equal(rPlex.statusCode, 200);
    assert.equal(proxiedCalls, 2);

    // Turning it back off restores local proxying immediately.
    const putOff = await app.inject({
      method: 'PUT',
      url: '/api/system/aggregator/settings',
      payload: { directImages: false },
    });
    assert.equal(putOff.statusCode, 200);
    const rLocal = await app.inject({
      method: 'GET',
      url: '/api/img?u=' + encodeURIComponent('https://coverartarchive.org/release-group/00000000-0000-0000-0000-000000000001/front-500'),
    });
    assert.equal(rLocal.statusCode, 200);
    assert.equal(proxiedCalls, 3);

    await app.close();
  } finally {
    await db.query(`drop schema if exists ${schema} cascade`);
    await db.end();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
