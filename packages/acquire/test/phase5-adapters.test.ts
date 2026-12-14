import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  DelugeClient,
  NzbgetClient,
  QBittorrentClient,
  SabnzbdClient,
  SlskdClient,
  magnetInfoHash,
  torrentInfoHash,
} from '../src/index.ts';
import { MAGNET, MAGNET_HASH, TORRENT, json, stubFetch } from './stub.ts';

test('BitTorrent v2 btmh magnets, hybrid preference, and v2-only .torrent SHA-256 info hash', () => {
  const sha256Hex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
  const v2Magnet = `magnet:?xt=urn:btmh:1220${sha256Hex}&dn=Example.v2`;
  assert.equal(magnetInfoHash(v2Magnet), sha256Hex.slice(0, 40));

  // Hybrid magnet prefers v1 btih for maximum client compatibility.
  const hybrid = `${MAGNET}&xt=urn:btmh:1220${sha256Hex}`;
  assert.equal(magnetInfoHash(hybrid), MAGNET_HASH);

  // V2-only bencoded .torrent (meta version = 2, no pieces key) uses truncated SHA-256 of info dict.
  const infoDict = 'd12:meta versioni2e4:name4:test12:piece lengthi16384ee';
  const v2Torrent = Buffer.from(`d4:info${infoDict}e`, 'latin1');
  const expectedV2Hash = createHash('sha256').update(Buffer.from(infoDict, 'latin1')).digest('hex').slice(0, 40);
  assert.equal(torrentInfoHash(v2Torrent), expectedV2Hash);
});

test('qBittorrent: metaDL stall detection, category auto-creation, tags, and setCategory', async () => {
  const seen: { path: string; body?: string }[] = [];
  const stub = stubFetch(async (req) => {
    const path = new URL(req.url).pathname;
    if (path === '/api/v2/auth/login') return new Response('Ok.', { headers: { 'set-cookie': 'SID=ok' } });
    if (path === '/api/v2/torrents/createCategory') {
      seen.push({ path, body: await req.text() });
      return new Response('', { status: 200 });
    }
    if (path === '/api/v2/torrents/add') {
      const form = await req.formData();
      assert.equal(form.get('category'), 'movies');
      assert.equal(form.get('tags'), 'muse,4k');
      seen.push({ path });
      return new Response('Ok.');
    }
    if (path === '/api/v2/torrents/setCategory') {
      seen.push({ path, body: await req.text() });
      return new Response('', { status: 200 });
    }
    if (path === '/api/v2/torrents/info') {
      return json([
        { hash: 'dead1', name: 'Dead.Magnet', size: 0, progress: 0, eta: 8640000, state: 'metaDL', dlspeed: 0, num_seeds: 0, num_leechs: 0 },
        { hash: 'live2', name: 'Live.Magnet', size: 0, progress: 0, eta: 60, state: 'metaDL', dlspeed: 0, num_seeds: 2, num_leechs: 1 },
      ]);
    }
    return new Response('', { status: 404 });
  });

  const qb = new QBittorrentClient({ url: 'http://qb:8080', fetch: stub.fetch });
  await qb.add({ torrentFile: TORRENT, category: 'movies', tags: ['muse', '4k'] });
  await qb.setCategory('dead1', 'imported');
  const list = await qb.list();

  assert.equal(seen.filter((s) => s.path === '/api/v2/torrents/createCategory').length, 2);
  assert.ok(seen.some((s) => s.path === '/api/v2/torrents/setCategory' && s.body === 'hashes=dead1&category=imported'));
  assert.equal(list[0]!.state, 'stalled');
  assert.equal(list[0]!.stage, 'metadata');
  assert.equal(list[1]!.state, 'downloading');
  assert.equal(list[1]!.stage, 'metadata');
});

test('SABnzbd: wildcard * and default category list matches uncategorized jobs', async () => {
  const stub = stubFetch(async (req) => {
    const mode = new URL(req.url).searchParams.get('mode');
    assert.equal(new URL(req.url).searchParams.get('cat'), null, 'wildcard list should not pass cat=* filter');
    if (mode === 'queue') {
      return json({
        queue: {
          slots: [
            { nzo_id: 'q1', filename: 'DefaultJob', cat: '*', mb: '100', mbleft: '50', percentage: '50', status: 'Downloading' },
            { nzo_id: 'q2', filename: 'MoviesJob', cat: 'movies', mb: '100', mbleft: '50', percentage: '50', status: 'Downloading' },
          ],
        },
      });
    }
    return json({
      history: {
        slots: [
          { nzo_id: 'h1', name: 'DoneDefault', category: '*', bytes: 1000, status: 'Completed', storage: '/downloads/DoneDefault' },
          { nzo_id: 'h2', name: 'DoneTv', category: 'tv', bytes: 1000, status: 'Completed', storage: '/downloads/tv/DoneTv' },
        ],
      },
    });
  });

  const sab = new SabnzbdClient({ url: 'http://sab:8080', apiKey: 'k', fetch: stub.fetch });
  const items = await sab.list('*');
  assert.deepEqual(items.map((i) => i.id), ['q1', 'h1']);
});

test('NZBGet: WARNING/SPACE maps to paused (non-blocklisting) while WARNING/PASSWORD maps to failed', async () => {
  const stub = stubFetch(async (req) => {
    const { method } = await req.json();
    if (method === 'listgroups') return json({ result: [] });
    if (method === 'history') {
      return json({
        result: [
          { NZBID: 1, Name: 'DiskFull.Movie', Category: 'movies', FileSizeLo: 1000, FileSizeHi: 0, Status: 'WARNING/SPACE', DestDir: '/dl/1', Kind: 'NZB' },
          { NZBID: 2, Name: 'Encrypted.Spam', Category: 'movies', FileSizeLo: 1000, FileSizeHi: 0, Status: 'WARNING/PASSWORD', DestDir: '/dl/2', Kind: 'NZB' },
          { NZBID: 3, Name: 'ScriptWarn.Ok', Category: 'movies', FileSizeLo: 1000, FileSizeHi: 0, Status: 'WARNING/SCRIPT', DestDir: '/dl/3', Kind: 'NZB' },
        ],
      });
    }
    return json({ result: null });
  });

  const ng = new NzbgetClient({ url: 'http://ng:6789', fetch: stub.fetch });
  const items = await ng.list();
  assert.equal(items[0]!.state, 'paused');
  assert.match(items[0]!.errorMessage ?? '', /disk space/i);
  assert.equal(items[1]!.state, 'failed');
  assert.match(items[1]!.errorMessage ?? '', /password-protected/i);
  assert.equal(items[2]!.state, 'completed');
});

test('Deluge exposes live transfer speeds and peers alongside stall detection', async () => {
  const stub = stubFetch(async (req) => {
    const { method, id } = await req.json();
    if (method === 'auth.login') return new Response(JSON.stringify({ id, result: true, error: null }), { headers: { 'set-cookie': '_session_id=s1' } });
    if (method === 'web.connected') return json({ id, result: true, error: null });
    if (method === 'web.update_ui') {
      return json({
        id,
        result: {
          torrents: {
            abc: {
              name: 'Active.Release',
              total_size: 1000,
              total_done: 500,
              progress: 50,
              eta: 10,
              state: 'Downloading',
              save_path: '/dl',
              num_seeds: 5,
              num_peers: 12,
              download_payload_rate: 4_000_000,
              upload_payload_rate: 250_000,
            },
          },
        },
        error: null,
      });
    }
    return json({ id, result: null, error: null });
  });

  const de = new DelugeClient({ url: 'http://deluge:8112', password: 'pw', fetch: stub.fetch });
  const items = await de.list();
  assert.equal(items[0]!.state, 'downloading');
  assert.equal(items[0]!.downloadSpeedBps, 4_000_000);
  assert.equal(items[0]!.uploadSpeedBps, 250_000);
  assert.equal(items[0]!.seeders, 5);
  assert.equal(items[0]!.leechers, 12);
});

test('slskd tolerates failed non-audio ancillary files and waits for active tracks', async () => {
  const stub = stubFetch(async (req) => {
    const p = new URL(req.url).pathname;
    if (p === '/api/v0/options') return json({ directories: { downloads: '/downloads/soulseek' } });
    if (p === '/api/v0/transfers/downloads') {
      return json([
        {
          username: 'peer1',
          directories: [
            {
              directory: 'Artist/CompleteAlbum',
              files: [
                { id: '1', filename: 'Artist/CompleteAlbum/01 Track.flac', size: 100, bytesTransferred: 100, state: 'Completed, Succeeded' },
                { id: '2', filename: 'Artist/CompleteAlbum/02 Track.flac', size: 100, bytesTransferred: 100, state: 'Completed, Succeeded' },
                { id: '3', filename: 'Artist/CompleteAlbum/cover.jpg', size: 50, bytesTransferred: 0, state: 'Completed, Errored', exception: 'File not found' },
              ],
            },
            {
              directory: 'Artist/InFlightAlbum',
              files: [
                { id: '4', filename: 'Artist/InFlightAlbum/01 Track.flac', size: 100, bytesTransferred: 50, state: 'InProgress' },
                { id: '5', filename: 'Artist/InFlightAlbum/02 Track.flac', size: 100, bytesTransferred: 0, state: 'Completed, Errored', exception: 'Timeout' },
              ],
            },
          ],
        },
      ]);
    }
    return new Response('', { status: 404 });
  });

  const slskd = new SlskdClient({ url: 'http://slskd:5030', fetch: stub.fetch });
  const items = await slskd.list();
  const complete = items.find((i) => i.id === 'peer1::Artist/CompleteAlbum');
  const inflight = items.find((i) => i.id === 'peer1::Artist/InFlightAlbum');
  assert.equal(complete?.state, 'completed');
  assert.equal(complete?.errorMessage, undefined);
  assert.equal(inflight?.state, 'downloading');
});
