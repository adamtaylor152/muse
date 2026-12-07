export type Fetch = typeof fetch;

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  constructor(status: number, url: string, body: string) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 200)}`);
    this.status = status;
    this.url = url;
  }
}

/** JSON request. Credentials must travel in headers only, so `url` is safe to put in errors. */
export async function requestJson<T>(fetchImpl: Fetch, url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetchImpl(url, { ...init, headers: { accept: 'application/json', ...init.headers } });
  if (!res.ok) throw new HttpError(res.status, url, await res.text());
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const trimSlash = (url: string) => url.replace(/\/+$/, '');

export function query(params: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}
