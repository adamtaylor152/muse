// Optional bridge exposed by Muse 360 Desktop (Electron preload). Undefined in browser/Docker sessions.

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
  updateSettings?: (patch: { lanAccess?: boolean; startAtLogin?: boolean; applyRestart?: boolean; hash?: string }) => Promise<{ info: MuseDesktopInfo; restartRequired: boolean; restarting: boolean }>;
  restartServer: (hash?: string) => Promise<void>;
  checkForUpdates: () => Promise<void>;
};

export function desktopBridge(): MuseDesktopBridge | undefined {
  return (window as unknown as { museDesktop?: MuseDesktopBridge }).museDesktop;
}
