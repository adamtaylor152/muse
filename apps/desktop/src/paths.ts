// OS-standard data/config/cache/log directories and bundled resource locations for Muse 360 Desktop.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type DesktopDirs = {
  configDir: string;
  dataDir: string;
  cacheDir: string;
  logDir: string;
  pgDataDir: string;
  settingsFile: string;
};

export type ResourcePaths = {
  root: string;
  binDir: string;
  pgDir: string;
  pgBinDir: string;
  serverDir: string;
  serverEntry: string;
  webDir: string;
  nodeBin: string;
};

export function resolveDesktopDirs(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): DesktopDirs {
  const dataDir = env.MUSE_DATA_DIR
    ?? (platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Muse 360')
      : platform === 'win32'
        ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Muse360')
        : join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'muse'));

  const configDir = env.MUSE_CONFIG_DIR
    ?? (env.MUSE_DATA_DIR
      ? env.MUSE_DATA_DIR
      : platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Muse 360')
        : platform === 'win32'
          ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Muse360')
          : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'muse'));

  const cacheDir = env.MUSE_CACHE_DIR
    ?? (platform === 'darwin'
      ? join(home, 'Library', 'Caches', 'Muse 360')
      : platform === 'win32'
        ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Muse360', 'cache')
        : join(env.XDG_CACHE_HOME || join(home, '.cache'), 'muse'));

  const logDir = env.MUSE_LOG_DIR
    ?? (platform === 'darwin'
      ? join(home, 'Library', 'Logs', 'Muse 360')
      : platform === 'win32'
        ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Muse360', 'logs')
        : join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'muse', 'logs'));

  return {
    configDir,
    dataDir,
    cacheDir,
    logDir,
    pgDataDir: join(dataDir, 'pgdata'),
    settingsFile: join(configDir, 'desktop.json'),
  };
}

/**
 * Resolves where bundled Node 24, PostgreSQL 17, server bundle, and web assets live.
 * Packaged Electron apps expose `process.resourcesPath`; local dev falls back to `apps/desktop/resources`.
 */
export function resolveResources(opts: {
  packaged: boolean;
  resourcesPath?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}): ResourcePaths {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const root = opts.packaged && opts.resourcesPath
    ? opts.resourcesPath
    : resolve(env.MUSE_DESKTOP_RESOURCES ?? join(desktopRoot, 'resources'));

  const binDir = join(root, 'bin');
  const pgDir = join(root, 'postgres');
  const pgBinDir = join(pgDir, 'bin');
  const serverDir = join(root, 'server');
  const webDir = join(root, 'web');

  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const bundledNode = join(binDir, nodeName);
  const nodeBin = env.MUSE_NODE_BIN || (existsSync(bundledNode) ? bundledNode : process.execPath);

  const bundledEntry = join(serverDir, 'main.mjs');
  const devEntry = resolve(desktopRoot, '..', 'server', 'dist', 'main.mjs');
  const serverEntry = existsSync(bundledEntry) ? bundledEntry : devEntry;

  return {
    root,
    binDir,
    pgDir,
    pgBinDir,
    serverDir: existsSync(bundledEntry) ? serverDir : dirname(devEntry),
    serverEntry,
    webDir: existsSync(join(webDir, 'index.html')) ? webDir : resolve(desktopRoot, '..', 'web', 'dist'),
    nodeBin,
  };
}
