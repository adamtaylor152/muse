// Shared Mobile API v1 protocol contract (TypeScript + JSON Schema + golden fixtures)
// consumed by @muse/server, @muse/web, and native mobile clients.

export const MUSIC_PROTOCOL_VERSION = 1 as const;
export const MOBILE_URL_SCHEME = 'musemusic' as const;

export type MobilePlatform = 'ios' | 'ipados' | 'watchos' | 'android' | 'wearos';

export type MobileStreamProfile = 'original' | 'high' | 'medium' | 'low';
export type MobileAudioFormat = 'aac' | 'opus' | 'mp3' | 'flac';

export type MobileImageCdnConfig = {
  enabled: boolean;
  aggregatorUrl: string | null;
  webpSupported?: boolean;
};

export type ServerDiscoveryInfo = {
  protocolVersion: number;
  serverId: string;
  serverName: string;
  version: string;
  lanUrl: string;
  publicUrl: string | null;
  authRequired: boolean;
  authMethods: {
    local: boolean;
    plex: boolean;
    jellyfin: boolean;
    oidc: boolean;
  };
  imageCdn?: MobileImageCdnConfig;
};

export type MobileUserInfo = {
  id: string;
  username: string;
  email: string | null;
  roles: string[];
  avatar: string | null;
};

export type MobilePairingCreateResponse = {
  protocolVersion: number;
  code: string;
  expiresAt: string;
  qrUri: string;
  serverId: string;
  serverName: string;
  lanUrl: string;
  publicUrl: string | null;
  /** The server's own certificate, for an app to pin (also in the QR code as `pin`). */
  certificate?: ServerCertificatePin;
};

/** How an app recognises the server it paired with when it connects from outside: either value identifies the certificate. */
export type ServerCertificatePin = {
  /** SHA-256 of the certificate, lower-case hex. */
  sha256: string;
  /** SHA-256 of the certificate's public key (SubjectPublicKeyInfo), base64. */
  spkiSha256: string;
};

export type MobilePairingPayload = {
  code: string;
  lanUrl: string;
  publicUrl: string | null;
  serverName: string | null;
  serverId: string | null;
  /** SHA-256 of the server certificate's public key, base64url: trust only a connection that shows it. */
  pin?: string | null;
};

export type MobileAuthSessionResponse = {
  protocolVersion: number;
  deviceId: string;
  clientDeviceId: string;
  deviceName: string;
  platform: MobilePlatform;
  accessToken: string;
  accessExpiresAt: string;
  refreshToken: string;
  refreshExpiresAt: string;
  server: ServerDiscoveryInfo;
  user: MobileUserInfo | null;
};

export type MobileDeviceSummary = {
  id: string;
  clientDeviceId: string;
  deviceName: string;
  platform: MobilePlatform;
  appVersion: string | null;
  lastSeenAt: string;
  createdAt: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
  revokedAt: string | null;
  isCurrent: boolean;
};

export type SyncEntityType =
  | 'track'
  | 'album'
  | 'artist'
  | 'playlist'
  | 'like'
  | 'radio'
  | 'lyric_offset';

export type SyncAudioAnalysisDto = {
  trackLufs: number | null;
  trackPeakDb: number | null;
  trackGainDb: number | null;
  albumLufs: number | null;
  albumGainDb: number | null;
  albumPeakDb: number | null;
  loudnessRange: number | null;
  bpm: number | null;
  musicalKey: string | null;
  introEndSec: number | null;
  outroStartSec: number | null;
  durationSec: number | null;
  waveformPeaks: number[] | null;
  analyzedAt: string;
};

export type SyncTrackDto = {
  fileId: string;
  workId: string;
  unitId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  artistMbid: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  year: number | null;
  discNumber: number | null;
  trackNumber: number | null;
  coverUrl: string | null;
  durationMs: number | null;
  sizeBytes: number;
  audioFormat: string | null;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  bitrateKbps: number | null;
  lossless: boolean;
  hiRes: boolean;
  genres: string[];
  addedAt: string | null;
  updatedAt: string;
  streamPath: string;
  analysis: SyncAudioAnalysisDto | null;
};

export type SyncAlbumDto = {
  workId: string;
  mbid: string | null;
  artistMbid: string | null;
  title: string;
  artistName: string;
  year: number | null;
  coverUrl: string | null;
  trackCount: number;
  genres: string[];
  addedAt: string | null;
  updatedAt: string;
};

export type SyncArtistDto = {
  workId: string;
  mbid: string | null;
  name: string;
  coverUrl: string | null;
  albumCount: number;
  genres: string[];
  addedAt: string | null;
  updatedAt: string;
};

export type SyncPlaylistTrackDto = {
  id: string;
  position: number;
  fileId: string | null;
  workId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  coverUrl: string | null;
  durationMs: number | null;
  addedAt: string;
};

export type SyncPlaylistDto = {
  id: string;
  title: string;
  description: string | null;
  coverUrl: string | null;
  pinned: boolean;
  folderName: string | null;
  collaborative: boolean;
  isShared: boolean;
  trackCount: number;
  tracks: SyncPlaylistTrackDto[];
  updatedAt: string;
};

export type SyncLikeDto = {
  kind: 'track' | 'album' | 'artist' | 'playlist';
  targetId: string;
  rating: number | null;
  title: string;
  artistName: string | null;
  albumTitle: string | null;
  coverUrl: string | null;
  fileId: string | null;
  workId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  durationMs: number | null;
  createdAt: string;
  updatedAt: string;
};

export type SyncRadioStationDto = {
  id: string;
  stationUuid: string | null;
  name: string;
  streamUrl: string;
  proxyUrl: string;
  homepage: string | null;
  favicon: string | null;
  country: string | null;
  language: string | null;
  tags: string[];
  codec: string | null;
  bitrate: number | null;
  createdAt: string;
  updatedAt: string;
};

export type SyncLyricOffsetDto = {
  fileId: string;
  offsetMs: number;
  updatedAt: string;
};

export type SyncTombstoneDto = {
  seq: number;
  entityType: SyncEntityType;
  entityId: string;
  deletedAt: string;
};

export type MusicDeltaSyncResponse = {
  protocolVersion: number;
  serverId: string;
  mode: 'full' | 'delta';
  cursor: string | null;
  nextCursor: string;
  hasMore: boolean;
  syncedAt: string;
  tracks: SyncTrackDto[];
  albums: SyncAlbumDto[];
  artists: SyncArtistDto[];
  playlists: SyncPlaylistDto[];
  likes: SyncLikeDto[];
  radioStations: SyncRadioStationDto[];
  lyricOffsets: SyncLyricOffsetDto[];
  tombstones: SyncTombstoneDto[];
};

export type BatchOfflineManifestItemRequest = {
  kind: 'liked' | 'playlist' | 'album';
  id?: string;
  mbid?: string;
};

export type BatchOfflineManifestRequest = {
  items: BatchOfflineManifestItemRequest[];
  profile?: MobileStreamProfile;
  format?: MobileAudioFormat;
};

export type OfflineTrackAssetDto = {
  fileId: string;
  workId: string;
  title: string;
  artist: string;
  album: string | null;
  coverUrl: string | null;
  durationMs: number | null;
  sizeBytes: number;
  etag: string;
  audioFormat: string | null;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  bitrateKbps: number | null;
  streamUrl: string;
  audioMetaUrl: string;
  lyricsUrl: string;
};

export type BatchOfflineManifestBundleDto = {
  bundleKey: string;
  kind: 'liked' | 'playlist' | 'album';
  title: string;
  subtitle: string;
  coverUrl: string | null;
  totalTracks: number;
  totalBytesEstimate: number;
  fileIds: string[];
};

export type BatchOfflineManifestResponse = {
  protocolVersion: number;
  profile: MobileStreamProfile;
  format: MobileAudioFormat | null;
  bundles: BatchOfflineManifestBundleDto[];
  missingBundles: Array<{ kind: 'liked' | 'playlist' | 'album'; id?: string; mbid?: string; reason: string }>;
  uniqueTracks: OfflineTrackAssetDto[];
  totalUniqueTracks: number;
  totalUniqueBytesEstimate: number;
};

export type AutomotiveNodeKind =
  | 'root'
  | 'tab'
  | 'folder'
  | 'playlist'
  | 'album'
  | 'artist'
  | 'track'
  | 'radio';

export type AutomotiveBrowseNode = {
  id: string;
  kind: AutomotiveNodeKind;
  title: string;
  subtitle: string | null;
  artworkUrl: string | null;
  playable: boolean;
  browsable: boolean;
  fileId?: string | null;
  streamUrl?: string | null;
  durationMs?: number | null;
  trackCount?: number | null;
  badge?: string | null;
};

export type AutomotiveTreeResponse = {
  protocolVersion: number;
  parentId: string;
  title: string;
  nodes: AutomotiveBrowseNode[];
};

export type AutomotiveSearchResponse = {
  protocolVersion: number;
  query: string;
  nodes: AutomotiveBrowseNode[];
};

export type DailyMixTrackDto = {
  key: string;
  fileId: string;
  workId: string;
  title: string;
  artist: string;
  album: string;
  coverUrl: string | null;
  durationMs: number | null;
  year: number | null;
};

export type DailyMixDto = {
  id: string;
  title: string;
  subtitle: string;
  reason: string;
  accent: string;
  covers: string[];
  tracks: DailyMixTrackDto[];
};

export type DailyMixesResponse = {
  mixes: DailyMixDto[];
};

export type DailyMixSaveResponse = {
  ok: boolean;
  playlistId: string;
  title: string;
  trackCount: number;
};

export type SmartHomePresetSourceKind = 'resume' | 'daily_mix' | 'playlist';

export type SmartHomePresetDto = {
  id: string;
  name: string;
  playerIds: string[];
  volume: number | null;
  sourceKind: SmartHomePresetSourceKind;
  sourceId: string | null;
  webhookToken: string;
  createdAt: string;
};

export type SmartHomePresetsResponse = {
  presets: SmartHomePresetDto[];
};

export type SmartHomePresetRunResponse = {
  ok: boolean;
  preset: string;
  groupedPlayers?: number;
  appliedVolume?: number | null;
  sourceKind?: string;
};
