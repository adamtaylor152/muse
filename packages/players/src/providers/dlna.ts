// DLNA / UPnP MediaRenderer (AVTransport + RenderingControl) provider.
import {
  buildDidlLiteMetadata,
  fetchUpnpDescription,
  formatUpnpTime,
  ssdpSearch,
  upnpSoapAction,
} from '../ssdp.ts';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

const AVT_SVC = 'urn:schemas-upnp-org:service:AVTransport:1';
const RC_SVC = 'urn:schemas-upnp-org:service:RenderingControl:1';

function getControlUrl(ep: DiscoveredEndpoint, key: 'avTransportUrl' | 'renderingControlUrl'): string {
  const url = ep.metadata?.[key];
  if (!url) throw new Error(`DLNA device "${ep.name}" is missing ${key}`);
  return url;
}

export class DlnaPlayerProvider implements PlayerProvider {
  readonly protocol = 'dlna' as const;
  readonly label = 'DLNA / UPnP';
  private readonly allowLoopback: boolean;

  constructor(opts: { allowLoopback?: boolean } = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const hits = await ssdpSearch('urn:schemas-upnp-org:device:MediaRenderer:1', timeoutMs);
    const out: DiscoveredEndpoint[] = [];
    const settled = await Promise.allSettled(
      hits.map(async (hit) => {
        const desc = await fetchUpnpDescription(hit.location, 2500, { allowLoopback: this.allowLoopback });
        if (!desc) return null;
        const avt = desc.services.find((s) => /AVTransport/i.test(s.serviceType));
        if (!avt) return null;
        const rc = desc.services.find((s) => /RenderingControl/i.test(s.serviceType));
        const ep: DiscoveredEndpoint = {
          protocol: 'dlna',
          endpointId: desc.udn || `dlna:${desc.host}:${desc.port}`,
          name: desc.friendlyName,
          host: desc.host,
          port: desc.port,
          mac: desc.mac ?? null,
          udn: desc.udn ?? null,
          model: desc.modelName ?? null,
          manufacturer: desc.manufacturer ?? null,
          capabilities: [
            'play', 'pause', 'stop', 'seek',
            ...(rc ? (['volume', 'mute'] as const) : []),
          ],
          metadata: {
            location: hit.location,
            avTransportUrl: avt.controlUrl,
            avTransportType: avt.serviceType,
            ...(rc ? { renderingControlUrl: rc.controlUrl, renderingControlType: rc.serviceType } : {}),
          },
          lastSeenAt: new Date().toISOString(),
        };
        return ep;
      }),
    );
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value) out.push(s.value);
    }
    return out;
  }

  async probeEndpoint(host: string, port = 1400, name?: string): Promise<DiscoveredEndpoint | null> {
    const candidates = [
      `http://${host}:${port}/description.xml`,
      `http://${host}:${port}/xml/device_description.xml`,
      `http://${host}:${port}/dmr.xml`,
    ];
    for (const loc of candidates) {
      const desc = await fetchUpnpDescription(loc, 1800, { allowLoopback: this.allowLoopback });
      const avt = desc?.services.find((s) => /AVTransport/i.test(s.serviceType));
      if (desc && avt) {
        const rc = desc.services.find((s) => /RenderingControl/i.test(s.serviceType));
        return {
          protocol: 'dlna',
          endpointId: desc.udn || `dlna:${host}:${port}`,
          name: name?.trim() || desc.friendlyName,
          host,
          port,
          mac: desc.mac ?? null,
          udn: desc.udn ?? null,
          model: desc.modelName ?? null,
          manufacturer: desc.manufacturer ?? null,
          capabilities: ['play', 'pause', 'stop', 'seek', ...(rc ? (['volume', 'mute'] as const) : [])],
          metadata: {
            location: loc,
            avTransportUrl: avt.controlUrl,
            avTransportType: avt.serviceType,
            ...(rc ? { renderingControlUrl: rc.controlUrl, renderingControlType: rc.serviceType } : {}),
          },
          lastSeenAt: new Date().toISOString(),
        };
      }
    }
    return null;
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number }> {
    const avtUrl = getControlUrl(ep, 'avTransportUrl');
    const avtType = ep.metadata?.avTransportType || AVT_SVC;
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
    if (req.startSec && req.startSec > 1) {
      try {
        await this.seek(ep, req.startSec);
        return { positionSec: req.startSec };
      } catch {
        // Playback started at 0s even though Seek failed; report actual applied position.
        return { positionSec: 0 };
      }
    }
    return { positionSec: 0 };
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    const avtUrl = getControlUrl(ep, 'avTransportUrl');
    const avtType = ep.metadata?.avTransportType || AVT_SVC;
    await upnpSoapAction(avtUrl, avtType, 'Pause', { InstanceID: 0 }, 5000, { allowLoopback: this.allowLoopback });
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    const avtUrl = getControlUrl(ep, 'avTransportUrl');
    const avtType = ep.metadata?.avTransportType || AVT_SVC;
    await upnpSoapAction(avtUrl, avtType, 'Play', { InstanceID: 0, Speed: 1 }, 5000, { allowLoopback: this.allowLoopback });
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    const avtUrl = getControlUrl(ep, 'avTransportUrl');
    const avtType = ep.metadata?.avTransportType || AVT_SVC;
    await upnpSoapAction(avtUrl, avtType, 'Stop', { InstanceID: 0 }, 5000, { allowLoopback: this.allowLoopback });
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    const avtUrl = getControlUrl(ep, 'avTransportUrl');
    const avtType = ep.metadata?.avTransportType || AVT_SVC;
    await upnpSoapAction(avtUrl, avtType, 'Seek', {
      InstanceID: 0,
      Unit: 'REL_TIME',
      Target: formatUpnpTime(sec),
    }, 5000, { allowLoopback: this.allowLoopback });
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const rcUrl = getControlUrl(ep, 'renderingControlUrl');
    const rcType = ep.metadata?.renderingControlType || RC_SVC;
    const vol100 = Math.max(0, Math.min(100, Math.round(volume * 100)));
    await upnpSoapAction(rcUrl, rcType, 'SetVolume', {
      InstanceID: 0,
      Channel: 'Master',
      DesiredVolume: vol100,
    }, 5000, { allowLoopback: this.allowLoopback });
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    const rcUrl = getControlUrl(ep, 'renderingControlUrl');
    const rcType = ep.metadata?.renderingControlType || RC_SVC;
    await upnpSoapAction(rcUrl, rcType, 'SetMute', {
      InstanceID: 0,
      Channel: 'Master',
      DesiredMute: muted ? 1 : 0,
    }, 5000, { allowLoopback: this.allowLoopback });
  }
}
