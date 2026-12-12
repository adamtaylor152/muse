// Shared types and PlayerProvider contract for Muse multi-room hardware & Connect players.

export type PlayerProtocol =
  | 'connect'
  | 'sonos'
  | 'cast'
  | 'dlna'
  | 'jukebox'
  | 'airplay'
  | 'sendspin'
  | 'snapcast'
  | 'squeezelite'
  | 'wiim'
  | 'heos'
  | 'bluos'
  | 'musiccast'
  | 'mpd'
  | 'homeassistant';

export type PlayerCapability =
  | 'play'
  | 'pause'
  | 'stop'
  | 'seek'
  | 'volume'
  | 'mute'
  | 'queue'
  | 'group'
  | 'announce';

export type PlaybackState = 'idle' | 'playing' | 'paused' | 'buffering' | 'unavailable';

export type QueueTrack = {
  key: string;
  fileId?: string | null;
  title: string;
  artist: string;
  album?: string | null;
  coverUrl?: string | null;
  durationMs?: number | null;
  audioFormat?: string | null;
  bitDepth?: number | null;
  sampleRateKhz?: number | null;
  bitrateKbps?: number | null;
  streamUrl?: string | null;
};

export type DiscoveredEndpoint = {
  protocol: PlayerProtocol;
  endpointId: string;
  name: string;
  host: string;
  port: number;
  mac?: string | null;
  udn?: string | null;
  model?: string | null;
  manufacturer?: string | null;
  capabilities: PlayerCapability[];
  /** Protocol-specific control URLs or metadata (e.g., UPnP AVTransport URL, Sonos RINCON UDN, Cast appId). */
  metadata?: Record<string, string>;
  /** Group state if reported natively by the protocol (e.g., Sonos ZoneGroupTopology). */
  groupId?: string | null;
  groupCoordinatorId?: string | null;
  groupMemberIds?: string[];
  /** Live volume/mute state reported directly by the device/bridge during discovery (if known). */
  reportedVolume?: number | null;
  reportedMuted?: boolean | null;
  staticConfigId?: string | null;
  lastSeenAt: string;
};

export type MergedPlayer = {
  id: string;
  name: string;
  primaryProtocol: PlayerProtocol;
  protocols: PlayerProtocol[];
  endpoints: DiscoveredEndpoint[];
  capabilities: PlayerCapability[];
  host: string;
  model?: string | null;
  manufacturer?: string | null;
  state: PlaybackState;
  volume: number; // 0..1
  muted: boolean;
  currentTrack: QueueTrack | null;
  positionSec: number;
  durationSec: number;
  queue: QueueTrack[];
  queueIndex: number;
  groupId?: string | null;
  groupCoordinatorId?: string | null;
  groupMemberIds?: string[];
  online: boolean;
  isStatic?: boolean;
  lastSeenAt: string;
};

export type PlayStreamRequest = {
  streamUrl: string;
  contentType: string;
  track: QueueTrack;
  startSec?: number;
  volume?: number;
};

export type AnnounceRequest = {
  streamUrl?: string;
  contentType?: string;
  text?: string;
  title?: string;
  volume?: number;
  durationSec?: number;
};

export interface PlayerProvider {
  readonly protocol: PlayerProtocol;
  readonly label: string;
  discover(timeoutMs?: number): Promise<DiscoveredEndpoint[]>;
  playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<{ positionSec?: number } | void>;
  announce?(ep: DiscoveredEndpoint, req: AnnounceRequest): Promise<void>;
  /** Optional check indicating whether this endpoint supports native provider announcements for `req`. */
  supportsNativeAnnounce?(ep: DiscoveredEndpoint, req: AnnounceRequest): boolean;
  pause(ep: DiscoveredEndpoint): Promise<void>;
  resume?(ep: DiscoveredEndpoint): Promise<void>;
  stop(ep: DiscoveredEndpoint): Promise<void>;
  seek?(ep: DiscoveredEndpoint, sec: number): Promise<void>;
  setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void>;
  setMute?(ep: DiscoveredEndpoint, muted: boolean): Promise<void>;
  joinGroup?(ep: DiscoveredEndpoint, coordinator: DiscoveredEndpoint): Promise<void>;
  leaveGroup?(ep: DiscoveredEndpoint): Promise<void>;
  probeEndpoint?(host: string, port?: number, name?: string): Promise<DiscoveredEndpoint | null>;
}
