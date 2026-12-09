import { requestJson, type Fetch } from './http.ts';
import type { ChangeEvent } from './index.ts';

// MusicBrainz core data is CC0. The public API asks for a meaningful User-Agent and at most
// 1 request per second per client; this client serialises every call to honour that.
// The feed reads from a self-hosted mirror (baseUrl) in production.

export type MbEntity = 'artist' | 'release-group' | 'release' | 'recording';

export type MbArtist = {
  mbid: string;
  name: string;
  sortName: string;
  type: string | null;
  country: string | null;
  disambiguation: string;
  begin: string | null;
  end: string | null;
  /** Search relevance 0-100, only on search results. */
  score?: number;
  /** Present when requested with inc: ['release-groups']. */
  albums?: MbAlbum[];
};

/** A release group: the abstract album, independent of edition. */
export type MbAlbum = {
  mbid: string;
  title: string;
  primaryType: string | null;
  secondaryTypes: string[];
  firstReleaseDate: string | null;
  disambiguation: string;
  artistCredit: string | null;
  artistMbid?: string | null;
};

/** A release: one concrete edition of an album (country, label, format, track list). */
export type MbEdition = {
  mbid: string;
  title: string;
  status: string | null;
  date: string | null;
  country: string | null;
  disambiguation: string;
  barcode: string | null;
  media: MbMedium[];
};

export type MbMedium = { position: number; format: string | null; trackCount: number; tracks: MbTrack[] };

export type MbTrack = {
  /** Track MBID (specific to this release). */
  mbid: string;
  /** Recording MBID (shared across releases; what AcoustID matches). */
  recordingMbid: string | null;
  title: string;
  /** Printed track number, e.g. "A1" on vinyl. */
  number: string;
  position: number;
  disc: number;
  lengthMs: number | null;
};

export type MbRecording = { mbid: string; title: string; lengthMs: number | null; artistCredit: string | null; disambiguation: string };

type RawCredit = { name: string; joinphrase?: string; artist?: { id: string; name?: string } }[] | undefined;
type RawArtist = {
  id: string;
  name: string;
  'sort-name'?: string;
  type?: string | null;
  country?: string | null;
  disambiguation?: string;
  score?: number;
  'life-span'?: { begin?: string | null; end?: string | null };
  'release-groups'?: RawReleaseGroup[];
};
type RawReleaseGroup = {
  id: string;
  title: string;
  'primary-type'?: string | null;
  'secondary-types'?: string[];
  'first-release-date'?: string;
  disambiguation?: string;
  'artist-credit'?: RawCredit;
};
type RawTrack = { id: string; title: string; number: string; position: number; length?: number | null; recording?: { id: string } };
type RawRelease = {
  id: string;
  title: string;
  status?: string | null;
  date?: string;
  country?: string | null;
  disambiguation?: string;
  barcode?: string | null;
  media?: { position: number; format?: string | null; 'track-count': number; tracks?: RawTrack[] }[];
};
type RawRecording = { id: string; title: string; length?: number | null; disambiguation?: string; 'artist-credit'?: RawCredit };

const credit = (c: RawCredit) => (c && c.length ? c.map((p) => p.name + (p.joinphrase ?? '')).join('') : null);

const toAlbum = (r: RawReleaseGroup): MbAlbum => ({
  mbid: r.id,
  title: r.title,
  primaryType: r['primary-type'] ?? null,
  secondaryTypes: r['secondary-types'] ?? [],
  firstReleaseDate: r['first-release-date'] || null,
  disambiguation: r.disambiguation ?? '',
  artistCredit: credit(r['artist-credit']),
  ...(r['artist-credit']?.[0]?.artist?.id ? { artistMbid: r['artist-credit'][0].artist.id } : {}),
});

const toArtist = (r: RawArtist): MbArtist => ({
  mbid: r.id,
  name: r.name,
  sortName: r['sort-name'] ?? r.name,
  type: r.type ?? null,
  country: r.country ?? null,
  disambiguation: r.disambiguation ?? '',
  begin: r['life-span']?.begin ?? null,
  end: r['life-span']?.end ?? null,
  ...(r.score !== undefined ? { score: r.score } : {}),
  ...(r['release-groups'] ? { albums: r['release-groups'].map(toAlbum) } : {}),
});

const toEdition = (r: RawRelease): MbEdition => ({
  mbid: r.id,
  title: r.title,
  status: r.status ?? null,
  date: r.date || null,
  country: r.country ?? null,
  disambiguation: r.disambiguation ?? '',
  barcode: r.barcode || null,
  media: (r.media ?? []).map((m) => ({
    position: m.position,
    format: m.format ?? null,
    trackCount: m['track-count'],
    tracks: (m.tracks ?? []).map((t) => ({
      mbid: t.id,
      recordingMbid: t.recording?.id ?? null,
      title: t.title,
      number: t.number,
      position: t.position,
      disc: m.position,
      lengthMs: t.length ?? null,
    })),
  })),
});

const toRecording = (r: RawRecording): MbRecording => ({
  mbid: r.id,
  title: r.title,
  lengthMs: r.length ?? null,
  artistCredit: credit(r['artist-credit']),
  disambiguation: r.disambiguation ?? '',
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PAGE = 100;
// Release browses that include recordings are capped by track count server side; small pages stay well under it.
const RELEASE_PAGE = 25;

export class MusicBrainz {
  #fetch: Fetch;
  #base: string;
  #userAgent: string;
  #minIntervalMs: number;
  #queue: Promise<unknown> = Promise.resolve();
  #lastStart = -Infinity;

  /** userAgent should identify the app and a contact, e.g. "MUSE/0.1 ( https://example.org )". */
  constructor(opts: { userAgent: string; fetch?: Fetch; baseUrl?: string; minIntervalMs?: number }) {
    if (!opts.userAgent) throw new Error('MusicBrainz user agent missing');
    this.#userAgent = opts.userAgent;
    this.#fetch = opts.fetch ?? fetch;
    this.#base = opts.baseUrl ?? 'https://musicbrainz.org/ws/2';
    this.#minIntervalMs = opts.minIntervalMs ?? 1000;
  }

  /** Serialised GET: each request starts at least minIntervalMs after the previous one started, and only after it finished. */
  #get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const url = `${this.#base}${path}?${new URLSearchParams({ ...params, fmt: 'json' })}`;
    const run = this.#queue.then(async () => {
      const wait = this.#lastStart + this.#minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.#lastStart = Date.now();
      return requestJson<T>(this.#fetch, url, { headers: { 'user-agent': this.#userAgent } });
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async searchArtists(query: string, opts: { limit?: number } = {}): Promise<MbArtist[]> {
    const res = await this.#get<{ artists: RawArtist[] }>('/artist', { query, limit: String(opts.limit ?? 25) });
    return res.artists.map(toArtist);
  }

  async searchReleaseGroups(query: string, opts: { limit?: number } = {}): Promise<MbAlbum[]> {
    const res = await this.#get<{ 'release-groups': RawReleaseGroup[] }>('/release-group', { query, limit: String(opts.limit ?? 25) });
    return (res['release-groups'] ?? []).map(toAlbum);
  }

  /** Note: inc=release-groups embeds at most 25 release groups; use releaseGroups() for the full discography. */
  async artist(mbid: string, opts: { inc?: 'release-groups'[] } = {}): Promise<MbArtist> {
    const params: Record<string, string> = opts.inc?.length ? { inc: opts.inc.join('+') } : {};
    return toArtist(await this.#get<RawArtist>(`/artist/${mbid}`, params));
  }

  /** Every release group credited to the artist, following browse pages. types e.g. ['album', 'ep']. */
  async releaseGroups(artistMbid: string, opts: { types?: string[] } = {}): Promise<MbAlbum[]> {
    const out: MbAlbum[] = [];
    for (let offset = 0; ; ) {
      const params: Record<string, string> = { artist: artistMbid, limit: String(PAGE), offset: String(offset) };
      if (opts.types?.length) params.type = opts.types.join('|');
      const res = await this.#get<{ 'release-groups': RawReleaseGroup[]; 'release-group-count': number }>('/release-group', params);
      out.push(...res['release-groups'].map(toAlbum));
      offset += res['release-groups'].length;
      if (!res['release-groups'].length || offset >= res['release-group-count']) return out;
    }
  }

  async releaseGroup(mbid: string): Promise<MbAlbum> {
    return toAlbum(await this.#get<RawReleaseGroup>(`/release-group/${mbid}`, { inc: 'artist-credits' }));
  }

  /** Every edition of an album, with media and track lists. */
  async releases(releaseGroupMbid: string): Promise<MbEdition[]> {
    const out: MbEdition[] = [];
    for (let offset = 0; ; ) {
      const params = { 'release-group': releaseGroupMbid, inc: 'recordings+media', limit: String(RELEASE_PAGE), offset: String(offset) };
      const res = await this.#get<{ releases: RawRelease[]; 'release-count': number }>('/release', params);
      out.push(...res.releases.map(toEdition));
      offset += res.releases.length;
      if (!res.releases.length || offset >= res['release-count']) return out;
    }
  }

  async recording(mbid: string): Promise<MbRecording> {
    return toRecording(await this.#get<RawRecording>(`/recording/${mbid}`, { inc: 'artist-credits' }));
  }
}

/**
 * MusicBrainz serves the surviving entity when asked for a merged MBID, so a different id in the
 * body means the requested MBID now redirects. Returns a redirect event, or undefined when unchanged.
 */
export function detectMbRedirect(
  requested: string,
  returned: { mbid: string } | { id: string },
  opts: { namespace?: MbEntity; at?: number } = {},
): ChangeEvent | undefined {
  const got = 'mbid' in returned ? returned.mbid : returned.id;
  if (got.toLowerCase() === requested.toLowerCase()) return undefined;
  return {
    kind: 'redirected',
    provider: 'musicbrainz',
    namespace: opts.namespace ?? 'artist',
    value: requested.toLowerCase(),
    redirectTo: got.toLowerCase(),
    at: opts.at ?? Math.floor(Date.now() / 1000),
  };
}
