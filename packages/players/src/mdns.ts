// Pure-Node mDNS / DNS-SD (224.0.0.251:5353) discovery for Google Cast, AirPlay, Sendspin, etc.
import dgram from 'node:dgram';

export type MdnsServiceHit = {
  serviceType: string;
  instanceName: string;
  targetHost: string;
  ip: string;
  port: number;
  txt: Record<string, string>;
};

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;

const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_SRV = 33;

export function encodeDnsName(name: string): Buffer {
  const clean = name.replace(/\.$/, '');
  const parts = clean.split('.').filter(Boolean);
  const bufs: Buffer[] = [];
  for (const p of parts) {
    const b = Buffer.from(p, 'utf8');
    bufs.push(Buffer.from([b.length]), b);
  }
  bufs.push(Buffer.from([0]));
  return Buffer.concat(bufs);
}

/** Builds an mDNS DNS-SD query packet for any record type (PTR=12, SRV=33, TXT=16, A=1). */
export function buildMdnsQuery(name: string, qtype: number): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID
  header.writeUInt16BE(0, 2); // Standard query
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  const qname = encodeDnsName(name);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(0x8001, 2); // QU bit + IN class
  return Buffer.concat([header, qname, tail]);
}

/** Builds a standard DNS-SD PTR query packet for an mDNS service type (e.g. `_googlecast._tcp.local`). */
export function buildMdnsPtrQuery(serviceType: string): Buffer {
  return buildMdnsQuery(serviceType, TYPE_PTR);
}

function readDnsName(buf: Buffer, offset: number, depth = 0): { name: string; nextOffset: number } | null {
  if (depth > 16 || offset < 0 || offset >= buf.length) return null;
  const labels: string[] = [];
  let pos = offset;
  let jumped = false;
  let nextOffset = offset;

  while (pos < buf.length) {
    const len = buf[pos]!;
    if (len === 0) {
      if (!jumped) nextOffset = pos + 1;
      return { name: labels.join('.'), nextOffset };
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1]!;
      if (!jumped) nextOffset = pos + 2;
      jumped = true;
      pos = ptr;
      depth += 1;
      if (depth > 16) return null;
      continue;
    }
    if (pos + 1 + len > buf.length) return null;
    labels.push(buf.subarray(pos + 1, pos + 1 + len).toString('utf8'));
    pos += 1 + len;
    if (!jumped) nextOffset = pos;
  }
  return null;
}

export type ParsedMdnsPacket = {
  ptrs: Array<{ name: string; target: string }>;
  srvs: Map<string, { host: string; port: number }>;
  txts: Map<string, Record<string, string>>;
  ips: Map<string, string>;
};

export function parseMdnsPacket(buf: Buffer): ParsedMdnsPacket | null {
  if (buf.length < 12) return null;
  const qdCount = buf.readUInt16BE(4);
  const anCount = buf.readUInt16BE(6);
  const nsCount = buf.readUInt16BE(8);
  const arCount = buf.readUInt16BE(10);

  let offset = 12;
  for (let i = 0; i < qdCount; i++) {
    const n = readDnsName(buf, offset);
    if (!n || n.nextOffset + 4 > buf.length) return null;
    offset = n.nextOffset + 4;
  }

  const ptrs: Array<{ name: string; target: string }> = [];
  const srvs = new Map<string, { host: string; port: number }>();
  const txts = new Map<string, Record<string, string>>();
  const ips = new Map<string, string>();

  const totalRr = anCount + nsCount + arCount;
  for (let i = 0; i < totalRr; i++) {
    const n = readDnsName(buf, offset);
    if (!n || n.nextOffset + 10 > buf.length) break;
    const type = buf.readUInt16BE(n.nextOffset);
    const rdlen = buf.readUInt16BE(n.nextOffset + 8);
    const rdataStart = n.nextOffset + 10;
    const rdataEnd = rdataStart + rdlen;
    if (rdataEnd > buf.length) break;

    const rrName = n.name.toLowerCase();
    if (type === TYPE_PTR) {
      const target = readDnsName(buf, rdataStart);
      if (target) ptrs.push({ name: rrName, target: target.name });
    } else if (type === TYPE_SRV && rdlen >= 6) {
      const port = buf.readUInt16BE(rdataStart + 4);
      const target = readDnsName(buf, rdataStart + 6);
      if (target) srvs.set(rrName, { host: target.name.toLowerCase(), port });
    } else if (type === TYPE_TXT) {
      const kv: Record<string, string> = {};
      let p = rdataStart;
      while (p < rdataEnd) {
        const slen = buf[p]!;
        p += 1;
        if (p + slen > rdataEnd) break;
        const entry = buf.subarray(p, p + slen).toString('utf8');
        p += slen;
        const eq = entry.indexOf('=');
        if (eq > 0) kv[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
      txts.set(rrName, kv);
    } else if (type === TYPE_A && rdlen === 4) {
      ips.set(rrName, `${buf[rdataStart]}.${buf[rdataStart + 1]}.${buf[rdataStart + 2]}.${buf[rdataStart + 3]}`);
    }
    offset = rdataEnd;
  }

  return { ptrs, srvs, txts, ips };
}

/** Discovers mDNS services of `serviceType` (e.g. `_googlecast._tcp.local`) on the local LAN. */
export async function mdnsBrowse(serviceType: string, timeoutMs = 1800): Promise<MdnsServiceHit[]> {
  const normType = serviceType.replace(/\.$/, '').toLowerCase();
  return new Promise((resolve) => {
    const instances = new Set<string>();
    const srvs = new Map<string, { host: string; port: number }>();
    const txts = new Map<string, Record<string, string>>();
    const ips = new Map<string, string>();
    const rinfoByInstance = new Map<string, string>();
    const followUpSent = new Set<string>();

    let done = false;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const sendFollowUp = (name: string, qtype: number) => {
      if (done) return;
      const dedupeKey = `${qtype}:${name.toLowerCase()}`;
      if (followUpSent.has(dedupeKey)) return;
      followUpSent.add(dedupeKey);
      const q = buildMdnsQuery(name, qtype);
      try { sock.send(q, 0, q.length, MDNS_PORT, MDNS_ADDR); } catch { /* ignore */ }
    };
    const finish = () => {
      if (done) return;
      done = true;
      try { sock.close(); } catch { /* ignore */ }
      const results: MdnsServiceHit[] = [];
      for (const inst of instances) {
        const key = inst.toLowerCase();
        const srv = srvs.get(key);
        const ip = (srv && ips.get(srv.host)) || rinfoByInstance.get(key);
        if (!ip || !srv) continue;
        results.push({
          serviceType: normType,
          instanceName: inst,
          targetHost: srv.host,
          ip,
          port: srv.port,
          txt: txts.get(key) ?? {},
        });
      }
      resolve(results);
    };

    const timer = setTimeout(finish, Math.max(300, timeoutMs));
    sock.on('error', () => {
      clearTimeout(timer);
      finish();
    });
    sock.on('message', (msg, rinfo) => {
      const parsed = parseMdnsPacket(msg);
      if (!parsed) return;
      for (const [k, v] of parsed.ips) ips.set(k, v);
      for (const [k, v] of parsed.srvs) srvs.set(k, v);
      for (const [k, v] of parsed.txts) txts.set(k, { ...(txts.get(k) ?? {}), ...v });
      for (const ptr of parsed.ptrs) {
        if (ptr.name === normType || ptr.target.toLowerCase().endsWith(`.${normType}`)) {
          const instKey = ptr.target.toLowerCase();
          instances.add(ptr.target);
          rinfoByInstance.set(instKey, rinfo.address);
          // RFC 6763 Section 12: request missing SRV/TXT when responder omits additional records.
          if (!srvs.has(instKey)) sendFollowUp(ptr.target, TYPE_SRV);
          if (!txts.has(instKey)) sendFollowUp(ptr.target, TYPE_TXT);
        }
      }
      // Also capture direct SRV announcements matching serviceType even without PTR in same packet
      for (const [k, srv] of parsed.srvs.entries()) {
        if (k.endsWith(`.${normType}`)) {
          instances.add(k);
          rinfoByInstance.set(k, rinfo.address);
          if (!txts.has(k)) sendFollowUp(k, TYPE_TXT);
          if (!ips.has(srv.host)) sendFollowUp(srv.host, TYPE_A);
        }
      }
    });

    sock.bind(0, () => {
      const q = buildMdnsPtrQuery(normType);
      sock.send(q, 0, q.length, MDNS_PORT, MDNS_ADDR, () => {
        setTimeout(() => {
          if (!done) {
            try { sock.send(q, 0, q.length, MDNS_PORT, MDNS_ADDR); } catch { /* ignore */ }
          }
        }, 250);
      });
    });
  });
}
