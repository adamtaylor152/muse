// GitHub Releases auto-updater (electron-updater) with graceful server + PostgreSQL shutdown before install.
import { app, dialog } from 'electron';
import updaterPkg from 'electron-updater';

const { autoUpdater } = updaterPkg;

export type UpdaterHooks = {
  prepareForQuit: () => Promise<void>;
};

let wired = false;

export function setupAutoUpdater(hooks: UpdaterHooks, enabled: boolean) {
  if (!app.isPackaged) return;
  if (!wired) {
    wired = true;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = false;

    autoUpdater.on('update-downloaded', async (info) => {
      const result = await dialog.showMessageBox({
        type: 'info',
        buttons: ['Restart & Update', 'Later'],
        defaultId: 0,
        cancelId: 1,
        title: 'Muse 360 Update Ready',
        message: `Muse 360 ${info.version} has been downloaded.`,
        detail: 'Choose Restart & Update to install the update. Your library, database, and settings are preserved.',
      });
      if (result.response === 0) {
        await hooks.prepareForQuit();
        autoUpdater.quitAndInstall();
      }
    });

    autoUpdater.on('error', (err) => {
      console.error('Auto-updater error:', err.message);
    });
  }

  if (enabled) {
    void autoUpdater.checkForUpdates().catch(() => undefined);
  }
}

export async function checkForUpdatesInteractive(): Promise<void> {
  if (!app.isPackaged) {
    await dialog.showMessageBox({
      type: 'info',
      title: 'Muse 360 Updates',
      message: 'Auto-updates are only active in packaged releases.',
    });
    return;
  }
  try {
    const res = await autoUpdater.checkForUpdates();
    if (!res?.updateInfo || res.updateInfo.version === app.getVersion()) {
      await dialog.showMessageBox({
        type: 'info',
        title: 'Muse 360 is Up to Date',
        message: `You are running the latest version (${app.getVersion()}).`,
      });
    }
  } catch (err) {
    await dialog.showMessageBox({
      type: 'error',
      title: 'Update Check Failed',
      message: (err as Error).message,
    });
  }
}
