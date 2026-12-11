// Supervises the bundled Muse 360 Node 24 server process, streams rolling logs, polls /api/health, and shuts down cleanly.
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, type WriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DesktopDirs, ResourcePaths } from './paths.ts';
import { findFreePort } from './postgres.ts';
import type { DesktopSettings } from './settings.ts';

export type ServerSupervisorOpts = {
  dirs: DesktopDirs;
  resources: ResourcePaths;
  settings: DesktopSettings;
  databaseUrl: string;
  pgBinDir?: string;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
};

export type StartedServer = {
  port: number;
  host: string;
  url: string;
  logFile: string;
  /** Stops the server child process. Resolves `true` on clean exit, `false` on forced kill or error exit. */
  stop: () => Promise<boolean>;
};

/** Constructs the isolated environment passed to the bundled Muse 360 Node 24 server process. */
export function buildServerEnv(opts: {
  dirs: DesktopDirs;
  resources: ResourcePaths;
  databaseUrl: string;
  pgBinDir?: string;
  port: number;
  host: string;
  baseEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const base = opts.baseEnv ?? process.env;
  const implicitConfigDir = !base.MUSE_CONFIG_DIR && !base.MUSE_DATA_DIR;
  return {
    ...base,
    NODE_ENV: 'production',
    MUSE_DESKTOP: '1',
    MUSE_APP_DIR: opts.resources.serverDir,
    MUSE_BIN_DIR: opts.resources.binDir,
    MUSE_CONFIG_DIR: opts.dirs.configDir,
    ...(implicitConfigDir ? { MUSE_CONFIG_DIR_IMPLICIT: '1' } : {}),
    MUSE_DATA_DIR: opts.dirs.dataDir,
    MUSE_CACHE_DIR: opts.dirs.cacheDir,
    MUSE_LOG_DIR: opts.dirs.logDir,
    WEB_DIR: opts.resources.webDir,
    DATABASE_URL: opts.databaseUrl,
    ...(opts.pgBinDir ? { PG_BIN: opts.pgBinDir } : {}),
    HOST: opts.host,
    PORT: String(opts.port),
  };
}

async function waitForHealth(
  url: string,
  child: ChildProcess,
  getSpawnError: () => Error | null,
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let exitReason: string | null = null;
  const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
    exitReason = `Muse 360 server exited prematurely (code=${code ?? 'null'}, signal=${sig ?? 'null'})`;
  };
  const onError = (err: Error) => {
    exitReason = `Failed to launch Muse 360 server: ${err.message}`;
  };
  child.once('exit', onExit);
  child.once('error', onError);

  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Muse 360 server startup aborted');
      const spawnErr = getSpawnError();
      if (spawnErr) throw new Error(`Failed to launch Muse 360 server: ${spawnErr.message}`);
      if (exitReason) throw new Error(exitReason);
      try {
        const fetchSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(1500)])
          : AbortSignal.timeout(1500);
        const res = await fetch(`${url}/api/health`, { signal: fetchSignal });
        if (res.ok) return;
      } catch {
        if (signal?.aborted) throw new Error('Muse 360 server startup aborted');
        // Server still running migrations or binding port
      }
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 250);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    throw new Error(`Muse 360 server did not respond on ${url}/api/health within ${timeoutMs / 1000}s`);
  } finally {
    child.off('exit', onExit);
    child.off('error', onError);
  }
}

export async function startServer(opts: ServerSupervisorOpts): Promise<StartedServer> {
  if (!existsSync(opts.resources.serverEntry)) {
    throw new Error(`Server bundle not found at ${opts.resources.serverEntry}. Run the desktop build first.`);
  }

  await mkdir(opts.dirs.logDir, { recursive: true });
  await mkdir(opts.dirs.configDir, { recursive: true });
  await mkdir(opts.dirs.cacheDir, { recursive: true });

  const host = opts.settings.lanAccess ? '0.0.0.0' : '127.0.0.1';
  const port = await findFreePort(opts.settings.port, '127.0.0.1');
  const url = `http://127.0.0.1:${port}`;
  const logFile = join(opts.dirs.logDir, 'server.log');
  const logStream: WriteStream = createWriteStream(logFile, { flags: 'a' });
  logStream.write(`\n--- Muse 360 Server starting at ${new Date().toISOString()} on ${host}:${port} ---\n`);

  const env = buildServerEnv({
    dirs: opts.dirs,
    resources: opts.resources,
    databaseUrl: opts.databaseUrl,
    pgBinDir: opts.pgBinDir,
    port,
    host,
  });

  opts.onStatus?.('Running migrations and starting Muse 360…');
  const child = spawn(opts.resources.nodeBin, [opts.resources.serverEntry], {
    cwd: opts.resources.serverDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  child.stdout?.pipe(logStream, { end: false });
  child.stderr?.pipe(logStream, { end: false });

  let logClosed = false;
  const closeLogStream = () => {
    if (logClosed) return;
    logClosed = true;
    if (!logStream.writableEnded) logStream.end();
  };

  let stopping = false;
  let exited = false;
  let spawnError: Error | null = null;
  child.once('error', (err) => {
    spawnError = err;
    if (!logClosed && !logStream.writableEnded) {
      logStream.write(`--- Muse 360 Server failed to spawn: ${err.message} ---\n`);
    }
    closeLogStream();
  });

  child.on('exit', (code, signal) => {
    exited = true;
    if (!logClosed && !logStream.writableEnded) {
      logStream.write(`--- Muse 360 Server exited (code=${code ?? 'null'}, signal=${signal ?? 'null'}) ---\n`);
    }
    closeLogStream();
    if (!stopping) opts.onUnexpectedExit?.(code, signal);
  });

  let stopPromise: Promise<boolean> | null = null;
  const stop = (): Promise<boolean> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    stopPromise = (async () => {
      if (spawnError) {
        closeLogStream();
        return false;
      }
      if (exited || child.exitCode !== null || child.killed) {
        closeLogStream();
        return child.exitCode === 0;
      }

      const clean = await new Promise<boolean>((resolve) => {
        const killTimer = setTimeout(() => {
          try { child.kill(process.platform === 'win32' ? undefined : 'SIGKILL'); } catch { /* exited */ }
          resolve(false);
        }, 6000);
        killTimer.unref();

        child.once('exit', (code, signal) => {
          clearTimeout(killTimer);
          resolve(code === 0 && signal === null);
        });

        // Prefer clean IPC shutdown (works reliably on Windows + macOS + Linux), followed by SIGTERM.
        if (child.connected) {
          try { child.send({ type: 'shutdown' }); } catch { /* ignore */ }
        }
        if (process.platform !== 'win32') {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
        }
      });
      closeLogStream();
      return clean;
    })();
    return stopPromise;
  };

  try {
    await waitForHealth(url, child, () => spawnError, opts.signal, 90_000);
  } catch (err) {
    await stop().catch(() => false);
    closeLogStream();
    throw err;
  }

  return { port, host, url, logFile, stop };
}
