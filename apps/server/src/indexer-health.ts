// Indexer Health, Daily API/Grab Budgets, and Exponential Backoff Cooldowns.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { INDEXER_OPTIONS, type IndexerOptions } from './config.ts';

const BACKOFF_MINUTES = [2, 5, 15, 30, 60];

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
  if (row.cooldown_until && row.cooldown_until.getTime() > Date.now()) {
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

/** Records an indexer API call outcome, updating rolling latency, daily request count, and exponential cooldown on failure. */
export async function recordIndexerCall(
  db: pg.Pool,
  indexerId: string,
  result: { ok: boolean; latencyMs: number; error?: string },
): Promise<void> {
  if (result.ok) {
    await db.query(
      `insert into indexer_health (indexer_id, day, requests_today, grabs_today, consecutive_failures, last_error, cooldown_until, avg_latency_ms, last_success_at, updated_at)
       values ($1, (now() at time zone 'utc')::date, 1, 0, 0, null, null, $2, now(), now())
       on conflict (indexer_id) do update set
         requests_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.requests_today + 1 else 1 end,
         grabs_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.grabs_today else 0 end,
         day = (now() at time zone 'utc')::date,
         consecutive_failures = 0,
         last_error = null,
         cooldown_until = null,
         avg_latency_ms = case when indexer_health.avg_latency_ms = 0 then $2 else round(indexer_health.avg_latency_ms * 0.7 + $2 * 0.3)::int end,
         last_success_at = now(),
         updated_at = now()`,
      [indexerId, Math.max(1, Math.round(result.latencyMs))],
    );
    return;
  }

  const { rows: [prev] } = await db.query<{ consecutive_failures: number }>(
    `select consecutive_failures from indexer_health where indexer_id = $1`,
    [indexerId],
  );
  const failures = (prev?.consecutive_failures ?? 0) + 1;
  const backoffMin = BACKOFF_MINUTES[Math.min(BACKOFF_MINUTES.length - 1, failures - 1)]!;
  const isRateOrServer = /429|rate|50[0-4]|timeout|abort|ECONN|ENOTFOUND|failed/i.test(result.error ?? '');
  const cooldownMs = isRateOrServer || failures >= 2 ? backoffMin * 60_000 : 0;
  const cooldownUntil = cooldownMs > 0 ? new Date(Date.now() + cooldownMs) : null;

  await db.query(
    `insert into indexer_health (indexer_id, day, requests_today, grabs_today, consecutive_failures, last_error, cooldown_until, updated_at)
     values ($1, (now() at time zone 'utc')::date, 1, 0, $2, $3, $4, now())
     on conflict (indexer_id) do update set
       requests_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.requests_today + 1 else 1 end,
       grabs_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.grabs_today else 0 end,
       day = (now() at time zone 'utc')::date,
       consecutive_failures = $2,
       last_error = $3,
       cooldown_until = $4,
       updated_at = now()`,
    [indexerId, failures, (result.error ?? 'Indexer request failed').slice(0, 400), cooldownUntil],
  );
}

/** Increments an indexer's daily grab counter. */
export async function recordIndexerGrab(db: pg.Pool, indexerName: string): Promise<void> {
  if (!indexerName) return;
  const { rows: [idx] } = await db.query<{ id: string }>(`select id from indexer where lower(name) = lower($1) limit 1`, [indexerName]);
  if (!idx) return;
  await db.query(
    `insert into indexer_health (indexer_id, day, requests_today, grabs_today, updated_at)
     values ($1, (now() at time zone 'utc')::date, 0, 1, now())
     on conflict (indexer_id) do update set
       requests_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.requests_today else 0 end,
       grabs_today = case when indexer_health.day = (now() at time zone 'utc')::date then indexer_health.grabs_today + 1 else 1 end,
       day = (now() at time zone 'utc')::date,
       updated_at = now()`,
    [idx.id],
  );
}

export async function listIndexerHealth(db: pg.Pool): Promise<IndexerHealthRow[]> {
  const { rows } = await db.query<{
    id: string;
    name: string;
    implementation: string;
    enabled: boolean;
    options: Record<string, unknown>;
    same_day: boolean | null;
    requests_today: number | null;
    grabs_today: number | null;
    consecutive_failures: number | null;
    avg_latency_ms: number | null;
    last_error: string | null;
    cooldown_until: Date | null;
    last_success_at: Date | null;
  }>(
    `select i.id, i.name, i.implementation, i.enabled, i.options,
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
    const inCooldown = Boolean(r.cooldown_until && r.cooldown_until.getTime() > now);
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
      consecutiveFailures: r.consecutive_failures ?? 0,
      avgLatencyMs: r.avg_latency_ms ?? 0,
      lastError: r.last_error,
      cooldownUntil: inCooldown && r.cooldown_until ? r.cooldown_until.toISOString() : null,
      lastSuccessAt: r.last_success_at ? r.last_success_at.toISOString() : null,
      status,
    };
  });
}

export async function resetIndexerHealth(db: pg.Pool, indexerId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `update indexer_health set consecutive_failures = 0, last_error = null, cooldown_until = null, updated_at = now() where indexer_id = $1`,
    [indexerId],
  );
  return (rowCount ?? 0) > 0;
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
