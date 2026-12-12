// Milestone 3 — Account-Scoped Offline PWA Audio Caching (Cache Storage) + Idempotent Offline Scrobble Outbox.
import { useSyncExternalStore } from 'react';
import { api } from './api.ts';
import { img } from './data.ts';
import { toast } from './library.ts';

export type OfflineProfile = 'original' | 'high' | 'medium' | 'low';
export type SwStatus = 'checking' | 'ready' | 'needs-reload' | 'unsupported' | 'failed';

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
  cachedBytes?: number | null;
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
  playId: string;
  fileId: string;
  listenedMs: number;
  durationMs?: number | null;
  title?: string | null;
  artistName?: string | null;
  albumTitle?: string | null;
  playedAt: string;
};

export type OfflineSnapshot = {
  accountKey: string | null;
  supported: boolean;
  swStatus: SwStatus;
  swError: string | null;
  canPin: boolean;
  isOnline: boolean;
  profile: OfflineProfile;
  /** Device offline audio storage cap in bytes (`0` = unlimited). */
  budgetBytes: number;
  /** Automatically evict oldest pinned collection(s) when a new download exceeds `budgetBytes`. */
  autoEvict: boolean;
  bundles: Record<string, OfflineBundle>;
  cachedFileUrls: Record<string, string>; // fileId -> cached relative streamUrl
  activeJob: { bundleKey: string; title: string; done: number; total: number } | null;
  outbox: PendingOfflineScrobble[];
  flushingOutbox: boolean;
};

export const OFFLINE_BUDGET_PRESETS: { label: string; bytes: number }[] = [
  { label: 'Unlimited', bytes: 0 },
  { label: '512 MB', bytes: 512 * 1024 * 1024 },
  { label: '1 GB', bytes: 1024 * 1024 * 1024 },
  { label: '2 GB', bytes: 2 * 1024 * 1024 * 1024 },
  { label: '5 GB', bytes: 5 * 1024 * 1024 * 1024 },
  { label: '10 GB', bytes: 10 * 1024 * 1024 * 1024 },
];

export const OFFLINE_AUDIO_CACHE = 'muse-offline-audio-v1';
const MUSIC_META_CACHE = 'muse-music-meta-v2';
const ART_CACHE = 'muse-art-v1';
const BUNDLES_PREFIX = 'muse.music.offline.bundles.v2:';
const OUTBOX_PREFIX = 'muse.music.scrobble.outbox.v2:';
const LAST_ACCOUNT_KEY = 'muse.music.offline.lastAccount.v1';
const PROFILE_KEY = 'muse.music.offline.profile.v1';
const BUDGET_KEY = 'muse.music.offline.budgetBytes.v1';
const AUTO_EVICT_KEY = 'muse.music.offline.autoEvict.v1';
const MAX_OUTBOX = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isCacheStorageAvailable(): boolean {
  return typeof window !== 'undefined' && 'caches' in window && window.isSecureContext;
}

export function generatePlayId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function loadLastAccount(): string | null {
  if (typeof window === 'undefined') return 'local';
  try {
    return window.localStorage.getItem(LAST_ACCOUNT_KEY) || 'local';
  } catch {
    return 'local';
  }
}

function loadBundlesFor(accountKey: string | null): Record<string, OfflineBundle> {
  if (typeof window === 'undefined' || !accountKey) return {};
  try {
    const raw = JSON.parse(window.localStorage.getItem(`${BUNDLES_PREFIX}${accountKey}`) || '{}') as Record<string, OfflineBundle>;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function loadAllAccountBundleUrls(excludeAccount?: string | null): Set<string> {
  const urls = new Set<string>();
  if (typeof window === 'undefined') return urls;
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k || !k.startsWith(BUNDLES_PREFIX)) continue;
      const acct = k.slice(BUNDLES_PREFIX.length);
      if (excludeAccount && acct === excludeAccount) continue;
      const raw = JSON.parse(window.localStorage.getItem(k) || '{}') as Record<string, OfflineBundle>;
      for (const b of Object.values(raw || {})) {
        for (const t of b?.tracks ?? []) {
          urls.add(resolveAbsUrl(t.streamUrl));
          urls.add(resolveAbsUrl(t.audioMetaUrl));
          urls.add(resolveAbsUrl(t.lyricsUrl));
        }
      }
    }
  } catch { /* ignore */ }
  return urls;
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

function loadOutboxFor(accountKey: string | null): PendingOfflineScrobble[] {
  if (typeof window === 'undefined' || !accountKey) return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(`${OUTBOX_PREFIX}${accountKey}`) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.slice(-MAX_OUTBOX).map((item) => ({
      ...item,
      playId: typeof item?.playId === 'string' && item.playId.length >= 8 ? item.playId : generatePlayId(),
    }));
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

const initialAccount = loadLastAccount();
const initialBundles = loadBundlesFor(initialAccount);
const initialSupported = isCacheStorageAvailable();
const initialSwStatus: SwStatus = !initialSupported
  ? 'unsupported'
  : (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && navigator.serviceWorker.controller ? 'ready' : 'checking');

function loadBudgetBytes(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const n = Number(window.localStorage.getItem(BUDGET_KEY) || 0);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function loadAutoEvict(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const v = window.localStorage.getItem(AUTO_EVICT_KEY);
    return v === null ? true : v === '1';
  } catch {
    return true;
  }
}

/** Deduplicated total audio bytes across all pinned collections (shared tracks counted once). */
export function computeOfflineUsedBytes(bundles: Record<string, OfflineBundle>): number {
  const byUrl = new Map<string, number>();
  for (const b of Object.values(bundles)) {
    for (const t of b.tracks) {
      const sz = t.cachedBytes ?? t.sizeBytes ?? 0;
      const prev = byUrl.get(t.streamUrl) ?? 0;
      if (sz > prev) byUrl.set(t.streamUrl, sz);
    }
  }
  let sum = 0;
  for (const sz of byUrl.values()) sum += sz;
  return sum;
}

export function setOfflineBudget(budgetBytes: number) {
  const clean = Number.isFinite(budgetBytes) && budgetBytes > 0 ? Math.round(budgetBytes) : 0;
  try { window.localStorage.setItem(BUDGET_KEY, String(clean)); } catch { /* ignore */ }
  updateSnap({ budgetBytes: clean });
}

export function setOfflineAutoEvict(enabled: boolean) {
  try { window.localStorage.setItem(AUTO_EVICT_KEY, enabled ? '1' : '0'); } catch { /* ignore */ }
  updateSnap({ autoEvict: enabled });
}

let snap: OfflineSnapshot = {
  accountKey: initialAccount,
  supported: initialSupported,
  swStatus: initialSwStatus,
  swError: null,
  canPin: initialSupported && initialSwStatus === 'ready',
  isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
  profile: loadProfile(),
  budgetBytes: loadBudgetBytes(),
  autoEvict: loadAutoEvict(),
  bundles: initialBundles,
  cachedFileUrls: rebuildFileMap(initialBundles),
  activeJob: null,
  outbox: loadOutboxFor(initialAccount),
  flushingOutbox: false,
};

let cacheMutationChain: Promise<unknown> = Promise.resolve();
const inFlightUrls = new Set<string>();
const subs = new Set<() => void>();
const emit = () => subs.forEach((l) => l());

function updateSnap(patch: Partial<OfflineSnapshot>) {
  const next = { ...snap, ...patch };
  next.canPin = next.supported && next.swStatus === 'ready' && Boolean(next.accountKey);
  snap = next;
  emit();
}

export function setOfflineSwStatus(swStatus: SwStatus, swError: string | null = null) {
  updateSnap({ swStatus, swError });
}

/** Switches the active offline account namespace; pass `null` when signed out. */
export function setOfflineAccount(accountKey: string | null) {
  if (snap.accountKey === accountKey) return;
  try {
    if (accountKey) window.localStorage.setItem(LAST_ACCOUNT_KEY, accountKey);
    else window.localStorage.removeItem(LAST_ACCOUNT_KEY);
  } catch { /* ignore */ }
  const nextBundles = loadBundlesFor(accountKey);
  const nextOutbox = loadOutboxFor(accountKey);
  updateSnap({
    accountKey,
    bundles: nextBundles,
    cachedFileUrls: rebuildFileMap(nextBundles),
    outbox: nextOutbox,
    activeJob: null,
  });
  if (accountKey && snap.isOnline && nextOutbox.length > 0) {
    setTimeout(() => void flushOfflineScrobbles(true), 500);
  }
}

/** Clears cached private API metadata and isolates offline state on explicit sign-out. */
export async function clearSessionOfflineCaches() {
  const prevAccount = snap.accountKey;
  setOfflineAccount(null);
  if (!isCacheStorageAvailable()) return;
  try {
    await window.caches.delete(MUSIC_META_CACHE);
  } catch { /* ignore */ }
  // Clear private playlist manifests/tracks pinned only by the signing-out user from Cache Storage?
  // Keep user's pinned bundles partitioned under their accountKey in localStorage, and evict private playlist cached lyrics/meta not shared by others.
  void prevAccount;
}

function persistBundles(accountKey: string, bundles: Record<string, OfflineBundle>): boolean {
  try {
    window.localStorage.setItem(`${BUNDLES_PREFIX}${accountKey}`, JSON.stringify(bundles));
  } catch {
    return false;
  }
  if (snap.accountKey === accountKey) {
    updateSnap({ bundles, cachedFileUrls: rebuildFileMap(bundles) });
  }
  return true;
}

function persistOutbox(accountKey: string, outbox: PendingOfflineScrobble[]) {
  const trimmed = outbox.slice(-MAX_OUTBOX);
  try { window.localStorage.setItem(`${OUTBOX_PREFIX}${accountKey}`, JSON.stringify(trimmed)); } catch { /* quota */ }
  if (snap.accountKey === accountKey) {
    updateSnap({ outbox: trimmed });
  }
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

function enqueueCacheMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = cacheMutationChain.catch(() => undefined).then(fn);
  cacheMutationChain = next.catch(() => undefined);
  return next;
}

async function cacheUrl(cache: Cache, relUrl: string): Promise<{ bytes: number; newlyCached: boolean }> {
  const abs = resolveAbsUrl(relUrl);
  const existing = await cache.match(abs);
  if (existing) {
    const len = Number(existing.headers.get('content-length') || 0);
    return { bytes: Number.isFinite(len) && len > 0 ? len : 0, newlyCached: false };
  }
  const res = await fetch(abs, { credentials: 'same-origin' });
  if (!res.ok || res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  await cache.put(abs, res.clone());
  if (Number.isFinite(len) && len > 0) return { bytes: len, newlyCached: true };
  try {
    const buf = await res.arrayBuffer();
    return { bytes: buf.byteLength, newlyCached: true };
  } catch {
    return { bytes: 0, newlyCached: true };
  }
}

async function evictUnreferencedUrls(candidateAbsUrls: Iterable<string>, keepAccounts: Record<string, OfflineBundle>, currentAccount: string) {
  if (!isCacheStorageAvailable()) return;
  const keep = loadAllAccountBundleUrls(currentAccount);
  for (const b of Object.values(keepAccounts)) {
    for (const t of b.tracks) {
      keep.add(resolveAbsUrl(t.streamUrl));
      keep.add(resolveAbsUrl(t.audioMetaUrl));
      keep.add(resolveAbsUrl(t.lyricsUrl));
    }
  }
  try {
    const audioCache = await window.caches.open(OFFLINE_AUDIO_CACHE);
    for (const abs of candidateAbsUrls) {
      if (!keep.has(abs) && !inFlightUrls.has(abs)) {
        await audioCache.delete(abs);
      }
    }
  } catch { /* best-effort */ }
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
  if (snap.swStatus !== 'ready') {
    toast(snap.swStatus === 'needs-reload'
      ? 'Reload once to activate the offline service worker before downloading.'
      : 'Offline service worker is not active yet — reload the app to enable offline downloads.');
    return null;
  }
  const startAccount = snap.accountKey;
  if (!startAccount) {
    toast('Sign in before downloading offline collections.');
    return null;
  }
  if (snap.activeJob) {
    toast(`Already downloading “${snap.activeJob.title}” — please wait a moment.`);
    return null;
  }

  // Reserve the download slot synchronously BEFORE the first await.
  const preliminaryKey = opts.kind === 'liked'
    ? 'liked'
    : `${opts.kind}:${opts.mbid ?? opts.id ?? 'pending'}`;
  updateSnap({
    activeJob: { bundleKey: preliminaryKey, title: 'Preparing download…', done: 0, total: 0 },
  });

  const newlyCachedAbsUrls = new Set<string>();
  const reservedUrls = new Set<string>();

  try {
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

    if (snap.accountKey !== startAccount) return null;
    if (!manifest.tracks.length) {
      toast(`No owned local tracks to download in “${manifest.title}”.`);
      return null;
    }

    updateSnap({
      activeJob: { bundleKey: manifest.bundleKey, title: manifest.title, done: 0, total: manifest.tracks.length },
    });

    // Wait for any pending unpin eviction before referencing cached URLs, then mark all manifest URLs in-flight.
    await enqueueCacheMutation(async () => {
      for (const t of manifest.tracks) {
        for (const rel of [t.streamUrl, t.audioMetaUrl, t.lyricsUrl]) {
          const abs = resolveAbsUrl(rel);
          reservedUrls.add(abs);
          inFlightUrls.add(abs);
        }
      }
    });

    const audioCache = await window.caches.open(OFFLINE_AUDIO_CACHE);
    const artCache = await window.caches.open(ART_CACHE);
    const downloadedById = new Map<string, OfflineManifestTrack>();
    let bytesCached = 0;
    let done = 0;

    // Bounded concurrency of 2 keeps server transcoding & mobile storage smooth.
    const queue = [...manifest.tracks];
    const worker = async () => {
      while (queue.length) {
        if (snap.accountKey !== startAccount) break;
        const track = queue.shift()!;
        try {
          const audioRes = await cacheUrl(audioCache, track.streamUrl);
          if (audioRes.newlyCached) newlyCachedAbsUrls.add(resolveAbsUrl(track.streamUrl));
          const trackBytes = audioRes.bytes || (track.sizeBytes ?? 0);
          bytesCached += trackBytes;
          // Best-effort prefetch of waveform/loudness meta, synced lyrics & artwork thumbnails.
          const sideResults = await Promise.allSettled([
            cacheUrl(audioCache, track.audioMetaUrl),
            cacheUrl(audioCache, track.lyricsUrl),
            ...(track.coverUrl
              ? [
                  cacheUrl(artCache, img(track.coverUrl, { w: 120 })),
                  cacheUrl(artCache, img(track.coverUrl, { w: 240 })),
                ]
              : []),
          ]);
          if (sideResults[0]?.status === 'fulfilled' && sideResults[0].value.newlyCached) {
            newlyCachedAbsUrls.add(resolveAbsUrl(track.audioMetaUrl));
          }
          if (sideResults[1]?.status === 'fulfilled' && sideResults[1].value.newlyCached) {
            newlyCachedAbsUrls.add(resolveAbsUrl(track.lyricsUrl));
          }
          downloadedById.set(track.fileId, { ...track, cachedBytes: trackBytes });
        } catch {
          // Skip failed track without aborting the entire bundle
        } finally {
          done += 1;
          if (snap.accountKey === startAccount) {
            updateSnap({
              activeJob: { bundleKey: manifest.bundleKey, title: manifest.title, done, total: manifest.tracks.length },
            });
          }
        }
      }
    };
    await Promise.all([worker(), worker()]);

    if (snap.accountKey !== startAccount) {
      await enqueueCacheMutation(async () => {
        for (const abs of reservedUrls) inFlightUrls.delete(abs);
        await evictUnreferencedUrls(newlyCachedAbsUrls, loadBundlesFor(startAccount), startAccount);
      });
      return null;
    }

    if (!downloadedById.size) {
      toast(`Couldn’t download any tracks for “${manifest.title}”.`);
      return null;
    }

    // Preserve original track order from manifest
    const ordered = manifest.tracks
      .map((t) => downloadedById.get(t.fileId))
      .filter((t): t is OfflineManifestTrack => Boolean(t));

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

    let committed = false;
    const evictedTitles: string[] = [];
    let overBudgetWarning = false;
    await enqueueCacheMutation(async () => {
      if (snap.accountKey !== startAccount) {
        for (const abs of reservedUrls) inFlightUrls.delete(abs);
        await evictUnreferencedUrls(newlyCachedAbsUrls, loadBundlesFor(startAccount), startAccount);
        return;
      }
      const nextBundles: Record<string, OfflineBundle> = { ...snap.bundles, [bundle.bundleKey]: bundle };
      const evictedCandidates: string[] = [];

      if (snap.budgetBytes > 0 && computeOfflineUsedBytes(nextBundles) > snap.budgetBytes) {
        if (snap.autoEvict) {
          const oldest = Object.values(nextBundles)
            .filter((b) => b.bundleKey !== bundle.bundleKey)
            .sort((a, b) => Date.parse(a.pinnedAt) - Date.parse(b.pinnedAt));
          for (const victim of oldest) {
            if (computeOfflineUsedBytes(nextBundles) <= snap.budgetBytes) break;
            delete nextBundles[victim.bundleKey];
            evictedTitles.push(victim.title);
            for (const t of victim.tracks) {
              evictedCandidates.push(resolveAbsUrl(t.streamUrl), resolveAbsUrl(t.audioMetaUrl), resolveAbsUrl(t.lyricsUrl));
            }
          }
        }
        if (computeOfflineUsedBytes(nextBundles) > snap.budgetBytes) {
          overBudgetWarning = true;
        }
      }

      committed = persistBundles(startAccount, nextBundles);
      for (const abs of reservedUrls) inFlightUrls.delete(abs);
      if (!committed) {
        await evictUnreferencedUrls(newlyCachedAbsUrls, snap.bundles, startAccount);
      } else if (evictedCandidates.length > 0) {
        await evictUnreferencedUrls(evictedCandidates, nextBundles, startAccount);
      }
    });

    if (!committed) {
      toast(`Couldn’t save offline index for “${bundle.title}” — browser storage may be full.`);
      return null;
    }

    const extraMsg = evictedTitles.length > 0
      ? ` Auto-evicted ${evictedTitles.length} older collection${evictedTitles.length === 1 ? '' : 's'} to stay under budget.`
      : overBudgetWarning
        ? ' Note: offline cache is above your storage cap.'
        : '';
    toast(`Downloaded “${bundle.title}” (${ordered.length} ${ordered.length === 1 ? 'track' : 'tracks'}) for offline playback.${extraMsg}`);
    return bundle;
  } finally {
    for (const abs of reservedUrls) inFlightUrls.delete(abs);
    if (snap.accountKey === startAccount) {
      updateSnap({ activeJob: null });
    }
  }
}

export async function unpinOfflineBundle(bundleKey: string) {
  const accountKey = snap.accountKey;
  if (!accountKey) return;
  await enqueueCacheMutation(async () => {
    if (snap.accountKey !== accountKey) return;
    const existing = snap.bundles[bundleKey];
    if (!existing) return;
    const nextBundles = { ...snap.bundles };
    delete nextBundles[bundleKey];
    if (!persistBundles(accountKey, nextBundles)) {
      toast(`Couldn’t update offline index while removing “${existing.title}”.`);
      return;
    }
    const candidates: string[] = [];
    for (const t of existing.tracks) {
      candidates.push(resolveAbsUrl(t.streamUrl), resolveAbsUrl(t.audioMetaUrl), resolveAbsUrl(t.lyricsUrl));
    }
    await evictUnreferencedUrls(candidates, nextBundles, accountKey);
    toast(`Removed “${existing.title}” from offline downloads.`);
  });
}

function sanitizePlayForBatch(p: PendingOfflineScrobble): PendingOfflineScrobble | null {
  if (!UUID_RE.test(p.fileId)) return null;
  const listenedMs = Math.round(Number(p.listenedMs));
  if (!Number.isFinite(listenedMs) || listenedMs < 5000 || listenedMs > 86_400_000) return null;
  const durationMs = p.durationMs != null && Number.isFinite(Number(p.durationMs)) && Number(p.durationMs) >= 0 && Number(p.durationMs) <= 86_400_000
    ? Math.round(Number(p.durationMs))
    : null;
  const cleanStr = (s: string | null | undefined) => (s && s.trim().length > 0 && s.trim().length <= 300 ? s.trim() : null);
  return {
    playId: typeof p.playId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(p.playId) ? p.playId : generatePlayId(),
    fileId: p.fileId.toLowerCase(),
    listenedMs,
    durationMs,
    title: cleanStr(p.title),
    artistName: cleanStr(p.artistName),
    albumTitle: cleanStr(p.albumTitle),
    playedAt: typeof p.playedAt === 'string' && p.playedAt.length <= 64 ? p.playedAt : new Date().toISOString(),
  };
}

export function queueOfflineScrobble(play: Omit<PendingOfflineScrobble, 'playedAt' | 'playId'> & { playedAt?: string; playId?: string }) {
  const accountKey = snap.accountKey;
  if (!accountKey) return;
  const sanitized = sanitizePlayForBatch({
    ...play,
    playId: play.playId ?? generatePlayId(),
    playedAt: play.playedAt ?? new Date().toISOString(),
  });
  if (!sanitized) return;
  if (snap.outbox.some((x) => x.playId === sanitized.playId)) return;
  persistOutbox(accountKey, [...snap.outbox, sanitized]);
}

export async function flushOfflineScrobbles(silent = false): Promise<number> {
  const flushAccount = snap.accountKey;
  if (!flushAccount || !snap.outbox.length || snap.flushingOutbox || !snap.isOnline) return 0;
  updateSnap({ flushingOutbox: true });
  let totalRecorded = 0;
  try {
    while (snap.isOnline && snap.accountKey === flushAccount && snap.outbox.length > 0) {
      const rawBatch = snap.outbox.slice(0, 100);
      const invalidIds = new Set<string>();
      const validBatch: PendingOfflineScrobble[] = [];
      for (const item of rawBatch) {
        const clean = sanitizePlayForBatch(item);
        if (clean) validBatch.push(clean);
        else invalidIds.add(item.playId);
      }
      if (invalidIds.size > 0) {
        persistOutbox(flushAccount, snap.outbox.filter((x) => !invalidIds.has(x.playId)));
      }
      if (!validBatch.length) continue;

      try {
        const res = await api<{ recorded: number; skipped: number }>('/music/scrobble-play/batch', {
          json: { plays: validBatch },
        });
        totalRecorded += res.recorded;
        const ackIds = new Set(validBatch.map((p) => p.playId));
        if (snap.accountKey === flushAccount) {
          persistOutbox(flushAccount, snap.outbox.filter((x) => !ackIds.has(x.playId)));
        }
      } catch (err) {
        const msg = (err as Error).message || '';
        const isValidation400 = /400|validation|must match|must NOT have|invalid/i.test(msg);
        if (isValidation400 && validBatch.length > 1) {
          // Isolate malformed entries one-by-one so one bad play never blocks valid plays behind it.
          for (const single of validBatch) {
            if (!snap.isOnline || snap.accountKey !== flushAccount) break;
            try {
              const r = await api<{ recorded: number; skipped: number }>('/music/scrobble-play/batch', {
                json: { plays: [single] },
              });
              totalRecorded += r.recorded;
              persistOutbox(flushAccount, snap.outbox.filter((x) => x.playId !== single.playId));
            } catch (singleErr) {
              if (/400|validation|must match|must NOT have|invalid/i.test((singleErr as Error).message || '')) {
                persistOutbox(flushAccount, snap.outbox.filter((x) => x.playId !== single.playId));
              } else {
                break;
              }
            }
          }
          continue;
        }
        if (isValidation400 && validBatch.length === 1) {
          persistOutbox(flushAccount, snap.outbox.filter((x) => x.playId !== validBatch[0]!.playId));
          continue;
        }
        // Transient network / 5xx error: stop loop and keep unsent plays for retry.
        break;
      }
    }
    if (!silent && totalRecorded > 0) {
      toast(`Synced ${totalRecorded} offline ${totalRecorded === 1 ? 'play' : 'plays'} to your history.`);
    }
    return totalRecorded;
  } finally {
    updateSnap({ flushingOutbox: false });
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    updateSnap({ isOnline: true });
    if (snap.accountKey && snap.outbox.length > 0) void flushOfflineScrobbles(false);
  });
  window.addEventListener('offline', () => {
    updateSnap({ isOnline: false });
  });
  if (snap.isOnline && snap.accountKey && snap.outbox.length > 0) {
    setTimeout(() => void flushOfflineScrobbles(true), 2500);
  }
}

export function useMusicOffline(): OfflineSnapshot {
  return useSyncExternalStore((l) => (subs.add(l), () => subs.delete(l)), () => snap);
}
