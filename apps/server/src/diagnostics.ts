// Live in-memory log ring buffer (with SSE fan-out), redacted support diagnostics export, and GitHub release update checker.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type pg from 'pg';
import { resolveBin } from './bins.ts';
import { getSetting, logHook, publish, setSetting } from './jobs.ts';
import { ffprobeAvailable } from './mediainfo.ts';
import { resolveServerAsset } from './paths.ts';

const execFileAsync = promisify(execFile);

export type LogLevel = 'info' | 'warn' | 'error';

export type LogEntry = {
  id: number;
  at: string;
  level: LogLevel;
  source: string;
  message: string;
  data?: Record<string, unknown>;
};

const MAX_LOGS = 500;
let seq = 0;
const ring: LogEntry[] = [];

const SECRET_TEXT_PATTERNS: [RegExp, string][] = [
  // A signed stream address and an OpenSubsonic call are a sign-in in themselves: nothing after the `?` is kept.
  [/(\/api(?:\/v1)?\/video\/signed\/[^?\s"']+\?)[^\s"']+/gi, '$1[REDACTED]'],
  [/(\/rest\/[\w.]+\?)[^\s"']+/gi, '$1[REDACTED]'],
  [/([?&](?:apikey|api_key|key|token|access_token|refresh_token|x-plex-token|password|pass|secret|sig|signature|st|code)=)[^&\s]+/gi, '$1[REDACTED]'],
  // A signed address inside another address: nothing after its encoded `?` is kept (its parameters are one letter each).
  [/(video%(?:25)*2Fsigned%(?:25)*2F(?:(?!%(?:25)*3F)[^\s"'&])+%(?:25)*3F)[^&\s"']+/gi, '$1[REDACTED]'],
  // The same inside an address that is itself a value in another address or message, so percent-encoded
  // (`%3Fsig%3D...%26token%3D...`), once or more than once (`%253F`).
  [/(%(?:25)*(?:3F|26)(?:apikey|api_key|key|token|access_token|refresh_token|x-plex-token|password|pass|secret|sig|signature|st|code)%(?:25)*3D)(?:(?!%(?:25)*26)[^&\s"'])+/gi, '$1[REDACTED]'],
  // Tokens as they appear in a JSON body or an object printed into a message.
  // The value runs to the quote it opened with, so an apostrophe inside a password does not end it early.
  [/(["']?(?:accessToken|refreshToken|access_token|refresh_token|apiKey|api_key|clientSecret|client_secret|secret|deviceCode|userCode|password|token|x-api-key)["']?\s*[:=]\s*)(["'])(?:(?!\2).)+/gi, '$1$2[REDACTED]'],
  // The same names with a bare value in running text: `token=abc`, `api_key=abc`, `apikey: abc`. A value that opens
  // with a quote was dealt with above, and one already redacted is left as it is.
  [/\b([\w-]{0,24}(?:token|api_?key|password|passwd|secret)["']?\s*[=:]\s*)(?!["'[])[^\s&,;"']+/gi, '$1[REDACTED]'],
  [/((?:https?|postgres(?:ql)?):\/\/)[^:@\s/]+:[^@\s/]+@/gi, '$1[REDACTED]@'],
  [/\b((?:set-)?cookie)["']?\s*[:=]\s*[^\r\n]+/gi, '$1=[REDACTED]'],
  [/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]'],
  // Whatever scheme follows `Authorization:` (Bearer, Basic, a media server's own with `Token="..."`), to the end of the line.
  [/(authorization)\s*[:=]\s*[^\r\n]+/gi, '$1=[REDACTED]'],
  [/(x-api-key|x-plex-token|x-emby-token)\s*[:=]\s*\S+/gi, '$1=[REDACTED]'],
];

const MAX_REDACT_INPUT = 8000;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

/** Anonymizes email addresses before sharing support diagnostic bundles. */
export function redactEmails(input: string): string {
  return input.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');
}

/** Scrubs tokens, API keys, passwords, and basic-auth URLs from arbitrary log or error strings. */
export function redactText(input: string): string {
  // Cut first: nothing past the cut is kept anyway, and the patterns then run over a bounded length whatever was sent.
  let out = input.length > MAX_REDACT_INPUT ? input.slice(0, MAX_REDACT_INPUT) : input;
  for (const [pattern, replacement] of SECRET_TEXT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.length > 1200 ? `${out.slice(0, 1200)}…` : out;
}

const SENSITIVE_KEY = /key|token|secret|pass|cookie|auth|email|webhook|vapid|private|url/i;

function redactObject(data?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!data) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (SENSITIVE_KEY.test(k)) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      out[k] = redactText(v);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Appends a sanitized log entry to the in-memory ring buffer and broadcasts it over SSE. */
export function recordLog(level: LogLevel, source: string, message: string, data?: Record<string, unknown>): LogEntry {
  const entry: LogEntry = {
    id: ++seq,
    at: new Date().toISOString(),
    level,
    source: source.slice(0, 60),
    message: redactText(message),
    ...(data ? { data: redactObject(data) } : {}),
  };
  ring.push(entry);
  if (ring.length > MAX_LOGS) ring.splice(0, ring.length - MAX_LOGS);
  publish('log', entry);
  return entry;
}

logHook.record = (level, source, message) => {
  recordLog(level, source, message);
};

export function getLogs(opts: { level?: string; q?: string; limit?: number } = {}): LogEntry[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 200, MAX_LOGS));
  const lvl = opts.level === 'info' || opts.level === 'warn' || opts.level === 'error' ? opts.level : null;
  const q = opts.q?.trim().toLowerCase() ?? '';
  const filtered: LogEntry[] = [];
  for (let i = ring.length - 1; i >= 0 && filtered.length < limit; i--) {
    const e = ring[i]!;
    if (lvl && e.level !== lvl) continue;
    if (q && !e.message.toLowerCase().includes(q) && !e.source.toLowerCase().includes(q)) continue;
    filtered.push(e);
  }
  return filtered;
}

export function clearLogs() {
  ring.length = 0;
}

let cachedVersion: string | undefined;

export function museVersion(): string {
  if (cachedVersion) return cachedVersion;
  try {
    const bundledPkg = resolveServerAsset('package.json');
    const pkgPath = process.env.MUSE_APP_DIR && existsSync(bundledPkg)
      ? bundledPkg
      : fileURLToPath(new URL('../../../package.json', import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    cachedVersion = pkg.version || '0.1.0';
  } catch {
    cachedVersion = '0.1.0';
  }
  return cachedVersion;
}

let ffmpegCheck: Promise<boolean> | undefined;

/** Can ffmpeg be run? One check however many ask at once; a yes is kept, a no is asked again after a minute (a slow start is not a missing ffmpeg). */
export function ffmpegAvailable(): Promise<boolean> {
  return (ffmpegCheck ??= execFileAsync(resolveBin('ffmpeg'), ['-version'], { timeout: 3000 }).then(() => true, () => {
    setTimeout(() => { ffmpegCheck = undefined; }, 60_000).unref();
    return false;
  }));
}

/** Builds a strictly secret-free support diagnostics bundle for bug reports. */
export async function buildRedactedDiagnostics(db: pg.Pool) {
  const [
    ffprobe,
    ffmpeg,
    migrationsRes,
    countsRes,
    indexersRes,
    clientsRes,
    serversRes,
    rootsRes,
    failedJobsRes,
  ] = await Promise.all([
    ffprobeAvailable(),
    ffmpegAvailable(),
    db.query<{ name: string }>(`select name from schema_migration order by name`).catch(() => ({ rows: [] as { name: string }[] })),
    db.query<{
      works: number; movies: number; series: number; music: number; files: number;
      users: number; pending_requests: number; open_attention: number;
    }>(
      `select
         (select count(*)::int from work where added_at is not null and status = 'active') as works,
         (select count(*)::int from work where added_at is not null and status = 'active' and kind = 'movie') as movies,
         (select count(*)::int from work where added_at is not null and status = 'active' and kind = 'series') as series,
         (select count(*)::int from work where added_at is not null and status = 'active' and kind in ('artist', 'album')) as music,
         (select count(*)::int from file) as files,
         (select count(*)::int from app_user) as users,
         (select count(*)::int from request where status = 'pending') as pending_requests,
         (select count(*)::int from attention where resolved_at is null) as open_attention`,
    ),
    db.query<{ implementation: string; enabled: boolean; failures: number; latency_ms: number | null; disabled_until: string | null }>(
      `select implementation, enabled, failures, latency_ms, disabled_until from indexer order by priority, implementation`,
    ),
    db.query<{ implementation: string; enabled: boolean }>(
      `select implementation, enabled from download_client order by implementation`,
    ),
    db.query<{ kind: string }>(`select kind from media_server order by kind`),
    db.query<{ kind: string; path: string }>(`select kind, path from root_folder order by kind`),
    db.query<{ kind: string; attempts: number; finished_at: string | null; error: string | null }>(
      `select kind, attempts, finished_at, error from job where status = 'failed' order by finished_at desc nulls last limit 20`,
    ),
  ]);

  const now = Date.now();
  const rootFolders = await Promise.all(rootsRes.rows.map(async (r, i) => {
    try {
      const s = await statfs(r.path);
      const totalBytes = Number(s.blocks) * Number(s.bsize);
      const freeBytes = Number(s.bavail) * Number(s.bsize);
      return { slot: i + 1, kind: r.kind, exists: true, totalBytes, freeBytes };
    } catch {
      return { slot: i + 1, kind: r.kind, exists: false, totalBytes: 0, freeBytes: 0 };
    }
  }));

  const counts = countsRes.rows[0]!;
  return {
    generatedAt: new Date().toISOString(),
    redacted: true,
    app: {
      name: 'Muse 360',
      version: museVersion(),
      workerEnabled: process.env.MUSE_WORKER !== 'off',
    },
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      uptimeSeconds: Math.round(process.uptime()),
      memoryRssBytes: process.memoryUsage().rss,
      heapUsedBytes: process.memoryUsage().heapUsed,
    },
    tools: {
      ffprobeAvailable: ffprobe,
      ffmpegAvailable: ffmpeg,
    },
    database: {
      migrationsApplied: migrationsRes.rows.length,
      latestMigration: migrationsRes.rows.at(-1)?.name ?? null,
    },
    counts: {
      works: counts.works,
      movies: counts.movies,
      series: counts.series,
      music: counts.music,
      files: counts.files,
      users: counts.users,
      pendingRequests: counts.pending_requests,
      openAttention: counts.open_attention,
    },
    integrations: {
      indexers: indexersRes.rows.map((r) => ({
        implementation: r.implementation,
        enabled: r.enabled,
        failures: r.failures,
        latencyMs: r.latency_ms,
        failing: Boolean(r.enabled && r.disabled_until && Date.parse(r.disabled_until) > now),
      })),
      downloadClients: clientsRes.rows,
      mediaServers: serversRes.rows.map((r) => ({ kind: r.kind })),
      rootFolders,
    },
    recentFailedJobs: failedJobsRes.rows.map((j) => ({
      kind: j.kind,
      attempts: j.attempts,
      finishedAt: j.finished_at,
      error: j.error ? redactEmails(redactText(j.error)) : null,
    })),
    recentLogs: getLogs({ limit: 100 }).map((entry) => ({
      ...entry,
      message: redactEmails(entry.message),
      ...(entry.data
        ? {
            data: Object.fromEntries(
              Object.entries(entry.data).map(([k, v]) => [k, typeof v === 'string' ? redactEmails(v) : v]),
            ),
          }
        : {}),
    })),
  };
}

// ---------- Release Update Notifier ----------

export type UpdateStatus = {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  releaseName: string | null;
  publishedAt: string | null;
  checkedAt: string;
  error?: string;
};

/** Returns > 0 if `b` is newer than `a`, 0 if equal, < 0 if `a` is newer. */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => v.trim().replace(/^v/i, '').split('-')[0]!.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

const RELEASE_CACHE_TTL_MS = 24 * 60 * 60_000;
const RELEASE_REPO = 'adamtaylor152/muse';

export async function checkReleaseUpdate(
  db: pg.Pool,
  fetchImpl: typeof fetch = fetch,
  opts: { fresh?: boolean; currentVersion?: string } = {},
): Promise<UpdateStatus> {
  const current = opts.currentVersion ?? museVersion();
  const cached = await getSetting<UpdateStatus>(db, 'system.latestRelease');
  if (
    !opts.fresh
    && cached
    && cached.checkedAt
    && Date.now() - Date.parse(cached.checkedAt) < RELEASE_CACHE_TTL_MS
  ) {
    return {
      ...cached,
      currentVersion: current,
      updateAvailable: Boolean(cached.latestVersion && compareSemver(current, cached.latestVersion) > 0),
    };
  }

  const checkedAt = new Date().toISOString();
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `Muse360/${current}`,
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      const status: UpdateStatus = {
        currentVersion: current,
        latestVersion: cached?.latestVersion ?? null,
        updateAvailable: Boolean(cached?.latestVersion && compareSemver(current, cached.latestVersion) > 0),
        releaseUrl: cached?.releaseUrl ?? `https://github.com/${RELEASE_REPO}/releases`,
        releaseName: cached?.releaseName ?? null,
        publishedAt: cached?.publishedAt ?? null,
        checkedAt,
        error: res.status === 404 ? 'No published releases yet' : `GitHub returned HTTP ${res.status}`,
      };
      await setSetting(db, 'system.latestRelease', status);
      return status;
    }
    const body = (await res.json()) as { tag_name?: string; name?: string; html_url?: string; published_at?: string };
    const latestVersion = body.tag_name?.replace(/^v/i, '').trim() || null;
    const status: UpdateStatus = {
      currentVersion: current,
      latestVersion,
      updateAvailable: Boolean(latestVersion && compareSemver(current, latestVersion) > 0),
      releaseUrl: body.html_url || `https://github.com/${RELEASE_REPO}/releases`,
      releaseName: body.name || body.tag_name || null,
      publishedAt: body.published_at || null,
      checkedAt,
    };
    await setSetting(db, 'system.latestRelease', status);
    return status;
  } catch (err) {
    return {
      currentVersion: current,
      latestVersion: cached?.latestVersion ?? null,
      updateAvailable: Boolean(cached?.latestVersion && compareSemver(current, cached.latestVersion) > 0),
      releaseUrl: cached?.releaseUrl ?? `https://github.com/${RELEASE_REPO}/releases`,
      releaseName: cached?.releaseName ?? null,
      publishedAt: cached?.publishedAt ?? null,
      checkedAt,
      error: (err as Error).message,
    };
  }
}
