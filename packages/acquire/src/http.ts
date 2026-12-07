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
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error(`Timed out waiting for ${hostPort(url)}`);
    throw new Error(`Can't reach ${hostPort(url)}`);
  }
}

export function basicAuth(username?: string, password?: string): Record<string, string> {
  if (!username && !password) return {};
  return { authorization: `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64')}` };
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
