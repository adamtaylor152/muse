import { EventEmitter } from 'node:events';
import { runOwnSchedules, scheduleRules } from './schedules.ts';
import { parseCooldownUntilMs } from '@muse/metadata';
import type pg from 'pg';
import { sanitizeErrorMessage } from './secrets.ts';

export type Db = pg.Pool | pg.ClientBase;
export type HandlerMeta = { attempts: number; maxAttempts: number };
export type HandlerResult = void | { rescheduleAfterMs?: number };
export type Handler = (payload: Record<string, unknown>, meta?: HandlerMeta) => Promise<HandlerResult>;

// ---------- Live events (SSE fan-out) ----------
export const events = new EventEmitter();
events.setMaxListeners(0);
export const publish = (type: string, data: unknown) => events.emit('event', { type, data });
export const logHook: { record?: (level: 'info' | 'warn' | 'error', source: string, message: string) => void } = {};

// ---------- Jobs: a small Postgres queue (SKIP LOCKED) ----------
// ponytail: single-process worker; pg-boss or LISTEN/NOTIFY if several MUSE instances ever share a database.
/** Higher runs first. Urgent: what a person is waiting on (downloads, imports). Bulk: work that can take hours after a big import. */
const PRIORITY: Record<string, number> = {
  'check-queue': 10, 'import-download': 10, 'apply-import': 10, 'scan-folder': 10,
  'backfill-metadata': -4, 'refresh-metadata': -5, 'identify-artist': -10, 'sync-albums': -10, 'sync-episodes': -11, 'sync-album-tracks': -11,
  'probe-work': -15, 'index-streams': -16, 'analyze-video': -17, 'analyze-audio-file': -12, 'analyze-audio': -18, 'spotify-import': -14,
};

/** Video metadata job kinds that run serially so concurrent workers don't race each other. */
const METADATA_JOB_KINDS = ['backfill-metadata', 'refresh-metadata', 'sync-episodes'] as const;
/** Live-TMDB video metadata jobs that pause globally during an upstream TMDB cooldown. `backfill-metadata` stays eligible for zero-quota cacheOnly sweeps, and `sync-episodes` stays eligible for TVDB-backed shows (deferring TMDB-only shows individually). */
const LIVE_METADATA_JOB_KINDS = ['refresh-metadata'] as const;
const METADATA_JOB_SET = new Set<string>(METADATA_JOB_KINDS);
/** Music metadata job kinds that share a dedicated MusicBrainz/music cooldown and run serially (1 at a time) so large music libraries never flood upstream. */
const MUSIC_METADATA_JOB_KINDS = ['identify-artist', 'sync-albums', 'sync-album-tracks', 'sync-artists'] as const;
const MUSIC_METADATA_JOB_SET = new Set<string>(MUSIC_METADATA_JOB_KINDS);
const ALL_METADATA_JOB_SET = new Set<string>([...METADATA_JOB_KINDS, ...MUSIC_METADATA_JOB_KINDS]);
const metadataCooldownByDb = new WeakMap<pg.Pool, number>();
const tvdbCooldownByDb = new WeakMap<pg.Pool, number>();
const musicCooldownByDb = new WeakMap<pg.Pool, number>();
const metadataStreakByDb = new WeakMap<pg.Pool, number>();
const musicStreakByDb = new WeakMap<pg.Pool, number>();
const MAX_EXPLICIT_COOLDOWN_MS = 24 * 60 * 60_000;
const MAX_TRANSIENT_BACKOFF_SEC = 900;

export function setMetadataCooldown(db: pg.Pool, waitMs: number) {
  const until = Date.now() + Math.max(1000, Math.min(waitMs, MAX_EXPLICIT_COOLDOWN_MS));
  const cur = metadataCooldownByDb.get(db) ?? 0;
  if (until > cur) metadataCooldownByDb.set(db, until);
}

export function metadataCooldownRemainingMs(db: pg.Pool): number {
  const until = metadataCooldownByDb.get(db) ?? 0;
  return Math.max(0, until - Date.now());
}

export function clearMetadataCooldown(db: pg.Pool) {
  metadataCooldownByDb.delete(db);
  metadataStreakByDb.delete(db);
}

export function setTvdbCooldown(db: pg.Pool, waitMs: number) {
  const until = Date.now() + Math.max(1000, Math.min(waitMs, MAX_EXPLICIT_COOLDOWN_MS));
  const cur = tvdbCooldownByDb.get(db) ?? 0;
  if (until > cur) tvdbCooldownByDb.set(db, until);
}

export function tvdbCooldownRemainingMs(db: pg.Pool): number {
  const until = tvdbCooldownByDb.get(db) ?? 0;
  return Math.max(0, until - Date.now());
}

export function clearTvdbCooldown(db: pg.Pool) {
  tvdbCooldownByDb.delete(db);
}

export function setMusicMetadataCooldown(db: pg.Pool, waitMs: number) {
  const until = Date.now() + Math.max(1000, Math.min(waitMs, MAX_EXPLICIT_COOLDOWN_MS));
  const cur = musicCooldownByDb.get(db) ?? 0;
  if (until > cur) musicCooldownByDb.set(db, until);
}

export function musicMetadataCooldownRemainingMs(db: pg.Pool): number {
  const until = musicCooldownByDb.get(db) ?? 0;
  return Math.max(0, until - Date.now());
}

export function clearMusicMetadataCooldown(db: pg.Pool) {
  musicCooldownByDb.delete(db);
  musicStreakByDb.delete(db);
}

/** Recognizes TVDB-specific rate-limit / cooldown errors so TVDB throttling never pauses TMDB metadata jobs. */
export function isTvdbRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { provider?: unknown; url?: unknown; message?: unknown; body?: unknown };
  if (e.provider === 'tvdb') return true;
  const text = `${typeof e.url === 'string' ? e.url : ''} ${typeof e.message === 'string' ? e.message : ''} ${typeof e.body === 'string' ? e.body : ''}`;
  return /\btvdb\b|thetvdb\.com|\/v1\/tvdb\//i.test(text);
}

/** Recognizes transient upstream rate-limit / unavailable errors that should pause & re-queue rather than permanently failing metadata jobs. */
export function transientRateLimitDelaySec(err: unknown, kind: string): number | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { status?: unknown; statusCode?: unknown; retryAfterSec?: unknown; cooldownUntilMs?: unknown; body?: unknown; message?: unknown };
  const status = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : undefined;
  const msg = typeof e.message === 'string' ? e.message : '';
  const body = typeof e.body === 'string' ? e.body : '';
  const isMeta = ALL_METADATA_JOB_SET.has(kind);
  const isRateLimited = status === 429
    || (isMeta && (status === 503 || status === 502 || status === 504))
    || (isMeta && status === 403 && /temporarily blocked|rate limit|aggregator|metadata/i.test(msg))
    || (isMeta && /\bHTTP (?:429|502|503|504)\b|temporarily rate limited|temporarily unavailable|currently busy|cooling down until/i.test(msg));
  if (!isRateLimited) return null;
  // Honor explicit provider cooldownUntil timestamps (e.g. daily TMDB quota exhausted until 00:00:05Z) up to 24 hours
  // instead of waking up every 60s for 18+ hours.
  const explicitUntil = typeof e.cooldownUntilMs === 'number' && Number.isFinite(e.cooldownUntilMs) && e.cooldownUntilMs > Date.now()
    ? e.cooldownUntilMs
    : parseCooldownUntilMs(body) ?? parseCooldownUntilMs(msg);
  if (explicitUntil !== undefined) {
    const secs = Math.ceil((explicitUntil - Date.now()) / 1000);
    return Math.max(15, Math.min(24 * 60 * 60, secs));
  }
  const retryAfter = typeof e.retryAfterSec === 'number' && Number.isFinite(e.retryAfterSec) && e.retryAfterSec > 0
    ? e.retryAfterSec
    : status === 403
      ? 180
      : 60;
  return Math.max(15, Math.min(MAX_TRANSIENT_BACKOFF_SEC, Math.ceil(retryAfter)));
}

export async function enqueue(db: Db, kind: string, payload: Record<string, unknown> = {}, opts: { runAfter?: Date; dedupeKey?: string; priority?: number } = {}) {
  // Already queued: keep existing payload keys, move up priority, and merge in new flags (e.g. searchAfter, manual).
  await db.query(
    `insert into job (kind, payload, run_after, dedupe_key, priority) values ($1, $2, coalesce($3, now()), $4, $5)
     on conflict (dedupe_key) where dedupe_key is not null and status in ('queued', 'running')
     do update set priority = greatest(job.priority, excluded.priority), payload = excluded.payload || job.payload`,
    [kind, payload, opts.runAfter ?? null, opts.dedupeKey ?? null, opts.priority ?? PRIORITY[kind] ?? 0],
  );
}

/** Finished jobs are kept a week for troubleshooting, then dropped. */
export async function pruneJobs(db: Db) {
  return (await db.query(`delete from job where status in ('done', 'failed') and finished_at < now() - interval '7 days'`)).rowCount ?? 0;
}

const MAX_ATTEMPTS = 5;

/** Runs one due job if any. Returns false when the queue is empty. */
export async function runOne(db: pg.Pool, handlers: Record<string, Handler>): Promise<boolean> {
  const pausedKinds: string[] = [];
  if (metadataCooldownRemainingMs(db) > 0) pausedKinds.push(...LIVE_METADATA_JOB_KINDS);
  if (musicMetadataCooldownRemainingMs(db) > 0) pausedKinds.push(...MUSIC_METADATA_JOB_KINDS);
  let job: { id: string; kind: string; payload: Record<string, unknown>; attempts: number } | undefined;
  const claimClient = await db.connect();
  try {
    await claimClient.query('begin');
    // Serialize claim checks briefly so single-flight metadata job families never race into double execution.
    await claimClient.query(`select pg_advisory_xact_lock(78341299)`);
    const { rows: [claimed] } = await claimClient.query<{ id: string; kind: string; payload: Record<string, unknown>; attempts: number }>(
      `update job set status = 'running', attempts = attempts + 1
       where id = (
         select id from job
         where status = 'queued' and run_after <= now()
           and not (kind = any ($1::text[]))
           and not (kind = any ($2::text[]) and exists (select 1 from job r where r.status = 'running' and r.kind = any ($2::text[])))
           and not (kind = any ($3::text[]) and exists (select 1 from job r where r.status = 'running' and r.kind = any ($3::text[])))
           and not (kind = 'analyze-video' and exists (select 1 from job r where r.status = 'running' and r.kind = 'analyze-video')) -- one at a time: a pass waiting for another would hold a worker
           and not (kind = 'refresh-metadata' and exists (select 1 from job r where r.kind = 'backfill-metadata' and (r.status = 'running' or (r.status = 'queued' and r.run_after <= now() + interval '10 seconds'))))
         order by priority desc, run_after, id for update skip locked limit 1
       )
       returning id, kind, payload, attempts`,
      [pausedKinds, [...MUSIC_METADATA_JOB_KINDS], [...METADATA_JOB_KINDS]],
    );
    await claimClient.query('commit');
    job = claimed;
  } catch (e) {
    await claimClient.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    claimClient.release();
  }
  if (!job) return false;
  // Results are written only while the job is still 'running', so a job cancelled mid-run stays cancelled.
  try {
    const handler = handlers[job.kind];
    if (!handler) throw new Error(`No handler for job ${job.kind}`);
    const outcome = await handler(job.payload, { attempts: job.attempts, maxAttempts: MAX_ATTEMPTS });
    if (outcome && typeof outcome === 'object' && typeof outcome.rescheduleAfterMs === 'number' && outcome.rescheduleAfterMs > 0) {
      const delaySec = Math.max(1, Math.ceil(outcome.rescheduleAfterMs / 1000));
      await db.query(
        `update job set status = 'queued', attempts = 0, error = null, run_after = now() + make_interval(secs => $2) where id = $1 and status = 'running'`,
        [job.id, delaySec],
      );
    } else {
      await db.query(`update job set status = 'done', finished_at = now(), error = null where id = $1 and status = 'running'`, [job.id]);
    }
    if (METADATA_JOB_SET.has(job.kind)) metadataStreakByDb.delete(db);
    else if (MUSIC_METADATA_JOB_SET.has(job.kind)) musicStreakByDb.delete(db);
  } catch (err) {
    const msg = (err as Error).message;
    const baseDelaySec = transientRateLimitDelaySec(err, job.kind);
    if (baseDelaySec !== null) {
      // Transient 429/502/503/504/rate-limit: do not burn attempts or kill queued metadata jobs; pause matching metadata workers together.
      // When the upstream gave an explicit long cooldownUntil (> 15 min), honor it directly; otherwise apply exponential backoff across consecutive failures.
      const isMusicMeta = MUSIC_METADATA_JOB_SET.has(job.kind);
      const isVideoMeta = METADATA_JOB_SET.has(job.kind);
      const isTvdbOnly = job.kind === 'sync-episodes' && isTvdbRateLimitError(err);
      let rateDelaySec = baseDelaySec;
      if (baseDelaySec <= MAX_TRANSIENT_BACKOFF_SEC && (isMusicMeta || isVideoMeta) && !isTvdbOnly) {
        const streaks = isMusicMeta ? musicStreakByDb : metadataStreakByDb;
        const streak = (streaks.get(db) ?? 0) + 1;
        streaks.set(db, streak);
        rateDelaySec = Math.min(MAX_TRANSIENT_BACKOFF_SEC, baseDelaySec * (2 ** Math.min(streak - 1, 4)));
      }
      const untilLabel = rateDelaySec >= 3600
        ? `until ${new Date(Date.now() + rateDelaySec * 1000).toISOString()} (${rateDelaySec}s)`
        : `for ${rateDelaySec}s`;
      logHook.record?.('warn', `job:${job.kind}`, `${msg} (pausing ${isMusicMeta ? 'music metadata' : isTvdbOnly ? 'TVDB metadata' : 'metadata'} retries ${untilLabel})`);
      if (isMusicMeta) setMusicMetadataCooldown(db, rateDelaySec * 1000);
      else if (isTvdbOnly) setTvdbCooldown(db, rateDelaySec * 1000);
      else if (isVideoMeta) setMetadataCooldown(db, rateDelaySec * 1000);
      await db.query(
        `update job set status = 'queued', attempts = greatest(0, attempts - 1), error = $2, run_after = now() + make_interval(secs => $3) where id = $1 and status = 'running'`,
        [job.id, msg, rateDelaySec],
      );
      return true;
    }
    logHook.record?.('error', `job:${job.kind}`, msg);
    const retry = job.attempts < MAX_ATTEMPTS;
    await db.query(
      retry
        ? `update job set status = 'queued', error = $2, run_after = now() + make_interval(secs => 30 * power(2, attempts)) where id = $1 and status = 'running'`
        : `update job set status = 'failed', error = $2, finished_at = now() where id = $1 and status = 'running'`,
      [job.id, msg],
    );
  }
  return true;
}

export function startWorker(
  db: pg.Pool,
  handlers: Record<string, Handler>,
  schedules: { kind: string; everyMs: number }[] = [],
  opts: { concurrency?: number } = {},
) {
  let stopped = false;
  const sleepers = new Set<() => void>();
  const sleep = (ms: number) => new Promise<void>((resolve) => {
    const done = () => {
      sleepers.delete(wake);
      resolve();
    };
    const t = setTimeout(done, ms);
    const wake = () => {
      clearTimeout(t);
      done();
    };
    sleepers.add(wake);
  });
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 8));
  const timers = schedules.map((s) => {
    // A task an admin gave its own schedule is left to runOwnSchedules, below.
    const tick = () => void scheduleRules(db)
      .then((own) => (own.has(s.kind) ? undefined : enqueue(db, s.kind, {}, { dedupeKey: `schedule:${s.kind}` })))
      .catch(() => undefined);
    tick();
    return setInterval(tick, s.everyMs);
  });
  if (schedules.length) {
    const own = () => void runOwnSchedules(db, schedules.map((s) => s.kind)).catch((e: unknown) => logHook.record?.('warn', 'schedules', (e as Error).message));
    own();
    timers.push(setInterval(own, 60_000));
  }
  const loopPromise = (async () => {
    // Jobs left running by a crash go back to the queue, queued refresh-metadata jobs jump ahead of heavy episode syncs,
    // and previously rate-limited refresh-metadata failures recover automatically on startup.
    await db.query(`update job set status = 'queued' where status = 'running'`).catch(() => undefined);
    await db.query(`update job set priority = -5 where status = 'queued' and kind = 'refresh-metadata' and priority < -5`).catch(() => undefined);
    await db.query(
      `update job j set status = 'queued', attempts = 0, run_after = now(), finished_at = null
       from (
         select distinct on (coalesce(dedupe_key, id::text)) id
         from job f
         where f.status = 'failed' and f.kind in ('refresh-metadata', 'sync-episodes', 'identify-artist', 'sync-albums', 'sync-album-tracks')
           and (f.error ~* '429|502|503|403|rate limit|unavailable|currently busy|timeout|timed out|fetch failed|ECONNRESET|ETIMEDOUT')
           and (f.dedupe_key is null or not exists (
             select 1 from job q where q.dedupe_key = f.dedupe_key and q.status in ('queued', 'running')
           ))
         order by coalesce(dedupe_key, id::text), f.finished_at desc nulls last, f.id desc
       ) latest
       where j.id = latest.id`,
    ).catch(() => undefined);
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (!stopped) {
          const worked = await runOne(db, handlers).catch(() => false);
          if (!worked && !stopped) await sleep(1000);
        }
      }),
    );
  })();
  return async (timeoutMs = 5000) => {
    stopped = true;
    timers.forEach(clearInterval);
    for (const wake of [...sleepers]) wake();
    await Promise.race([
      loopPromise.catch(() => undefined),
      new Promise<void>((r) => { const t = setTimeout(r, timeoutMs); t.unref?.(); }),
    ]);
  };
}

// ---------- Activity feed ----------
export async function logActivity(db: Db, a: { kind: string; message: string; workId?: string | null; data?: unknown; undo?: unknown }) {
  const { rows: [row] } = await db.query(
    `insert into activity (kind, work_id, message, data, undo) values ($1, $2, $3, $4, $5) returning id, at, kind, work_id as "workId", message, data`,
    [a.kind, a.workId ?? null, a.message, a.data ?? {}, a.undo ?? null],
  );
  publish('activity', row);
  logHook.record?.('info', a.kind, a.message);
}

// ---------- Needs attention ----------
export type AttentionAction = { label: string; action: string; payload?: Record<string, unknown> };
export const healthHook: { onRaise?: (db: Db, a: { kind: string; title: string; detail?: string; workId?: string | null; tone?: 'problem' | 'info' }) => void } = {};

/**
 * What a person reads in Needs attention. Callers pass error messages straight through, and the HTTP clients'
 * read `HTTP 401 for https://host/path?query: {"Error":…}`: say which service answered and how, and drop the URL
 * and the response body. The log keeps the original.
 */
export function plainDetail(detail: string) {
  return detail
    .replace(/HTTP (\d{3}) for (https?:\/\/\S+?): ([{[<].*[}\]>]|[{[<].*$)?/s, (_m, code: string, url: string, markup?: string) => {
      const status = Number(code);
      let host = 'The service';
      try { host = new URL(url).hostname; } catch { /* keep the generic name */ }
      const what = status === 401 || status === 403 ? 'rejected the sign-in'
        : status === 404 ? 'couldn’t find what was asked for'
        : status === 429 ? 'is limiting requests'
        : status >= 500 ? 'had a problem of its own'
        : 'answered with an error';
      // A plain-text body is usually the service's own explanation: keep it after a colon.
      return `${host} ${what} (HTTP ${status})${markup === undefined ? ': ' : ''}`;
    })
    .replace(/: (?=\.\s|\.?$)/, ''); // a full stop left on its own, never the dot that starts a folder's name
}

/**
 * The original error as it may be logged: the status, address and wording, but never the response body. A body is another
 * machine's text in any format (JSON, XML, HTML) and can echo credentials under any name, so it is cut, not filtered.
 */
export function diagnostic(cause: unknown) {
  // An HTTP error object is rebuilt from its status and address, so no part of the body is used whatever its format.
  const http = cause as { status?: unknown; url?: unknown } | null;
  if (typeof http?.status === 'number' && typeof http.url === 'string') return sanitizeErrorMessage(`HTTP ${http.status} for ${http.url} [response body omitted]`, 400);
  // Text only: cut everything after an HTTP status (and its address), and anything that starts like JSON, XML or HTML.
  const raw = cause instanceof Error ? cause.message : String(cause ?? '');
  return sanitizeErrorMessage(raw
    .replace(/(\bHTTP \d{3} for \S+?):(?=\s|$).*$/s, '$1 [response body omitted]')
    .replace(/(\(HTTP \d{3}\)|\bHTTP \d{3}):.*$/s, '$1 [response body omitted]')
    .replace(/\s*(?:\{|<|\[\s*[{"\d]).*$/s, ' [response body omitted]'), 400);
}

/** `cause` is the original error behind a detail that was rewritten for people: it goes to the log (secrets removed), never to the alert. */
export async function raise(db: Db, a: { kind: string; title: string; detail?: string; cause?: unknown; workId?: string | null; tone?: 'problem' | 'info'; actions?: AttentionAction[]; dedupeKey: string }) {
  await db.query(
    `insert into attention (kind, tone, work_id, title, detail, actions, dedupe_key) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (dedupe_key) do update set title = excluded.title, detail = excluded.detail, actions = excluded.actions, resolved_at = null`,
    [a.kind, a.tone ?? 'problem', a.workId ?? null, a.title, plainDetail(a.detail ?? ''), JSON.stringify(a.actions ?? []), a.dedupeKey],
  );
  publish('attention', { dedupeKey: a.dedupeKey });
  logHook.record?.(a.tone === 'info' ? 'warn' : 'error', `attention:${a.kind}`, `${a.detail ? `${a.title} — ${a.detail}` : a.title}${a.cause ? ` (original error: ${diagnostic(a.cause)})` : ''}`);
  if (a.tone !== 'info') healthHook.onRaise?.(db, a);
}

export async function resolve(db: Db, dedupeKey: string) {
  await db.query(`update attention set resolved_at = now() where dedupe_key = $1 and resolved_at is null`, [dedupeKey]);
  publish('attention', { dedupeKey });
}

// ---------- Settings ----------
export async function getSetting<T>(db: Db, key: string): Promise<T | undefined> {
  return (await db.query(`select value from setting where key = $1`, [key])).rows[0]?.value as T | undefined;
}
export async function setSetting(db: Db, key: string, value: unknown) {
  await db.query(`insert into setting (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value`, [key, JSON.stringify(value)]);
}
