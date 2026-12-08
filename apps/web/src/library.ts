// Client-side view of the MUSE server's library, shared by every component.
import { useSyncExternalStore } from 'react';
import type { Item, Status } from './data.ts';
import { api, onLive } from './api.ts';

/** Slim library entry from /library/index: enough for status badges, quick search and posters. */
export type IndexEntry = {
  id: string;
  type: 'movie' | 'tv' | 'music';
  kind: string;
  tmdbId: number | null;
  title: string;
  year: number | null;
  monitored: boolean;
  status: 'wanted' | 'available';
  addedAt: string;
  posterPath: string | null;
};

/** Full entry, from /library/page and /works/:id. */
export type Entry = IndexEntry & {
  path: string | null;
  targetId: string | null;
  ordering?: 'aired' | 'dvd' | 'absolute';
  versions?: string[];
  sizeOnDisk: number;
  episodes: { have: number; total: number } | null;
  overview: string | null;
  backdropPath: string | null;
};

type State = { entries: Map<string, IndexEntry>; loaded: boolean; error?: string };

let state: State = { entries: new Map(), loaded: false };
const listeners = new Set<() => void>();
const set = (next: Partial<State>) => {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
};
const key = (type: string, tmdbId: number | null) => `${type}-${tmdbId}`;

let started = false;
async function load() {
  try {
    const list = await api<IndexEntry[]>('/library/index');
    set({ entries: new Map(list.map((e) => [e.tmdbId ? key(e.type, e.tmdbId) : e.id, e])), loaded: true, error: undefined });
  } catch {
    set({ loaded: true, error: 'The MUSE server isn’t running, so your library can’t be shown. Start it with pnpm dev.' });
  }
}

export function useLibrary(): State {
  if (!started) {
    started = true;
    void load();
    // Scans, imports and approvals change the library; refresh shortly after each burst of activity.
    let t: ReturnType<typeof setTimeout> | undefined;
    onLive((type) => {
      if (type !== 'activity') return;
      clearTimeout(t);
      t = setTimeout(() => void load(), 800);
    });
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
  const entry = await api<Entry>('/library', { json: { type: item.type, tmdbId: item.tmdbId } });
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
export const reloadLibrary = load;
/** Library entries, newest first, de-duplicated (a merged TMDB ID maps to the same entry twice). */
/** Built once per library load and shared: a large library is 100k+ entries, too many to rebuild on every render. */
const lists = new WeakMap<State['entries'], Item[]>();
export const libraryList = (s: State) => {
  let list = lists.get(s.entries);
  if (!list) {
    list = [...new Map([...s.entries.values()].map((e) => [e.id, e])).values()].sort((a, b) => b.addedAt.localeCompare(a.addedAt)).map(entryToItem);
    lists.set(s.entries, list);
  }
  return list;
};
/** TVDB serves full-size art (680px, ~100KB) at the plain URL and a 340px thumbnail with _t, plenty for a poster card. */
const tvdbThumb = (url: string) => url.replace(/^(https:\/\/artworks\.thetvdb\.com\/banners\/.+?)(\.(?:jpe?g|png))$/i, '$1_t$2');
export const entryToItem = (e: IndexEntry & Partial<Entry>): Item => ({
  id: e.tmdbId ? key(e.type, e.tmdbId) : e.id,
  workId: e.id,
  kind: e.kind,
  tmdbId: e.tmdbId ?? undefined,
  type: e.type,
  title: e.title,
  year: e.year ?? undefined,
  overview: e.overview ?? '',
  poster: e.posterPath ? (e.posterPath.startsWith('http') ? tvdbThumb(e.posterPath) : `${IMG}/w500${e.posterPath}`) : undefined,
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
