import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NewznabIndexer, parseCaps, prowlarrIndexers } from '../src/index.ts';
import { json, stubFetch, xml } from './stub.ts';

const CAPS = `<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <server title="Demo"/>
  <limits max="100" default="50"/>
  <searching>
    <search available="yes" supportedParams="q"/>
    <tv-search available="yes" supportedParams="q,season,ep,tvdbid"/>
    <movie-search available="yes" supportedParams="q"/>
    <music-search available="no" supportedParams="q,artist,album"/>
    <audio-search available="yes" supportedParams="q,artist"/>
  </searching>
  <categories>
    <category id="5000" name="TV"><subcat id="5040" name="TV/HD"/><subcat id="5045" name="TV/UHD"/></category>
    <category id="2000" name="Movies"/>
  </categories>
</caps>`;

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:torznab="http://torznab.com/schemas/2015/feed">
<channel>
  <title>Demo</title>
  <item>
    <title><![CDATA[Show.Name.S01E02.1080p.WEB.h264-GRP]]></title>
    <guid isPermaLink="true">https://idx.example/details/abc</guid>
    <link>https://idx.example/dl/abc?key=1&amp;x=2</link>
    <comments>https://idx.example/details/abc#comments</comments>
    <pubDate>Tue, 01 Dec 2026 10:00:00 +0000</pubDate>
    <size>1500000000</size>
    <category>5040</category>
    <enclosure url="https://idx.example/dl/abc?key=1&amp;x=2" length="1500000000" type="application/x-bittorrent"/>
    <torznab:attr name="category" value="5000"/>
    <torznab:attr name="category" value="5040"/>
    <torznab:attr name="seeders" value="42"/>
    <torznab:attr name="peers" value="50"/>
    <torznab:attr name="grabs" value="7"/>
    <torznab:attr name="infohash" value="ABCDEF0123456789ABCDEF0123456789ABCDEF01"/>
    <torznab:attr name="imdb" value="0944947"/>
    <torznab:attr name="tvdbid" value="121361"/>
  </item>
  <item><title>No link at all</title></item>
</channel>
</rss>`;

function indexer(kind: 'torznab' | 'newznab' = 'torznab', feed = FEED) {
  const stub = stubFetch((req) => {
    const t = new URL(req.url).searchParams.get('t');
    return xml(t === 'caps' ? CAPS : feed);
  });
  return { stub, idx: new NewznabIndexer({ url: 'https://idx.example/', apiKey: 'secret', kind, fetch: stub.fetch }) };
}

test('parses caps: modes, params, categories, limits', () => {
  const caps = parseCaps(CAPS);
  assert.deepEqual(caps.modes.tvsearch, { available: true, supportedParams: ['q', 'season', 'ep', 'tvdbid'] });
  assert.deepEqual(caps.modes.music, { available: true, supportedParams: ['q', 'artist'] }); // falls back to audio-search
  assert.equal(caps.categories[0]!.subcategories[1]!.name, 'TV/UHD');
  assert.deepEqual(caps.limits, { max: 100, default: 50 });
});

test('search normalizes torznab items and appends /api', async () => {
  const { stub, idx } = indexer();
  const releases = await idx.search({ type: 'tvsearch', tvdbId: 121361, season: 1, episode: 2, categories: [5040] });
  assert.equal(releases.length, 1);
  assert.deepEqual(releases[0], {
    guid: 'https://idx.example/details/abc',
    title: 'Show.Name.S01E02.1080p.WEB.h264-GRP',
    downloadUrl: 'https://idx.example/dl/abc?key=1&x=2',
    infoUrl: 'https://idx.example/details/abc#comments',
    sizeBytes: 1500000000,
    publishedAt: new Date('2026-12-01T10:00:00Z'),
    feedPubDate: new Date('2026-12-01T10:00:00Z'),
    protocol: 'torrent',
    seeders: 42,
    peers: 50,
    grabs: 7,
    infoHash: 'abcdef0123456789abcdef0123456789abcdef01',
    categories: [5000, 5040],
    indexer: 'idx.example',
    imdbId: 'tt0944947',
    tvdbId: 121361,
  });
  const url = new URL(stub.calls[1]!.url);
  assert.equal(url.pathname, '/api');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    t: 'tvsearch', extended: '1', tvdbid: '121361', season: '1', ep: '2', cat: '5040', apikey: 'secret',
  });
  assert.equal(typeof idx.lastLatencyMs, 'number');
  assert.equal(stub.calls.filter((c) => c.url.includes('t=caps')).length, 1, 'caps are cached');
});

test('unsupported id params fall back to the text query', async () => {
  const { stub, idx } = indexer('newznab');
  const releases = await idx.search({ type: 'movie', q: 'Some Movie 2020', imdbId: 'tt1234567', tmdbId: 99 });
  assert.equal(releases[0]!.protocol, 'usenet');
  const p = new URL(stub.calls[1]!.url).searchParams;
  assert.equal(p.get('t'), 'movie');
  assert.equal(p.get('q'), 'Some Movie 2020');
  assert.equal(p.get('imdbid'), null);
  assert.equal(p.get('tmdbid'), null);
});

test('season/episode fold into q when the mode is unavailable', async () => {
  const caps = parseCaps(CAPS.replace('<tv-search available="yes"', '<tv-search available="no"'));
  const idx = new NewznabIndexer({ url: 'https://x/api', apiKey: 'k', kind: 'torznab' });
  assert.deepEqual(idx.buildSearchParams({ type: 'tvsearch', q: 'Show', tvdbId: 1, season: 3, episode: 4 }, caps), {
    t: 'search', extended: '1', q: 'Show S03E04',
  });
  assert.throws(() => idx.buildSearchParams({ type: 'tvsearch', tvdbId: 1 }, caps), /a title is needed/);
  assert.deepEqual(idx.buildSearchParams({ type: 'music', artist: 'Band', album: 'Record' }, parseCaps(CAPS)), {
    t: 'music', extended: '1', artist: 'Band', q: 'Record',
  });
});

test('rss fetches the latest feed', async () => {
  const { stub, idx } = indexer();
  assert.equal((await idx.rss({ categories: [5000, 2000], limit: 10 })).length, 1);
  assert.equal(new URL(stub.calls[0]!.url).search, '?t=search&extended=1&cat=5000%2C2000&limit=10&apikey=secret');
});

test('maps newznab errors and HTTP auth failures to plain messages', async () => {
  const bad = (body: string, status = 200) =>
    new NewznabIndexer({ url: 'https://x', apiKey: 'k', kind: 'newznab', fetch: stubFetch(() => xml(body, status)).fetch });
  await assert.rejects(bad('<error code="100" description="Incorrect user credentials"/>').rss(), { message: 'API key rejected' });
  await assert.rejects(bad('<error code="429" description="Request limit reached"/>').rss(), { message: 'Request limit reached' });
  await assert.rejects(bad('<error code="201" description="Incorrect parameter"/>', 400).caps(), { message: 'Incorrect parameter' });
  await assert.rejects(bad('nope', 401).rss(), { message: 'API key rejected' });
  await assert.rejects(bad('nope', 500).rss(), { message: 'Indexer returned HTTP 500' });
  const down = new NewznabIndexer({ url: 'http://idx.local:9117', apiKey: 'k', kind: 'torznab', fetch: (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch });
  await assert.rejects(down.rss(), { message: "Can't reach idx.local:9117" });
});

test('prowlarr lists enabled indexers as torznab/newznab endpoints', async () => {
  const stub = stubFetch(() => json([
    { id: 1, name: 'Torrents', protocol: 'torrent', enable: true },
    { id: 2, name: 'Usenet', protocol: 'usenet', enable: true },
    { id: 3, name: 'Off', protocol: 'torrent', enable: false },
  ]));
  const list = await prowlarrIndexers({ url: 'http://prowlarr:9696/', apiKey: 'pk', fetch: stub.fetch });
  assert.equal(stub.calls[0]!.url, 'http://prowlarr:9696/api/v1/indexer');
  assert.equal(stub.calls[0]!.headers.get('x-api-key'), 'pk');
  assert.deepEqual(list.map((i) => [i.kind, i.url]), [
    ['torznab', 'http://prowlarr:9696/1/api'],
    ['newznab', 'http://prowlarr:9696/2/api'],
  ]);
  const bad = stubFetch(() => new Response('', { status: 401 }));
  await assert.rejects(prowlarrIndexers({ url: 'http://p', apiKey: 'x', fetch: bad.fetch }), { message: 'API key rejected' });
});

test('tracker flags come from torznab volume factors and tags', async () => {
  const { flagsOf } = await import('../src/indexers/newznab.ts');
  const m = (o: Record<string, string[]>) => new Map(Object.entries(o));
  assert.deepEqual(flagsOf(m({ downloadvolumefactor: ['0'], uploadvolumefactor: ['2'] })), ['freeleech', 'doubleupload']);
  assert.deepEqual(flagsOf(m({ downloadvolumefactor: ['0.5'], tag: ['Internal'] })), ['halfleech', 'internal']);
  assert.equal(flagsOf(m({ downloadvolumefactor: ['1'], uploadvolumefactor: ['1'] })), undefined);
});

test('a size of 0 means unknown: the next source gets a turn, and all-zero stays unknown', async () => {
  const sized = (size: string, length: string, attr = '') => FEED
    .replace('<size>1500000000</size>', `<size>${size}</size>`)
    .replace('length="1500000000"', `length="${length}"`)
    .replace('<torznab:attr name="seeders"', `${attr}<torznab:attr name="seeders"`);
  const sizeFrom = async (feed: string) => (await indexer('torznab', feed).idx.search({ type: 'search', q: 'x' }))[0]!.sizeBytes;
  assert.equal(await sizeFrom(sized('11000000000', '0', '<torznab:attr name="size" value="0"/>')), 11e9, 'Jackett-style attr 0 falls through');
  assert.equal(await sizeFrom(sized('0', '0')), undefined, 'every source 0 is unknown, never "fits"');
  assert.equal(await sizeFrom(sized('11,000,000,000', '0')), 11e9);
});

test('NewznabIndexer falls back to text query when ID search returns a param error (200-203)', async () => {
  const seen: string[] = [];
  const stub = stubFetch((req) => {
    const u = new URL(req.url);
    seen.push(u.toString());
    if (u.searchParams.get('t') === 'caps') return new Response(CAPS, { headers: { 'content-type': 'application/xml' } });
    if (u.searchParams.get('tvdbid')) {
      return new Response('<error code="201" description="Incorrect parameter"/>', { headers: { 'content-type': 'application/xml' } });
    }
    return new Response(FEED, { headers: { 'content-type': 'application/xml' } });
  });
  const idx = new NewznabIndexer({ url: 'https://api.nzbexample.info', apiKey: 'k', kind: 'newznab', fetch: stub.fetch });
  const hits = await idx.search({ type: 'tvsearch', q: 'Severance', tvdbId: 371980, season: 2, categories: [5000] });
  assert.equal(hits.length, 1);
  assert.equal(seen.length, 3, 'caps + failed ID query + text fallback');
  const fallback = new URL(seen[2]!);
  assert.equal(fallback.searchParams.get('q'), 'Severance');
  assert.equal(fallback.searchParams.get('tvdbid'), null);
  assert.equal(fallback.searchParams.get('cat'), '5000');

  // If both the ID search (param error) and the text fallback fail (e.g. HTTP 503), surface the failure instead of returning [].
  const bothFail = stubFetch((req) => {
    const u = new URL(req.url);
    if (u.searchParams.get('t') === 'caps') return new Response(CAPS, { headers: { 'content-type': 'application/xml' } });
    if (u.searchParams.get('tvdbid')) {
      return new Response('<error code="201" description="Incorrect parameter"/>', { headers: { 'content-type': 'application/xml' } });
    }
    return new Response('Service Unavailable', { status: 503 });
  });
  const failingIdx = new NewznabIndexer({ url: 'https://api.nzbexample.info', apiKey: 'k', kind: 'newznab', fetch: bothFail.fetch });
  await assert.rejects(
    () => failingIdx.search({ type: 'tvsearch', q: 'Severance', tvdbId: 371980, season: 2, categories: [5000] }),
    /HTTP 503/,
  );
});
