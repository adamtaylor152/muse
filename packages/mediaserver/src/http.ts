export type Fetch = typeof fetch;

const SENSITIVE_PARAMS = new Set(['pin', 'secret', 'token', 'api_key', 'apikey', 'password', 'x-plex-token', 'key']);
const DEFAULT_TIMEOUT_MS = 30_000;

/** Redacts secret query parameters before embedding a URL in errors or logs. */
export function redactUrlSecrets(raw: string): string {
  try {
    const u = new URL(raw);
    let changed = false;
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_PARAMS.has(k.toLowerCase())) {
        u.searchParams.set(k, '[redacted]');
        changed = true;
      }
    }
    return changed ? u.toString() : raw;
  } catch {
    return raw.replace(/([?&](?:pin|secret|token|api_key|apikey|password|x-plex-token|key)=)[^&#]*/gi, '$1[redacted]');
  }
}

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  constructor(status: number, url: string, body: string) {
    const safeUrl = redactUrlSecrets(url);
    super(`HTTP ${status} for ${safeUrl}: ${body.slice(0, 200)}`);
    this.status = status;
    this.url = safeUrl;
  }
}

function requestSignal(caller?: AbortSignal | null, timeoutMs = DEFAULT_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

/** JSON request. Credentials should travel in headers; any sensitive query params are redacted in errors. */
export async function requestJson<T>(fetchImpl: Fetch, url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetchImpl(url, {
    ...init,
    signal: requestSignal(init.signal),
    headers: { accept: 'application/json', ...init.headers },
  });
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
