// Pure-Node SSDP (UPnP M-SEARCH multicast) discovery & UPnP device description XML parser.
import dgram from 'node:dgram';
import { safeSpeakerFetch } from './net.ts';

export type SsdpHit = {
  location: string;
  st: string;
  usn: string;
  server: string;
  remoteAddress: string;
  headers: Record<string, string>;
};

export type UpnpServiceInfo = {
  serviceType: string;
  controlUrl: string;
};

export type UpnpDeviceDescription = {
  friendlyName: string;
  roomName?: string;
  manufacturer?: string;
  modelName?: string;
  udn?: string;
  mac?: string;
  host: string;
  port: number;
  baseUrl: string;
  services: UpnpServiceInfo[];
};

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;

export function parseSsdpPacket(raw: string, remoteAddress: string): SsdpHit | null {
  const lines = raw.split(/\r?\n/);
  if (!lines[0] || !/^HTTP\/1\.[01]\s+200\b/i.test(lines[0])) return null;
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i]!.indexOf(':');
    if (idx <= 0) continue;
    const k = lines[i]!.slice(0, idx).trim().toLowerCase();
    const v = lines[i]!.slice(idx + 1).trim();
    if (k) headers[k] = v;
  }
  const location = headers.location;
  if (!location) return null;
  return {
    location,
    st: headers.st ?? '',
    usn: headers.usn ?? '',
    server: headers.server ?? '',
    remoteAddress,
    headers,
  };
}

/** Sends an SSDP M-SEARCH multicast probe for `searchTarget` and collects unique `LOCATION` hits. */
export async function ssdpSearch(searchTarget: string, timeoutMs = 1800): Promise<SsdpHit[]> {
  return new Promise((resolve) => {
    const hits = new Map<string, SsdpHit>();
    let done = false;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    const finish = () => {
      if (done) return;
      done = true;
      try { sock.close(); } catch { /* ignore */ }
      resolve([...hits.values()]);
    };

    const timer = setTimeout(finish, Math.max(300, timeoutMs));
    sock.on('error', () => {
      clearTimeout(timer);
      finish();
    });
    sock.on('message', (buf, rinfo) => {
      const parsed = parseSsdpPacket(buf.toString('utf8'), rinfo.address);
      if (parsed && !hits.has(parsed.location)) {
        hits.set(parsed.location, parsed);
      }
    });
    sock.bind(0, () => {
      const mx = Math.max(1, Math.min(3, Math.floor(timeoutMs / 1000)));
      const msg = Buffer.from(
        `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_ADDR}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: ${mx}\r\nST: ${searchTarget}\r\n\r\n`,
        'utf8',
      );
      sock.send(msg, 0, msg.length, SSDP_PORT, SSDP_ADDR, () => {
        // Send a second UDP probe 200ms later for lossy Wi-Fi multicast reliability
        setTimeout(() => {
          if (!done) {
            try { sock.send(msg, 0, msg.length, SSDP_PORT, SSDP_ADDR); } catch { /* ignore */ }
          }
        }, 200);
      });
    });
  });
}

function xmlTag(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(xml);
  if (!m?.[1]) return undefined;
  return decodeXmlEntities(m[1].trim());
}

export function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function parseUpnpDeviceXml(xml: string, locationUrl: string): UpnpDeviceDescription | null {
  let u: URL;
  try { u = new URL(locationUrl); } catch { return null; }
  const friendlyName = xmlTag(xml, 'roomName') || xmlTag(xml, 'friendlyName');
  if (!friendlyName) return null;
  const udn = xmlTag(xml, 'UDN');
  // Sonos RINCON_<12-hex-mac>01400 embeds the exact hardware MAC address!
  let mac = xmlTag(xml, 'MACAddress') || xmlTag(xml, 'serialNum');
  if (!mac && udn) {
    const rincon = /RINCON_([0-9A-Fa-f]{12})/i.exec(udn);
    if (rincon?.[1]) mac = rincon[1].toUpperCase();
  }
  // Per UPnP Device Architecture 1.1 Section 2.3, resolve relative controlURLs against URLBase if present,
  // otherwise against the description document's full URL (preserving directory path for relative URLs).
  let serviceBase = u.href;
  const rawUrlBase = xmlTag(xml, 'URLBase');
  if (rawUrlBase) {
    try {
      const parsedBase = new URL(rawUrlBase, u.href);
      if (parsedBase.protocol === 'http:' || parsedBase.protocol === 'https:') {
        serviceBase = parsedBase.href;
      }
    } catch { /* fallback to locationUrl */ }
  }

  const services: UpnpServiceInfo[] = [];
  const svcRe = /<service\b[^>]*>([\s\S]*?)<\/service>/gi;
  let m: RegExpExecArray | null;
  while ((m = svcRe.exec(xml)) !== null) {
    const block = m[1]!;
    const serviceType = xmlTag(block, 'serviceType');
    const controlPath = xmlTag(block, 'controlURL');
    if (!serviceType || !controlPath) continue;
    try {
      const controlUrl = new URL(controlPath, serviceBase).href;
      services.push({ serviceType, controlUrl });
    } catch { /* ignore invalid controlURL */ }
  }
  return {
    friendlyName,
    roomName: xmlTag(xml, 'roomName'),
    manufacturer: xmlTag(xml, 'manufacturer'),
    modelName: xmlTag(xml, 'modelName'),
    udn,
    mac,
    host: u.hostname,
    port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
    baseUrl: new URL(serviceBase).origin,
    services,
  };
}

export async function fetchUpnpDescription(
  locationUrl: string,
  timeoutMs = 2500,
  opts: { allowLoopback?: boolean } = {},
): Promise<UpnpDeviceDescription | null> {
  try {
    const { res, finalUrl } = await safeSpeakerFetch(locationUrl, { timeoutMs }, opts);
    if (!res.ok) return null;
    const xml = await res.text();
    return parseUpnpDeviceXml(xml, finalUrl);
  } catch {
    return null;
  }
}

/** Sends a UPnP SOAP action (used by both DLNA MediaRenderer and Sonos S1/S2). */
export async function upnpSoapAction(
  controlUrl: string,
  serviceType: string,
  action: string,
  args: Record<string, string | number>,
  timeoutMs = 5000,
  opts: { allowLoopback?: boolean } = {},
): Promise<string> {
  const argXml = Object.entries(args)
    .map(([k, v]) => `<${k}>${escapeXml(String(v))}</${k}>`)
    .join('');
  const envelope = `<?xml version="1.0" encoding="utf-8"?>`
    + `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">`
    + `<s:Body><u:${action} xmlns:u="${escapeXml(serviceType)}">${argXml}</u:${action}></s:Body></s:Envelope>`;
  const { res } = await safeSpeakerFetch(controlUrl, {
    method: 'POST',
    headers: {
      'content-type': 'text/xml; charset="utf-8"',
      soapaction: `"${serviceType}#${action}"`,
    },
    body: envelope,
    timeoutMs,
  }, opts);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`UPnP ${action} failed (HTTP ${res.status}): ${text.slice(0, 180)}`);
  }
  return text;
}

/** Builds a standards-compliant DIDL-Lite metadata string for DLNA & Sonos AVTransport. */
export function buildDidlLiteMetadata(opts: {
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  streamUrl: string;
  contentType: string;
  durationSec?: number;
}): string {
  const durAttr = opts.durationSec && opts.durationSec > 0
    ? ` duration="${formatUpnpTime(opts.durationSec)}"`
    : '';
  const artTag = opts.coverUrl
    ? `<upnp:albumArtURI>${escapeXml(opts.coverUrl)}</upnp:albumArtURI>`
    : '';
  const albumTag = opts.album
    ? `<upnp:album>${escapeXml(opts.album)}</upnp:album>`
    : '';
  return `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" `
    + `xmlns:dc="http://purl.org/dc/elements/1.1/" `
    + `xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">`
    + `<item id="1" parentID="0" restricted="1">`
    + `<dc:title>${escapeXml(opts.title)}</dc:title>`
    + `<dc:creator>${escapeXml(opts.artist)}</dc:creator>`
    + `<upnp:artist>${escapeXml(opts.artist)}</upnp:artist>`
    + albumTag
    + artTag
    + `<upnp:class>object.item.audioItem.musicTrack</upnp:class>`
    + `<res protocolInfo="http-get:*:${escapeXml(opts.contentType)}:*"${durAttr}>${escapeXml(opts.streamUrl)}</res>`
    + `</item></DIDL-Lite>`;
}

export function formatUpnpTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}
