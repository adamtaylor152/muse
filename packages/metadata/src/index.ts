export { HttpError, isTmdbNotFoundError, parseCooldownUntilMs, type Fetch } from './http.ts';
export { Tvdb, tvdbChangeEvents, type TvdbEntityUpdate } from './tvdb.ts';
export { Tmdb, detectRedirect, exportDeletionCandidates } from './tmdb.ts';
export { Tvmaze } from './tvmaze.ts';
export {
  MusicBrainz,
  detectMbRedirect,
  type MbEntity,
  type MbArtist,
  type MbAlbum,
  type MbEdition,
  type MbMedium,
  type MbTrack,
  type MbRecording,
  type MbRecordingRelease,
  type MbCredit,
  type MbRelation,
  type MbTag,
  type MbRating,
  type MbSeries,
  type MbSeriesItem,
} from './musicbrainz.ts';
export {
  ListenBrainz,
  type LbRange,
  type LbReleaseGroupStat,
  type LbArtistStat,
  type LbFreshRelease,
  type LbSimilarArtist,
  type LbPlaylistSummary,
  type LbPlaylistTrack,
  type LbPlaylist,
  type LbTopRecording,
  type LbSubmitListen,
} from './listenbrainz.ts';
export { LrcLib, type LyricsResult } from './lrclib.ts';
export { lookupTrackPreview, type TrackPreview } from './music-preview.ts';
export { AcoustId, type AcoustIdMatch, type AcoustIdRecording } from './acoustid.ts';
export { Wikidata, parseWikidataIds, wikidataIdsQuery, type WikidataIds, type WikidataLookup, type WikidataEntity } from './wikidata.ts';
export {
  parseAnimeOfflineDatabase,
  animeIds,
  episodeOrderings,
  findByOrdering,
  type AnimeIds,
  type AnimeIndex,
  type UnitNumbering,
  type SeasonEpisode,
  type Ordering,
  type TvdbEpisodeLike,
} from './anime.ts';

/** Normalised upstream change, consumed by the feed's quarantine (pending_change). */
export type ChangeEvent =
  | { kind: 'updated'; provider: string; namespace: string; value: string; at: number }
  | { kind: 'deleted'; provider: string; namespace: string; value: string; at: number }
  | { kind: 'redirected'; provider: string; namespace: string; value: string; redirectTo: string; at: number }
  /** Upstream found two records for one title; clients fold the duplicate into the canonical one. */
  | { kind: 'merged'; provider: string; namespace: string; value: string; redirectTo: string; at: number }
  /** A series' episode numbering changed (a season was added or removed in some ordering): re-sync its episodes. */
  | { kind: 'reordered'; provider: string; namespace: string; value: string; at: number };
