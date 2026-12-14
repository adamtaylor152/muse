import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGGREGATOR_HEADER, aggregator } from '../src/index.ts';

test('aggregator musicFetch never bypasses aggregator on 501/429/403/502/timeout by default, supports opt-in fallback, and never trips global TMDB breaker', async () => {
  const calls: string[] = [];
  let mode: '501' | '429' | '403' | '502' | 'ok' = '501';
  const aggFetch = (async (input: string | URL) => {
    const u = String(input);
    calls.push(u);
    if (u.includes('/v1/music/')) {
      if (mode === '501') {
        return new Response(JSON.stringify({ message: 'Not Implemented' }), {
          status: 501,
          headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
        });
      }
      if (mode === '429') {
        return new Response(JSON.stringify({ error: 'Too many requests' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '45', [AGGREGATOR_HEADER]: '1' },
        });
      }
      if (mode === '403') {
        return new Response(JSON.stringify({ error: 'Blocked' }), {
          status: 403,
          headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
        });
      }
      if (mode === '502') {
        return new Response(JSON.stringify({ error: 'Upstream busy' }), {
          status: 502,
          headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
        });
      }
      return new Response(JSON.stringify({ fromAgg: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
      });
    }
    return new Response(JSON.stringify({ id: 42 }), {
      status: 200,
      headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
    });
  }) as typeof fetch;

  const directCalls: string[] = [];
  const directFetch = (async (input: string | URL) => {
    directCalls.push(String(input));
    return new Response(JSON.stringify({ direct: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const agg = aggregator('https://agg.test', { token: 'tok', fetch: aggFetch });
  const mfStrict = agg.musicFetch(directFetch);

  // 1. Default strict mode: 501 returns synthetic 503 (with x-muse-no-retry) without hitting direct musicbrainz.org.
  const r501 = await mfStrict('https://musicbrainz.org/ws/2/artist/a1?fmt=json');
  assert.equal(r501.status, 503);
  assert.equal(r501.headers.get('x-muse-no-retry'), '1');
  assert.equal(directCalls.length, 0, 'strict musicFetch must never fall back to direct upstream on 501');

  // Second call to same unsupported family skips aggregator due to 5-minute music-only backoff and still stays off direct.
  const r501Again = await mfStrict('https://musicbrainz.org/ws/2/artist/a2?fmt=json');
  assert.equal(r501Again.status, 503);
  assert.equal(calls.length, 1, 'music-only backoff should skip aggregator for subsequent unsupported calls');
  assert.equal(directCalls.length, 0);

  // Opt-in fallback mode falls back cleanly to direct on unsupported endpoint family.
  const mfFallback = agg.musicFetch(directFetch, { allowDirectFallback: true });
  const rDirect = await mfFallback('https://musicbrainz.org/ws/2/artist/a3?fmt=json');
  assert.equal(((await rDirect.json()) as { direct: boolean }).direct, true);
  assert.equal(directCalls.length, 1);

  // 2. On a fresh aggregator instance, 429 / 403 / 502 on musicFetch NEVER call direct and NEVER trip global TMDB breaker.
  const agg2 = aggregator('https://agg.test', { token: 'tok', fetch: aggFetch });
  const mf2 = agg2.musicFetch(directFetch);
  const directBefore = directCalls.length;

  mode = '429';
  const r429 = await mf2('https://musicbrainz.org/ws/2/artist?query=Ciara&fmt=json');
  assert.equal(r429.status, 429);
  assert.equal(r429.headers.get('retry-after'), '45');
  assert.equal(directCalls.length, directBefore, '429 must never fall back to direct MusicBrainz');

  mode = '403';
  const r403 = await mf2('https://musicbrainz.org/ws/2/artist?query=Ciara&fmt=json');
  assert.equal(r403.status, 403);
  assert.equal(directCalls.length, directBefore, '403 must never fall back to direct MusicBrainz');

  mode = '502';
  const r502 = await mf2('https://musicbrainz.org/ws/2/artist?query=Ciara&fmt=json');
  assert.equal(r502.status, 502);
  assert.equal(r502.headers.get('x-muse-no-retry'), '1');
  assert.equal(r502.headers.get('x-muse-routed-url'), 'https://agg.test/v1/music/mb/artist?query=Ciara&fmt=json');
  assert.equal(directCalls.length, directBefore, '502 must never fall back to direct MusicBrainz');

  // TMDB/JSON reads MUST STILL use the aggregator (global downUntil was NOT tripped by any music failure!)
  const tmdb = await agg2.json<{ id: number }>('/v1/tmdb/movie/42');
  assert.equal(tmdb.id, 42);
  mode = 'ok';
  const rOk = await mf2('https://musicbrainz.org/ws/2/artist?query=Ciara&fmt=json');
  assert.equal(rOk.status, 200);
  assert.equal(((await rOk.json()) as { fromAgg: boolean }).fromAgg, true);
});

test('aggregator musicFetch preserves caller AbortSignal without tripping breaker or falling back to direct', async () => {
  let aggCalls = 0;
  let directCalls = 0;
  const aggFetch = (async (input: string | URL, init?: RequestInit) => {
    aggCalls++;
    const u = String(input);
    if (u.includes('/v1/music/wiki/')) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new DOMException('Aborted', 'AbortError')));
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
    });
  }) as typeof fetch;

  const directFetch = (async () => {
    directCalls++;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const agg = aggregator('https://agg.test', { token: 'tok', fetch: aggFetch, timeoutMs: 8000 });
  const mf = agg.musicFetch(directFetch);

  const ac = new AbortController();
  setTimeout(() => ac.abort(new DOMException('Caller cancelled', 'AbortError')), 25);

  await assert.rejects(
    () => mf('https://en.wikipedia.org/api/rest_v1/page/summary/Radiohead', { signal: ac.signal }),
    (err: unknown) => (err as { name?: string })?.name === 'AbortError',
  );
  assert.equal(aggCalls, 1);
  assert.equal(directCalls, 0, 'caller abort must not fall back to direct');

  // Aggregator circuit breaker must NOT have been tripped by caller cancellation
  const ok = await agg.json<{ ok: boolean }>('/v1/tmdb/movie/1');
  assert.equal(ok.ok, true);
  assert.equal(aggCalls, 2);
});

test('aggregator quotas failures do not trip the metadata circuit breaker', async () => {
  const calls: string[] = [];
  const aggFetch = (async (input: string | URL) => {
    const u = String(input);
    calls.push(u);
    if (u.endsWith('/v1/quotas')) {
      return new Response(JSON.stringify({ error: 'boom' }), {
        status: 500,
        headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
      });
    }
    return new Response(JSON.stringify({ id: 99 }), {
      status: 200,
      headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
    });
  }) as typeof fetch;

  const agg = aggregator('https://agg.test', { token: 'tok', fetch: aggFetch });

  const q = await agg.quotas();
  assert.equal(q, undefined);

  // Metadata requests must still hit the aggregator even after /v1/quotas returned 500
  const tmdb = await agg.json<{ id: number }>('/v1/tmdb/movie/99');
  assert.equal(tmdb.id, 99);
  assert.equal(calls.length, 2);
});

test('keyless tmdbFetch does not trip global breaker on 429/403, never falls back to api_key=none, and forwards x-muse-purpose', async () => {
  const seenPurposes: (string | null)[] = [];
  let mode: '429' | '403' | 'ok' | '502' = '429';
  const aggFetch = (async (_input: string | URL, init?: RequestInit) => {
    const hdrs = new Headers(init?.headers);
    seenPurposes.push(hdrs.get('x-muse-purpose'));
    if (mode === '429') {
      return new Response(JSON.stringify({ error: 'Too many requests' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '12', [AGGREGATOR_HEADER]: '1' },
      });
    }
    if (mode === '403') {
      return new Response(JSON.stringify({ error: 'Install blocked' }), {
        status: 403,
        headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
      });
    }
    if (mode === '502') {
      return new Response('bad gateway', { status: 502 });
    }
    return new Response(JSON.stringify({ results: [{ id: 550, title: 'Fight Club' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
    });
  }) as typeof fetch;

  let directCalls = 0;
  const directFetch = (async () => {
    directCalls++;
    return new Response('{}', { status: 401 });
  }) as typeof fetch;

  const agg = aggregator('https://agg.test', { token: 'tok', fetch: aggFetch });
  const tf = agg.tmdbFetch(directFetch, { hasDirectKey: false });

  // 1. 429 returns the 429 Response directly (preserving Retry-After), never calls direct, and does NOT trip global downUntil.
  const r429 = await tf('https://api.themoviedb.org/3/search/movie?query=matrix&api_key=none', {
    headers: { 'x-muse-purpose': 'interactive' },
  });
  assert.equal(r429.status, 429);
  assert.equal(r429.headers.get('retry-after'), '12');
  assert.equal(directCalls, 0, 'keyless install must never fall back to direct TMDB');

  // 2. Subsequent call still hits aggregator immediately because 429 did not trip global breaker.
  mode = 'ok';
  const rOk = await tf('https://api.themoviedb.org/3/search/movie?query=fight+club&api_key=none', {
    headers: { 'x-muse-purpose': 'import' },
  });
  assert.equal(rOk.status, 200);
  assert.equal(directCalls, 0);

  // 3. 403 returns 403 directly without calling direct or locking out for an hour.
  mode = '403';
  const r403 = await tf('https://api.themoviedb.org/3/search/movie?query=alien&api_key=none');
  assert.equal(r403.status, 403);
  assert.equal(directCalls, 0);
  mode = 'ok';
  assert.equal((await tf('https://api.themoviedb.org/3/search/movie?query=alien&api_key=none')).status, 200);

  // 4. Upstream aggregator outage returns 503 instead of calling direct with api_key=none.
  mode = '502';
  const r503 = await tf('https://api.themoviedb.org/3/search/movie?query=dune&api_key=none');
  assert.equal(r503.status, 503);
  assert.equal(directCalls, 0);

  assert.deepEqual(seenPurposes.slice(0, 2), ['interactive', 'import']);
});

test('imageFetch and titlesBatch 429/403 responses never trip the shared keyless TMDB circuit breaker', async () => {
  const aggJson = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
  });
  let imgCalls = 0;
  let fallbackCalls = 0;
  let batchMode: '429' | 'ok' = '429';
  const f = (async (input: string | URL | Request) => {
    const u = new URL(String(input));
    if (u.pathname === '/v1/img') {
      imgCalls++;
      return new Response('blocked', { status: 403, headers: { [AGGREGATOR_HEADER]: '1' } });
    }
    if (u.pathname === '/v1/titles/batch') {
      if (batchMode === '429') {
        return new Response('rate limited', { status: 429, headers: { [AGGREGATOR_HEADER]: '1', 'retry-after': '45' } });
      }
      return aggJson({ requested: 1, hydrated: 1, cacheHits: 1, items: { 'movie:550': { id: 550, title: 'Fight Club' } } });
    }
    if (u.pathname.startsWith('/v1/tmdb/')) {
      return aggJson({ id: 550, title: 'Fight Club' });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
  const fallback = (async () => {
    fallbackCalls++;
    return new Response('jpeg-bytes', { status: 200 });
  }) as typeof fetch;

  const agg = aggregator('https://agg.test', { token: 'tok', fetch: f, fallbackFetch: fallback });
  const tf = agg.tmdbFetch((async () => new Response('direct', { status: 500 })) as typeof fetch, { hasDirectKey: false });

  // Image 403 falls back cleanly to fallbackFetch without tripping downUntil
  const imgRes = await agg.imageFetch('https://image.tmdb.org/t/p/w500/poster.jpg');
  assert.equal(imgRes.status, 200);
  assert.equal(imgCalls, 1);
  assert.equal(fallbackCalls, 1);

  // Keyless TMDB request still succeeds right after image 403!
  const tmdbRes = await tf('https://api.themoviedb.org/3/movie/550?api_key=none');
  assert.equal(tmdbRes.status, 200);

  // titlesBatch with throwOnRateLimit throws structured 429 with retryAfterSec without locking out subsequent calls
  await assert.rejects(
    () => agg.titlesBatch([{ kind: 'movie', id: 550 }], { cacheOnly: true, throwOnRateLimit: true }),
    (err: { statusCode?: number; retryAfterSec?: number }) => err.statusCode === 429 && err.retryAfterSec === 45,
  );
  batchMode = 'ok';
  const batchOk = await agg.titlesBatch([{ kind: 'movie', id: 550 }], { cacheOnly: true, throwOnRateLimit: true });
  assert.equal(batchOk?.hydrated, 1);
  assert.equal((await tf('https://api.themoviedb.org/3/movie/550?api_key=none')).status, 200);
});

test('imageFetch falls back to direct upstream on aggregator 404, and cachedImage still serves bytes when disk cache is unwritable', async () => {
  const { cachedImage } = await import('../src/index.ts');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  let directHits = 0;
  const agg = aggregator('https://agg.test', {
    token: 'tok',
    fetch: (async () => new Response('not found', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } })) as typeof fetch,
    fallbackFetch: (async () => {
      directHits++;
      return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }) as typeof fetch,
  });

  // Pass a file path (not a directory) as cache dir so mkdir/writeFile fails with EEXIST/ENOTDIR — bytes must still be served!
  const img = await cachedImage('/dev/null/impossible-cache-dir', 'https://image.tmdb.org/t/p/w185/cast.jpg', agg.imageFetch);
  assert.equal(directHits, 1, 'aggregator 404 fell back to direct image host');
  assert.equal(img.status, 200);
  if (img.status === 200) {
    assert.equal(img.type, 'image/jpeg');
    assert.equal(img.body.length, jpeg.length);
  }
});

test('titlesBatch normalizes live aggregator array items into a keyed map, and tmdbFetch rejects non-TMDB/route-missing 404s', async () => {
  let mode: 'route-404' | 'html-404' | 'tmdb-404' = 'route-404';
  const agg = aggregator('https://agg.test', {
    token: 'tok',
    fetch: (async (input) => {
      const u = new URL(String(input));
      if (u.pathname === '/v1/titles/batch') {
        return new Response(
          JSON.stringify({
            requested: 2,
            hydrated: 2,
            cacheHits: 1,
            items: [
              { kind: 'movie', id: 550, title: 'Fight Club', poster_path: '/fc.jpg', vote_average: 8.4 },
              { kind: 'tv', id: 1399, title: 'Game of Thrones', poster_path: '/got.jpg', vote_average: 8.5 },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } },
        );
      }
      if (mode === 'route-404') {
        return new Response(JSON.stringify({ message: 'Route GET:/v1/tmdb/movie/550 not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
        });
      }
      if (mode === 'html-404') {
        return new Response('<html>404</html>', {
          status: 404,
          headers: { 'content-type': 'text/html', [AGGREGATOR_HEADER]: '1' },
        });
      }
      return new Response(JSON.stringify({ error: 'Not found on TMDB' }), {
        status: 404,
        headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
      });
    }) as typeof fetch,
  });

  const batch = await agg.titlesBatch<{ id: number; title: string; poster_path: string }>([
    { kind: 'movie', id: 550 },
    { kind: 'tv', id: 1399 },
  ]);
  assert.equal(batch?.hydrated, 2);
  assert.equal(batch?.items['movie:550']?.title, 'Fight Club');
  assert.equal(batch?.items['tv:1399']?.poster_path, '/got.jpg');

  const tfKeyless = agg.tmdbFetch((async () => { throw new Error('must not call direct'); }) as typeof fetch, { hasDirectKey: false });
  // Fastify missing-route 404 and HTML proxy 404 must become 503 (never passed to Tmdb as a 404 deletion!).
  assert.equal((await tfKeyless('https://api.themoviedb.org/3/movie/550?api_key=none')).status, 503);
  mode = 'html-404';
  assert.equal((await tfKeyless('https://api.themoviedb.org/3/movie/550?api_key=none')).status, 503);
  // Genuine JSON TMDB not-found 404 still passes through as 404.
  mode = 'tmdb-404';
  assert.equal((await tfKeyless('https://api.themoviedb.org/3/movie/999999?api_key=none')).status, 404);
});

test('aggregator tvdbSearch queries /v1/tvdb/search cleanly and handles 501 without tripping global TMDB breaker', async () => {
  const seen: string[] = [];
  let mode: 'ok' | '501' = 'ok';
  const agg = aggregator('https://agg.test', {
    token: 'tok',
    fetch: (async (input: string | URL) => {
      const u = String(input);
      seen.push(u);
      if (u.includes('/v1/tvdb/search')) {
        if (mode === '501') {
          return new Response(JSON.stringify({ message: 'Not Implemented' }), {
            status: 501,
            headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
          });
        }
        return new Response(
          JSON.stringify({ results: [{ tvdb_id: '341164', name: 'Yellowstone', year: '2018', remote_ids: [{ id: 'tt4236770' }] }] }),
          { status: 200, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } },
        );
      }
      return new Response(JSON.stringify({ id: 550 }), {
        status: 200,
        headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
      });
    }) as typeof fetch,
  });

  const hits = await agg.tvdbSearch('Yellowstone', { type: 'series', limit: 5 });
  assert.equal(hits?.length, 1);
  assert.equal(hits?.[0]?.tvdb_id, '341164');
  assert.match(seen[0]!, /\/v1\/tvdb\/search\?query=Yellowstone&type=series&limit=5/);

  mode = '501';
  const agg501 = aggregator('https://agg.test', {
    token: 'tok',
    fetch: (async (input: string | URL) => {
      const u = String(input);
      if (u.includes('/v1/tvdb/search')) {
        return new Response(JSON.stringify({ message: 'Route GET:/v1/tvdb/search not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
        });
      }
      return new Response(JSON.stringify({ id: 550 }), {
        status: 200,
        headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
      });
    }) as typeof fetch,
  });
  assert.equal(await agg501.tvdbSearch('Yellowstone', { type: 'series' }), undefined);
  assert.equal((await agg501.json<{ id: number }>('/v1/tmdb/movie/550')).id, 550, 'missing /v1/tvdb/search must not trip global breaker');
});

test('tmdbFetch & musicFetch annotate x-muse-routed-url with aggregator URL and preserve real aggregator 5xx errors', async () => {
  const futureIso = new Date(Date.now() + 8 * 60 * 60_000).toISOString();
  const agg = aggregator('https://agg.test', {
    token: 'tok',
    fetch: (async (input: string | URL) => {
      const u = String(input);
      if (u.includes('/v1/tmdb/')) {
        return new Response(JSON.stringify({ error: `Provider tmdb is cooling down until ${futureIso}` }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '60', [AGGREGATOR_HEADER]: '1' },
        });
      }
      if (u.includes('/v1/music/mb/')) {
        return new Response(JSON.stringify({ error: 'Upstream MusicBrainz answered 503' }), {
          status: 502,
          headers: { 'content-type': 'application/json', 'retry-after': '90', [AGGREGATOR_HEADER]: '1' },
        });
      }
      if (u.includes('/v1/titles/batch')) {
        return new Response(JSON.stringify({ error: `Provider tmdb is cooling down until ${futureIso}` }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '60', [AGGREGATOR_HEADER]: '1' },
        });
      }
      return new Response('ok', { status: 200, headers: { [AGGREGATOR_HEADER]: '1' } });
    }) as typeof fetch,
  });

  const tf = agg.tmdbFetch((async () => { throw new Error('must not call direct'); }) as typeof fetch, { hasDirectKey: false });
  const tmdbRes = await tf('https://api.themoviedb.org/3/movie/53565?language=en-US&api_key=none');
  assert.equal(tmdbRes.status, 429);
  assert.equal(tmdbRes.headers.get('x-muse-routed-url'), 'https://agg.test/v1/tmdb/movie/53565?language=en-US');

  const mf = agg.musicFetch((async () => { throw new Error('must not call direct'); }) as typeof fetch);
  const mbRes = await mf('https://musicbrainz.org/ws/2/artist?query=DJ+Technoboy&limit=5&fmt=json');
  assert.equal(mbRes.status, 502, 'preserves real aggregator 502 status instead of masking as generic 503');
  assert.equal(mbRes.headers.get('x-muse-routed-url'), 'https://agg.test/v1/music/mb/artist?query=DJ+Technoboy&limit=5&fmt=json');
  assert.equal(mbRes.headers.get('x-muse-no-retry'), '1');
  assert.match(await mbRes.text(), /Upstream MusicBrainz answered 503/);

  await assert.rejects(
    () => agg.titlesBatch([{ kind: 'movie', id: 53565 }], { throwOnRateLimit: true }),
    (err: { statusCode?: number; cooldownUntilMs?: number; retryAfterSec?: number }) =>
      err.statusCode === 429 && err.cooldownUntilMs !== undefined && (err.retryAfterSec ?? 0) > 7 * 3600,
  );
});
