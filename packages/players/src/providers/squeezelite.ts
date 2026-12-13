// Squeezelite / Slimproto & Lyrion Music Server (LMS) provider:
// - Pure-Node Slimproto binary protocol encoders (`strm` playback/pause/stop + `audg` gain) & UDP port 3483 discovery
// - Lyrion Music Server / Squeezebox JSON-RPC (`/jsonrpc.js` port 9000) player discovery, playback, seek, volume, mute & multi-room `sync` grouping.
import dgram from 'node:dgram';
import { formatHostPort, safeSpeakerFetch, type SafeNetOptions } from '../net.ts';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

export type SlimprotoStrmCommand = 's' | 'p' | 'u' | 'q' | 't';

/**
 * Encodes a native Slimproto `strm` binary frame (2-byte length + 4-byte command + 24-byte header + optional HTTP GET request).
 * Used by Squeezelite & Squeezebox hardware receivers on TCP port 3483.
 */
export function encodeSlimprotoStrm(opts: {
  command: SlimprotoStrmCommand;
  format?: 'm' | 'f' | 'p' | 'o' | 'a'; // m=mp3, f=flac, p=pcm, o=ogg, a=aac
  serverPort?: number;
  serverIp?: string;
  httpPath?: string;
}): Buffer {
  const hdr = Buffer.alloc(24, 0);
  hdr.write(opts.command, 0, 'ascii');
  hdr.write('1', 1, 'ascii'); // autostart = 1
  hdr.write(opts.format ?? 'm', 2, 'ascii');
  hdr.write('?', 3, 'ascii'); // pcm sample size (auto)
  hdr.write('?', 4, 'ascii'); // pcm sample rate (auto)
  hdr.write('?', 5, 'ascii'); // pcm channels (auto)
  hdr.write('?', 6, 'ascii'); // pcm endian (auto)
  hdr[7] = 255; // threshold KB
  hdr[8] = 0; // spdif enable
  hdr[9] = 0; // transition period
  hdr.write('0', 10, 'ascii'); // transition type
  hdr[11] = 0; // flags
  hdr[12] = 0; // output threshold
  hdr[13] = 0; // reserved
  hdr.writeUInt32BE(0, 14); // replay gain
  hdr.writeUInt16BE(opts.serverPort ?? 4000, 18);
  const ipParts = (opts.serverIp ?? '0.0.0.0').split('.').map((n) => Math.max(0, Math.min(255, Number(n) || 0)));
  hdr[20] = ipParts[0] ?? 0;
  hdr[21] = ipParts[1] ?? 0;
  hdr[22] = ipParts[2] ?? 0;
  hdr[23] = ipParts[3] ?? 0;

  const reqBytes = opts.httpPath
    ? Buffer.from(`GET ${opts.httpPath} HTTP/1.0\r\n\r\n`, 'utf8')
    : Buffer.alloc(0);
  const body = Buffer.concat([Buffer.from('strm', 'ascii'), hdr, reqBytes]);
  const frame = Buffer.alloc(2 + body.length);
  frame.writeUInt16BE(body.length, 0);
  body.copy(frame, 2);
  return frame;
}

/** Encodes a native Slimproto `audg` volume/gain control binary frame (0..1 linear -> 16.16 fixed-point). */
export function encodeSlimprotoAudg(volume: number, muted = false): Buffer {
  const level = muted ? 0 : Math.max(0, Math.min(1, volume));
  const oldGain = Math.round(level * 128);
  const fixed16 = Math.round(level * 65536);
  const payload = Buffer.alloc(22, 0);
  payload.writeUInt32BE(oldGain, 0); // old left gain
  payload.writeUInt32BE(oldGain, 4); // old right gain
  payload[8] = 1; // digital volume control enabled
  payload[9] = 255; // preamp
  payload.writeUInt32BE(fixed16, 10); // new left 16.16 gain
  payload.writeUInt32BE(fixed16, 14); // new right 16.16 gain
  payload.writeUInt32BE(0, 18); // sequence
  const body = Buffer.concat([Buffer.from('audg', 'ascii'), payload]);
  const frame = Buffer.alloc(2 + body.length);
  frame.writeUInt16BE(body.length, 0);
  body.copy(frame, 2);
  return frame;
}

/** Sends a UDP port 3483 Slimproto `e` discovery broadcast to locate Lyrion / Squeezebox servers on the LAN. */
async function discoverLmsServers(timeoutMs = 1500): Promise<Array<{ host: string; port: number; name: string }>> {
  return new Promise((resolve) => {
    const found = new Map<string, { host: string; port: number; name: string }>();
    let done = false;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const finish = () => {
      if (done) return;
      done = true;
      try { sock.close(); } catch { /* ignore */ }
      resolve([...found.values()]);
    };
    const timer = setTimeout(finish, Math.max(300, timeoutMs));
    sock.on('error', () => { clearTimeout(timer); finish(); });
    sock.on('message', (msg, rinfo) => {
      if (msg.length < 2 || msg[0] !== 0x45) return; // 'E' response
      // The reply is TLV: a 4-character tag, one length byte, then the value.
      const tlv: Record<string, string> = {};
      for (let i = 1; i + 5 <= msg.length;) {
        const len = msg[i + 4]!;
        tlv[msg.toString('latin1', i, i + 4)] = msg.toString('utf8', i + 5, i + 5 + len);
        i += 5 + len;
      }
      const httpPort = /^\d+$/.test(tlv.JSON ?? '') ? Number(tlv.JSON) : 9000;
      const key = `${rinfo.address}:${httpPort}`;
      found.set(key, { host: rinfo.address, port: httpPort, name: tlv.NAME?.trim() || `Lyrion (${rinfo.address})` });
    });
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
        // TLV query asking for server NAME and JSON HTTP port
        const probe = Buffer.from('eIPAD\x00NAME\x00JSON\x00', 'ascii');
        sock.send(probe, 0, probe.length, 3483, '255.255.255.255');
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  });
}

type LmsPlayerRecord = {
  playerid: string;
  name: string;
  ip?: string;
  modelname?: string;
  connected?: number | boolean;
  sync_master?: string;
  sync_slaves?: string;
};

async function lmsJsonRpc<T = Record<string, unknown>>(
  host: string,
  port: number,
  playerId: string,
  command: Array<string | number>,
  opts: SafeNetOptions = {},
): Promise<T> {
  const { res } = await safeSpeakerFetch(`http://${formatHostPort(host, port)}/jsonrpc.js`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 1, method: 'slim.request', params: [playerId, command] }),
    timeoutMs: 4500,
  }, opts);
  if (!res.ok) throw new Error(`Lyrion/LMS RPC failed (HTTP ${res.status})`);
  const body = (await res.json()) as { result?: T; error?: { message?: string } };
  if (body.error) throw new Error(`Lyrion/LMS RPC error: ${body.error.message ?? 'unknown'}`);
  return (body.result ?? {}) as T;
}

export class SqueezelitePlayerProvider implements PlayerProvider {
  readonly protocol = 'squeezelite' as const;
  readonly label = 'Squeezelite / Slimproto';
  private readonly allowLoopback: boolean;

  constructor(opts: SafeNetOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  private lmsHostPort(ep: DiscoveredEndpoint): { host: string; port: number; playerId: string } {
    return {
      host: ep.metadata?.lmsHost || ep.host,
      port: Number(ep.metadata?.lmsPort || ep.port || 9000),
      playerId: ep.metadata?.lmsPlayerId || ep.udn || ep.endpointId.replace(/^squeezelite:/, ''),
    };
  }

  private toEndpoint(p: LmsPlayerRecord, lmsHost: string, lmsPort: number): DiscoveredEndpoint {
    const ip = (p.ip ?? lmsHost).split(':')[0] || lmsHost;
    const macHex = p.playerid.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    const slaves = p.sync_slaves ? p.sync_slaves.split(',').filter(Boolean) : [];
    const grouped = Boolean(p.sync_master && slaves.length > 0);
    return {
      protocol: 'squeezelite',
      endpointId: `squeezelite:${p.playerid}`,
      name: p.name || `Squeezelite (${p.playerid})`,
      host: ip,
      port: lmsPort,
      mac: macHex.length === 12 ? macHex : null,
      udn: p.playerid,
      model: p.modelname || 'Squeezelite',
      manufacturer: 'Slimproto / Lyrion',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'group'],
      metadata: {
        lmsHost,
        lmsPort: String(lmsPort),
        lmsPlayerId: p.playerid,
      },
      groupId: grouped ? `lms:${p.sync_master}` : null,
      groupCoordinatorId: grouped ? (p.sync_master ?? null) : null,
      groupMemberIds: grouped ? [p.sync_master!, ...slaves] : undefined,
      lastSeenAt: new Date().toISOString(),
    };
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const servers = await discoverLmsServers(Math.min(1200, timeoutMs));
    const out: DiscoveredEndpoint[] = [];
    const settled = await Promise.allSettled(
      servers.map(async (srv) => {
        const res = await lmsJsonRpc<{ players_loop?: LmsPlayerRecord[] }>(srv.host, srv.port, '', ['players', 0, 50], { allowLoopback: this.allowLoopback });
        return (res.players_loop ?? [])
          .filter((p) => p.connected !== 0 && p.connected !== false)
          .map((p) => this.toEndpoint(p, srv.host, srv.port));
      }),
    );
    for (const s of settled) {
      if (s.status === 'fulfilled') out.push(...s.value);
    }
    return out;
  }

  async probeEndpoint(host: string, port = 9000, name?: string): Promise<DiscoveredEndpoint | null> {
    try {
      const res = await lmsJsonRpc<{ players_loop?: LmsPlayerRecord[] }>(host, port, '', ['players', 0, 50], { allowLoopback: this.allowLoopback });
      const first = (res.players_loop ?? []).find((p) => p.connected !== 0 && p.connected !== false);
      if (first) {
        const ep = this.toEndpoint(first, host, port);
        if (name?.trim()) ep.name = name.trim();
        return ep;
      }
    } catch { /* fallback to static endpoint */ }
    return {
      protocol: 'squeezelite',
      endpointId: `squeezelite:${host}:${port}`,
      name: name?.trim() || `Squeezelite (${host})`,
      host,
      port,
      model: 'Squeezelite / LMS',
      manufacturer: 'Slimproto / Lyrion',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'group'],
      metadata: { lmsHost: host, lmsPort: String(port), lmsPlayerId: `${host}:${port}` },
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const { host, port, playerId } = this.lmsHostPort(ep);
    await lmsJsonRpc(host, port, playerId, ['playlist', 'play', req.streamUrl, `${req.track.artist} - ${req.track.title}`], { allowLoopback: this.allowLoopback });
    if (req.startSec && req.startSec > 1) {
      try {
        await this.seek(ep, req.startSec);
        return { positionSec: req.startSec };
      } catch {
        return { positionSec: 0 };
      }
    }
    return { positionSec: 0 };
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    const { host, port, playerId } = this.lmsHostPort(ep);
    await lmsJsonRpc(host, port, playerId, ['pause', 1], { allowLoopback: this.allowLoopback });
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    const { host, port, playerId } = this.lmsHostPort(ep);
    await lmsJsonRpc(host, port, playerId, ['pause', 0], { allowLoopback: this.allowLoopback });
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    const { host, port, playerId } = this.lmsHostPort(ep);
    await lmsJsonRpc(host, port, playerId, ['stop'], { allowLoopback: this.allowLoopback });
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    const { host, port, playerId } = this.lmsHostPort(ep);
    await lmsJsonRpc(host, port, playerId, ['time', Math.max(0, Math.floor(sec))], { allowLoopback: this.allowLoopback });
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const { host, port, playerId } = this.lmsHostPort(ep);
    const vol100 = Math.max(0, Math.min(100, Math.round(volume * 100)));
    await lmsJsonRpc(host, port, playerId, ['mixer', 'volume', vol100], { allowLoopback: this.allowLoopback });
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    const { host, port, playerId } = this.lmsHostPort(ep);
    await lmsJsonRpc(host, port, playerId, ['mixer', 'muting', muted ? 1 : 0], { allowLoopback: this.allowLoopback });
  }

  async joinGroup(ep: DiscoveredEndpoint, coordinator: DiscoveredEndpoint): Promise<void> {
    const { host, port, playerId: coordId } = this.lmsHostPort(coordinator);
    const { playerId: memberId } = this.lmsHostPort(ep);
    await lmsJsonRpc(host, port, coordId, ['sync', memberId], { allowLoopback: this.allowLoopback });
  }

  async leaveGroup(ep: DiscoveredEndpoint): Promise<void> {
    const { host, port, playerId } = this.lmsHostPort(ep);
    await lmsJsonRpc(host, port, playerId, ['sync', '-'], { allowLoopback: this.allowLoopback });
  }
}
