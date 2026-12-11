// Muse 360 Desktop (macOS, Windows, Linux) — Electron main process.
// Orchestrates single-instance locking, managed PostgreSQL 17, bundled Node 24 server,
// splash screen, native window, close-to-tray daemon mode, isolated OIDC / browser OAuth,
// origin-checked IPC, serialized lifecycle transitions, and guaranteed clean shutdown.
import { app, BrowserWindow, dialog, ipcMain, Menu, shell, type IpcMainInvokeEvent } from 'electron';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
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
// Isolate local --smoke-test runs into a fresh temp directory by default so they never touch a live user database.
const isolatedSmokeRoot =
  isSmokeTest && !process.env.MUSE_DATA_DIR && !process.env.MUSE_CONFIG_DIR
    ? mkdtempSync(join(tmpdir(), 'muse-smoke-'))
    : null;
const dirs = isolatedSmokeRoot
  ? resolveDesktopDirs({
      ...process.env,
      MUSE_DATA_DIR: isolatedSmokeRoot,
      MUSE_CONFIG_DIR: isolatedSmokeRoot,
      MUSE_CACHE_DIR: join(isolatedSmokeRoot, 'cache'),
      MUSE_LOG_DIR: join(isolatedSmokeRoot, 'logs'),
    })
  : resolveDesktopDirs();
const cleanupIsolatedSmoke = () => {
  if (isolatedSmokeRoot) {
    try { rmSync(isolatedSmokeRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
};
const resources = resolveResources({ packaged: app.isPackaged, resourcesPath: process.resourcesPath });
const preloadPath = join(dirname(fileURLToPath(import.meta.url)), 'preload.cjs');

let settings: DesktopSettings;
let pgHandle: StartedPostgres | null = null;
let serverHandle: StartedServer | null = null;
let mainWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let authWindow: BrowserWindow | null = null;
let tray: DesktopTray | null = null;
let isQuitting = false;
let shutdownDone = false;
let currentStatus: 'starting' | 'running' | 'error' = 'starting';
let lifecycleChain: Promise<void> = Promise.resolve();
let settingsWriteChain: Promise<void> = Promise.resolve();
let pendingWindowHash: string | null = null;
let bootAbortController: AbortController | null = null;

// Ensure only a single Muse 360 instance runs per user session.
if (!isSmokeTest && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

app.on('second-instance', () => {
  openOrFocusMainWindow();
});

/** Serializes all backend boot/restart/stop transitions so concurrent actions can never orphan a server or cluster. */
function runSerialized(task: () => Promise<void>): Promise<void> {
  const next = lifecycleChain.then(task, task);
  lifecycleChain = next.catch(() => undefined);
  return next;
}

/** Serializes all desktop.json mutations and commits in-memory state only after save (and optional OS side effects) succeed. */
function commitSettings<T>(task: () => Promise<T>): Promise<T> {
  const next = settingsWriteChain.then(task, task);
  settingsWriteChain = next.then(() => undefined, () => undefined);
  return next;
}

/** Validates an optional renderer-supplied hash route (e.g. `#/library-import?...`) preserved across restart. */
const MAX_HASH_ROUTE_LENGTH = 16_384;
function sanitizeHashRoute(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^#\/[^\r\n]*$/.test(trimmed)) return null;
  if (trimmed.length <= MAX_HASH_ROUTE_LENGTH) return trimmed;
  // If an encoded library-import path somehow exceeds the max URL budget, keep the destination and prompt re-selection.
  if (trimmed.startsWith('#/library-import?')) return '#/library-import?reselect=1';
  return null;
}

/** Applies OS login-item changes (when requested) and persists desktop.json atomically, rolling back login-item on failure. */
function persistSettings(patch: Partial<DesktopSettings>): Promise<void> {
  return commitSettings(async () => {
    const prev = settings;
    const candidate: DesktopSettings = { ...prev, ...patch };
    const shouldApplyLogin = patch.startAtLogin !== undefined;
    if (shouldApplyLogin) {
      await applyLoginItem(candidate.startAtLogin);
    }
    try {
      await saveSettings(dirs.settingsFile, candidate);
    } catch (saveErr) {
      if (shouldApplyLogin) {
        try {
          await applyLoginItem(prev.startAtLogin);
        } catch (rollbackErr) {
          const saveMsg = (saveErr as Error).message || String(saveErr);
          const rbMsg = (rollbackErr as Error).message || String(rollbackErr);
          throw new Error(`Failed to save settings (${saveMsg}) and failed to restore OS login item (${rbMsg}).`);
        }
      }
      throw saveErr;
    }
    settings = candidate;
    updateTray();
  });
}

async function setLinuxAutostart(enabled: boolean): Promise<void> {
  const autostartDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart');
  const desktopFile = join(autostartDir, 'muse360.desktop');
  if (!enabled) {
    await rm(desktopFile, { force: true });
    return;
  }
  const execPath = process.env.APPIMAGE || process.execPath;
  const content = `[Desktop Entry]\nType=Application\nName=Muse 360\nComment=Movies, TV, and Music. One living-room home.\nExec="${execPath}" --hidden\nX-GNOME-Autostart-enabled=true\n`;
  await mkdir(autostartDir, { recursive: true });
  await writeFile(desktopFile, content, 'utf8');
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
    height: 360,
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

/** Validates that an IPC call originates from the local Muse 360 app window (or optionally the splash window). */
function assertTrustedSender(event: IpcMainInvokeEvent, allowSplash = false): void {
  const senderUrl = event.senderFrame?.url ?? '';
  if (isLocalAppUrl(senderUrl)) return;
  if (
    allowSplash
    && splashWindow
    && !splashWindow.isDestroyed()
    && event.sender.id === splashWindow.webContents.id
    && senderUrl.startsWith('data:text/html')
  ) {
    return;
  }
  throw new Error('Blocked IPC call from untrusted origin');
}

/**
 * Opens an unprivileged BrowserWindow (no preload bridge) for OIDC IdP sign-in so remote identity
 * providers never receive `window.museDesktop`, while still completing the session cookie callback
 * inside Electron's shared session.
 */
function openUnprivilegedOidcWindow(authUrl: string) {
  if (authWindow && !authWindow.isDestroyed()) {
    authWindow.focus();
    void authWindow.loadURL(authUrl);
    return;
  }
  authWindow = new BrowserWindow({
    width: 560,
    height: 700,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    title: 'Sign in to Muse 360',
    backgroundColor: '#0b0b12',
    webPreferences: {
      // Explicitly omit preload so remote IdP pages have zero access to native desktop APIs.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const finishIfLocal = (url: string) => {
    if (!isLocalAppUrl(url)) return;
    const isCallback = new URL(url).pathname.startsWith('/api/auth/oidc/callback');
    if (isCallback) return; // Let callback finish setting the session cookie and redirect to `/`
    authWindow?.close();
    if (mainWindow && !mainWindow.isDestroyed()) {
      void mainWindow.loadURL(url);
      mainWindow.focus();
    }
  };

  authWindow.webContents.on('did-navigate', (_e, url) => finishIfLocal(url));
  authWindow.webContents.on('did-redirect-navigation', (details) => {
    if (details.isMainFrame) finishIfLocal(details.url);
  });
  authWindow.on('closed', () => { authWindow = null; });
  void authWindow.loadURL(authUrl);
}

/** True when an OIDC authorization redirect declares a callback on a non-loopback public origin. */
function oidcUsesExternalCallback(authUrl: string): boolean {
  try {
    const redirectUri = new URL(authUrl).searchParams.get('redirect_uri');
    if (!redirectUri) return false;
    return !isLocalAppUrl(redirectUri);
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

  // Open Plex SSO, Trakt OAuth, and external links in the user's system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isLocalAppUrl(url)) return { action: 'allow' };
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  // Never allow the privileged preload-equipped mainWindow to navigate or redirect off-origin.
  let pendingOidcStart = false;

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isLocalAppUrl(url)) {
      try {
        pendingOidcStart = new URL(url).pathname.startsWith('/api/auth/oidc/');
      } catch {
        pendingOidcStart = false;
      }
      return;
    }
    pendingOidcStart = false;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });

  mainWindow.webContents.on('will-redirect', (details) => {
    const { url, isMainFrame } = details;
    if (isLocalAppUrl(url)) return;
    details.preventDefault();
    if (!isMainFrame) return;
    const fromOidc = pendingOidcStart;
    pendingOidcStart = false;
    if (!/^https?:\/\//i.test(url)) return;
    // Loopback OIDC callbacks share Electron's session cookies via an unprivileged auth window (no preload).
    // Public-origin OIDC callbacks complete in the user's system browser so cookies stay on that origin.
    if (fromOidc && !oidcUsesExternalCallback(url)) {
      openUnprivilegedOidcWindow(url);
    } else {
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
    const windowBounds = { x: b.x, y: b.y, width: b.width, height: b.height, maximized };
    void commitSettings(async () => {
      const candidate = { ...settings, windowBounds };
      await saveSettings(dirs.settingsFile, candidate);
      settings = candidate;
    }).catch(() => undefined);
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

  const targetHash = pendingWindowHash;
  pendingWindowHash = null;
  void mainWindow.loadURL(targetHash ? `${serverHandle.url}/${targetHash}` : serverHandle.url);
}

async function stopBackendUnlocked(): Promise<boolean> {
  let clean = true;
  if (serverHandle) {
    const s = serverHandle;
    serverHandle = null;
    const ok = await s.stop().catch(() => false);
    if (!ok) clean = false;
  }
  if (pgHandle) {
    const p = pgHandle;
    pgHandle = null;
    const ok = await p.stop().catch(() => false);
    if (!ok) clean = false;
  }
  return clean;
}

async function bootBackendUnlocked(options?: { showWindow?: boolean }) {
  if (isQuitting) return;
  const ac = new AbortController();
  bootAbortController = ac;
  currentStatus = 'starting';
  updateTray();
  try {
    const startedPg = await startPostgres({
      pgBinDir: resources.pgBinDir,
      pgDataDir: dirs.pgDataDir,
      logDir: dirs.logDir,
      externalDatabaseUrl: settings.externalDatabaseUrl,
      signal: ac.signal,
      onStatus: setSplashStatus,
    });
    pgHandle = startedPg;

    if (isQuitting || ac.signal.aborted) {
      await stopBackendUnlocked();
      return;
    }

    const startedServer = await startServer({
      dirs,
      resources,
      settings,
      databaseUrl: startedPg.databaseUrl,
      pgBinDir: startedPg.pgBinDir,
      signal: ac.signal,
      onStatus: setSplashStatus,
      onUnexpectedExit: (code, signal) => {
        if (isQuitting) return;
        currentStatus = 'error';
        updateTray();
        console.error(`Muse 360 server exited unexpectedly (code=${code}, signal=${signal})`);
      },
    });
    serverHandle = startedServer;

    if (isQuitting || ac.signal.aborted) {
      await stopBackendUnlocked();
      return;
    }

    currentStatus = 'running';
    updateTray();

    if (isSmokeTest) {
      const res = await fetch(`${startedServer.url}/api/health`);
      if (!res.ok) throw new Error(`Smoke test health check returned HTTP ${res.status}`);
      console.log(`SMOKE_OK ${startedServer.url} managedPostgres=${startedPg.managed}`);
      isQuitting = true;
      const clean = await stopBackendUnlocked();
      cleanupIsolatedSmoke();
      shutdownDone = true;
      if (!clean) {
        console.error('Muse 360 smoke test shutdown did not complete cleanly.');
        app.exit(1);
        return;
      }
      app.exit(0);
      return;
    }

    const showWindow = options?.showWindow ?? !process.argv.includes('--hidden');
    if (showWindow) {
      openOrFocusMainWindow();
    } else if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.close();
    }
  } catch (err) {
    await stopBackendUnlocked();
    const msg = (err as Error).message || String(err);
    if (!isQuitting) console.error('Muse 360 startup failed:', msg);
    if (isSmokeTest) {
      isQuitting = true;
      cleanupIsolatedSmoke();
      shutdownDone = true;
      app.exit(1);
      return;
    }
    if (!isQuitting) {
      createSplashWindow();
      setSplashError(msg);
    }
  } finally {
    if (bootAbortController === ac) bootAbortController = null;
  }
}

function bootBackend(): Promise<void> {
  return runSerialized(() => bootBackendUnlocked({ showWindow: !process.argv.includes('--hidden') }));
}

function restartBackend(targetHash?: string | null): Promise<void> {
  const safeHash = sanitizeHashRoute(targetHash);
  return runSerialized(async () => {
    if (isQuitting) return;
    if (safeHash) pendingWindowHash = safeHash;
    const hadVisibleWindow = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    // Create the replacement splash window before closing mainWindow so window-all-closed never quits on macOS.
    createSplashWindow();
    setSplashStatus('Restarting Muse 360…');
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    await stopBackendUnlocked();
    // Treat --hidden as an initial-launch preference only: reopen when restart closed a visible window or carries a target route.
    await bootBackendUnlocked({ showWindow: hadVisibleWindow || Boolean(safeHash) });
  });
}

async function shutdownAll(): Promise<void> {
  isQuitting = true;
  // Cancel any in-flight readiness polling immediately before awaiting serialized cleanup.
  bootAbortController?.abort();
  if (authWindow && !authWindow.isDestroyed()) authWindow.close();
  tray?.destroy();
  tray = null;
  // Wait for any in-flight boot/restart to settle before stopping owned handles.
  await runSerialized(async () => { await stopBackendUnlocked(); });
  cleanupIsolatedSmoke();
  shutdownDone = true;
}

function wireIpc() {
  ipcMain.handle('muse:pick-folder', async (event, defaultPath?: string) => {
    assertTrustedSender(event);
    const parent = BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined;
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
      ...(defaultPath && existsSync(defaultPath) ? { defaultPath } : {}),
    };
    const res = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  ipcMain.handle('muse:open-path', async (event, targetPath: string) => {
    assertTrustedSender(event);
    if (typeof targetPath === 'string' && targetPath.trim()) await shell.openPath(targetPath);
  });

  ipcMain.handle('muse:open-external', async (event, url: string) => {
    assertTrustedSender(event);
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) await shell.openExternal(url);
  });

  ipcMain.handle('muse:open-data-folder', async (event) => {
    assertTrustedSender(event, true);
    await shell.openPath(dirs.dataDir);
  });

  ipcMain.handle('muse:open-logs', async (event) => {
    assertTrustedSender(event, true);
    const file = serverHandle?.logFile ?? join(dirs.logDir, 'server.log');
    await shell.openPath(existsSync(file) ? file : dirs.logDir);
  });

  const isServerBoundToLan = () => Boolean(serverHandle && serverHandle.host === '0.0.0.0');
  const isLanRestartPending = () => Boolean(serverHandle && settings.lanAccess !== isServerBoundToLan());

  const buildDesktopInfo = () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    url: serverHandle?.url ?? null,
    lanUrl: serverHandle ? lanUrlFor(serverHandle.port, settings.lanAccess) : null,
    activeLanUrl: serverHandle ? lanUrlFor(serverHandle.port, isServerBoundToLan()) : null,
    lanAccess: settings.lanAccess,
    lanAccessActive: isServerBoundToLan(),
    lanRestartRequired: isLanRestartPending(),
    startAtLogin: settings.startAtLogin,
    managedPostgres: Boolean(pgHandle?.managed),
    dataDir: dirs.dataDir,
    logFile: serverHandle?.logFile ?? join(dirs.logDir, 'server.log'),
  });

  ipcMain.handle('muse:get-info', (event) => {
    assertTrustedSender(event);
    return buildDesktopInfo();
  });

  ipcMain.handle('muse:update-settings', async (event, patch?: { lanAccess?: boolean; startAtLogin?: boolean; applyRestart?: boolean; hash?: string }) => {
    assertTrustedSender(event);
    const p = patch && typeof patch === 'object' ? patch : {};
    const wantLan = typeof p.lanAccess === 'boolean' ? p.lanAccess : undefined;
    const wantStart = typeof p.startAtLogin === 'boolean' ? p.startAtLogin : undefined;
    const shouldRestart = p.applyRestart === true;
    const targetHash = sanitizeHashRoute(p.hash);

    await persistSettings({
      ...(wantLan !== undefined ? { lanAccess: wantLan } : {}),
      ...(wantStart !== undefined ? { startAtLogin: wantStart } : {}),
    });

    const restartRequired = isLanRestartPending();
    if (restartRequired && shouldRestart) {
      void restartBackend(targetHash);
      return { info: buildDesktopInfo(), restartRequired: false, restarting: true };
    }
    return { info: buildDesktopInfo(), restartRequired, restarting: false };
  });

  ipcMain.handle('muse:restart-server', (event, hash?: string) => {
    assertTrustedSender(event, true);
    return restartBackend(hash);
  });

  ipcMain.handle('muse:check-for-updates', (event) => {
    assertTrustedSender(event);
    return checkForUpdatesInteractive();
  });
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
  if (shutdownDone) return;
  event.preventDefault();
  void shutdownAll().finally(() => {
    app.exit(0);
  });
});

app.whenReady().then(async () => {
  settings = await loadSettings(dirs.settingsFile);
  buildAppMenu();
  wireIpc();

  if (!isSmokeTest) {
    await applyLoginItem(settings.startAtLogin).catch(() => undefined);
    tray = new DesktopTray({
      openWindow: () => openOrFocusMainWindow(),
      toggleLanAccess: async (enabled) => {
        try {
          await persistSettings({ lanAccess: enabled });
          await restartBackend();
        } catch (err) {
          console.error('Failed to update LAN setting from tray:', (err as Error).message);
          updateTray();
        }
      },
      toggleStartAtLogin: async (enabled) => {
        try {
          await persistSettings({ startAtLogin: enabled });
        } catch (err) {
          console.error('Failed to update start-at-login from tray:', (err as Error).message);
          updateTray();
        }
      },
      checkForUpdates: () => void checkForUpdatesInteractive(),
      restartServer: () => restartBackend(),
      quitApp: () => {
        isQuitting = true;
        app.quit();
      },
    });
    if (!process.argv.includes('--hidden')) createSplashWindow();
    setupAutoUpdater({ prepareForQuit: () => shutdownAll() }, settings.autoCheckUpdates);
  }

  await bootBackend();
});
