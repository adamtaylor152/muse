// Client-side view of the MUSE server's library, shared by every component.
import { useSyncExternalStore } from 'react';
import { img, tmdbImg, type Item, type Status } from './data.ts';
import { api, onLive } from './api.ts';

/** Slim library entry from /library/index: enough for status badges, quick search and posters. */
/** A title's details as an admin set them in place of the catalogue's. Each key present is kept through a refresh. */
export type CustomDetails = { title?: string; year?: number; overview?: string; poster_path?: string; backdrop_path?: string };

export type IndexEntry = {
  id: string;
  custom?: CustomDetails;
  museId?: string | null;
  type: 'movie' | 'tv' | 'music';
  kind: string;
  tmdbId: number | null;
  mbid?: string | null;
  title: string;
  artistName?: string | null;
  albumTitle?: string | null;
  albumMbid?: string | null;
  lengthMs?: number | null;
  parentWorkId?: string | null;
  year: number | null;
  monitored: boolean;
  status: 'wanted' | 'available' | 'skipped';
  addedAt: string;
  posterPath: string | null;
};

/** Full entry, from /library/page and /works/:id. */
export type Entry = IndexEntry & {
  path: string | null;
  rootFolderId?: string | null;
  targetId: string | null;
  ordering?: 'aired' | 'dvd' | 'absolute';
  versions?: string[];
  sizeOnDisk: number;
  episodes: { have: number; total: number } | null;
  tracks?: { have: number; total: number } | null;
  albums?: { have: number; total: number } | null;
  overview: string | null;
  backdropPath: string | null;
  rating?: number | null;
  contentRating?: string | null;
  scores?: { imdb?: number; rottenTomatoes?: number; metacritic?: number } | null;
  /** What most of its files are, e.g. 1080p. */
  resolution: string | null;
  audioFormat?: string | null;
  tags?: string[];
};

/** What the screens have asked about so far: an entry, or null for "not in the library". Missing keys aren't known yet. */
type State = { entries: Map<string, Entry | null>; error?: string };

let state: State = { entries: new Map() };
const listeners = new Set<() => void>();
const set = (next: Partial<State>) => {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
};
const key = (type: string, tmdbId: number | null) => `${type}-${tmdbId}`;

// Lookups are per visible title: every card asks during render, and one request per frame answers them all.
const pending = new Set<string>();
const asking = new Set<string>(); // sent, not answered yet: renders meanwhile mustn't ask again
let flushTimer: ReturnType<typeof setTimeout> | undefined;
function want(k: string) {
  if (state.entries.has(k) || pending.has(k) || asking.has(k)) return;
  pending.add(k);
  flushTimer ??= setTimeout(() => void flush(), 16);
}
async function lookup(keys: string[]) {
  const found: Record<string, Entry> = {};
  for (let i = 0; i < keys.length; i += 500) Object.assign(found, await api<Record<string, Entry>>('/library/lookup', { json: { keys: keys.slice(i, i + 500) } }));
  return found;
}
async function flush() {
  flushTimer = undefined;
  const keys = [...pending];
  pending.clear();
  keys.forEach((k) => asking.add(k));
  try {
    const found = await lookup(keys);
    const entries = new Map(state.entries);
    for (const k of keys) entries.set(k, found[k] ?? null);
    set({ entries, error: undefined });
  } catch {
    // Remembered as unknown-but-asked so a down server isn't asked again on every render; a reload asks again.
    const entries = new Map(state.entries);
    for (const k of keys) entries.set(k, null);
    set({ entries, error: 'The MUSE server isn’t running, so your library can’t be shown. Start it with pnpm dev.' });
  } finally {
    keys.forEach((k) => asking.delete(k));
  }
}

/** Re-asks about everything on record (after scans, imports, approvals). A long session's cache is dropped instead. */
async function load() {
  const keys = [...state.entries.keys()];
  if (keys.length > 2000) return set({ entries: new Map() });
  try {
    const found = await lookup(keys);
    set({ entries: new Map(keys.map((k) => [k, found[k] ?? null])), error: undefined });
  } catch {
    set({ error: 'The MUSE server isn’t running, so your library can’t be shown. Start it with pnpm dev.' });
  }
}

let started = false;
export function useLibrary(): State {
  if (!started) {
    started = true;
    // The library page shows sample titles when the server can't be reached at all.
    api('/health').catch(() => set({ error: 'The MUSE server isn’t running, so your library can’t be shown. Start it with pnpm dev.' }));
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

/** Entries that arrived another way (a library page, search, the latest added): no lookup needed for those titles. */
export function remember(list: Entry[]) {
  if (!list.length) return;
  const entries = new Map(state.entries);
  for (const e of list) {
    entries.set(e.id, e);
    if (e.tmdbId) entries.set(key(e.type, e.tmdbId), e);
    if (e.mbid && (e.kind === 'artist' || e.kind === 'album' || e.kind === 'track')) entries.set(`${e.kind}-${e.mbid.toLowerCase()}`, e);
  }
  set({ entries });
}

/** The library entry for a title (by its item id) or a work id: undefined while it's being looked up, null if not in the library. */
export function entryOf(id: string, s: State): Entry | null | undefined {
  const e = s.entries.get(id);
  if (e === undefined) want(id);
  return e;
}

/** Real library status for TMDB and MusicBrainz titles; sample items keep their own. */
export function statusOf(item: Item, s: State): Status {
  if (item.type === 'music') {
    if (item.workId) {
      const hit = s.entries.get(item.workId);
      if (hit !== undefined) return hit?.status ?? 'none';
    }
    if (item.mbid && (item.kind === 'artist' || item.kind === 'album' || item.kind === 'track')) {
      const k = `${item.kind}-${item.mbid.toLowerCase()}`;
      const hit = s.entries.get(k);
      if (hit !== undefined) return hit?.status ?? 'none';
    }
    return item.status;
  }
  if (!item.tmdbId) return item.status;
  return entryOf(item.id, s)?.status ?? 'none';
}

/** The resolution or audio format of what's on disk, for titles in the library that have files. */
export function resolutionOf(item: Item, s: State): string | null {
  if (item.type === 'music') {
    if (item.audioFormat) return item.audioFormat;
    const hit = item.workId ? s.entries.get(item.workId) : item.mbid && item.kind ? s.entries.get(`${item.kind}-${item.mbid.toLowerCase()}`) : undefined;
    return hit && hit.status === 'available' ? hit.audioFormat ?? null : null;
  }
  if (!item.tmdbId) return null;
  const e = s.entries.get(item.id);
  return e && e.status === 'available' ? e.resolution ?? null : null;
}

export async function addToLibrary(item: Item): Promise<Entry> {
  if (!item.tmdbId || item.type === 'music') throw new Error('Only movies and TV can be added for now');
  const entry = await api<Entry>('/library', { json: { type: item.type, tmdbId: item.tmdbId } });
  remember([entry]);
  set({ entries: new Map(state.entries).set(item.id, entry) }); // a merged TMDB ID resolves to the survivor; keep the clicked ID mapped too
  return entry;
}

export async function removeFromLibrary(item: Item): Promise<void> {
  const entry = state.entries.get(item.id);
  if (!entry) return;
  await api<void>(`/library/${entry.id}`, { method: 'DELETE' });
  const entries = new Map(state.entries);
  for (const [k, v] of entries) if (v?.id === entry.id) entries.set(k, null);
  set({ entries });
}

export const reloadLibrary = load;
/** TVDB serves full-size art (680px, ~100KB) at the plain URL and a 340px thumbnail with _t, plenty for a poster card. */
const tvdbThumb = (url: string) => url.replace(/^(https:\/\/artworks\.thetvdb\.com\/banners\/.+?)(\.(?:jpe?g|png))$/i, '$1_t$2');
export const entryToItem = (e: IndexEntry & Partial<Entry>): Item => ({
  id: e.tmdbId ? key(e.type, e.tmdbId) : e.mbid && (e.kind === 'artist' || e.kind === 'album' || e.kind === 'track') ? `${e.kind}-${e.mbid.toLowerCase()}` : e.id,
  workId: e.id,
  kind: e.kind,
  tmdbId: e.tmdbId ?? undefined,
  mbid: e.mbid ?? undefined,
  type: e.type,
  title: e.title,
  artistName: e.artistName ?? undefined,
  albumTitle: e.albumTitle ?? undefined,
  albumMbid: e.albumMbid ?? undefined,
  lengthMs: e.lengthMs ?? undefined,
  year: e.year ?? undefined,
  overview: e.overview ?? '',
  rating: e.rating ?? undefined,
  contentRating: e.contentRating ?? undefined,
  scores: e.scores ?? undefined,
  audioFormat: e.audioFormat ?? undefined,
  poster: e.posterPath ? (e.posterPath.startsWith('http') ? img(tvdbThumb(e.posterPath)) : tmdbImg('w500', e.posterPath)) : undefined,
  backdrop: e.backdropPath ? (e.backdropPath.startsWith('http') ? img(e.backdropPath) : tmdbImg('w1280', e.backdropPath)) : undefined,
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
