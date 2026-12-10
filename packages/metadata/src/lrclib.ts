import { requestJson, type Fetch } from './http.ts';

// LRCLIB (https://lrclib.net) is a free, keyless, community-curated database of synced (.lrc) and plain song lyrics.

export type LyricsResult = {
  id: number;
  trackName: string;
  artistName: string;
  albumName: string | null;
  duration: number | null;
  instrumental: boolean;
  plainLyrics: string | null;
  syncedLyrics: string | null;
};

type RawLrc = {
  id: number;
  trackName?: string;
  name?: string;
  artistName?: string;
  albumName?: string | null;
  duration?: number | null;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
};

const BASE = 'https://lrclib.net/api';

const mapLrc = (r: RawLrc): LyricsResult => ({
  id: r.id,
  trackName: r.trackName ?? r.name ?? '',
  artistName: r.artistName ?? '',
  albumName: r.albumName ?? null,
  duration: r.duration ?? null,
  instrumental: Boolean(r.instrumental),
  plainLyrics: r.plainLyrics?.trim() || null,
  syncedLyrics: r.syncedLyrics?.trim() || null,
});

export class LrcLib {
  #fetch: Fetch;
  #base: string;
  #userAgent: string;

  constructor(opts: { userAgent: string; fetch?: Fetch; baseUrl?: string }) {
    this.#userAgent = opts.userAgent;
    this.#fetch = opts.fetch ?? fetch;
    this.#base = (opts.baseUrl ?? BASE).replace(/\/+$/, '');
  }

  /** Looks up exact lyrics by track + artist (+ optional album & duration in seconds), falling back to search. */
  async get(params: { trackName: string; artistName: string; albumName?: string | null; durationSec?: number | null }): Promise<LyricsResult | null> {
    const track = params.trackName.trim();
    const artist = params.artistName.trim();
    if (!track || !artist) return null;
    const headers = { 'user-agent': this.#userAgent };

    const qs = new URLSearchParams({ track_name: track, artist_name: artist });
    if (params.albumName?.trim()) qs.set('album_name', params.albumName.trim());
    if (params.durationSec && params.durationSec > 0) qs.set('duration', String(Math.round(params.durationSec)));

    try {
      const exact = await requestJson<RawLrc>(this.#fetch, `${this.#base}/get?${qs}`, { headers });
      if (exact && (exact.syncedLyrics || exact.plainLyrics || exact.instrumental)) return mapLrc(exact);
    } catch {
      // Fall through to fuzzy search when exact duration/album doesn't match.
    }

    try {
      const sqs = new URLSearchParams({ track_name: track, artist_name: artist });
      const hits = await requestJson<RawLrc[]>(this.#fetch, `${this.#base}/search?${sqs}`, { headers });
      if (!Array.isArray(hits) || !hits.length) return null;
      // Prefer entries with synced lyrics and closest duration.
      const sorted = [...hits].sort((a, b) => {
        const sa = (a.syncedLyrics ? 2 : a.plainLyrics ? 1 : 0);
        const sb = (b.syncedLyrics ? 2 : b.plainLyrics ? 1 : 0);
        if (sa !== sb) return sb - sa;
        if (params.durationSec) {
          const da = a.duration ? Math.abs(a.duration - params.durationSec) : 9999;
          const db = b.duration ? Math.abs(b.duration - params.durationSec) : 9999;
          return da - db;
        }
        return 0;
      });
      const best = sorted[0];
      return best ? mapLrc(best) : null;
    } catch {
      return null;
    }
  }
}
