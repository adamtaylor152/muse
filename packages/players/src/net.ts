// Shared SSRF destination policy, safe HTTP fetch with validated redirects, and bounded TCP helper
// used across all @muse/players hardware providers (Sonos, Cast, DLNA, AirPlay, Sendspin, Snapcast,
// Squeezelite, WiiM, HEOS, BluOS, MusicCast, MPD).
import { lookup } from 'node:dns/promises';
import net from 'node:net';

export type SafeNetOptions = {
  /** Strictly for deterministic local mock-server tests; never enabled in production. */
  allowLoopback?: boolean;
  /** When true, refuse redirects that leave the initial request's origin (protects Bearer tokens). */
  sameOriginRedirects?: boolean;
  /** When true, reject RFC1918, CGNAT/Tailnet, and IPv6 ULA private LAN ranges (for internet-facing relays). */
  publicOnly?: boolean;
  /** Optional fetch implementation override (for tests or custom transport injection). */
  fetch?: typeof fetch;
};

const MAX_REDIRECTS = 3;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

/** Parses a valid IPv6 literal (including `::` compression and embedded IPv4 dotted-quad) into 8 16-bit hextets. */
function parseIpv6Hextets(raw: string): number[] | null {
  const addr = raw.split('%')[0] ?? raw;
  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || net.isIP(tok) !== 4) return null;
        const octets = tok.split('.').map(Number);
        if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1]!);
  if (!right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

export function isBlockedSpeakerIp(ip: string, allowLoopback = false, publicOnly = false): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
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
    // Multicast & reserved broadcast (224.0.0.0/4, 240.0.0.0/4)
    if (a >= 224) return true;
    if (publicOnly) {
      // RFC1918 private LAN & RFC6598 CGNAT/Tailnet ranges
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
    }
    return false;
  }
  if (version === 6) {
    const h = parseIpv6Hextets(clean);
    if (!h) return true;
    const allZero = h.every((x) => x === 0);
    // ::/128 (unspecified)
    if (allZero) return true;
    // ::1/128 (loopback)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
      return !allowLoopback;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6, both hex and dotted-quad forms)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      const v4 = `${(h[6]! >> 8) & 0xff}.${h[6]! & 0xff}.${(h[7]! >> 8) & 0xff}.${h[7]! & 0xff}`;
      return isBlockedSpeakerIp(v4, allowLoopback, publicOnly);
    }
    // ::/96 (deprecated IPv4-compatible IPv6)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      const v4 = `${(h[6]! >> 8) & 0xff}.${h[6]! & 0xff}.${(h[7]! >> 8) & 0xff}.${h[7]! & 0xff}`;
      return isBlockedSpeakerIp(v4, allowLoopback, publicOnly);
    }
    // 64:ff9b::/96 (NAT64 well-known prefix embedding IPv4)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      const v4 = `${(h[6]! >> 8) & 0xff}.${h[6]! & 0xff}.${(h[7]! >> 8) & 0xff}.${h[7]! & 0xff}`;
      return isBlockedSpeakerIp(v4, allowLoopback, publicOnly);
    }
    // fe80::/10 (IPv6 link-local) and fec0::/10 (deprecated site-local)
    if ((h[0]! & 0xffc0) === 0xfe80 || (h[0]! & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (IPv6 multicast)
    if ((h[0]! & 0xff00) === 0xff00) return true;
    // fd00:ec2::254 (AWS EC2 IPv6 IMDSv2)
    if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254) {
      return true;
    }
    if (publicOnly) {
      // Allowlist global unicast 2000::/3 only, excluding 2001:db8::/32 documentation range
      if ((h[0]! & 0xe000) !== 0x2000) return true;
      if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
    }
    return false;
  }
  return true;
}

/** Validates a speaker hostname or IP literal against the shared SSRF destination policy. */
export async function assertSafeSpeakerHost(host: string, opts: SafeNetOptions = {}): Promise<string> {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) throw new Error('Speaker host is empty');
  if (BLOCKED_HOSTNAMES.has(clean) || clean.endsWith('.localhost')) {
    if (!(opts.allowLoopback && (clean === 'localhost' || clean === 'localhost.localdomain'))) {
      throw new Error(`Blocked speaker destination host: ${clean}`);
    }
  }
  if (net.isIP(clean)) {
    if (isBlockedSpeakerIp(clean, opts.allowLoopback, opts.publicOnly)) {
      throw new Error(`Blocked speaker destination IP: ${clean}`);
    }
    return clean;
  }
  const addrs = await lookup(clean, { all: true }).catch(() => []);
  if (!addrs.length) {
    throw new Error(`Could not resolve speaker host: ${clean}`);
  }
  for (const a of addrs) {
    if (isBlockedSpeakerIp(a.address, opts.allowLoopback, opts.publicOnly)) {
      throw new Error(`Speaker host "${clean}" resolves to blocked IP ${a.address}`);
    }
  }
  return clean;
}

/** Validates an http/https/ws/wss speaker URL against the shared SSRF destination policy. */
export async function assertSafeSpeakerUrl(
  rawUrl: string,
  opts: SafeNetOptions & { allowWebSocket?: boolean } = {},
): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('Invalid speaker URL');
  }
  const allowedProtocols = opts.allowWebSocket
    ? new Set(['http:', 'https:', 'ws:', 'wss:'])
    : new Set(['http:', 'https:']);
  if (!allowedProtocols.has(u.protocol)) {
    throw new Error(`Unsupported speaker URL protocol: ${u.protocol}`);
  }
  if (u.username || u.password) {
    throw new Error('Speaker URL must not contain credentials');
  }
  await assertSafeSpeakerHost(u.hostname, opts);
  return u;
}

/** Formats host + port cleanly for IPv4, hostnames, and IPv6 literals. */
export function formatHostPort(host: string, port: number): string {
  const clean = host.trim().replace(/^\[|\]$/g, '');
  return clean.includes(':') ? `[${clean}]:${port}` : `${clean}:${port}`;
}

/**
 * Performs an HTTP request to a hardware speaker with SSRF checks before request and on redirects.
 * Enforces `timeoutMs` as a connection/header deadline even when an external caller `signal` is passed,
 * clearing the startup timer as soon as headers arrive so live streams stay open until `signal` aborts.
 */
export async function safeSpeakerFetch(
  rawUrl: string,
  init: RequestInit & { timeoutMs?: number } = {},
  opts: SafeNetOptions = {},
): Promise<{ res: Response; finalUrl: string }> {
  const { timeoutMs = 4500, signal: callerSignal, ...rest } = init;
  const fetchFn = opts.fetch ?? fetch;
  const method = (rest.method ?? 'GET').toUpperCase();
  const allowRedirect = method === 'GET' || method === 'HEAD';
  const initial = await assertSafeSpeakerUrl(rawUrl, opts);
  let current = initial;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const hopCtrl = new AbortController();
    const onCallerAbort = () => hopCtrl.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) {
        hopCtrl.abort(callerSignal.reason);
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    const connectTimer = setTimeout(() => hopCtrl.abort(new Error(`Speaker request timed out after ${timeoutMs}ms`)), timeoutMs);
    connectTimer.unref?.();

    let res: Response;
    try {
      res = await fetchFn(current.href, {
        ...rest,
        redirect: 'manual',
        signal: hopCtrl.signal,
      });
    } finally {
      clearTimeout(connectTimer);
      // Note: keep callerSignal listener attached ONLY when returning the final streaming response;
      // for redirects we detach it on the next hop below.
    }

    if (res.status >= 300 && res.status < 400) {
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
      if (!allowRedirect) {
        throw new Error(`Speaker ${method} refused redirect (HTTP ${res.status})`);
      }
      const loc = res.headers.get('location');
      if (!loc || hop === MAX_REDIRECTS) {
        throw new Error(`Speaker redirect limit exceeded (${res.status})`);
      }
      const next = await assertSafeSpeakerUrl(new URL(loc, current.href).href, opts);
      if (opts.sameOriginRedirects && next.origin !== initial.origin) {
        throw new Error(`Authenticated speaker request refused cross-origin redirect to ${next.origin}`);
      }
      current = next;
      continue;
    }
    return { res, finalUrl: current.href };
  }
  throw new Error('Speaker request failed after redirects');
}

/**
 * Executes a bounded short-lived TCP line-oriented exchange against a LAN speaker (HEOS, Snapcast, MPD).
 * Validates the destination host against the shared SSRF policy before connecting.
 */
export async function tcpLineExchange(
  host: string,
  port: number,
  opts: SafeNetOptions & {
    timeoutMs?: number;
    /** Optional initial greeting predicate before sending `payload`. */
    waitForGreeting?: (acc: string) => boolean;
    /** Payload written once connected (and after optional greeting). */
    payload: string;
    /** Predicate indicating the response buffer is complete. */
    isComplete: (acc: string) => boolean;
    maxBytes?: number;
  },
): Promise<string> {
  await assertSafeSpeakerHost(host, opts);
  const timeoutMs = opts.timeoutMs ?? 4500;
  const maxBytes = opts.maxBytes ?? 512 * 1024;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let sent = false;
    let greetingBuf = '';
    let responseBuf = '';
    const sock = net.createConnection({ host, port });

    const finish = (err?: Error, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.end(); sock.destroy(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(value ?? '');
    };

    const timer = setTimeout(() => finish(new Error(`TCP speaker ${host}:${port} timed out`)), timeoutMs);

    sock.on('error', (err) => finish(err));
    sock.on('connect', () => {
      if (!opts.waitForGreeting) {
        sent = true;
        sock.write(opts.payload, 'utf8');
      }
    });
    sock.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (!sent && opts.waitForGreeting) {
        greetingBuf += text;
        if (greetingBuf.length > maxBytes) {
          finish(new Error('TCP speaker greeting exceeded size limit'));
          return;
        }
        if (opts.waitForGreeting(greetingBuf)) {
          sent = true;
          sock.write(opts.payload, 'utf8');
        }
        return;
      }
      responseBuf += text;
      if (responseBuf.length > maxBytes) {
        finish(new Error('TCP speaker response exceeded size limit'));
        return;
      }
      if (opts.isComplete(responseBuf)) {
        finish(undefined, responseBuf);
      }
    });
    sock.on('end', () => {
      if (!settled) {
        if (opts.isComplete(responseBuf)) finish(undefined, responseBuf);
        else finish(new Error(`TCP speaker ${host}:${port} closed before completing response`));
      }
    });
  });
}
