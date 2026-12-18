/** Real release sizes read from what we hand the download client, so an indexer's missing or wrong size can't slip past a limit. */

type Bencoded = number | Uint8Array | Bencoded[] | { [key: string]: Bencoded };

function bdecode(buf: Uint8Array): Bencoded {
  let i = 0;
  const bad = (): never => { throw new Error("The file isn't a valid torrent"); };
  const intUntil = (stop: number): number => {
    const end = buf.indexOf(stop, i);
    if (end < 0) bad();
    const n = Number(Buffer.from(buf.subarray(i, end)).toString('latin1'));
    if (!Number.isFinite(n)) bad();
    i = end + 1;
    return n;
  };
  const value = (depth: number): Bencoded => {
    if (depth > 64 || i >= buf.length) bad();
    const c = buf[i]!;
    if (c === 0x69) { i++; return intUntil(0x65); } // i<n>e
    if (c === 0x6c || c === 0x64) { // l...e / d...e
      i++;
      const list: Bencoded[] = [];
      while (buf[i] !== 0x65) { if (i >= buf.length) bad(); list.push(value(depth + 1)); }
      i++;
      if (c === 0x6c) return list;
      const dict: { [key: string]: Bencoded } = {};
      for (let k = 0; k + 1 < list.length; k += 2) dict[Buffer.from(list[k] as Uint8Array).toString('latin1')] = list[k + 1]!;
      return dict;
    }
    const len = intUntil(0x3a); // <len>:<bytes>
    if (i + len > buf.length) bad();
    const s = buf.subarray(i, i + len);
    i += len;
    return s;
  };
  return value(0);
}

const isDict = (v: Bencoded | undefined): v is { [key: string]: Bencoded } => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);

/** Total bytes a .torrent downloads (v1 single/multi-file, or v2 file tree; BEP 47 padding files left out). Undefined when unreadable. */
export function torrentSizeBytes(buf: Uint8Array): number | undefined {
  try {
    const root = bdecode(buf);
    const info = isDict(root) ? root.info : undefined;
    if (!isDict(info)) return undefined;
    if (typeof info.length === 'number') return info.length;
    if (Array.isArray(info.files)) {
      let total = 0;
      for (const f of info.files) {
        if (!isDict(f) || typeof f.length !== 'number') continue;
        const attr = f.attr instanceof Uint8Array ? Buffer.from(f.attr).toString('latin1') : '';
        if (!attr.includes('p')) total += f.length;
      }
      return total;
    }
    const tree = (node: Bencoded | undefined): number => {
      if (!isDict(node)) return 0;
      const leaf = node[''];
      if (isDict(leaf) && typeof leaf.length === 'number') return leaf.length;
      return Object.values(node).reduce<number>((sum, child) => sum + tree(child), 0);
    };
    const v2 = tree(info['file tree']);
    return v2 > 0 ? v2 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Bytes of an NZB's content, par2 recovery files left out. Segment sizes are yEnc-encoded, so this runs a few
 * percent over the final files. Undefined when the NZB lists no segments.
 */
export function nzbSizeBytes(nzb: Uint8Array | string): number | undefined {
  const text = typeof nzb === 'string' ? nzb : Buffer.from(nzb).toString('utf8');
  let total = 0;
  for (const [, attrs, body] of text.matchAll(/<file\b([^>]*)>([\s\S]*?)<\/file>/gi)) {
    if (/subject\s*=\s*"[^"]*\.par2/i.test(attrs!)) continue;
    for (const [, bytes] of body!.matchAll(/<segment\b[^>]*\bbytes\s*=\s*"(\d+)"/gi)) total += Number(bytes);
  }
  return total > 0 ? total : undefined;
}
