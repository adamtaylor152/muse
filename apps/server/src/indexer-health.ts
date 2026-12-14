// Indexer Health, Daily API/Grab Budgets, and Exponential Backoff Cooldowns.
import type { IndexerErrorKind } from '@muse/acquire';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { INDEXER_OPTIONS, type IndexerOptions } from './config.ts';

const BACKOFF_MINUTES = [2, 5, 15, 30, 60];

/**
 * Evaluates whether a torrent is still within its tracker's Hit-and-Run (H&R) minimum obligation.
 * When both minSeedRatio and minSeedTimeMinutes are configured, BOTH floors must be met before H&R clears.
 */
export function evaluateHitAndRun(
  ratio: number | null | undefined,
  seedingMinutes: number,
  opts: Partial<IndexerOptions>,
): { protected: boolean; remainingMinutes: number; remainingRatio: number } {
  const minRatio = Number(opts.minSeedRatio ?? 0);
  const minTime = Number(opts.minSeedTimeMinutes ?? 0);
  if (minRatio <= 0 && minTime <= 0) return { protected: false, remainingMinutes: 0, remainingRatio: 0 };
  const curRatio = ratio ?? 0;
  const ratioMet = minRatio <= 0 || curRatio >= minRatio;
  const timeMet = minTime <= 0 || seedingMinutes >= minTime;
  if (ratioMet && timeMet) return { protected: false, remainingMinutes: 0, remainingRatio: 0 };
  return {
    protected: true,
    remainingMinutes: minTime > 0 ? Math.max(0, minTime - seedingMinutes) : 0,
    remainingRatio: minRatio > 0 ? Math.max(0, Number((minRatio - curRatio).toFixed(2))) : 0,
  };
}

export type IndexerHealthRow = {
  indexerId: string;
  name: string;
  implementation: string;
  enabled: boolean;
  requestsToday: number;
  dailyApiLimit: number;
  grabsToday: number;
  dailyGrabLimit: number;
  consecutiveFailures: number;
  avgLatencyMs: number;
  lastError: string | null;
  cooldownUntil: string | null;
  lastSuccessAt: string | null;
  status: 'healthy' | 'cooldown' | 'budget-exceeded' | 'disabled';
};

/** Checks whether an indexer is eligible to be queried right now (not in cooldown and under daily API budget). */
export async function canQueryIndexer(
  db: pg.Pool,
  indexerId: string,
  opts: Partial<IndexerOptions>,
  kind: 'api' | 'grab' = 'api',
): Promise<{ allowed: boolean; reason?: string }> {
  const { rows: [row] } = await db.query<{
    same_day: boolean;
    requests_today: number;
    grabs_today: number;
    cooldown_until: Date | null;
  }>(
    `select (day = (now() at time zone 'utc')::date) as same_day, requests_today, grabs_today, cooldown_until
     from indexer_health where indexer_id = $1`,
    [indexerId],
  );
  if (!row) return { allowed: true };
  if (kind === 'api' && row.cooldown_until && row.cooldown_until.getTime() > Date.now()) {
    const mins = Math.max(1, Math.ceil((row.cooldown_until.getTime() - Date.now()) / 60_000));
    return { allowed: false, reason: `Cooling down (${mins}m remaining after repeated errors)` };
  }
  const reqs = row.same_day ? row.requests_today : 0;
  const grabs = row.same_day ? row.grabs_today : 0;
  const apiLimit = Number(opts.dailyApiLimit ?? 0);
  const grabLimit = Number(opts.dailyGrabLimit ?? 0);
  if (kind === 'api' && apiLimit > 0 && reqs >= apiLimit) {
    return { allowed: false, reason: `Daily API limit reached (${reqs}/${apiLimit})` };
  }
  if (kind === 'grab' && grabLimit > 0 && grabs >= grabLimit) {
    return { allowed: false, reason: `Daily grab limit reached (${grabs}/${grabLimit})` };
  }
  return { allowed: true };
}

/**
 * Atomically checks cooldown + daily budget and reserves one request or grab slot in a single SQL statement,
 * preventing concurrent searches or grabs from exceeding dailyApiLimit / dailyGrabLimit.
 */
export async function reserveIndexerSlot(
  db: pg.Pool,
  indexerId: string,
  opts: Partial<IndexerOptions>,
  kind: 'api' | 'grab' = 'api',
): Promise<{ allowed: boolean; reason?: string }> {
  const limit = kind === 'api' ? Number(opts.dailyApiLimit ?? 0) : Number(opts.dailyGrabLimit ?? 0);
  // Ensure a row exists for atomic conditional update.
  await db.query(
    `insert into indexer_health (indexer_id, day, requests_today, grabs_today, updated_at)
     values ($1, (now() at time zone 'utc')::date, 0, 0, now())
     on conflict (indexer_id) do nothing`,
    [indexerId],
  );
  const col = kind === 'api' ? 'requests_today' : 'grabs_today';
  const otherCol = kind === 'api' ? 'grabs_today' : 'requests_today';
  const cooldownClause = kind === 'api' ? 'and (cooldown_until is null or cooldown_until <= now())' : '';
  const { rowCount } = await db.query(
    `update indexer_health
     set ${col} = case when day = (now() at time zone 'utc')::date then ${col} + 1 else 1 end,
         ${otherCol} = case when day = (now() at time zone 'utc')::date then ${otherCol} else 0 end,
         day = (now() at time zone 'utc')::date,
         updated_at = now()
     where indexer_id = $1
       ${cooldownClause}
       and ($2::int <= 0 or (case when day = (now() at time zone 'utc')::date then ${col} else 0 end) < $2::int)`,
    [indexerId, limit],
  );
  if ((rowCount ?? 0) > 0) return { allowed: true };
  return canQueryIndexer(db, indexerId, opts, kind);
}

/**
 * Records an indexer API call outcome, updating rolling latency and consolidating cooldown state
 * across both `indexer_health` and `indexer` (honoring HTTP Retry-After and skipping outage cooldowns for param errors).
 * Pass `countRequest: true` only when the caller did not call `reserveIndexerSlot`.
 */
export async function recordIndexerOutcome(
  db: pg.Pool,
  indexerId: string,
  result: {
    ok: boolean;
    latencyMs: number;
    error?: string;
    errorKind?: IndexerErrorKind;
    retryAfterSeconds?: number;
    countRequest?: boolean;
  },
): Promise<{ failures: number; cooldownUntil: Date | null }> {
  const inc = result.countRequest ? 1 : 0;
  const lat = Math.max(1, Math.round(result.latencyMs));
  if (result.ok) {
    await db.query(
      `with up as (
         insert into indexer_health (indexer_id, day, requests_today, grabs_today, consecutive_failures, last_error, cooldown_until, avg_latency_ms, last_success_at, updated_at)
         values ($1, (now() at time zone 'utc')::date, $3, 0, 0, null, null, $2, now(), now())
         on conflict (indexer_id) do update set
           requests_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.requests_today + $3 else $3 end,
           grabs_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.grabs_today else 0 end,
           day = (now() at time zone 'utc')::date,
           consecutive_failures = 0,
           last_error = null,
           cooldown_until = null,
           avg_latency_ms = case when indexer_health.avg_latency_ms = 0 then $2 else round(indexer_health.avg_latency_ms * 0.7 + $2 * 0.3)::int end,
           last_success_at = now(),
           updated_at = now()
         returning indexer_id
       )
       update indexer
       set last_ok_at = now(), last_error = null, failures = 0, disabled_until = null, retry_after_until = null, latency_ms = $2
       where id = $1`,
      [indexerId, lat, inc],
    );
    return { failures: 0, cooldownUntil: null };
  }

  const errText = (result.error ?? 'Indexer request failed').slice(0, 400);
  // Query-parameter errors (Newznab 200-203) indicate an unsupported search param, NOT an indexer outage: never cool down.
  const isParamError = result.errorKind === 'param';
  const isRateOrServer = !isParamError && (
    result.errorKind === 'rate-limit'
    || result.errorKind === 'grab-limit'
    || result.errorKind === 'auth'
    || result.errorKind === 'disabled'
    || result.errorKind === 'html'
    || result.errorKind === 'server'
    || /429|rate|limit reached|quota|50[0-4]|timeout|abort|ECONN|ENOTFOUND|failed|cloudflare|disabled/i.test(errText)
  );
  const explicitRetrySecs = !isParamError && result.retryAfterSeconds && result.retryAfterSeconds > 0
    ? Math.min(Math.round(result.retryAfterSeconds), 86_400)
    : null;

  const { rows: [h] } = await db.query<{ consecutive_failures: number; cooldown_until: Date | null }>(
    `with up as (
       insert into indexer_health (indexer_id, day, requests_today, grabs_today, consecutive_failures, last_error, cooldown_until, updated_at)
       values (
         $1,
         (now() at time zone 'utc')::date,
         $4,
         0,
         case when $7 then 0 else 1 end,
         $2,
         case
           when $7 then null
           when $6::int is not null then now() + make_interval(secs => $6::int)
           when $3 then now() + make_interval(mins => ($5::int[])[1])
           else null
         end,
         now()
       )
       on conflict (indexer_id) do update set
         requests_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.requests_today + $4 else $4 end,
         grabs_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.grabs_today else 0 end,
         day = (now() at time zone 'utc')::date,
         consecutive_failures = case when $7 then indexer_health.consecutive_failures else indexer_health.consecutive_failures + 1 end,
         last_error = $2,
         cooldown_until = case
           when $7 then indexer_health.cooldown_until
           when $6::int is not null then now() + make_interval(secs => $6::int)
           when $3 or (indexer_health.consecutive_failures + 1) >= 2
             then now() + make_interval(mins => ($5::int[])[least(array_length($5::int[], 1), indexer_health.consecutive_failures + 1)])
           else indexer_health.cooldown_until
         end,
         updated_at = now()
       returning consecutive_failures, cooldown_until
     ),
     sync_ix as (
       update indexer
       set failures = up.consecutive_failures,
           last_error = $2,
           disabled_until = up.cooldown_until,
           retry_after_until = case when $6::int is not null then up.cooldown_until else retry_after_until end
       from up
       where indexer.id = $1
     )
     select consecutive_failures, cooldown_until from up`,
    [indexerId, errText, isRateOrServer, inc, BACKOFF_MINUTES, explicitRetrySecs, isParamError],
  );
  return { failures: h?.consecutive_failures ?? 1, cooldownUntil: h?.cooldown_until ?? null };
}

/** Records an indexer API call outcome and increments daily request count (convenience wrapper). */
export async function recordIndexerCall(
  db: pg.Pool,
  indexerId: string,
  result: { ok: boolean; latencyMs: number; error?: string; errorKind?: IndexerErrorKind; retryAfterSeconds?: number },
): Promise<{ failures: number; cooldownUntil: Date | null }> {
  return recordIndexerOutcome(db, indexerId, { ...result, countRequest: true });
}

/** Increments an indexer's daily grab counter by ID (called after confirmed client.add so failed adds never burn quota). */
export async function recordIndexerGrabById(db: pg.Pool, indexerId: string): Promise<void> {
  await db.query(
    `insert into indexer_health (indexer_id, day, requests_today, grabs_today, updated_at)
     values ($1, (now() at time zone 'utc')::date, 0, 1, now())
     on conflict (indexer_id) do update set
       requests_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.requests_today else 0 end,
       grabs_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.grabs_today + 1 else 1 end,
       day = (now() at time zone 'utc')::date,
       updated_at = now()`,
    [indexerId],
  );
}

/** Increments an indexer's daily grab counter by display name. */
export async function recordIndexerGrab(db: pg.Pool, indexerName: string): Promise<void> {
  if (!indexerName) return;
  const { rows: [idx] } = await db.query<{ id: string }>(`select id from indexer where lower(name) = lower($1) limit 1`, [indexerName]);
  if (!idx) return;
  await recordIndexerGrabById(db, idx.id);
}

export async function listIndexerHealth(db: pg.Pool): Promise<IndexerHealthRow[]> {
  const { rows } = await db.query<{
    id: string;
    name: string;
    implementation: string;
    enabled: boolean;
    options: Record<string, unknown>;
    disabled_until: Date | null;
    failures: number | null;
    idx_last_error: string | null;
    same_day: boolean | null;
    requests_today: number | null;
    grabs_today: number | null;
    consecutive_failures: number | null;
    avg_latency_ms: number | null;
    last_error: string | null;
    cooldown_until: Date | null;
    last_success_at: Date | null;
  }>(
    `select i.id, i.name, i.implementation, i.enabled, i.options, i.disabled_until, i.failures, i.last_error as idx_last_error,
            (h.day = (now() at time zone 'utc')::date) as same_day,
            h.requests_today, h.grabs_today, h.consecutive_failures, h.avg_latency_ms,
            h.last_error, h.cooldown_until, h.last_success_at
     from indexer i
     left join indexer_health h on h.indexer_id = i.id
     order by i.priority asc, i.name asc`,
  );

  const now = Date.now();
  return rows.map((r) => {
    const opts = { ...INDEXER_OPTIONS, ...(r.options ?? {}) };
    const reqs = r.same_day ? (r.requests_today ?? 0) : 0;
    const grabs = r.same_day ? (r.grabs_today ?? 0) : 0;
    const apiLimit = Number(opts.dailyApiLimit ?? 0);
    const grabLimit = Number(opts.dailyGrabLimit ?? 0);
    const effectiveCooldownMs = Math.max(
      r.cooldown_until?.getTime() ?? 0,
      r.disabled_until?.getTime() ?? 0,
    );
    const inCooldown = effectiveCooldownMs > now;
    const overBudget = (apiLimit > 0 && reqs >= apiLimit) || (grabLimit > 0 && grabs >= grabLimit);
    const status: IndexerHealthRow['status'] = !r.enabled
      ? 'disabled'
      : inCooldown
        ? 'cooldown'
        : overBudget
          ? 'budget-exceeded'
          : 'healthy';
    return {
      indexerId: r.id,
      name: r.name,
      implementation: r.implementation,
      enabled: r.enabled,
      requestsToday: reqs,
      dailyApiLimit: apiLimit,
      grabsToday: grabs,
      dailyGrabLimit: grabLimit,
      consecutiveFailures: Math.max(r.consecutive_failures ?? 0, r.failures ?? 0),
      avgLatencyMs: r.avg_latency_ms ?? 0,
      lastError: r.last_error ?? r.idx_last_error,
      cooldownUntil: inCooldown ? new Date(effectiveCooldownMs).toISOString() : null,
      lastSuccessAt: r.last_success_at ? r.last_success_at.toISOString() : null,
      status,
    };
  });
}

export async function resetIndexerHealth(db: pg.Pool, indexerId: string): Promise<boolean> {
  const [h, idx] = await Promise.all([
    db.query(
      `update indexer_health set consecutive_failures = 0, last_error = null, cooldown_until = null, updated_at = now() where indexer_id = $1`,
      [indexerId],
    ),
    db.query(
      `update indexer set failures = 0, last_error = null, disabled_until = null, retry_after_until = null where id = $1`,
      [indexerId],
    ),
  ]);
  return ((h.rowCount ?? 0) + (idx.rowCount ?? 0)) > 0;
}

export function indexerHealthRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  app.get('/api/indexers/health', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view indexer health' });
    return { indexers: await listIndexerHealth(db) };
  });

  app.post<{ Params: { id: string } }>('/api/indexers/:id/reset-health', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can reset indexer cooldowns' });
    await resetIndexerHealth(db, req.params.id);
    return { ok: true };
  });
}
