// Cross-platform OS-standard directory resolution, asset lookup, and path helpers for macOS, Windows, and Linux.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export type PathEnv = Record<string, string | undefined>;

const pathFor = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix);

/** Config directory (secret.key, desktop settings). Honors MUSE_CONFIG_DIR, then MUSE_DATA_DIR, then OS standard. */
export function configDir(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (env.MUSE_CONFIG_DIR) return env.MUSE_CONFIG_DIR;
  if (env.MUSE_DATA_DIR) return env.MUSE_DATA_DIR;
  const p = pathFor(platform);
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', 'Muse 360');
  if (platform === 'win32') return p.join(env.APPDATA || p.join(home, 'AppData', 'Roaming'), 'Muse360');
  return p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), 'muse');
}

/** Persistent data directory (embedded Postgres cluster, desktop metadata). */
export function dataDir(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (env.MUSE_DATA_DIR) return env.MUSE_DATA_DIR;
  const p = pathFor(platform);
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', 'Muse 360');
  if (platform === 'win32') return p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'Muse360');
  return p.join(env.XDG_DATA_HOME || p.join(home, '.local', 'share'), 'muse');
}

/** Cache directory (artwork & image thumbnails). Honors MUSE_CACHE_DIR, then OS standard. */
export function cacheDir(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (env.MUSE_CACHE_DIR) return env.MUSE_CACHE_DIR;
  const p = pathFor(platform);
  if (platform === 'darwin') return p.join(home, 'Library', 'Caches', 'Muse 360');
  if (platform === 'win32') return p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'Muse360', 'cache');
  return p.join(env.XDG_CACHE_HOME || p.join(home, '.cache'), 'muse');
}

/** Log directory for desktop & embedded database logs. */
export function logDir(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (env.MUSE_LOG_DIR) return env.MUSE_LOG_DIR;
  const p = pathFor(platform);
  if (platform === 'darwin') return p.join(home, 'Library', 'Logs', 'Muse 360');
  if (platform === 'win32') return p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'Muse360', 'logs');
  return p.join(env.XDG_STATE_HOME || p.join(home, '.local', 'state'), 'muse', 'logs');
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = existsSync(join(MODULE_DIR, 'migrations')) ? MODULE_DIR : resolve(MODULE_DIR, '..');

/**
 * Resolves a server-bundled asset (migrations/, packs/, package.json).
 * Honors MUSE_APP_DIR in packaged desktop bundles, falling back to the repo/Docker layout.
 */
export function resolveServerAsset(...segments: string[]): string {
  const base = process.env.MUSE_APP_DIR ? resolve(process.env.MUSE_APP_DIR) : SERVER_ROOT;
  return join(base, ...segments);
}

/** True when running inside a Linux container (Docker/Podman/Unraid) rather than a native desktop host. */
export function isRunningInContainer(
  env: PathEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.MUSE_DESKTOP === '1') return false;
  if (platform !== 'linux') return false;
  if (env.container) return true;
  return existsSync('/.dockerenv');
}

const WIN_DRIVE_ROOT = /^[a-zA-Z]:[\\/]*$/;
const WIN_UNC_ROOT = /^(\\\\|\/\/)[^\\/]+[\\/]+[^\\/]+[\\/]*$/;

/**
 * Trims trailing slashes from a folder path while preserving POSIX `/` and Windows drive/UNC roots (`C:\`, `\\host\share`).
 */
export function normalizeRootPath(raw: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = raw.trim();
  if (!trimmed) return platform === 'win32' ? '' : '/';
  if (platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    if (WIN_DRIVE_ROOT.test(trimmed)) return `${trimmed[0]!.toUpperCase()}:\\`;
    if (WIN_UNC_ROOT.test(trimmed)) return trimmed.replace(/[\\/]+$/, '').replace(/\//g, '\\');
    return trimmed.replace(/[\\/]+$/, '');
  }
  return trimmed.replace(/\/+$/, '') || '/';
}

/** Cross-platform check that `target` is equal to or inside `root` (resolves `..` segments, handles `/` and `\`, case-insensitive on Windows). */
export function isPathInside(
  root: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const win = platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(root) || root.startsWith('\\\\');
  const norm = (p: string) => {
    const cleaned = normalizeRootPath(p, win ? 'win32' : 'linux');
    const unified = win ? cleaned.replace(/\\/g, '/') : cleaned;
    const isUnc = unified.startsWith('//');
    const driveMatch = /^([a-zA-Z]:)(.*)$/.exec(unified);
    let prefix = '';
    let rest = unified;
    if (driveMatch) {
      prefix = driveMatch[1]!.toLowerCase();
      rest = driveMatch[2] || '/';
    } else if (isUnc) {
      prefix = '//';
      rest = unified.slice(2);
    } else if (unified.startsWith('/')) {
      prefix = '/';
      rest = unified.slice(1);
    }
    const parts: string[] = [];
    for (const seg of rest.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
        else if (!prefix) parts.push('..');
      } else {
        parts.push(seg);
      }
    }
    const joined = prefix === '/'
      ? `/${parts.join('/')}`
      : prefix === '//'
        ? `//${parts.join('/')}`
        : prefix
          ? `${prefix}/${parts.join('/')}`
          : parts.join('/');
    const out = joined.replace(/\/+$/, '') || (prefix || '/');
    return win ? out.toLowerCase() : out;
  };
  const r = norm(root);
  const t = norm(target);
  if (t === r) return true;
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return t.startsWith(prefix);
}

/** True if `p` is an absolute path on POSIX or Windows (including drive-letter and UNC paths). */
export function isAbsoluteCrossPlatform(p: string): boolean {
  if (!p) return false;
  return isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

const WIN_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Sanitizes a single folder or file name segment so it is valid on macOS, Linux, and Windows NTFS/SMB:
 * removes forbidden characters, strips trailing dots/spaces, and neutralizes Windows reserved device names.
 */
export function sanitizeFilenameSegment(input: string): string {
  let clean = input
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim();
  if (!clean) return '';
  if (WIN_RESERVED_NAME.test(clean)) {
    const dot = clean.indexOf('.');
    clean = dot >= 0 ? `${clean.slice(0, dot)}_${clean.slice(dot)}` : `${clean}_`;
  }
  return clean;
}
