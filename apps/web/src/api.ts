// One fetch helper and one live connection for every screen.
import { useCallback, useEffect, useState } from 'react';

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  // Fastify rejects a JSON content-type with an empty body (DELETE), so only send it with one.
  const res = await fetch(`api${path}`, json !== undefined ? { ...rest, method: rest.method ?? 'POST', body: JSON.stringify(json), headers: { 'content-type': 'application/json', ...rest.headers } } : rest);
  if (res.status === 401 && !path.startsWith('/auth')) window.dispatchEvent(new Event('muse:signed-out'));
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string; message?: string }).error ?? `Request failed (${res.status})`);
  return (res.status === 204 || res.status === 202 && res.headers.get('content-length') === '0' ? undefined : await res.json()) as T;
}

// ---------- Live events (SSE) ----------
type Listener = (type: string, data: unknown) => void;
const listeners = new Set<Listener>();
let source: EventSource | undefined;
function connect() {
  if (source) return;
  source = new EventSource('api/events');
  for (const type of ['activity', 'attention', 'queue', 'library-import', 'log']) source.addEventListener(type, (e) => listeners.forEach((l) => l(type, JSON.parse((e as MessageEvent).data))));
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

/** GET a path; reload when any of `on` live events arrives. */
export function useApi<T>(path: string | null, on: string[] = []) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const reload = useCallback(() => {
    if (!path) return;
    api<T>(path).then((d) => { setData(d); setError(undefined); }, (e: Error) => setError(e.message));
  }, [path]);
  useEffect(reload, [reload]);
  const key = on.join();
  useLive(useCallback((type: string) => { if (key.split(',').includes(type)) reload(); }, [key, reload]));
  return { data, error, reload, setData };
}

export const bytes = (n: number) => n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} KB`;
export const ago = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} hr ago` : new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};

/** Full address of a server path, keeping any subpath MUSE is hosted under (e.g. https://host/muse/). */
export const absolute = (path: string) => new URL(path.replace(/^\//, ''), new URL('.', location.href)).href;
