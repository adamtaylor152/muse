import { requestJson, type Fetch } from './http.ts';

// Keyless 30-second audio preview lookup via Apple's public iTunes Search API.

export type TrackPreview = {
  previewUrl: string;
  trackName: string;
  artistName: string;
  collectionName: string | null;
  artworkUrl: string | null;
  trackViewUrl: string | null;
};

type RawItunesHit = {
  trackName?: string;
  artistName?: string;
  collectionName?: string;
  previewUrl?: string;
  artworkUrl100?: string;
  trackViewUrl?: string;
};

const norm = (s: string) => s.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const containsPhrase = (hay: string, needle: string) => Boolean(hay && needle) && ` ${hay} `.includes(` ${needle} `);

/** Finds a 30-second audio preview URL for a song by artist + title (keyless). */
export async function lookupTrackPreview(
  artistName: string,
  trackTitle: string,
  f: Fetch = fetch,
  baseUrl = 'https://itunes.apple.com',
): Promise<TrackPreview | null> {
  const artist = artistName.trim();
  const title = trackTitle.trim();
  if (!title) return null;
  const term = `${artist} ${title}`.trim();
  const url = `${baseUrl.replace(/\/+$/, '')}/search?${new URLSearchParams({ term, media: 'music', entity: 'song', limit: '8' })}`;
  try {
    const res = await requestJson<{ results?: RawItunesHit[] }>(f, url);
    const hits = (res.results ?? []).filter((r) => typeof r.previewUrl === 'string' && r.previewUrl.startsWith('https://'));
    if (!hits.length) return null;
    const nt = norm(title);
    const na = norm(artist);
    if (!nt) return null;
    const titleScore = (ht: string) => {
      if (!ht) return 0;
      if (ht === nt) return 50;
      if (containsPhrase(ht, nt) || containsPhrase(nt, ht)) return 25;
      return 0;
    };
    const artistScore = (ha: string) => {
      if (!na) return 0;
      if (!ha) return -1;
      if (ha === na) return 40;
      if (containsPhrase(ha, na) || containsPhrase(na, ha)) return 20;
      return -1;
    };
    const qualified = hits
      .map((h) => {
        const ts = titleScore(norm(h.trackName ?? ''));
        const as = artistScore(norm(h.artistName ?? ''));
        return { hit: h, ts, as, total: ts + Math.max(0, as) };
      })
      .filter((x) => x.ts > 0 && (!na || x.as > 0))
      .sort((a, b) => b.total - a.total);
    const best = qualified[0]?.hit;
    if (!best) return null;
    return {
      previewUrl: best.previewUrl!,
      trackName: best.trackName ?? title,
      artistName: best.artistName ?? artist,
      collectionName: best.collectionName ?? null,
      artworkUrl: best.artworkUrl100 ?? null,
      trackViewUrl: best.trackViewUrl ?? null,
    };
  } catch {
    return null;
  }
}
