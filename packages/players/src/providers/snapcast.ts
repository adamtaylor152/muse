// Snapcast multi-room synchronous audio provider:
// mDNS `_snapcast._tcp.local` & `_snapcast-jsonrpc._tcp.local` discovery +
// pure-Node JSON-RPC 2.0 over TCP (port 1705) with Group.SetClients multi-room sync & optional ffmpeg stream feeder.
import { spawn, type ChildProcess } from 'node:child_process';
import { mdnsBrowse } from '../mdns.ts';
import { tcpLineExchange, type SafeNetOptions } from '../net.ts';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

export type SnapcastClientInfo = {
  id: string;
  name: string;
  ip: string;
  mac: string | null;
  volume: number;
  muted: boolean;
  connected: boolean;
  groupId: string;
  streamId: string;
  groupClientIds: string[];
};

/** Sends a Snapcast JSON-RPC 2.0 request over newline-delimited TCP (default port 1705). */
export async function snapcastRpc<T = unknown>(
  host: string,
  port: number,
  method: string,
  params: Record<string, unknown> = {},
  opts: SafeNetOptions & { timeoutMs?: number } = {},
): Promise<T> {
  const id = Math.floor(Math.random() * 1_000_000) + 1;
  const payload = `${JSON.stringify({ id, jsonrpc: '2.0', method, params })}\r\n`;
  const raw = await tcpLineExchange(host, port, {
    ...opts,
    payload,
    isComplete: (acc) => {
      const lines = acc.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as { id?: number };
          if (obj.id === id) return true;
        } catch { /* wait for full line */ }
      }
      return false;
    },
  });

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { id?: number; result?: T; error?: { message?: string; code?: number } };
      if (parsed.id !== id) continue;
      if (parsed.error) {
        throw new Error(`Snapcast ${method} error (${parsed.error.code ?? 'rpc'}): ${parsed.error.message ?? 'unknown'}`);
      }
      return parsed.result as T;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Snapcast ')) throw err;
    }
  }
  throw new Error(`Snapcast ${method} returned no matching JSON-RPC response`);
}

/** Parses `Server.GetStatus` into flat Snapcast client endpoints with group & MAC metadata. */
export function parseSnapcastServerStatus(status: unknown): SnapcastClientInfo[] {
  const server = (status as { server?: { groups?: unknown[] } } | null)?.server;
  const groups = Array.isArray(server?.groups) ? server!.groups : [];
  const out: SnapcastClientInfo[] = [];
  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const grp = g as { id?: string; stream_id?: string; clients?: unknown[] };
    const groupId = String(grp.id ?? '');
    const streamId = String(grp.stream_id ?? 'default');
    const clients = Array.isArray(grp.clients) ? grp.clients : [];
    const connectedIds = clients
      .filter((c): c is { id: string; connected?: boolean } => Boolean(c && typeof c === 'object' && 'id' in c))
      .filter((c) => c.connected !== false)
      .map((c) => String(c.id));

    for (const c of clients) {
      if (!c || typeof c !== 'object') continue;
      const cl = c as {
        id?: string;
        connected?: boolean;
        host?: { name?: string; ip?: string; mac?: string };
        config?: { name?: string; volume?: { percent?: number; muted?: boolean } };
      };
      if (!cl.id || cl.connected === false) continue;
      const macHex = (cl.host?.mac ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
      out.push({
        id: String(cl.id),
        name: cl.config?.name?.trim() || cl.host?.name?.trim() || `Snapclient (${cl.id})`,
        ip: cl.host?.ip || '',
        mac: macHex.length === 12 ? macHex : null,
        volume: Math.max(0, Math.min(1, (cl.config?.volume?.percent ?? 75) / 100)),
        muted: Boolean(cl.config?.volume?.muted),
        connected: true,
        groupId,
        streamId,
        groupClientIds: connectedIds,
      });
    }
  }
  return out;
}

export type SnapcastProviderOptions = SafeNetOptions & {
  /** Optional ffmpeg resolver for piping audio to a Snapcast TCP/pipe stream source (`MUSE_SNAPCAST_STREAM_URL` or `streamId`). */
  resolveFfmpeg?: () => string | null;
};

export class SnapcastPlayerProvider implements PlayerProvider {
  readonly protocol = 'snapcast' as const;
  readonly label = 'Snapcast';
  private readonly allowLoopback: boolean;
  private readonly resolveFfmpeg?: () => string | null;
  private readonly feeders = new Map<string, ChildProcess>();

  constructor(opts: SnapcastProviderOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
    this.resolveFfmpeg = opts.resolveFfmpeg;
  }

  private rpcHostPort(ep: DiscoveredEndpoint): { host: string; port: number } {
    return {
      host: ep.metadata?.snapserverHost || ep.host,
      port: Number(ep.metadata?.snapserverPort || ep.port || 1705),
    };
  }

  private killFeeder(key: string) {
    const p = this.feeders.get(key);
    if (!p) return;
    this.feeders.delete(key);
    try { p.kill('SIGTERM'); } catch { /* ignore */ }
  }

  private toEndpoint(c: SnapcastClientInfo, serverHost: string, serverPort: number): DiscoveredEndpoint {
    const grouped = c.groupClientIds.length > 1;
    return {
      protocol: 'snapcast',
      endpointId: `snapcast:${c.id}`,
      name: c.name,
      host: c.ip || serverHost,
      port: serverPort,
      mac: c.mac,
      udn: c.id,
      model: 'Snapclient',
      manufacturer: 'Snapcast',
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'group'],
      metadata: {
        clientId: c.id,
        groupId: c.groupId,
        streamId: c.streamId,
        snapserverHost: serverHost,
        snapserverPort: String(serverPort),
      },
      groupId: grouped ? c.groupId : null,
      groupCoordinatorId: grouped ? c.groupClientIds[0] ?? null : null,
      groupMemberIds: grouped ? c.groupClientIds : undefined,
      lastSeenAt: new Date().toISOString(),
    };
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const [rpcHits, mainHits] = await Promise.all([
      mdnsBrowse('_snapcast-jsonrpc._tcp.local', timeoutMs),
      mdnsBrowse('_snapcast._tcp.local', timeoutMs),
    ]);
    const servers = new Map<string, { host: string; port: number }>();
    for (const h of rpcHits) servers.set(`${h.ip}:${h.port || 1705}`, { host: h.ip, port: h.port || 1705 });
    for (const h of mainHits) {
      if (!servers.has(`${h.ip}:1705`)) servers.set(`${h.ip}:1705`, { host: h.ip, port: 1705 });
    }
    const out: DiscoveredEndpoint[] = [];
    const settled = await Promise.allSettled(
      [...servers.values()].map(async (srv) => {
        const status = await snapcastRpc(srv.host, srv.port, 'Server.GetStatus', {}, { allowLoopback: this.allowLoopback, timeoutMs: 2500 });
        return parseSnapcastServerStatus(status).map((c) => this.toEndpoint(c, srv.host, srv.port));
      }),
    );
    for (const s of settled) {
      if (s.status === 'fulfilled') out.push(...s.value);
    }
    return out;
  }

  async probeEndpoint(host: string, port = 1705, name?: string): Promise<DiscoveredEndpoint | null> {
    try {
      const status = await snapcastRpc(host, port, 'Server.GetStatus', {}, { allowLoopback: this.allowLoopback, timeoutMs: 2500 });
      const clients = parseSnapcastServerStatus(status);
      if (clients.length > 0) {
        const ep = this.toEndpoint(clients[0]!, host, port);
        if (name?.trim()) ep.name = name.trim();
        return ep;
      }
    } catch { /* fallback to static endpoint */ }
    return {
      protocol: 'snapcast',
      endpointId: `snapcast:${host}:${port}`,
      name: name?.trim() || `Snapcast (${host})`,
      host,
      port,
      model: 'Snapcast Server',
      manufacturer: 'Snapcast',
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'group'],
      metadata: { snapserverHost: host, snapserverPort: String(port) },
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const { host, port } = this.rpcHostPort(ep);
    const groupId = ep.metadata?.groupId;
    const streamId = ep.metadata?.streamId || 'Muse';
    const startSec = req.startSec && req.startSec > 0 ? req.startSec : 0;

    // Select the Muse stream on the target group via JSON-RPC (and unmute group if needed).
    if (groupId) {
      await snapcastRpc(host, port, 'Group.SetStream', { id: groupId, stream_id: streamId }, { allowLoopback: this.allowLoopback });
      await snapcastRpc(host, port, 'Group.SetMute', { id: groupId, mute: false }, { allowLoopback: this.allowLoopback });
    } else {
      // Fallback: call Server.GetStatus to resolve the first available group & select its stream.
      const status = await snapcastRpc(host, port, 'Server.GetStatus', {}, { allowLoopback: this.allowLoopback });
      const clients = parseSnapcastServerStatus(status);
      const firstGroup = clients[0]?.groupId;
      if (firstGroup) {
        await snapcastRpc(host, port, 'Group.SetStream', { id: firstGroup, stream_id: clients[0]!.streamId }, { allowLoopback: this.allowLoopback });
        await snapcastRpc(host, port, 'Group.SetMute', { id: firstGroup, mute: false }, { allowLoopback: this.allowLoopback });
      }
    }

    // If an operator configured a Snapcast PCM ingress target (`MUSE_SNAPCAST_PCM_TARGET`, e.g. `/tmp/snapfifo` or `tcp://host:4953`)
    // and ffmpeg is available, feed 48kHz/16-bit/stereo PCM directly into Snapserver!
    const pcmTarget = process.env.MUSE_SNAPCAST_PCM_TARGET?.trim();
    const ffmpeg = this.resolveFfmpeg?.();
    if (pcmTarget && ffmpeg) {
      this.killFeeder(ep.endpointId);
      const args = [
        '-loglevel', 'error',
        ...(startSec > 0 ? ['-ss', String(startSec)] : []),
        '-i', req.streamUrl,
        '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '2', '-ar', '48000',
        pcmTarget,
      ];
      const child = spawn(ffmpeg, args, { stdio: 'ignore' });
      this.feeders.set(ep.endpointId, child);
      const cleanup = () => {
        if (this.feeders.get(ep.endpointId) === child) this.feeders.delete(ep.endpointId);
      };
      child.on('error', cleanup);
      child.on('exit', cleanup);
    }
    return { positionSec: startSec };
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    const { host, port } = this.rpcHostPort(ep);
    const groupId = ep.metadata?.groupId;
    if (groupId) {
      await snapcastRpc(host, port, 'Group.SetMute', { id: groupId, mute: true }, { allowLoopback: this.allowLoopback });
    }
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    const { host, port } = this.rpcHostPort(ep);
    const groupId = ep.metadata?.groupId;
    if (groupId) {
      await snapcastRpc(host, port, 'Group.SetMute', { id: groupId, mute: false }, { allowLoopback: this.allowLoopback });
    }
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    this.killFeeder(ep.endpointId);
    const { host, port } = this.rpcHostPort(ep);
    const groupId = ep.metadata?.groupId;
    if (groupId) {
      await snapcastRpc(host, port, 'Group.SetMute', { id: groupId, mute: true }, { allowLoopback: this.allowLoopback });
    }
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const { host, port } = this.rpcHostPort(ep);
    const clientId = ep.metadata?.clientId || ep.udn;
    if (!clientId) throw new Error(`Snapcast endpoint "${ep.name}" is missing clientId`);
    const percent = Math.max(0, Math.min(100, Math.round(volume * 100)));
    await snapcastRpc(host, port, 'Client.SetVolume', { id: clientId, volume: { percent } }, { allowLoopback: this.allowLoopback });
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    const { host, port } = this.rpcHostPort(ep);
    const clientId = ep.metadata?.clientId || ep.udn;
    if (!clientId) throw new Error(`Snapcast endpoint "${ep.name}" is missing clientId`);
    await snapcastRpc(host, port, 'Client.SetVolume', { id: clientId, volume: { muted } }, { allowLoopback: this.allowLoopback });
  }

  async joinGroup(ep: DiscoveredEndpoint, coordinator: DiscoveredEndpoint): Promise<void> {
    const { host, port } = this.rpcHostPort(coordinator);
    const coordGroupId = coordinator.metadata?.groupId;
    const memberClientId = ep.metadata?.clientId || ep.udn;
    if (!coordGroupId || !memberClientId) {
      throw new Error('Snapcast grouping requires discovered groupId and clientId');
    }
    const status = await snapcastRpc(host, port, 'Server.GetStatus', {}, { allowLoopback: this.allowLoopback });
    const clients = parseSnapcastServerStatus(status);
    const existing = clients.filter((c) => c.groupId === coordGroupId).map((c) => c.id);
    const nextClients = [...new Set([...existing, memberClientId])];
    await snapcastRpc(host, port, 'Group.SetClients', { id: coordGroupId, clients: nextClients }, { allowLoopback: this.allowLoopback });
  }

  async leaveGroup(ep: DiscoveredEndpoint): Promise<void> {
    const { host, port } = this.rpcHostPort(ep);
    const groupId = ep.metadata?.groupId;
    const clientId = ep.metadata?.clientId || ep.udn;
    if (!groupId || !clientId) {
      throw new Error('Snapcast ungrouping requires discovered groupId and clientId');
    }
    const status = await snapcastRpc(host, port, 'Server.GetStatus', {}, { allowLoopback: this.allowLoopback });
    const clients = parseSnapcastServerStatus(status);
    const remaining = clients.filter((c) => c.groupId === groupId && c.id !== clientId).map((c) => c.id);
    await snapcastRpc(host, port, 'Group.SetClients', { id: groupId, clients: remaining }, { allowLoopback: this.allowLoopback });
  }
}
