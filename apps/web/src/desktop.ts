// Optional bridge exposed by Muse 360 Desktop (Electron preload). Undefined in browser/Docker sessions.

export type MuseDesktopInfo = {
  version: string;
  platform: string;
  arch: string;
  url: string | null;
  lanUrl: string | null;
  lanAccess: boolean;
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
  restartServer: () => Promise<void>;
  checkForUpdates: () => Promise<void>;
};

export function desktopBridge(): MuseDesktopBridge | undefined {
  return (window as unknown as { museDesktop?: MuseDesktopBridge }).museDesktop;
}
