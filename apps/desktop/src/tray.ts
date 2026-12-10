// Native macOS menu bar & Windows/Linux system tray controller for Muse 360 Desktop.
import { clipboard, Menu, nativeImage, shell, Tray } from 'electron';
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

/** Generates a crisp 22x22 SVG tray icon that works across macOS template mode, Windows, and Linux. */
function buildTrayIcon() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22">
    <rect x="2" y="2" width="18" height="18" rx="5" fill="none" stroke="${process.platform === 'darwin' ? '#000000' : '#64d2ff'}" stroke-width="2"/>
    <path d="M7 15V7l4 4.5L15 7v8" fill="none" stroke="${process.platform === 'darwin' ? '#000000' : '#f4f5f8'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
  const img = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
  if (process.platform === 'darwin') img.setTemplateImage(true);
  return img;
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

    const lanUrl = state.url ? lanUrlFor(state.settings.port, state.settings.lanAccess) : null;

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
