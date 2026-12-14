import { createHash, randomBytes } from 'node:crypto';

export type FetchFn = typeof fetch;

const TIMEOUT_MS = 30_000;

export function hostPort(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return 'the server';
  }
}

/** fetch with a timeout and plain-language network errors ("Can't reach host:port"). */
export async function send(fetchFn: FetchFn, url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetchFn(url, { signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
  } catch (e) {
    const name = (e as { name?: string }).name;
    // `cause` keeps the real reason (refused, unknown host, certificate) for whoever explains this to a person.
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error(`Timed out waiting for ${hostPort(url)}`, { cause: e });
    throw new Error(`Can't reach ${hostPort(url)}`, { cause: e });
  }
}

export function basicAuth(username?: string, password?: string): Record<string, string> {
  if (!username && !password) return {};
  return { authorization: `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64')}` };
}

/** Joins a remote directory and child segment while preserving Windows (`\`) or POSIX (`/`) separators. */
export function joinRemotePath(base: string, ...parts: string[]): string {
  const isWin = base.includes('\\') || /^[a-zA-Z]:/.test(base);
  const sep = isWin ? '\\' : '/';
  let out = base.replace(/[\\/]+$/, '');
  for (const part of parts) {
    const clean = part.replace(/^[\\/]+|[\\/]+$/g, '');
    if (!clean) continue;
    const normalized = isWin ? clean.replace(/\//g, '\\') : clean.replace(/\\/g, '/');
    out = out ? `${out}${sep}${normalized}` : normalized;
  }
  return out || (isWin ? base : '/');
}

/** Returns true if a remote path is absolute on POSIX (`/foo`) or Windows (`C:\foo`, `\\host\share`). */
export function isRemoteAbsolute(p: string): boolean {
  return p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

/** Computes an RFC 7616/2617 HTTP Digest Authorization header from a `WWW-Authenticate: Digest ...` challenge. */
export function buildDigestAuthHeader(
  challenge: string,
  opts: { method: string; uri: string; username: string; password: string; nc?: string },
): string | null {
  if (!/^digest\s+/i.test(challenge)) return null;
  const params: Record<string, string> = {};
  const re = /([a-z0-9_-]+)=(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(challenge.slice(7)))) {
    params[m[1]!.toLowerCase()] = (m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
  }
  if (!params.realm || !params.nonce) return null;
  const algRaw = (params.algorithm ?? 'MD5').toUpperCase();
  const hashAlg = algRaw.startsWith('SHA-256') ? 'sha256' : 'md5';
  const h = (s: string) => createHash(hashAlg).update(s).digest('hex');
  const cnonce = randomBytes(8).toString('hex');
  const nc = opts.nc ?? '00000001';
  let ha1 = h(`${opts.username}:${params.realm}:${opts.password}`);
  if (algRaw.endsWith('-SESS')) ha1 = h(`${ha1}:${params.nonce}:${cnonce}`);
  const ha2 = h(`${opts.method.toUpperCase()}:${opts.uri}`);
  const qop = params.qop?.split(',').map((q) => q.trim()).find((q) => q === 'auth');
  const response = qop
    ? h(`${ha1}:${params.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : h(`${ha1}:${params.nonce}:${ha2}`);
  const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const fields = [
    `username="${esc(opts.username)}"`,
    `realm="${esc(params.realm)}"`,
    `nonce="${esc(params.nonce)}"`,
    `uri="${esc(opts.uri)}"`,
    `response="${response}"`,
    ...(params.algorithm ? [`algorithm=${params.algorithm}`] : []),
    ...(params.opaque ? [`opaque="${esc(params.opaque)}"`] : []),
    ...(qop ? [`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`] : []),
  ];
  return `Digest ${fields.join(', ')}`;
}

/** Joins a base URL and a path without doubling slashes. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/** Throws a plain error for non-2xx responses. */
export function expectOk(res: Response, what: string): void {
  if (res.status === 401 || res.status === 403) throw new Error('Wrong username or password');
  if (!res.ok) throw new Error(`${what} returned HTTP ${res.status}`);
}

export function toBase64(data: Uint8Array): string {
  return Buffer.from(data).toString('base64');
}

const LIVE_FETCH_SYM = Symbol.for('muse.liveFetch');

/** Marks a wrapped network fetch (such as the production paced/proxy fetch) as a real network transport. */
export function markLiveFetch<T extends FetchFn>(fn: T): T {
  (fn as unknown as Record<symbol, boolean>)[LIVE_FETCH_SYM] = true;
  return fn;
}

/** True for `globalThis.fetch` and any production wrapper marked via `markLiveFetch`. */
export function isLiveFetch(fn: FetchFn | undefined): boolean {
  if (!fn) return true;
  return fn === fetch || Boolean((fn as unknown as Record<symbol, boolean>)[LIVE_FETCH_SYM]);
}
