// Sendspin (Open Home / ESPHome Open Synchronized Audio) provider:
// mDNS `_sendspin._tcp.local` & `_sendspin-client._tcp.local` discovery +
// pure-Node RFC 6455 WebSocket JSON control client with synchronized multi-room grouping.
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { mdnsBrowse } from '../mdns.ts';
import { assertSafeSpeakerHost, type SafeNetOptions } from '../net.ts';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Encodes a masked client-to-server RFC 6455 WebSocket text frame. */
export function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x81; // FIN + text opcode
    header[1] = 0x80 | len; // MASK bit + 7-bit length
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
}

/** Decodes one server-to-client RFC 6455 WebSocket frame from `buf`, returning null if incomplete. */
export function decodeWsFrame(buf: Buffer): { opcode: number; payload: Buffer; bytesConsumed: number } | null {
  if (buf.length < 2) return null;
  const opcode = buf[0]! & 0x0f;
  const masked = (buf[1]! & 0x80) !== 0;
  let len = buf[1]! & 0x7f;
  let pos = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    pos = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    const bigLen = buf.readBigUInt64BE(2);
    if (bigLen > BigInt(4 * 1024 * 1024)) throw new Error('Oversized Sendspin WebSocket frame');
    len = Number(bigLen);
    pos = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < pos + maskLen + len) return null;
  const dataStart = pos + maskLen;
  const raw = buf.subarray(dataStart, dataStart + len);
  if (!masked) {
    return { opcode, payload: Buffer.from(raw), bytesConsumed: dataStart + len };
  }
  const mask = buf.subarray(pos, dataStart);
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    out[i] = raw[i]! ^ mask[i & 3]!;
  }
  return { opcode, payload: out, bytesConsumed: dataStart + len };
}

/**
 * Connects to a Sendspin speaker over RFC 6455 WebSocket, performs the Sendspin handshake,
 * sends a control message, and awaits an acknowledgement frame.
 */
async function sendSendspinMessage(
  host: string,
  port: number,
  path: string,
  messages: Array<Record<string, unknown>>,
  opts: SafeNetOptions & { timeoutMs?: number; expectReply?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  await assertSafeSpeakerHost(host, opts);
  const timeoutMs = opts.timeoutMs ?? 4500;
  const expectReply = opts.expectReply ?? true;
  const wsPath = path.startsWith('/') ? path : `/${path}`;
  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');

  return new Promise<Record<string, unknown> | null>((resolve, reject) => {
    let settled = false;
    let upgraded = false;
    let rxBuf = Buffer.alloc(0);
    const sock = net.createConnection({ host, port });

    const done = (err?: Error, reply?: Record<string, unknown> | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.end(); sock.destroy(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(reply ?? null);
    };

    const timer = setTimeout(() => done(new Error(`Sendspin speaker ${host}:${port} timed out`)), timeoutMs);
    sock.on('error', (err) => done(err));
    sock.on('connect', () => {
      const req = [
        `GET ${wsPath} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Protocol: sendspin',
        '',
        '',
      ].join('\r\n');
      sock.write(req, 'utf8');
    });

    sock.on('data', (chunk: Buffer) => {
      try {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        if (!upgraded) {
          const idx = rxBuf.indexOf('\r\n\r\n');
          if (idx < 0) {
            if (rxBuf.length > 16384) done(new Error('Sendspin handshake header too large'));
            return;
          }
          const head = rxBuf.subarray(0, idx).toString('utf8');
          rxBuf = rxBuf.subarray(idx + 4);
          if (!/^HTTP\/1\.1\s+101\b/i.test(head)) {
            done(new Error(`Sendspin WebSocket upgrade failed: ${head.split('\r\n')[0] ?? 'unknown'}`));
            return;
          }
          const acceptMatch = /^sec-websocket-accept:\s*([^\r\n]+)/im.exec(head);
          if (acceptMatch?.[1] && acceptMatch[1].trim() !== expectedAccept) {
            done(new Error('Sendspin WebSocket Sec-WebSocket-Accept mismatch'));
            return;
          }
          upgraded = true;
          for (const m of messages) {
            sock.write(encodeWsTextFrame(JSON.stringify(m)));
          }
          if (!expectReply) {
            done(undefined, null);
            return;
          }
        }

        while (rxBuf.length >= 2) {
          const frame = decodeWsFrame(rxBuf);
          if (!frame) break;
          rxBuf = rxBuf.subarray(frame.bytesConsumed);
          if (frame.opcode === 0x8) {
            done(new Error('Sendspin speaker closed WebSocket connection'));
            return;
          }
          if (frame.opcode === 0x9) {
            // Respond to Ping with masked Pong
            sock.write(Buffer.from([0x8a, 0x80, 0, 0, 0, 0]));
            continue;
          }
          if (frame.opcode === 0x1) {
            let parsed: unknown;
            try { parsed = JSON.parse(frame.payload.toString('utf8')); } catch { continue; }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
            const obj = parsed as Record<string, unknown>;
            if (obj.type === 'error') {
              done(new Error(String((obj.payload as { message?: string } | undefined)?.message ?? 'Sendspin error')));
              return;
            }
            done(undefined, obj);
            return;
          }
        }
      } catch (err) {
        done(err instanceof Error ? err : new Error('Sendspin protocol error'));
      }
    });
  });
}

export class SendspinPlayerProvider implements PlayerProvider {
  readonly protocol = 'sendspin' as const;
  readonly label = 'Sendspin (Open Home)';
  private readonly allowLoopback: boolean;

  constructor(opts: SafeNetOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  private wsPath(ep: DiscoveredEndpoint): string {
    return ep.metadata?.wsPath || '/sendspin';
  }

  private helloMsg() {
    return {
      type: 'server/hello',
      payload: {
        server_id: 'muse-server',
        name: 'Muse Music',
        version: 1,
        active_roles: ['controller@v1', 'stream@v1'],
      },
    };
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const [svcHits, clientHits] = await Promise.all([
      mdnsBrowse('_sendspin._tcp.local', timeoutMs),
      mdnsBrowse('_sendspin-client._tcp.local', timeoutMs),
    ]);
    const out = new Map<string, DiscoveredEndpoint>();
    for (const hit of [...svcHits, ...clientHits]) {
      const id = hit.txt.id || hit.txt.client_id || `${hit.ip}:${hit.port}`;
      const name = hit.txt.name || hit.txt.fn || hit.instanceName.replace(/\._sendspin(?:-client)?\._tcp\.local\.?$/i, '');
      const mac = hit.txt.mac ? hit.txt.mac.replace(/[^0-9a-fA-F]/g, '').toUpperCase() : null;
      out.set(id, {
        protocol: 'sendspin',
        endpointId: `sendspin:${id}`,
        name,
        host: hit.ip,
        port: hit.port || 8927,
        mac: mac && mac.length === 12 ? mac : null,
        udn: id,
        model: hit.txt.model || 'Sendspin Audio Node',
        manufacturer: hit.txt.manufacturer || 'Open Home / ESPHome',
        capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'group', 'announce'],
        metadata: {
          wsPath: hit.txt.path || '/sendspin',
          ...(hit.txt.group_id ? { groupId: hit.txt.group_id } : {}),
        },
        groupId: hit.txt.group_id || null,
        lastSeenAt: new Date().toISOString(),
      });
    }
    return [...out.values()];
  }

  async probeEndpoint(host: string, port = 8927, name?: string): Promise<DiscoveredEndpoint | null> {
    let detectedName = name?.trim() || '';
    let model = 'Sendspin Audio Node';
    let clientId = `${host}:${port}`;
    try {
      const reply = await sendSendspinMessage(host, port, '/sendspin', [this.helloMsg()], {
        allowLoopback: this.allowLoopback,
        timeoutMs: 2500,
      });
      const payload = reply?.payload as { client_id?: string; name?: string; product_name?: string } | undefined;
      if (payload?.client_id) clientId = payload.client_id;
      if (!detectedName && payload?.name) detectedName = payload.name;
      if (payload?.product_name) model = payload.product_name;
    } catch { /* fallback to static endpoint info */ }
    return {
      protocol: 'sendspin',
      endpointId: `sendspin:${clientId}`,
      name: detectedName || `Sendspin (${host})`,
      host,
      port,
      udn: clientId,
      model,
      manufacturer: 'Open Home / ESPHome',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'group', 'announce'],
      metadata: { wsPath: '/sendspin' },
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const startSec = req.startSec && req.startSec > 0 ? req.startSec : 0;
    await sendSendspinMessage(ep.host, ep.port || 8927, this.wsPath(ep), [
      this.helloMsg(),
      {
        type: 'stream/start',
        payload: {
          player: {
            url: req.streamUrl,
            mime_type: req.contentType,
            start_position_ms: Math.round(startSec * 1000),
            metadata: {
              title: req.track.title,
              artist: req.track.artist,
              album: req.track.album ?? undefined,
              artwork_url: req.track.coverUrl ?? undefined,
              duration_ms: req.track.durationMs ?? undefined,
            },
          },
        },
      },
    ], { allowLoopback: this.allowLoopback });
    return { positionSec: startSec };
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    await sendSendspinMessage(ep.host, ep.port || 8927, this.wsPath(ep), [
      this.helloMsg(),
      { type: 'group/command', payload: { command: 'pause' } },
    ], { allowLoopback: this.allowLoopback });
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    await sendSendspinMessage(ep.host, ep.port || 8927, this.wsPath(ep), [
      this.helloMsg(),
      { type: 'group/command', payload: { command: 'play' } },
    ], { allowLoopback: this.allowLoopback });
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    await sendSendspinMessage(ep.host, ep.port || 8927, this.wsPath(ep), [
      this.helloMsg(),
      { type: 'stream/clear', payload: {} },
    ], { allowLoopback: this.allowLoopback });
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    await sendSendspinMessage(ep.host, ep.port || 8927, this.wsPath(ep), [
      this.helloMsg(),
      { type: 'group/command', payload: { command: 'seek', position_ms: Math.max(0, Math.round(sec * 1000)) } },
    ], { allowLoopback: this.allowLoopback });
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const pct = Math.max(0, Math.min(100, Math.round(volume * 100)));
    await sendSendspinMessage(ep.host, ep.port || 8927, this.wsPath(ep), [
      this.helloMsg(),
      { type: 'server/command', payload: { player: { command: 'volume', volume: pct } } },
    ], { allowLoopback: this.allowLoopback });
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    await sendSendspinMessage(ep.host, ep.port || 8927, this.wsPath(ep), [
      this.helloMsg(),
      { type: 'server/command', payload: { player: { command: 'mute', mute: muted } } },
    ], { allowLoopback: this.allowLoopback });
  }

  async joinGroup(ep: DiscoveredEndpoint, coordinator: DiscoveredEndpoint): Promise<void> {
    const groupId = coordinator.groupId || coordinator.udn || coordinator.endpointId;
    await sendSendspinMessage(ep.host, ep.port || 8927, this.wsPath(ep), [
      this.helloMsg(),
      { type: 'group/update', payload: { group_id: groupId, coordinator_host: coordinator.host, coordinator_port: coordinator.port || 8927 } },
    ], { allowLoopback: this.allowLoopback });
  }

  async leaveGroup(ep: DiscoveredEndpoint): Promise<void> {
    await sendSendspinMessage(ep.host, ep.port || 8927, this.wsPath(ep), [
      this.helloMsg(),
      { type: 'group/update', payload: { group_id: null } },
    ], { allowLoopback: this.allowLoopback });
  }
}
