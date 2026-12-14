import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { detectRedirect, exportDeletionCandidates, HttpError, Tmdb, Tvdb, tvdbChangeEvents, Tvmaze, type Fetch } from '../src/index.ts';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Records requests and answers from a route table: (url, init) => Response. */
function stub(route: (url: URL, init: RequestInit) => Response) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const f: Fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return route(url, init);
  };
  return { fetch: f, calls };
}

test('TVDB logs in lazily, reuses the token, and re-logs in once on 401', async () => {
  let tokens = 0;
  let expired = false;
  const s = stub((url, init) => {
    if (url.pathname.endsWith('/login')) {
      assert.deepEqual(JSON.parse(String(init.body)), { apikey: 'k' });
      return json({ status: 'success', data: { token: `t${++tokens}` } });
    }
    const auth = new Headers(init.headers).get('authorization');
    if (expired && auth === 'Bearer t1') return json({ status: 'failure' }, 401);
    return json(fixture('tvdb-updates.json'));
  });
  const tvdb = new Tvdb({ apiKey: 'k', fetch: s.fetch });

  const first = await tvdb.updates(1796600000, { type: 'series' });
  assert.equal(first.updates.length, 5);
  assert.equal(first.hasMore, true);
  assert.equal(s.calls[1]?.url.searchParams.get('type'), 'series');
  await tvdb.updates(1796600000);
  assert.equal(tokens, 1, 'token reused');

  expired = true;
  await tvdb.updates(1796600000);
  assert.equal(tokens, 2, 'refreshed after 401');
});

test('TVDB merges become redirects, plain deletes stay deletes, latest event per record wins', () => {
  const events = tvdbChangeEvents(fixture('tvdb-updates.json').data);
  assert.deepEqual(events, [
    { provider: 'tvdb', namespace: 'series', value: '81189', at: 1796600100, kind: 'updated' },
    { provider: 'tvdb', namespace: 'series', value: '450001', at: 1796600200, kind: 'redirected', redirectTo: '361753' },
    { provider: 'tvdb', namespace: 'series', value: '450002', at: 1796600300, kind: 'deleted' },
    { provider: 'tvdb', namespace: 'episode', value: '9900001', at: 1796600400, kind: 'updated' },
  ]);
});

test('a season added or removed on TVDB also tells clients the series was reordered', () => {
  const events = tvdbChangeEvents([
    { entityType: 'seasons', recordId: 5, methodInt: 1, timeStamp: 10, seriesId: 77 },
    { entityType: 'seasons', recordId: 6, methodInt: 2, timeStamp: 11, seriesId: 88 },
  ]);
  assert.deepEqual(events.filter((e) => e.kind === 'reordered'), [{ provider: 'tvdb', namespace: 'series', value: '77', at: 10, kind: 'reordered' }]);
});

test('TMDB uses query key for v3 keys and Bearer for v4 tokens', async () => {
  const s = stub(() => json({ id: 550 }));
  await new Tmdb({ apiKey: 'abc', fetch: s.fetch }).movie(550);
  assert.equal(s.calls[0]?.url.searchParams.get('api_key'), 'abc');
  await new Tmdb({ apiKey: 'eyJhbGciOi.x.y', fetch: s.fetch }).movie(550);
  assert.equal(s.calls[1]?.url.searchParams.get('api_key'), null);
  assert.equal(new Headers(s.calls[1]?.init.headers).get('authorization'), 'Bearer eyJhbGciOi.x.y');
});

test('TMDB 404 surfaces as HttpError(404) for deletion handling; 429 is retried', async () => {
  let n = 0;
  const s = stub(() => (++n === 1 ? new Response('slow down', { status: 429, headers: { 'retry-after': '0.01' } }) : json({ status_code: 34 }, 404)));
  await assert.rejects(new Tmdb({ apiKey: 'abc', fetch: s.fetch }).tv(1), (e) => e instanceof HttpError && e.status === 404);
  assert.equal(n, 2);
});

test('TMDB redirect detection and export-diff deletion candidates', () => {
  assert.equal(detectRedirect(100, { id: 200 }), 200);
  assert.equal(detectRedirect(100, { id: 100 }), undefined);
  const prev = ['{"id":1,"adult":false}', '{"id":2,"adult":false}', '{"id":3,"adult":false}'].join('\n');
  const curr = ['{"id":1,"adult":false}', '{"id":3,"adult":false}', '{"id":4,"adult":false}', ''].join('\n');
  assert.deepEqual(exportDeletionCandidates(prev, curr), [2]);
});

test('TVmaze show parses a recorded real response with cross-provider IDs', async () => {
  const s = stub(() => json(fixture('tvmaze-show-1.json')));
  const show = await new Tvmaze({ fetch: s.fetch }).show(1);
  assert.equal(s.calls[0]?.url.pathname, '/shows/1');
  assert.equal(s.calls[0]?.url.searchParams.get('embed'), 'episodes');
  assert.equal(show.externals.thetvdb, 264492);
  assert.equal(show.externals.imdb, 'tt1553656');
  assert.equal(show._embedded?.episodes[0]?.name, 'Pilot');
});

test('isTmdbNotFoundError only accepts confirmed JSON TMDB/aggregator resource 404s on expected paths', async () => {
  const { isTmdbNotFoundError } = await import('../src/index.ts');
  const pathRe = /^\/3\/(?:movie|tv)\/\d+$/;
  assert.equal(isTmdbNotFoundError(new HttpError(404, 'https://api.themoviedb.org/3/movie/123?api_key=k', JSON.stringify({ status_code: 34, status_message: 'The resource you requested could not be found.' })), pathRe), true);
  assert.equal(isTmdbNotFoundError(new HttpError(404, 'https://api.themoviedb.org/3/tv/456', JSON.stringify({ error: 'Not found on TMDB' })), pathRe), true);
  // Reject non-resource paths, HTML proxy 404s, Fastify missing-route 404s, empty bodies, and non-404s.
  assert.equal(isTmdbNotFoundError(new HttpError(404, 'https://api.themoviedb.org/3/find/tt0137523', JSON.stringify({ status_code: 34 })), pathRe), false);
  assert.equal(isTmdbNotFoundError(new HttpError(404, 'https://api.themoviedb.org/3/movie/123', '<html><body>404 Not Found</body></html>'), pathRe), false);
  assert.equal(isTmdbNotFoundError(new HttpError(404, 'https://api.themoviedb.org/3/movie/123', JSON.stringify({ message: 'Route GET:/v1/tmdb/movie/123 not found' })), pathRe), false);
  assert.equal(isTmdbNotFoundError(new HttpError(404, 'https://api.themoviedb.org/3/movie/123', ''), pathRe), false);
  assert.equal(isTmdbNotFoundError(new HttpError(500, 'https://api.themoviedb.org/3/movie/123', JSON.stringify({ status_code: 34 })), pathRe), false);
});

test('parseCooldownUntilMs & requestJson honor provider cooldownUntil without retrying and report routed aggregator URL', async () => {
  const { parseCooldownUntilMs } = await import('../src/index.ts');
  const futureIso = new Date(Date.now() + 6 * 60 * 60_000).toISOString();
  const parsed = parseCooldownUntilMs(JSON.stringify({ error: `Provider tmdb is cooling down until ${futureIso}` }));
  assert.ok(parsed && Math.abs(parsed - Date.parse(futureIso)) < 1000);
  assert.equal(parseCooldownUntilMs(JSON.stringify({ error: 'Provider tmdb is cooling down until 2020-01-01T00:00:00.000Z' })), undefined);

  let calls = 0;
  const tmdb = new Tmdb({
    apiKey: 'none',
    fetch: (async () => {
      calls++;
      return new Response(JSON.stringify({ error: `Provider tmdb is cooling down until ${futureIso}` }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '10',
          'x-muse-routed-url': 'https://api.ajtaylor.net/v1/tmdb/movie/53565?language=en-US',
        },
      });
    }) as typeof fetch,
  });
  await assert.rejects(
    () => tmdb.movie(53565),
    (err: unknown) => err instanceof HttpError
      && err.status === 429
      && err.url === 'https://api.ajtaylor.net/v1/tmdb/movie/53565?language=en-US'
      && err.cooldownUntilMs !== undefined
      && (err.retryAfterSec ?? 0) > 5 * 3600,
  );
  assert.equal(calls, 1, 'long cooldownUntil 429 must not retry 3 times');
});

test('requestJson fails fast on x-muse-no-retry or long Retry-After instead of amplifying rate limits 3x', async () => {
  const { requestJson } = await import('../src/http.ts');
  let hits = 0;
  const f1 = (async () => {
    hits++;
    return new Response(JSON.stringify({ error: 'unavailable' }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'retry-after': '60', 'x-muse-no-retry': '1' },
    });
  }) as typeof fetch;
  await assert.rejects(
    () => requestJson(f1, 'https://example.test/v1/item'),
    (err: unknown) => err instanceof HttpError && err.status === 503 && err.retryAfterSec === 60,
  );
  assert.equal(hits, 1, 'must not retry synthetic aggregator 503');

  let hits2 = 0;
  const f2 = (async () => {
    hits2++;
    return new Response(JSON.stringify({ error: 'rate limited' }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '45' },
    });
  }) as typeof fetch;
  await assert.rejects(
    () => requestJson(f2, 'https://example.test/v1/item'),
    (err: unknown) => err instanceof HttpError && err.status === 429 && err.retryAfterSec === 45,
  );
  assert.equal(hits2, 1, 'must not retry long Retry-After >= 30s inside requestJson');
});
