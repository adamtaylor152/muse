import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DelugeClient,
  IndexerError,
  NewznabIndexer,
  NzbgetClient,
  QBittorrentClient,
  RTorrentClient,
  SabnzbdClient,
  SlskdClient,
  TransmissionClient,
  isJackettAllUrl,
  jackettIndexers,
  prowlarrInspect,
} from '../src/index.ts';
import { json, stubFetch, xml } from './stub.ts';

test('qBittorrent inspect flags auto-remove, disconnected, low space, and resolves content_path & v5 pause/stop', async () => {
  const endpoints: string[] = [];
  const stub = stubFetch(async (req) => {
    const path = new URL(req.url).pathname;
    endpoints.push(path);
    if (path === '/api/v2/auth/login') {
      return new Response('Ok.', { headers: { 'set-cookie': 'QBT_SID_8080=tok99; Path=/' } });
    }
    assert.equal(req.headers.get('cookie'), 'QBT_SID_8080=tok99');
    if (path === '/api/v2/app/version') return new Response('v5.0.3');
    if (path === '/api/v2/app/webapiVersion') return new Response('2.11.0');
    if (path === '/api/v2/app/preferences') {
      return json({
        save_path: '/downloads/complete',
        temp_path_enabled: true,
        temp_path: '/downloads/incomplete',
        auto_tmm_enabled: true,
        max_ratio_enabled: true,
        max_ratio: 1.0,
        max_ratio_act: 3, // remove torrent + delete files!
      });
    }
    if (path === '/api/v2/torrents/categories') return json({ movies: { name: 'movies', savePath: '/downloads/movies' } });
    if (path === '/api/v2/transfer/info') return json({ connection_status: 'disconnected' });
    if (path === '/api/v2/sync/maindata') return json({ server_state: { free_space_on_disk: 200 * 1024 * 1024 } });
    if (path === '/api/v2/torrents/info') {
      return json([
        { hash: 'abc', name: 'Renamed', size: 100, progress: 1, eta: 0, state: 'stoppedUP', save_path: '/downloads/movies', content_path: '/downloads/movies/Actual.mkv' },
      ]);
    }
    if (path === '/api/v2/torrents/stop') return new Response('');
    return new Response('', { status: 404 });
  });

  const qb = new QBittorrentClient({ url: 'http://qb:8080', username: 'u', password: 'p', fetch: stub.fetch });
  const info = await qb.inspect('tv');
  assert.equal(info.version, 'v5.0.3');
  assert.equal(info.apiVersion, '2.11.0');
  assert.deepEqual(info.downloadDirs, ['/downloads/complete/tv', '/downloads/complete']);
  const codes = info.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('qbt-auto-remove'));
  assert.ok(codes.includes('qbt-category-missing'));
  assert.ok(codes.includes('qbt-disconnected'));
  assert.ok(codes.includes('qbt-low-space'));

  const items = await qb.list();
  assert.equal(items[0]!.state, 'completed');
  assert.equal(items[0]!.contentPath, '/downloads/movies/Actual.mkv');

  await qb.setPaused('abc', true);
  assert.ok(endpoints.includes('/api/v2/torrents/stop'));
});

test('Transmission inspect flags RPC < 16 missing labels, low space, and trackers() parses trackerStats', async () => {
  const stub = stubFetch(async (req) => {
    const body = await req.json();
    if (body.method === 'session-get') {
      return json({
        result: 'success',
        arguments: {
          version: '2.94',
          'rpc-version': 15,
          'download-dir': '/srv/dl',
          'incomplete-dir-enabled': true,
          'incomplete-dir': '/srv/inc',
        },
      });
    }
    if (body.method === 'free-space') return json({ result: 'success', arguments: { 'size-bytes': 500 * 1024 * 1024 } });
    if (body.method === 'torrent-get') {
      return json({
        result: 'success',
        arguments: {
          torrents: [{
            trackerStats: [
              { announce: 'https://tracker.example/announce', hasAnnounced: true, lastAnnounceSucceeded: false, lastAnnounceResult: 'Unregistered torrent' },
              { announce: 'udp://ok.example:6969', hasAnnounced: true, lastAnnounceSucceeded: true, lastAnnounceResult: 'Success' },
            ],
          }],
        },
      });
    }
    return json({ result: 'success', arguments: {} });
  });

  const tr = new TransmissionClient({ url: 'http://tr:9091', fetch: stub.fetch });
  const info = await tr.inspect('muse');
  assert.deepEqual(info.downloadDirs, ['/srv/dl']);
  const codes = info.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('transmission-no-labels'));
  assert.ok(codes.includes('transmission-low-space'));
  assert.ok(codes.includes('transmission-incomplete-dir'));

  const trackers = await tr.trackers('abc');
  assert.deepEqual(trackers, [
    { url: 'https://tracker.example/announce', working: false, message: 'Unregistered torrent' },
    { url: 'udp://ok.example:6969', working: true, message: undefined },
  ]);
});

test('Deluge inspect flags remove_seed_at_ratio, disabled Label plugin, invalid label chars, and supports throttle & trackers', async () => {
  let throttleSpeed: number | undefined;
  const stub = stubFetch(async (req) => {
    const { method, params, id } = await req.json();
    const ok = (result: unknown, headers: Record<string, string> = {}) => json({ id, result, error: null }, { headers });
    if (method === 'auth.login') return ok(true, { 'set-cookie': '_session_id=ok' });
    if (method === 'web.connected') return ok(true);
    if (method === 'daemon.info') return ok('2.1.1');
    if (method === 'core.get_config_values') {
      return ok({
        download_location: '/dl/active',
        move_completed: true,
        move_completed_path: '/dl/done',
        remove_seed_at_ratio: true,
      });
    }
    if (method === 'core.get_enabled_plugins') return ok(['AutoAdd']);
    if (method === 'core.get_free_space') return ok(100 * 1024 * 1024);
    if (method === 'core.set_config') { throttleSpeed = params[0].max_download_speed; return ok(null); }
    if (method === 'core.get_torrent_status') {
      return ok({ trackers: [{ url: 'https://tr.example/ann' }], tracker_status: 'Error: unregistered torrent' });
    }
    return ok(null);
  });

  const de = new DelugeClient({ url: 'http://deluge:8112', password: 'pw', fetch: stub.fetch });
  const info = await de.inspect('Bad Label!');
  assert.deepEqual(info.downloadDirs, ['/dl/done', '/dl/active']);
  const codes = info.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('deluge-auto-remove'));
  assert.ok(codes.includes('deluge-label-plugin-disabled'));
  assert.ok(codes.includes('deluge-invalid-label'));
  assert.ok(codes.includes('deluge-low-space'));

  await de.setThrottle(true, 1500);
  assert.equal(throttleSpeed, 1500);
  await de.setThrottle(false);
  assert.equal(throttleSpeed, -1);

  const trackers = await de.trackers('abc');
  assert.deepEqual(trackers, [{ url: 'https://tr.example/ann', working: false, message: 'Error: unregistered torrent' }]);
});

test('rTorrent resolves multi-file vs single-file contentPath, supports Digest auth, throttle, trackers, and inspect', async () => {
  let sawDigest = false;
  let throttleArg: string | undefined;
  const stub = stubFetch(async (req) => {
    const auth = req.headers.get('authorization') ?? '';
    if (!auth.startsWith('Digest ')) {
      return new Response('', {
        status: 401,
        headers: { 'www-authenticate': 'Digest realm="rtorrent", nonce="abc123", qop="auth", algorithm=MD5' },
      });
    }
    sawDigest = true;
    const body = await req.text();
    const method = /<methodName>([^<]+)<\/methodName>/.exec(body)![1];
    if (method === 'system.client_version') return xml('<methodResponse><params><param><value><string>0.9.8</string></value></param></params></methodResponse>');
    if (method === 'system.api_version') return xml('<methodResponse><params><param><value><string>11</string></value></param></params></methodResponse>');
    if (method === 'directory.default') return xml('<methodResponse><params><param><value><string>/data/rtorrent</string></value></param></params></methodResponse>');
    if (method === 'throttle.global_down.max_rate.set_kb') {
      throttleArg = body;
      return xml('<methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>');
    }
    if (method === 'd.multicall2') {
      const row = (vals: (string | number)[]) => `<value><array><data>${vals.map((v) => typeof v === 'number' ? `<value><i8>${v}</i8></value>` : `<value><string>${v}</string></value>`).join('')}</data></array></value>`;
      return xml(`<methodResponse><params><param><value><array><data>
        ${row(['AA11', 'Season.Pack', 1000, 1000, 0, 0, 0, 1, '/data/rtorrent/Season.Pack', 'tv', 1000, '', 0, 0, 0, '', 1])}
        ${row(['BB22', 'Single.mkv', 1000, 1000, 0, 1, 1, 1, '/data/rtorrent', 'movies', 1000, '', 0, 0, 0, '/data/rtorrent/Single.mkv', 0])}
      </data></array></value></param></params></methodResponse>`);
    }
    if (method === 't.multicall') {
      return xml('<methodResponse><params><param><value><array><data><value><array><data><value><string>https://bad.tracker/ann</string></value><value><i8>1</i8></value><value><i8>1</i8></value><value><i8>3</i8></value><value><i8>0</i8></value></data></array></value></data></array></value></param></params></methodResponse>');
    }
    if (method === 'd.message') return xml('<methodResponse><params><param><value><string>Tracker: [Unregistered]</string></value></param></params></methodResponse>');
    return xml('<methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>');
  });

  const rt = new RTorrentClient({ url: 'http://seedbox/plugins/httprpc/action.php', username: 'u', password: 'p', fetch: stub.fetch });
  const info = await rt.inspect();
  assert.equal(sawDigest, true);
  assert.equal(info.defaultDownloadDir, '/data/rtorrent');
  assert.ok(info.diagnostics.some((d) => d.code === 'rtorrent-httprpc-url'));

  const items = await rt.list();
  // Multi-file closed torrent with empty d.base_path must NOT double d.directory + name!
  assert.equal(items[0]!.contentPath, '/data/rtorrent/Season.Pack');
  assert.equal(items[1]!.contentPath, '/data/rtorrent/Single.mkv');

  await rt.setThrottle(true, 3000);
  assert.match(throttleArg!, /<i4>3000<\/i4>/);

  const trackers = await rt.trackers('aa11');
  assert.deepEqual(trackers, [{ url: 'https://bad.tracker/ann', working: false, message: 'Tracker: [Unregistered]' }]);
});

test('SABnzbd inspect catches history auto-delete, missing/wildcard category, no servers, nzb_key, and absolute throttle release', async () => {
  const speedValues: string[] = [];
  const stub = stubFetch((req) => {
    const p = Object.fromEntries(new URL(req.url).searchParams);
    if (p.mode === 'version') return json({ version: '4.3.3' });
    if (p.mode === 'queue') return json({ queue: { slots: [], paused: true, diskspace2: '0.40' } });
    if (p.mode === 'get_config') {
      return json({
        config: {
          misc: {
            complete_dir: '/downloads/complete',
            history_retention_option: 'all-delete',
            pause_on_pwrar: 1,
          },
          categories: [
            { name: '*', dir: '' },
            { name: 'muse', dir: 'muse*' },
          ],
          servers: [{ name: 's1', host: 'news.example', enable: 0 }],
        },
      });
    }
    if (p.mode === 'warnings') return json({ warnings: [{ type: 'ERROR', text: 'Unpack tool missing' }] });
    if (p.mode === 'config' && p.name === 'speedlimit') {
      speedValues.push(p.value!);
      return json({ status: true });
    }
    return json({ status: true });
  });

  const sab = new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'fullkey', fetch: stub.fetch });
  const info = await sab.inspect('muse');
  assert.deepEqual(info.downloadDirs, ['/downloads/complete/muse', '/downloads/complete']);
  const codes = info.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('sab-history-auto-delete'));
  assert.ok(codes.includes('sab-category-no-job-dir'));
  assert.ok(codes.includes('sab-no-servers'));
  assert.ok(codes.includes('sab-paused'));
  assert.ok(codes.includes('sab-pause-on-pwrar'));
  assert.ok(codes.includes('sab-low-space'));
  assert.ok(codes.includes('sab-warnings'));

  // Absolute cap release sends `0` (not `100`% which breaks without bandwidth_max).
  await sab.setThrottle(true, 4000);
  await sab.setThrottle(false, 4000);
  assert.deepEqual(speedValues, ['4000K', '0']);

  // Detecting NZB Key vs API Key on 403.
  const nzbKeyStub = stubFetch((req) => {
    const p = Object.fromEntries(new URL(req.url).searchParams);
    if (p.mode === 'auth') return json({ auth: 'nzbkey' });
    if (p.mode === 'version') return json({ version: '4.3.3' });
    return new Response('API Key Incorrect', { status: 403 });
  });
  const res = await new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'my-nzb-key', fetch: nzbKeyStub.fetch }).test();
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /NZB Key instead of the full API Key/i);
});

test('NZBGet inspect catches KeepHistory=0, missing category, Unpack=no, HealthCheck=pause, FinalDir, and AddUsername', async () => {
  const stub = stubFetch(async (req) => {
    const { method } = await req.json();
    if (method === 'version') return json({ result: '24.3' });
    if (method === 'status') {
      return json({
        result: {
          DownloadPaused: true,
          FreeDiskSpaceMB: 300,
          NewsServers: [{ ID: 1, Active: false }],
        },
      });
    }
    if (method === 'config') {
      return json({
        result: [
          { Name: 'DestDir', Value: '/data/nzb/dst' },
          { Name: 'AppendCategoryDir', Value: 'yes' },
          { Name: 'KeepHistory', Value: '0' },
          { Name: 'Unpack', Value: 'no' },
          { Name: 'HealthCheck', Value: 'pause' },
          { Name: 'ParCheck', Value: 'manual' },
          { Name: 'Category1.Name', Value: 'movies' },
          { Name: 'Category1.DestDir', Value: '/data/nzb/movies' },
        ],
      });
    }
    if (method === 'listgroups') return json({ result: [] });
    if (method === 'history') {
      return json({
        result: [
          { NZBID: 1, Name: 'Movie.2024', Category: 'muse', FileSizeLo: 100, FileSizeHi: 0, Status: 'SUCCESS/ALL', DestDir: '/data/nzb/dst/Movie.2024', FinalDir: '/data/nzb/final/Movie.2024', Kind: 'NZB' },
          { NZBID: 2, Name: 'Locked', Category: 'muse', FileSizeLo: 100, FileSizeHi: 0, Status: 'WARNING/PASSWORD', DestDir: '/data/nzb/dst/Locked', Kind: 'NZB' },
          { NZBID: 3, Name: 'BrokenLink', Category: 'muse', FileSizeLo: 0, FileSizeHi: 0, Status: 'FAILURE/FETCH', Kind: 'URL' },
        ],
      });
    }
    return json({ result: null });
  });

  const ng = new NzbgetClient({ url: 'http://nzbget:6789', username: 'u', password: 'p', fetch: stub.fetch });
  const info = await ng.inspect('muse');
  assert.deepEqual(info.downloadDirs, ['/data/nzb/dst/muse', '/data/nzb/dst']);
  const codes = info.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('nzbget-keep-history-zero'));
  assert.ok(codes.includes('nzbget-category-missing'));
  assert.ok(codes.includes('nzbget-unpack-disabled'));
  assert.ok(codes.includes('nzbget-health-pause'));
  assert.ok(codes.includes('nzbget-par-disabled'));
  assert.ok(codes.includes('nzbget-no-servers'));
  assert.ok(codes.includes('nzbget-paused'));
  assert.ok(codes.includes('nzbget-low-space'));

  const items = await ng.list('muse');
  assert.equal(items[0]!.contentPath, '/data/nzb/final/Movie.2024');
  assert.equal(items[1]!.state, 'failed');
  assert.match(items[1]!.errorMessage!, /password-protected/i);
  assert.equal(items[2]!.state, 'failed');

  // AddUsername fails `status` with Access denied.
  const addOnlyStub = stubFetch(async (req) => {
    const { method } = await req.json();
    if (method === 'version') return json({ result: '24.3' });
    return json({ result: null, error: { code: 401, message: 'Access denied' } });
  });
  await assert.rejects(
    new NzbgetClient({ url: 'http://nzbget:6789', username: 'adduser', password: 'p', fetch: addOnlyStub.fetch }).inspect(),
    /AddUsername/i,
  );
});

test('slskd inspect checks Soulseek login state and list() derives local contentPath from directories.downloads', async () => {
  const stub = stubFetch((req) => {
    const path = new URL(req.url).pathname;
    if (path === '/api/v0/application') {
      return json({ version: { current: '0.22.0' }, server: { isConnected: false, isLoggedIn: false, state: 'Disconnected' } });
    }
    if (path === '/api/v0/options') {
      return json({
        directories: { downloads: '/mnt/slskd/downloads' },
        transfers: { download: { destination: { subdirectory: '${SOURCE_DIRECTORY}' } } },
      });
    }
    if (path === '/api/v0/transfers/downloads') {
      return json([
        {
          username: 'peer1',
          directories: [
            {
              directory: '@@share\\Music\\Artist\\Album Name',
              files: [
                { id: '1', filename: '@@share\\Music\\Artist\\Album Name\\01.flac', size: 100, bytesTransferred: 100, state: 'Completed, Succeeded' },
                { id: '2', filename: '@@share\\Music\\Artist\\Album Name\\02.flac', size: 100, bytesTransferred: 100, state: 'Completed, Succeeded' },
              ],
            },
          ],
        },
      ]);
    }
    return new Response('', { status: 404 });
  });

  const slskd = new SlskdClient({ url: 'http://slskd:5030', apiKey: 'k', fetch: stub.fetch });
  const info = await slskd.inspect();
  assert.deepEqual(info.downloadDirs, ['/mnt/slskd/downloads']);
  assert.ok(info.diagnostics.some((d) => d.code === 'slskd-server-disconnected'));

  const items = await slskd.list();
  assert.equal(items[0]!.contentPath, '/mnt/slskd/downloads/Album Name');
  assert.equal(items[1]!.contentPath, '/mnt/slskd/downloads/Album Name/01.flac');
});

test('NewznabIndexer 2-step test catches bad API key when t=caps is public, detects HTML/Cloudflare, and parses H&R/password attrs', async () => {
  const capsXml = `<?xml version="1.0"?><caps><server title="TestIdx" version="1.2"/><limits max="50"/><searching><search available="true" supportedParams="q"/><movie-search available="yes" supportedParams="q,imdbid"/></searching><categories><category id="2000" name="Movies"/></categories></caps>`;

  // 1. Public caps succeeds, but authenticated probe returns error 100.
  const badKeyStub = stubFetch((req) => {
    const t = new URL(req.url).searchParams.get('t');
    return xml(t === 'caps' ? capsXml : '<error code="100" description="Invalid API Key"/>');
  });
  const badIdx = new NewznabIndexer({ url: 'https://idx.example/api?apikey=wrong', apiKey: '', kind: 'torznab', fetch: badKeyStub.fetch });
  const badRes = await badIdx.test();
  assert.equal(badRes.ok, false);
  if (!badRes.ok) assert.equal(badRes.error, 'API key rejected');

  // 2. HTML/Cloudflare page with HTTP 200 fails clearly instead of XML parse error.
  const cfStub = stubFetch(() => new Response('<!DOCTYPE html><html><title>Just a moment...</title></html>', { headers: { 'content-type': 'text/html' } }));
  const cfIdx = new NewznabIndexer({ url: 'https://cf.example', apiKey: 'k', kind: 'torznab', fetch: cfStub.fetch });
  const cfRes = await cfIdx.test();
  assert.equal(cfRes.ok, false);
  if (!cfRes.ok) assert.match(cfRes.error, /Cloudflare/i);

  // 3. Jackett /all/ warning + release attributes (minimumratio, minimumseedtime, password, usenetdate, tmdbid) + imdbid format.
  const richFeed = `<?xml version="1.0"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item>
    <title>Movie.2024.1080p</title>
    <link>https://idx.example/dl/1</link>
    <torznab:attr name="minimumratio" value="1.5"/>
    <torznab:attr name="minimumseedtime" value="172800"/>
    <torznab:attr name="password" value="1"/>
    <torznab:attr name="tmdbid" value="693134"/>
    <torznab:attr name="leechers" value="12"/>
    <torznab:attr name="files" value="3"/>
    <torznab:attr name="usenetdate" value="Wed, 02 Dec 2026 12:00:00 +0000"/>
  </item></channel></rss>`;
  const goodStub = stubFetch((req) => {
    const t = new URL(req.url).searchParams.get('t');
    return xml(t === 'caps' ? capsXml : richFeed);
  });
  const jAll = new NewznabIndexer({ url: 'http://jackett:9117/api/v2.0/indexers/all/results/torznab/api', apiKey: 'k', kind: 'torznab', fetch: goodStub.fetch });
  const okRes = await jAll.test();
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.version, 'TestIdx 1.2');
    assert.ok(okRes.warnings?.some((w) => w.code === 'jackett-all-endpoint'));
  }

  const hits = await jAll.search({ type: 'movie', imdbId: '0133093', limit: 200 });
  assert.equal(hits[0]!.minimumRatio, 1.5);
  assert.equal(hits[0]!.minimumSeedTimeMinutes, 2880);
  assert.equal(hits[0]!.passwordProtected, true);
  assert.equal(hits[0]!.tmdbId, 693134);
  assert.equal(hits[0]!.leechers, 12);
  assert.equal(hits[0]!.filesCount, 3);
  assert.equal(hits[0]!.publishedAt?.toISOString(), '2026-12-02T12:00:00.000Z');
  // Torznab formats imdbid with `tt` prefix, and limit is capped to caps.limits.max (50).
  const searchUrl = new URL(goodStub.calls.at(-1)!.url);
  assert.equal(searchUrl.searchParams.get('imdbid'), 'tt0133093');
  assert.equal(searchUrl.searchParams.get('limit'), '50');

  // Typed IndexerError for XML 500 (rate-limit) & 501 (grab-limit).
  const limitStub = stubFetch(() => xml('<error code="500" description="Request limit reached"/>'));
  await assert.rejects(
    new NewznabIndexer({ url: 'https://nzb.example', apiKey: 'k', kind: 'newznab', fetch: limitStub.fetch }).rss(),
    (err: unknown) => err instanceof IndexerError && err.kind === 'rate-limit' && err.code === '500',
  );
});

test('Prowlarr prowlarrInspect imports H&R fields, appProfile options, failing status, and health warnings', async () => {
  const stub = stubFetch((req) => {
    const p = new URL(req.url).pathname;
    if (p === '/prowlarr/api/v1/indexer') {
      return json([
        {
          id: 5,
          name: 'PrivateTracker',
          protocol: 'torrent',
          enable: true,
          priority: 10,
          privacy: 'private',
          appProfileId: 1,
          fields: [
            { name: 'torrentBaseSettings.seedRatio', value: '1.2' },
            { name: 'torrentBaseSettings.seedTime', value: 4320 },
            { name: 'torrentBaseSettings.packSeedTime', value: 10080 },
            { name: 'baseSettings.queryLimit', value: 500 },
            { name: 'baseSettings.grabLimit', value: 50 },
            { name: 'baseSettings.limitsUnit', value: 0 },
          ],
        },
      ]);
    }
    if (p === '/prowlarr/api/v1/system/status') return json({ version: '1.24.0', appName: 'Prowlarr' });
    if (p === '/prowlarr/api/v1/appprofile') return json([{ id: 1, enableRss: true, enableAutomaticSearch: true, enableInteractiveSearch: true, minimumSeeders: 3 }]);
    if (p === '/prowlarr/api/v1/indexerstatus') return json([{ indexerId: 5, disabledTill: new Date(Date.now() + 3600_000).toISOString() }]);
    if (p === '/prowlarr/api/v1/health') return json([{ source: 'IndexerProxyCheck', type: 'warning', message: 'FlareSolverr unreachable' }]);
    return new Response('', { status: 404 });
  });

  const res = await prowlarrInspect({ url: 'http://host:9696/prowlarr/api/v1', apiKey: 'pk', fetch: stub.fetch });
  assert.equal(res.version, '1.24.0');
  assert.equal(res.failingCount, 1);
  assert.equal(res.healthWarnings.length, 1);
  assert.equal(res.indexers[0]!.url, 'http://host:9696/prowlarr/5/api');
  assert.equal(res.indexers[0]!.priority, 10);
  assert.deepEqual(res.indexers[0]!.options, {
    enableRss: true,
    enableAutomaticSearch: true,
    enableInteractiveSearch: true,
    minimumSeeders: 3,
    minSeedRatio: 1.2,
    minSeedTimeMinutes: 10080,
    dailyApiLimit: 500,
    dailyGrabLimit: 50,
  });
});

test('Jackett jackettIndexers discovers individual trackers via API-key-only endpoint and detects /all/ anti-pattern', async () => {
  assert.equal(isJackettAllUrl('http://localhost:9117/api/v2.0/indexers/all/results/torznab/api'), true);
  assert.equal(isJackettAllUrl('http://localhost:9117/jackett/api/v2.0/indexers/all/results/torznab/'), true);
  assert.equal(isJackettAllUrl('http://localhost:9117/api/v2.0/indexers/trackerone/results/torznab/api'), false);

  const stub = stubFetch((req) => {
    const u = new URL(req.url);
    assert.equal(u.pathname, '/jackett/api/v2.0/indexers/all/results/torznab/api');
    assert.equal(u.searchParams.get('t'), 'indexers');
    assert.equal(u.searchParams.get('configured'), 'true');
    assert.equal(u.searchParams.get('apikey'), 'jkey');
    return xml(`<?xml version="1.0"?><indexers>
      <indexer id="trackerone" configured="true"><title>trackerone</title><type>public</type><caps><categories><category id="2000" name="Movies"/></categories></caps></indexer>
      <indexer id="trackertwo" configured="true"><title>TrackerTwo</title><type>private</type><caps><categories><category id="2000" name="Movies"/><category id="5000" name="TV"/></categories></caps></indexer>
    </indexers>`);
  });

  const list = await jackettIndexers({ url: 'http://nas:9117/jackett/UI/Dashboard', apiKey: 'jkey', fetch: stub.fetch });
  assert.equal(list.length, 2);
  assert.equal(list[0]!.url, 'http://nas:9117/jackett/api/v2.0/indexers/trackerone/results/torznab/api');
  assert.equal(list[0]!.privacy, 'public');
  assert.equal(list[1]!.name, 'TrackerTwo');
  assert.equal(list[1]!.privacy, 'private');
  assert.deepEqual(list[1]!.categories, [2000, 5000]);
});

test('Multi-category inspect resolves every category dir and availableCategories across SABnzbd and qBittorrent', async () => {
  const sabStub = stubFetch((req) => {
    const p = Object.fromEntries(new URL(req.url).searchParams);
    if (p.mode === 'version') return json({ version: '4.4.1' });
    if (p.mode === 'queue') return json({ queue: { slots: [], paused: false, diskspace2: '120.0' } });
    if (p.mode === 'get_config') {
      return json({
        config: {
          misc: { complete_dir: '/downloads/complete' },
          categories: [
            { name: '*', dir: '' },
            { name: 'movies', dir: 'movies' },
            { name: 'tv', dir: 'tv' },
            { name: 'music', dir: '/downloads/audio' },
          ],
          servers: [{ name: 's1', host: 'news.example', enable: 1 }],
        },
      });
    }
    if (p.mode === 'warnings') return json({ warnings: [] });
    return json({ status: true });
  });

  const sab = new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'k', fetch: sabStub.fetch });
  const sabInfo = await sab.inspect(['movies', 'tv', 'music']);
  assert.deepEqual(sabInfo.categories, ['movies', 'tv', 'music']);
  assert.deepEqual(sabInfo.categoryDirs, {
    movies: '/downloads/complete/movies',
    tv: '/downloads/complete/tv',
    music: '/downloads/audio',
  });
  assert.deepEqual(sabInfo.downloadDirs, [
    '/downloads/complete/movies',
    '/downloads/complete/tv',
    '/downloads/audio',
    '/downloads/complete',
  ]);
  assert.equal(sabInfo.diagnostics.some((d) => d.code === 'sab-category-missing'), false);

  const qbtStub = stubFetch((req) => {
    const u = new URL(req.url);
    if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=1; Path=/' } });
    if (u.pathname.endsWith('/app/version')) return new Response('v5.0.3');
    if (u.pathname.endsWith('/app/webapiVersion')) return new Response('2.11.2');
    if (u.pathname.endsWith('/app/preferences')) return json({ save_path: '/data/torrents', auto_tmm_enabled: true });
    if (u.pathname.endsWith('/torrents/categories')) {
      return json({
        radarr: { name: 'radarr', savePath: '/data/torrents/movies' },
        sonarr: { name: 'sonarr', savePath: '/data/torrents/tv' },
        lidarr: { name: 'lidarr', savePath: '' },
      });
    }
    if (u.pathname.endsWith('/transfer/info')) return json({ connection_status: 'connected' });
    if (u.pathname.endsWith('/sync/maindata')) return json({ server_state: { free_space_on_disk: 500 * 1024 * 1024 * 1024 } });
    return new Response('', { status: 404 });
  });

  const qbt = new QBittorrentClient({ url: 'http://qbt:8080', username: 'admin', password: 'pw', fetch: qbtStub.fetch });
  const qbtInfo = await qbt.inspect(['radarr', 'sonarr', 'missing-cat']);
  assert.deepEqual(qbtInfo.categories, ['radarr', 'sonarr', 'lidarr']);
  assert.deepEqual(qbtInfo.categoryDirs, {
    radarr: '/data/torrents/movies',
    sonarr: '/data/torrents/tv',
    lidarr: '/data/torrents/lidarr',
    'missing-cat': '/data/torrents/missing-cat',
  });
  const missingDiags = qbtInfo.diagnostics.filter((d) => d.code === 'qbt-category-missing');
  assert.equal(missingDiags.length, 1);
  assert.match(missingDiags[0]!.title, /missing-cat/);
});

test('qBittorrent and NZBGet resolve relative category savePath/DestDir against default download dir', async () => {
  const qbtStub = stubFetch((req) => {
    const u = new URL(req.url);
    if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=1; Path=/' } });
    if (u.pathname.endsWith('/app/version')) return new Response('v5.1.4');
    if (u.pathname.endsWith('/app/webapiVersion')) return new Response('2.11.4');
    if (u.pathname.endsWith('/app/preferences')) {
      return json({
        save_path: '/downloads/torrents',
        temp_path_enabled: true,
        temp_path: 'incomplete',
        auto_tmm_enabled: true,
      });
    }
    if (u.pathname.endsWith('/torrents/categories')) {
      return json({
        movies: { name: 'movies', savePath: 'movies' },
        tv: { name: 'tv', savePath: './tv' },
        lidarr: { name: 'lidarr', savePath: 'lidarr' },
        abs: { name: 'abs', savePath: '/custom/abs' },
      });
    }
    if (u.pathname.endsWith('/transfer/info')) return json({ connection_status: 'connected' });
    if (u.pathname.endsWith('/sync/maindata')) return json({ server_state: { free_space_on_disk: 500 * 1024 * 1024 * 1024 } });
    return new Response('', { status: 404 });
  });

  const qbt = new QBittorrentClient({ url: 'http://qbt:8080', username: 'admin', password: 'pw', fetch: qbtStub.fetch });
  const qbtInfo = await qbt.inspect(['movies', 'tv', 'lidarr']);
  assert.deepEqual(qbtInfo.categoryDirs, {
    movies: '/downloads/torrents/movies',
    tv: '/downloads/torrents/tv',
    lidarr: '/downloads/torrents/lidarr',
    abs: '/custom/abs',
  });
  assert.deepEqual(qbtInfo.downloadDirs, [
    '/downloads/torrents/movies',
    '/downloads/torrents/tv',
    '/downloads/torrents/lidarr',
    '/downloads/torrents',
  ]);
  assert.equal(qbtInfo.incompleteDownloadDir, '/downloads/torrents/incomplete');

  const nzbStub = stubFetch(async (req) => {
    const { method } = await req.json();
    if (method === 'version') return json({ result: '24.3' });
    if (method === 'status') return json({ result: { DownloadPaused: false, FreeDiskSpaceMB: 50_000, NewsServers: [{ ID: 1, Active: true }] } });
    if (method === 'config') {
      return json({
        result: [
          { Name: 'DestDir', Value: '/downloads/complete' },
          { Name: 'AppendCategoryDir', Value: 'yes' },
          { Name: 'Category1.Name', Value: 'movies' },
          { Name: 'Category1.DestDir', Value: 'movies' },
          { Name: 'Category2.Name', Value: 'tv' },
          { Name: 'Category2.DestDir', Value: '/abs/tv' },
        ],
      });
    }
    return json({ result: null });
  });

  const ng = new NzbgetClient({ url: 'http://nzbget:6789', username: 'u', password: 'p', fetch: nzbStub.fetch });
  const ngInfo = await ng.inspect(['movies', 'tv']);
  assert.deepEqual(ngInfo.categoryDirs, {
    movies: '/downloads/complete/movies',
    tv: '/abs/tv',
  });
  assert.deepEqual(ngInfo.downloadDirs, ['/downloads/complete/movies', '/abs/tv', '/downloads/complete']);
});
