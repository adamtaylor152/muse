import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { test } from 'node:test';
import {
  AirPlayPlayerProvider,
  assertSafeSpeakerHost,
  BluOsPlayerProvider,
  buildAirPlayPlayBody,
  decodeWsFrame,
  encodeSlimprotoAudg,
  encodeSlimprotoStrm,
  encodeWsTextFrame,
  escapeMpdArg,
  HeosPlayerProvider,
  MpdPlayerProvider,
  MusicCastPlayerProvider,
  parseAirPlayTxt,
  parseSnapcastServerStatus,
  SendspinPlayerProvider,
  SnapcastPlayerProvider,
  SqueezelitePlayerProvider,
  WiiMPlayerProvider,
  type PlayStreamRequest,
} from '../src/index.ts';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const sampleReq: PlayStreamRequest = {
  streamUrl: 'http://192.168.1.5:4000/api/music/players/stream/tok123.flac',
  contentType: 'audio/flac',
  track: {
    key: 't1',
    fileId: '11111111-1111-1111-1111-111111111111',
    title: 'Starlight',
    artist: 'Muse',
    album: 'Black Holes',
    durationMs: 240_000,
  },
  startSec: 24,
  volume: 0.7,
};

function listenHttp(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port });
    });
  });
}

function listenTcp(onConn: (sock: net.Socket) => void): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve) => {
    const server = net.createServer(onConn);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as { port: number }).port });
    });
  });
}

test('AirPlay 1 & 2 TXT parser, play body builder, and live HTTP transport', async () => {
  const parsed = parseAirPlayTxt({
    serviceType: '_raop._tcp.local',
    instanceName: 'AABBCCDDEEFF@Kitchen HomePod._raop._tcp.local',
    targetHost: 'kitchen.local',
    ip: '192.168.1.33',
    port: 7000,
    txt: { am: 'AudioAccessory5,1', srcvers: '690.7', ft: '0x4A7FCA00,0x3C354BD0' },
  });
  assert.equal(parsed.name, 'Kitchen HomePod');
  assert.equal(parsed.mac, 'AABBCCDDEEFF');
  assert.equal(parsed.airplayVersion, 2);
  assert.ok(buildAirPlayPlayBody('http://host/s.flac', 0.1).includes('Start-Position: 0.100000'));

  const seen: Array<{ method: string; url: string; body: string }> = [];
  const { server, port } = await listenHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method ?? '', url: req.url ?? '', body });
      if (req.url === '/info') {
        res.writeHead(200, { 'content-type': 'text/xml' });
        res.end('<plist><dict><key>name</key><string>Studio AirPlay</string><key>model</key><string>HomePod Mini</string><key>deviceid</key><string>11:22:33:44:55:66</string></dict></plist>');
        return;
      }
      res.writeHead(200);
      res.end('OK');
    });
  });

  try {
    // SSRF default policy blocks loopback unless explicitly allowed
    const prodAirPlay = new AirPlayPlayerProvider();
    await assert.rejects(() => prodAirPlay.stop({ protocol: 'airplay', endpointId: 'x', name: 'x', host: '127.0.0.1', port, capabilities: [], lastSeenAt: '' }));

    const airplay = new AirPlayPlayerProvider({ allowLoopback: true });
    const ep = await airplay.probeEndpoint('127.0.0.1', port);
    assert.equal(ep?.name, 'Studio AirPlay');
    assert.equal(ep?.mac, '112233445566');

    const playRes = await airplay.playStream(ep!, sampleReq);
    assert.equal(playRes.positionSec, 24);
    await airplay.pause(ep!);
    await airplay.resume(ep!);
    await airplay.seek(ep!, 42);
    await airplay.setVolume(ep!, 0.55);
    await airplay.setMute(ep!, true);
    await airplay.stop(ep!);

    assert.ok(seen.some((s) => s.url === '/play' && s.body.includes('Content-Location: http://192.168.1.5:4000')));
    assert.ok(seen.some((s) => s.url === '/rate?value=0.000000'));
    assert.ok(seen.some((s) => s.url === '/rate?value=1.000000'));
    assert.ok(seen.some((s) => s.url === '/scrub?position=42.000'));
    assert.ok(seen.some((s) => s.url === '/volume?value=0.550'));
    assert.ok(seen.some((s) => s.url === '/volume?value=0.000'));
    assert.ok(seen.some((s) => s.url === '/stop'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('Sendspin RFC 6455 WebSocket framing and live control + grouping handshake', async () => {
  const wire = encodeWsTextFrame(JSON.stringify({ type: 'ping' }));
  const dec = decodeWsFrame(wire);
  assert.ok(dec);
  assert.equal(dec.opcode, 1);
  assert.equal(dec.payload.toString('utf8'), '{"type":"ping"}');

  const receivedMsgs: Array<Record<string, unknown>> = [];
  const { server, port } = await listenTcp((sock) => {
    let upgraded = false;
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const reqHead = buf.subarray(0, idx).toString('utf8');
        buf = buf.subarray(idx + 4);
        const key = /^sec-websocket-key:\s*([^\r\n]+)/im.exec(reqHead)?.[1]?.trim() ?? '';
        const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
        sock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        upgraded = true;
      }
      while (buf.length >= 2) {
        const f = decodeWsFrame(buf);
        if (!f) break;
        buf = buf.subarray(f.bytesConsumed);
        if (f.opcode === 1) {
          const msg = JSON.parse(f.payload.toString('utf8')) as Record<string, unknown>;
          receivedMsgs.push(msg);
          if (msg.type === 'server/hello') {
            const replyText = JSON.stringify({ type: 'client/hello', payload: { client_id: 'esp-office', name: 'Office Sendspin', product_name: 'ESP32-S3 Voice' } });
            const payload = Buffer.from(replyText, 'utf8');
            const hdr = payload.length < 126
              ? Buffer.from([0x81, payload.length])
              : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
            sock.write(Buffer.concat([hdr, payload]));
          }
        }
      }
    });
  });

  try {
    const sp = new SendspinPlayerProvider({ allowLoopback: true });
    const ep = await sp.probeEndpoint('127.0.0.1', port);
    assert.equal(ep?.name, 'Office Sendspin');
    assert.equal(ep?.model, 'ESP32-S3 Voice');
    await sp.playStream(ep!, sampleReq);
    await sp.setVolume(ep!, 0.8);
    await sp.joinGroup(ep!, { ...ep!, groupId: 'grp-living' });
    await sp.stop(ep!);

    assert.ok(receivedMsgs.some((m) => m.type === 'stream/start'));
    assert.ok(receivedMsgs.some((m) => m.type === 'server/command'));
    assert.ok(receivedMsgs.some((m) => m.type === 'group/update'));
    assert.ok(receivedMsgs.some((m) => m.type === 'stream/clear'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('Snapcast JSON-RPC 2.0 status parsing, volume, mute, and Group.SetClients multi-room sync', async () => {
  const statusFixture = {
    server: {
      groups: [{
        id: 'grp-1',
        stream_id: 'Muse',
        clients: [
          { id: 'c1', connected: true, host: { name: 'Kitchen', ip: '192.168.1.60', mac: 'aa:11:22:33:44:55' }, config: { name: 'Kitchen Snap', volume: { percent: 70, muted: false } } },
          { id: 'c2', connected: true, host: { name: 'Patio', ip: '192.168.1.61', mac: 'bb:11:22:33:44:55' }, config: { name: 'Patio Snap', volume: { percent: 50, muted: false } } },
        ],
      }],
    },
  };
  const parsedClients = parseSnapcastServerStatus(statusFixture);
  assert.equal(parsedClients.length, 2);
  assert.equal(parsedClients[0]!.mac, 'AA1122334455');

  const rpcMethods: string[] = [];
  const { server, port } = await listenTcp((sock) => {
    let acc = '';
    sock.on('data', (chunk) => {
      acc += chunk.toString('utf8');
      let nl: number;
      while ((nl = acc.indexOf('\n')) >= 0) {
        const line = acc.slice(0, nl).trim();
        acc = acc.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as { id: number; method: string };
        rpcMethods.push(req.method);
        const result = req.method === 'Server.GetStatus' ? statusFixture : { ok: true };
        sock.write(`${JSON.stringify({ id: req.id, jsonrpc: '2.0', result })}\r\n`);
      }
    });
  });

  try {
    const snap = new SnapcastPlayerProvider({ allowLoopback: true });
    const ep = await snap.probeEndpoint('127.0.0.1', port);
    assert.equal(ep?.name, 'Kitchen Snap');
    assert.equal(ep?.mac, 'AA1122334455');
    await snap.playStream(ep!, sampleReq);
    await snap.setVolume(ep!, 0.65);
    await snap.setMute(ep!, true);
    await snap.leaveGroup(ep!);
    assert.ok(rpcMethods.includes('Group.SetStream'));
    assert.ok(rpcMethods.includes('Client.SetVolume'));
    assert.ok(rpcMethods.includes('Group.SetClients'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('Squeezelite Slimproto binary strm/audg frames and Lyrion/LMS JSON-RPC + sync', async () => {
  const strm = encodeSlimprotoStrm({ command: 's', format: 'f', serverPort: 4000, serverIp: '192.168.1.2', httpPath: '/stream/t.flac' });
  assert.equal(strm.subarray(2, 6).toString('ascii'), 'strm');
  assert.equal(strm.subarray(6, 7).toString('ascii'), 's');
  assert.ok(strm.toString('utf8').includes('GET /stream/t.flac HTTP/1.0'));

  const audg = encodeSlimprotoAudg(0.5, false);
  assert.equal(audg.subarray(2, 6).toString('ascii'), 'audg');
  assert.equal(audg.readUInt32BE(16), 32768);

  const lmsCalls: Array<[string, Array<string | number>]> = [];
  const { server, port } = await listenHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { params: [string, Array<string | number>] };
      lmsCalls.push(body.params);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.params[1][0] === 'players') {
        res.end(JSON.stringify({ result: { players_loop: [{ playerid: 'de:ad:be:ef:00:01', name: 'Office Pi', ip: '192.168.1.77:51000', modelname: 'Squeezelite', connected: 1 }] } }));
        return;
      }
      res.end(JSON.stringify({ result: {} }));
    });
  });

  try {
    const sq = new SqueezelitePlayerProvider({ allowLoopback: true });
    const ep = await sq.probeEndpoint('127.0.0.1', port);
    assert.equal(ep?.name, 'Office Pi');
    assert.equal(ep?.mac, 'DEADBEEF0001');
    await sq.playStream(ep!, sampleReq);
    await sq.setVolume(ep!, 0.42);
    await sq.joinGroup({ ...ep!, metadata: { ...ep!.metadata, lmsPlayerId: 'aa:bb:cc:dd:ee:02' } }, ep!);
    await sq.leaveGroup(ep!);
    assert.ok(lmsCalls.some(([, cmd]) => cmd[0] === 'playlist' && cmd[1] === 'play'));
    assert.ok(lmsCalls.some(([, cmd]) => cmd[0] === 'time' && cmd[1] === 24));
    assert.ok(lmsCalls.some(([, cmd]) => cmd[0] === 'mixer' && cmd[1] === 'volume' && cmd[2] === 42));
    assert.ok(lmsCalls.some(([, cmd]) => cmd[0] === 'sync' && cmd[1] === 'aa:bb:cc:dd:ee:02'));
    assert.ok(lmsCalls.some(([, cmd]) => cmd[0] === 'sync' && cmd[1] === '-'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('Specialist Hi-Fi providers: WiiM/LinkPlay, HEOS, BluOS, MusicCast, and MPD', async () => {
  // Verify shared SSRF host protection blocks cloud metadata & loopback by default
  await assert.rejects(() => assertSafeSpeakerHost('169.254.169.254'));
  await assert.rejects(() => assertSafeSpeakerHost('127.0.0.1'));
  assert.equal(escapeMpdArg('http://host/a "b"\r\n'), '"http://host/a \\"b\\""');

  // 1. WiiM / LinkPlay mock
  const wiimCmds: string[] = [];
  const wiimSrv = await listenHttp((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const cmd = u.searchParams.get('command') ?? '';
    wiimCmds.push(cmd);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (cmd === 'getStatusEx') {
      res.end(JSON.stringify({ DeviceName: 'WiiM Pro Plus', MAC: 'AA:BB:CC:11:22:33', project: 'WiiM_Pro_Plus', uuid: 'wiim-uuid-1' }));
      return;
    }
    res.end('OK');
  });

  // 2. HEOS TCP CLI mock
  const heosCmds: string[] = [];
  const heosSrv = await listenTcp((sock) => {
    let acc = '';
    sock.on('data', (chunk) => {
      acc += chunk.toString('utf8');
      let nl: number;
      while ((nl = acc.indexOf('\n')) >= 0) {
        const line = acc.slice(0, nl).trim();
        acc = acc.slice(nl + 1);
        if (!line) continue;
        heosCmds.push(line);
        if (line.includes('player/get_players')) {
          sock.write(`${JSON.stringify({ heos: { command: 'player/get_players', result: 'success' }, payload: [{ name: 'Denon AVR', pid: 4201, model: 'AVR-X3800H', ip: '127.0.0.1' }] })}\r\n`);
        } else {
          sock.write(`${JSON.stringify({ heos: { command: line, result: 'success', message: '' } })}\r\n`);
        }
      }
    });
  });

  // 3. BluOS HTTP mock
  const bluosPaths: string[] = [];
  const bluosSrv = await listenHttp((req, res) => {
    bluosPaths.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'text/xml' });
    if (req.url === '/SyncStatus') {
      res.end('<SyncStatus name="Bluesound Node" mac="CC:DD:EE:11:22:33" modelName="NODE N130" brand="Bluesound"/>');
      return;
    }
    res.end('<state>play</state>');
  });

  // 4. Yamaha MusicCast YXC mock
  const yxcPaths: string[] = [];
  const yxcSrv = await listenHttp((req, res) => {
    yxcPaths.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.includes('getDeviceInfo')) {
      res.end(JSON.stringify({ response_code: 0, device_id: '00A0DED12345', model_name: 'RX-V6A' }));
      return;
    }
    if (req.url?.includes('getStatus')) {
      res.end(JSON.stringify({ response_code: 0, max_volume: 161 }));
      return;
    }
    res.end(JSON.stringify({ response_code: 0 }));
  });

  // 5. MPD TCP mock
  const mpdCmds: string[] = [];
  const mpdSrv = await listenTcp((sock) => {
    sock.write('OK MPD 0.23.5\n');
    let acc = '';
    sock.on('data', (chunk) => {
      acc += chunk.toString('utf8');
      if (acc.includes('command_list_end\n') || (!acc.includes('command_list_begin') && acc.includes('\n'))) {
        mpdCmds.push(acc.trim());
        acc = '';
        sock.write('OK\n');
      }
    });
  });

  try {
    // WiiM
    const wiim = new WiiMPlayerProvider({ allowLoopback: true });
    const wEp = await wiim.probeEndpoint('127.0.0.1', wiimSrv.port);
    assert.equal(wEp?.name, 'WiiM Pro Plus');
    assert.equal(wEp?.mac, 'AABBCC112233');
    await wiim.playStream(wEp!, sampleReq);
    await wiim.setVolume(wEp!, 0.6);
    await wiim.leaveGroup(wEp!);
    assert.ok(wiimCmds.some((c) => c.startsWith('setPlayerCmd:play:')));
    assert.ok(wiimCmds.includes('setPlayerCmd:vol:60'));
    assert.ok(wiimCmds.includes('multiroom:Ungroup'));

    // HEOS
    const heos = new HeosPlayerProvider({ allowLoopback: true });
    const hEp = await heos.probeEndpoint('127.0.0.1', heosSrv.port);
    assert.equal(hEp?.name, 'Denon AVR');
    await heos.playStream(hEp!, sampleReq);
    await heos.setVolume(hEp!, 0.5);
    await heos.joinGroup({ ...hEp!, metadata: { pid: '4202' } }, hEp!);
    assert.ok(heosCmds.some((c) => c.includes('browse/play_stream?pid=4201')));
    assert.ok(heosCmds.some((c) => c.includes('player/set_volume?pid=4201&level=50')));
    assert.ok(heosCmds.some((c) => c.includes('group/set_group?pid=4201,4202')));

    // BluOS
    const bluos = new BluOsPlayerProvider({ allowLoopback: true });
    const bEp = await bluos.probeEndpoint('127.0.0.1', bluosSrv.port);
    assert.equal(bEp?.name, 'Bluesound Node');
    assert.equal(bEp?.mac, 'CCDDEE112233');
    await bluos.playStream(bEp!, sampleReq);
    await bluos.setVolume(bEp!, 0.75);
    await bluos.joinGroup({ ...bEp!, host: '192.168.1.99' }, bEp!);
    assert.ok(bluosPaths.some((p) => p.startsWith('/Play?url=') && p.includes('seek=24')));
    assert.ok(bluosPaths.includes('/Volume?level=75'));
    assert.ok(bluosPaths.some((p) => p.startsWith('/AddSlave?slave=192.168.1.99')));

    // MusicCast
    const mc = new MusicCastPlayerProvider({ allowLoopback: true });
    const mEp = await mc.probeEndpoint('127.0.0.1', yxcSrv.port, 'Living Room AVR');
    assert.equal(mEp?.model, 'RX-V6A');
    assert.equal(mEp?.mac, '00A0DED12345');
    await mc.setVolume(mEp!, 0.5);
    await mc.pause(mEp!);
    assert.ok(yxcPaths.includes('/YamahaExtendedControl/v1/main/setVolume?volume=81'));
    assert.ok(yxcPaths.includes('/YamahaExtendedControl/v1/netusb/setPlayback?playback=pause'));

    // MPD
    const mpd = new MpdPlayerProvider({ allowLoopback: true });
    const mpdEp = await mpd.probeEndpoint('127.0.0.1', mpdSrv.port, 'Pi HiFiBerry');
    assert.equal(mpdEp?.name, 'Pi HiFiBerry');
    await mpd.playStream(mpdEp!, sampleReq);
    await mpd.setVolume(mpdEp!, 0.8);
    await mpd.pause(mpdEp!);
    assert.ok(mpdCmds.some((c) => c.includes('add "http://192.168.1.5:4000/api/music/players/stream/tok123.flac"')));
    assert.ok(mpdCmds.includes('seekcur 24'));
    assert.ok(mpdCmds.includes('setvol 80'));
    assert.ok(mpdCmds.includes('pause 1'));
  } finally {
    await Promise.all([
      new Promise<void>((r) => wiimSrv.server.close(() => r())),
      new Promise<void>((r) => heosSrv.server.close(() => r())),
      new Promise<void>((r) => bluosSrv.server.close(() => r())),
      new Promise<void>((r) => yxcSrv.server.close(() => r())),
      new Promise<void>((r) => mpdSrv.server.close(() => r())),
    ]);
  }
});
