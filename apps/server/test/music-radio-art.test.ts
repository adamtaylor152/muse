import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { fetchPinnedRadioArt, sniffRadioArtMime } from '../src/music-radio.ts';

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_BYTES = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const AVIF_BYTES = Buffer.from('\x00\x00\x00\x1cftypavif\x00\x00\x00\x00', 'latin1');
const ICO_BYTES = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10]);
const BMP_BYTES = Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00]);

const stubDb = {
  query: async (sql: string) => (
    /count\(\*\)/i.test(sql)
      ? { rows: [{ n: 0 }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
  ),
} as unknown as pg.Pool;

test('sniffRadioArtMime identifies supported binary raster formats and rejects HTML/SVG/text', () => {
  assert.equal(sniffRadioArtMime(PNG_BYTES), 'image/png');
  assert.equal(sniffRadioArtMime(JPEG_BYTES), 'image/jpeg');
  assert.equal(sniffRadioArtMime(WEBP_BYTES), 'image/webp');
  assert.equal(sniffRadioArtMime(GIF_BYTES), 'image/gif');
  assert.equal(sniffRadioArtMime(AVIF_BYTES), 'image/avif');
  assert.equal(sniffRadioArtMime(ICO_BYTES), 'image/x-icon');
  assert.equal(sniffRadioArtMime(BMP_BYTES), 'image/bmp');

  assert.equal(sniffRadioArtMime(Buffer.from('<html><body>404</body></html>')), null);
  assert.equal(sniffRadioArtMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), null);
  assert.equal(sniffRadioArtMime(Buffer.alloc(0)), null);
});

test('GET /api/music/radio/art proxies, sniffs, sandboxes, deduplicates, and caches valid station artwork', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'muse-radio-art-'));
  const hits: string[] = [];
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();

  const mockFetch: typeof fetch = (async (input) => {
    const u = String(input);
    hits.push(u);
    if (u === 'https://93.184.216.34/logo.png') {
      if (hits.length === 1) {
        started.resolve();
        await gate.promise;
      }
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    if (u === 'http://93.184.216.34/favicon.ico') {
      return new Response(ICO_BYTES, { status: 200, headers: { 'content-type': 'image/vnd.microsoft.icon' } });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({ db: stubDb, fetch: mockFetch, images: cacheDir });
  try {
    await app.ready();
    // Concurrent requests for the same URL share one upstream fetch
    const p1 = app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent('https://93.184.216.34/logo.png')}` });
    const p2 = app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent('https://93.184.216.34/logo.png')}` });
    await started.promise;
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(r1.headers['content-type'], 'image/png');
    assert.equal(r1.headers['x-content-type-options'], 'nosniff');
    assert.equal(r1.headers['content-security-policy'], "sandbox; default-src 'none'");
    assert.deepEqual(r1.rawPayload, PNG_BYTES);
    assert.equal(hits.length, 1, 'concurrent requests should deduplicate upstream fetch');

    // Subsequent request should be served from disk cache
    const r3 = await app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent('https://93.184.216.34/logo.png')}` });
    assert.equal(r3.statusCode, 200);
    assert.deepEqual(r3.rawPayload, PNG_BYTES);
    assert.equal(hits.length, 1, 'disk cache hit should avoid re-fetching upstream');

    // HTTP-only station .ico favicons are also supported cleanly
    const ico = await app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent('http://93.184.216.34/favicon.ico')}` });
    assert.equal(ico.statusCode, 200);
    assert.equal(ico.headers['content-type'], 'image/x-icon');
    assert.deepEqual(ico.rawPayload, ICO_BYTES);
  } finally {
    await app.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('GET /api/music/radio/art blocks SSRF targets (loopback, private LAN, cloud metadata, and redirects to private IPs)', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'muse-radio-ssrf-'));
  const hits: string[] = [];

  const mockFetch: typeof fetch = (async (input) => {
    const u = String(input);
    hits.push(u);
    if (u === 'https://93.184.216.34/redirect-private') {
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:4000/secret.png' } });
    }
    return new Response(PNG_BYTES, { status: 200 });
  }) as typeof fetch;

  const app = buildApp({ db: stubDb, fetch: mockFetch, images: cacheDir });
  try {
    for (const blocked of [
      'http://127.0.0.1/logo.png',
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.1.10/logo.png',
      'http://localhost:4000/logo.png',
      'https://user:pass@93.184.216.34/logo.png',
      'file:///etc/passwd',
    ]) {
      const res = await app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent(blocked)}` });
      assert.equal(res.statusCode, 400, `expected 400 for blocked URL ${blocked}, got ${res.statusCode}`);
    }
    assert.equal(hits.length, 0, 'blocked destinations must never invoke fetch');

    const redir = await app.inject({
      method: 'GET',
      url: `/api/music/radio/art?url=${encodeURIComponent('https://93.184.216.34/redirect-private')}`,
    });
    assert.equal(redir.statusCode, 400, 'redirect to loopback IP must be rejected with 400');
    assert.deepEqual(hits, ['https://93.184.216.34/redirect-private']);
  } finally {
    await app.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('GET /api/music/radio/art negative-caches 404/non-image/oversized responses and retries transient 502s', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'muse-radio-errors-'));
  let flakyCount = 0;
  let htmlCount = 0;
  let oversizedCount = 0;

  const mockFetch: typeof fetch = (async (input) => {
    const u = String(input);
    if (u === 'https://93.184.216.34/html.png') {
      htmlCount += 1;
      return new Response('<html>not an image</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u === 'https://93.184.216.34/huge.png') {
      oversizedCount += 1;
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-length': String(10 * 1024 * 1024) } });
    }
    if (u === 'https://93.184.216.34/flaky.png') {
      flakyCount += 1;
      if (flakyCount === 1) return new Response('unavailable', { status: 503 });
      return new Response(PNG_BYTES, { status: 200 });
    }
    return new Response('missing', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({ db: stubDb, fetch: mockFetch, images: cacheDir });
  try {
    const h1 = await app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent('https://93.184.216.34/html.png')}` });
    const h2 = await app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent('https://93.184.216.34/html.png')}` });
    assert.equal(h1.statusCode, 404);
    assert.equal(h2.statusCode, 404);
    assert.equal(htmlCount, 1, 'non-image responses should be negative-cached');

    const huge = await app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent('https://93.184.216.34/huge.png')}` });
    assert.equal(huge.statusCode, 404);
    assert.equal(oversizedCount, 1);

    const f1 = await app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent('https://93.184.216.34/flaky.png')}` });
    assert.equal(f1.statusCode, 502);
    assert.equal(f1.headers['cache-control'], 'no-store');
    const f2 = await app.inject({ method: 'GET', url: `/api/music/radio/art?url=${encodeURIComponent('https://93.184.216.34/flaky.png')}` });
    assert.equal(f2.statusCode, 200);
    assert.equal(flakyCount, 2, 'transient 502 must not be negative-cached');
  } finally {
    await app.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('GET /api/music/radio/art/:id serves saved station favicon and enforces 404 when missing', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'muse-radio-saved-art-'));
  const stationId = '11111111-1111-4111-8111-111111111111';
  const noArtId = '22222222-2222-4222-8222-222222222222';

  const db = {
    query: async (sql: string, params?: unknown[]) => {
      if (/count\(\*\)/i.test(sql)) return { rows: [{ n: 0 }], rowCount: 1 };
      if (/from music_radio_station where id = \$1/i.test(sql)) {
        if (params?.[0] === stationId) {
          return { rows: [{ id: stationId, user_id: 'local', favicon: 'https://93.184.216.34/saved.png' }], rowCount: 1 };
        }
        if (params?.[0] === noArtId) {
          return { rows: [{ id: noArtId, user_id: 'local', favicon: null }], rowCount: 1 };
        }
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as pg.Pool;

  const mockFetch: typeof fetch = (async (input) => {
    if (String(input) === 'https://93.184.216.34/saved.png') {
      return new Response(PNG_BYTES, { status: 200 });
    }
    return new Response('missing', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({ db, fetch: mockFetch, images: cacheDir });
  try {
    const ok = await app.inject({ method: 'GET', url: `/api/music/radio/art/${stationId}` });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['content-type'], 'image/png');
    assert.deepEqual(ok.rawPayload, PNG_BYTES);

    const noArt = await app.inject({ method: 'GET', url: `/api/music/radio/art/${noArtId}` });
    assert.equal(noArt.statusCode, 404);

    const missing = await app.inject({ method: 'GET', url: '/api/music/radio/art/33333333-3333-4333-8333-333333333333' });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test('fetchPinnedRadioArt uses validated IP connections across redirects and enforces total body-read deadline', async () => {
  const stalledSockets = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect-ok') {
      res.writeHead(302, { location: '/logo.png' });
      res.end();
      return;
    }
    if (req.url === '/redirect-blocked') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (req.url === '/logo.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_BYTES);
      return;
    }
    if (req.url === '/stalled.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write(PNG_BYTES.subarray(0, 4));
      stalledSockets.add(res);
      res.on('close', () => stalledSockets.delete(res));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const ok = await fetchPinnedRadioArt(`${base}/redirect-ok`, {
      allowLoopback: true,
      maxBytes: 1024 * 1024,
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(ok.kind, 'ok');
    assert.deepEqual(ok.body, PNG_BYTES);

    await assert.rejects(
      () => fetchPinnedRadioArt(`${base}/redirect-blocked`, {
        allowLoopback: true,
        maxBytes: 1024 * 1024,
        signal: AbortSignal.timeout(3000),
      }),
      /Blocked speaker destination IP/,
    );

    await assert.rejects(
      () => fetchPinnedRadioArt(`${base}/stalled.png`, {
        allowLoopback: true,
        maxBytes: 1024 * 1024,
        signal: AbortSignal.timeout(80),
      }),
    );
  } finally {
    for (const res of stalledSockets) res.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
