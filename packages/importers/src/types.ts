/** Normalized, source-agnostic description of what an old app holds. The server applies it; this package never touches a database. */

export type SourceApp = 'sonarr' | 'radarr' | 'lidarr' | 'overseerr' | 'seerr';
export type WorkKind = 'movie' | 'series' | 'artist' | 'album';

export type PlanAlias = {
  provider: string; // tvdb | tmdb | imdb | tvmaze | musicbrainz
  namespace: string; // series | movie | tv | artist | release_group
  value: string;
  status?: 'current' | 'redirected';
  redirectTo?: string;
};

export type PlanUnit = { season: number; episode?: number; monitored: boolean; hasFile?: boolean };
export type PlanFile = { path: string; size: number; quality?: string; releaseGroup?: string; sceneName?: string; /** When the old app got the file; becomes file.imported_at so growth stats keep their history. */ addedAt?: string };

export type PlanWork = {
  kind: WorkKind;
  title: string;
  year?: number;
  monitored: boolean;
  path?: string;
  rootFolder?: string;
  qualityProfileSourceId?: number;
  metadataProfileSourceId?: number;
  /** Lidarr albums: an alias of the owning artist work. */
  parent?: PlanAlias;
  aliases: PlanAlias[];
  units?: PlanUnit[];
  files?: PlanFile[];
  tags?: string[];
  addedAt?: string;
  posterPath?: string;
  backdropPath?: string;
  overview?: string;
  rating?: number;
  certification?: string;
  scores?: { imdb?: number; rottenTomatoes?: number; metacritic?: number };
  genres?: string[];
};

/** A setting the source app refused to reveal. */
export type Masked = { masked: true };

export type PlanIndexer = {
  sourceId: number;
  name: string;
  implementation: string;
  protocol?: string;
  enabled: boolean;
  priority?: number;
  settings: Record<string, unknown>;
  tags: string[];
};
export type PlanClient = PlanIndexer;

export type PlanProfile = { sourceId: number; name: string; raw: unknown };

export type PlanCollection = {
  title: string;
  monitored: boolean;
  aliases: PlanAlias[];
  rootFolder?: string;
  qualityProfileSourceId?: number;
  movies: PlanAlias[][];
};

export type Role =
  | 'admin'
  | 'manage_settings'
  | 'manage_users'
  | 'manage_requests'
  | 'manage_issues'
  | 'request'
  | 'request_movie'
  | 'request_tv'
  | 'request_4k'
  | 'request_4k_movie'
  | 'request_4k_tv'
  | 'auto_approve'
  | 'auto_approve_movie'
  | 'auto_approve_tv'
  | 'auto_approve_4k'
  | 'auto_approve_4k_movie'
  | 'auto_approve_4k_tv'
  | 'request_advanced'
  | 'request_view'
  | 'create_issues'
  | 'view_issues'
  | 'manage_blocklist'
  | 'view_blocklist';

export type PlanUser = {
  sourceId: number;
  displayName: string;
  email?: string;
  username?: string;
  plexId?: number;
  plexUsername?: string;
  jellyfinUserId?: string;
  roles: Role[];
  permissions: number;
  createdAt?: string;
};

export type RequestStatus = 'pending' | 'approved' | 'declined' | 'failed' | 'available';

export type PlanRequest = {
  sourceId: number;
  kind: 'movie' | 'series';
  aliases: PlanAlias[];
  status: RequestStatus;
  is4k: boolean;
  seasons?: number[];
  requestedBy?: number;
  createdAt?: string;
};

export type PlanIssue = {
  sourceId: number;
  kind: 'movie' | 'series';
  aliases: PlanAlias[];
  type: 'video' | 'audio' | 'subtitles' | 'other';
  status: 'open' | 'resolved';
  season?: number;
  episode?: number;
  createdBy?: number;
  createdAt?: string;
  comments: { user?: number; message: string; createdAt?: string }[];
};

export type PlanWatchItem = { user: number; kind: 'movie' | 'series'; title?: string; aliases: PlanAlias[] };

export type PlanPathMapping = { host: string; remotePath: string; localPath: string };

export type ImportPlan = {
  source: { app: SourceApp; version: string; url?: string };
  works: PlanWork[];
  rootFolders: { path: string; freeSpace?: number }[];
  indexers: PlanIndexer[];
  downloadClients: PlanClient[];
  remotePathMappings?: PlanPathMapping[];
  qualityProfiles: PlanProfile[];
  customFormats: PlanProfile[];
  metadataProfiles?: PlanProfile[];
  collections?: PlanCollection[];
  tags: { sourceId: number; label: string }[];
  /** Each entry is one excluded title, given by all the aliases known for it. */
  exclusions: PlanAlias[][];
  users: PlanUser[];
  requests: PlanRequest[];
  issues: PlanIssue[];
  watchlist?: PlanWatchItem[];
  warnings: string[];
};

export function emptyPlan(source: ImportPlan['source']): ImportPlan {
  return {
    source,
    works: [],
    rootFolders: [],
    indexers: [],
    downloadClients: [],
    qualityProfiles: [],
    customFormats: [],
    tags: [],
    exclusions: [],
    users: [],
    requests: [],
    issues: [],
    warnings: [],
  };
}
