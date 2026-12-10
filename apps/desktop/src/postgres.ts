// Managed Embedded PostgreSQL 17 supervisor for Muse 360 Desktop.
// Handles first-run initdb, desktop-tuned postgresql.conf, dynamic loopback port fallback,
// stale PID checks, createdb, readiness polling, and graceful pg_ctl shutdown.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export type PostgresManagerOpts = {
  pgBinDir: string;
  pgDataDir: string;
  logDir: string;
  preferredPort?: number;
  externalDatabaseUrl?: string;
  platform?: NodeJS.Platform;
  onStatus?: (message: string) => void;
};

export type StartedPostgres = {
  databaseUrl: string;
  managed: boolean;
  port?: number;
  pgBinDir?: string;
  stop: () => Promise<void>;
};

const PG_USER = 'muse';
const PG_DB = 'muse';
const DEFAULT_PG_PORT = 54329;

function pgExe(pgBinDir: string, name: string, platform: NodeJS.Platform): string {
  return join(pgBinDir, platform === 'win32' ? `${name}.exe` : name);
}

/** Finds a free localhost TCP port, trying `preferred` first and falling back to an OS-assigned ephemeral port. */
export async function findFreePort(preferred: number, host = '127.0.0.1'): Promise<number> {
  const tryPort = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const srv = createServer();
      srv.unref();
      srv.once('error', reject);
      srv.listen(port, host, () => {
        const addr = srv.address();
        const bound = typeof addr === 'object' && addr ? addr.port : port;
        srv.close(() => resolve(bound));
      });
    });

  try {
    return await tryPort(preferred);
  } catch {
    return await tryPort(0);
  }
}

/** Generates desktop-tuned PostgreSQL 17 configuration written to `<pgDataDir>/muse-desktop.conf`. */
export function buildPostgresConfig(port: number, logDir: string, platform: NodeJS.Platform = process.platform): string {
  const escapedLog = logDir.replace(/\\/g, '/').replace(/'/g, "''");
  const lines = [
    '# Managed by Muse 360 Desktop — regenerated on startup',
    `listen_addresses = '127.0.0.1'`,
    `port = ${port}`,
    `max_connections = 40`,
    `shared_buffers = '128MB'`,
    `work_mem = '8MB'`,
    `maintenance_work_mem = '64MB'`,
    `effective_cache_size = '512MB'`,
    `synchronous_commit = on`,
    `log_destination = 'stderr'`,
    `logging_collector = on`,
    `log_directory = '${escapedLog}'`,
    `log_filename = 'postgres.log'`,
    `log_truncate_on_rotation = on`,
    `log_rotation_age = 1d`,
    `log_rotation_size = 10MB`,
    `lc_messages = 'C'`,
  ];
  if (platform === 'win32') {
    lines.push(`dynamic_shared_memory_type = 'windows'`);
  }
  return lines.join('\n') + '\n';
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Checks for a stale postmaster.pid left behind after an unclean OS shutdown/power loss. */
async function checkStalePid(pgDataDir: string): Promise<void> {
  const pidFile = join(pgDataDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;
  const content = await readFile(pidFile, 'utf8').catch(() => '');
  const firstLine = Number.parseInt(content.split(/\r?\n/)[0] ?? '', 10);
  if (Number.isInteger(firstLine) && !isPidAlive(firstLine)) {
    // Only remove postmaster.pid if the recorded PID is provably dead so pg_ctl can cleanly run WAL recovery.
    await unlink(pidFile).catch(() => undefined);
  }
}

async function ensureConfigIncluded(pgDataDir: string): Promise<void> {
  const mainConf = join(pgDataDir, 'postgresql.conf');
  const includeLine = "include_if_exists = 'muse-desktop.conf'";
  const existing = await readFile(mainConf, 'utf8').catch(() => '');
  if (!existing.includes(includeLine)) {
    await writeFile(mainConf, `${existing.trimEnd()}\n${includeLine}\n`, 'utf8');
  }
}

function pgEnv(pgBinDir: string, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', PGCLIENTENCODING: 'UTF8' };
  const pgLibDir = join(pgBinDir, '..', 'lib');
  if (platform === 'linux') {
    env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${pgLibDir}:${env.LD_LIBRARY_PATH}` : pgLibDir;
  } else if (platform === 'darwin') {
    env.DYLD_LIBRARY_PATH = env.DYLD_LIBRARY_PATH ? `${pgLibDir}:${env.DYLD_LIBRARY_PATH}` : pgLibDir;
  } else if (platform === 'win32') {
    env.PATH = `${pgBinDir};${pgLibDir};${env.PATH ?? ''}`;
  }
  return env;
}

/** Starts managed PostgreSQL 17 (or passes through an external DATABASE_URL when configured). */
export async function startPostgres(opts: PostgresManagerOpts): Promise<StartedPostgres> {
  const external = opts.externalDatabaseUrl?.trim() || process.env.DATABASE_URL?.trim();
  if (external) {
    opts.onStatus?.('Using external PostgreSQL database…');
    return {
      databaseUrl: external,
      managed: false,
      pgBinDir: existsSync(opts.pgBinDir) ? opts.pgBinDir : undefined,
      stop: async () => {},
    };
  }

  const platform = opts.platform ?? process.platform;
  const initdb = pgExe(opts.pgBinDir, 'initdb', platform);
  const pgCtl = pgExe(opts.pgBinDir, 'pg_ctl', platform);
  const pgIsReady = pgExe(opts.pgBinDir, 'pg_isready', platform);
  const createdb = pgExe(opts.pgBinDir, 'createdb', platform);

  if (!existsSync(pgCtl) || !existsSync(initdb)) {
    throw new Error(
      `Bundled PostgreSQL 17 binaries were not found in ${opts.pgBinDir}. Reinstall Muse 360 or configure an external DATABASE_URL.`,
    );
  }

  await mkdir(opts.pgDataDir, { recursive: true });
  await mkdir(opts.logDir, { recursive: true });
  const env = pgEnv(opts.pgBinDir, platform);

  // 1. First-run cluster initialization
  const pgVersionFile = join(opts.pgDataDir, 'PG_VERSION');
  const firstRun = !existsSync(pgVersionFile);
  if (firstRun) {
    opts.onStatus?.('Initializing PostgreSQL 17 database…');
    await execFileP(
      initdb,
      ['-D', opts.pgDataDir, '-U', PG_USER, '--auth=trust', '--encoding=UTF8', '--no-locale'],
      { env, timeout: 60_000 },
    );
  } else {
    const major = (await readFile(pgVersionFile, 'utf8')).trim();
    if (major !== '17') {
      throw new Error(
        `Existing database in ${opts.pgDataDir} is PostgreSQL ${major}, expected PostgreSQL 17. Back up or point DATABASE_URL at your existing cluster.`,
      );
    }
  }

  // 2. Clean stale PID (if crashed previously) and pick an available localhost port
  await checkStalePid(opts.pgDataDir);
  const port = await findFreePort(opts.preferredPort ?? DEFAULT_PG_PORT);
  await ensureConfigIncluded(opts.pgDataDir);
  await writeFile(join(opts.pgDataDir, 'muse-desktop.conf'), buildPostgresConfig(port, opts.logDir, platform), 'utf8');

  // 3. Prepare cleanup handler before starting PostgreSQL so partial startup failures never orphan postmaster.
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      await execFileP(pgCtl, ['-D', opts.pgDataDir, '-m', 'fast', '-w', '-t', '15', 'stop'], { env, timeout: 20_000 });
    } catch {
      // Fallback immediate stop if fast shutdown timed out
      await execFileP(pgCtl, ['-D', opts.pgDataDir, '-m', 'immediate', 'stop'], { env, timeout: 5000 }).catch(() => undefined);
    }
  };

  // 4. Start PostgreSQL 17
  opts.onStatus?.('Starting PostgreSQL 17…');
  const pgBootLog = join(opts.logDir, 'pg_ctl.log');
  await execFileP(
    pgCtl,
    ['-D', opts.pgDataDir, '-l', pgBootLog, '-w', '-t', '30', 'start'],
    { env, timeout: 45_000 },
  );

  try {
    // 5. Wait until pg_isready confirms accepting connections
    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        await execFileP(pgIsReady, ['-h', '127.0.0.1', '-p', String(port), '-U', PG_USER], { env, timeout: 3000 });
        ready = true;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!ready) {
      throw new Error(`PostgreSQL 17 did not become ready on 127.0.0.1:${port}. Check ${pgBootLog}.`);
    }

    // 6. Ensure the `muse` database exists (idempotent)
    try {
      await execFileP(
        createdb,
        ['-h', '127.0.0.1', '-p', String(port), '-U', PG_USER, PG_DB],
        { env, timeout: 15_000 },
      );
    } catch (err) {
      const stderr = String((err as { stderr?: string }).stderr ?? '');
      if (!/already exists/i.test(stderr)) {
        throw new Error(`Failed creating "${PG_DB}" database: ${stderr || (err as Error).message}`);
      }
    }
  } catch (err) {
    await stop().catch(() => undefined);
    throw err;
  }

  return {
    databaseUrl: `postgres://${PG_USER}@127.0.0.1:${port}/${PG_DB}`,
    managed: true,
    port,
    pgBinDir: opts.pgBinDir,
    stop,
  };
}
