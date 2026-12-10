import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGGREGATOR_HEADER, aggregator } from '../src/index.ts';

test('aggregator handles music 501 without tripping global breaker for TMDB/JSON', async () => {
  const calls: string[] = [];
  const aggFetch = (async (input: string | URL) => {
    const u = String(input);
    calls.push(u);
    if (u.includes('/v1/music/')) {
      return new Response(JSON.stringify({ message: 'Not Implemented' }), {
        status: 501,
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
  const mf = agg.musicFetch(directFetch);

  // First music call gets 501 from aggregator -> falls back to direct and sets music-only backoff
  const r1 = await mf('https://musicbrainz.org/ws/2/artist/a1?fmt=json');
  assert.equal(((await r1.json()) as { direct: boolean }).direct, true);
  assert.equal(calls.length, 1);
  assert.equal(directCalls.length, 1);

  // Second music call skips aggregator due to 5-minute music-only backoff
  await mf('https://musicbrainz.org/ws/2/artist/a2?fmt=json');
  assert.equal(calls.length, 1, 'music-only backoff should skip aggregator for subsequent music calls');
  assert.equal(directCalls.length, 2);

  // TMDB/JSON reads MUST STILL use the aggregator (global downUntil was NOT tripped!)
  const tmdb = await agg.json<{ id: number }>('/v1/tmdb/movie/42');
  assert.equal(tmdb.id, 42);
  assert.equal(calls.length, 2);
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
