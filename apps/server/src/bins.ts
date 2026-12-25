// Unified resolver for external CLI tools (ffmpeg, ffprobe, fpcalc, 7z/unrar/bsdtar, pg_dump/pg_restore).
// Order: explicit env var -> bundled MUSE_BIN_DIR / PG_BIN -> system PATH (handling Windows .exe and 7zz/tar.exe).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { promisify } from 'node:util';

/**
 * Refuses a file whose contents point at other files or addresses (a playlist named like a film), before a tool that
 * opens media itself and cannot be told to read local files only. ffprobe, held to local files, says what it is.
 */
export async function assertPlainMedia(path: string): Promise<void> {
  const { stdout } = await promisify(execFile)(resolveBin('ffprobe'), ['-v', 'error', '-show_entries', 'format=format_name', '-of', 'csv=p=0', '-protocol_whitelist', 'file', '-i', path], { timeout: 60_000 });
  if (!stdout.trim() || /\b(hls|applehttp|concat|dash|sdp|rtsp|imf)\b/.test(stdout)) throw new Error('This file is a playlist, not media');
}

export type ManagedTool =
  | 'ffmpeg'
  | 'ffprobe'
  | 'ffplay'
  | 'fpcalc'
  | '7z'
  | 'unrar'
  | 'bsdtar'
  | 'unzip'
  | 'pg_dump'
  | 'pg_restore';

export type BinEnv = Record<string, string | undefined>;

const EXPLICIT_ENV: Partial<Record<ManagedTool, string>> = {
  ffmpeg: 'MUSE_FFMPEG',
  ffprobe: 'MUSE_FFPROBE',
  ffplay: 'MUSE_FFPLAY',
  fpcalc: 'FPCALC',
  '7z': 'MUSE_7Z',
  unrar: 'MUSE_UNRAR',
};

const ALIASES: Partial<Record<ManagedTool, string[]>> = {
  '7z': ['7zz', '7z', '7za'],
  bsdtar: ['bsdtar', 'tar'],
};

function candidateFileNames(tool: ManagedTool, platform: NodeJS.Platform): string[] {
  const baseNames = ALIASES[tool] ?? [tool];
  if (platform !== 'win32') return baseNames;
  return baseNames.flatMap((n) => (n.toLowerCase().endsWith('.exe') ? [n] : [`${n}.exe`, n]));
}

/**
 * Resolves the executable path or command name for a managed CLI tool.
 * Returns an absolute bundled/configured path when present, otherwise a PATH command name.
 */
export function resolveBin(
  tool: ManagedTool,
  opts: { env?: BinEnv; platform?: NodeJS.Platform; exists?: (p: string) => boolean } = {},
): string {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const p = platform === 'win32' ? win32 : posix;
  const exists = opts.exists ?? existsSync;

  const envKey = EXPLICIT_ENV[tool];
  if (envKey) {
    const val = env[envKey]?.trim();
    if (val && val !== 'off') return val;
  }

  // PostgreSQL client tools: prefer PG_BIN, then MUSE_PG_BIN, then sibling ../postgres/bin next to MUSE_BIN_DIR.
  if (tool === 'pg_dump' || tool === 'pg_restore') {
    const dirs = [
      env.PG_BIN,
      env.MUSE_PG_BIN,
      env.MUSE_BIN_DIR ? p.join(env.MUSE_BIN_DIR, '..', 'postgres', 'bin') : undefined,
      env.MUSE_BIN_DIR,
    ].filter((d): d is string => Boolean(d && d.trim()));

    const names = candidateFileNames(tool, platform);
    for (const dir of dirs) {
      for (const name of names) {
        const full = p.join(dir, name);
        if (exists(full)) return full;
      }
    }
    if (env.PG_BIN) return p.join(env.PG_BIN, platform === 'win32' ? `${tool}.exe` : tool);
    return platform === 'win32' ? `${tool}.exe` : tool;
  }

  // Bundled sidecar tools directory (e.g. desktop app resources/bin).
  const binDir = env.MUSE_BIN_DIR?.trim();
  if (binDir) {
    for (const name of candidateFileNames(tool, platform)) {
      const full = p.join(binDir, name);
      if (exists(full)) return full;
    }
  }

  // Fallback to PATH command name. On Windows 10+, built-in `tar.exe` is libarchive bsdtar.
  if (tool === 'bsdtar' && platform === 'win32') return 'tar.exe';
  return tool;
}

/** Returns candidate extractor commands for `7z` on PATH/bundled (checks bundled first, then 7zz/7z). */
export function resolve7zCandidates(
  opts: { env?: BinEnv; platform?: NodeJS.Platform; exists?: (p: string) => boolean } = {},
): string[] {
  const primary = resolveBin('7z', opts);
  const out = [primary];
  for (const fallback of ['7zz', '7z']) {
    if (!out.includes(fallback)) out.push(fallback);
  }
  return out;
}
