import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { proxyHttpFetch, unwrapFlareSolverrBody, wrapIndexerFetch } from '../src/acquire.ts';
import { hasUrlCredentials, normalizeSettingsUrlSecrets, openFields, redactUrlCredentials, sealFields } from '../src/secrets.ts';
import { unpackDownloadArchives } from '../src/unpack.ts';

test('C1: wrapIndexerFetch normalizes /v1, unwraps Chromium HTML-wrapped XML, caches cf_clearance cookies, and catches solver errors', async () => {
  const calls: { url: string; method: string; cookie: string | null; ua: string | null }[] = [];
  let solverHits = 0;

  const stubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const hdrs = new Headers(init?.headers);
    calls.push({ url, method, cookie: hdrs.get('cookie'), ua: hdrs.get('user-agent') });

    if (url === 'http://flaresolverr:8191/v1') {
      solverHits++;
      return new Response(JSON.stringify({
        status: 'ok',
        solution: {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
          response: '<html><body><pre>&lt;?xml version="1.0"?&gt;&lt;rss version="2.0"&gt;&lt;channel/&gt;&lt;/rss&gt;</pre></body></html>',
          cookies: [{ name: 'cf_clearance', value: 'clear-token-1' }],
          userAgent: 'Mozilla/5.0 SolvedUA',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (hdrs.get('cookie')?.includes('cf_clearance=clear-token-1')) {
      return new Response('<?xml version="1.0"?><rss version="2.0"><channel/></rss>', { status: 200 });
    }
    return new Response('<html><title>Just a moment...</title></html>', {
      status: 403,
      headers: { 'cf-mitigated': 'challenge' },
    });
  }) as typeof fetch;

  const wrapped = wrapIndexerFetch(stubFetch, { flaresolverrUrl: 'http://flaresolverr:8191' });

  // First call hits CF 403 -> solves via normalized /v1 -> unwraps <pre> XML and forces XML content-type
  const r1 = await wrapped('https://cf-indexer.example/api?t=caps');
  assert.equal(r1.status, 200);
  assert.match(r1.headers.get('content-type') ?? '', /application\/xml/i);
  const xml1 = await r1.text();
  assert.ok(xml1.startsWith('<?xml version="1.0"?><rss'));
  assert.equal(solverHits, 1);

  // Second call reuses cached cf_clearance cookie & user-agent without invoking FlareSolverr again
  const r2 = await wrapped('https://cf-indexer.example/api?t=search&q=demo');
  assert.equal(r2.status, 200);
  assert.equal(solverHits, 1);
  assert.equal(calls.at(-1)?.cookie, 'cf_clearance=clear-token-1');
  assert.equal(calls.at(-1)?.ua, 'Mozilla/5.0 SolvedUA');

  // Solver transport failure falls back cleanly to original response instead of throwing unhandled error
  const brokenWrapped = wrapIndexerFetch((async (input: string | URL | Request) => {
    if (String(input).includes('flaresolverr')) throw new Error('ECONNREFUSED');
    return new Response('Just a moment', { status: 503, headers: { 'cf-mitigated': 'challenge' } });
  }) as typeof fetch, { flaresolverrUrl: 'http://flaresolverr:8191/v1' });
  const fallbackRes = await brokenWrapped('https://broken-cf.example/api?t=caps');
  assert.equal(fallbackRes.status, 503);

  // Direct unwrap helper handles #webkit-xml-viewer-source-xml even when CDATA contains </div>
  assert.equal(
    unwrapFlareSolverrBody('<div id="webkit-xml-viewer-source-xml"><rss><channel><item><description><![CDATA[<div>hello</div>]]></description></item></channel></rss></div>'),
    '<rss><channel><item><description><![CDATA[<div>hello</div>]]></description></item></channel></rss>',
  );

  // Binary .torrent fetch (`redirect: 'manual'`) replays directFetch with solved cookies instead of corrupting binary bytes
  const rawTorrent = new Uint8Array([0x64, 0x34, 0xff, 0x00, 0xfe, 0x65]);
  let binaryCalls = 0;
  const binWrapped = wrapIndexerFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('flaresolverr')) {
      return new Response(JSON.stringify({
        status: 'ok',
        solution: { status: 200, response: 'corrupted-utf8', cookies: [{ name: 'cf_clearance', value: 'bin-tok' }], userAgent: 'BinUA' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    binaryCalls++;
    const cookie = new Headers(init?.headers).get('cookie') ?? '';
    if (cookie.includes('cf_clearance=bin-tok')) {
      return new Response(rawTorrent, { status: 200, headers: { 'content-type': 'application/x-bittorrent' } });
    }
    return new Response('Just a moment', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
  }) as typeof fetch, { flaresolverrUrl: 'http://flaresolverr:8191/v1' });
  const binRes = await binWrapped('https://bin-cf.example/dl/1.torrent', { redirect: 'manual' });
  assert.equal(binRes.status, 200);
  assert.deepEqual(new Uint8Array(await binRes.arrayBuffer()), rawTorrent);
  assert.equal(binaryCalls, 2);
});

test('C3: URL credentials in settings and options are normalized, sealed in Postgres, and redacted on API output', () => {
  assert.equal(hasUrlCredentials('http://user:pass@proxy.local:8080'), true);
  assert.equal(hasUrlCredentials('https://indexer.example/api?apikey=secret123'), true);
  assert.equal(hasUrlCredentials('https://indexer.example/api'), false);

  assert.equal(redactUrlCredentials('http://user:s3cr3t@proxy.local:8080'), 'http://user:***@proxy.local:8080/');
  assert.equal(redactUrlCredentials('https://indexer.example/api?apikey=abc&t=caps'), 'https://indexer.example/api?apikey=***&t=caps');

  const norm = normalizeSettingsUrlSecrets({ url: 'https://indexer.example/api?APIKEY=mykey&foo=1' });
  assert.equal(norm.apiKey, 'mykey');
  assert.equal(norm.url, 'https://indexer.example/api?foo=1');

  const sealedOpts = sealFields({
    proxyUrl: 'http://alice:pw@proxy:8080',
    flaresolverrUrl: 'http://flaresolverr:8191/v1',
    secretConfig: { url: 'http://plain-under-secret.local' },
    minimumSeeders: 2,
  });
  assert.ok(String(sealedOpts.proxyUrl).startsWith('v1:'));
  assert.equal(sealedOpts.flaresolverrUrl, 'http://flaresolverr:8191/v1', 'non-credentialed URL stays plain');
  assert.ok(String((sealedOpts.secretConfig as { url: string }).url).startsWith('v1:'), 'url nested under SECRET_KEYS parent is still sealed');
  const opened = openFields(sealedOpts) as Record<string, unknown>;
  assert.equal(opened.proxyUrl, 'http://alice:pw@proxy:8080');
  assert.equal((opened.secretConfig as { url: string }).url, 'http://plain-under-secret.local');
});

test('proxyHttpFetch handles HTTP proxying, 302 redirects, 204 null-body status, and response size cap safely', async () => {
  const seenProxyAuth: string[] = [];
  const proxyServer = http.createServer((req, res) => {
    seenProxyAuth.push(String(req.headers['proxy-authorization'] ?? ''));
    const u = new URL(req.url!);
    if (u.pathname === '/redir') {
      res.writeHead(302, { location: 'http://target.local/final' });
      res.end();
      return;
    }
    if (u.pathname === '/final') {
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end('<rss/>');
      return;
    }
    if (u.pathname === '/empty') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (u.pathname === '/huge') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.alloc(4096, 0x41));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', r));
  const { port } = proxyServer.address() as { port: number };
  const proxyUrl = `http://bob:pw123@127.0.0.1:${port}`;
  try {
    const rRedir = await proxyHttpFetch(proxyUrl, 'http://target.local/redir');
    assert.equal(rRedir.status, 200);
    assert.equal(await rRedir.text(), '<rss/>');
    assert.ok(seenProxyAuth[0]?.startsWith('Basic '));

    const rEmpty = await proxyHttpFetch(proxyUrl, 'http://target.local/empty');
    assert.equal(rEmpty.status, 204);
    assert.equal(await rEmpty.text(), '');

    await assert.rejects(
      () => proxyHttpFetch(proxyUrl, 'http://target.local/huge', undefined, 1024),
      /exceeds maximum size/,
    );
  } finally {
    await new Promise<void>((r) => proxyServer.close(() => r()));
  }
});

/** Builds a minimal stored (method 0) ZIP archive buffer for testing built-in unpacker safety. */
function makeStoredZip(entries: { name: string; data: Buffer; declaredSize?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data) >>> 0;
    const declared = e.declaredSize ?? e.data.length;
    const local = Buffer.alloc(30 + nameBuf.length + e.data.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    e.data.copy(local, 30 + nameBuf.length);
    locals.push(local);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(e.data.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test('unpackDownloadArchives uses built-in ZIP guard first, skips "." / zip-slip, and rejects corrupt/oversized archives', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-unpack-test-'));
  try {
    // Valid archive with a safe file + "." entry + "../escape.txt" traversal entry
    const goodZip = makeStoredZip([
      { name: '.', data: Buffer.from('bad') },
      { name: '../escape.txt', data: Buffer.from('escape') },
      { name: 'nested/movie.mkv', data: Buffer.from('video-bytes') },
    ]);
    await writeFile(join(dir, 'release.zip'), goodZip);
    const res = await unpackDownloadArchives(dir);
    assert.ok(res);
    try {
      const content = await readFile(join(res.stagingDir, '0', 'nested', 'movie.mkv'), 'utf8');
      assert.equal(content, 'video-bytes');
    } finally {
      await res.cleanup();
    }

    // Archive declaring > 1 GB cumulative uncompressed size is rejected and NOT handed to external unzip
    const bombDir = await mkdtemp(join(tmpdir(), 'muse-unpack-bomb-'));
    try {
      const bombZip = makeStoredZip([
        { name: 'a.bin', data: Buffer.from('x'), declaredSize: 200 * 1024 * 1024 },
        { name: 'b.bin', data: Buffer.from('x'), declaredSize: 200 * 1024 * 1024 },
        { name: 'c.bin', data: Buffer.from('x'), declaredSize: 200 * 1024 * 1024 },
        { name: 'd.bin', data: Buffer.from('x'), declaredSize: 200 * 1024 * 1024 },
        { name: 'e.bin', data: Buffer.from('x'), declaredSize: 200 * 1024 * 1024 },
        { name: 'f.bin', data: Buffer.from('x'), declaredSize: 200 * 1024 * 1024 },
      ]);
      await writeFile(join(bombDir, 'bomb.zip'), bombZip);
      await assert.rejects(
        () => unpackDownloadArchives(bombDir),
        (err: Error & { code?: string }) => err.code === 'ARCHIVE_CORRUPT',
      );
    } finally {
      await rm(bombDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
