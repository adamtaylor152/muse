// Pure-Node SSDP (UPnP M-SEARCH multicast) discovery & UPnP device description XML parser.
import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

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
const MAX_REDIRECTS = 3;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

function isBlockedIp(ip: string, allowLoopback = false): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (clean.startsWith('::ffff:')) {
    return isBlockedIp(clean.slice(7), allowLoopback);
  }
  const version = isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    const [a, b, c, d] = parts;
    if (a == null || b == null || c == null || d == null) return true;
    // 0.0.0.0/8 (unspecified)
    if (a === 0) return true;
    // 127.0.0.0/8 (loopback)
    if (a === 127) return !allowLoopback;
    // 169.254.0.0/16 (link-local / cloud IMDS 169.254.169.254, ECS 169.254.170.2)
    if (a === 169 && b === 254) return true;
    // Alibaba Cloud metadata 100.100.100.200
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    // Multicast & broadcast (224.0.0.0/4, 240.0.0.0/4)
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    if (clean === '::' || clean === '0:0:0:0:0:0:0:0') return true;
    if (clean === '::1' || clean === '0:0:0:0:0:0:0:1') return !allowLoopback;
    // AWS EC2 IPv6 IMDS
    if (clean === 'fd00:ec2::254') return true;
    // IPv6 multicast ff00::/8
    if (clean.startsWith('ff')) return true;
    return false;
  }
  return true;
}

/**
 * Shared SSRF destination policy for UPnP discovery LOCATION URLs, HTTP redirects, and SOAP control URLs.
 * Permits intended LAN speakers while rejecting loopback, unspecified, multicast, and cloud metadata endpoints.
 */
export async function assertSafeSpeakerUrl(
  rawUrl: string,
  opts: { allowLoopback?: boolean } = {},
): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('Invalid speaker URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Unsupported speaker URL protocol: ${u.protocol}`);
  }
  if (u.username || u.password) {
    throw new Error('Speaker URL must not contain credentials');
  }
  const host = u.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('Speaker URL is missing hostname');
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost')) {
    if (!(opts.allowLoopback && (host === 'localhost' || host === 'localhost.localdomain'))) {
      throw new Error(`Blocked speaker destination host: ${host}`);
    }
  }
  if (isIP(host)) {
    if (isBlockedIp(host, opts.allowLoopback)) {
      throw new Error(`Blocked speaker destination IP: ${host}`);
    }
    return u;
  }
  // Resolve hostname and validate every returned address to prevent DNS rebinding to loopback/metadata.
  const addrs = await lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) {
    throw new Error(`Could not resolve speaker host: ${host}`);
  }
  for (const a of addrs) {
    if (isBlockedIp(a.address, opts.allowLoopback)) {
      throw new Error(`Speaker host "${host}" resolves to blocked IP ${a.address}`);
    }
  }
  return u;
}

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
    let current = await assertSafeSpeakerUrl(locationUrl, opts);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(current.href, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status >= 300 && res.status < 400) {
        const nextLoc = res.headers.get('location');
        if (!nextLoc || hop === MAX_REDIRECTS) return null;
        current = await assertSafeSpeakerUrl(new URL(nextLoc, current.href).href, opts);
        continue;
      }
      if (!res.ok) return null;
      const xml = await res.text();
      return parseUpnpDeviceXml(xml, current.href);
    }
    return null;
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
  const safeUrl = await assertSafeSpeakerUrl(controlUrl, opts);
  const argXml = Object.entries(args)
    .map(([k, v]) => `<${k}>${escapeXml(String(v))}</${k}>`)
    .join('');
  const envelope = `<?xml version="1.0" encoding="utf-8"?>`
    + `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">`
    + `<s:Body><u:${action} xmlns:u="${escapeXml(serviceType)}">${argXml}</u:${action}></s:Body></s:Envelope>`;
  const res = await fetch(safeUrl.href, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'text/xml; charset="utf-8"',
      soapaction: `"${serviceType}#${action}"`,
    },
    body: envelope,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`UPnP ${action} refused redirect (HTTP ${res.status})`);
  }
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
