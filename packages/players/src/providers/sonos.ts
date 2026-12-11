// Sonos S1 / S2 native UPnP provider with ZoneGroupTopology multi-room grouping & ungrouping.
import {
  buildDidlLiteMetadata,
  decodeXmlEntities,
  fetchUpnpDescription,
  formatUpnpTime,
  ssdpSearch,
  upnpSoapAction,
} from '../ssdp.ts';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

const SONOS_AVT = 'urn:schemas-upnp-org:service:AVTransport:1';
const SONOS_RC = 'urn:schemas-upnp-org:service:RenderingControl:1';
const SONOS_ZGT = 'urn:schemas-upnp-org:service:ZoneGroupTopology:1';

export type SonosZoneGroup = {
  coordinatorUdn: string;
  groupId: string;
  memberUdns: string[];
};

/** Parses Sonos `ZoneGroupState` XML into room groups with coordinator & member RINCON IDs. */
export function parseSonosZoneGroupState(rawSoapXml: string): SonosZoneGroup[] {
  const innerMatch = /<ZoneGroupState>([\s\S]*?)<\/ZoneGroupState>/i.exec(rawSoapXml);
  const xml = innerMatch?.[1] ? decodeXmlEntities(innerMatch[1]) : rawSoapXml;
  const groups: SonosZoneGroup[] = [];
  const groupRe = /<ZoneGroup\b([^>]*)>([\s\S]*?)<\/ZoneGroup>/gi;
  let gm: RegExpExecArray | null;
  while ((gm = groupRe.exec(xml)) !== null) {
    const attrs = gm[1]!;
    const body = gm[2]!;
    const coord = /Coordinator="([^"]+)"/i.exec(attrs)?.[1];
    const id = /ID="([^"]+)"/i.exec(attrs)?.[1];
    if (!coord || !id) continue;
    const members: string[] = [];
    const memRe = /<ZoneGroupMember\b([^>]*)\/?>/gi;
    let mm: RegExpExecArray | null;
    while ((mm = memRe.exec(body)) !== null) {
      const ma = mm[1]!;
      // Skip invisible bonded satellites/subs
      if (/Invisible="1"/i.test(ma)) continue;
      const uuid = /UUID="([^"]+)"/i.exec(ma)?.[1];
      if (uuid) members.push(uuid);
    }
    if (members.length) {
      groups.push({ coordinatorUdn: coord, groupId: id, memberUdns: members });
    }
  }
  return groups;
}

function rinconId(ep: DiscoveredEndpoint): string {
  const raw = ep.metadata?.rinconId || ep.udn || ep.endpointId;
  return raw.replace(/^uuid:/i, '');
}

function sonosUrl(ep: DiscoveredEndpoint, path: string): string {
  return `http://${ep.host}:${ep.port || 1400}${path}`;
}

export class SonosPlayerProvider implements PlayerProvider {
  readonly protocol = 'sonos' as const;
  readonly label = 'Sonos';
  private readonly allowLoopback: boolean;

  constructor(opts: { allowLoopback?: boolean } = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const hits = await ssdpSearch('urn:schemas-upnp-org:device:ZonePlayer:1', timeoutMs);
    const endpoints: DiscoveredEndpoint[] = [];
    const settled = await Promise.allSettled(
      hits.map(async (hit) => {
        const desc = await fetchUpnpDescription(hit.location, 2500, { allowLoopback: this.allowLoopback });
        if (!desc) return null;
        if (desc.manufacturer && !/sonos/i.test(desc.manufacturer)) return null;
        const rincon = (desc.udn ?? '').replace(/^uuid:/i, '') || `sonos:${desc.host}`;
        const ep: DiscoveredEndpoint = {
          protocol: 'sonos',
          endpointId: rincon,
          name: desc.roomName || desc.friendlyName,
          host: desc.host,
          port: desc.port || 1400,
          mac: desc.mac ?? null,
          udn: desc.udn ?? `uuid:${rincon}`,
          model: desc.modelName ?? 'Sonos Speaker',
          manufacturer: 'Sonos',
          capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'group', 'announce'],
          metadata: {
            location: hit.location,
            rinconId: rincon,
            avTransportUrl: sonosUrl({ host: desc.host, port: desc.port || 1400 } as DiscoveredEndpoint, '/MediaRenderer/AVTransport/Control'),
            renderingControlUrl: sonosUrl({ host: desc.host, port: desc.port || 1400 } as DiscoveredEndpoint, '/MediaRenderer/RenderingControl/Control'),
            zoneGroupTopologyUrl: sonosUrl({ host: desc.host, port: desc.port || 1400 } as DiscoveredEndpoint, '/ZoneGroupTopology/Control'),
          },
          lastSeenAt: new Date().toISOString(),
        };
        return ep;
      }),
    );

    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value) endpoints.push(s.value);
    }

    // Best-effort ZoneGroupTopology query from the first discovered Sonos speaker to hydrate native multi-room groups.
    if (endpoints.length > 0) {
      const zgtUrl = endpoints[0]!.metadata?.zoneGroupTopologyUrl;
      if (zgtUrl) {
        try {
          const xml = await upnpSoapAction(zgtUrl, SONOS_ZGT, 'GetZoneGroupState', {}, 2500, { allowLoopback: this.allowLoopback });
          const groups = parseSonosZoneGroupState(xml);
          for (const g of groups) {
            // Only mark rooms as grouped when the zone group contains more than one visible member,
            // so standalone rooms stay eligible for "Group w/" in the Devices picker.
            if (g.memberUdns.length <= 1) continue;
            for (const ep of endpoints) {
              const id = rinconId(ep);
              if (g.memberUdns.includes(id)) {
                ep.groupId = g.groupId;
                ep.groupCoordinatorId = g.coordinatorUdn;
                ep.groupMemberIds = g.memberUdns;
              }
            }
          }
        } catch { /* best-effort */ }
      }
    }

    return endpoints;
  }

  async probeEndpoint(host: string, port = 1400, name?: string): Promise<DiscoveredEndpoint | null> {
    const loc = `http://${host}:${port}/xml/device_description.xml`;
    const desc = await fetchUpnpDescription(loc, 2000, { allowLoopback: this.allowLoopback });
    const rincon = (desc?.udn ?? '').replace(/^uuid:/i, '') || `sonos:${host}:${port}`;
    return {
      protocol: 'sonos',
      endpointId: rincon,
      name: name?.trim() || desc?.roomName || desc?.friendlyName || `Sonos (${host})`,
      host,
      port,
      mac: desc?.mac ?? null,
      udn: desc?.udn ?? `uuid:${rincon}`,
      model: desc?.modelName ?? 'Sonos Speaker',
      manufacturer: 'Sonos',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'group', 'announce'],
      metadata: {
        location: loc,
        rinconId: rincon,
        avTransportUrl: `http://${host}:${port}/MediaRenderer/AVTransport/Control`,
        renderingControlUrl: `http://${host}:${port}/MediaRenderer/RenderingControl/Control`,
        zoneGroupTopologyUrl: `http://${host}:${port}/ZoneGroupTopology/Control`,
      },
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const avtUrl = ep.metadata?.avTransportUrl || sonosUrl(ep, '/MediaRenderer/AVTransport/Control');
    const didl = buildDidlLiteMetadata({
      title: req.track.title,
      artist: req.track.artist,
      album: req.track.album,
      coverUrl: req.track.coverUrl,
      streamUrl: req.streamUrl,
      contentType: req.contentType,
      durationSec: req.track.durationMs ? req.track.durationMs / 1000 : undefined,
    });
    await upnpSoapAction(avtUrl, SONOS_AVT, 'SetAVTransportURI', {
      InstanceID: 0,
      CurrentURI: req.streamUrl,
      CurrentURIMetaData: didl,
    }, 5000, { allowLoopback: this.allowLoopback });
    await upnpSoapAction(avtUrl, SONOS_AVT, 'Play', { InstanceID: 0, Speed: 1 }, 5000, { allowLoopback: this.allowLoopback });
    if (req.startSec && req.startSec > 1) {
      try {
        await this.seek(ep, req.startSec);
        return { positionSec: req.startSec };
      } catch {
        // Playback started at 0s even though post-play Seek failed; report actual applied position.
        return { positionSec: 0 };
      }
    }
    return { positionSec: 0 };
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    const avtUrl = ep.metadata?.avTransportUrl || sonosUrl(ep, '/MediaRenderer/AVTransport/Control');
    await upnpSoapAction(avtUrl, SONOS_AVT, 'Pause', { InstanceID: 0 }, 5000, { allowLoopback: this.allowLoopback });
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    const avtUrl = ep.metadata?.avTransportUrl || sonosUrl(ep, '/MediaRenderer/AVTransport/Control');
    await upnpSoapAction(avtUrl, SONOS_AVT, 'Play', { InstanceID: 0, Speed: 1 }, 5000, { allowLoopback: this.allowLoopback });
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    const avtUrl = ep.metadata?.avTransportUrl || sonosUrl(ep, '/MediaRenderer/AVTransport/Control');
    await upnpSoapAction(avtUrl, SONOS_AVT, 'Stop', { InstanceID: 0 }, 5000, { allowLoopback: this.allowLoopback });
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    const avtUrl = ep.metadata?.avTransportUrl || sonosUrl(ep, '/MediaRenderer/AVTransport/Control');
    await upnpSoapAction(avtUrl, SONOS_AVT, 'Seek', {
      InstanceID: 0,
      Unit: 'REL_TIME',
      Target: formatUpnpTime(sec),
    }, 5000, { allowLoopback: this.allowLoopback });
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const rcUrl = ep.metadata?.renderingControlUrl || sonosUrl(ep, '/MediaRenderer/RenderingControl/Control');
    const vol100 = Math.max(0, Math.min(100, Math.round(volume * 100)));
    await upnpSoapAction(rcUrl, SONOS_RC, 'SetVolume', {
      InstanceID: 0,
      Channel: 'Master',
      DesiredVolume: vol100,
    }, 5000, { allowLoopback: this.allowLoopback });
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    const rcUrl = ep.metadata?.renderingControlUrl || sonosUrl(ep, '/MediaRenderer/RenderingControl/Control');
    await upnpSoapAction(rcUrl, SONOS_RC, 'SetMute', {
      InstanceID: 0,
      Channel: 'Master',
      DesiredMute: muted ? 1 : 0,
    }, 5000, { allowLoopback: this.allowLoopback });
  }

  /** Native Sonos grouping: points the joining room's AVTransport at `x-rincon:<coordinatorRinconId>`. */
  async joinGroup(ep: DiscoveredEndpoint, coordinator: DiscoveredEndpoint): Promise<void> {
    const avtUrl = ep.metadata?.avTransportUrl || sonosUrl(ep, '/MediaRenderer/AVTransport/Control');
    const coordId = rinconId(coordinator);
    await upnpSoapAction(avtUrl, SONOS_AVT, 'SetAVTransportURI', {
      InstanceID: 0,
      CurrentURI: `x-rincon:${coordId}`,
      CurrentURIMetaData: '',
    }, 5000, { allowLoopback: this.allowLoopback });
  }

  /** Native Sonos ungrouping: promotes the room back to a standalone group coordinator. */
  async leaveGroup(ep: DiscoveredEndpoint): Promise<void> {
    const avtUrl = ep.metadata?.avTransportUrl || sonosUrl(ep, '/MediaRenderer/AVTransport/Control');
    await upnpSoapAction(avtUrl, SONOS_AVT, 'BecomeCoordinatorOfStandaloneGroup', { InstanceID: 0 }, 5000, { allowLoopback: this.allowLoopback });
  }
}
