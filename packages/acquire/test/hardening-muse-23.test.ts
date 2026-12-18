import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeResponse,
  decodeSlskdUrl,
  encodeCall,
  magnetInfoHash,
  NewznabIndexer,
  NzbgetClient,
  parseReleases,
  resolveTorrent,
  RTorrentClient,
  SabnzbdClient,
  TransmissionClient,
} from '../src/index.ts';

const MAGNET_HASH = '0123456789abcdef0123456789abcdef01234567';
const TORRENT_BYTES = Buffer.from('d4:infod4:name4:test12:piece lengthi16384e6:pieces20:12345678901234567890ee');

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('C2 & M10: rTorrent never interpolates untrusted savePath into load.* and remembers Digest auth mode', async () => {
  const calls: { method: string; auth: string | null; body: string }[] = [];
  let firstCall = true;
  const stubFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization');
    const body = String(init?.body ?? '');
    const method = /<methodName>([^<]+)<\/methodName>/.exec(body)?.[1] ?? '';
    calls.push({ method, auth, body });
    if (firstCall) {
      firstCall = false;
      return new Response('', {
        status: 401,
        headers: { 'www-authenticate': 'Digest realm="rt", nonce="abc123", qop="auth"' },
      });
    }
    if (!auth) {
      return new Response('', {
        status: 401,
        headers: { 'www-authenticate': 'Digest realm="rt", nonce="def456", qop="auth"' },
      });
    }
    return new Response(
      '<?xml version="1.0"?><methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>',
      { status: 200, headers: { 'content-type': 'text/xml' } },
    );
  }) as typeof fetch;

  const rt = new RTorrentClient({ url: 'http://rt:8000/RPC2', username: 'u', password: 'p', fetch: stubFetch });
  const evilPath = '/dl/foo";execute.nothrow=id;echo "';
  await rt.add({ torrentFile: TORRENT_BYTES, savePath: evilPath, category: 'movies(4k)' });

  // load.raw must contain only base64 torrent, never command strings
  const loadCall = calls.find((c) => c.method === 'load.raw' && c.auth?.startsWith('Digest'));
  assert.ok(loadCall);
  assert.doesNotMatch(loadCall.body, /d\.directory\.set/);
  assert.doesNotMatch(loadCall.body, /execute\.nothrow/);

  // d.directory.set receives the raw path as an XML-escaped <string> parameter
  const dirCall = calls.find((c) => c.method === 'd.directory.set' && c.auth?.startsWith('Digest'));
  assert.ok(dirCall);
  assert.match(dirCall.body, /execute\.nothrow=id/);

  // After Digest was detected on call 1, subsequent initial probes must NOT send Basic auth
  const laterBasic = calls.slice(1).filter((c) => c.auth?.startsWith('Basic'));
  assert.equal(laterBasic.length, 0);
});

test('M1: Transmission RPC v16 applies category via torrent-set after torrent-add', async () => {
  const methods: { method: string; args: Record<string, unknown> }[] = [];
  const stubFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body)) as { method: string; arguments: Record<string, unknown> };
    methods.push({ method: parsed.method, args: parsed.arguments });
    if (parsed.method === 'session-get') {
      return json({ result: 'success', arguments: { version: '3.00', 'rpc-version': 16 } });
    }
    if (parsed.method === 'torrent-add') {
      return json({ result: 'success', arguments: { 'torrent-added': { hashString: MAGNET_HASH } } });
    }
    return json({ result: 'success', arguments: {} });
  }) as typeof fetch;

  const tr = new TransmissionClient({ url: 'http://tr:9091', fetch: stubFetch });
  await tr.add({ url: `magnet:?xt=urn:btih:${MAGNET_HASH}`, category: 'muse-tv' });

  const addCall = methods.find((m) => m.method === 'torrent-add');
  assert.equal(addCall?.args.labels, undefined, 'RPC v16 does not accept labels in torrent-add');
  const setCall = methods.find((m) => m.method === 'torrent-set');
  assert.deepEqual(setCall?.args.labels, ['muse-tv']);
});

test('M3 & Minor 9: resolveTorrent blocks metadata SSRF, enforces 10MB cap, and decodes percent-encoded magnets', async () => {
  assert.equal(
    magnetInfoHash(`magnet:?xt=urn%3Abtih%3A${MAGNET_HASH.toUpperCase()}&dn=Test`),
    MAGNET_HASH,
  );

  await assert.rejects(
    () => resolveTorrent({ url: 'http://169.254.169.254/latest/meta-data/' }, fetch),
    /Blocked link-local or metadata host/,
  );
  await assert.rejects(
    () => resolveTorrent({ url: 'http://[::ffff:169.254.169.254]/latest/meta-data/' }, fetch),
    /Blocked link-local or metadata host/,
  );
  await assert.rejects(
    () => resolveTorrent({ url: 'http://[fe90::1]/secret' }, fetch),
    /Blocked link-local or metadata host/,
  );
  await assert.rejects(
    () => resolveTorrent({ url: 'http://metadata.google.internal./computeMetadata/v1/' }, fetch),
    /Blocked link-local or metadata host/,
  );
  const redirectToMetadataFetch = (async () =>
    new Response('', { status: 302, headers: { location: 'http://[::ffff:169.254.169.254]/latest/meta-data/' } })) as typeof fetch;
  await assert.rejects(
    () => resolveTorrent({ url: 'https://tracker.example/dl/1' }, redirectToMetadataFetch),
    /Blocked link-local or metadata host/,
  );

  const oversizedFetch = (async () =>
    new Response('x', { status: 200, headers: { 'content-length': String(12 * 1024 * 1024) } })) as typeof fetch;
  await assert.rejects(
    () => resolveTorrent({ url: 'https://tracker.example/big.torrent' }, oversizedFetch),
    /exceeds maximum size/,
  );

  assert.throws(() => encodeCall('test', [Number.NaN]), /non-finite/);
  assert.equal(
    decodeResponse('<?xml version="1.0"?><methodResponse><params><param><value><ex:i8>42</ex:i8></value></param></params></methodResponse>'),
    42,
  );
  assert.equal(
    decodeResponse('<?xml version="1.0"?><methodResponse><params><param><value><nil/></value></param></params></methodResponse>'),
    '',
  );
});

test('M8: NewznabIndexer handles music artist+album without duplicate q, matches torrent enclosure/magneturl, and preserves /api.php', () => {
  const ix = new NewznabIndexer({ kind: 'torznab', url: 'https://tracker.example/api.php', apiKey: 'k' });
  const params = ix.buildSearchParams(
    { type: 'music', q: 'Radiohead OK Computer', artist: 'Radiohead', album: 'OK Computer' },
    {
      modes: {
        search: { available: true, supportedParams: ['q'] },
        tvsearch: { available: false, supportedParams: [] },
        movie: { available: false, supportedParams: [] },
        music: { available: true, supportedParams: ['q', 'artist', 'album'] },
      },
      categories: [],
    },
  );
  assert.equal(params.artist, 'Radiohead');
  assert.equal(params.album, 'OK Computer');
  assert.equal(params.q, undefined);

  const rss = `<?xml version="1.0"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
    <item>
      <title>Demo.Release.2026</title>
      <link>https://tracker.example/details/123</link>
      <comments>https://tracker.example/details/123</comments>
      <enclosure url="https://tracker.example/cover.jpg" type="image/jpeg"/>
      <torznab:attr name="magneturl" value="magnet:?xt=urn:btih:${MAGNET_HASH}"/>
    </item>
    <item>
      <title>Private.Passkey.Release.2026</title>
      <link>https://private.example/download.php?id=42&amp;passkey=secret</link>
      <comments>https://private.example/details.php?id=42</comments>
      <torznab:attr name="magneturl" value="magnet:?xt=urn:btih:${MAGNET_HASH}"/>
    </item>
  </channel></rss>`;
  const releases = parseReleases(rss, 'torrent', 'Tracker');
  assert.equal(releases[0]?.downloadUrl, `magnet:?xt=urn:btih:${MAGNET_HASH}`, 'ignores image/jpeg enclosure and info-page link');
  assert.equal(releases[1]?.downloadUrl, 'https://private.example/download.php?id=42&passkey=secret', 'preserves passkey torrent link over passkey-less magneturl');

  // Track search keeps q so the track title is never dropped when only artist is supported!
  const trackParams = ix.buildSearchParams(
    { type: 'music', q: 'Pink Floyd Time', artist: 'Pink Floyd' },
    {
      modes: {
        search: { available: true, supportedParams: ['q'] },
        tvsearch: { available: false, supportedParams: [] },
        movie: { available: false, supportedParams: [] },
        music: { available: true, supportedParams: ['q', 'artist', 'album'] },
      },
      categories: [],
    },
  );
  assert.equal(trackParams.artist, 'Pink Floyd');
  assert.equal(trackParams.q, 'Pink Floyd Time');
});

test('rTorrent retries async load.normal registration (-501) and tolerates open-download directory error', async () => {
  let setAttempts = 0;
  const stubFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? '');
    const method = /<methodName>([^<]+)<\/methodName>/.exec(body)?.[1] ?? '';
    if (method === 'd.custom1.set' && setAttempts++ < 2) {
      return new Response(
        '<?xml version="1.0"?><methodResponse><fault><value><struct><member><name>faultCode</name><value><i4>-501</i4></value></member><member><name>faultString</name><value><string>Could not find info-hash.</string></value></member></struct></value></fault></methodResponse>',
        { status: 200, headers: { 'content-type': 'text/xml' } },
      );
    }
    if (method === 'd.directory.set') {
      return new Response(
        '<?xml version="1.0"?><methodResponse><fault><value><struct><member><name>faultCode</name><value><i4>-503</i4></value></member><member><name>faultString</name><value><string>Cannot change directory on an open download.</string></value></member></struct></value></fault></methodResponse>',
        { status: 200, headers: { 'content-type': 'text/xml' } },
      );
    }
    return new Response(
      '<?xml version="1.0"?><methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>',
      { status: 200, headers: { 'content-type': 'text/xml' } },
    );
  }) as typeof fetch;

  const rt = new RTorrentClient({ url: 'http://rt:8000/RPC2', fetch: stubFetch });
  const res = await rt.add({ url: `magnet:?xt=urn:btih:${MAGNET_HASH}`, category: 'muse', savePath: '/dl/movies' });
  assert.equal(res.id, MAGNET_HASH);
  assert.equal(setAttempts, 3);
});

test('Minor 7 & 8: SABnzbd sanitizes HTML errors & uses absolute throttle; NZBGet validates numeric ID; slskd validates URL payload', async () => {
  const htmlFetch = (async () =>
    new Response('<html><body><h1>502 Bad Gateway</h1><p>Proxy error</p></body></html>', { status: 200 })) as typeof fetch;
  const sab = new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'k', fetch: htmlFetch });
  await assert.rejects(() => sab.list(), (err: Error) => !err.message.includes('<html>') && err.message.includes('502 Bad Gateway'));

  const seenSpeeds: string[] = [];
  const speedFetch = (async (input: string | URL | Request) => {
    const q = new URL(String(input)).searchParams;
    if (q.get('name') === 'speedlimit') seenSpeeds.push(q.get('value') ?? '');
    return json({ status: true });
  }) as typeof fetch;
  const sab2 = new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'k', fetch: speedFetch });
  await sab2.setThrottle(true);
  await sab2.setThrottle(false);
  assert.deepEqual(seenSpeeds, ['2000K', '0']);

  const ng = new NzbgetClient({ url: 'http://ng:6789', fetch: speedFetch });
  await assert.rejects(() => ng.remove('not-a-number', false), /Invalid NZBGet download ID/);

  const badPayload = Buffer.from(JSON.stringify([{ filename: '', size: -5 }])).toString('base64url');
  assert.equal(decodeSlskdUrl(`slskd://alice?f=${badPayload}`), null);
});
