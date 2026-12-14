export type Fetch = typeof fetch;

const SENSITIVE_PARAMS = new Set(['api_key', 'apikey', 'token', 'key', 'secret', 'pin', 'password', 'x-plex-token']);
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_MS = 30_000;

/** Redacts secret query parameters before a URL is embedded in error messages or logs. */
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
    return raw.replace(/([?&](?:api_key|apikey|token|key|secret|pin|password|x-plex-token)=)[^&#]*/gi, '$1[redacted]');
  }
}

const MAX_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * Extracts an explicit future cooldown timestamp from an aggregator/provider error payload,
 * e.g. `{"error":"Provider tmdb is cooling down until 2026-12-15T00:00:05.000Z"}` or `{"cooldownUntil":"..."}`.
 */
export function parseCooldownUntilMs(text: string): number | undefined {
  if (!text) return undefined;
  const m = /cooling down until\s+(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2}))/i.exec(text)
    ?? /"cooldownUntil"\s*:\s*"(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:\d{2}))"/i.exec(text);
  if (!m) return undefined;
  const ts = Date.parse(m[1]!);
  if (!Number.isFinite(ts)) return undefined;
  const now = Date.now();
  if (ts <= now) return undefined;
  return Math.min(ts, now + MAX_COOLDOWN_MS);
}

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly body: string;
  readonly retryAfterSec?: number;
  readonly cooldownUntilMs?: number;
  constructor(status: number, url: string, body: string, retryAfterSec?: number) {
    const safeUrl = redactUrlSecrets(url);
    super(`HTTP ${status} for ${safeUrl}: ${body.slice(0, 200)}`);
    this.status = status;
    this.url = safeUrl;
    this.body = body.slice(0, 2000);
    const cooldownUntilMs = parseCooldownUntilMs(this.body);
    if (cooldownUntilMs !== undefined) this.cooldownUntilMs = cooldownUntilMs;
    const effectiveRetryAfter = cooldownUntilMs !== undefined
      ? Math.max(retryAfterSec ?? 0, Math.ceil((cooldownUntilMs - Date.now()) / 1000))
      : retryAfterSec;
    if (effectiveRetryAfter !== undefined && effectiveRetryAfter > 0) this.retryAfterSec = effectiveRetryAfter;
  }
}

/**
 * Confirms an HTTP 404 genuinely represents a missing TMDB resource (TMDB `status_code: 34` or
 * aggregator `"Not found on TMDB"`) on the expected resource path — never a proxy/HTML 404,
 * Fastify missing-route 404, or a 404 from an unrelated endpoint like `/find/...`.
 */
export function isTmdbNotFoundError(err: unknown, expectedPath?: RegExp): err is HttpError {
  if (!(err instanceof HttpError) || err.status !== 404) return false;
  if (expectedPath) {
    let pathname = err.url;
    try {
      pathname = new URL(err.url).pathname;
    } catch {
      // keep raw url fallback
    }
    if (!expectedPath.test(pathname)) return false;
  }
  const trimmed = err.body.trim();
  if (!trimmed || trimmed.startsWith('<')) return false;
  try {
    const parsed = JSON.parse(trimmed) as { status_code?: unknown; status_message?: unknown; error?: unknown; message?: unknown };
    if (!parsed || typeof parsed !== 'object') return false;
    if (typeof parsed.message === 'string' && /^Route [A-Z]+:\//.test(parsed.message)) return false;
    if (parsed.status_code === 34) return true;
    if (typeof parsed.status_message === 'string' && /not\s*found/i.test(parsed.status_message)) return true;
    if (typeof parsed.error === 'string' && /not\s*found/i.test(parsed.error)) return true;
    if (typeof parsed.message === 'string' && /not\s*found/i.test(parsed.message)) return true;
    return false;
  } catch {
    return false;
  }
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('Aborted')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function requestSignal(caller?: AbortSignal | null, timeoutMs = DEFAULT_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

/** GET/POST JSON. Retries 429 and 5xx up to 3 times, honouring Retry-After (capped). A 404 throws HttpError(404): callers treat it as "deleted upstream". */
export async function requestJson<T>(fetchImpl: Fetch, url: string, init: RequestInit = {}, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    const res = await fetchImpl(url, {
      ...init,
      signal: requestSignal(init.signal),
      headers: { accept: 'application/json', ...init.headers },
    });
    if (res.ok) return (await res.json()) as T;
    const after = Number(res.headers.get('retry-after'));
    const retryAfterSec = Number.isFinite(after) && after > 0 ? after : undefined;
    const routedUrl = res.headers.get('x-muse-routed-url') || res.url || url;
    const noRetryHeader = res.headers.get('x-muse-no-retry') === '1' || (retryAfterSec !== undefined && retryAfterSec >= 30);
    const body = await res.text();
    const hasLongCooldown = parseCooldownUntilMs(body) !== undefined;
    const retryable = !noRetryHeader && !hasLongCooldown && (res.status === 429 || res.status >= 500);
    if (!retryable || i >= attempts) throw new HttpError(res.status, routedUrl, body, retryAfterSec);
    const delayMs = retryAfterSec !== undefined
      ? Math.min(retryAfterSec * 1000, MAX_RETRY_AFTER_MS)
      : Math.min(500 * 2 ** i, MAX_RETRY_AFTER_MS);
    await sleep(delayMs, init.signal);
  }
}
