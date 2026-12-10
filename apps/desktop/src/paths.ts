// OS-standard data/config/cache/log directories and bundled resource locations for Muse 360 Desktop.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const pathFor = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix);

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
  const p = pathFor(platform);
  const dataDir = env.MUSE_DATA_DIR
    ?? (platform === 'darwin'
      ? p.join(home, 'Library', 'Application Support', 'Muse 360')
      : platform === 'win32'
        ? p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'Muse360')
        : p.join(env.XDG_DATA_HOME || p.join(home, '.local', 'share'), 'muse'));

  const configDir = env.MUSE_CONFIG_DIR
    ?? (env.MUSE_DATA_DIR
      ? env.MUSE_DATA_DIR
      : platform === 'darwin'
        ? p.join(home, 'Library', 'Application Support', 'Muse 360')
        : platform === 'win32'
          ? p.join(env.APPDATA || p.join(home, 'AppData', 'Roaming'), 'Muse360')
          : p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), 'muse'));

  const cacheDir = env.MUSE_CACHE_DIR
    ?? (platform === 'darwin'
      ? p.join(home, 'Library', 'Caches', 'Muse 360')
      : platform === 'win32'
        ? p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'Muse360', 'cache')
        : p.join(env.XDG_CACHE_HOME || p.join(home, '.cache'), 'muse'));

  const logDir = env.MUSE_LOG_DIR
    ?? (platform === 'darwin'
      ? p.join(home, 'Library', 'Logs', 'Muse 360')
      : platform === 'win32'
        ? p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'Muse360', 'logs')
        : p.join(env.XDG_STATE_HOME || p.join(home, '.local', 'state'), 'muse', 'logs'));

  return {
    configDir,
    dataDir,
    cacheDir,
    logDir,
    pgDataDir: p.join(dataDir, 'pgdata'),
    settingsFile: p.join(configDir, 'desktop.json'),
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
  const p = pathFor(platform);
  const env = opts.env ?? process.env;
  const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const root = opts.packaged && opts.resourcesPath
    ? opts.resourcesPath
    : resolve(env.MUSE_DESKTOP_RESOURCES ?? join(desktopRoot, 'resources'));

  const binDir = p.join(root, 'bin');
  const pgDir = p.join(root, 'postgres');
  const pgBinDir = p.join(pgDir, 'bin');
  const serverDir = p.join(root, 'server');
  const webDir = p.join(root, 'web');

  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const bundledNode = p.join(binDir, nodeName);
  const nodeBin = env.MUSE_NODE_BIN || (existsSync(bundledNode) ? bundledNode : process.execPath);

  const bundledEntry = p.join(serverDir, 'main.mjs');
  const devEntry = resolve(desktopRoot, '..', 'server', 'dist', 'main.mjs');
  const serverEntry = existsSync(bundledEntry) ? bundledEntry : devEntry;

  return {
    root,
    binDir,
    pgDir,
    pgBinDir,
    serverDir: existsSync(bundledEntry) ? serverDir : dirname(devEntry),
    serverEntry,
    webDir: existsSync(p.join(webDir, 'index.html')) ? webDir : resolve(desktopRoot, '..', 'web', 'dist'),
    nodeBin,
  };
}
