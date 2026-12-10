// Minimal, secure preload bridge exposing native desktop capabilities to the Muse 360 React UI.
// Browser & Docker sessions simply see `window.museDesktop === undefined` and fall back cleanly.
import { contextBridge, ipcRenderer } from 'electron';

export type DesktopInfo = {
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  url: string | null;
  lanUrl: string | null;
  lanAccess: boolean;
  startAtLogin: boolean;
  managedPostgres: boolean;
  dataDir: string;
  logFile: string;
};

const api = {
  /** Opens a native macOS/Windows/Linux OS directory chooser dialog. */
  pickFolder: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke('muse:pick-folder', defaultPath),

  /** Reveals a file or opens a folder in Finder / Explorer / Files. */
  openPath: (targetPath: string): Promise<void> =>
    ipcRenderer.invoke('muse:open-path', targetPath),

  /** Opens an external HTTP(S) URL in the user's default system browser. */
  openExternal: (url: string): Promise<void> =>
    ipcRenderer.invoke('muse:open-external', url),

  /** Opens the Muse 360 data directory. */
  openDataFolder: (): Promise<void> =>
    ipcRenderer.invoke('muse:open-data-folder'),

  /** Opens the Muse 360 server log file. */
  openLogs: (): Promise<void> =>
    ipcRenderer.invoke('muse:open-logs'),

  /** Returns desktop runtime metadata (LAN URL, managed Postgres state, platform). */
  getInfo: (): Promise<DesktopInfo> =>
    ipcRenderer.invoke('muse:get-info'),

  /** Restarts the local Muse 360 server (e.g. after toggling LAN access or retrying a boot error). */
  restartServer: (): Promise<void> =>
    ipcRenderer.invoke('muse:restart-server'),

  /** Checks GitHub Releases for a newer desktop version. */
  checkForUpdates: (): Promise<void> =>
    ipcRenderer.invoke('muse:check-for-updates'),
};

contextBridge.exposeInMainWorld('museDesktop', api);
