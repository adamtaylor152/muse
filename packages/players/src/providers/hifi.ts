// Specialist Hi-Fi Ecosystem Providers (zero external deps, pure Node 22 stdlib):
// 1. WiiM / LinkPlay HTTP API (+ multi-room grouping)
// 2. Denon / Marantz HEOS TCP CLI (port 1255 + native multi-room grouping)
// 3. BluOS / Bluesound / NAD HTTP API (port 11000 + native multi-room grouping)
// 4. Yamaha MusicCast Extended Control (YXC HTTP API + UPnP AVTransport stream handoff)
// 5. MPD (Music Player Daemon TCP port 6600 text protocol)
import { mdnsBrowse } from '../mdns.ts';
import { formatHostPort, safeSpeakerFetch, tcpLineExchange, type SafeNetOptions } from '../net.ts';
import {
  buildDidlLiteMetadata,
  decodeXmlEntities,
  fetchUpnpDescription,
  ssdpSearch,
  upnpSoapAction,
} from '../ssdp.ts';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

// ============================================================================
// 1. WiiM / LinkPlay HTTP API Provider
// ============================================================================
export class WiiMPlayerProvider implements PlayerProvider {
  readonly protocol = 'wiim' as const;
  readonly label = 'WiiM / LinkPlay';
  private readonly allowLoopback: boolean;

  constructor(opts: SafeNetOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  private async linkPlayCmd(host: string, port: number, command: string, timeoutMs = 4500): Promise<string> {
    const scheme = port === 443 ? 'https' : 'http';
    const url = `${scheme}://${formatHostPort(host, port)}/httpapi.asp?command=${encodeURIComponent(command)}`;
    const { res } = await safeSpeakerFetch(url, { method: 'GET', timeoutMs }, { allowLoopback: this.allowLoopback });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`WiiM/LinkPlay command failed (HTTP ${res.status}): ${text.slice(0, 120)}`);
    return text.trim();
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const hits = await mdnsBrowse('_linkplay._tcp.local', timeoutMs);
    const out: DiscoveredEndpoint[] = [];
    const settled = await Promise.allSettled(
      hits.map((h) => this.probeEndpoint(h.ip, h.port || 80, h.txt.name || h.instanceName.replace(/\._linkplay\._tcp\.local\.?$/i, ''))),
    );
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value) out.push(s.value);
    }
    return out;
  }

  async probeEndpoint(host: string, port = 80, name?: string): Promise<DiscoveredEndpoint | null> {
    let deviceName = name?.trim() || '';
    let mac: string | null = null;
    let model = 'WiiM / LinkPlay Streamer';
    let uuid = `${host}:${port}`;
    try {
      const raw = await this.linkPlayCmd(host, port, 'getStatusEx', 2200);
      const parsed = JSON.parse(raw) as { DeviceName?: string; MAC?: string; hardware?: string; project?: string; uuid?: string };
      if (!deviceName && parsed.DeviceName) deviceName = parsed.DeviceName.trim();
      if (parsed.MAC) {
        const hex = parsed.MAC.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
        if (hex.length === 12) mac = hex;
      }
      if (parsed.project || parsed.hardware) model = parsed.project || parsed.hardware || model;
      if (parsed.uuid) uuid = parsed.uuid;
    } catch { /* fallback to static endpoint info */ }

    return {
      protocol: 'wiim',
      endpointId: mac ? `wiim:${mac}` : `wiim:${uuid}`,
      name: deviceName || `WiiM (${host})`,
      host,
      port,
      mac,
      udn: uuid,
      model,
      manufacturer: 'WiiM / LinkPlay',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'group'],
      metadata: {},
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const port = ep.port || 80;
    await this.linkPlayCmd(ep.host, port, `setPlayerCmd:play:${req.streamUrl}`);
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
    await this.linkPlayCmd(ep.host, ep.port || 80, 'setPlayerCmd:pause');
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    await this.linkPlayCmd(ep.host, ep.port || 80, 'setPlayerCmd:resume');
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    await this.linkPlayCmd(ep.host, ep.port || 80, 'setPlayerCmd:stop');
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    await this.linkPlayCmd(ep.host, ep.port || 80, `setPlayerCmd:seek:${Math.max(0, Math.floor(sec))}`);
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const vol100 = Math.max(0, Math.min(100, Math.round(volume * 100)));
    await this.linkPlayCmd(ep.host, ep.port || 80, `setPlayerCmd:vol:${vol100}`);
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    await this.linkPlayCmd(ep.host, ep.port || 80, `setPlayerCmd:mute:${muted ? 1 : 0}`);
  }

  async joinGroup(ep: DiscoveredEndpoint, coordinator: DiscoveredEndpoint): Promise<void> {
    await this.linkPlayCmd(ep.host, ep.port || 80, `ConnectMasterAp:JoinGroupMaster:eth${coordinator.host}:wifi0.0.0.0`);
  }

  async leaveGroup(ep: DiscoveredEndpoint): Promise<void> {
    await this.linkPlayCmd(ep.host, ep.port || 80, 'multiroom:Ungroup');
  }
}

// ============================================================================
// 2. Denon / Marantz HEOS TCP CLI Provider (Port 1255)
// ============================================================================
export type HeosReply = {
  heos: {
    command: string;
    result?: string;
    message?: string;
  };
  payload?: unknown;
};

/** Executes a HEOS CLI command (`heos://...`) over TCP port 1255 and returns the parsed JSON response. */
export async function heosCommand(
  host: string,
  port: number,
  cmd: string,
  opts: SafeNetOptions & { timeoutMs?: number } = {},
): Promise<HeosReply> {
  const cleanCmd = cmd.replace(/[\r\n]/g, '');
  const raw = await tcpLineExchange(host, port, {
    ...opts,
    payload: `${cleanCmd}\r\n`,
    isComplete: (acc) => {
      for (const line of acc.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const obj = JSON.parse(trimmed) as { heos?: { message?: string } };
          if (obj.heos && !String(obj.heos.message ?? '').includes('command under process')) {
            return true;
          }
        } catch { /* wait for complete JSON line */ }
      }
      return false;
    },
  });

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as HeosReply;
      if (!obj.heos || String(obj.heos.message ?? '').includes('command under process')) continue;
      if (obj.heos.result === 'fail') {
        throw new Error(`HEOS ${obj.heos.command} failed: ${obj.heos.message ?? 'unknown'}`);
      }
      return obj;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('HEOS ')) throw err;
    }
  }
  throw new Error(`HEOS ${cleanCmd} returned no valid JSON response`);
}

export class HeosPlayerProvider implements PlayerProvider {
  readonly protocol = 'heos' as const;
  readonly label = 'Denon / Marantz HEOS';
  private readonly allowLoopback: boolean;

  constructor(opts: SafeNetOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  private heosPid(ep: DiscoveredEndpoint): string {
    return ep.metadata?.pid || ep.udn || ep.endpointId.replace(/^heos:/, '');
  }

  private toEndpoint(p: { name?: string; pid?: number | string; model?: string; ip?: string; gid?: number | string }, bridgeHost: string, port: number): DiscoveredEndpoint {
    const pid = String(p.pid ?? `${bridgeHost}:${port}`);
    return {
      protocol: 'heos',
      endpointId: `heos:${pid}`,
      name: p.name?.trim() || `HEOS (${p.ip || bridgeHost})`,
      host: p.ip || bridgeHost,
      port,
      udn: pid,
      model: p.model || 'HEOS Speaker',
      manufacturer: 'Denon / Marantz',
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'group'],
      metadata: { pid, heosHost: p.ip || bridgeHost },
      groupId: p.gid != null ? String(p.gid) : null,
      lastSeenAt: new Date().toISOString(),
    };
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const hits = await ssdpSearch('urn:schemas-denon-com:device:ACT-Denon:1', timeoutMs);
    const hosts = new Set<string>();
    for (const h of hits) {
      try {
        const u = new URL(h.location);
        if (u.hostname) hosts.add(u.hostname);
      } catch { /* ignore */ }
    }
    const out = new Map<string, DiscoveredEndpoint>();
    for (const host of hosts) {
      try {
        const reply = await heosCommand(host, 1255, 'heos://player/get_players', { allowLoopback: this.allowLoopback, timeoutMs: 2500 });
        const list = Array.isArray(reply.payload) ? reply.payload : [];
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const ep = this.toEndpoint(item as { name?: string; pid?: number; model?: string; ip?: string; gid?: number }, host, 1255);
          out.set(ep.endpointId, ep);
        }
        if (out.size > 0) break; // One HEOS device reports the entire household HEOS fleet!
      } catch { /* try next host */ }
    }
    return [...out.values()];
  }

  async probeEndpoint(host: string, port = 1255, name?: string): Promise<DiscoveredEndpoint | null> {
    try {
      const reply = await heosCommand(host, port, 'heos://player/get_players', { allowLoopback: this.allowLoopback, timeoutMs: 2500 });
      const list = Array.isArray(reply.payload) ? reply.payload as Array<{ name?: string; pid?: number; model?: string; ip?: string; gid?: number }> : [];
      const matched = list.find((p) => p.ip === host) ?? list[0];
      if (matched) {
        const ep = this.toEndpoint(matched, host, port);
        if (name?.trim()) ep.name = name.trim();
        return ep;
      }
    } catch { /* fallback to static endpoint */ }
    return {
      protocol: 'heos',
      endpointId: `heos:${host}:${port}`,
      name: name?.trim() || `HEOS (${host})`,
      host,
      port,
      model: 'HEOS Speaker',
      manufacturer: 'Denon / Marantz',
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'group'],
      metadata: { pid: `${host}:${port}`, heosHost: host },
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const pid = this.heosPid(ep);
    await heosCommand(
      ep.host,
      ep.port || 1255,
      `heos://browse/play_stream?pid=${encodeURIComponent(pid)}&url=${encodeURIComponent(req.streamUrl)}`,
      { allowLoopback: this.allowLoopback },
    );
    return { positionSec: 0 };
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    await heosCommand(ep.host, ep.port || 1255, `heos://player/set_play_state?pid=${encodeURIComponent(this.heosPid(ep))}&state=pause`, { allowLoopback: this.allowLoopback });
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    await heosCommand(ep.host, ep.port || 1255, `heos://player/set_play_state?pid=${encodeURIComponent(this.heosPid(ep))}&state=play`, { allowLoopback: this.allowLoopback });
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    await heosCommand(ep.host, ep.port || 1255, `heos://player/set_play_state?pid=${encodeURIComponent(this.heosPid(ep))}&state=stop`, { allowLoopback: this.allowLoopback });
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const level = Math.max(0, Math.min(100, Math.round(volume * 100)));
    await heosCommand(ep.host, ep.port || 1255, `heos://player/set_volume?pid=${encodeURIComponent(this.heosPid(ep))}&level=${level}`, { allowLoopback: this.allowLoopback });
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    await heosCommand(ep.host, ep.port || 1255, `heos://player/set_mute?pid=${encodeURIComponent(this.heosPid(ep))}&state=${muted ? 'on' : 'off'}`, { allowLoopback: this.allowLoopback });
  }

  async joinGroup(ep: DiscoveredEndpoint, coordinator: DiscoveredEndpoint): Promise<void> {
    const coordPid = this.heosPid(coordinator);
    const memberPid = this.heosPid(ep);
    await heosCommand(coordinator.host, coordinator.port || 1255, `heos://group/set_group?pid=${encodeURIComponent(coordPid)},${encodeURIComponent(memberPid)}`, { allowLoopback: this.allowLoopback });
  }

  async leaveGroup(ep: DiscoveredEndpoint): Promise<void> {
    await heosCommand(ep.host, ep.port || 1255, `heos://group/set_group?pid=${encodeURIComponent(this.heosPid(ep))}`, { allowLoopback: this.allowLoopback });
  }
}

// ============================================================================
// 3. BluOS / Bluesound / NAD HTTP API Provider (Port 11000)
// ============================================================================
function xmlValue(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(xml);
  return m?.[1] ? decodeXmlEntities(m[1].trim()) : undefined;
}

export class BluOsPlayerProvider implements PlayerProvider {
  readonly protocol = 'bluos' as const;
  readonly label = 'BluOS (Bluesound / NAD)';
  private readonly allowLoopback: boolean;

  constructor(opts: SafeNetOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  private async bluosReq(host: string, port: number, path: string, timeoutMs = 4500): Promise<string> {
    const { res } = await safeSpeakerFetch(`http://${formatHostPort(host, port)}${path}`, {
      method: 'GET',
      timeoutMs,
    }, { allowLoopback: this.allowLoopback });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`BluOS ${path} failed (HTTP ${res.status}): ${text.slice(0, 120)}`);
    return text;
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const hits = await mdnsBrowse('_musc._tcp.local', timeoutMs);
    const out: DiscoveredEndpoint[] = [];
    const settled = await Promise.allSettled(
      hits.map((h) => this.probeEndpoint(h.ip, h.port || 11000, h.txt.name || h.instanceName.replace(/\._musc\._tcp\.local\.?$/i, ''))),
    );
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value) out.push(s.value);
    }
    return out;
  }

  async probeEndpoint(host: string, port = 11000, name?: string): Promise<DiscoveredEndpoint | null> {
    let detectedName = name?.trim() || '';
    let mac: string | null = null;
    let model = 'BluOS Player';
    let brand = 'Bluesound / NAD';
    let masterHost: string | null = null;
    try {
      const xml = await this.bluosReq(host, port, '/SyncStatus', 2200);
      const nameAttr = /\bname="([^"]+)"/i.exec(xml)?.[1];
      const macAttr = /\bmac="([^"]+)"/i.exec(xml)?.[1];
      const modelAttr = /\bmodelName="([^"]+)"/i.exec(xml)?.[1];
      const brandAttr = /\bbrand="([^"]+)"/i.exec(xml)?.[1];
      const masterTag = xmlValue(xml, 'master');
      if (!detectedName && nameAttr) detectedName = decodeXmlEntities(nameAttr);
      if (macAttr) {
        const hex = macAttr.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
        if (hex.length === 12) mac = hex;
      }
      if (modelAttr) model = decodeXmlEntities(modelAttr);
      if (brandAttr) brand = decodeXmlEntities(brandAttr);
      if (masterTag) masterHost = masterTag;
    } catch { /* fallback to static endpoint */ }

    return {
      protocol: 'bluos',
      endpointId: mac ? `bluos:${mac}` : `bluos:${host}:${port}`,
      name: detectedName || `BluOS (${host})`,
      host,
      port,
      mac,
      model,
      manufacturer: brand,
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'group'],
      metadata: masterHost ? { masterHost } : {},
      groupCoordinatorId: masterHost,
      groupId: masterHost ? `bluos:${masterHost}` : null,
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const startSec = req.startSec && req.startSec > 0 ? Math.floor(req.startSec) : 0;
    const qs = new URLSearchParams({ url: req.streamUrl });
    if (startSec > 0) qs.set('seek', String(startSec));
    await this.bluosReq(ep.host, ep.port || 11000, `/Play?${qs.toString()}`);
    return { positionSec: startSec };
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    await this.bluosReq(ep.host, ep.port || 11000, '/Pause');
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    await this.bluosReq(ep.host, ep.port || 11000, '/Play');
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    await this.bluosReq(ep.host, ep.port || 11000, '/Stop');
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    await this.bluosReq(ep.host, ep.port || 11000, `/Play?seek=${Math.max(0, Math.floor(sec))}`);
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const level = Math.max(0, Math.min(100, Math.round(volume * 100)));
    await this.bluosReq(ep.host, ep.port || 11000, `/Volume?level=${level}`);
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    await this.bluosReq(ep.host, ep.port || 11000, `/Volume?mute=${muted ? 1 : 0}`);
  }

  async joinGroup(ep: DiscoveredEndpoint, coordinator: DiscoveredEndpoint): Promise<void> {
    await this.bluosReq(
      coordinator.host,
      coordinator.port || 11000,
      `/AddSlave?slave=${encodeURIComponent(ep.host)}&port=${ep.port || 11000}`,
    );
  }

  async leaveGroup(ep: DiscoveredEndpoint): Promise<void> {
    const masterHost = ep.metadata?.masterHost || ep.host;
    await this.bluosReq(
      masterHost,
      ep.port || 11000,
      `/RemoveSlave?slave=${encodeURIComponent(ep.host)}&port=${ep.port || 11000}`,
    );
  }
}

// ============================================================================
// 4. Yamaha MusicCast Extended Control (YXC) Provider
// ============================================================================
export class MusicCastPlayerProvider implements PlayerProvider {
  readonly protocol = 'musiccast' as const;
  readonly label = 'Yamaha MusicCast';
  private readonly allowLoopback: boolean;

  constructor(opts: SafeNetOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  private async yxcGet<T = Record<string, unknown>>(host: string, port: number, path: string, timeoutMs = 4500): Promise<T> {
    const { res } = await safeSpeakerFetch(`http://${formatHostPort(host, port)}/YamahaExtendedControl/v1${path}`, {
      method: 'GET',
      timeoutMs,
    }, { allowLoopback: this.allowLoopback });
    if (!res.ok) throw new Error(`MusicCast ${path} failed (HTTP ${res.status})`);
    const body = (await res.json()) as { response_code?: number } & T;
    if (typeof body.response_code === 'number' && body.response_code !== 0) {
      throw new Error(`MusicCast ${path} returned response_code=${body.response_code}`);
    }
    return body;
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const hits = await ssdpSearch('urn:schemas-upnp-org:device:MediaRenderer:1', timeoutMs);
    const out: DiscoveredEndpoint[] = [];
    const settled = await Promise.allSettled(
      hits.map(async (hit) => {
        const desc = await fetchUpnpDescription(hit.location, 2200, { allowLoopback: this.allowLoopback });
        if (!desc || !/yamaha/i.test(desc.manufacturer ?? '')) return null;
        const avt = desc.services.find((s) => /AVTransport/i.test(s.serviceType));
        const ep = await this.probeEndpoint(desc.host, 80, desc.friendlyName);
        if (ep && avt) {
          ep.metadata = { ...ep.metadata, avTransportUrl: avt.controlUrl, avTransportType: avt.serviceType };
        }
        return ep;
      }),
    );
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value) out.push(s.value);
    }
    return out;
  }

  async probeEndpoint(host: string, port = 80, name?: string): Promise<DiscoveredEndpoint | null> {
    let detectedName = name?.trim() || '';
    let model = 'Yamaha MusicCast';
    let deviceId = `${host}:${port}`;
    let maxVolume = 100;
    try {
      const info = await this.yxcGet<{ device_id?: string; model_name?: string }>(host, port, '/system/getDeviceInfo', 2200);
      if (info.device_id) deviceId = info.device_id;
      if (info.model_name) model = info.model_name;
      const status = await this.yxcGet<{ max_volume?: number }>(host, port, '/main/getStatus', 2200).catch(() => ({ max_volume: 100 }));
      if (typeof status.max_volume === 'number' && status.max_volume > 0) maxVolume = status.max_volume;
      if (!detectedName) {
        const netInfo = await this.yxcGet<{ network_name?: string }>(host, port, '/system/getNetworkStatus', 2200).catch(() => ({ network_name: '' }));
        if (netInfo.network_name) detectedName = netInfo.network_name;
      }
    } catch { /* fallback to static endpoint */ }

    const macHex = deviceId.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    return {
      protocol: 'musiccast',
      endpointId: `musiccast:${deviceId}`,
      name: detectedName || `MusicCast (${host})`,
      host,
      port,
      mac: macHex.length === 12 ? macHex : null,
      udn: deviceId,
      model,
      manufacturer: 'Yamaha',
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute'],
      metadata: {
        maxVolume: String(maxVolume),
        avTransportUrl: `http://${formatHostPort(host, 49154)}/AVTransport/ctrl`,
      },
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const port = ep.port || 80;
    // Ensure main zone is powered on and switched to server/DLNA input, then start stream via AVTransport.
    await this.yxcGet(ep.host, port, '/main/setPower?power=on');
    await this.yxcGet(ep.host, port, '/main/setInput?input=server').catch(() => undefined);
    const avtUrl = ep.metadata?.avTransportUrl;
    if (avtUrl) {
      const avtType = ep.metadata?.avTransportType || 'urn:schemas-upnp-org:service:AVTransport:1';
      const didl = buildDidlLiteMetadata({
        title: req.track.title,
        artist: req.track.artist,
        album: req.track.album,
        coverUrl: req.track.coverUrl,
        streamUrl: req.streamUrl,
        contentType: req.contentType,
        durationSec: req.track.durationMs ? req.track.durationMs / 1000 : undefined,
      });
      await upnpSoapAction(avtUrl, avtType, 'SetAVTransportURI', {
        InstanceID: 0,
        CurrentURI: req.streamUrl,
        CurrentURIMetaData: didl,
      }, 5000, { allowLoopback: this.allowLoopback });
      await upnpSoapAction(avtUrl, avtType, 'Play', { InstanceID: 0, Speed: 1 }, 5000, { allowLoopback: this.allowLoopback });
    }
    return { positionSec: 0 };
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    await this.yxcGet(ep.host, ep.port || 80, '/netusb/setPlayback?playback=pause');
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    await this.yxcGet(ep.host, ep.port || 80, '/netusb/setPlayback?playback=play');
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    await this.yxcGet(ep.host, ep.port || 80, '/netusb/setPlayback?playback=stop');
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const maxVol = Math.max(1, Number(ep.metadata?.maxVolume || 100));
    const level = Math.max(0, Math.min(maxVol, Math.round(volume * maxVol)));
    await this.yxcGet(ep.host, ep.port || 80, `/main/setVolume?volume=${level}`);
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    await this.yxcGet(ep.host, ep.port || 80, `/main/setMute?enable=${muted ? 'true' : 'false'}`);
  }
}

// ============================================================================
// 5. MPD (Music Player Daemon) TCP Protocol Provider (Port 6600)
// ============================================================================
/** Escapes a single argument for the MPD text protocol (quotes, backslashes, strips CR/LF). */
export function escapeMpdArg(val: string): string {
  const clean = val.replace(/[\r\n]/g, '');
  return `"${clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Sends one or more MPD commands inside a command_list and verifies `OK` completion. */
export async function mpdExec(
  host: string,
  port: number,
  commands: string[],
  opts: SafeNetOptions & { timeoutMs?: number } = {},
): Promise<string> {
  const safeCommands = commands.map((c) => c.replace(/[\r\n]/g, ''));
  const payload = safeCommands.length > 1
    ? `command_list_begin\n${safeCommands.join('\n')}\ncommand_list_end\n`
    : `${safeCommands[0] ?? 'ping'}\n`;

  const raw = await tcpLineExchange(host, port, {
    ...opts,
    waitForGreeting: (acc) => /^OK MPD\s+[^\n]+\n/.test(acc),
    payload,
    isComplete: (acc) => /(?:^|\n)(?:OK\n|ACK \[[^\n]+\n)/.test(acc),
  });
  const ackMatch = /(?:^|\n)(ACK \[[^\n]+)/.exec(raw);
  if (ackMatch?.[1]) {
    throw new Error(`MPD error: ${ackMatch[1]}`);
  }
  return raw;
}

export class MpdPlayerProvider implements PlayerProvider {
  readonly protocol = 'mpd' as const;
  readonly label = 'MPD (Music Player Daemon)';
  private readonly allowLoopback: boolean;
  private readonly lastVolume = new Map<string, number>();

  constructor(opts: SafeNetOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const hits = await mdnsBrowse('_mpd._tcp.local', timeoutMs);
    return hits.map((h) => ({
      protocol: 'mpd',
      endpointId: `mpd:${h.ip}:${h.port || 6600}`,
      name: h.instanceName.replace(/\._mpd\._tcp\.local\.?$/i, '') || `MPD (${h.ip})`,
      host: h.ip,
      port: h.port || 6600,
      model: 'Music Player Daemon',
      manufacturer: 'MPD',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute'],
      metadata: {},
      lastSeenAt: new Date().toISOString(),
    }));
  }

  async probeEndpoint(host: string, port = 6600, name?: string): Promise<DiscoveredEndpoint | null> {
    try {
      await mpdExec(host, port, ['ping'], { allowLoopback: this.allowLoopback, timeoutMs: 2200 });
    } catch { /* fallback to static endpoint */ }
    return {
      protocol: 'mpd',
      endpointId: `mpd:${host}:${port}`,
      name: name?.trim() || `MPD (${host})`,
      host,
      port,
      model: 'Music Player Daemon',
      manufacturer: 'MPD',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute'],
      metadata: {},
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const port = ep.port || 6600;
    const cmds = ['clear', `add ${escapeMpdArg(req.streamUrl)}`, 'play 0'];
    await mpdExec(ep.host, port, cmds, { allowLoopback: this.allowLoopback });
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
    await mpdExec(ep.host, ep.port || 6600, ['pause 1'], { allowLoopback: this.allowLoopback });
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    await mpdExec(ep.host, ep.port || 6600, ['pause 0'], { allowLoopback: this.allowLoopback });
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    await mpdExec(ep.host, ep.port || 6600, ['stop'], { allowLoopback: this.allowLoopback });
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    await mpdExec(ep.host, ep.port || 6600, [`seekcur ${Math.max(0, Math.floor(sec))}`], { allowLoopback: this.allowLoopback });
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const clamped = Math.max(0, Math.min(1, volume));
    this.lastVolume.set(ep.endpointId, clamped);
    const vol100 = Math.round(clamped * 100);
    await mpdExec(ep.host, ep.port || 6600, [`setvol ${vol100}`], { allowLoopback: this.allowLoopback });
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    const vol100 = muted ? 0 : Math.round((this.lastVolume.get(ep.endpointId) ?? 0.65) * 100);
    await mpdExec(ep.host, ep.port || 6600, [`setvol ${vol100}`], { allowLoopback: this.allowLoopback });
  }
}
