// Client-side view of the MUSE server's library, shared by every component.
import { useSyncExternalStore } from 'react';
import type { Item, Status } from './data.ts';

export type Entry = {
  id: string;
  type: 'movie' | 'tv';
  tmdbId: number;
  title: string;
  year: number | null;
  status: 'wanted' | 'available';
  addedAt: string;
  overview: string | null;
  posterPath: string | null;
  backdropPath: string | null;
};

type State = { entries: Map<string, Entry>; loaded: boolean; error?: string };

let state: State = { entries: new Map(), loaded: false };
const listeners = new Set<() => void>();
const set = (next: Partial<State>) => {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
};
const key = (type: string, tmdbId: number) => `${type}-${tmdbId}`;

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  // Fastify rejects a JSON content-type with an empty body (DELETE), so only send it with one.
  const res = await fetch(`/api${path}`, init?.body ? { ...init, headers: { 'content-type': 'application/json', ...init.headers } } : init);
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `Request failed (${res.status})`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

let started = false;
async function load() {
  try {
    const list = await api<Entry[]>('/library');
    set({ entries: new Map(list.map((e) => [key(e.type, e.tmdbId), e])), loaded: true, error: undefined });
  } catch {
    set({ loaded: true, error: 'The MUSE server isn’t running, so your library can’t be shown. Start it with pnpm dev.' });
  }
}

export function useLibrary(): State {
  if (!started) {
    started = true;
    void load();
  }
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => state,
  );
}

/** Real library status for TMDB titles; sample items (music) keep their own. */
export function statusOf(item: Item, s: State): Status {
  if (!item.tmdbId || item.type === 'music') return item.status;
  return s.entries.get(item.id)?.status ?? 'none';
}

export async function addToLibrary(item: Item): Promise<Entry> {
  if (!item.tmdbId || item.type === 'music') throw new Error('Only movies and TV can be added for now');
  const entry = await api<Entry>('/library', { method: 'POST', body: JSON.stringify({ type: item.type, tmdbId: item.tmdbId }) });
  const entries = new Map(state.entries);
  entries.set(key(entry.type, entry.tmdbId), entry);
  entries.set(item.id, entry); // a merged TMDB ID resolves to the survivor; keep the clicked ID mapped too
  set({ entries });
  return entry;
}

export async function removeFromLibrary(item: Item): Promise<void> {
  const entry = state.entries.get(item.id);
  if (!entry) return;
  await api<void>(`/library/${entry.id}`, { method: 'DELETE' });
  const entries = new Map(state.entries);
  for (const [k, v] of entries) if (v.id === entry.id) entries.delete(k);
  set({ entries });
}

const IMG = 'https://image.tmdb.org/t/p';
export const entryToItem = (e: Entry): Item => ({
  id: key(e.type, e.tmdbId),
  tmdbId: e.tmdbId,
  type: e.type,
  title: e.title,
  year: e.year ?? undefined,
  overview: e.overview ?? '',
  poster: e.posterPath ? `${IMG}/w500${e.posterPath}` : undefined,
  backdrop: e.backdropPath ? `${IMG}/w1280${e.backdropPath}` : undefined,
  status: e.status,
});

// ---------- Toasts ----------
type Toast = { id: number; text: string };
let toasts: Toast[] = [];
const toastListeners = new Set<() => void>();
export function toast(text: string) {
  const t = { id: Date.now() + Math.random(), text };
  toasts = [...toasts, t];
  toastListeners.forEach((l) => l());
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== t.id);
    toastListeners.forEach((l) => l());
  }, 4500);
}
export const useToasts = () =>
  useSyncExternalStore(
    (l) => (toastListeners.add(l), () => toastListeners.delete(l)),
    () => toasts,
  );
