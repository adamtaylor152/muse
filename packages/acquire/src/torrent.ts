import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isLiveFetch, send, type FetchFn } from './http.ts';
import type { AddRequest } from './types.ts';

export type TorrentSource = { kind: 'magnet'; uri: string; hash: string } | { kind: 'file'; data: Uint8Array; hash: string };

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const MAX_TORRENT_BYTES = 10 * 1024 * 1024;

/** Lowercase hex info hash from a magnet URI (v1 btih hex/base32 or v2 btmh sha256 truncated to 40-char BEP 52 ID), or undefined. */
export function magnetInfoHash(uri: string): string | undefined {
  const m = /xt=urn(?::|%3a)btih(?::|%3a)([a-z0-9]+)/i.exec(uri);
  const v = m?.[1];
  if (v) {
    if (/^[0-9a-f]{40}$/i.test(v)) return v.toLowerCase();
    if (v.length === 32) {
      let bits = '';
      let ok = true;
      for (const c of v.toUpperCase()) {
        const idx = B32.indexOf(c);
        if (idx < 0) { ok = false; break; }
        bits += idx.toString(2).padStart(5, '0');
      }
      if (ok) return bits.match(/.{4}/g)!.map((b) => parseInt(b, 2).toString(16)).join('');
    }
  }
  // BitTorrent v2 multihash (BEP 52): urn:btmh:1220<64-hex-sha256> — clients index by the 40-char truncated SHA-256 ID.
  const v2 = /xt=urn(?::|%3a)btmh(?::|%3a)1220([0-9a-f]{64})/i.exec(uri);
  if (v2?.[1]) return v2[1].slice(0, 40).toLowerCase();
  return undefined;
}

function isBlockedMetadataIp(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  // IPv4 cloud metadata & link-local (169.254.0.0/16) and Alibaba Cloud metadata (100.100.100.200).
  if (ip.startsWith('169.254.') || ip === '100.100.100.200') return true;
  // IPv6 cloud metadata (AWS IMDSv2) and link-local fe80::/10 (fe80..febf).
  if (ip === 'fd00:ec2::254' || /^fe[89ab][0-9a-f]:/i.test(ip)) return true;
  // IPv4-mapped IPv6 addresses (e.g. ::ffff:169.254.169.254 or WHATWG canonical ::ffff:a9fe:a9fe).
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (mapped.startsWith('169.254.') || mapped === '100.100.100.200') return true;
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0]!, 16);
      const lo = parseInt(hexParts[1]!, 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        if (ipv4.startsWith('169.254.') || ipv4 === '100.100.100.200') return true;
      }
    }
  }
  return false;
}

export function assertSafeTorrentUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Invalid torrent URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Unsupported torrent URL scheme: ${u.protocol}`);
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  // Block cloud metadata & link-local addresses while keeping LAN/Docker indexers working.
  if (
    isBlockedMetadataIp(host)
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
    || host === 'metadata'
    || host === 'instance-data'
  ) {
    throw new Error(`Blocked link-local or metadata host: ${host}`);
  }
  return u;
}

async function assertResolvedHostSafe(u: URL): Promise<void> {
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || isIP(host) !== 0) return;
  let addrs: { address: string }[];
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    return; // Let fetch surface standard DNS failure.
  }
  for (const a of addrs) {
    if (isBlockedMetadataIp(a.address)) {
      throw new Error(`Blocked link-local or metadata host: ${host} (${a.address})`);
    }
  }
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const len = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(len) && len > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`Torrent file exceeds maximum size (${Math.round(maxBytes / (1024 * 1024))} MB)`);
  }
  if (!res.body) {
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.byteLength > maxBytes) {
      throw new Error(`Torrent file exceeds maximum size (${Math.round(maxBytes / (1024 * 1024))} MB)`);
    }
    return data;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Torrent file exceeds maximum size (${Math.round(maxBytes / (1024 * 1024))} MB)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Info hash of the bencoded `info` dictionary as lowercase hex (SHA-1 for v1/hybrid; truncated SHA-256 for v2-only). */
export function torrentInfoHash(buf: Uint8Array): string {
  let i = 0;
  const bad = (): never => {
    throw new Error("The file isn't a valid torrent");
  };
  const at = (): number => buf[i] ?? bad();
  const readInt = (stop: number): number => {
    let n = 0;
    while (at() !== stop) {
      const c = at();
      if (c < 48 || c > 57) bad();
      n = n * 10 + (c - 48);
      i++;
    }
    i++;
    return n;
  };
  const readString = (): string => {
    const len = readInt(0x3a);
    if (i + len > buf.length) bad();
    const s = Buffer.from(buf.subarray(i, i + len)).toString('latin1');
    i += len;
    return s;
  };
  const skip = (depth = 0): void => {
    if (depth > 64) bad();
    const c = at();
    if (c === 0x64 || c === 0x6c) {
      i++;
      while (at() !== 0x65) skip(depth + 1);
      i++;
    } else if (c === 0x69) {
      i = buf.indexOf(0x65, i);
      if (i < 0) bad();
      i++;
    } else readString();
  };
  const isV2OnlyInfo = (infoSlice: Uint8Array): boolean => {
    // Quick top-level scan of the `info` dict: v2-only has `meta version` = 2 and NO `pieces` key.
    let j = 0;
    if (infoSlice[j] !== 0x64) return false;
    j++;
    let hasMetaV2 = false;
    let hasPieces = false;
    const peekInt = (stop: number): number => {
      let n = 0;
      while (j < infoSlice.length && infoSlice[j] !== stop) {
        const c = infoSlice[j]!;
        if (c < 48 || c > 57) return -1;
        n = n * 10 + (c - 48);
        j++;
      }
      if (j >= infoSlice.length) return -1;
      j++;
      return n;
    };
    const skipInner = (depth = 0): boolean => {
      if (depth > 64 || j >= infoSlice.length) return false;
      const c = infoSlice[j]!;
      if (c === 0x64 || c === 0x6c) {
        j++;
        while (j < infoSlice.length && infoSlice[j] !== 0x65) {
          if (!skipInner(depth + 1)) return false;
        }
        if (j >= infoSlice.length) return false;
        j++;
        return true;
      }
      if (c === 0x69) {
        const end = infoSlice.indexOf(0x65, j);
        if (end < 0) return false;
        j = end + 1;
        return true;
      }
      const len = peekInt(0x3a);
      if (len < 0 || j + len > infoSlice.length) return false;
      j += len;
      return true;
    };
    while (j < infoSlice.length && infoSlice[j] !== 0x65) {
      const kLen = peekInt(0x3a);
      if (kLen < 0 || j + kLen > infoSlice.length) return false;
      const key = Buffer.from(infoSlice.subarray(j, j + kLen)).toString('latin1');
      j += kLen;
      if (key === 'pieces') hasPieces = true;
      if (key === 'meta version' && infoSlice[j] === 0x69) {
        j++;
        const mv = peekInt(0x65);
        if (mv === 2) hasMetaV2 = true;
        continue;
      }
      if (!skipInner(0)) return false;
    }
    return hasMetaV2 && !hasPieces;
  };
  if (at() !== 0x64) bad();
  i++;
  while (at() !== 0x65) {
    const key = readString();
    const start = i;
    skip();
    if (key === 'info') {
      const slice = buf.subarray(start, i);
      if (isV2OnlyInfo(slice)) {
        return createHash('sha256').update(slice).digest('hex').slice(0, 40);
      }
      return createHash('sha1').update(slice).digest('hex');
    }
  }
  return bad();
}

/**
 * Turns an add request into a magnet URI or torrent bytes plus its info hash, downloading
 * indexer links ourselves (following redirects to magnets) so every client gets a stable id.
 */
export async function resolveTorrent(req: AddRequest, fetchFn: FetchFn): Promise<TorrentSource> {
  if (req.torrentFile) return { kind: 'file', data: req.torrentFile, hash: torrentInfoHash(req.torrentFile) };
  let url = req.url;
  if (!url) throw new Error('A torrent URL or file is required');
  for (let hop = 0; hop < 6; hop++) {
    if (url.startsWith('magnet:')) {
      const hash = magnetInfoHash(url);
      if (!hash) throw new Error("The magnet link doesn't contain an info hash");
      return { kind: 'magnet', uri: url, hash };
    }
    const safeUrl = assertSafeTorrentUrl(url);
    if (isLiveFetch(fetchFn)) await assertResolvedHostSafe(safeUrl);
    const res = await send(fetchFn, safeUrl.toString(), { redirect: 'manual' });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => undefined);
      url = location.startsWith('magnet:') ? location : new URL(location, safeUrl).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Downloading the torrent failed with HTTP ${res.status}`);
    }
    const data = await readBoundedBytes(res, MAX_TORRENT_BYTES);
    return { kind: 'file', data, hash: torrentInfoHash(data) };
  }
  throw new Error('The torrent link redirected too many times');
}
