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
