// Optional bridge exposed by Muse 360 Desktop (Electron preload). Undefined in browser/Docker sessions.

export type DesktopMusicRepeatMode = 'off' | 'all' | 'one';

export type DesktopMusicState = {
  active: boolean;
  playing: boolean;
  loading: boolean;
  title: string;
  artist: string;
  album: string | null;
  coverUrl: string | null;
  accentRgb: string;
  currentTimeSec: number;
  durationSec: number;
  progress: number;
  liked: boolean;
  hasPrev: boolean;
  hasNext: boolean;
  shuffle: boolean;
  repeat: DesktopMusicRepeatMode;
  volume: number;
  muted: boolean;
  qualityLabel: string;
  queuePosition: string | null;
  isLiveRadio?: boolean;
  artistMbid?: string | null;
  albumMbid?: string | null;
  mbid?: string | null;
};

export type DesktopMusicCommand =
  | { action: 'togglePlay' }
  | { action: 'play' }
  | { action: 'pause' }
  | { action: 'next' }
  | { action: 'prev' }
  | { action: 'seek'; positionSec: number }
  | { action: 'toggleLike' }
  | { action: 'toggleShuffle' }
  | { action: 'cycleRepeat' }
  | { action: 'setVolume'; volume: number }
  | { action: 'toggleMute' }
  | { action: 'stop' }
  | { action: 'navigate'; path: string };

export type MuseDesktopInfo = {
  version: string;
  platform: string;
  arch: string;
  url: string | null;
  lanUrl: string | null;
  activeLanUrl?: string | null;
  lanAccess: boolean;
  lanAccessActive?: boolean;
  lanRestartRequired?: boolean;
  startAtLogin: boolean;
  miniPlayerOnMinimize?: boolean;
  managedPostgres: boolean;
  dataDir: string;
  logFile: string;
};

export type MuseDesktopBridge = {
  pickFolder: (defaultPath?: string) => Promise<string | null>;
  openPath: (targetPath: string) => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  openDataFolder: () => Promise<void>;
  openLogs: () => Promise<void>;
  getInfo: () => Promise<MuseDesktopInfo>;
  updateSettings?: (patch: {
    lanAccess?: boolean;
    startAtLogin?: boolean;
    miniPlayerOnMinimize?: boolean;
    applyRestart?: boolean;
    hash?: string;
  }) => Promise<{ info: MuseDesktopInfo; restartRequired: boolean; restarting: boolean }>;
  restartServer: (hash?: string) => Promise<void>;
  checkForUpdates: () => Promise<void>;
  syncMusicState?: (state: DesktopMusicState | null) => void;
  onMusicCommand?: (handler: (cmd: DesktopMusicCommand) => void) => () => void;
  toggleMiniPlayer?: (force?: boolean) => Promise<boolean>;
  onMiniPlayerVisibility?: (handler: (open: boolean) => void) => () => void;
};

export function desktopBridge(): MuseDesktopBridge | undefined {
  return (window as unknown as { museDesktop?: MuseDesktopBridge }).museDesktop;
}
