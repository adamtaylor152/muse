// Muse 360 Desktop (macOS, Windows, Linux) — Electron main process.
// Orchestrates single-instance locking, managed PostgreSQL 17, bundled Node 24 server,
// splash screen, native window, close-to-tray daemon mode, external browser OAuth, and clean shutdown.
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDesktopDirs, resolveResources } from './paths.ts';
import { startPostgres, type StartedPostgres } from './postgres.ts';
import { startServer, type StartedServer } from './server.ts';
import { lanUrlFor, loadSettings, saveSettings, type DesktopSettings } from './settings.ts';
import { splashDataUrl } from './splash.ts';
import { DesktopTray } from './tray.ts';
import { checkForUpdatesInteractive, setupAutoUpdater } from './updater.ts';

const isSmokeTest = process.argv.includes('--smoke-test');
const dirs = resolveDesktopDirs();
const resources = resolveResources({ packaged: app.isPackaged, resourcesPath: process.resourcesPath });
const preloadPath = join(dirname(fileURLToPath(import.meta.url)), 'preload.cjs');

let settings: DesktopSettings;
let pgHandle: StartedPostgres | null = null;
let serverHandle: StartedServer | null = null;
let mainWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let tray: DesktopTray | null = null;
let isQuitting = false;
let currentStatus: 'starting' | 'running' | 'error' = 'starting';

// Ensure only a single Muse 360 instance runs per user session.
if (!isSmokeTest && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

app.on('second-instance', () => {
  openOrFocusMainWindow();
});

function setLinuxAutostart(enabled: boolean) {
  const autostartDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart');
  const desktopFile = join(autostartDir, 'muse360.desktop');
  if (!enabled) return rm(desktopFile, { force: true }).catch(() => undefined);
  const execPath = process.env.APPIMAGE || process.execPath;
  const content = `[Desktop Entry]\nType=Application\nName=Muse 360\nComment=Movies, TV, and Music. One living-room home.\nExec="${execPath}" --hidden\nX-GNOME-Autostart-enabled=true\n`;
  return mkdir(autostartDir, { recursive: true })
    .then(() => writeFile(desktopFile, content, 'utf8'))
    .catch(() => undefined);
}

async function applyLoginItem(enabled: boolean) {
  if (!app.isPackaged) return;
  if (process.platform === 'linux') {
    await setLinuxAutostart(enabled);
  } else {
    app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true });
  }
}

function updateTray() {
  tray?.update({
    status: currentStatus,
    url: serverHandle?.url ?? null,
    settings,
    dataDir: dirs.dataDir,
    logFile: serverHandle?.logFile ?? join(dirs.logDir, 'server.log'),
  });
}

function setSplashStatus(message: string) {
  if (splashWindow && !splashWindow.isDestroyed()) {
    void splashWindow.webContents.executeJavaScript(`window.__setMuseSplashStatus(${JSON.stringify(message)})`).catch(() => undefined);
  }
}

function setSplashError(message: string) {
  currentStatus = 'error';
  updateTray();
  if (splashWindow && !splashWindow.isDestroyed()) {
    void splashWindow.webContents.executeJavaScript(`window.__setMuseSplashError(${JSON.stringify(message)})`).catch(() => undefined);
  }
}

function createSplashWindow() {
  if (isSmokeTest || (splashWindow && !splashWindow.isDestroyed())) return;
  splashWindow = new BrowserWindow({
    width: 440,
    height: 320,
    resizable: false,
    frame: false,
    show: true,
    backgroundColor: '#0b0b12',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  void splashWindow.loadURL(splashDataUrl('Starting Muse 360…'));
  splashWindow.on('closed', () => { splashWindow = null; });
}

function isLocalAppUrl(raw: string): boolean {
  if (!serverHandle) return false;
  try {
    const target = new URL(raw);
    const local = new URL(serverHandle.url);
    return target.origin === local.origin;
  } catch {
    return false;
  }
}

function openOrFocusMainWindow() {
  if (!serverHandle) {
    createSplashWindow();
    splashWindow?.show();
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  const wb = settings.windowBounds;
  mainWindow = new BrowserWindow({
    width: wb.width,
    height: wb.height,
    ...(wb.x !== undefined && wb.y !== undefined ? { x: wb.x, y: wb.y } : {}),
    minWidth: 820,
    minHeight: 560,
    title: 'Muse 360',
    backgroundColor: '#0b0b12',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (wb.maximized) mainWindow.maximize();

  // Open Plex SSO, OIDC providers, Trakt OAuth, and external links in the user's system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isLocalAppUrl(url)) return { action: 'allow' };
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isLocalAppUrl(url) && /^https?:\/\//i.test(url)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
    mainWindow?.show();
    if (process.platform === 'darwin') app.dock?.show();
  });

  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const maximized = mainWindow.isMaximized();
    const b = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    settings = { ...settings, windowBounds: { x: b.x, y: b.y, width: b.width, height: b.height, maximized } };
    void saveSettings(dirs.settingsFile, settings).catch(() => undefined);
  };

  mainWindow.on('close', () => {
    persistBounds();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    // Keeping the daemon alive in the tray while destroying BrowserWindow frees Chromium renderer RAM.
    if (!isQuitting && process.platform === 'darwin' && settings.minimizeToTrayOnClose) {
      app.dock?.hide();
    }
  });

  void mainWindow.loadURL(serverHandle.url);
}

async function stopBackend() {
  if (serverHandle) {
    const s = serverHandle;
    serverHandle = null;
    await s.stop().catch(() => undefined);
  }
  if (pgHandle) {
    const p = pgHandle;
    pgHandle = null;
    await p.stop().catch(() => undefined);
  }
}

async function bootBackend() {
  currentStatus = 'starting';
  updateTray();
  try {
    pgHandle = await startPostgres({
      pgBinDir: resources.pgBinDir,
      pgDataDir: dirs.pgDataDir,
      logDir: dirs.logDir,
      externalDatabaseUrl: settings.externalDatabaseUrl,
      onStatus: setSplashStatus,
    });

    serverHandle = await startServer({
      dirs,
      resources,
      settings,
      databaseUrl: pgHandle.databaseUrl,
      pgBinDir: pgHandle.pgBinDir,
      onStatus: setSplashStatus,
      onUnexpectedExit: (code, signal) => {
        if (isQuitting) return;
        currentStatus = 'error';
        updateTray();
        console.error(`Muse 360 server exited unexpectedly (code=${code}, signal=${signal})`);
      },
    });

    currentStatus = 'running';
    updateTray();

    if (isSmokeTest) {
      const res = await fetch(`${serverHandle.url}/api/health`);
      if (!res.ok) throw new Error(`Smoke test health check returned HTTP ${res.status}`);
      console.log(`SMOKE_OK ${serverHandle.url} managedPostgres=${pgHandle.managed}`);
      isQuitting = true;
      await stopBackend();
      app.exit(0);
      return;
    }

    const startHidden = process.argv.includes('--hidden');
    if (!startHidden) {
      openOrFocusMainWindow();
    } else if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.close();
    }
  } catch (err) {
    const msg = (err as Error).message || String(err);
    console.error('Muse 360 startup failed:', msg);
    if (isSmokeTest) {
      await stopBackend();
      app.exit(1);
      return;
    }
    createSplashWindow();
    setSplashError(msg);
  }
}

async function restartBackend() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  createSplashWindow();
  setSplashStatus('Restarting Muse 360…');
  await stopBackend();
  await bootBackend();
}

function wireIpc() {
  ipcMain.handle('muse:pick-folder', async (_e, defaultPath?: string) => {
    const parent = BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined;
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
      ...(defaultPath && existsSync(defaultPath) ? { defaultPath } : {}),
    };
    const res = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('muse:open-path', async (_e, targetPath: string) => {
    if (typeof targetPath === 'string' && targetPath.trim()) await shell.openPath(targetPath);
  });

  ipcMain.handle('muse:open-external', async (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) await shell.openExternal(url);
  });

  ipcMain.handle('muse:open-data-folder', async () => {
    await shell.openPath(dirs.dataDir);
  });

  ipcMain.handle('muse:open-logs', async () => {
    const file = serverHandle?.logFile ?? join(dirs.logDir, 'server.log');
    await shell.openPath(existsSync(file) ? file : dirs.logDir);
  });

  ipcMain.handle('muse:get-info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    url: serverHandle?.url ?? null,
    lanUrl: serverHandle ? lanUrlFor(serverHandle.port, settings.lanAccess) : null,
    lanAccess: settings.lanAccess,
    startAtLogin: settings.startAtLogin,
    managedPostgres: Boolean(pgHandle?.managed),
    dataDir: dirs.dataDir,
    logFile: serverHandle?.logFile ?? join(dirs.logDir, 'server.log'),
  }));

  ipcMain.handle('muse:restart-server', () => restartBackend());
  ipcMain.handle('muse:check-for-updates', () => checkForUpdatesInteractive());
}

function buildAppMenu() {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'Muse 360',
      submenu: [
        { role: 'about' },
        { label: 'Check for Updates…', click: () => void checkForUpdatesInteractive() },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { label: 'Quit Muse 360', accelerator: 'CmdOrCtrl+Q', click: () => { isQuitting = true; app.quit(); } },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]));
}

app.on('window-all-closed', () => {
  // Keep running in the tray / menu bar unless user explicitly quits.
  if (!settings?.minimizeToTrayOnClose) {
    isQuitting = true;
    app.quit();
  }
});

app.on('activate', () => {
  openOrFocusMainWindow();
});

app.on('before-quit', (event) => {
  if (isQuitting && !serverHandle && !pgHandle) return;
  event.preventDefault();
  isQuitting = true;
  tray?.destroy();
  tray = null;
  void stopBackend().finally(() => {
    app.exit(0);
  });
});

app.whenReady().then(async () => {
  settings = await loadSettings(dirs.settingsFile);
  buildAppMenu();
  wireIpc();

  if (!isSmokeTest) {
    tray = new DesktopTray({
      openWindow: () => openOrFocusMainWindow(),
      toggleLanAccess: async (enabled) => {
        settings = { ...settings, lanAccess: enabled };
        await saveSettings(dirs.settingsFile, settings);
        await restartBackend();
      },
      toggleStartAtLogin: async (enabled) => {
        settings = { ...settings, startAtLogin: enabled };
        await saveSettings(dirs.settingsFile, settings);
        await applyLoginItem(enabled);
        updateTray();
      },
      checkForUpdates: () => void checkForUpdatesInteractive(),
      restartServer: () => restartBackend(),
      quitApp: () => {
        isQuitting = true;
        app.quit();
      },
    });
    if (!process.argv.includes('--hidden')) createSplashWindow();
    setupAutoUpdater({ prepareForQuit: async () => { isQuitting = true; await stopBackend(); } }, settings.autoCheckUpdates);
  }

  await bootBackend();
});
