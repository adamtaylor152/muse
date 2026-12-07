import { createHash } from 'node:crypto';
import { send, type FetchFn } from './http.ts';
import type { AddRequest } from './types.ts';

export type TorrentSource = { kind: 'magnet'; uri: string; hash: string } | { kind: 'file'; data: Uint8Array; hash: string };

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Lowercase hex info hash from a magnet URI (hex or base32 btih), or undefined. */
export function magnetInfoHash(uri: string): string | undefined {
  const m = /xt=urn:btih:([a-z0-9]+)/i.exec(uri);
  const v = m?.[1];
  if (!v) return undefined;
  if (/^[0-9a-f]{40}$/i.test(v)) return v.toLowerCase();
  if (v.length !== 32) return undefined;
  let bits = '';
  for (const c of v.toUpperCase()) {
    const idx = B32.indexOf(c);
    if (idx < 0) return undefined;
    bits += idx.toString(2).padStart(5, '0');
  }
  return bits.match(/.{4}/g)!.map((b) => parseInt(b, 2).toString(16)).join('');
}

/** SHA-1 of the bencoded `info` dictionary, as lowercase hex. */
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
  if (at() !== 0x64) bad();
  i++;
  while (at() !== 0x65) {
    const key = readString();
    const start = i;
    skip();
    if (key === 'info') return createHash('sha1').update(buf.subarray(start, i)).digest('hex');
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
    const res = await send(fetchFn, url, { redirect: 'manual' });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url).toString();
      continue;
    }
    if (!res.ok) throw new Error(`Downloading the torrent failed with HTTP ${res.status}`);
    const data = new Uint8Array(await res.arrayBuffer());
    return { kind: 'file', data, hash: torrentInfoHash(data) };
  }
  throw new Error('The torrent link redirected too many times');
}
