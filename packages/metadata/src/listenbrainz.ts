import { requestJson, type Fetch } from './http.ts';

// ListenBrainz (MetaBrainz Foundation) — open music charts, fresh releases, similar artists, and user playlists/stats.
// Public endpoints require no API key; user endpoints take a public ListenBrainz username (and optional user token).

export type LbRange = 'week' | 'month' | 'year' | 'all_time';

export type LbReleaseGroupStat = {
  releaseGroupMbid: string;
  title: string;
  artistName: string;
  artistMbid: string | null;
  listenCount: number;
  caaId?: number | null;
  caaReleaseMbid?: string | null;
};

export type LbArtistStat = {
  artistMbid: string;
  name: string;
  listenCount: number;
};

export type LbFreshRelease = {
  releaseGroupMbid: string;
  releaseMbid: string | null;
  title: string;
  artistName: string;
  artistMbid: string | null;
  releaseDate: string | null;
  primaryType: string | null;
  secondaryTypes: string[];
  caaId?: number | null;
  caaReleaseMbid?: string | null;
};

export type LbSimilarArtist = {
  artistMbid: string;
  name: string;
  score: number;
  type?: string | null;
};

export type LbPlaylistSummary = {
  mbid: string;
  title: string;
  description: string;
  creator: string;
  date: string | null;
  sourcePatch: string | null;
};

export type LbPlaylistTrack = {
  title: string;
  artistName: string;
  albumTitle: string | null;
  recordingMbid: string | null;
  releaseMbid: string | null;
  releaseGroupMbid: string | null;
  artistMbid: string | null;
  caaId?: number | null;
  caaReleaseMbid?: string | null;
};

export type LbPlaylist = LbPlaylistSummary & {
  tracks: LbPlaylistTrack[];
};

export type LbTopRecording = {
  recordingMbid: string;
  title: string;
  artistName: string | null;
  releaseName: string | null;
  releaseMbid: string | null;
  releaseGroupMbid: string | null;
  lengthMs: number | null;
  caaId?: number | null;
  caaReleaseMbid?: string | null;
  listenCount: number;
  userCount: number;
};

export type LbSubmitListen = {
  listenedAt: number;
  artistName: string;
  trackName: string;
  releaseName?: string | null;
  recordingMbid?: string | null;
  durationMs?: number | null;
};

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const mbidFrom = (s?: string | null) => (s ? UUID_RE.exec(s)?.[0]?.toLowerCase() ?? null : null);
const stripHtml = (s?: string | null) => (s ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

const SIMILAR_ALGO = 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30';

export class ListenBrainz {
  #fetch: Fetch;
  #base: string;
  #labsBase: string;
  #userAgent: string;

  constructor(opts: { userAgent?: string; fetch?: Fetch; baseUrl?: string; labsBaseUrl?: string } = {}) {
    this.#fetch = opts.fetch ?? fetch;
    this.#base = (opts.baseUrl ?? 'https://api.listenbrainz.org/1').replace(/\/+$/, '');
    this.#labsBase = (opts.labsBaseUrl ?? 'https://labs.api.listenbrainz.org').replace(/\/+$/, '');
    this.#userAgent = opts.userAgent ?? 'MUSE/0.1 ( https://github.com/muse-media )';
  }

  #get<T>(url: string, token?: string): Promise<T> {
    const headers: Record<string, string> = { 'user-agent': this.#userAgent };
    if (token) headers.authorization = `Token ${token}`;
    return requestJson<T>(this.#fetch, url, { headers });
  }

  /** Sitewide top albums (release groups) across ListenBrainz. */
  async sitewideReleaseGroups(range: LbRange = 'week', count = 25): Promise<LbReleaseGroupStat[]> {
    type Raw = {
      payload?: {
        release_groups?: {
          release_group_mbid?: string;
          release_group_name?: string;
          artist_name?: string;
          artist_mbids?: string[];
          listen_count?: number;
          caa_id?: number | null;
          caa_release_mbid?: string | null;
        }[];
      };
    };
    const res = await this.#get<Raw>(`${this.#base}/stats/sitewide/release-groups?range=${range}&count=${count}`);
    return (res.payload?.release_groups ?? [])
      .filter((r) => r.release_group_mbid && r.release_group_name)
      .map((r) => ({
        releaseGroupMbid: r.release_group_mbid!,
        title: r.release_group_name!,
        artistName: r.artist_name ?? 'Unknown artist',
        artistMbid: r.artist_mbids?.[0] ?? null,
        listenCount: r.listen_count ?? 0,
        caaId: r.caa_id ?? null,
        caaReleaseMbid: r.caa_release_mbid ?? null,
      }));
  }

  /** Sitewide top artists across ListenBrainz. */
  async sitewideArtists(range: LbRange = 'week', count = 25): Promise<LbArtistStat[]> {
    type Raw = { payload?: { artists?: { artist_mbid?: string; artist_name?: string; listen_count?: number }[] } };
    const res = await this.#get<Raw>(`${this.#base}/stats/sitewide/artists?range=${range}&count=${count}`);
    return (res.payload?.artists ?? [])
      .filter((a) => a.artist_mbid && a.artist_name)
      .map((a) => ({
        artistMbid: a.artist_mbid!,
        name: a.artist_name!,
        listenCount: a.listen_count ?? 0,
      }));
  }

  /** Fresh & upcoming album releases from ListenBrainz Explore. */
  async freshReleases(opts: { days?: number; future?: boolean; sort?: 'release_date' | 'artist_credit_name' | 'release_name' } = {}): Promise<LbFreshRelease[]> {
    type Raw = {
      payload?: {
        releases?: {
          release_group_mbid?: string;
          release_mbid?: string;
          release_name?: string;
          artist_credit_name?: string;
          artist_mbids?: string[];
          release_date?: string;
          release_group_primary_type?: string | null;
          release_group_secondary_type?: string | null;
          caa_id?: number | null;
          caa_release_mbid?: string | null;
        }[];
      };
    };
    const qs = new URLSearchParams({
      days: String(opts.days ?? 30),
      future: String(opts.future ?? true),
      sort: opts.sort ?? 'release_date',
    });
    const res = await this.#get<Raw>(`${this.#base}/explore/fresh-releases/?${qs}`);
    const seen = new Set<string>();
    const out: LbFreshRelease[] = [];
    for (const r of res.payload?.releases ?? []) {
      if (!r.release_group_mbid || !r.release_name || seen.has(r.release_group_mbid)) continue;
      seen.add(r.release_group_mbid);
      out.push({
        releaseGroupMbid: r.release_group_mbid,
        releaseMbid: r.release_mbid ?? null,
        title: r.release_name,
        artistName: r.artist_credit_name ?? 'Unknown artist',
        artistMbid: r.artist_mbids?.[0] ?? null,
        releaseDate: r.release_date ?? null,
        primaryType: r.release_group_primary_type ?? null,
        secondaryTypes: r.release_group_secondary_type ? [r.release_group_secondary_type] : [],
        caaId: r.caa_id ?? null,
        caaReleaseMbid: r.caa_release_mbid ?? null,
      });
    }
    return out;
  }

  /** Similar artists by listening-session co-occurrence (ListenBrainz Labs). */
  async similarArtists(artistMbid: string, limit = 16): Promise<LbSimilarArtist[]> {
    type Raw = { artist_mbid?: string; name?: string; score?: number; type?: string | null }[];
    const qs = new URLSearchParams({ artist_mbids: artistMbid, algorithm: SIMILAR_ALGO });
    const rows = await this.#get<Raw>(`${this.#labsBase}/similar-artists/json?${qs}`);
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => r.artist_mbid && r.name && r.artist_mbid.toLowerCase() !== artistMbid.toLowerCase())
      .slice(0, limit)
      .map((r) => ({ artistMbid: r.artist_mbid!, name: r.name!, score: r.score ?? 0, type: r.type ?? null }));
  }

  /** Most popular release groups for an artist (useful for flagship cover art and ranking). */
  async artistTopReleaseGroups(artistMbid: string): Promise<{ releaseGroupMbid: string; totalListenCount: number }[]> {
    type Raw = { release_group_mbid?: string; total_listen_count?: number }[];
    const rows = await this.#get<Raw>(`${this.#base}/popularity/top-release-groups-for-artist/${encodeURIComponent(artistMbid)}`);
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => r.release_group_mbid)
      .map((r) => ({ releaseGroupMbid: r.release_group_mbid!, totalListenCount: r.total_listen_count ?? 0 }))
      .sort((a, b) => b.totalListenCount - a.totalListenCount);
  }

  /** Most popular individual recordings (songs) for an artist. */
  async artistTopRecordings(artistMbid: string, limit = 12): Promise<LbTopRecording[]> {
    type Raw = {
      recording_mbid?: string;
      recording_name?: string;
      release_mbid?: string | null;
      release_name?: string | null;
      release_group_mbid?: string | null;
      artist_name?: string | null;
      length?: number | null;
      caa_id?: number | null;
      caa_release_mbid?: string | null;
      total_listen_count?: number;
      total_user_count?: number;
    }[];
    const rows = await this.#get<Raw>(`${this.#base}/popularity/top-recordings-for-artist/${encodeURIComponent(artistMbid)}`);
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => r.recording_mbid && r.recording_name)
      .sort((a, b) => (b.total_listen_count ?? 0) - (a.total_listen_count ?? 0))
      .slice(0, limit)
      .map((r) => ({
        recordingMbid: r.recording_mbid!,
        title: r.recording_name!,
        artistName: r.artist_name ?? null,
        releaseName: r.release_name ?? null,
        releaseMbid: r.release_mbid ?? null,
        releaseGroupMbid: r.release_group_mbid ?? null,
        lengthMs: r.length ?? null,
        caaId: r.caa_id ?? null,
        caaReleaseMbid: r.caa_release_mbid ?? null,
        listenCount: r.total_listen_count ?? 0,
        userCount: r.total_user_count ?? 0,
      }));
  }

  /** Submit finished track listens (scrobbles) to a user's ListenBrainz account (requires user token). */
  async submitListens(token: string, listens: LbSubmitListen[]): Promise<number> {
    if (!token.trim() || !listens.length) return 0;
    const payload = listens.slice(0, 1000).map((l) => ({
      listened_at: Math.floor(l.listenedAt),
      track_metadata: {
        artist_name: l.artistName,
        track_name: l.trackName,
        ...(l.releaseName ? { release_name: l.releaseName } : {}),
        additional_info: {
          submission_client: 'MUSE',
          ...(l.recordingMbid ? { recording_mbid: l.recordingMbid } : {}),
          ...(l.durationMs && l.durationMs > 0 ? { duration_ms: Math.round(l.durationMs) } : {}),
        },
      },
    }));
    const res = await this.#fetch(`${this.#base}/submit-listens`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': this.#userAgent,
        authorization: `Token ${token.trim()}`,
      },
      body: JSON.stringify({ listen_type: payload.length === 1 ? 'single' : 'import', payload }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`ListenBrainz scrobble failed (${res.status})`);
    return payload.length;
  }

  /** Check whether a ListenBrainz username exists and get their listen count. */
  async userListenCount(username: string): Promise<number> {
    const res = await this.#get<{ payload?: { count?: number } }>(`${this.#base}/user/${encodeURIComponent(username)}/listen-count`);
    return res.payload?.count ?? 0;
  }

  /** A user's top release groups on ListenBrainz. */
  async userTopReleaseGroups(username: string, range: LbRange = 'all_time', count = 30): Promise<LbReleaseGroupStat[]> {
    type Raw = {
      payload?: {
        release_groups?: {
          release_group_mbid?: string;
          release_group_name?: string;
          artist_name?: string;
          artist_mbids?: string[];
          listen_count?: number;
          caa_id?: number | null;
          caa_release_mbid?: string | null;
        }[];
      };
    };
    const res = await this.#get<Raw>(`${this.#base}/stats/user/${encodeURIComponent(username)}/release-groups?range=${range}&count=${count}`);
    return (res.payload?.release_groups ?? [])
      .filter((r) => r.release_group_mbid && r.release_group_name)
      .map((r) => ({
        releaseGroupMbid: r.release_group_mbid!,
        title: r.release_group_name!,
        artistName: r.artist_name ?? 'Unknown artist',
        artistMbid: r.artist_mbids?.[0] ?? null,
        listenCount: r.listen_count ?? 0,
        caaId: r.caa_id ?? null,
        caaReleaseMbid: r.caa_release_mbid ?? null,
      }));
  }

  /** A user's top artists on ListenBrainz. */
  async userTopArtists(username: string, range: LbRange = 'all_time', count = 30): Promise<LbArtistStat[]> {
    type Raw = { payload?: { artists?: { artist_mbid?: string; artist_name?: string; listen_count?: number }[] } };
    const res = await this.#get<Raw>(`${this.#base}/stats/user/${encodeURIComponent(username)}/artists?range=${range}&count=${count}`);
    return (res.payload?.artists ?? [])
      .filter((a) => a.artist_mbid && a.artist_name)
      .map((a) => ({ artistMbid: a.artist_mbid!, name: a.artist_name!, listenCount: a.listen_count ?? 0 }));
  }

  /** A user's ListenBrainz playlists (both own and ListenBrainz-generated Weekly Exploration / Weekly Jams). */
  async userPlaylists(username: string, opts: { token?: string; createdFor?: boolean; count?: number } = {}): Promise<LbPlaylistSummary[]> {
    type RawItem = {
      playlist?: {
        identifier?: string;
        title?: string;
        annotation?: string;
        creator?: string;
        date?: string;
        extension?: { 'https://musicbrainz.org/doc/jspf#playlist'?: { additional_metadata?: { algorithm_metadata?: { source_patch?: string } } } };
      };
    };
    const suffix = opts.createdFor ? '/playlists/createdfor' : '/playlists';
    const res = await this.#get<{ playlists?: RawItem[] }>(`${this.#base}/user/${encodeURIComponent(username)}${suffix}?count=${opts.count ?? 25}`, opts.token);
    return (res.playlists ?? [])
      .map((item) => item.playlist)
      .filter((p): p is NonNullable<RawItem['playlist']> => Boolean(p?.identifier && p?.title))
      .map((p) => ({
        mbid: mbidFrom(p.identifier) ?? p.identifier!,
        title: p.title!,
        description: stripHtml(p.annotation),
        creator: p.creator ?? username,
        date: p.date ?? null,
        sourcePatch: p.extension?.['https://musicbrainz.org/doc/jspf#playlist']?.additional_metadata?.algorithm_metadata?.source_patch ?? null,
      }));
  }

  /** A full ListenBrainz playlist (JSPF) with track MBIDs and release/artist metadata. */
  async playlist(mbid: string, opts: { token?: string } = {}): Promise<LbPlaylist> {
    type RawTrack = {
      title?: string;
      creator?: string;
      album?: string;
      identifier?: string | string[];
      extension?: {
        'https://musicbrainz.org/doc/jspf#track'?: {
          release_identifier?: string;
          artist_identifiers?: string[];
          additional_metadata?: {
            caa_id?: number | null;
            caa_release_mbid?: string | null;
            artists?: { artist_mbid?: string; artist_credit_name?: string }[];
            release_group_mbid?: string;
          };
        };
      };
    };
    type Raw = {
      playlist?: {
        identifier?: string;
        title?: string;
        annotation?: string;
        creator?: string;
        date?: string;
        extension?: { 'https://musicbrainz.org/doc/jspf#playlist'?: { additional_metadata?: { algorithm_metadata?: { source_patch?: string } } } };
        track?: RawTrack[];
      };
    };
    const res = await this.#get<Raw>(`${this.#base}/playlist/${encodeURIComponent(mbid)}`, opts.token);
    const p = res.playlist;
    const tracks: LbPlaylistTrack[] = (p?.track ?? []).map((t) => {
      const ext = t.extension?.['https://musicbrainz.org/doc/jspf#track'];
      const add = ext?.additional_metadata;
      const firstId = Array.isArray(t.identifier) ? t.identifier[0] : t.identifier;
      return {
        title: t.title ?? 'Untitled',
        artistName: t.creator ?? add?.artists?.[0]?.artist_credit_name ?? 'Unknown artist',
        albumTitle: t.album ?? null,
        recordingMbid: mbidFrom(firstId),
        releaseMbid: mbidFrom(ext?.release_identifier) ?? mbidFrom(add?.caa_release_mbid),
        releaseGroupMbid: mbidFrom(add?.release_group_mbid),
        artistMbid: mbidFrom(ext?.artist_identifiers?.[0]) ?? mbidFrom(add?.artists?.[0]?.artist_mbid),
        caaId: add?.caa_id ?? null,
        caaReleaseMbid: add?.caa_release_mbid ?? null,
      };
    });
    return {
      mbid: mbidFrom(p?.identifier) ?? mbid,
      title: p?.title ?? 'ListenBrainz playlist',
      description: stripHtml(p?.annotation),
      creator: p?.creator ?? 'ListenBrainz',
      date: p?.date ?? null,
      sourcePatch: p?.extension?.['https://musicbrainz.org/doc/jspf#playlist']?.additional_metadata?.algorithm_metadata?.source_patch ?? null,
      tracks,
    };
  }
}
