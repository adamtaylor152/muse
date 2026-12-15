/** External identifier attached to a media-server item. `season`/`episode` are set for legacy episode guids (thetvdb://id/s/e). */
export interface Alias {
  provider: string;
  namespace: string;
  value: string;
  season?: number;
  episode?: number;
}

const PLEX_TYPE_NAMESPACE: Record<string, string> = {
  movie: 'movie',
  show: 'series',
  tv: 'series',
  series: 'series',
  season: 'season',
  episode: 'episode',
  artist: 'artist',
  album: 'album',
  track: 'track',
};

/** Normalizes a MuseID to canonical casing (lowercase prefix + uppercase 26-char Crockford Base32 ULID suffix). */
export function normalizeMuseId(raw: string): string {
  const trimmed = raw.trim();
  const m = /^(ms_(?:m|s|ar|al|tr|se|e|d|tk)_)([0-9A-HJKMNP-TV-Z]{26})$/i.exec(trimmed);
  return m ? `${m[1]!.toLowerCase()}${m[2]!.toUpperCase()}` : trimmed;
}

export const namespaceForPlexType = (type: string | undefined) => PLEX_TYPE_NAMESPACE[type ?? ''] ?? type ?? 'unknown';

const LEGACY_AGENT: Record<string, string> = {
  imdb: 'imdb',
  themoviedb: 'tmdb',
  tmdb: 'tmdb',
  thetvdb: 'tvdb',
  tvdb: 'tvdb',
};

/** Parse one Plex guid string. Returns null for local://, none://, and unknown agents. */
export function parseGuid(guid: string, itemType?: string): Alias | null {
  const m = /^([a-z0-9.]+):\/\/([^?#]+)/i.exec(guid.trim());
  if (!m) return null;
  const scheme = m[1]!.toLowerCase();
  const rest = m[2]!;
  const ns = namespaceForPlexType(itemType);

  // Modern agent ids: imdb://tt.., tmdb://.., tvdb://.., mbid://.., muse://..
  if (scheme === 'imdb' || scheme === 'tmdb' || scheme === 'tvdb') return { provider: scheme, namespace: ns, value: rest };
  if (scheme === 'muse') {
    const parts = rest.split('/');
    if (parts.length >= 2 && parts[0] && parts[1]) {
      return { provider: 'muse', namespace: namespaceForPlexType(parts[0].toLowerCase()), value: normalizeMuseId(parts[1]) };
    }
    return { provider: 'muse', namespace: ns, value: normalizeMuseId(rest) };
  }
  if (scheme === 'mbid') {
    const mbNs = ns === 'artist' ? 'artist' : ns === 'track' ? 'recording' : ns === 'album' ? 'release' : ns;
    return { provider: 'musicbrainz', namespace: mbNs, value: rest.toLowerCase() };
  }
  // plex://movie/5d77..  plex://show/..  plex://episode/..
  if (scheme === 'plex') {
    const [kind, id] = rest.split('/');
    if (!kind || !id) return null;
    return { provider: 'plex', namespace: namespaceForPlexType(kind), value: id };
  }
  if (!scheme.startsWith('com.plexapp.agents.')) return null;
  const agent = scheme.slice('com.plexapp.agents.'.length);
  const [id, s, e] = rest.split('/');
  if (!id) return null;
  const withEpisode = (a: Alias): Alias => {
    const season = Number(s);
    const episode = Number(e);
    if (s !== undefined && Number.isInteger(season)) a.season = season;
    if (e !== undefined && Number.isInteger(episode)) a.episode = episode;
    return a;
  };

  if (agent === 'hama') {
    // anidb-1234, tvdb-81189, tvdb2-81189 (absolute/offset modes), tmdb-.., imdb-tt..
    const h = /^(anidb\d?|tvdb\d?|tmdb|tsdb|imdb)-(.+)$/i.exec(id);
    if (!h) return null;
    const src = h[1]!.toLowerCase().replace(/\d$/, '');
    const provider = src === 'tsdb' ? 'tmdb' : src;
    // HAMA ids always name the show (or movie), even on episode guids.
    const namespace = ns === 'movie' ? 'movie' : 'series';
    return withEpisode({ provider, namespace, value: h[2]! });
  }
  const provider = LEGACY_AGENT[agent];
  if (!provider) return null;
  // thetvdb://81189/1/2 is the series id plus season/episode, never the episode id.
  const namespace = provider === 'tvdb' && s !== undefined ? 'series' : ns;
  return withEpisode({ provider, namespace, value: id });
}

/** Aliases from a Plex metadata item: the `Guid` array (includeGuids=1) plus the primary `guid`. Deduplicated. */
export function parseGuids(item: { guid?: string; type?: string; Guid?: { id: string }[] }): Alias[] {
  const out: Alias[] = [];
  const seen = new Set<string>();
  const add = (a: Alias | null) => {
    if (!a) return;
    const key = `${a.provider}|${a.namespace}|${a.value}|${a.season ?? ''}|${a.episode ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(a);
  };
  for (const g of item.Guid ?? []) add(parseGuid(g.id, item.type));
  if (item.guid) add(parseGuid(item.guid, item.type));
  return out;
}

const JELLYFIN_TYPE_NAMESPACE: Record<string, string> = {
  Movie: 'movie',
  Series: 'series',
  Season: 'season',
  Episode: 'episode',
  MusicArtist: 'artist',
  MusicAlbum: 'album',
  Audio: 'track',
};

const JELLYFIN_PROVIDERS: Record<string, string> = { muse: 'muse', museid: 'muse', tmdb: 'tmdb', imdb: 'imdb', tvdb: 'tvdb', anidb: 'anidb' };

const JELLYFIN_MB_PROVIDERS: Record<string, { namespace: string; allowedTypes?: Set<string> }> = {
  musicbrainzartist: { namespace: 'artist', allowedTypes: new Set(['MusicArtist']) },
  musicbrainzalbumartist: { namespace: 'artist', allowedTypes: new Set(['MusicArtist']) },
  musicbrainzreleasegroup: { namespace: 'release_group', allowedTypes: new Set(['MusicAlbum']) },
  musicbrainzalbum: { namespace: 'release', allowedTypes: new Set(['MusicAlbum']) },
  musicbrainztrack: { namespace: 'recording', allowedTypes: new Set(['Audio']) },
  musicbrainzrecording: { namespace: 'recording', allowedTypes: new Set(['Audio']) },
};

/** Aliases from a Jellyfin/Emby `ProviderIds` map (keys are case-insensitive: Tmdb, Imdb, Tvdb, AniDB, MusicBrainz*). */
export function providerIdsToAliases(providerIds: Record<string, string | null | undefined> | undefined, itemType?: string): Alias[] {
  const namespace = JELLYFIN_TYPE_NAMESPACE[itemType ?? ''] ?? itemType?.toLowerCase() ?? 'unknown';
  const out: Alias[] = [];
  const seen = new Set<string>();
  const add = (a: Alias) => {
    const key = `${a.provider}|${a.namespace}|${a.value}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(a);
  };
  for (const [key, value] of Object.entries(providerIds ?? {})) {
    if (!value) continue;
    const low = key.toLowerCase();
    const provider = JELLYFIN_PROVIDERS[low];
    if (provider) {
      const rawVal = String(value).trim();
      if (!rawVal) continue;
      add({ provider, namespace, value: provider === 'muse' ? normalizeMuseId(rawVal) : rawVal });
      continue;
    }
    const mb = JELLYFIN_MB_PROVIDERS[low];
    if (mb && (!itemType || !mb.allowedTypes || mb.allowedTypes.has(itemType))) {
      add({ provider: 'musicbrainz', namespace: mb.namespace, value: String(value).toLowerCase() });
    }
  }
  return out;
}
