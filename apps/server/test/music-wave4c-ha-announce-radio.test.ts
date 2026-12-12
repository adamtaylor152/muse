import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { events } from '../src/jobs.ts';
import { migrate } from '../src/migrate.ts';

const url = process.env.DATABASE_URL;

function listenHttp(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port });
    });
  });
}

test('Milestone 4C: Home Assistant bridge, TTS/chime announcement ducking & auto-resume, and Live Internet Radio', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_m4c_${process.pid}_${Date.now()}`;
  let schemaCreated = false;
  let pool: pg.Pool | undefined;
  let dir: string | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let haSrv: http.Server | undefined;
  let sonosSrv: http.Server | undefined;
  let radioSrv: http.Server | undefined;

  try {
    const adminClient = new pg.Client({ connectionString: url });
    await adminClient.connect();
    try {
      await adminClient.query(`create schema ${schema}`);
      schemaCreated = true;
    } finally {
      await adminClient.end();
    }

    const sep = url!.includes('?') ? '&' : '?';
    pool = new pg.Pool({ connectionString: `${url}${sep}options=-csearch_path=${schema},public` });
    dir = await mkdtemp(join(tmpdir(), 'muse-m4c-'));

    const client = await pool.connect();
    try { await migrate(client); } finally { client.release(); }

    // 1. Mock Home Assistant server
    const haCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const ha = await listenHttp((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/api/states') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify([{
            entity_id: 'media_player.den_speaker',
            state: 'idle',
            attributes: { friendly_name: 'Den Speaker', supported_features: 1 | 4 | 8 | 4096 | 16384 | 1048576 },
          }]));
          return;
        }
        haCalls.push({ path: req.url ?? '', body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {} });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('[]');
      });
    });
    haSrv = ha.server;

    // 2. Mock Sonos speaker for announcement duck/resume & live radio casting
    const sonosCalls: Array<{ action: string; body: string }> = [];
    const sonos = await listenHttp((req, res) => {
      if (req.url === '/xml/device_description.xml') {
        res.writeHead(200, { 'content-type': 'text/xml' });
        res.end('<root><device><roomName>Patio Sonos</roomName><manufacturer>Sonos, Inc.</manufacturer><modelName>Sonos Move</modelName><UDN>uuid:RINCON_11223344556601400</UDN></device></root>');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        sonosCalls.push({ action: String(req.headers.soapaction ?? ''), body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'text/xml' });
        res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body/></s:Envelope>');
      });
    });
    sonosSrv = sonos.server;

    // 3. Mock live radio stream server (audio, HLS .m3u8 playlist, and malicious HTML endpoint)
    const radio = await listenHttp((req, res) => {
      if (req.url === '/malicious.html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<script>alert(1)</script>');
        return;
      }
      if (req.url === '/live/index.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end([
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
          '#EXTINF:6.0,',
          'seg0.ts',
        ].join('\n'));
        return;
      }
      if (req.url === '/live/seg0.ts') {
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        res.end(Buffer.from('TS-SEGMENT-BYTES'));
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end(Buffer.from('ID3-MOCK-LIVE-RADIO-BYTES'));
    });
    radioSrv = radio.server;

    // Mock Radio Browser directory fetch
    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes('radio-browser.info')) {
        return new Response(JSON.stringify([{
          stationuuid: 'st-kexp',
          name: 'KEXP 90.3 FM',
          url_resolved: `http://127.0.0.1:${radio.port}/stream.mp3`,
          country: 'United States',
          tags: 'indie,alternative,seattle',
          codec: 'MP3',
          bitrate: 128,
          votes: 900,
          clickcount: 1500,
        }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return fetch(input);
    };

    app = await buildApp({ db: pool, fetch: mockFetch, allowLoopbackSpeakers: true });

    // Seed an owned local audio file
    const { rows: [root] } = await pool.query<{ id: string }>(`insert into root_folder (kind, path) values ('music', $1) returning id`, [dir]);
    const { rows: [album] } = await pool.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status, root_folder_id, metadata)
       values ('album', 'Patio Vibes', 2026, now(), 'active', $1, '{"artistName":"Sol"}'::jsonb) returning id`,
      [root!.id],
    );
    const audioPath = join(dir, '01-breeze.flac');
    await writeFile(audioPath, Buffer.from('fLaC' + 'B'.repeat(1024)));
    const { rows: [file1] } = await pool.query<{ id: string }>(
      `insert into file (work_id, path, size, facts) values ($1, $2, 1028, '{}'::jsonb) returning id`,
      [album!.id, audioPath],
    );

    // --- A. Home Assistant Bridge Config, Test, Discovery & Native TTS Announcement ---
    const testHa = await app.inject({
      method: 'POST',
      url: '/api/music/players/homeassistant/test',
      payload: { url: `http://127.0.0.1:${ha.port}`, token: 'llat-secret-token' },
    });
    assert.equal(testHa.statusCode, 200);
    assert.equal(testHa.json().entityCount, 1);

    const saveHa = await app.inject({
      method: 'PUT',
      url: '/api/music/players/homeassistant',
      payload: { enabled: true, url: `http://127.0.0.1:${ha.port}`, token: 'llat-secret-token', ttsEntityId: 'tts.piper' },
    });
    assert.equal(saveHa.statusCode, 200);
    assert.equal(saveHa.json().hasToken, true);
    const haPlayer = (saveHa.json().players as Array<{ id: string; primaryProtocol: string; name: string }>).find((p) => p.primaryProtocol === 'homeassistant');
    assert.ok(haPlayer, 'Saving enabled Home Assistant config should discover media_player entities');
    assert.equal(haPlayer.name, 'Den Speaker');

    // GET never returns raw token, and updating without token preserves it
    const getHa = await app.inject({ method: 'GET', url: '/api/music/players/homeassistant' });
    assert.equal(getHa.statusCode, 200);
    assert.equal(getHa.json().hasToken, true);
    assert.equal('token' in getHa.json(), false);

    const haAnnounce = await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(haPlayer.id)}/announce`,
      payload: { text: 'Front door opened', volume: 0.7, durationSec: 0.5, waitForRestore: true },
    });
    assert.equal(haAnnounce.statusCode, 200);
    assert.equal(haAnnounce.json().nativeAnnounce, true);
    assert.ok(haCalls.some((c) => c.path === '/api/services/tts/speak' && c.body.message === 'Front door opened'));

    // Disabling Home Assistant bridge immediately removes stale discovered HA players
    const disableHa = await app.inject({
      method: 'PUT',
      url: '/api/music/players/homeassistant',
      payload: { enabled: false, url: `http://127.0.0.1:${ha.port}` },
    });
    assert.equal(disableHa.statusCode, 200);
    assert.equal(
      (disableHa.json().players as Array<{ primaryProtocol: string }>).some((p) => p.primaryProtocol === 'homeassistant'),
      false,
      'Disabling Home Assistant bridge must clear discovered HA speakers immediately',
    );

    // --- B. Hardware Speaker Chime Announcement Ducking & Auto-Resume ---
    const staticSonos = await app.inject({
      method: 'POST',
      url: '/api/music/players/static',
      payload: { protocol: 'sonos', name: 'Patio Sonos', host: '127.0.0.1', port: sonos.port },
    });
    assert.equal(staticSonos.statusCode, 201);
    const sonosPlayer = (staticSonos.json().players as Array<{ id: string; primaryProtocol: string }>).find((p) => p.primaryProtocol === 'sonos')!;

    await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(sonosPlayer.id)}/command`,
      payload: {
        action: 'play',
        queue: [{ key: `file:${file1!.id}`, fileId: file1!.id, title: 'Breeze', artist: 'Sol' }],
        queueIndex: 0,
      },
    });
    sonosCalls.length = 0;

    const chimeRes = await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(sonosPlayer.id)}/announce`,
      payload: { chime: true, volume: 0.85, durationSec: 0.5, waitForRestore: true },
    });
    assert.equal(chimeRes.statusCode, 200);
    assert.equal(chimeRes.json().ducked, true);
    assert.ok(sonosCalls.some((c) => c.action.includes('#Pause')));
    assert.ok(sonosCalls.some((c) => c.action.includes('SetVolume') && c.body.includes('<DesiredVolume>85</DesiredVolume>')));
    const uriCalls = sonosCalls.filter((c) => c.action.includes('SetAVTransportURI'));
    assert.ok(uriCalls.length >= 2, 'Expected announcement URI followed by resumed track URI');
    assert.ok(uriCalls[0]!.body.includes('.wav'), 'First URI should be synthesized WAV chime');
    assert.ok(uriCalls[1]!.body.includes('.flac'), 'Second URI should resume interrupted FLAC track');

    // --- C. Muse Connect Browser Announcement over SSE ---
    const sseEvents: unknown[] = [];
    const onEv = (e: { type: string; data: unknown }) => { if (e.type === 'music-connect') sseEvents.push(e.data); };
    events.on('event', onEv);
    try {
      await app.inject({
        method: 'POST',
        url: '/api/music/connect/register',
        payload: { clientId: 'desk_browser_1', name: 'Desk Browser', state: 'playing' },
      });
      const brAnn = await app.inject({
        method: 'POST',
        url: '/api/music/players/connect:desk_browser_1/announce',
        payload: { text: 'Meeting in 5 minutes' },
      });
      assert.equal(brAnn.statusCode, 200);
      assert.ok(sseEvents.some((d) => (d as { kind?: string; text?: string }).kind === 'announce' && (d as { text?: string }).text === 'Meeting in 5 minutes'));
    } finally {
      events.off('event', onEv);
    }

    // --- D. Live Internet Radio Directory, Saved Favorites, Proxy & Multi-Room Casting ---
    const radioSearch = await app.inject({ method: 'GET', url: '/api/music/radio/search?q=kexp' });
    assert.equal(radioSearch.statusCode, 200);
    assert.equal(radioSearch.json().stations.length, 1);
    assert.equal(radioSearch.json().stations[0].name, 'KEXP 90.3 FM');

    const saveStation = await app.inject({
      method: 'POST',
      url: '/api/music/radio/stations',
      payload: {
        stationUuid: 'st-kexp',
        name: 'KEXP 90.3 FM',
        streamUrl: `http://127.0.0.1:${radio.port}/stream.mp3`,
        country: 'United States',
        tags: ['indie', 'seattle'],
        codec: 'MP3',
        bitrate: 128,
      },
    });
    assert.equal(saveStation.statusCode, 201);
    const stationId = saveStation.json().id as string;

    const proxyRes = await app.inject({ method: 'GET', url: `/api/music/radio/proxy/${stationId}` });
    assert.equal(proxyRes.statusCode, 200);
    assert.equal(proxyRes.headers['cache-control'], 'no-store');
    assert.equal(proxyRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(proxyRes.headers['content-security-policy'], "sandbox; default-src 'none'");
    assert.equal(proxyRes.rawPayload.toString('utf8'), 'ID3-MOCK-LIVE-RADIO-BYTES');

    // Relay rejects HTML/active content with HTTP 415
    const htmlRelay = await app.inject({
      method: 'GET',
      url: `/api/music/radio/relay?url=${encodeURIComponent(`http://127.0.0.1:${radio.port}/malicious.html`)}`,
    });
    assert.equal(htmlRelay.statusCode, 415);

    // Relay rewrites HLS .m3u8 relative segment & #EXT-X-KEY URIs to /api/music/radio/relay?url=...
    const hlsRelay = await app.inject({
      method: 'GET',
      url: `/api/music/radio/relay?url=${encodeURIComponent(`http://127.0.0.1:${radio.port}/live/index.m3u8`)}`,
    });
    assert.equal(hlsRelay.statusCode, 200);
    assert.ok(String(hlsRelay.headers['content-type']).includes('mpegurl'));
    const hlsBody = hlsRelay.rawPayload.toString('utf8');
    assert.ok(hlsBody.includes(`/api/music/radio/relay?url=${encodeURIComponent(`http://127.0.0.1:${radio.port}/live/key.bin`)}`));
    assert.ok(hlsBody.includes(`/api/music/radio/relay?url=${encodeURIComponent(`http://127.0.0.1:${radio.port}/live/seg0.ts`)}`));

    // Relay serves HLS MPEG-TS segments with sandboxed headers
    const segRelay = await app.inject({
      method: 'GET',
      url: `/api/music/radio/relay?url=${encodeURIComponent(`http://127.0.0.1:${radio.port}/live/seg0.ts`)}`,
    });
    assert.equal(segRelay.statusCode, 200);
    assert.equal(segRelay.rawPayload.toString('utf8'), 'TS-SEGMENT-BYTES');

    // Cast Live Radio directly to Sonos!
    sonosCalls.length = 0;
    const castRadio = await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(sonosPlayer.id)}/command`,
      payload: {
        action: 'play',
        queue: [{ key: `radio:${stationId}`, title: 'KEXP 90.3 FM', artist: 'Live Radio', streamUrl: `http://127.0.0.1:${radio.port}/stream.mp3` }],
        queueIndex: 0,
      },
    });
    assert.equal(castRadio.statusCode, 200);
    assert.ok(sonosCalls.some((c) => c.action.includes('SetAVTransportURI') && c.body.includes('/stream.mp3')));

    const delStation = await app.inject({ method: 'DELETE', url: `/api/music/radio/stations/${stationId}` });
    assert.equal(delStation.statusCode, 200);
  } finally {
    if (haSrv) await new Promise<void>((r) => haSrv!.close(() => r()));
    if (sonosSrv) await new Promise<void>((r) => sonosSrv!.close(() => r()));
    if (radioSrv) await new Promise<void>((r) => radioSrv!.close(() => r()));
    if (app) await app.close().catch(() => undefined);
    if (pool) await pool.end().catch(() => undefined);
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    if (schemaCreated) {
      const cleanup = new pg.Client({ connectionString: url });
      await cleanup.connect().catch(() => undefined);
      await cleanup.query(`drop schema if exists ${schema} cascade`).catch(() => undefined);
      await cleanup.end().catch(() => undefined);
    }
  }
});
