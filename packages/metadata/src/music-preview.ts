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

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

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
    const score = (h: RawItunesHit) => {
      let s = 0;
      const ht = norm(h.trackName ?? '');
      const ha = norm(h.artistName ?? '');
      if (ht === nt) s += 50;
      else if (ht.includes(nt) || nt.includes(ht)) s += 25;
      if (na && ha === na) s += 40;
      else if (na && (ha.includes(na) || na.includes(ha))) s += 20;
      return s;
    };
    hits.sort((a, b) => score(b) - score(a));
    const best = hits[0]!;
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
