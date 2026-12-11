// Milestone 3 — Offline PWA Audio Caching (Cache Storage) + Offline Scrobble Outbox.
import { useSyncExternalStore } from 'react';
import { api } from './api.ts';
import { img } from './data.ts';
import { toast } from './library.ts';

export type OfflineProfile = 'original' | 'high' | 'medium' | 'low';

export type OfflineManifestTrack = {
  key: string;
  fileId: string;
  workId?: string | null;
  mbid?: string | null;
  albumMbid?: string | null;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  durationMs?: number | null;
  audioFormat?: string | null;
  bitDepth?: number | null;
  sampleRateKhz?: number | null;
  bitrateKbps?: number | null;
  sizeBytes?: number | null;
  streamUrl: string;
  audioMetaUrl: string;
  lyricsUrl: string;
};

export type OfflineManifestRes = {
  bundleKey: string;
  kind: 'playlist' | 'album' | 'liked';
  title: string;
  subtitle?: string;
  coverUrl?: string | null;
  profile: OfflineProfile;
  totalTracks: number;
  totalBytesEstimate: number;
  tracks: OfflineManifestTrack[];
};

export type OfflineBundle = {
  bundleKey: string;
  kind: 'playlist' | 'album' | 'liked';
  title: string;
  subtitle?: string;
  coverUrl?: string | null;
  profile: OfflineProfile;
  pinnedAt: string;
  bytesCached: number;
  tracks: OfflineManifestTrack[];
};

export type PendingOfflineScrobble = {
  fileId: string;
  listenedMs: number;
  durationMs?: number | null;
  title?: string | null;
  artistName?: string | null;
  albumTitle?: string | null;
  playedAt: string;
};

export type OfflineSnapshot = {
  supported: boolean;
  isOnline: boolean;
  profile: OfflineProfile;
  bundles: Record<string, OfflineBundle>;
  cachedFileUrls: Record<string, string>; // fileId -> cached relative streamUrl
  activeJob: { bundleKey: string; title: string; done: number; total: number } | null;
  outbox: PendingOfflineScrobble[];
  flushingOutbox: boolean;
};

export const OFFLINE_AUDIO_CACHE = 'muse-offline-audio-v1';
const ART_CACHE = 'muse-art-v1';
const BUNDLES_KEY = 'muse.music.offline.bundles.v1';
const PROFILE_KEY = 'muse.music.offline.profile.v1';
const OUTBOX_KEY = 'muse.music.scrobble.outbox.v1';
const MAX_OUTBOX = 500;

function isCacheStorageAvailable(): boolean {
  return typeof window !== 'undefined' && 'caches' in window && window.isSecureContext;
}

function loadBundles(): Record<string, OfflineBundle> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = JSON.parse(window.localStorage.getItem(BUNDLES_KEY) || '{}') as Record<string, OfflineBundle>;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function loadProfile(): OfflineProfile {
  if (typeof window === 'undefined') return 'high';
  try {
    const v = window.localStorage.getItem(PROFILE_KEY);
    return v === 'original' || v === 'high' || v === 'medium' || v === 'low' ? v : 'high';
  } catch {
    return 'high';
  }
}

function loadOutbox(): PendingOfflineScrobble[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(OUTBOX_KEY) || '[]');
    return Array.isArray(raw) ? raw.slice(-MAX_OUTBOX) : [];
  } catch {
    return [];
  }
}

function rebuildFileMap(bundles: Record<string, OfflineBundle>): Record<string, string> {
  const map: Record<string, string> = {};
  for (const b of Object.values(bundles)) {
    for (const t of b.tracks) {
      if (t.fileId && t.streamUrl && !map[t.fileId]) {
        map[t.fileId] = t.streamUrl;
      }
    }
  }
  return map;
}

const initialBundles = loadBundles();
let snap: OfflineSnapshot = {
  supported: isCacheStorageAvailable(),
  isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  profile: loadProfile(),
  bundles: initialBundles,
  cachedFileUrls: rebuildFileMap(initialBundles),
  activeJob: null,
  outbox: loadOutbox(),
  flushingOutbox: false,
};

const subs = new Set<() => void>();
const emit = () => subs.forEach((l) => l());

function updateSnap(patch: Partial<OfflineSnapshot>) {
  snap = { ...snap, ...patch };
  emit();
}

function persistBundles(bundles: Record<string, OfflineBundle>) {
  try { window.localStorage.setItem(BUNDLES_KEY, JSON.stringify(bundles)); } catch { /* quota */ }
  updateSnap({ bundles, cachedFileUrls: rebuildFileMap(bundles) });
}

function persistOutbox(outbox: PendingOfflineScrobble[]) {
  const trimmed = outbox.slice(-MAX_OUTBOX);
  try { window.localStorage.setItem(OUTBOX_KEY, JSON.stringify(trimmed)); } catch { /* quota */ }
  updateSnap({ outbox: trimmed });
}

export function setOfflineProfile(profile: OfflineProfile) {
  try { window.localStorage.setItem(PROFILE_KEY, profile); } catch { /* quota */ }
  updateSnap({ profile });
}

export function getOfflineStreamUrl(fileId: string): string | null {
  return snap.cachedFileUrls[fileId] ?? null;
}

export function isTrackOfflineCached(fileId: string | null | undefined): boolean {
  return Boolean(fileId && snap.cachedFileUrls[fileId]);
}

export function isBundlePinned(bundleKey: string): boolean {
  return Boolean(snap.bundles[bundleKey]);
}

export function isBrowserOnline(): boolean {
  return snap.isOnline;
}

function resolveAbsUrl(rel: string): string {
  return new URL(rel, window.location.href).href;
}

async function cacheUrl(cache: Cache, relUrl: string): Promise<number> {
  const abs = resolveAbsUrl(relUrl);
  const existing = await cache.match(abs);
  if (existing) {
    const len = Number(existing.headers.get('content-length') || 0);
    return Number.isFinite(len) ? len : 0;
  }
  const res = await fetch(abs, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  await cache.put(abs, res.clone());
  if (Number.isFinite(len) && len > 0) return len;
  try {
    const buf = await res.arrayBuffer();
    return buf.byteLength;
  } catch {
    return 0;
  }
}

export async function pinOfflineBundle(opts: {
  kind: 'playlist' | 'album' | 'liked';
  id?: string;
  mbid?: string;
  profile?: OfflineProfile;
}): Promise<OfflineBundle | null> {
  if (!isCacheStorageAvailable()) {
    toast('Offline downloads require a secure HTTPS/localhost PWA context with Cache Storage.');
    return null;
  }
  if (snap.activeJob) {
    toast(`Already downloading “${snap.activeJob.title}” — please wait a moment.`);
    return null;
  }
  const profile = opts.profile ?? snap.profile;
  const qs = new URLSearchParams({ kind: opts.kind, profile });
  if (opts.id) qs.set('id', opts.id);
  if (opts.mbid) qs.set('mbid', opts.mbid);

  let manifest: OfflineManifestRes;
  try {
    manifest = await api<OfflineManifestRes>(`/music/offline/manifest?${qs}`);
  } catch (e) {
    toast((e as Error).message);
    return null;
  }

  if (!manifest.tracks.length) {
    toast(`No owned local tracks to download in “${manifest.title}”.`);
    return null;
  }

  updateSnap({
    activeJob: { bundleKey: manifest.bundleKey, title: manifest.title, done: 0, total: manifest.tracks.length },
  });

  try {
    const audioCache = await window.caches.open(OFFLINE_AUDIO_CACHE);
    const artCache = await window.caches.open(ART_CACHE);
    const downloaded: OfflineManifestTrack[] = [];
    let bytesCached = 0;
    let done = 0;

    // Bounded concurrency of 2 keeps server transcoding & mobile storage smooth.
    const queue = [...manifest.tracks];
    const worker = async () => {
      while (queue.length) {
        const track = queue.shift()!;
        try {
          const audioBytes = await cacheUrl(audioCache, track.streamUrl);
          bytesCached += audioBytes || (track.sizeBytes ?? 0);
          // Best-effort prefetch of waveform/loudness meta, synced lyrics & artwork thumbnails.
          await Promise.allSettled([
            cacheUrl(audioCache, track.audioMetaUrl),
            cacheUrl(audioCache, track.lyricsUrl),
            ...(track.coverUrl
              ? [
                  cacheUrl(artCache, img(track.coverUrl, { w: 120 })),
                  cacheUrl(artCache, img(track.coverUrl, { w: 240 })),
                ]
              : []),
          ]);
          downloaded.push(track);
        } catch {
          // Skip failed track without aborting the entire bundle
        } finally {
          done += 1;
          updateSnap({
            activeJob: { bundleKey: manifest.bundleKey, title: manifest.title, done, total: manifest.tracks.length },
          });
        }
      }
    };
    await Promise.all([worker(), worker()]);

    if (!downloaded.length) {
      toast(`Couldn’t download any tracks for “${manifest.title}”.`);
      return null;
    }

    // Preserve original track order from manifest
    const downloadedIds = new Set(downloaded.map((t) => t.fileId));
    const ordered = manifest.tracks.filter((t) => downloadedIds.has(t.fileId));
    const bundle: OfflineBundle = {
      bundleKey: manifest.bundleKey,
      kind: manifest.kind,
      title: manifest.title,
      subtitle: manifest.subtitle,
      coverUrl: manifest.coverUrl ?? null,
      profile: manifest.profile,
      pinnedAt: new Date().toISOString(),
      bytesCached,
      tracks: ordered,
    };
    const nextBundles = { ...snap.bundles, [bundle.bundleKey]: bundle };
    persistBundles(nextBundles);
    toast(`Downloaded “${bundle.title}” (${ordered.length} ${ordered.length === 1 ? 'track' : 'tracks'}) for offline playback.`);
    return bundle;
  } finally {
    updateSnap({ activeJob: null });
  }
}

export async function unpinOfflineBundle(bundleKey: string) {
  const existing = snap.bundles[bundleKey];
  if (!existing) return;
  const nextBundles = { ...snap.bundles };
  delete nextBundles[bundleKey];
  persistBundles(nextBundles);

  if (!isCacheStorageAvailable()) return;
  // Ref-counted cleanup: only evict cached URLs not referenced by any remaining pinned bundle.
  const keepUrls = new Set<string>();
  for (const b of Object.values(nextBundles)) {
    for (const t of b.tracks) {
      keepUrls.add(resolveAbsUrl(t.streamUrl));
      keepUrls.add(resolveAbsUrl(t.audioMetaUrl));
      keepUrls.add(resolveAbsUrl(t.lyricsUrl));
    }
  }
  try {
    const audioCache = await window.caches.open(OFFLINE_AUDIO_CACHE);
    for (const t of existing.tracks) {
      for (const rel of [t.streamUrl, t.audioMetaUrl, t.lyricsUrl]) {
        const abs = resolveAbsUrl(rel);
        if (!keepUrls.has(abs)) await audioCache.delete(abs);
      }
    }
  } catch { /* best-effort */ }
  toast(`Removed “${existing.title}” from offline downloads.`);
}

export function queueOfflineScrobble(play: Omit<PendingOfflineScrobble, 'playedAt'> & { playedAt?: string }) {
  const item: PendingOfflineScrobble = {
    ...play,
    playedAt: play.playedAt ?? new Date().toISOString(),
  };
  persistOutbox([...snap.outbox, item]);
}

export async function flushOfflineScrobbles(silent = false): Promise<number> {
  if (!snap.outbox.length || snap.flushingOutbox || !snap.isOnline) return 0;
  updateSnap({ flushingOutbox: true });
  try {
    const batch = snap.outbox.slice(0, 100);
    const res = await api<{ recorded: number; skipped: number }>('/music/scrobble-play/batch', {
      json: { plays: batch },
    });
    const remaining = snap.outbox.slice(batch.length);
    persistOutbox(remaining);
    if (!silent && res.recorded > 0) {
      toast(`Synced ${res.recorded} offline ${res.recorded === 1 ? 'play' : 'plays'} to your history.`);
    }
    if (remaining.length > 0) {
      void flushOfflineScrobbles(true);
    }
    return res.recorded;
  } catch {
    return 0;
  } finally {
    updateSnap({ flushingOutbox: false });
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    updateSnap({ isOnline: true });
    if (snap.outbox.length > 0) void flushOfflineScrobbles(false);
  });
  window.addEventListener('offline', () => {
    updateSnap({ isOnline: false });
  });
  if (snap.isOnline && snap.outbox.length > 0) {
    setTimeout(() => void flushOfflineScrobbles(true), 2500);
  }
}

export function useMusicOffline(): OfflineSnapshot {
  return useSyncExternalStore((l) => (subs.add(l), () => subs.delete(l)), () => snap);
}
