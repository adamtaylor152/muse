// One fetch helper and one live connection for every screen.
import { useCallback, useEffect, useRef, useState } from 'react';

export class ApiError extends Error {
  status: number;
  body?: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** Returns `raw` only when it parses as an http:// or https:// URL; rejects javascript:, data:, etc. */
export function safeHttpUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

const NO_SIGNOUT_401 = [/^\/auth(\/|$)/, /^\/me\/(password|jellyfin)(\/|$)/];

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  // Fastify rejects a JSON content-type with an empty body (DELETE), so only send it with one.
  const res = await fetch(`api${path}`, json !== undefined ? { ...rest, method: rest.method ?? 'POST', body: JSON.stringify(json), headers: { 'content-type': 'application/json', ...rest.headers } } : rest);
  if (res.status === 401 && !NO_SIGNOUT_401.some((p) => p.test(path))) window.dispatchEvent(new Event('muse:signed-out'));
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    const raw = body.error ?? body.message ?? `Request failed (${res.status})`;
    // The server passes Node's bare "fetch failed" through when it can't reach another app at all.
    throw new ApiError(raw === 'fetch failed' ? 'Couldn’t reach that address. Check it’s right and that the app is running.' : raw, res.status, body);
  }
  return (res.status === 204 || res.status === 202 && res.headers.get('content-length') === '0' ? undefined : await res.json()) as T;
}

// ---------- Live events (SSE) ----------
type Listener = (type: string, data: unknown) => void;
const listeners = new Set<Listener>();
let source: EventSource | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectAttempt = 0;
let liveSuspended = false;
let lifecycleWired = false;

function clearReconnect() {
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
}

function wireLifecycle() {
  if (lifecycleWired || typeof window === 'undefined') return;
  lifecycleWired = true;
  const recover = () => {
    if (liveSuspended || listeners.size === 0) return;
    if (!source || source.readyState === EventSource.CLOSED) {
      reconnectAttempt = 0;
      clearReconnect();
      connect();
    }
  };
  window.addEventListener('online', recover);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') recover();
    });
  }
}

function scheduleReconnect() {
  if (liveSuspended || listeners.size === 0 || reconnectTimer !== undefined) return;
  const delayMs = Math.min(30_000, 1500 * Math.pow(2, reconnectAttempt));
  reconnectAttempt = Math.min(reconnectAttempt + 1, 5);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    if (!liveSuspended && listeners.size > 0) connect();
  }, delayMs);
}

function connect() {
  if (liveSuspended) return;
  wireLifecycle();
  if (source && source.readyState !== EventSource.CLOSED) return;
  if (source) {
    source.close();
    source = undefined;
  }
  const es = new EventSource('api/events');
  source = es;
  es.onopen = () => {
    reconnectAttempt = 0;
    clearReconnect();
  };
  es.onerror = () => {
    if (source !== es) return;
    if (es.readyState === EventSource.CLOSED) {
      source = undefined;
      scheduleReconnect();
    }
  };
  for (const type of ['activity', 'attention', 'attention-bulk', 'downloads', 'queue', 'library-import', 'import-queue', 'log', 'music-connect', 'music-jam']) {
    es.addEventListener(type, (e) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse((e as MessageEvent).data);
      } catch {
        return;
      }
      for (const l of [...listeners]) {
        try { l(type, parsed); } catch { /* isolate failing listener */ }
      }
    });
  }
}

/** Suspends SSE live updates and closes the active EventSource (e.g., on sign-out). */
export function disconnectLive() {
  liveSuspended = true;
  clearReconnect();
  if (source) {
    source.close();
    source = undefined;
  }
}

/** Tears down and (when `reconnect` is true and listeners exist) recreates the SSE EventSource when auth session changes. */
export function resetLive(reconnect = true) {
  liveSuspended = !reconnect;
  reconnectAttempt = 0;
  clearReconnect();
  if (source) {
    source.close();
    source = undefined;
  }
  if (reconnect && listeners.size > 0) connect();
}
/** Tell this page something changed, as if the server had sent the event (e.g. 'watched' after marking something). */
export const announce = (type: string) => listeners.forEach((l) => l(type, null));
/** Subscribe outside React; returns an unsubscribe. */
export function onLive(fn: Listener) {
  connect();
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
export function useLive(fn: Listener) {
  useEffect(() => {
    connect();
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, [fn]);
}

/** GET a path; reload when any of `on` live events arrives. Cancels superseded requests and ignores stale responses. */
export function useApi<T>(path: string | null, on: string[] = []) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    if (!path) {
      setData(undefined);
      setError(undefined);
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const d = await api<T>(path, { signal: ctrl.signal });
      if (seq !== seqRef.current) return;
      setData(d);
      setError(undefined);
    } catch (e) {
      if (seq !== seqRef.current || ctrl.signal.aborted || (e as Error)?.name === 'AbortError') return;
      setError((e as Error).message);
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
    }
  }, [path]);

  useEffect(() => {
    void reload();
    return () => {
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [reload]);

  const key = on.join();
  useEffect(() => {
    if (!key) return;
    const watched = key.split(',');
    return onLive((type: string) => {
      if (watched.includes(type)) void reload();
    });
  }, [key, reload]);
  return { data, error, reload, setData };
}

export const bytes = (n: number) => n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} KB`;
export const speed = (bps: number) => bps >= 1e9 ? `${(bps / 1e9).toFixed(1)} GB/s` : bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} MB/s` : bps >= 1e3 ? `${Math.round(bps / 1e3)} KB/s` : `${Math.round(bps)} B/s`;
export const ago = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} hr ago` : new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};

/** Full address of a server path, keeping any subpath MUSE is hosted under (e.g. https://host/muse/). */
export const absolute = (path: string) => new URL(path.replace(/^\//, ''), new URL('.', location.href)).href;
