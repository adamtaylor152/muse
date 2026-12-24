import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NzbgetClient, SabnzbdClient } from '../src/index.ts';
import { json, stubFetch } from './stub.ts';

const NZB = new TextEncoder().encode('<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>');

// ---------------------------------------------------------------- SABnzbd

test('SABnzbd: api key + json output, addurl/addfile, queue + history, delete fallback', async () => {
  const stub = stubFetch(async (req) => {
    const url = new URL(req.url);
    assert.equal(url.pathname, '/sabnzbd/api');
    const p = Object.fromEntries(url.searchParams);
    assert.equal(p.apikey, 'sabkey');
    assert.equal(p.output, 'json');
    switch (p.mode) {
      case 'version': return json({ version: '4.3.2' });
      case 'addurl':
        assert.equal(p.name, 'https://idx/get/1.nzb');
        assert.equal(p.cat, 'tv');
        assert.equal(p.priority, '-2');
        return json({ status: true, nzo_ids: ['SABnzbd_nzo_url'] });
      case 'addfile': {
        assert.equal(req.method, 'POST');
        const file = (await req.formData()).get('name') as File;
        assert.equal(file.name, 'Show.S01E01.nzb');
        assert.deepEqual(new Uint8Array(await file.arrayBuffer()), NZB);
        return json({ status: true, nzo_ids: ['SABnzbd_nzo_file'] });
      }
      case 'queue':
        if (p.name === 'delete') return json({ status: true, nzo_ids: [] });
        return json({ queue: { slots: [
          { nzo_id: 'q1', filename: 'Show.S01E01', cat: 'tv', mb: '1000.0', mbleft: '250.0', percentage: '75', status: 'Downloading', timeleft: '0:01:40' },
          { nzo_id: 'q2', filename: 'Show.S01E02', cat: 'tv', mb: '1000.0', mbleft: '1000.0', percentage: '0', status: 'Paused', timeleft: '0:00:00' },
        ] } });
      case 'history':
        if (p.name === 'delete') {
          assert.equal(p.value, 'h1');
          assert.equal(p.del_files, '1');
          return json({ status: true });
        }
        return json({ history: { slots: [
          { nzo_id: 'h1', name: 'Show.S01E00', category: 'tv', bytes: 2048, status: 'Completed', storage: '/complete/tv/Show.S01E00', fail_message: '' },
          { nzo_id: 'h2', name: 'Broken', category: 'tv', bytes: 10, status: 'Failed', fail_message: 'Repair failed, not enough repair blocks' },
          { nzo_id: 'h3', name: 'Unpacking', category: 'tv', bytes: 10, status: 'Extracting' },
        ] } });
    }
    return json({ status: false, error: 'not implemented' });
  });
  const sab = new SabnzbdClient({ url: 'http://sab:8080/sabnzbd', apiKey: 'sabkey', fetch: stub.fetch });
  assert.deepEqual(await sab.test(), { ok: true, version: '4.3.2' });
  assert.deepEqual(await sab.add({ url: 'https://idx/get/1.nzb', category: 'tv', paused: true }), { id: 'SABnzbd_nzo_url' });
  assert.deepEqual(await sab.add({ nzbFile: NZB, name: 'Show.S01E01.nzb' }), { id: 'SABnzbd_nzo_file' });
  const items = await sab.list('tv');
  assert.deepEqual(items[0], { id: 'q1', name: 'Show.S01E01', sizeBytes: 1048576000, downloadedBytes: 786432000, progress: 0.75, state: 'downloading', etaSeconds: 100, category: 'tv' });
  assert.deepEqual(items.map((i) => i.state), ['downloading', 'paused', 'completed', 'failed', 'downloading']);
  assert.equal(items[2]!.savePath, '/complete/tv/Show.S01E00');
  assert.equal(items[3]!.errorMessage, 'Repair failed, not enough repair blocks');
  await sab.remove('h1', true);
  const last = stub.calls.slice(-2).map((c) => new URL(c.url).searchParams.get('mode'));
  assert.deepEqual(last, ['queue', 'history']);
});

test('SABnzbd: bad api key is reported plainly (json and legacy text)', async () => {
  const jsonErr = stubFetch((req) =>
    new URL(req.url).searchParams.get('mode') === 'version' ? json({ version: '4.0.0' }) : json({ status: false, error: 'API Key Incorrect' }));
  assert.deepEqual(await new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'x', fetch: jsonErr.fetch }).test(), { ok: false, error: 'API key rejected' });
  const textErr = stubFetch(() => new Response('error: API Key Required\n'));
  assert.deepEqual(await new SabnzbdClient({ url: 'http://sab:8080', fetch: textErr.fetch }).test(), { ok: false, error: 'API key rejected' });
});

// ---------------------------------------------------------------- NZBGet

test('NZBGet: basic auth JSON-RPC, append, listgroups + history, editqueue', async () => {
  const calls: { method: string; params: unknown[] }[] = [];
  const stub = stubFetch(async (req) => {
    assert.equal(new URL(req.url).pathname, '/jsonrpc');
    assert.equal(req.headers.get('authorization'), `Basic ${Buffer.from('nzbget:tegbzn6789').toString('base64')}`);
    const { method, params } = await req.json();
    calls.push({ method, params });
    switch (method) {
      case 'version': return json({ version: '1.1', result: '24.3' });
      case 'append': return json({ result: 42 });
      case 'listgroups': return json({ result: [
        { NZBID: 42, NZBName: 'Movie.2020', Category: 'movies', FileSizeLo: 0, FileSizeHi: 1, RemainingSizeLo: 2 ** 31, RemainingSizeHi: 0, Status: 'DOWNLOADING', DestDir: '/inter/Movie.2020' },
        { NZBID: 43, NZBName: 'Paused', Category: 'tv', FileSizeLo: 100, FileSizeHi: 0, RemainingSizeLo: 100, RemainingSizeHi: 0, Status: 'PAUSED' },
      ] });
      case 'history': return json({ result: [
        { NZBID: 40, Name: 'Done', Category: 'movies', FileSizeLo: 500, FileSizeHi: 0, Status: 'SUCCESS/ALL', DestDir: '/complete/Done', Kind: 'NZB' },
        { NZBID: 41, Name: 'Bad', Category: 'movies', FileSizeLo: 500, FileSizeHi: 0, Status: 'FAILURE/PAR', Kind: 'NZB' },
        { NZBID: 39, Name: 'Gone', Category: 'movies', FileSizeLo: 1, FileSizeHi: 0, Status: 'DELETED/MANUAL', Kind: 'NZB' },
        { NZBID: 38, Name: 'Feed', FileSizeLo: 0, FileSizeHi: 0, Status: 'SUCCESS/ALL', Kind: 'URL' },
      ] });
      case 'editqueue': return json({ result: true });
    }
    return json({ result: null, error: { name: 'JsonRpcError', code: 1, message: 'Invalid procedure' } });
  });
  const ng = new NzbgetClient({ url: 'http://nzbget:6789', username: 'nzbget', password: 'tegbzn6789', fetch: stub.fetch });
  assert.deepEqual(await ng.test(), { ok: true, version: '24.3' });
  assert.deepEqual(await ng.add({ nzbFile: NZB, name: 'Movie.2020.nzb', category: 'movies', paused: true }), { id: '42' });
  assert.deepEqual(calls[1]!.params, ['Movie.2020.nzb', Buffer.from(NZB).toString('base64'), 'movies', 0, false, true, '', 0, 'SCORE', []]);
  await ng.add({ url: 'https://idx/get/2' });
  assert.equal(calls[2]!.params[1], 'https://idx/get/2');
  const items = await ng.list('movies');
  assert.deepEqual(items[0], { id: '42', name: 'Movie.2020', sizeBytes: 2 ** 32, downloadedBytes: 2 ** 31, progress: 0.5, state: 'downloading', category: 'movies', savePath: '/inter/Movie.2020' });
  assert.deepEqual(items.map((i) => [i.id, i.state]), [['42', 'downloading'], ['40', 'completed'], ['41', 'failed']]);
  assert.equal(items[2]!.errorMessage, 'NZBGet reported FAILURE/PAR');
  await ng.remove('42', true);
  assert.deepEqual(calls.at(-1), { method: 'editqueue', params: ['GroupFinalDelete', '', [42]] });
  await ng.remove('40', false);
  assert.deepEqual(calls.at(-1), { method: 'editqueue', params: ['HistoryDelete', '', [40]] });
});

test('NZBGet: 401 and unreachable host map to plain errors', async () => {
  const denied = stubFetch(() => new Response('Unauthorized', { status: 401 }));
  assert.deepEqual(await new NzbgetClient({ url: 'http://nzbget:6789', fetch: denied.fetch }).test(), { ok: false, error: 'Wrong username or password' });
  const down = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
  assert.deepEqual(await new NzbgetClient({ url: 'https://nzb.example', fetch: down }).test(), { ok: false, error: "Can't reach nzb.example:443" });
});

// ---------------------------------------------------------------- MUSE-125 client fixes

test('SABnzbd: paused jobs with a bad-release label fail with the label; deleting data skips the Archive; throttle restores', async () => {
  const calls: Record<string, string>[] = [];
  const stub = stubFetch((req) => {
    const p = Object.fromEntries(new URL(req.url).searchParams);
    calls.push(p);
    if (p.mode === 'queue' && p.name === 'delete') return json({ status: true, nzo_ids: [] });
    if (p.mode === 'queue') {
      return json({ queue: { speedlimit_abs: String(5000 * 1024), slots: [
        { nzo_id: 'enc', filename: 'A', mb: '10', mbleft: '5', percentage: '50', status: 'Paused', labels: ['ENCRYPTED'] },
        { nzo_id: 'big', filename: 'B', mb: '10', mbleft: '10', percentage: '0', status: 'Paused', labels: ['TOO LARGE'] },
        { nzo_id: 'alt', filename: 'C', mb: '10', mbleft: '10', percentage: '0', status: 'Paused', labels: ['ALTERNATIVE'] },
        { nzo_id: 'prop', filename: 'D', mb: '10', mbleft: '10', percentage: '0', status: 'Queued', labels: ['DUPLICATE'] },
      ] } });
    }
    if (p.mode === 'history' && p.name !== 'delete') return json({ history: { slots: [] } });
    return json({ status: true });
  });
  const sab = new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'k', fetch: stub.fetch });
  const items = await sab.list();
  assert.deepEqual(items.map((i) => [i.id, i.state, i.errorMessage]), [
    ['enc', 'failed', 'ENCRYPTED'],
    ['big', 'failed', 'TOO LARGE'],
    ['alt', 'paused', undefined],
    ['prop', 'queued', undefined],
  ]);

  calls.length = 0;
  await sab.remove('h1', true);
  await sab.remove('h2', false);
  const historyDeletes = calls.filter((c) => c.mode === 'history');
  assert.equal(historyDeletes[0]!.archive, '0');
  assert.equal(historyDeletes[1]!.archive, undefined);

  calls.length = 0;
  assert.equal(await sab.setThrottle(true, 300), 5000);
  await sab.setThrottle(false, 300, 5000);
  assert.deepEqual(calls.filter((c) => c.name === 'speedlimit').map((c) => c.value), ['300K', '5000K']);
});

test('SABnzbd: remove() falls through to history delete when queue delete returns status:false, but surfaces auth and HTTP errors', async () => {
  const calls: Record<string, string>[] = [];
  const stub = stubFetch((req) => {
    const p = Object.fromEntries(new URL(req.url).searchParams);
    calls.push(p);
    if (p.mode === 'queue' && p.name === 'delete') return json({ status: false, error: 'Job not in queue' });
    if (p.mode === 'history' && p.name === 'delete') return json({ status: true });
    return json({ status: true });
  });
  const sab = new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'k', fetch: stub.fetch });
  await sab.remove('SABnzbd_nzo_done1', false);
  assert.deepEqual(calls.map((c) => c.mode), ['queue', 'history']);
  assert.equal(calls[1]!.value, 'SABnzbd_nzo_done1');

  const badAuth = stubFetch(() => json({ status: false, error: 'API Key Incorrect' }));
  await assert.rejects(
    () => new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'bad', fetch: badAuth.fetch }).remove('h1', false),
    /API key rejected/,
  );

  const httpFailCalls: Record<string, string>[] = [];
  const httpFail = stubFetch((req) => {
    const p = Object.fromEntries(new URL(req.url).searchParams);
    httpFailCalls.push(p);
    if (p.mode === 'queue' && p.name === 'delete') return new Response('Service Unavailable', { status: 503 });
    return json({ status: true });
  });
  await assert.rejects(
    () => new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'k', fetch: httpFail.fetch }).remove('q1', false),
    /HTTP 503/,
  );
  assert.deepEqual(httpFailCalls.map((c) => c.mode), ['queue'], 'HTTP error on queue delete must not fall through to history delete');
});

test('NZBGet: good duplicates are not failures, skipped URL fetches fail, progress ignores paused pars, throttle restores', async () => {
  const rates: number[] = [];
  const stub = stubFetch(async (req) => {
    const { method, params } = await req.json();
    const result = (r: unknown) => json({ result: r });
    if (method === 'listgroups') {
      // 1000 total, 300 of them paused par2 files, 400 remaining (incl. the paused 300) → 600 of 700 wanted bytes done.
      return result([{ NZBID: 1, NZBName: 'q', FileSizeLo: 1000, FileSizeHi: 0, RemainingSizeLo: 400, RemainingSizeHi: 0, PausedSizeLo: 300, PausedSizeHi: 0, Status: 'DOWNLOADING' }]);
    }
    if (method === 'history') {
      const h = (NZBID: number, Status: string, Kind = 'NZB') => ({ NZBID, Name: `h${NZBID}`, FileSizeLo: 10, FileSizeHi: 0, Status, Kind });
      return result([h(2, 'DELETED/COPY'), h(3, 'DELETED/GOOD'), h(4, 'DELETED/DUPE'), h(5, 'WARNING/SKIPPED', 'URL'), h(6, 'DELETED/MANUAL', 'URL')]);
    }
    if (method === 'status') return result({ DownloadLimit: 4000 * 1024 });
    if (method === 'rate') { rates.push(params[0]); return result(true); }
    return result(true);
  });
  const ng = new NzbgetClient({ url: 'http://ng:6789', fetch: stub.fetch });
  const items = await ng.list();
  assert.deepEqual(items.map((i) => [i.id, i.state]), [['1', 'downloading'], ['4', 'failed'], ['5', 'failed']]);
  assert.equal(items[0]!.progress, 600 / 700);
  assert.equal(items[2]!.errorMessage, 'NZBGet: the indexer link did not return an NZB');

  assert.equal(await ng.setThrottle(true, 250), 4000);
  await ng.setThrottle(false, 250, 4000);
  await ng.setThrottle(false);
  assert.deepEqual(rates, [250, 4000, 0]);
});
