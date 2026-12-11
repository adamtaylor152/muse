// AirPlay 1 & 2 provider: mDNS `_airplay._tcp.local` & `_raop._tcp.local` discovery +
// HTTP media transport (`/play`, `/rate`, `/stop`, `/scrub`, `/volume`, `/info`) with MAC deduplication.
import { mdnsBrowse, type MdnsServiceHit } from '../mdns.ts';
import { formatHostPort, safeSpeakerFetch, type SafeNetOptions } from '../net.ts';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

export type AirPlayDeviceInfo = {
  deviceId: string;
  name: string;
  mac: string | null;
  model: string;
  airplayVersion: 1 | 2;
  features?: string;
};

/** Parses AirPlay / RAOP mDNS TXT records into normalized device info (detects AirPlay 2 bit flags & MAC). */
export function parseAirPlayTxt(hit: MdnsServiceHit): AirPlayDeviceInfo {
  const txt = hit.txt;
  const rawName = hit.instanceName
    .replace(/\._(airplay|raop)\._tcp\.local\.?$/i, '');
  // RAOP instances use `<12-HEX-MAC>@<Room Name>`
  const raopMatch = /^([0-9a-fA-F]{12})@(.+)$/.exec(rawName);
  const macFromInstance = raopMatch?.[1]?.toUpperCase() ?? null;
  const cleanName = raopMatch?.[2]?.trim() || rawName;
  const rawDeviceId = txt.deviceid || txt.pk || macFromInstance || `${hit.ip}:${hit.port}`;
  const macHex = (txt.deviceid || macFromInstance || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const mac = macHex.length === 12 ? macHex : null;
  const model = txt.model || txt.am || 'AirPlay Speaker';
  const features = txt.features || txt.ft || '';
  // AirPlay 2 devices advertise `fv` (firmware version) / `acl` / `gid` or upper-32-bit feature flags (comma separated)
  const hasAirPlay2Flag = Boolean(txt.gid || txt.srcvers?.startsWith('3') || txt.srcvers?.startsWith('4') || txt.srcvers?.startsWith('5') || txt.srcvers?.startsWith('6') || txt.srcvers?.startsWith('7') || /,[0-9a-fA-Fx]/.test(features));
  return {
    deviceId: rawDeviceId,
    name: cleanName,
    mac,
    model,
    airplayVersion: hasAirPlay2Flag ? 2 : 1,
    features: features || undefined,
  };
}

/** Builds an AirPlay HTTP `/play` text/parameters payload cleanly (sanitizing CR/LF). */
export function buildAirPlayPlayBody(streamUrl: string, startPositionRatio = 0): string {
  const safeUrl = streamUrl.replace(/[\r\n]/g, '');
  const ratio = Number.isFinite(startPositionRatio) ? Math.max(0, Math.min(1, startPositionRatio)) : 0;
  return `Content-Location: ${safeUrl}\nStart-Position: ${ratio.toFixed(6)}\n`;
}

export class AirPlayPlayerProvider implements PlayerProvider {
  readonly protocol = 'airplay' as const;
  readonly label = 'AirPlay';
  private readonly allowLoopback: boolean;
  private readonly lastVolume = new Map<string, number>();

  constructor(opts: SafeNetOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  private baseUrl(ep: DiscoveredEndpoint): string {
    return `http://${formatHostPort(ep.host, ep.port || 7000)}`;
  }

  private async airplayRequest(
    ep: DiscoveredEndpoint,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: string,
    contentType?: string,
  ): Promise<string> {
    const headers: Record<string, string> = {
      'user-agent': 'Muse/1.0 AirPlay',
    };
    if (contentType) headers['content-type'] = contentType;
    const { res } = await safeSpeakerFetch(`${this.baseUrl(ep)}${path}`, {
      method,
      headers,
      body,
      timeoutMs: 5000,
    }, { allowLoopback: this.allowLoopback });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      throw new Error(`AirPlay ${method} ${path} failed (HTTP ${res.status}): ${text.slice(0, 140)}`);
    }
    return text;
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const [apHits, raopHits] = await Promise.all([
      mdnsBrowse('_airplay._tcp.local', timeoutMs),
      mdnsBrowse('_raop._tcp.local', timeoutMs),
    ]);
    const byKey = new Map<string, DiscoveredEndpoint>();

    const ingest = (hit: MdnsServiceHit, isAirPlayHttp: boolean) => {
      const info = parseAirPlayTxt(hit);
      const dedupeKey = info.mac || `${hit.ip}:${hit.port}`;
      const existing = byKey.get(dedupeKey);
      // Prefer `_airplay._tcp` (port 7000 HTTP media control) over `_raop._tcp` when both advertise the same device.
      if (existing && !isAirPlayHttp) return;
      byKey.set(dedupeKey, {
        protocol: 'airplay',
        endpointId: info.mac ? `airplay:${info.mac}` : `airplay:${info.deviceId}`,
        name: info.name,
        host: hit.ip,
        port: hit.port || 7000,
        mac: info.mac,
        udn: info.deviceId,
        model: info.model,
        manufacturer: 'Apple AirPlay',
        capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute'],
        metadata: {
          airplayVersion: String(info.airplayVersion),
          service: isAirPlayHttp ? 'airplay' : 'raop',
          ...(info.features ? { features: info.features } : {}),
        },
        lastSeenAt: new Date().toISOString(),
      });
    };

    for (const h of apHits) ingest(h, true);
    for (const h of raopHits) ingest(h, false);
    return [...byKey.values()];
  }

  async probeEndpoint(host: string, port = 7000, name?: string): Promise<DiscoveredEndpoint | null> {
    let model = 'AirPlay Receiver';
    let mac: string | null = null;
    let detectedName = name?.trim() || '';
    try {
      const { res } = await safeSpeakerFetch(`http://${formatHostPort(host, port)}/info`, {
        method: 'GET',
        timeoutMs: 2200,
      }, { allowLoopback: this.allowLoopback });
      if (res.ok) {
        const text = await res.text();
        const nameMatch = /<key>name<\/key>\s*<string>([^<]+)<\/string>/i.exec(text);
        const modelMatch = /<key>model<\/key>\s*<string>([^<]+)<\/string>/i.exec(text);
        const macMatch = /<key>(?:deviceid|macAddress)<\/key>\s*<string>([0-9a-fA-F:]{12,17})<\/string>/i.exec(text);
        if (!detectedName && nameMatch?.[1]) detectedName = nameMatch[1].trim();
        if (modelMatch?.[1]) model = modelMatch[1].trim();
        if (macMatch?.[1]) mac = macMatch[1].replace(/[^0-9a-fA-F]/g, '').toUpperCase();
      }
    } catch { /* fallback to static endpoint info */ }

    return {
      protocol: 'airplay',
      endpointId: mac ? `airplay:${mac}` : `airplay:${host}:${port}`,
      name: detectedName || `AirPlay (${host})`,
      host,
      port,
      mac,
      model,
      manufacturer: 'Apple AirPlay',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute'],
      metadata: { service: 'airplay' },
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const durSec = req.track.durationMs && req.track.durationMs > 0 ? req.track.durationMs / 1000 : 0;
    const startSec = req.startSec && req.startSec > 0 ? req.startSec : 0;
    const ratio = durSec > 0 ? Math.max(0, Math.min(0.99, startSec / durSec)) : 0;
    await this.airplayRequest(ep, 'POST', '/play', buildAirPlayPlayBody(req.streamUrl, ratio), 'text/parameters');
    if (startSec > 1 && durSec === 0) {
      try {
        await this.seek(ep, startSec);
        return { positionSec: startSec };
      } catch {
        return { positionSec: 0 };
      }
    }
    return { positionSec: startSec };
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    await this.airplayRequest(ep, 'POST', '/rate?value=0.000000');
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    await this.airplayRequest(ep, 'POST', '/rate?value=1.000000');
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    await this.airplayRequest(ep, 'POST', '/stop');
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    const pos = Math.max(0, sec).toFixed(3);
    await this.airplayRequest(ep, 'POST', `/scrub?position=${encodeURIComponent(pos)}`);
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const clamped = Math.max(0, Math.min(1, volume));
    this.lastVolume.set(ep.endpointId, clamped);
    await this.airplayRequest(ep, 'POST', `/volume?value=${clamped.toFixed(3)}`);
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    const target = muted ? 0 : (this.lastVolume.get(ep.endpointId) ?? 0.65);
    await this.airplayRequest(ep, 'POST', `/volume?value=${target.toFixed(3)}`);
  }
}
