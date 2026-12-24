// Pure, DOM-free helpers for Muse Music Player power features:
// multi-artist credit splitting, sleep timer fade math, A-B loop clamping,
// playback speed presets, and Recently Played history deduping.

export type ArtistCreditSegment = {
  name: string;
  /** Separator text that preceded this artist (empty string for the first artist). */
  prefix: string;
  /** True for the primary (first) artist so callers can attach track.artistMbid. */
  isPrimary: boolean;
};

/**
 * Splits multi-artist credit strings like:
 * - "Daft Punk feat. Pharrell Williams"
 * - "Kendrick Lamar ft. SZA"
 * - "Tyler, The Creator & Kali Uchis"
 * - "Fred again.. × Baby Keem"
 * - "Simon & Garfunkel" (kept intact when short 2-word classic duos? No — split on explicit delimiters while preserving names without spaces around "&" like "R&B" or "AT&T")
 *
 * Explicit split delimiters: `feat.`, `ft.`, `featuring`, `with`, `×`, ` x `, `; `, and ` & ` / `, ` when separating distinct credits.
 * Preserves "Tyler, The Creator" (comma followed by "The ") and "R&B" / "AT&T" (no spaces around `&`).
 */
const CREDIT_SPLIT_RE = /(\s+(?:feat\.?|ft\.?|featuring|with|vs\.?|x|×)\s+|\s*;\s*|\s+&\s+|,\s+(?!The\b))/i;

export function splitArtistCredits(raw: string | null | undefined): ArtistCreditSegment[] {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return [];

  const parts = trimmed.split(CREDIT_SPLIT_RE);
  const out: ArtistCreditSegment[] = [];
  let pendingPrefix = '';

  for (let i = 0; i < parts.length; i++) {
    const token = parts[i] ?? '';
    if (i % 2 === 1) {
      pendingPrefix = token;
      continue;
    }
    const name = token.trim();
    if (!name) continue;
    out.push({
      name,
      prefix: out.length === 0 ? '' : pendingPrefix || ', ',
      isPrimary: out.length === 0,
    });
    pendingPrefix = '';
  }

  return out.length > 0 ? out : [{ name: trimmed, prefix: '', isPrimary: true }];
}

export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export type PlaybackRate = (typeof PLAYBACK_RATES)[number];

export function normalizePlaybackRate(rate: unknown): PlaybackRate {
  const n = Number(rate);
  for (const r of PLAYBACK_RATES) {
    if (Math.abs(n - r) < 0.01) return r;
  }
  return 1;
}

export type SleepTimerMode = 'off' | 'countdown' | 'end_of_track' | 'end_of_queue';

export type SleepTimerState = {
  mode: SleepTimerMode;
  endsAtMs: number | null;
  remainingSec: number;
};

export const SLEEP_FADE_WINDOW_SEC = 10;

/**
 * Returns a volume multiplier in [0, 1] for the final 10 seconds of a sleep timer countdown.
 * Returns 1 when not in the fade window or when the timer is not a timed countdown.
 */
export function computeSleepFadeMultiplier(state: SleepTimerState, nowMs = Date.now()): number {
  if (state.mode !== 'countdown' || state.endsAtMs == null) return 1;
  const remSec = (state.endsAtMs - nowMs) / 1000;
  if (remSec <= 0) return 0;
  if (remSec >= SLEEP_FADE_WINDOW_SEC) return 1;
  return Math.max(0, Math.min(1, remSec / SLEEP_FADE_WINDOW_SEC));
}

export function formatSleepRemaining(state: SleepTimerState): string {
  if (state.mode === 'end_of_track') return 'Track end';
  if (state.mode === 'end_of_queue') return 'Queue end';
  if (state.mode !== 'countdown') return '';
  const s = Math.max(0, Math.ceil(state.remainingSec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

export type AbLoopState = {
  aSec: number | null;
  bSec: number | null;
};

/**
 * Given an A-B loop and the current playback position, returns `aSec` when playback
 * should jump back to A, or `null` when playback should continue normally.
 */
export function resolveAbLoopSeek(loop: AbLoopState, currentTimeSec: number): number | null {
  if (loop.aSec == null || loop.bSec == null) return null;
  if (loop.bSec <= loop.aSec + 0.25) return null;
  if (currentTimeSec >= loop.bSec) return loop.aSec;
  return null;
}

export type HistoryEntryLike = {
  key: string;
  playedAt: number;
};

/**
 * Prepends a newly played track to the history list, deduplicating if the same key
 * was just recorded or already exists, and capping at `maxItems`.
 */
export function pushPlayHistory<T extends HistoryEntryLike>(
  existing: T[],
  entry: T,
  maxItems = 50,
): T[] {
  const filtered = existing.filter((item) => item.key !== entry.key);
  return [entry, ...filtered].slice(0, Math.max(1, maxItems));
}

export function formatTrackContext(opts: {
  trackNumber?: number | null;
  trackCount?: number | null;
  discNumber?: number | null;
  year?: number | null;
}): string | null {
  const parts: string[] = [];
  if (opts.discNumber && opts.discNumber > 1) {
    parts.push(`Disc ${opts.discNumber}`);
  }
  if (opts.trackNumber && opts.trackNumber > 0) {
    parts.push(
      opts.trackCount && opts.trackCount >= opts.trackNumber
        ? `Track ${opts.trackNumber} of ${opts.trackCount}`
        : `Track ${opts.trackNumber}`,
    );
  }
  if (opts.year && opts.year > 0) {
    parts.push(String(opts.year));
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export type QueueDedupeResult<T> = {
  queue: T[];
  currentIndex: number;
  removedCount: number;
};

/**
 * Deduplicates a play queue by track `key` while always preserving the currently
 * playing track at its relative position and adjusting `currentIndex` accurately.
 */
export function dedupeQueueKeepingCurrent<T extends { key: string }>(
  queue: T[],
  currentIndex: number,
): QueueDedupeResult<T> {
  if (queue.length <= 1) return { queue: [...queue], currentIndex, removedCount: 0 };
  const clampedIdx = Math.max(0, Math.min(queue.length - 1, currentIndex));
  const currentKey = queue[clampedIdx]?.key;
  const seen = new Set<string>();
  const out: T[] = [];
  let nextIdx = 0;

  for (let i = 0; i < queue.length; i++) {
    const item = queue[i]!;
    if (i === clampedIdx) {
      seen.add(item.key);
      nextIdx = out.length;
      out.push(item);
      continue;
    }
    if (item.key === currentKey || seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item);
  }

  return {
    queue: out,
    currentIndex: nextIdx,
    removedCount: queue.length - out.length,
  };
}

/**
 * Returns indices into `queue` matching `query` against title, artist, or album.
 * Empty query returns all indices.
 */
export function filterQueueIndices<T extends { title: string; artist: string; album?: string | null }>(
  queue: T[],
  query: string,
): number[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return queue.map((_, i) => i);
  const out: number[] = [];
  for (let i = 0; i < queue.length; i++) {
    const t = queue[i]!;
    const hay = `${t.title} ${t.artist} ${t.album ?? ''}`.toLowerCase();
    if (hay.includes(needle)) out.push(i);
  }
  return out;
}

export const MIN_LYRICS_SCALE = 0.85;
export const MAX_LYRICS_SCALE = 1.45;

export function clampLyricsScale(scale: unknown): number {
  const n = Number(scale);
  if (!Number.isFinite(n)) return 1;
  return Math.round(Math.max(MIN_LYRICS_SCALE, Math.min(MAX_LYRICS_SCALE, n)) * 100) / 100;
}

export function formatLyricQuoteText(lines: string[], title: string, artist: string): string {
  const clean = lines.map((l) => l.trim()).filter(Boolean);
  if (!clean.length) return '';
  return `“${clean.join('\n')}”\n— ${title} · ${artist}`;
}

