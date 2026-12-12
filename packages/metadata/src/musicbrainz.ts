import { HttpError, requestJson, type Fetch } from './http.ts';
import type { ChangeEvent } from './index.ts';

// MusicBrainz core data is CC0. The public API asks for a meaningful User-Agent and at most
// 1 request per second per client; this client serialises every call to honour that.
// The feed reads from a self-hosted mirror (baseUrl) in production.

export type MbEntity = 'artist' | 'release-group' | 'release' | 'recording';

export type MbRelation = { type: string; url: string };
export type MbTag = { name: string; count: number };
export type MbRating = { value: number | null; votesCount: number };

export type MbArtist = {
  mbid: string;
  name: string;
  sortName: string;
  type: string | null;
  country: string | null;
  area?: string | null;
  disambiguation: string;
  begin: string | null;
  end: string | null;
  /** Search relevance 0-100, only on search results. */
  score?: number;
  /** Present when requested with inc: ['release-groups']. */
  albums?: MbAlbum[];
  genres?: string[];
  tags?: MbTag[];
  rating?: MbRating;
  relations?: MbRelation[];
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
  genres?: string[];
  tags?: MbTag[];
  rating?: MbRating;
  relations?: MbRelation[];
};

export type MbSeriesItem = {
  position: number;
  kind: 'album' | 'artist';
  mbid: string;
  title: string;
  artistCredit?: string | null;
  artistMbid?: string | null;
  firstReleaseDate?: string | null;
  primaryType?: string | null;
  country?: string | null;
  disambiguation?: string;
};

export type MbSeries = {
  mbid: string;
  name: string;
  type: string | null;
  disambiguation: string;
  items?: MbSeriesItem[];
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

export type MbRecordingRelease = {
  mbid: string;
  title: string;
  date: string | null;
  status: string | null;
  releaseGroupMbid: string | null;
  primaryType: string | null;
  secondaryTypes: string[];
};

export type MbCredit = { role: string; artistName: string; artistMbid: string };

export type MbRecording = {
  mbid: string;
  title: string;
  lengthMs: number | null;
  artistCredit: string | null;
  artistMbid?: string | null;
  disambiguation: string;
  firstReleaseDate?: string | null;
  score?: number;
  releases?: MbRecordingRelease[];
  genres?: string[];
  tags?: MbTag[];
  rating?: MbRating;
  relations?: MbRelation[];
  credits?: MbCredit[];
};

type RawCredit = { name: string; joinphrase?: string; artist?: { id: string; name?: string } }[] | undefined;
type RawTag = { name: string; count?: number };
type RawRelation = { type: string; url?: { resource?: string }; 'ordering-key'?: number; 'release-group'?: RawReleaseGroup; release_group?: RawReleaseGroup; artist?: RawArtist };
type RawRating = { value?: number | null; 'votes-count'?: number };
type RawArtist = {
  id: string;
  name: string;
  'sort-name'?: string;
  type?: string | null;
  country?: string | null;
  area?: { name?: string | null } | null;
  disambiguation?: string;
  score?: number;
  'life-span'?: { begin?: string | null; end?: string | null };
  'release-groups'?: RawReleaseGroup[];
  genres?: RawTag[];
  tags?: RawTag[];
  rating?: RawRating;
  relations?: RawRelation[];
};
type RawReleaseGroup = {
  id: string;
  title: string;
  'primary-type'?: string | null;
  'secondary-types'?: string[];
  'first-release-date'?: string;
  disambiguation?: string;
  'artist-credit'?: RawCredit;
  genres?: RawTag[];
  tags?: RawTag[];
  rating?: RawRating;
  relations?: RawRelation[];
};
type RawSeries = {
  id: string;
  name: string;
  type?: string | null;
  disambiguation?: string;
  relations?: RawRelation[];
};
type RawCollection = {
  id: string;
  name: string;
  'entity-type'?: string;
  editor?: string;
  'release-groups'?: RawReleaseGroup[];
  artists?: RawArtist[];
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
type RawRecordingRelease = {
  id: string;
  title: string;
  date?: string;
  status?: string | null;
  'release-group'?: { id?: string; 'primary-type'?: string | null; 'secondary-types'?: string[] };
};
type RawRecording = {
  id: string;
  title: string;
  length?: number | null;
  disambiguation?: string;
  score?: number;
  'first-release-date'?: string;
  'artist-credit'?: RawCredit;
  releases?: RawRecordingRelease[];
  genres?: RawTag[];
  tags?: RawTag[];
  rating?: RawRating;
  relations?: RawRelation[];
};

const credit = (c: RawCredit) => (c && c.length ? c.map((p) => p.name + (p.joinphrase ?? '')).join('') : null);
const mapTags = (t?: RawTag[]): MbTag[] => (t ?? []).filter((x) => x.name).map((x) => ({ name: x.name, count: x.count ?? 0 })).sort((a, b) => b.count - a.count);
const mapGenres = (g?: RawTag[], t?: RawTag[]): string[] => {
  const src = g?.length ? g : t;
  return mapTags(src).filter((x) => x.count > 0 || Boolean(g?.length)).slice(0, 8).map((x) => x.name);
};
const mapRels = (rels?: RawRelation[]): MbRelation[] =>
  (rels ?? []).filter((r) => r.url?.resource).map((r) => ({ type: r.type, url: r.url!.resource! }));
const mapRating = (r?: RawRating): MbRating | undefined =>
  r && (r.value != null || (r['votes-count'] ?? 0) > 0) ? { value: r.value ?? null, votesCount: r['votes-count'] ?? 0 } : undefined;

const toAlbum = (r: RawReleaseGroup): MbAlbum => {
  const genres = r.genres || r.tags ? mapGenres(r.genres, r.tags) : undefined;
  const rating = mapRating(r.rating);
  const relations = r.relations ? mapRels(r.relations) : undefined;
  return {
    mbid: r.id,
    title: r.title,
    primaryType: r['primary-type'] ?? null,
    secondaryTypes: r['secondary-types'] ?? [],
    firstReleaseDate: r['first-release-date'] || null,
    disambiguation: r.disambiguation ?? '',
    artistCredit: credit(r['artist-credit']),
    ...(r['artist-credit']?.[0]?.artist?.id ? { artistMbid: r['artist-credit'][0].artist.id } : {}),
    ...(genres?.length ? { genres } : {}),
    ...(r.tags?.length ? { tags: mapTags(r.tags) } : {}),
    ...(rating ? { rating } : {}),
    ...(relations?.length ? { relations } : {}),
  };
};

const toArtist = (r: RawArtist): MbArtist => {
  const genres = r.genres || r.tags ? mapGenres(r.genres, r.tags) : undefined;
  const rating = mapRating(r.rating);
  const relations = r.relations ? mapRels(r.relations) : undefined;
  return {
    mbid: r.id,
    name: r.name,
    sortName: r['sort-name'] ?? r.name,
    type: r.type ?? null,
    country: r.country ?? null,
    ...(r.area?.name ? { area: r.area.name } : {}),
    disambiguation: r.disambiguation ?? '',
    begin: r['life-span']?.begin ?? null,
    end: r['life-span']?.end ?? null,
    ...(r.score !== undefined ? { score: r.score } : {}),
    ...(r['release-groups'] ? { albums: r['release-groups'].map(toAlbum) } : {}),
    ...(genres?.length ? { genres } : {}),
    ...(r.tags?.length ? { tags: mapTags(r.tags) } : {}),
    ...(rating ? { rating } : {}),
    ...(relations?.length ? { relations } : {}),
  };
};

const toSeries = (r: RawSeries): MbSeries => {
  const rels = r.relations ?? [];
  const items: MbSeriesItem[] = [];
  for (let i = 0; i < rels.length; i++) {
    const rel = rels[i]!;
    const pos = rel['ordering-key'] ?? i + 1;
    const rg = rel.release_group ?? rel['release-group'];
    if (rg) {
      const a = toAlbum(rg);
      items.push({
        position: pos,
        kind: 'album',
        mbid: a.mbid,
        title: a.title,
        artistCredit: a.artistCredit,
        artistMbid: a.artistMbid ?? null,
        firstReleaseDate: a.firstReleaseDate,
        primaryType: a.primaryType,
        disambiguation: a.disambiguation,
      });
    } else if (rel.artist) {
      const a = toArtist(rel.artist);
      items.push({
        position: pos,
        kind: 'artist',
        mbid: a.mbid,
        title: a.name,
        country: a.country,
        disambiguation: a.disambiguation,
      });
    }
  }
  items.sort((a, b) => a.position - b.position);
  return {
    mbid: r.id,
    name: r.name,
    type: r.type ?? null,
    disambiguation: r.disambiguation ?? '',
    ...(r.relations ? { items } : {}),
  };
};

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

const mapCredits = (rels?: RawRelation[]): MbCredit[] => {
  const seen = new Set<string>();
  const out: MbCredit[] = [];
  for (const r of rels ?? []) {
    if (!r.artist?.id || !r.artist.name) continue;
    const role = r.type.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    const key = `${role}:${r.artist.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role, artistName: r.artist.name, artistMbid: r.artist.id });
  }
  return out;
};

const toRecording = (r: RawRecording): MbRecording => {
  const genres = r.genres || r.tags ? mapGenres(r.genres, r.tags) : undefined;
  const rating = mapRating(r.rating);
  const relations = r.relations ? mapRels(r.relations) : undefined;
  const credits = r.relations ? mapCredits(r.relations) : undefined;
  const releases: MbRecordingRelease[] | undefined = r.releases?.map((rel) => ({
    mbid: rel.id,
    title: rel.title,
    date: rel.date || null,
    status: rel.status ?? null,
    releaseGroupMbid: rel['release-group']?.id ?? null,
    primaryType: rel['release-group']?.['primary-type'] ?? null,
    secondaryTypes: rel['release-group']?.['secondary-types'] ?? [],
  }));
  return {
    mbid: r.id,
    title: r.title,
    lengthMs: r.length ?? null,
    artistCredit: credit(r['artist-credit']),
    ...(r['artist-credit']?.[0]?.artist?.id ? { artistMbid: r['artist-credit'][0].artist.id } : {}),
    disambiguation: r.disambiguation ?? '',
    ...(r['first-release-date'] ? { firstReleaseDate: r['first-release-date'] } : {}),
    ...(r.score !== undefined ? { score: r.score } : {}),
    ...(releases?.length ? { releases } : {}),
    ...(genres?.length ? { genres } : {}),
    ...(r.tags?.length ? { tags: mapTags(r.tags) } : {}),
    ...(rating ? { rating } : {}),
    ...(relations?.length ? { relations } : {}),
    ...(credits?.length ? { credits } : {}),
  };
};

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
    return (res.artists ?? []).map(toArtist);
  }

  async searchReleaseGroups(query: string, opts: { limit?: number } = {}): Promise<MbAlbum[]> {
    const res = await this.#get<{ 'release-groups': RawReleaseGroup[] }>('/release-group', { query, limit: String(opts.limit ?? 25) });
    return (res['release-groups'] ?? []).map(toAlbum);
  }

  async searchRecordings(query: string, opts: { limit?: number } = {}): Promise<MbRecording[]> {
    const res = await this.#get<{ recordings: RawRecording[] }>('/recording', { query, limit: String(opts.limit ?? 20) });
    return (res.recordings ?? []).map(toRecording);
  }

  /** Browse top artists or albums for a MusicBrainz genre/tag (e.g. "shoegaze", "jazz"). */
  async searchArtistsByTag(tag: string, opts: { limit?: number } = {}): Promise<MbArtist[]> {
    const clean = tag.replace(/"/g, '').trim();
    return this.searchArtists(`tag:"${clean}"`, opts);
  }

  async searchAlbumsByTag(tag: string, opts: { limit?: number } = {}): Promise<MbAlbum[]> {
    const clean = tag.replace(/"/g, '').trim();
    return this.searchReleaseGroups(`tag:"${clean}" AND primarytype:album`, opts);
  }

  /** Note: inc=release-groups embeds at most 25 release groups; use releaseGroups() for the full discography. */
  async artist(mbid: string, opts: { inc?: ('release-groups' | 'tags' | 'genres' | 'ratings' | 'url-rels')[] } = {}): Promise<MbArtist> {
    const params: Record<string, string> = opts.inc?.length ? { inc: opts.inc.join('+') } : {};
    return toArtist(await this.#get<RawArtist>(`/artist/${encodeURIComponent(mbid)}`, params));
  }

  /** Every release group credited to the artist, following browse pages. types e.g. ['album', 'ep']. */
  async releaseGroups(artistMbid: string, opts: { types?: string[]; maxPages?: number } = {}): Promise<MbAlbum[]> {
    const out: MbAlbum[] = [];
    const maxPages = opts.maxPages ?? Infinity;
    for (let offset = 0, page = 0; page < maxPages; page++) {
      const params: Record<string, string> = { artist: artistMbid, limit: String(PAGE), offset: String(offset) };
      if (opts.types?.length) params.type = opts.types.join('|');
      const res = await this.#get<{ 'release-groups': RawReleaseGroup[]; 'release-group-count': number }>('/release-group', params);
      out.push(...res['release-groups'].map(toAlbum));
      offset += res['release-groups'].length;
      if (!res['release-groups'].length || offset >= res['release-group-count']) return out;
    }
    return out;
  }

  async releaseGroup(mbid: string, opts: { inc?: ('artist-credits' | 'tags' | 'genres' | 'ratings' | 'url-rels')[] } = {}): Promise<MbAlbum> {
    const inc = opts.inc?.length ? opts.inc : ['artist-credits'];
    return toAlbum(await this.#get<RawReleaseGroup>(`/release-group/${encodeURIComponent(mbid)}`, { inc: inc.join('+') }));
  }

  /** Every edition of an album, with media and track lists. */
  async releases(releaseGroupMbid: string, opts: { maxPages?: number } = {}): Promise<MbEdition[]> {
    const out: MbEdition[] = [];
    const maxPages = opts.maxPages ?? Infinity;
    for (let offset = 0, page = 0; page < maxPages; page++) {
      const params = { 'release-group': releaseGroupMbid, inc: 'recordings+media', limit: String(RELEASE_PAGE), offset: String(offset) };
      const res = await this.#get<{ releases: RawRelease[]; 'release-count': number }>('/release', params);
      out.push(...res.releases.map(toEdition));
      offset += res.releases.length;
      if (!res.releases.length || offset >= res['release-count']) return out;
    }
    return out;
  }

  async recording(
    mbid: string,
    opts: { inc?: ('artist-credits' | 'releases' | 'release-groups' | 'tags' | 'genres' | 'ratings' | 'url-rels' | 'artist-rels')[] } = {},
  ): Promise<MbRecording> {
    const inc = opts.inc?.length ? opts.inc : ['artist-credits'];
    return toRecording(await this.#get<RawRecording>(`/recording/${encodeURIComponent(mbid)}`, { inc: inc.join('+') }));
  }

  /** Look up recordings by 12-character ISRC (e.g. "USUM71703861"); returns [] when unknown. */
  async lookupByIsrc(isrc: string): Promise<MbRecording[]> {
    const clean = isrc.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (!/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(clean)) return [];
    try {
      const res = await this.#get<{ recordings?: RawRecording[] }>(`/isrc/${encodeURIComponent(clean)}`, {
        inc: 'artist-credits+releases+release-groups',
      });
      return (res.recordings ?? []).map(toRecording);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return [];
      throw e;
    }
  }

  /** Look up album release groups by UPC/EAN barcode; returns [] when unknown. */
  async lookupByBarcode(barcode: string): Promise<MbAlbum[]> {
    const clean = barcode.replace(/\D+/g, '');
    if (clean.length < 8 || clean.length > 14) return [];
    const res = await this.#get<{
      releases?: (RawRelease & {
        'artist-credit'?: RawCredit;
        'release-group'?: RawReleaseGroup;
      })[];
    }>('/release', { query: `barcode:${clean}`, limit: '5' });
    const seen = new Set<string>();
    const albums: MbAlbum[] = [];
    for (const rel of res.releases ?? []) {
      const rg = rel['release-group'];
      if (!rg?.id || seen.has(rg.id)) continue;
      seen.add(rg.id);
      albums.push(toAlbum({
        ...rg,
        'artist-credit': rg['artist-credit'] ?? rel['artist-credit'],
        'first-release-date': rg['first-release-date'] ?? rel.date,
      }));
    }
    return albums;
  }

  /** Search MusicBrainz Series (curated ranked/unranked lists of albums or artists, e.g. award winners, top 500s). */
  async searchSeries(query: string, opts: { limit?: number } = {}): Promise<MbSeries[]> {
    const res = await this.#get<{ series: RawSeries[] }>('/series', { query, limit: String(opts.limit ?? 15) });
    return (res.series ?? []).map(toSeries);
  }

  /** A single MusicBrainz Series with its linked release groups or artists. */
  async series(mbid: string): Promise<MbSeries> {
    return toSeries(await this.#get<RawSeries>(`/series/${encodeURIComponent(mbid)}`, { inc: 'release-group-rels+artist-rels' }));
  }

  /** A public MusicBrainz Collection (of release groups or artists). */
  async collection(mbid: string, opts: { maxPages?: number } = {}): Promise<{ mbid: string; name: string; owner: string | null; entityType: string; items: MbSeriesItem[] }> {
    const c = await this.#get<RawCollection>(`/collection/${encodeURIComponent(mbid)}`);
    const entityType = c['entity-type'] ?? 'release_group';
    const items: MbSeriesItem[] = [];
    const maxPages = opts.maxPages ?? 100;
    if (entityType === 'artist') {
      for (let offset = 0, pages = 0; pages < maxPages; pages++) {
        const res = await this.#get<{ artists?: RawArtist[]; 'artist-count'?: number }>('/artist', { collection: mbid, limit: String(PAGE), offset: String(offset) });
        const page = res.artists ?? [];
        for (const a of page) {
          const mapped = toArtist(a);
          items.push({ position: items.length + 1, kind: 'artist', mbid: mapped.mbid, title: mapped.name, country: mapped.country, disambiguation: mapped.disambiguation });
        }
        offset += page.length;
        const total = res['artist-count'];
        if (!page.length || (typeof total === 'number' ? offset >= total : page.length < PAGE)) break;
      }
    } else {
      for (let offset = 0, pages = 0; pages < maxPages; pages++) {
        const res = await this.#get<{ 'release-groups'?: RawReleaseGroup[]; 'release-group-count'?: number }>('/release-group', { collection: mbid, limit: String(PAGE), offset: String(offset) });
        const page = res['release-groups'] ?? [];
        for (const rg of page) {
          const mapped = toAlbum(rg);
          items.push({
            position: items.length + 1,
            kind: 'album',
            mbid: mapped.mbid,
            title: mapped.title,
            artistCredit: mapped.artistCredit,
            artistMbid: mapped.artistMbid ?? null,
            firstReleaseDate: mapped.firstReleaseDate,
            primaryType: mapped.primaryType,
            disambiguation: mapped.disambiguation,
          });
        }
        offset += page.length;
        const total = res['release-group-count'];
        if (!page.length || (typeof total === 'number' ? offset >= total : page.length < PAGE)) break;
      }
    }
    return { mbid: c.id, name: c.name, owner: c.editor ?? null, entityType, items };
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
