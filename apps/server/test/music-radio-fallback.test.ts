import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { AGGREGATOR_HEADER, aggregator, musicAggregatorPath } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { RADIO_BROWSER_MIRRORS } from '../src/music-radio.ts';

const stubDb = {
  query: async (sql: string) => (
    /count\(\*\)/i.test(sql)
      ? { rows: [{ n: 0 }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
  ),
} as unknown as pg.Pool;

const SAMPLE_STATIONS = [
  {
    stationuuid: 'st-kexp',
    name: 'KEXP 90.3 FM',
    url_resolved: 'https://kexp-mp3-128.streamguys1.com/kexp128.mp3',
    country: 'United States',
    tags: 'indie,alternative,seattle',
    codec: 'MP3',
    bitrate: 128,
    votes: 900,
    clickcount: 1500,
  },
];

test('Radio Browser mirror list uses active mirrors and de2 maps through musicAggregatorPath', () => {
  assert.ok(RADIO_BROWSER_MIRRORS.includes('https://de1.api.radio-browser.info'));
  assert.ok(RADIO_BROWSER_MIRRORS.includes('https://de2.api.radio-browser.info'));
  assert.ok(RADIO_BROWSER_MIRRORS.includes('https://fi1.api.radio-browser.info'));
  assert.ok(RADIO_BROWSER_MIRRORS.includes('https://all.api.radio-browser.info'));
  assert.equal(RADIO_BROWSER_MIRRORS.some((m) => m.includes('at1.') || m.includes('nl1.')), false);
  assert.equal(
    musicAggregatorPath(new URL('https://de2.api.radio-browser.info/json/stations/topclick/24')),
    '/v1/music/radio-browser/stations/topclick/24',
  );
});

test('Live Radio falls back cleanly to direct Radio Browser mirrors when aggregator radio routes return 404', async () => {
  const aggHits: string[] = [];
  const directHits: string[] = [];

  const aggFetch: typeof fetch = (async (input) => {
    const u = String(input);
    aggHits.push(u);
    const path = new URL(u).pathname + new URL(u).search;
    return new Response(
      JSON.stringify({ message: `Route GET:${path} not found`, error: 'Not Found', statusCode: 404 }),
      { status: 404, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } },
    );
  }) as typeof fetch;

  const directFetch: typeof fetch = (async (input) => {
    const u = String(input);
    directHits.push(u);
    return new Response(JSON.stringify(SAMPLE_STATIONS), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const agg = aggregator('https://agg.example.test', { token: 'tok', fetch: aggFetch });
  const app = buildApp({ db: stubDb, aggregator: agg, fetch: directFetch });
  try {
    const top = await app.inject({ method: 'GET', url: '/api/music/radio/top?limit=12' });
    assert.equal(top.statusCode, 200, `expected 200 from /top, got ${top.statusCode}: ${top.body}`);
    assert.equal(top.json().stations.length, 1);
    assert.equal(top.json().stations[0].name, 'KEXP 90.3 FM');
    assert.equal(directHits.length, 1);
    assert.ok(directHits[0]!.startsWith('https://de1.api.radio-browser.info/json/stations/topclick/12'));

    // Subsequent search skips cached unsupported aggregator endpoints and goes straight to direct mirror
    const aggHitsAfterFirst = aggHits.length;
    const search = await app.inject({ method: 'GET', url: '/api/music/radio/search?q=kexp&limit=12' });
    assert.equal(search.statusCode, 200, `expected 200 from /search, got ${search.statusCode}: ${search.body}`);
    assert.equal(search.json().stations.length, 1);
    assert.equal(aggHits.length, aggHitsAfterFirst, 'unsupported aggregator radio routes should stay in cooldown');
    assert.equal(directHits.length, 2);
    assert.ok(directHits[1]!.includes('/json/stations/search?'));
  } finally {
    await app.close();
  }
});

test('Live Radio falls back to direct mirrors on aggregator 429/503 and fails over from broken de1 to de2', async () => {
  const aggHits: string[] = [];
  const directHits: string[] = [];

  const aggFetch: typeof fetch = (async (input) => {
    const u = String(input);
    aggHits.push(u);
    if (u.includes('/v1/music/radio/directory')) {
      return new Response(JSON.stringify({ error: 'Upstream unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
      });
    }
    return new Response(JSON.stringify({ error: 'Rate limited' }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'retry-after': '30', [AGGREGATOR_HEADER]: '1' },
    });
  }) as typeof fetch;

  const directFetch: typeof fetch = (async (input) => {
    const u = String(input);
    directHits.push(u);
    if (u.startsWith('https://de1.api.radio-browser.info/')) {
      return new Response('Service Unavailable', { status: 503 });
    }
    if (u.startsWith('https://de2.api.radio-browser.info/')) {
      return new Response(JSON.stringify(SAMPLE_STATIONS), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected mirror call: ${u}`);
  }) as typeof fetch;

  const agg = aggregator('https://agg.example.test', { token: 'tok', fetch: aggFetch });
  const app = buildApp({ db: stubDb, aggregator: agg, fetch: directFetch });
  try {
    const top = await app.inject({ method: 'GET', url: '/api/music/radio/top?limit=6' });
    assert.equal(top.statusCode, 200, `expected 200 after failover, got ${top.statusCode}: ${top.body}`);
    assert.equal(top.json().stations.length, 1);
    assert.equal(top.json().stations[0].name, 'KEXP 90.3 FM');
    assert.deepEqual(
      directHits,
      [
        'https://de1.api.radio-browser.info/json/stations/topclick/6',
        'https://de2.api.radio-browser.info/json/stations/topclick/6',
      ],
    );
    // Aggregator should have been tried at most once for /directory and once for /radio-browser (not re-tried on de2)
    assert.equal(aggHits.filter((u) => u.includes('/v1/music/radio-browser/')).length, 1);
  } finally {
    await app.close();
  }
});

test('Live Radio prefers shared aggregator directory cache on both /top and /search when available', async () => {
  const aggHits: string[] = [];
  const directHits: string[] = [];

  const aggFetch: typeof fetch = (async (input) => {
    const u = String(input);
    aggHits.push(u);
    if (u.includes('/v1/music/radio/directory')) {
      return new Response(JSON.stringify({ stations: SAMPLE_STATIONS }), {
        status: 200,
        headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
      });
    }
    return new Response(JSON.stringify({ message: 'Not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' },
    });
  }) as typeof fetch;

  const directFetch: typeof fetch = (async (input) => {
    directHits.push(String(input));
    throw new Error('Should not call direct Radio Browser when aggregator succeeds');
  }) as typeof fetch;

  const agg = aggregator('https://agg.example.test', { token: 'tok', fetch: aggFetch });
  const app = buildApp({ db: stubDb, aggregator: agg, fetch: directFetch });
  try {
    const top1 = await app.inject({ method: 'GET', url: '/api/music/radio/top?limit=10' });
    assert.equal(top1.statusCode, 200);
    assert.equal(top1.json().stations[0].name, 'KEXP 90.3 FM');

    // Second identical /top request should hit local 5m cache without calling aggregator again
    const top2 = await app.inject({ method: 'GET', url: '/api/music/radio/top?limit=10' });
    assert.equal(top2.statusCode, 200);
    assert.equal(aggHits.length, 1);

    const search = await app.inject({ method: 'GET', url: '/api/music/radio/search?tag=indie&limit=10' });
    assert.equal(search.statusCode, 200);
    assert.equal(search.json().stations[0].name, 'KEXP 90.3 FM');
    assert.equal(aggHits.length, 2);
    assert.equal(directHits.length, 0);
  } finally {
    await app.close();
  }
});
