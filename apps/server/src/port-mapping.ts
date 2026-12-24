// Asking the home router to let connections from outside reach Muse, so the owner does not have to open a port by
// hand. Three protocols do this and routers support different ones, so each is tried in turn:
//   PCP (RFC 6887) and NAT-PMP (RFC 6886): one small UDP exchange with the router on port 5351.
//   UPnP IGD: find the router by SSDP, read its description, send one SOAP request.
// Only Node's standard library is used: each protocol is a few dozen lines, and a dependency would bring more code
// than this file to audit. Everything a router or another device on the network sends back is treated as untrusted:
// sizes are capped, addresses are checked, and nothing from an answer is used to build a request.
import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';

export type Mapping = { protocol: 'pcp' | 'nat-pmp' | 'upnp'; externalPort: number; externalAddress: string | null; lifetimeSec: number };
/** What asking the router gave: the mapping, whether its IPv6 firewall let the port in, and that opening's id there. */
export type Opened = { mapping: Mapping | null; ipv6Opened: boolean; pinhole: number | null };
export type AddressKind = 'public' | 'private' | 'carrier' | 'none';

const quad = (s: string) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  const n = m?.slice(1).map(Number);
  return n && n.every((x) => x <= 255) ? (n as [number, number, number, number]) : null;
};
/**
 * What kind of IPv4 address a router says it has on the outside. `private` means a second router sits in front of
 * it; `carrier` (100.64.0.0/10) means the internet provider shares one address between customers. Neither can be
 * reached from outside, whatever port is open.
 */
export function addressKind(ip: string | null | undefined): AddressKind {
  const q = ip ? quad(ip) : null;
  if (!q) return 'none';
  const [a, b] = q;
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'carrier';
  if (a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224 || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19))) return 'none';
  return 'public';
}

/** The address this machine sends from to reach the internet. Nothing is sent: a UDP socket is only pointed outward and asked where it stands. */
export const routedAddress = () => new Promise<string | null>((resolve) => {
  const sock = dgram.createSocket('udp4');
  const done = (a: string | null) => { try { sock.close(); } catch { /* already closed */ } resolve(a); };
  sock.on('error', () => done(null));
  sock.connect(9, '192.0.2.1', () => done(sock.address().address));
});

/**
 * This machine's address on the home network, and any IPv6 addresses the internet can route to (2000::/3). With
 * several networks (Docker's, a VPN's), the home network is the one the default route leaves by.
 */
export async function localAddresses(nets: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(), routed: () => Promise<string | null> = routedAddress) {
  const all = Object.values(nets).flatMap((n) => n ?? []).filter((a) => !a.internal);
  const home = all.filter((a) => a.family === 'IPv4' && addressKind(a.address) === 'private');
  const via = home.length > 1 ? await routed() : null;
  const lan = (home.find((a) => a.address === via) ?? home[0])?.address ?? null;
  const ipv6 = [...new Set(all.filter((a) => a.family === 'IPv6' && /^[23][0-9a-f]{3}:/i.test(a.address) && !/^2001:0?db8:/i.test(a.address)).map((a) => a.address))];
  return { lan, ipv6 };
}

/** The router's address: `MUSE_GATEWAY`, else the default route, else the usual place for one. */
export async function defaultGateway(lan: string): Promise<string> {
  const set = process.env.MUSE_GATEWAY;
  if (set && quad(set)) return set;
  let found: string | undefined;
  if (process.platform === 'linux') {
    // Iface Destination Gateway Flags RefCnt Use Metric Mask ...: the default route has destination and mask 00000000;
    // the gateway is hex, lowest byte first.
    const row = (await readFile('/proc/net/route', 'utf8').catch(() => '')).split('\n').map((l) => l.split('\t')).find((c) => c[1] === '00000000' && c[7] === '00000000' && /^[0-9A-Fa-f]{8}$/.test(c[2] ?? ''));
    if (row) found = row[2]!.match(/../g)!.reverse().map((h) => parseInt(h, 16)).join('.');
  } else if (process.platform === 'darwin') {
    const out = await promisify(execFile)('/sbin/route', ['-n', 'get', 'default'], { timeout: 2000 }).then((r) => r.stdout, () => '');
    found = /gateway:\s*(\d+\.\d+\.\d+\.\d+)/.exec(out)?.[1];
  } else if (process.platform === 'win32') {
    // Network Destination  Netmask  Gateway  Interface  Metric. Not run on Windows by the tests.
    const out = await promisify(execFile)('route', ['print', '-4', '0.0.0.0'], { timeout: 2000, windowsHide: true }).then((r) => r.stdout, () => '');
    found = /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)/m.exec(out)?.[1];
  }
  // ponytail: no route table to read (a locked-down container): home routers nearly always sit at .1, and
  // MUSE_GATEWAY says otherwise.
  return found && addressKind(found) === 'private' ? found : lan.replace(/\d+$/, '1');
}

/** Send one datagram, a few times with growing waits, and give back the first answer from that address that `ok` accepts. */
function ask(host: string, port: number, msg: Buffer, ok: (b: Buffer) => boolean, waitsMs = [250, 500, 1000]): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let timer: NodeJS.Timeout | undefined;
    let open = true;
    const done = (b: Buffer | null) => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      sock.close();
      resolve(b);
    };
    sock.on('error', () => done(null));
    sock.on('message', (b, from) => { if (from.address === host && from.port === port && ok(b)) done(b); });
    const send = (n: number) => {
      if (n >= waitsMs.length) return done(null);
      sock.send(msg, port, host, (err) => { if (err) done(null); });
      timer = setTimeout(() => send(n + 1), waitsMs[n]);
    };
    send(0);
  });
}

/** NAT-PMP: map TCP `internalPort` for `lifetimeSec` (0 removes the mapping). */
export async function natPmp(gateway: string, internalPort: number, externalPort: number, lifetimeSec: number, port = 5351): Promise<Mapping | null> {
  const req = Buffer.alloc(12);
  req[1] = 2; // opcode 2: map TCP
  req.writeUInt16BE(internalPort, 4);
  req.writeUInt16BE(lifetimeSec ? externalPort : 0, 6);
  req.writeUInt32BE(lifetimeSec, 8);
  const res = await ask(gateway, port, req, (b) => b.length >= 16 && b[0] === 0 && b[1] === 130);
  if (!res || res.readUInt16BE(2) !== 0 || res.readUInt16BE(8) !== internalPort || (lifetimeSec && !res.readUInt16BE(10))) return null;
  const addr = lifetimeSec ? await ask(gateway, port, Buffer.from([0, 0]), (b) => b.length >= 12 && b[0] === 0 && b[1] === 128) : null;
  return {
    protocol: 'nat-pmp', externalPort: res.readUInt16BE(10), lifetimeSec: res.readUInt32BE(12),
    externalAddress: addr && addr.readUInt16BE(2) === 0 ? [...addr.subarray(8, 12)].join('.') : null,
  };
}

/**
 * PCP: the same request in NAT-PMP's successor. The answer carries the outside address as well as the port. `nonce`
 * is the mapping's 12 bytes: a router only renews or removes a mapping for the nonce that made it (RFC 6887 11.3).
 */
export async function pcp(gateway: string, lan: string, internalPort: number, externalPort: number, lifetimeSec: number, port = 5351, nonce: Buffer = randomBytes(12)): Promise<Mapping | null> {
  if (nonce.length !== 12) return null;
  const mapped = (ip: string) => Buffer.concat([Buffer.alloc(10), Buffer.from([0xff, 0xff]), Buffer.from(quad(ip)!)]); // an IPv4 address in PCP's 16 bytes
  const req = Buffer.alloc(60);
  req[0] = 2; // version
  req[1] = 1; // opcode MAP
  req.writeUInt32BE(lifetimeSec, 4);
  mapped(lan).copy(req, 8);
  nonce.copy(req, 24);
  req[36] = 6; // TCP
  req.writeUInt16BE(internalPort, 40);
  req.writeUInt16BE(lifetimeSec ? externalPort : 0, 42);
  mapped('0.0.0.0').copy(req, 44);
  // A router that only speaks NAT-PMP answers at once with version 0: that ends the wait.
  const res = await ask(gateway, port, req, (b) => (b.length >= 4 && b[0] === 0) || (b.length >= 60 && b[0] === 2 && b[1] === 0x81 && b.subarray(24, 36).equals(nonce)));
  if (!res || res[0] !== 2 || res[3] !== 0 || res.readUInt16BE(40) !== internalPort || (lifetimeSec && !res.readUInt16BE(42))) return null;
  const v4 = res.subarray(44, 56).equals(mapped('0.0.0.0').subarray(0, 12)) ? [...res.subarray(56, 60)].join('.') : null;
  return { protocol: 'pcp', externalPort: res.readUInt16BE(42), lifetimeSec: res.readUInt32BE(4), externalAddress: v4 };
}

// ---------- UPnP ----------

/**
 * The description address in an SSDP answer, if the answer is the router's own: it came from the router's address
 * and points back at that same address. Any device on the network can answer a search, and what it names is then
 * fetched and sent requests, so an answer from anywhere else, or one naming another machine, is not believed.
 */
export function upnpLocation(answer: Buffer, from: string, gateway: string): string | null {
  const text = answer.subarray(0, 2048).toString('latin1');
  const location = /^location:\s*(\S+)\s*$/im.exec(text)?.[1];
  if (from !== gateway || !/InternetGatewayDevice/i.test(text) || !location) return null;
  try {
    const u = new URL(location);
    return u.protocol === 'http:' && u.hostname === gateway && addressKind(u.hostname) === 'private' ? u.href : null;
  } catch { return null; }
}

/** Find the router's UPnP description on the home network. */
export function findUpnpRouter(lan: string, gateway: string, timeoutMs = 2500): Promise<string | null> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let open = true;
    const done = (v: string | null) => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      sock.close();
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    sock.on('error', () => done(null));
    sock.on('message', (b, from) => { const found = upnpLocation(b, from.address, gateway); if (found) done(found); });
    sock.bind(0, lan, () => {
      const search = Buffer.from(['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 2', 'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1', '', ''].join('\r\n'));
      for (const wait of [0, 400]) setTimeout(() => { if (open) sock.send(search, 1900, '239.255.255.250', () => undefined); }, wait);
    });
  });
}

const CAP = 256 * 1024;
/** An answer's text, refusing one larger than a router's description could be. */
async function text(res: Response): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > CAP) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type Service = { type: string; control: string };
async function upnpServices(location: string, fetchImpl: typeof fetch): Promise<Service[]> {
  const res = await fetchImpl(location, { signal: AbortSignal.timeout(4000), redirect: 'error' }).catch(() => null);
  const xml = res?.ok ? await text(res).catch(() => null) : null;
  if (!xml) return [];
  // Cut by hand: a pattern that looks ahead for the closing tag takes seconds on a description made to stall it.
  return xml.split('<service>').slice(1).flatMap((part) => {
    const end = part.indexOf('</service>');
    if (end < 0) return [];
    const service = part.slice(0, end);
    const type = /<serviceType>\s*([^<\s]+)\s*<\/serviceType>/.exec(service)?.[1];
    const control = /<controlURL>\s*([^<\s]+)\s*<\/controlURL>/.exec(service)?.[1];
    if (!type || !control) return [];
    try {
      const u = new URL(control, location);
      // The router is asked at the address it was found at, never wherever its description points.
      return u.host === new URL(location).host && u.protocol === 'http:' ? [{ type, control: u.href }] : [];
    } catch { return []; }
  });
}

async function soap(s: Service, action: string, args: Record<string, string | number>, fetchImpl: typeof fetch): Promise<{ ok: boolean; body: string }> {
  // Every value put here is a number, a checked address or a fixed word: nothing a router sent is echoed back to it.
  const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${s.type}">${Object.entries(args).map(([k, v]) => `<${k}>${v}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`;
  const res = await fetchImpl(s.control, { method: 'POST', headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${s.type}#${action}"` }, body, signal: AbortSignal.timeout(4000), redirect: 'error' }).catch(() => null);
  return { ok: Boolean(res?.ok), body: (res ? await text(res).catch(() => null) : null) ?? '' };
}

const WAN = /^urn:schemas-upnp-org:service:WAN(IP|PPP)Connection:[12]$/;
const FIREWALL6 = /^urn:schemas-upnp-org:service:WANIPv6FirewallControl:1$/;

/**
 * UPnP at a router whose description is at `location`: map TCP `internalPort` to `lan` (lifetime 0 removes it), and
 * where the router has an IPv6 firewall it lets devices open, let `ipv6` in on the same port. `pinhole` is the
 * opening made last time: it is renewed rather than made again, and removed with the mapping.
 */
export async function upnp(location: string, lan: string, internalPort: number, externalPort: number, lifetimeSec: number, { ipv6, ipv6Only = false, pinhole: had = null, fetch: fetchImpl = fetch }: { ipv6?: string; ipv6Only?: boolean; pinhole?: number | null; fetch?: typeof fetch } = {}): Promise<Opened> {
  if (!quad(lan)) return { mapping: null, ipv6Opened: false, pinhole: null };
  const services = await upnpServices(location, fetchImpl);
  const wan = ipv6Only ? undefined : services.find((s) => WAN.test(s.type));
  let mapping: Mapping | null = null;
  if (wan && !lifetimeSec) {
    await soap(wan, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: externalPort, NewProtocol: 'TCP' }, fetchImpl);
  } else if (wan) {
    const add = (port: number, lease: number) => soap(wan, 'AddPortMapping', {
      NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'TCP', NewInternalPort: internalPort, NewInternalClient: lan, NewEnabled: 1, NewPortMappingDescription: 'Muse', NewLeaseDuration: lease,
    }, fetchImpl);
    // The port may be taken by another device (error 718): try the next few. ponytail: three tries, not a search.
    for (const port of [externalPort, externalPort + 1, externalPort + 2]) {
      if (port > 65535) break;
      let lease = lifetimeSec;
      let res = await add(port, lease);
      // Some routers only keep mappings until told otherwise (error 725): ask for that, and renew or remove it ourselves.
      if (!res.ok && /<errorCode>\s*725\s*</.test(res.body)) res = await add(port, (lease = 0));
      if (res.ok) {
        const ext = await soap(wan, 'GetExternalIPAddress', {}, fetchImpl);
        const address = /<NewExternalIPAddress>\s*([0-9.]+)\s*</.exec(ext.body)?.[1];
        mapping = { protocol: 'upnp', externalPort: port, lifetimeSec: lease || lifetimeSec, externalAddress: address && quad(address) ? address : null };
        break;
      }
      if (!/<errorCode>\s*718\s*</.test(res.body)) break;
    }
  }
  let ipv6Opened = false;
  let pinhole: number | null = null;
  const firewall = services.find((s) => FIREWALL6.test(s.type));
  if (firewall && !lifetimeSec) {
    if (had !== null) await soap(firewall, 'DeletePinhole', { UniqueID: had }, fetchImpl);
  } else if (firewall && (mapping || ipv6Only) && ipv6 && /^[0-9a-f:]+$/i.test(ipv6)) {
    const lease = Math.max(3600, Math.min(lifetimeSec, 86400));
    if (had !== null && (await soap(firewall, 'UpdatePinhole', { UniqueID: had, NewLeaseTime: lease }, fetchImpl)).ok) {
      [ipv6Opened, pinhole] = [true, had];
    } else {
      const res = await soap(firewall, 'AddPinhole', { RemoteHost: '', RemotePort: 0, InternalClient: ipv6, InternalPort: internalPort, Protocol: 6, LeaseTime: lease }, fetchImpl);
      const id = /<UniqueID>\s*(\d{1,5})\s*</.exec(res.body)?.[1];
      [ipv6Opened, pinhole] = [res.ok, res.ok && id ? Number(id) : null];
    }
  }
  return { mapping, ipv6Opened, pinhole };
}

/**
 * Ask the router for the port, by whichever protocol it answers. `lifetimeSec` 0 gives the port back. The result says
 * which protocol worked, the port the router chose (it may differ from the one asked for) and its outside address.
 */
export async function openPort({ lan, internalPort, externalPort, lifetimeSec, ipv6, nonce, pinhole = null }: { lan: string; internalPort: number; externalPort: number; lifetimeSec: number; ipv6?: string; nonce?: Buffer; pinhole?: number | null }): Promise<Opened> {
  const gateway = await defaultGateway(lan);
  const direct = (await pcp(gateway, lan, internalPort, externalPort, lifetimeSec, undefined, nonce)) ?? (await natPmp(gateway, internalPort, externalPort, lifetimeSec));
  const alone: Opened = { mapping: direct, ipv6Opened: false, pinhole: null };
  // UPnP is also asked when PCP or NAT-PMP worked and there is an IPv6 opening to make or remove: only it can open a
  // router's IPv6 firewall.
  // ponytail: PCP can open one too, but needs the router's IPv6 address, which Node cannot look up. Add it if routers
  // without UPnP turn out to block IPv6.
  if (direct && (lifetimeSec ? !ipv6 : pinhole === null)) return alone;
  const location = await findUpnpRouter(lan, gateway);
  if (!location) return alone;
  if (direct) return { ...(await upnp(location, lan, internalPort, externalPort, lifetimeSec, { ipv6, ipv6Only: true, pinhole })), mapping: direct };
  return upnp(location, lan, internalPort, externalPort, lifetimeSec, { ipv6, pinhole });
}
