// Smart Missing & Upgrade Backlog Hunter (Built-in Huntarr replacement):
// Paced, indexer-budget-safe, stream-aware background hunter that steadily clears missing movies, episodes,
// albums, and quality upgrade backlogs without tripping daily tracker API caps or interrupting remote streams.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { movieAvailable, workInfo } from './acquire.ts';
import { listIndexerHealth } from './indexer-health.ts';
import { enqueue, getSetting, logActivity, publish, setSetting } from './jobs.ts';
import { ALL_EPISODES, ALL_FILES } from './library.ts';

export type HunterPriority = 'newest-first' | 'oldest-missing' | 'most-requested' | 'near-complete';
export type HunterKind = 'movie' | 'series' | 'album';

export type HunterConfig = {
  enabled: boolean;
  intervalMinutes: number;
  missingPerRun: number;
  upgradesPerRun: number;
  recheckDays: number;
  priority: HunterPriority;
  kinds: HunterKind[];
  pauseOnRemoteStreams: boolean;
  maxIndexerBudgetPct: number;
  quietHoursStart: number | null;
  quietHoursEnd: number | null;
};

export const DEFAULT_HUNTER_CONFIG: HunterConfig = {
  enabled: false,
  intervalMinutes: 60,
  missingPerRun: 3,
  upgradesPerRun: 2,
  recheckDays: 14,
  priority: 'newest-first',
  kinds: ['movie', 'series', 'album'],
  pauseOnRemoteStreams: true,
  maxIndexerBudgetPct: 75,
  quietHoursStart: null,
  quietHoursEnd: null,
};

/** Checks whether a UTC hour (0-23) falls within a quiet-hours window (supports overnight wrap such as 22 -> 6). */
export function isWithinQuietHours(hour: number, start: number | null, end: number | null): boolean {
  if (start === null || end === null) return false;
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export async function getHunterConfig(db: pg.Pool): Promise<HunterConfig> {
  const saved = (await getSetting<Partial<HunterConfig>>(db, 'hunter.config')) ?? {};
  const validKinds = Array.isArray(saved.kinds)
    ? saved.kinds.filter((k): k is HunterKind => k === 'movie' || k === 'series' || k === 'album')
    : DEFAULT_HUNTER_CONFIG.kinds;
  return {
    ...DEFAULT_HUNTER_CONFIG,
    ...saved,
    kinds: validKinds.length ? [...new Set(validKinds)] : DEFAULT_HUNTER_CONFIG.kinds,
  };
}

export async function activeRemoteStreamCount(db: pg.Pool): Promise<number> {
  const { rows: [r] } = await db.query<{ n: number }>(
    `select count(*)::int as n from (
       select distinct on (server_id, session) server_id, state, stream, player
       from play_event
       where source = 'live' and at > now() - interval '2 minutes'
       order by server_id, session, at desc, id desc
     ) s
     where s.state <> 'stopped' and (s.stream->>'location' = 'wan' or (s.server_id is null and s.player->'local' = 'false'))`,
  );
  return r?.n ?? 0;
}

async function checkGuards(db: pg.Pool, cfg: HunterConfig, now = new Date()): Promise<{ blocked: boolean; reason: string | null; remoteStreams: number; maxBudgetPct: number }> {
  const hour = now.getUTCHours();
  const remoteStreams = await activeRemoteStreamCount(db).catch(() => 0);
  const health = await listIndexerHealth(db).catch(() => []);

  let maxBudgetPct = 0;
  let worstIndexer: string | null = null;
  let enabledWithBudget = 0;
  let enabledUnlimited = 0;
  let atOrOverCap = 0;
  for (const h of health) {
    if (!h.enabled) continue;
    if (h.dailyApiLimit <= 0) {
      enabledUnlimited++;
      continue;
    }
    enabledWithBudget++;
    const pct = Math.round((h.requestsToday / h.dailyApiLimit) * 100);
    if (pct > maxBudgetPct) {
      maxBudgetPct = pct;
      worstIndexer = h.name;
    }
    if (cfg.maxIndexerBudgetPct > 0 && pct >= cfg.maxIndexerBudgetPct) atOrOverCap++;
  }

  if (isWithinQuietHours(hour, cfg.quietHoursStart, cfg.quietHoursEnd)) {
    return {
      blocked: true,
      reason: `Quiet hours active (${String(cfg.quietHoursStart).padStart(2, '0')}:00–${String(cfg.quietHoursEnd).padStart(2, '0')}:00 UTC)`,
      remoteStreams,
      maxBudgetPct,
    };
  }
  if (cfg.pauseOnRemoteStreams && remoteStreams > 0) {
    return {
      blocked: true,
      reason: `${remoteStreams} active remote ${remoteStreams === 1 ? 'stream' : 'streams'}`,
      remoteStreams,
      maxBudgetPct,
    };
  }
  // Per-indexer budget isolation: only block the hunter cycle when ALL enabled indexers are at/above the budget cap
  // (individual over-cap indexers are already skipped by reserveIndexerSlot during search).
  if (cfg.maxIndexerBudgetPct > 0 && enabledUnlimited === 0 && enabledWithBudget > 0 && atOrOverCap >= enabledWithBudget) {
    return {
      blocked: true,
      reason: `All enabled indexers reached ${cfg.maxIndexerBudgetPct}% API budget cap (${maxBudgetPct}%${worstIndexer ? ` on ${worstIndexer}` : ''})`,
      remoteStreams,
      maxBudgetPct,
    };
  }
  return { blocked: false, reason: null, remoteStreams, maxBudgetPct };
}

type HunterCandidate = {
  workId: string;
  title: string;
  year: number | null;
  kind: HunterKind;
  huntKind: 'missing' | 'upgrade';
  reason: string;
};

async function selectMissingCandidates(db: pg.Pool, cfg: HunterConfig, limit: number): Promise<HunterCandidate[]> {
  if (limit <= 0 || !cfg.kinds.length) return [];
  const orderSql = cfg.priority === 'oldest-missing'
    ? 'w.added_at asc'
    : cfg.priority === 'most-requested'
      ? 'coalesce(rq.req_count, 0) desc, w.added_at desc'
      : cfg.priority === 'near-complete'
        ? '(case when w.kind = \'series\' and coalesce(ep.total, 0) > 0 then coalesce(ep.have, 0)::float8 / ep.total else 0 end) desc, w.added_at desc'
        : 'w.added_at desc';

  const { rows } = await db.query<{
    id: string; title: string; year: number | null; kind: HunterKind; files: number; totalEps: number; haveEps: number; reqCount: number;
  }>(
    `select w.id, w.title, w.year, w.kind,
            coalesce(fs.files, 0)::int as files,
            coalesce(ep.total, 0)::int as "totalEps",
            coalesce(ep.have, 0)::int as "haveEps",
            coalesce(rq.req_count, 0)::int as "reqCount"
     from work w
     left join (${ALL_FILES}) fs on fs.work_id = w.id
     left join (${ALL_EPISODES}) ep on ep.work_id = w.id
     left join work_hunt_state hs on hs.work_id = w.id
     left join (select work_id, count(*)::int as req_count from request where status in ('pending', 'approved') group by work_id) rq on rq.work_id = w.id
     where w.added_at is not null and w.monitored and w.status = 'active'
       and w.kind = any ($1::text[])
       and (hs.last_hunted_at is null or hs.last_hunted_at <= now() - make_interval(days => $2))
       and (
         (w.kind in ('movie', 'album') and coalesce(fs.files, 0) = 0)
         or (w.kind = 'series' and coalesce(ep.total, 0) > coalesce(ep.have, 0))
       )
       and not exists (select 1 from grab g where g.work_id = w.id and g.status in ('grabbed', 'downloading', 'importing'))
     order by hs.last_hunted_at nulls first, ${orderSql}
     limit $3`,
    [cfg.kinds, cfg.recheckDays, Math.max(limit * 3, 15)],
  );

  const out: HunterCandidate[] = [];
  for (const r of rows) {
    if (out.length >= limit) break;
    if (r.kind === 'movie') {
      const w = await workInfo(db, r.id).catch(() => null);
      if (w && !(await movieAvailable(db, w).catch(() => true))) continue;
    }
    out.push({
      workId: r.id,
      title: r.title,
      year: r.year,
      kind: r.kind,
      huntKind: 'missing',
      reason: r.kind === 'series'
        ? `Missing ${r.totalEps - r.haveEps} of ${r.totalEps} aired episode(s)`
        : `Missing ${r.kind} file`,
    });
  }
  return out;
}

async function selectUpgradeCandidates(db: pg.Pool, cfg: HunterConfig, limit: number, excludeIds: string[]): Promise<HunterCandidate[]> {
  if (limit <= 0 || !cfg.kinds.length) return [];
  const { rows } = await db.query<{
    id: string; title: string; year: number | null; kind: HunterKind; currentRes: string | null; goalRes: string | null; currentSrc: string | null; goalSrc: string | null;
  }>(
    `select w.id, w.title, w.year, w.kind,
            (select f.facts->>'resolution' from file f where f.work_id = w.id and f.extra is null order by f.size desc limit 1) as "currentRes",
            coalesce(qt.config->'upgrade'->'until'->>'resolution', dt.config->'upgrade'->'until'->>'resolution') as "goalRes",
            (select f.facts->>'source' from file f where f.work_id = w.id and f.extra is null order by f.size desc limit 1) as "currentSrc",
            coalesce(qt.config->'upgrade'->'until'->>'source', dt.config->'upgrade'->'until'->>'source') as "goalSrc"
     from work w
     left join quality_target qt on qt.id = w.target_id
     left join lateral (
       select config from quality_target
       where (w.kind = 'album' and config->>'kind' = 'music') or (w.kind <> 'album' and is_default)
       order by is_default desc, created_at limit 1
     ) dt on true
     left join work_hunt_state hs on hs.work_id = w.id
     where w.added_at is not null and w.monitored and w.status = 'active'
       and w.kind = any ($1::text[])
       and not (w.id = any ($2::uuid[]))
       and exists (select 1 from file f where f.work_id = w.id)
       and (hs.last_hunted_at is null or hs.last_hunted_at <= now() - make_interval(days => $3))
       and not exists (select 1 from grab g where g.work_id = w.id and g.status in ('grabbed', 'downloading', 'importing'))
       and coalesce(qt.config->'upgrade'->'until', dt.config->'upgrade'->'until') is not null
     order by hs.last_hunted_at nulls first, w.added_at desc
     limit $4`,
    [cfg.kinds, excludeIds, cfg.recheckDays, Math.max(limit * 4, 20)],
  );

  const resRank: Record<string, number> = { '480p': 1, '576p': 2, '720p': 3, '1080p': 4, '2160p': 5 };
  const srcRank: Record<string, number> = { cam: 1, telesync: 2, dvd: 3, hdtv: 4, web: 5, webrip: 6, webdl: 7, bluray: 8, remux: 9 };

  const picked: HunterCandidate[] = [];
  for (const r of rows) {
    if (picked.length >= limit) break;
    const needRes = r.goalRes && (resRank[r.currentRes ?? ''] ?? 0) < (resRank[r.goalRes] ?? 0);
    const needSrc = r.goalSrc && (srcRank[r.currentSrc ?? ''] ?? 0) < (srcRank[r.goalSrc] ?? 0);
    if (!needRes && !needSrc) continue;
    picked.push({
      workId: r.id,
      title: r.title,
      year: r.year,
      kind: r.kind,
      huntKind: 'upgrade',
      reason: `Upgrade candidate (${r.currentRes ?? r.currentSrc ?? 'current'} → ${r.goalRes ?? r.goalSrc})`,
    });
  }
  return picked;
}

export async function runHunterCycle(
  db: pg.Pool,
  opts: { dryRun?: boolean; force?: boolean; mode?: 'scheduled' | 'manual'; now?: Date } = {},
) {
  const cfg = await getHunterConfig(db);
  const now = opts.now ?? new Date();
  const mode = opts.mode ?? (opts.force ? 'manual' : 'scheduled');

  if (!opts.force && !cfg.enabled) {
    return { ran: false, dryRun: Boolean(opts.dryRun), skippedReason: 'Backlog Hunter is disabled', missing: [] as HunterCandidate[], upgrades: [] as HunterCandidate[] };
  }
  if (!opts.force && !opts.dryRun) {
    const lastRun = (await getSetting<number>(db, 'hunter.lastRun')) ?? 0;
    if (now.getTime() - lastRun < cfg.intervalMinutes * 60_000 - 30_000) {
      return { ran: false, dryRun: false, skippedReason: 'Interval not elapsed yet', missing: [] as HunterCandidate[], upgrades: [] as HunterCandidate[] };
    }
  }

  const guards = await checkGuards(db, cfg, now);
  if (guards.blocked && !opts.force) {
    if (!opts.dryRun) {
      await db.query(
        `insert into hunter_run (started_at, finished_at, mode, skipped_reason) values ($1, now(), $2, $3)`,
        [now, mode, guards.reason],
      );
      await setSetting(db, 'hunter.lastRun', now.getTime());
    }
    return { ran: false, dryRun: Boolean(opts.dryRun), skippedReason: guards.reason, missing: [] as HunterCandidate[], upgrades: [] as HunterCandidate[] };
  }

  const missing = await selectMissingCandidates(db, cfg, cfg.missingPerRun);
  const upgrades = await selectUpgradeCandidates(db, cfg, cfg.upgradesPerRun, missing.map((m) => m.workId));
  const all = [...missing, ...upgrades];

  if (opts.dryRun) {
    return { ran: false, dryRun: true, skippedReason: guards.blocked ? `Would pause (${guards.reason})` : null, missing, upgrades };
  }

  for (const item of all) {
    await enqueue(db, 'search-work', { workId: item.workId, hunt: true }, { dedupeKey: `hunt-work:${item.workId}`, priority: -8 });
    await db.query(
      `insert into work_hunt_state (work_id, last_hunted_at, last_kind, last_result, hunt_count)
       values ($1, now(), $2, 'queued', 1)
       on conflict (work_id) do update
         set last_hunted_at = now(), last_kind = excluded.last_kind, last_result = 'queued', hunt_count = work_hunt_state.hunt_count + 1`,
      [item.workId, item.huntKind],
    );
  }

  await db.query(
    `insert into hunter_run (started_at, finished_at, mode, searched_missing, searched_upgrades, items)
     values ($1, now(), $2, $3, $4, $5)`,
    [now, mode, missing.length, upgrades.length, JSON.stringify(all)],
  );
  await setSetting(db, 'hunter.lastRun', now.getTime());
  if (all.length) {
    await logActivity(db, {
      kind: 'hunter',
      message: `Backlog Hunter queued ${missing.length} missing + ${upgrades.length} upgrade search(es)`,
      data: { missing: missing.map((m) => m.title), upgrades: upgrades.map((u) => u.title) },
    });
    publish('activity', { kind: 'hunter', count: all.length });
  }
  return { ran: true, dryRun: false, skippedReason: null, missing, upgrades };
}

export async function getHunterStatus(db: pg.Pool) {
  const cfg = await getHunterConfig(db);
  const [guards, countsRes, runsRes, cooldownRes] = await Promise.all([
    checkGuards(db, cfg),
    db.query<{ missingMovies: number; missingSeries: number; missingAlbums: number }>(
      `select
         count(*) filter (where w.kind = 'movie' and coalesce(fs.files, 0) = 0)::int as "missingMovies",
         count(*) filter (where w.kind = 'series' and coalesce(ep.total, 0) > coalesce(ep.have, 0))::int as "missingSeries",
         count(*) filter (where w.kind = 'album' and coalesce(fs.files, 0) = 0)::int as "missingAlbums"
       from work w
       left join (${ALL_FILES}) fs on fs.work_id = w.id
       left join (${ALL_EPISODES}) ep on ep.work_id = w.id
       where w.added_at is not null and w.monitored and w.status = 'active'`,
    ),
    db.query<{ id: number; startedAt: Date; finishedAt: Date | null; mode: string; searchedMissing: number; searchedUpgrades: number; skippedReason: string | null; items: HunterCandidate[] }>(
      `select id, started_at as "startedAt", finished_at as "finishedAt", mode,
              searched_missing as "searchedMissing", searched_upgrades as "searchedUpgrades",
              skipped_reason as "skippedReason", items
       from hunter_run order by id desc limit 15`,
    ),
    db.query<{ n: number }>(`select count(*)::int as n from work_hunt_state where last_hunted_at > now() - make_interval(days => $1)`, [cfg.recheckDays]),
  ]);

  const counts = countsRes.rows[0] ?? { missingMovies: 0, missingSeries: 0, missingAlbums: 0 };
  const totalMissing = counts.missingMovies + counts.missingSeries + counts.missingAlbums;
  const runsPerDay = cfg.intervalMinutes > 0 ? (24 * 60) / cfg.intervalMinutes : 0;
  const missingPerDay = runsPerDay * cfg.missingPerRun;
  const estimatedDaysToClear = totalMissing > 0 && missingPerDay > 0 ? Math.ceil(totalMissing / missingPerDay) : 0;

  return {
    config: cfg,
    guards,
    backlog: {
      ...counts,
      totalMissing,
      inCooldown: cooldownRes.rows[0]?.n ?? 0,
      estimatedDaysToClear,
    },
    runs: runsRes.rows.map((r) => ({
      ...r,
      startedAt: r.startedAt.toISOString(),
      finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
    })),
  };
}

export function backlogHunterRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  app.get('/api/hunter/status', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view Backlog Hunter' });
    return getHunterStatus(db);
  });

  app.put<{ Body: Partial<HunterConfig> }>('/api/hunter/config', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          intervalMinutes: { type: 'integer', minimum: 15, maximum: 1440 },
          missingPerRun: { type: 'integer', minimum: 0, maximum: 25 },
          upgradesPerRun: { type: 'integer', minimum: 0, maximum: 25 },
          recheckDays: { type: 'integer', minimum: 1, maximum: 365 },
          priority: { enum: ['newest-first', 'oldest-missing', 'most-requested', 'near-complete'] },
          kinds: { type: 'array', minItems: 1, maxItems: 3, items: { enum: ['movie', 'series', 'album'] } },
          pauseOnRemoteStreams: { type: 'boolean' },
          maxIndexerBudgetPct: { type: 'integer', minimum: 10, maximum: 100 },
          quietHoursStart: { anyOf: [{ type: 'integer', minimum: 0, maximum: 23 }, { type: 'null' }] },
          quietHoursEnd: { anyOf: [{ type: 'integer', minimum: 0, maximum: 23 }, { type: 'null' }] },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure Backlog Hunter' });
    const cur = await getHunterConfig(db);
    const next: HunterConfig = { ...cur, ...req.body };
    await setSetting(db, 'hunter.config', next);
    return next;
  });

  app.post<{ Body?: { dryRun?: boolean; force?: boolean } }>('/api/hunter/run', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dryRun: { type: 'boolean' },
          force: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run Backlog Hunter' });
    return runHunterCycle(db, {
      dryRun: Boolean(req.body?.dryRun),
      force: req.body?.force ?? !req.body?.dryRun,
      mode: 'manual',
    });
  });

  app.post('/api/hunter/reset-cooldowns', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can reset hunter cooldowns' });
    const res = await db.query(`delete from work_hunt_state`);
    return { ok: true, cleared: res.rowCount ?? 0 };
  });
}
