// Persistent desktop application settings (port, LAN sharing, launch at login, external PostgreSQL override, window bounds).
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';

export type WindowBounds = { x?: number; y?: number; width: number; height: number; maximized?: boolean };

export type DesktopSettings = {
  port: number;
  lanAccess: boolean;
  startAtLogin: boolean;
  externalDatabaseUrl: string;
  autoCheckUpdates: boolean;
  minimizeToTrayOnClose: boolean;
  windowBounds: WindowBounds;
};

export const DEFAULT_SETTINGS: DesktopSettings = {
  port: 4000,
  lanAccess: false,
  startAtLogin: true,
  externalDatabaseUrl: '',
  autoCheckUpdates: true,
  minimizeToTrayOnClose: true,
  windowBounds: { width: 1380, height: 880 },
};

export function sanitizeSettings(raw: unknown): DesktopSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const port = typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port >= 1024 && obj.port <= 65535
    ? obj.port
    : DEFAULT_SETTINGS.port;
  const wb = obj.windowBounds && typeof obj.windowBounds === 'object' ? (obj.windowBounds as Record<string, unknown>) : {};
  const width = typeof wb.width === 'number' && wb.width >= 640 ? Math.round(wb.width) : DEFAULT_SETTINGS.windowBounds.width;
  const height = typeof wb.height === 'number' && wb.height >= 480 ? Math.round(wb.height) : DEFAULT_SETTINGS.windowBounds.height;

  return {
    port,
    lanAccess: typeof obj.lanAccess === 'boolean' ? obj.lanAccess : DEFAULT_SETTINGS.lanAccess,
    startAtLogin: typeof obj.startAtLogin === 'boolean' ? obj.startAtLogin : DEFAULT_SETTINGS.startAtLogin,
    externalDatabaseUrl: typeof obj.externalDatabaseUrl === 'string' ? obj.externalDatabaseUrl.trim() : '',
    autoCheckUpdates: typeof obj.autoCheckUpdates === 'boolean' ? obj.autoCheckUpdates : DEFAULT_SETTINGS.autoCheckUpdates,
    minimizeToTrayOnClose: typeof obj.minimizeToTrayOnClose === 'boolean' ? obj.minimizeToTrayOnClose : DEFAULT_SETTINGS.minimizeToTrayOnClose,
    windowBounds: {
      ...(typeof wb.x === 'number' ? { x: Math.round(wb.x) } : {}),
      ...(typeof wb.y === 'number' ? { y: Math.round(wb.y) } : {}),
      width,
      height,
      ...(typeof wb.maximized === 'boolean' ? { maximized: wb.maximized } : {}),
    },
  };
}

export async function loadSettings(filePath: string): Promise<DesktopSettings> {
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8'));
    return sanitizeSettings(raw);
  } catch {
    return { ...DEFAULT_SETTINGS, windowBounds: { ...DEFAULT_SETTINGS.windowBounds } };
  }
}

const saveQueues = new Map<string, Promise<void>>();
let tmpSeq = 0;

export function saveSettings(filePath: string, settings: DesktopSettings): Promise<void> {
  const key = resolve(filePath);
  const prev = saveQueues.get(key) ?? Promise.resolve();
  const payload = JSON.stringify(sanitizeSettings(settings), null, 2) + '\n';
  const run = prev.catch(() => undefined).then(async () => {
    await mkdir(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
    try {
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, filePath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  });
  const tracked = run.finally(() => {
    if (saveQueues.get(key) === tracked) saveQueues.delete(key);
  });
  saveQueues.set(key, tracked);
  return tracked;
}

/** Finds the primary non-internal IPv4 address for LAN / Mobile PWA sharing. */
export function primaryLanIp(): string | null {
  const nets = networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const info of entries ?? []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return null;
}

export function lanUrlFor(port: number, lanAccess: boolean): string | null {
  if (!lanAccess) return null;
  const ip = primaryLanIp();
  return ip ? `http://${ip}:${port}` : null;
}
