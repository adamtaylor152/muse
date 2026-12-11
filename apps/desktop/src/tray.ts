// Native macOS menu bar & Windows/Linux system tray controller for Muse 360 Desktop.
import { clipboard, Menu, nativeImage, shell, Tray } from 'electron';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lanUrlFor, type DesktopSettings } from './settings.ts';

export type TrayState = {
  status: 'starting' | 'running' | 'error';
  url: string | null;
  settings: DesktopSettings;
  dataDir: string;
  logFile: string;
};

export type TrayActions = {
  openWindow: () => void;
  toggleLanAccess: (enabled: boolean) => Promise<void>;
  toggleStartAtLogin: (enabled: boolean) => Promise<void>;
  checkForUpdates: () => void;
  restartServer: () => Promise<void>;
  quitApp: () => void;
};

/**
 * Loads a raster PNG tray icon (22x22 + automatic @2x HiDPI lookup by Electron's nativeImage.createFromPath).
 * Uses black template PNG on macOS (so macOS adapts to light/dark menu bars) and color PNG on Windows/Linux.
 */
function buildTrayIcon() {
  const dir = dirname(fileURLToPath(import.meta.url));
  const fileName = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
  const candidates = [
    join(dir, fileName),
    join(dir, '..', 'build', fileName),
  ];
  const iconPath = candidates.find((p) => existsSync(p));
  const img = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  if (process.platform === 'darwin') img.setTemplateImage(true);
  return img;
}

function runningPortFromUrl(url: string | null, fallbackPort: number): number {
  if (!url) return fallbackPort;
  try {
    const parsed = new URL(url);
    if (parsed.port) return Number(parsed.port);
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return fallbackPort;
  }
}

export class DesktopTray {
  private tray: Tray;
  private actions: TrayActions;

  constructor(actions: TrayActions) {
    this.actions = actions;
    this.tray = new Tray(buildTrayIcon());
    this.tray.setToolTip('Muse 360');
    this.tray.on('click', () => {
      if (process.platform !== 'darwin') this.actions.openWindow();
    });
    this.tray.on('double-click', () => this.actions.openWindow());
  }

  update(state: TrayState) {
    const statusLabel =
      state.status === 'running' && state.url
        ? `Running on ${state.url.replace('http://', '')}`
        : state.status === 'error'
          ? 'Server error — click View logs'
          : 'Starting Muse 360…';

    const lanUrl = state.url ? lanUrlFor(runningPortFromUrl(state.url, state.settings.port), state.settings.lanAccess) : null;

    const menu = Menu.buildFromTemplate([
      { label: `Muse 360 — ${statusLabel}`, enabled: false },
      { type: 'separator' },
      { label: 'Open Muse 360', click: () => this.actions.openWindow() },
      {
        label: 'Open in Browser',
        enabled: Boolean(state.url),
        click: () => { if (state.url) void shell.openExternal(state.url); },
      },
      ...(lanUrl
        ? [{
            label: `Copy Mobile / LAN URL (${lanUrl})`,
            click: () => clipboard.writeText(lanUrl),
          }]
        : []),
      { type: 'separator' },
      {
        label: 'Allow LAN & Mobile PWA Access',
        type: 'checkbox',
        checked: state.settings.lanAccess,
        click: (item) => void this.actions.toggleLanAccess(item.checked),
      },
      {
        label: 'Launch at Login',
        type: 'checkbox',
        checked: state.settings.startAtLogin,
        click: (item) => void this.actions.toggleStartAtLogin(item.checked),
      },
      { type: 'separator' },
      { label: 'Check for Updates…', click: () => this.actions.checkForUpdates() },
      { label: 'Open Data Folder', click: () => void shell.openPath(state.dataDir) },
      { label: 'View Server Logs', click: () => void shell.openPath(state.logFile) },
      { label: 'Restart Server', click: () => void this.actions.restartServer() },
      { type: 'separator' },
      { label: 'Quit Muse 360', click: () => this.actions.quitApp() },
    ]);

    this.tray.setToolTip(`Muse 360 (${statusLabel})`);
    this.tray.setContextMenu(menu);
  }

  destroy() {
    this.tray.destroy();
  }
}
