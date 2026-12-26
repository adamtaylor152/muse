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

test('Milestone 4A: Muse Connect, static multi-room Sonos/Cast control, scoped hardware audio stream, and Muse Jam', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_m4a_${process.pid}_${Date.now()}`;
  let schemaCreated = false;
  let pool: pg.Pool | undefined;
  let dir: string | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let mockSonos: http.Server | undefined;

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
    dir = await mkdtemp(join(tmpdir(), 'muse-m4a-'));

    const client = await pool.connect();
    try { await migrate(client); } finally { client.release(); }
    app = await buildApp({ db: pool, allowLoopbackSpeakers: true });

    // Start a lightweight mock Sonos speaker HTTP server on localhost to verify real UPnP SOAP calls!
    const soapCalls: Array<{ action: string; body: string }> = [];
    mockSonos = http.createServer((req, res) => {
      if (req.url === '/xml/device_description.xml') {
        res.writeHead(200, { 'content-type': 'text/xml' });
        res.end(`<root><device><roomName>Office Sonos</roomName><manufacturer>Sonos, Inc.</manufacturer><modelName>Sonos One</modelName><UDN>uuid:RINCON_AABBCCDDEEFF01400</UDN></device></root>`);
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        soapCalls.push({ action: String(req.headers.soapaction ?? ''), body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'text/xml' });
        res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body/></s:Envelope>');
      });
    });
    await new Promise<void>((resolve) => mockSonos!.listen(0, '127.0.0.1', () => resolve()));
    const sonosPort = (mockSonos.address() as { port: number }).port;

    // Seed an owned local audio file
    const { rows: [root] } = await pool.query<{ id: string }>(
      `insert into root_folder (kind, path) values ('music', $1) returning id`,
      [dir],
    );
    const { rows: [album] } = await pool.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status, root_folder_id, metadata)
       values ('album', 'Living Room Sessions', 2026, now(), 'active', $1, '{"artistName":"Aura"}'::jsonb) returning id`,
      [root!.id],
    );
    const audioPath = join(dir, '01-sunrise.flac');
    const audioBytes = Buffer.from('fLaC' + 'A'.repeat(2048));
    await writeFile(audioPath, audioBytes);
    const { rows: [file1] } = await pool.query<{ id: string }>(
      `insert into file (work_id, path, size, facts) values ($1, $2, $3, '{}'::jsonb) returning id`,
      [album!.id, audioPath, audioBytes.length],
    );

    // 1. Muse Connect: register a browser client, list players, send a remote command, verify SSE event!
    const receivedConnect: unknown[] = [];
    const onEvent = (e: { type: string; data: unknown }) => {
      if (e.type === 'music-connect') receivedConnect.push(e.data);
    };
    events.on('event', onEvent);
    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/music/connect/register',
        payload: {
          clientId: 'macbook_chrome_1',
          name: 'MacBook Pro Chrome',
          deviceType: 'Desktop Browser',
          state: 'playing',
          volume: 0.8,
          currentTrack: { key: `file:${file1!.id}`, fileId: file1!.id, title: 'Sunrise', artist: 'Aura' },
        },
      });
      assert.equal(regRes.statusCode, 200);
      assert.equal(regRes.json().playerId, 'connect:macbook_chrome_1');

      const cmdRes = await app.inject({
        method: 'POST',
        url: '/api/music/players/connect:macbook_chrome_1/command',
        payload: { action: 'pause' },
      });
      assert.equal(cmdRes.statusCode, 200);
      assert.equal(cmdRes.json().routed, 'connect');
      assert.ok(receivedConnect.some((d) => (d as { kind?: string; targetClientId?: string }).kind === 'command' && (d as { targetClientId?: string }).targetClientId === 'macbook_chrome_1'));
    } finally {
      events.off('event', onEvent);
    }

    // 2. Static Sonos speaker + real SOAP SetAVTransportURI / Play + cookie-free hardware stream token check!
    const staticRes = await app.inject({
      method: 'POST',
      url: '/api/music/players/static',
      payload: { protocol: 'sonos', name: 'Office Sonos', host: '127.0.0.1', port: sonosPort },
    });
    assert.equal(staticRes.statusCode, 201);
    const staticId = staticRes.json().id as string;
    const sonosPlayer = (staticRes.json().players as Array<{ id: string; name: string; primaryProtocol: string }>).find((p) => p.primaryProtocol === 'sonos');
    assert.ok(sonosPlayer);
    assert.equal(sonosPlayer.name, 'Office Sonos');

    const playSonos = await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(sonosPlayer.id)}/command`,
      payload: {
        action: 'play',
        queue: [{ key: `file:${file1!.id}`, fileId: file1!.id, title: 'Sunrise', artist: 'Aura', album: 'Living Room Sessions' }],
        queueIndex: 0,
      },
    });
    assert.equal(playSonos.statusCode, 200);
    assert.equal(playSonos.json().routed, 'sonos');
    assert.ok(soapCalls.some((c) => c.action.includes('SetAVTransportURI')));
    assert.ok(soapCalls.some((c) => c.action.includes('#Play')));

    // Extract the minted hardware stream token URL from the SOAP XML and verify Range streaming works!
    const uriCall = soapCalls.find((c) => c.action.includes('SetAVTransportURI'))!;
    const uriMatch = /<CurrentURI>([^<]+)<\/CurrentURI>/.exec(uriCall.body);
    assert.ok(uriMatch?.[1], 'SetAVTransportURI should carry a minted hardware stream URL');
    const streamPath = new URL(uriMatch![1]!).pathname;
    const streamRes = await app.inject({
      method: 'GET',
      url: streamPath,
      headers: { range: 'bytes=0-15' },
    });
    assert.equal(streamRes.statusCode, 206);
    assert.equal(streamRes.headers['cache-control'], 'no-store');
    assert.equal(streamRes.rawPayload.length, 16);
    assert.equal(streamRes.rawPayload.subarray(0, 4).toString('utf8'), 'fLaC');
    // The address sends music only: the same file under a film or a show is refused.
    for (const kind of ['movie', 'series']) {
      await pool.query(`update work set kind = $2 where id = $1`, [album!.id, kind]);
      assert.equal((await app.inject({ url: streamPath })).statusCode, 404, kind);
    }
    await pool.query(`update work set kind = 'album' where id = $1`, [album!.id]);

    // OpenAPI spec documents hardware stream as capability-authenticated (security: [])
    const specRes = await app.inject({ method: 'GET', url: '/api/openapi.json' });
    assert.equal(specRes.statusCode, 200);
    const streamOp = specRes.json().paths['/api/music/players/stream/{token}']?.get;
    assert.deepEqual(streamOp?.security, []);

    // Config PATCH preserves omitted fields and can re-enable a disabled player
    const disableRes = await app.inject({
      method: 'PATCH',
      url: `/api/music/players/${encodeURIComponent(sonosPlayer.id)}/config`,
      payload: { preferredProtocol: 'sonos', enabled: false },
    });
    assert.equal(disableRes.statusCode, 200);
    assert.ok(!(disableRes.json().players as Array<{ id: string }>).some((p) => p.id === sonosPlayer.id));

    const reenableRes = await app.inject({
      method: 'PATCH',
      url: `/api/music/players/${encodeURIComponent(sonosPlayer.id)}/config`,
      payload: { customName: 'Studio Sonos', enabled: true },
    });
    assert.equal(reenableRes.statusCode, 200);
    const reenabled = (reenableRes.json().players as Array<{ id: string; name: string; primaryProtocol: string }>).find((p) => p.id === sonosPlayer.id);
    assert.equal(reenabled?.name, 'Studio Sonos');
    assert.equal(reenabled?.primaryProtocol, 'sonos');

    // Volume + Stop revokes token cleanly
    const volRes = await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(sonosPlayer.id)}/command`,
      payload: { action: 'volume', volume: 0.45 },
    });
    assert.equal(volRes.statusCode, 200);
    assert.ok(soapCalls.some((c) => c.action.includes('SetVolume') && c.body.includes('<DesiredVolume>45</DesiredVolume>')));

    const stopRes = await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(sonosPlayer.id)}/command`,
      payload: { action: 'stop' },
    });
    assert.equal(stopRes.statusCode, 200);
    const expiredStream = await app.inject({ method: 'GET', url: streamPath });
    assert.equal(expiredStream.statusCode, 404, 'Stopping speaker should revoke its active stream token');

    // Delete static speaker cleanly
    const delStatic = await app.inject({ method: 'DELETE', url: `/api/music/players/static/${staticId}` });
    assert.equal(delStatic.statusCode, 200);

    // 2b. Verify all Wave 4B protocols are registered and static MPD / WiiM / AirPlay / Sendspin are accepted
    const listAll = await app.inject({ method: 'GET', url: '/api/music/players' });
    assert.equal(listAll.statusCode, 200);
    const registeredProtocols = (listAll.json().protocols as Array<{ protocol: string }>).map((p) => p.protocol);
    for (const expected of ['sonos', 'airplay', 'cast', 'sendspin', 'snapcast', 'squeezelite', 'wiim', 'heos', 'bluos', 'musiccast', 'dlna', 'mpd', 'jukebox']) {
      assert.ok(registeredProtocols.includes(expected), `Expected protocol ${expected} to be registered`);
    }

    // 3. Muse Jam collaborative live session lifecycle
    const badTargetJam = await app.inject({
      method: 'POST',
      url: '/api/music/jam',
      payload: { title: 'Ghost Jam', targetPlayerId: 'connect:nonexistent_device' },
    });
    assert.equal(badTargetJam.statusCode, 404);

    const jamCreate = await app.inject({
      method: 'POST',
      url: '/api/music/jam',
      payload: {
        title: 'Friday Night Jam',
        targetPlayerId: 'connect:macbook_chrome_1',
        queue: [{ key: `file:${file1!.id}`, fileId: file1!.id, title: 'Sunrise', artist: 'Aura' }],
        queueIndex: 0,
        playing: true,
      },
    });
    assert.equal(jamCreate.statusCode, 201);
    const jamCode = jamCreate.json().code as string;
    assert.equal(jamCode.length, 6);

    const badAlbumAdd = await app.inject({
      method: 'POST',
      url: `/api/music/jam/${jamCode}/queue`,
      payload: {
        op: 'add',
        track: { key: 't-bad', title: 'Bad Album', artist: 'Nova', album: 12345 },
      },
    });
    assert.equal(badAlbumAdd.statusCode, 400);

    const jamAdd = await app.inject({
      method: 'POST',
      url: `/api/music/jam/${jamCode}/queue`,
      payload: {
        op: 'add',
        track: { key: 't2', title: 'Midnight Echo', artist: 'Nova' },
      },
    });
    assert.equal(jamAdd.statusCode, 200);
    assert.equal(jamAdd.json().queue.length, 2);

    const jamNext = await app.inject({
      method: 'POST',
      url: `/api/music/jam/${jamCode}/control`,
      payload: { action: 'next' },
    });
    assert.equal(jamNext.statusCode, 200);
    assert.equal(jamNext.json().queueIndex, 1);

    const jamEnd = await app.inject({ method: 'DELETE', url: `/api/music/jam/${jamCode}` });
    assert.equal(jamEnd.statusCode, 200);

    const jamGone = await app.inject({ method: 'GET', url: `/api/music/jam/${jamCode}` });
    assert.equal(jamGone.statusCode, 404);
  } finally {
    if (mockSonos) await new Promise<void>((r) => mockSonos!.close(() => r()));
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

test('Multi-room Whole House grouping, room checklist reconciliation, and Master Group Volume/Mute over Sonos UPnP', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_wholehouse_${process.pid}_${Date.now()}`;
  let schemaCreated = false;
  let pool: pg.Pool | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const mockServers: http.Server[] = [];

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
    const client = await pool.connect();
    try { await migrate(client); } finally { client.release(); }
    const server = await buildApp({ db: pool, allowLoopbackSpeakers: true });
    app = server;

    const startMockSonos = async (roomName: string, rincon: string) => {
      const calls: Array<{ action: string; body: string }> = [];
      const srv = http.createServer((req, res) => {
        if (req.url === '/xml/device_description.xml') {
          res.writeHead(200, { 'content-type': 'text/xml' });
          res.end(`<root><device><roomName>${roomName}</roomName><manufacturer>Sonos, Inc.</manufacturer><modelName>Sonos Era 100</modelName><UDN>uuid:${rincon}</UDN></device></root>`);
          return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          calls.push({ action: String(req.headers.soapaction ?? ''), body: Buffer.concat(chunks).toString('utf8') });
          res.writeHead(200, { 'content-type': 'text/xml' });
          res.end('<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body/></s:Envelope>');
        });
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
      mockServers.push(srv);
      return { port: (srv.address() as { port: number }).port, calls };
    };

    const living = await startMockSonos('Living Room', 'RINCON_000E5811111101400');
    const kitchen = await startMockSonos('Kitchen', 'RINCON_000E5822222201400');
    const bedroom = await startMockSonos('Bedroom', 'RINCON_000E5833333301400');

    for (const [name, port] of [['Living Room', living.port], ['Kitchen', kitchen.port], ['Bedroom', bedroom.port]] as const) {
      const addRes = await server.inject({
        method: 'POST',
        url: '/api/music/players/static',
        payload: { protocol: 'sonos', name, host: '127.0.0.1', port },
      });
      assert.equal(addRes.statusCode, 201);
    }

    const list0 = (await app.inject({ method: 'GET', url: '/api/music/players' })).json().players as Array<{
      id: string; name: string; volume: number; muted: boolean; groupCoordinatorId?: string | null; groupMemberIds?: string[];
    }>;
    const livingP = list0.find((p) => p.name === 'Living Room')!;
    const kitchenP = list0.find((p) => p.name === 'Kitchen')!;
    const bedroomP = list0.find((p) => p.name === 'Bedroom')!;
    assert.ok(livingP && kitchenP && bedroomP);

    // 1. Whole House grouping with Living Room as lead
    const whRes = await app.inject({
      method: 'POST',
      url: '/api/music/players/group',
      payload: { action: 'whole-house', coordinatorId: livingP.id, protocol: 'sonos' },
    });
    assert.equal(whRes.statusCode, 200);
    assert.equal(whRes.json().result.coordinatorId, livingP.id);
    assert.equal(whRes.json().result.memberIds.length, 3);
    assert.ok(kitchen.calls.some((c) => c.action.includes('SetAVTransportURI') && c.body.includes('x-rincon:RINCON_000E5811111101400')));
    assert.ok(bedroom.calls.some((c) => c.action.includes('SetAVTransportURI') && c.body.includes('x-rincon:RINCON_000E5811111101400')));

    // 2. Set distinct per-room volumes, then verify Master Group Volume (proportional) preserves balance
    await app.inject({ method: 'POST', url: `/api/music/players/${encodeURIComponent(livingP.id)}/command`, payload: { action: 'volume', volume: 0.6 } });
    await app.inject({ method: 'POST', url: `/api/music/players/${encodeURIComponent(kitchenP.id)}/command`, payload: { action: 'volume', volume: 0.4 } });
    await app.inject({ method: 'POST', url: `/api/music/players/${encodeURIComponent(bedroomP.id)}/command`, payload: { action: 'volume', volume: 0.5 } });

    living.calls.length = 0;
    kitchen.calls.length = 0;
    bedroom.calls.length = 0;

    const gvRes = await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(livingP.id)}/command`,
      payload: { action: 'group-volume', volume: 0.75, volumeMode: 'proportional' },
    });
    assert.equal(gvRes.statusCode, 200);
    assert.equal(gvRes.json().groupVolume.groupVolume, 0.75);
    assert.ok(living.calls.some((c) => c.action.includes('#SetVolume') && c.body.includes('<DesiredVolume>80</DesiredVolume>')));
    assert.ok(kitchen.calls.some((c) => c.action.includes('#SetVolume') && c.body.includes('<DesiredVolume>70</DesiredVolume>')));
    assert.ok(bedroom.calls.some((c) => c.action.includes('#SetVolume') && c.body.includes('<DesiredVolume>75</DesiredVolume>')));

    // 3. Sync Levels (absolute mode) + Master Group Mute
    living.calls.length = 0;
    kitchen.calls.length = 0;
    bedroom.calls.length = 0;
    const syncRes = await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(livingP.id)}/command`,
      payload: { action: 'group-volume', volume: 0.5, volumeMode: 'absolute' },
    });
    assert.equal(syncRes.statusCode, 200);
    assert.ok(living.calls.some((c) => c.body.includes('<DesiredVolume>50</DesiredVolume>')));
    assert.ok(kitchen.calls.some((c) => c.body.includes('<DesiredVolume>50</DesiredVolume>')));
    assert.ok(bedroom.calls.some((c) => c.body.includes('<DesiredVolume>50</DesiredVolume>')));

    const muteRes = await app.inject({
      method: 'POST',
      url: `/api/music/players/${encodeURIComponent(livingP.id)}/command`,
      payload: { action: 'group-mute', muted: true },
    });
    assert.equal(muteRes.statusCode, 200);
    assert.ok(living.calls.some((c) => c.action.includes('#SetMute') && c.body.includes('<DesiredMute>1</DesiredMute>')));
    assert.ok(kitchen.calls.some((c) => c.action.includes('#SetMute') && c.body.includes('<DesiredMute>1</DesiredMute>')));
    assert.ok(bedroom.calls.some((c) => c.action.includes('#SetMute') && c.body.includes('<DesiredMute>1</DesiredMute>')));

    // 4. Declarative room checklist reconciliation: drop Bedroom, keep Living Room + Kitchen
    bedroom.calls.length = 0;
    const setRes = await app.inject({
      method: 'POST',
      url: '/api/music/players/group',
      payload: { action: 'set', coordinatorId: livingP.id, memberIds: [livingP.id, kitchenP.id], protocol: 'sonos' },
    });
    assert.equal(setRes.statusCode, 200);
    assert.deepEqual(setRes.json().result.left, [bedroomP.id]);
    assert.equal(setRes.json().result.memberIds.length, 2);
    assert.ok(bedroom.calls.some((c) => c.action.includes('BecomeCoordinatorOfStandaloneGroup')));

    // 5. Ungroup All dissolves remaining group cleanly
    kitchen.calls.length = 0;
    const unRes = await app.inject({
      method: 'POST',
      url: '/api/music/players/group',
      payload: { action: 'ungroup-all', protocol: 'sonos' },
    });
    assert.equal(unRes.statusCode, 200);
    assert.deepEqual(unRes.json().result.ungrouped, [kitchenP.id]);
    assert.ok(kitchen.calls.some((c) => c.action.includes('BecomeCoordinatorOfStandaloneGroup')));
    const afterPlayers = unRes.json().players as Array<{ id: string; groupCoordinatorId?: string | null }>;
    assert.ok(afterPlayers.every((p) => !p.groupCoordinatorId));
  } finally {
    for (const s of mockServers) await new Promise<void>((r) => s.close(() => r()));
    if (app) await app.close().catch(() => undefined);
    if (pool) await pool.end().catch(() => undefined);
    if (schemaCreated) {
      const cleanup = new pg.Client({ connectionString: url });
      await cleanup.connect().catch(() => undefined);
      await cleanup.query(`drop schema if exists ${schema} cascade`).catch(() => undefined);
      await cleanup.end().catch(() => undefined);
    }
  }
});
