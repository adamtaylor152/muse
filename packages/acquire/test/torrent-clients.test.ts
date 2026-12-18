import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DelugeClient, QBittorrentClient, RTorrentClient, TransmissionClient } from '../src/index.ts';
import { MAGNET, MAGNET_HASH, TORRENT, TORRENT_HASH, json, stubFetch, xml } from './stub.ts';

// ---------------------------------------------------------------- qBittorrent

test('qBittorrent: cookie login, multipart add, list normalization, delete', async () => {
  const stub = stubFetch(async (req) => {
    const path = new URL(req.url).pathname;
    if (path === '/api/v2/auth/login') {
      assert.equal(req.headers.get('referer'), 'http://qb:8080');
      assert.equal(await req.text(), 'username=admin&password=p%40ss');
      return new Response('Ok.', { headers: { 'set-cookie': 'SID=abc123; HttpOnly; path=/' } });
    }
    assert.equal(req.headers.get('cookie'), 'SID=abc123');
    if (path === '/api/v2/app/version') return new Response('v5.0.1');
    if (path === '/api/v2/torrents/add') {
      const form = await req.formData();
      const file = form.get('torrents') as File;
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), TORRENT);
      assert.equal(form.get('category'), 'tv');
      assert.equal(form.get('savepath'), '/downloads/tv');
      assert.equal(form.get('paused'), 'true');
      return new Response('Ok.');
    }
    if (path === '/api/v2/torrents/info') {
      assert.equal(new URL(req.url).searchParams.get('category'), 'tv');
      return json([
        { hash: 'AAA', name: 'a', size: 1000, completed: 500, progress: 0.5, eta: 60, state: 'downloading', save_path: '/d', category: 'tv', ratio: 0 },
        { hash: 'bbb', name: 'b', size: 1000, progress: 0.2, eta: 8640000, state: 'stalledDL', category: 'tv', ratio: 0 },
        { hash: 'ccc', name: 'c', size: 1000, progress: 1, eta: 8640000, state: 'stalledUP', category: 'tv', ratio: 1.5 },
        { hash: 'ddd', name: 'd', size: 1000, progress: 0.1, eta: 8640000, state: 'missingFiles', category: 'tv', ratio: 0 },
      ]);
    }
    if (path === '/api/v2/torrents/delete') {
      assert.equal(await req.text(), 'hashes=aaa&deleteFiles=true');
      return new Response('');
    }
    return new Response('', { status: 404 });
  });
  const qb = new QBittorrentClient({ url: 'http://qb:8080/', username: 'admin', password: 'p@ss', fetch: stub.fetch });
  assert.deepEqual(await qb.test(), { ok: true, version: 'v5.0.1' });
  assert.deepEqual(await qb.add({ torrentFile: TORRENT, category: 'tv', savePath: '/downloads/tv', paused: true }), { id: TORRENT_HASH });
  const items = await qb.list('tv');
  assert.deepEqual(items[0], { id: 'aaa', name: 'a', sizeBytes: 1000, downloadedBytes: 500, progress: 0.5, etaSeconds: 60, state: 'downloading', savePath: '/d', category: 'tv', ratio: 0 });
  assert.deepEqual(items.map((i) => i.state), ['downloading', 'stalled', 'seeding', 'failed']);
  assert.equal(items[1]!.etaSeconds, undefined);
  assert.equal(items[3]!.errorMessage, 'Files are missing');
  await qb.remove('aaa', true);
  assert.equal(stub.calls.filter((c) => c.url.endsWith('/auth/login')).length, 1, 'logs in once');
});

test('qBittorrent: wrong password, re-login on expired session, unreachable host', async () => {
  const fails = stubFetch(() => new Response('Fails.'));
  assert.deepEqual(await new QBittorrentClient({ url: 'http://qb:8080', fetch: fails.fetch }).test(), { ok: false, error: 'Wrong username or password' });

  let logins = 0;
  const expiring = stubFetch((req) => {
    if (req.url.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': `SID=s${++logins}` } });
    return req.headers.get('cookie') === 'SID=s2' ? new Response('v4.6.0') : new Response('Forbidden', { status: 403 });
  });
  assert.deepEqual(await new QBittorrentClient({ url: 'http://qb:8080', fetch: expiring.fetch }).test(), { ok: true, version: 'v4.6.0' });
  assert.equal(logins, 2);

  const down = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
  assert.deepEqual(await new QBittorrentClient({ url: 'http://10.0.0.5:8080', fetch: down }).test(), { ok: false, error: "Can't reach 10.0.0.5:8080" });
});

test('qBittorrent: indexer link redirecting to a magnet is sent as urls', async () => {
  const stub = stubFetch(async (req) => {
    if (req.url.startsWith('https://idx')) return new Response(null, { status: 302, headers: { location: MAGNET } });
    if (req.url.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=x' } });
    assert.equal((await req.formData()).get('urls'), MAGNET);
    return new Response('Ok.');
  });
  const qb = new QBittorrentClient({ url: 'http://qb:8080', fetch: stub.fetch });
  assert.deepEqual(await qb.add({ url: 'https://idx/dl/1' }), { id: MAGNET_HASH });
  assert.equal(stub.calls[0]!.redirect, 'manual');
});

// ---------------------------------------------------------------- Transmission

test('Transmission: session-id 409 retry, basic auth, add/list/remove', async () => {
  const bodies: { method: string; arguments: Record<string, unknown> }[] = [];
  const stub = stubFetch(async (req) => {
    assert.equal(new URL(req.url).pathname, '/transmission/rpc');
    assert.equal(req.headers.get('authorization'), `Basic ${Buffer.from('u:p').toString('base64')}`);
    if (req.headers.get('x-transmission-session-id') !== 'sess-1') {
      return new Response('', { status: 409, headers: { 'x-transmission-session-id': 'sess-1' } });
    }
    const body = await req.json();
    bodies.push(body);
    switch (body.method) {
      case 'session-get': return json({ result: 'success', arguments: { version: '4.0.6 (38c164933e)' } });
      case 'torrent-add': return json({ result: 'success', arguments: { 'torrent-added': { hashString: MAGNET_HASH, id: 1 } } });
      case 'torrent-get': return json({ result: 'success', arguments: { torrents: [
        { hashString: 'H1', name: 'one', sizeWhenDone: 100, leftUntilDone: 40, percentDone: 0.6, eta: 30, status: 4, downloadDir: '/dl', labels: ['tv'], uploadRatio: 0.1, error: 0, errorString: '', peersSendingToUs: 3, rateDownload: 10 },
        { hashString: 'H2', name: 'two', sizeWhenDone: 100, leftUntilDone: 90, percentDone: 0.1, eta: -1, status: 4, labels: ['tv'], uploadRatio: -1, error: 0, peersSendingToUs: 0, rateDownload: 0 },
        { hashString: 'H3', name: 'three', sizeWhenDone: 100, leftUntilDone: 0, percentDone: 1, eta: -1, status: 0, labels: ['tv'], error: 3, errorString: 'No data found' },
        { hashString: 'H4', name: 'other', sizeWhenDone: 1, leftUntilDone: 0, percentDone: 1, eta: -1, status: 6, labels: ['movies'] },
      ] } });
      case 'torrent-remove': return json({ result: 'success', arguments: {} });
    }
    return json({ result: 'method name not recognized' });
  });
  const tr = new TransmissionClient({ url: 'http://tr:9091', username: 'u', password: 'p', fetch: stub.fetch });
  assert.deepEqual(await tr.test(), { ok: true, version: '4.0.6 (38c164933e)' });
  assert.equal(stub.calls.length, 2, 'one 409 then the real call');
  assert.deepEqual(await tr.add({ url: MAGNET, category: 'tv', paused: true, savePath: '/dl' }), { id: MAGNET_HASH });
  assert.deepEqual(bodies.find((b) => b.method === 'torrent-add')!.arguments, { filename: MAGNET, 'download-dir': '/dl', paused: true, labels: ['tv'] });
  const items = await tr.list('tv');
  assert.deepEqual(items.map((i) => [i.id, i.state]), [['h1', 'downloading'], ['h2', 'stalled'], ['h3', 'failed']]);
  assert.deepEqual(items[0], { id: 'h1', name: 'one', sizeBytes: 100, downloadedBytes: 60, progress: 0.6, etaSeconds: 30, state: 'downloading', savePath: '/dl', category: 'tv', ratio: 0.1, downloadSpeedBps: 10 });
  assert.equal(items[2]!.errorMessage, 'No data found');
  await tr.remove('h1', true);
  assert.deepEqual(bodies.at(-1), { method: 'torrent-remove', arguments: { ids: ['h1'], 'delete-local-data': true } });
});

test('Transmission: torrent file is sent as base64 metainfo; 401 is a plain error', async () => {
  const stub = stubFetch(async (req) => {
    const body = await req.json();
    assert.equal(body.arguments.metainfo, Buffer.from(TORRENT).toString('base64'));
    return json({ result: 'success', arguments: { 'torrent-duplicate': { hashString: TORRENT_HASH } } });
  });
  assert.deepEqual(await new TransmissionClient({ url: 'http://tr:9091/custom/rpc', fetch: stub.fetch }).add({ torrentFile: TORRENT }), { id: TORRENT_HASH });
  assert.equal(stub.calls[0]!.url, 'http://tr:9091/custom/rpc');
  const denied = stubFetch(() => new Response('', { status: 401 }));
  assert.deepEqual(await new TransmissionClient({ url: 'http://tr:9091', fetch: denied.fetch }).test(), { ok: false, error: 'Wrong username or password' });
});

// ---------------------------------------------------------------- Deluge

test('Deluge: auth.login cookie, connects daemon, add with label, update_ui list', async () => {
  const methods: string[] = [];
  let connected = false;
  const stub = stubFetch(async (req) => {
    assert.equal(new URL(req.url).pathname, '/json');
    const { method, params, id } = await req.json();
    methods.push(method);
    const ok = (result: unknown, headers: Record<string, string> = {}) => json({ id, result, error: null }, { headers });
    if (method === 'auth.login') {
      return params[0] === 'deluge' ? ok(true, { 'set-cookie': '_session_id=cafe; Path=/json' }) : ok(false);
    }
    assert.equal(req.headers.get('cookie'), '_session_id=cafe');
    switch (method) {
      case 'web.connected': return ok(connected);
      case 'web.get_hosts': return ok([['host-id-1', '127.0.0.1', 58846, 'localclient']]);
      case 'web.connect': connected = params[0] === 'host-id-1'; return ok(null);
      case 'daemon.info': return ok('2.1.1');
      case 'core.add_torrent_file':
        assert.equal(params[1], Buffer.from(TORRENT).toString('base64'));
        assert.deepEqual(params[2], { add_paused: false, download_location: '/dl', move_completed: false });
        return ok(TORRENT_HASH);
      case 'label.add': return json({ id, result: null, error: { message: 'Label already exists', code: 4 } });
      case 'label.set_torrent': assert.deepEqual(params, [TORRENT_HASH, 'tv']); return ok(null);
      case 'web.update_ui':
        assert.deepEqual(params[1], { label: 'tv' });
        return ok({ torrents: {
          HASH1: { name: 'x', total_size: 200, total_done: 50, progress: 25, eta: 99, state: 'Downloading', save_path: '/dl', label: 'tv', ratio: 0, num_seeds: 0, download_payload_rate: 0 },
          hash2: { name: 'y', total_size: 200, total_done: 200, progress: 100, eta: 0, state: 'Paused', label: 'tv', ratio: 2 },
          hash3: { name: 'z', total_size: 200, total_done: 10, progress: 5, eta: 0, state: 'Error', label: 'tv', message: 'Permission denied' },
        } });
      case 'core.remove_torrent': assert.deepEqual(params, ['hash1', false]); return ok(true);
    }
    return ok(null);
  });
  const de = new DelugeClient({ url: 'http://deluge:8112', password: 'deluge', fetch: stub.fetch });
  assert.deepEqual(await de.test(), { ok: true, version: '2.1.1' });
  assert.deepEqual(methods.slice(0, 5), ['auth.login', 'web.connected', 'web.get_hosts', 'web.connect', 'daemon.info']);
  assert.deepEqual(await de.add({ torrentFile: TORRENT, savePath: '/dl', category: 'TV' }), { id: TORRENT_HASH });
  const items = await de.list('tv');
  assert.deepEqual(items[0], { id: 'hash1', name: 'x', sizeBytes: 200, downloadedBytes: 50, progress: 0.25, etaSeconds: 99, state: 'stalled', savePath: '/dl', category: 'tv', ratio: 0, seeders: 0 });
  assert.deepEqual(items.map((i) => i.state), ['stalled', 'completed', 'failed']);
  assert.equal(items[2]!.errorMessage, 'Permission denied');
  await de.remove('hash1', false);

  const wrong = new DelugeClient({ url: 'http://deluge:8112', password: 'nope', fetch: stub.fetch });
  assert.deepEqual(await wrong.test(), { ok: false, error: 'Wrong username or password' });
});

test('Deluge: re-logs in when the session expires (error code 1)', async () => {
  let logins = 0;
  const stub = stubFetch(async (req) => {
    const { method, id } = await req.json();
    if (method === 'auth.login') return json({ id, result: true, error: null }, { headers: { 'set-cookie': `_session_id=s${++logins}` } });
    if (method === 'web.connected') return json({ id, result: true, error: null });
    if (req.headers.get('cookie') === '_session_id=s1') return json({ id, result: null, error: { message: 'Not authenticated', code: 1 } });
    return json({ id, result: { torrents: {} }, error: null });
  });
  assert.deepEqual(await new DelugeClient({ url: 'http://d:8112', password: 'x', fetch: stub.fetch }).list(), []);
  assert.equal(logins, 2);
});

// ---------------------------------------------------------------- rTorrent

const rpcString = (s: string) => `<?xml version="1.0"?><methodResponse><params><param><value><string>${s}</string></value></param></params></methodResponse>`;

test('rTorrent: XML-RPC requests, safe typed add calls, multicall list', async () => {
  const seenCalls: { method: string; body: string }[] = [];
  const stub = stubFetch(async (req) => {
    assert.equal(new URL(req.url).pathname, '/RPC2');
    assert.equal(req.headers.get('content-type'), 'text/xml');
    assert.equal(req.headers.get('authorization'), `Basic ${Buffer.from('rt:pw').toString('base64')}`);
    const body = await req.text();
    const method = /<methodName>([^<]+)<\/methodName>/.exec(body)![1]!;
    seenCalls.push({ method, body });
    if (method === 'system.client_version') return xml(rpcString('0.9.8'));
    if (method === 'load.raw') {
      assert.match(body, new RegExp(`<base64>${Buffer.from(TORRENT).toString('base64')}</base64>`));
      // Must NOT interpolate untrusted commands into load.raw
      assert.doesNotMatch(body, /d\.directory\.set=/);
      assert.doesNotMatch(body, /d\.custom1\.set=/);
      return xml('<methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>');
    }
    if (method === 'd.custom1.set') {
      assert.match(body, new RegExp(`<string>${TORRENT_HASH.toUpperCase()}</string>`));
      assert.match(body, /<string>tv%20shows<\/string>/);
      return xml('<methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>');
    }
    if (method === 'd.directory.set') {
      assert.match(body, new RegExp(`<string>${TORRENT_HASH.toUpperCase()}</string>`));
      assert.match(body, /<string>\/dl\/tv<\/string>/);
      return xml('<methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>');
    }
    if (method === 'd.start') {
      assert.match(body, new RegExp(`<string>${TORRENT_HASH.toUpperCase()}</string>`));
      return xml('<methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>');
    }
    if (method === 'd.multicall2') {
      assert.match(body, /<string>main<\/string><\/value><\/param><param><value><string>d\.hash=<\/string>/);
      const row = (vals: (string | number)[]) => `<value><array><data>${vals.map((v) => typeof v === 'number' ? `<value><i8>${v}</i8></value>` : `<value><string>${v}</string></value>`).join('')}</data></array></value>`;
      // hash, name, size, done, rate, open, active, complete, dir, label, ratio, message, peers, hashing
      return xml(`<methodResponse><params><param><value><array><data>
        ${row(['AB12', 'dl', 1000, 250, 50, 1, 1, 0, '/dl/tv', 'tv%20shows', 0, '', 4, 0])}
        ${row(['CD34', 'idle', 1000, 100, 0, 1, 1, 0, '/dl/tv', 'tv%20shows', 0, '', 0, 0])}
        ${row(['EF56', 'done', 1000, 1000, 0, 1, 1, 1, '/dl/tv', 'tv%20shows', 1500, '', 0, 0])}
        ${row(['0000', 'film', 1000, 1000, 0, 0, 0, 1, '/dl/mov', 'movies', 0, '', 0, 0])}
      </data></array></value></param></params></methodResponse>`);
    }
    if (method === 'd.custom5.set') {
      assert.match(body, /<string>AB12<\/string>\s*<\/value><\/param><param><value><string><\/string>/);
      return xml('<methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>');
    }
    if (method === 'd.erase') {
      assert.match(body, /<string>AB12<\/string>/);
      return xml('<methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>');
    }
    return xml('<methodResponse><fault><value><struct><member><name>faultCode</name><value><i4>-506</i4></value></member><member><name>faultString</name><value><string>Method not defined</string></value></member></struct></value></fault></methodResponse>');
  });
  const rt = new RTorrentClient({ url: 'http://rt:8000', username: 'rt', password: 'pw', fetch: stub.fetch });
  assert.deepEqual(await rt.test(), { ok: true, version: '0.9.8' });
  assert.deepEqual(await rt.add({ torrentFile: TORRENT, category: 'tv shows', savePath: '/dl/tv' }), { id: TORRENT_HASH });
  assert.deepEqual(seenCalls.slice(1, 5).map((c) => c.method), ['load.raw', 'd.custom1.set', 'd.directory.set', 'd.start']);
  const items = await rt.list('tv shows');
  assert.deepEqual(items[0], { id: 'ab12', name: 'dl', sizeBytes: 1000, downloadedBytes: 250, progress: 0.25, state: 'downloading', ratio: 0, downloadSpeedBps: 50, seeders: 4, etaSeconds: 15, savePath: '/dl/tv', category: 'tv shows' });
  assert.deepEqual(items.map((i) => i.state), ['downloading', 'stalled', 'seeding']);
  assert.equal(items[2]!.ratio, 1.5);
  await rt.remove('ab12', false);
});

test('rTorrent: XML-RPC faults surface as plain errors', async () => {
  const stub = stubFetch(() => xml('<methodResponse><fault><value><struct><member><name>faultString</name><value><string>Could not find info-hash.</string></value></member></struct></value></fault></methodResponse>'));
  await assert.rejects(new RTorrentClient({ url: 'http://rt/RPC2', fetch: stub.fetch }).remove('x', false), { message: 'Could not find info-hash.' });
});

// ---------------------------------------------------------------- MUSE-125 client fixes

test('qBittorrent 5.2+: a 409 add of a torrent already present succeeds; 409 for a missing one fails; 401 login is wrong credentials', async () => {
  let present = true;
  const stub = stubFetch((req) => {
    const u = new URL(req.url);
    if (u.pathname.endsWith('/auth/login')) return new Response(null, { status: 204, headers: { 'set-cookie': 'SID=x' } });
    if (u.pathname.endsWith('/torrents/add')) return new Response('', { status: 409 });
    if (u.pathname.endsWith('/torrents/info')) {
      assert.equal(u.searchParams.get('hashes'), MAGNET_HASH);
      return json(present ? [{ hash: MAGNET_HASH }] : []);
    }
    return new Response('', { status: 404 });
  });
  const qb = new QBittorrentClient({ url: 'http://qb:8080', fetch: stub.fetch });
  assert.deepEqual(await qb.add({ url: MAGNET }), { id: MAGNET_HASH });
  present = false;
  await assert.rejects(qb.add({ url: MAGNET }), { message: 'qBittorrent rejected the torrent' });

  const legacyDupe = stubFetch((req) => {
    if (req.url.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=y' } });
    if (req.url.endsWith('/torrents/add')) return new Response('Fails.');
    return json([{ hash: MAGNET_HASH }]);
  });
  assert.deepEqual(await new QBittorrentClient({ url: 'http://qb:8080', fetch: legacyDupe.fetch }).add({ url: MAGNET }), { id: MAGNET_HASH });

  const unauthorized = stubFetch(() => new Response('', { status: 401 }));
  assert.deepEqual(await new QBittorrentClient({ url: 'http://qb:8080', fetch: unauthorized.fetch }).test(), { ok: false, error: 'Wrong username or password' });
});

test('qBittorrent throttle: engaging a cap returns the user’s own limit and release restores it', async () => {
  const limits: string[] = [];
  const stub = stubFetch(async (req) => {
    const u = new URL(req.url);
    if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=x' } });
    if (u.pathname.endsWith('/transfer/downloadLimit')) return new Response(String(3000 * 1024));
    if (u.pathname.endsWith('/transfer/setDownloadLimit')) limits.push(new URLSearchParams(await req.text()).get('limit')!);
    return new Response('');
  });
  const qb = new QBittorrentClient({ url: 'http://qb:8080', fetch: stub.fetch });
  assert.equal(await qb.setThrottle(true, 500), 3000);
  await qb.setThrottle(false, 500, 3000);
  assert.deepEqual(limits, [String(500 * 1024), String(3000 * 1024)]);
});

test('Transmission: seed time is not sent as seedIdleLimit; throttle restores the user’s limit and alt-speed leaves it alone', async () => {
  const sets: Record<string, unknown>[] = [];
  const stub = stubFetch(async (req) => {
    const { method, arguments: args } = await req.json();
    if (method === 'session-get') return json({ result: 'success', arguments: { 'rpc-version': 17, 'speed-limit-down': 800, 'speed-limit-down-enabled': true } });
    if (method === 'torrent-add') return json({ result: 'success', arguments: { 'torrent-added': { hashString: MAGNET_HASH } } });
    sets.push({ method, ...args });
    return json({ result: 'success', arguments: {} });
  });
  const tr = new TransmissionClient({ url: 'http://tr:9091', fetch: stub.fetch });
  await tr.add({ url: MAGNET, seedRatioLimit: 2, seedTimeMinutes: 4320 });
  assert.deepEqual(sets[0], { method: 'torrent-set', ids: [MAGNET_HASH], seedRatioMode: 1, seedRatioLimit: 2 });

  sets.length = 0;
  assert.equal(await tr.setThrottle(true, 300), 800);
  await tr.setThrottle(false, 300, 800);
  await tr.setThrottle(true, 300);
  await tr.setThrottle(false, 300);
  await tr.setThrottle(true);
  await tr.setThrottle(false);
  assert.deepEqual(sets.map(({ method: _m, ...a }) => a), [
    { 'speed-limit-down': 300, 'speed-limit-down-enabled': true },
    { 'speed-limit-down': 800, 'speed-limit-down-enabled': true },
    { 'speed-limit-down': 300, 'speed-limit-down-enabled': true },
    { 'speed-limit-down-enabled': false },
    { 'alt-speed-enabled': true },
    { 'alt-speed-enabled': false },
  ]);
});

test('Deluge: reconnects to the daemon after it restarts, sizes by total_wanted, and restores the speed limit', async () => {
  let connected = true;
  let connects = 0;
  const speeds: number[] = [];
  const stub = stubFetch(async (req) => {
    const { method, params, id } = await req.json();
    const ok = (result: unknown) => json({ id, result, error: null }, { headers: { 'set-cookie': '_session_id=s' } });
    if (method === 'auth.login') return ok(true);
    if (method === 'web.connected') return ok(connected);
    if (method === 'web.get_hosts') return ok([['host1', '127.0.0.1', 58846, 'Online']]);
    if (method === 'web.connect') { connected = true; connects++; return ok(null); }
    if (!connected && method !== 'web.update_ui') return json({ id, result: null, error: { message: 'Unknown method', code: 2 } });
    if (method === 'web.update_ui') {
      if (!connected) return ok({ connected: false });
      return ok({ connected: true, torrents: { ABC: { name: 'a', total_size: 2000, total_wanted: 1500, total_done: 750, progress: 50, eta: 10, state: 'Downloading', num_seeds: 1 } } });
    }
    if (method === 'core.get_config_value') return ok(700);
    if (method === 'core.set_config') { speeds.push(params[0].max_download_speed); return ok(null); }
    return ok(null);
  });
  const de = new DelugeClient({ url: 'http://d:8112', password: 'x', fetch: stub.fetch });
  assert.equal((await de.list())[0]!.sizeBytes, 1500);

  connected = false; // daemon restarted
  assert.equal((await de.list())[0]!.id, 'abc');
  connected = false;
  assert.equal(await de.setThrottle(true, 100), 700);
  await de.setThrottle(false, 100, 700);
  await de.setThrottle(true, 100);
  await de.setThrottle(false, 100);
  assert.deepEqual(speeds, [100, 700, 100, -1]);
  assert.equal(connects, 2);
});

test('rTorrent: seeders from d.peers_complete, magnet metadata has unknown size, deleteData flags d.custom5, throttle restores', async () => {
  const methods: { method: string; body: string }[] = [];
  const ok = () => xml('<methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>');
  const stub = stubFetch(async (req) => {
    const body = await req.text();
    const method = /<methodName>([^<]+)<\/methodName>/.exec(body)![1]!;
    methods.push({ method, body });
    if (method === 'd.multicall2') {
      assert.match(body, /d\.peers_complete=/);
      assert.match(body, /d\.is_meta=/);
      const row = (vals: (string | number)[]) => `<value><array><data>${vals.map((v) => typeof v === 'number' ? `<value><i8>${v}</i8></value>` : `<value><string>${v}</string></value>`).join('')}</data></array></value>`;
      // hash, name, size, done, rate, open, active, complete, dir, label, ratio, message, peers_complete, hashing, finished, base_path, multi, up, is_meta
      return xml(`<methodResponse><params><param><value><array><data>
        ${row(['AB12', 'dl', 1000, 250, 50, 1, 1, 0, '/dl', '', 0, '', 7, 0, 0, '', 0, 0, 0])}
        ${row(['MAG1', 'magnet', 312, 312, 0, 1, 1, 1, '/dl', '', 0, '', 0, 0, 0, '', 0, 0, 1])}
      </data></array></value></param></params></methodResponse>`);
    }
    if (method === 'throttle.global_down.max_rate') return xml(`<methodResponse><params><param><value><i8>${900 * 1024}</i8></value></param></params></methodResponse>`);
    return ok();
  });
  const rt = new RTorrentClient({ url: 'http://rt:8000', fetch: stub.fetch });
  const [dl, mag] = await rt.list();
  assert.equal(dl!.seeders, 7);
  assert.deepEqual([mag!.sizeBytes, mag!.progress, mag!.state, mag!.stage], [0, 0, 'downloading', 'metadata']);

  methods.length = 0;
  await rt.remove('ab12', true);
  await rt.remove('cd34', false);
  assert.deepEqual(methods.map((m) => m.method), ['d.custom5.set', 'd.erase', 'd.custom5.set', 'd.erase']);
  assert.match(methods[0]!.body, /<string>AB12<\/string>.*<string>1<\/string>/s);
  assert.match(methods[2]!.body, /<string>CD34<\/string>.*<string><\/string>/s, 'a flag left by an earlier failed erase is cleared');

  methods.length = 0;
  assert.equal(await rt.setThrottle(true, 100), 900);
  await rt.setThrottle(false, 100, 900);
  assert.match(methods.at(-1)!.body, /<i4>900<\/i4>/);
});
