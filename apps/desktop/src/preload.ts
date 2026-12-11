// Minimal, secure preload bridge exposing native desktop capabilities to the Muse 360 React UI.
// Origin-restricted: only local Muse 360 loopback pages receive full desktop APIs; splash receives recovery actions only.
import { contextBridge, ipcRenderer } from 'electron';

export type DesktopInfo = {
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  url: string | null;
  lanUrl: string | null;
  activeLanUrl: string | null;
  lanAccess: boolean;
  lanAccessActive: boolean;
  lanRestartRequired: boolean;
  startAtLogin: boolean;
  managedPostgres: boolean;
  dataDir: string;
  logFile: string;
};

const isSplash = window.location.protocol === 'data:';
const isLocalOrigin =
  window.location.protocol === 'http:'
  && (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');

if (isSplash) {
  contextBridge.exposeInMainWorld('museDesktop', {
    openDataFolder: (): Promise<void> => ipcRenderer.invoke('muse:open-data-folder'),
    openLogs: (): Promise<void> => ipcRenderer.invoke('muse:open-logs'),
    restartServer: (): Promise<void> => ipcRenderer.invoke('muse:restart-server'),
  });
} else if (isLocalOrigin) {
  contextBridge.exposeInMainWorld('museDesktop', {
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

    /** Updates safe desktop settings (LAN Mobile PWA sharing, start at login) from the UI / Setup Wizard. */
    updateSettings: (patch: { lanAccess?: boolean; startAtLogin?: boolean; applyRestart?: boolean; hash?: string }): Promise<{ info: DesktopInfo; restartRequired: boolean; restarting: boolean }> =>
      ipcRenderer.invoke('muse:update-settings', patch),

    /** Restarts the local Muse 360 server (e.g. after toggling LAN access or retrying a boot error). */
    restartServer: (hash?: string): Promise<void> =>
      ipcRenderer.invoke('muse:restart-server', hash),

    /** Checks GitHub Releases for a newer desktop version. */
    checkForUpdates: (): Promise<void> =>
      ipcRenderer.invoke('muse:check-for-updates'),
  });
}
