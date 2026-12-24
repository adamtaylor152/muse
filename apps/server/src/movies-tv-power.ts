// Movies & TV Power Upgrades:
// 1. Unified Household Activity Feed (watches, star ratings, watchlist adds, requests) respecting rating caps
// 2. Declarative Request & Library Rules Engine (auto-approve by rating/age/genres/4K + monthly per-user budget)
// 3. Automatic Completed TV Season-Pack Upgrades (detect finished seasons with loose episode files & upgrade cleanly)
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { enqueue, getSetting, logActivity, publish, setSetting } from './jobs.ts';
import { withinAllowed } from './library.ts';
import { certification, withinCap } from './routes-people.ts';
import { scopeFor } from './access.ts';

const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

// ---------- 1. Request & Library Rules Engine ----------
export type RequestRulesConfig = {
  enabled: boolean;
  minRating: number | null; // e.g. 6.5 out of 10
  maxReleaseAgeYears: number | null; // null = any release year
  allowedGenres: string[]; // empty = any genre
  blockedGenres: string[]; // always require manual review
  allow4kAutoApprove: boolean;
  monthlyBudget: number; // 0 = unlimited requests per user per 30 days
  exemptRoles: string[];
  autoSeasonPackUpgrades: boolean;
};

export const DEFAULT_REQUEST_RULES: RequestRulesConfig = {
  enabled: false,
  minRating: 6.5,
  maxReleaseAgeYears: null,
  allowedGenres: [],
  blockedGenres: [],
  allow4kAutoApprove: false,
  monthlyBudget: 0,
  exemptRoles: ['admin', 'auto_approve'],
  autoSeasonPackUpgrades: false,
};

export async function getRequestRulesConfig(db: pg.Pool): Promise<RequestRulesConfig> {
  const saved = await getSetting<Partial<RequestRulesConfig>>(db, 'requests.rulesEngine');
  return {
    ...DEFAULT_REQUEST_RULES,
    ...(saved ?? {}),
    allowedGenres: Array.isArray(saved?.allowedGenres) ? saved.allowedGenres : DEFAULT_REQUEST_RULES.allowedGenres,
    blockedGenres: Array.isArray(saved?.blockedGenres) ? saved.blockedGenres : DEFAULT_REQUEST_RULES.blockedGenres,
    exemptRoles: Array.isArray(saved?.exemptRoles) ? saved.exemptRoles : DEFAULT_REQUEST_RULES.exemptRoles,
  };
}

export type RuleEvaluationCandidate = {
  rating?: number | null;
  year?: number | null;
  genres?: string[];
  is4k?: boolean;
};

export type RuleEvaluationResult = {
  decision: 'auto_approve' | 'manual_review' | 'over_budget';
  reasons: string[];
  remainingBudget: number | null;
};

/** Pure rules evaluator for household requests: checks budget, 4K policy, rating floor, release age, and genre filters. */
export function evaluateRequestRule(
  cfg: RequestRulesConfig,
  candidate: RuleEvaluationCandidate,
  userMonthCount: number,
  userRoles: string[],
  nowYear = new Date().getUTCFullYear(),
): RuleEvaluationResult {
  const isExempt = userRoles.some((r) => cfg.exemptRoles.includes(r));
  const remainingBudget = cfg.monthlyBudget > 0 && !isExempt
    ? Math.max(0, cfg.monthlyBudget - userMonthCount)
    : null;

  if (cfg.monthlyBudget > 0 && !isExempt && userMonthCount >= cfg.monthlyBudget) {
    return {
      decision: 'over_budget',
      reasons: [`Monthly request budget reached (${userMonthCount}/${cfg.monthlyBudget} in the last 30 days)`],
      remainingBudget: 0,
    };
  }

  if (isExempt) {
    return { decision: 'auto_approve', reasons: ['User role is exempt from manual approval'], remainingBudget };
  }

  if (!cfg.enabled) {
    return { decision: 'manual_review', reasons: ['Automated request rules are off'], remainingBudget };
  }

  const reasons: string[] = [];
  if (candidate.is4k && !cfg.allow4kAutoApprove) {
    reasons.push('4K requests require manual approval');
  }
  if (cfg.minRating !== null && (candidate.rating == null || candidate.rating < cfg.minRating)) {
    reasons.push(`Rating ${candidate.rating ?? 'unknown'} is below minimum ${cfg.minRating.toFixed(1)}`);
  }
  if (cfg.maxReleaseAgeYears !== null && candidate.year != null && (nowYear - candidate.year) > cfg.maxReleaseAgeYears) {
    reasons.push(`Release year ${candidate.year} is older than ${cfg.maxReleaseAgeYears} years`);
  }
  const lowerGenres = (candidate.genres ?? []).map((g) => g.trim().toLowerCase()).filter(Boolean);
  if (cfg.blockedGenres.length > 0) {
    const blocked = cfg.blockedGenres.map((g) => g.trim().toLowerCase());
    const hit = lowerGenres.find((g) => blocked.includes(g));
    if (hit) reasons.push(`Genre “${hit}” requires manual approval`);
  }
  if (cfg.allowedGenres.length > 0) {
    const allowed = cfg.allowedGenres.map((g) => g.trim().toLowerCase());
    if (!lowerGenres.some((g) => allowed.includes(g))) {
      reasons.push('Title is outside auto-approved genres');
    }
  }

  if (reasons.length > 0) {
    return { decision: 'manual_review', reasons, remainingBudget };
  }
  return { decision: 'auto_approve', reasons: ['Matched all automated approval criteria'], remainingBudget };
}

// ---------- 2. Automatic Completed TV Season-Pack Upgrades ----------
export type SeasonPackCandidate = {
  workId: string;
  title: string;
  year: number | null;
  season: number;
  episodeCount: number;
  ownedEpisodes: number;
  totalBytes: number;
  lastAirDate: string | null;
};

export async function findSeasonPackCandidates(db: pg.Pool): Promise<SeasonPackCandidate[]> {
  const { rows } = await db.query<{
    work_id: string;
    title: string;
    year: number | null;
    season: number;
    episode_count: number;
    owned_episodes: number;
    total_bytes: string;
    last_air_date: string | null;
    upgraded_seasons: number[] | null;
  }>(
    `with ep as (
       select u.work_id,
              coalesce((u.numbering->'aired'->>'season')::int, (u.numbering->>'season')::int, 0) as season,
              u.id as unit_id,
              u.air_date,
              (select f.id from file f where f.work_id = u.work_id and u.id = any (f.unit_ids) limit 1) as file_id,
              (select coalesce(f.size, 0) from file f where f.work_id = u.work_id and u.id = any (f.unit_ids) limit 1) as file_size,
              exists (
                select 1 from file f
                 where f.work_id = u.work_id and u.id = any (f.unit_ids)
                   and coalesce((f.facts->>'seasonPack')::boolean, false) = true
              ) as is_pack
         from unit u
         join work w on w.id = u.work_id
        where w.kind = 'series' and w.added_at is not null and w.status = 'active'
          and u.kind = 'episode' and coalesce((u.numbering->'aired'->>'season')::int, (u.numbering->>'season')::int, 0) > 0
     )
     select w.id as work_id, w.title, w.year, ep.season,
            count(*)::int as episode_count,
            count(ep.file_id)::int as owned_episodes,
            coalesce(sum(ep.file_size), 0)::text as total_bytes,
            max(ep.air_date)::text as last_air_date,
            array(select jsonb_array_elements_text(coalesce(w.metadata->'seasonPackUpgraded', '[]'::jsonb))::int) as upgraded_seasons
       from ep
       join work w on w.id = ep.work_id
      group by w.id, ep.season
     having count(*) >= 3
        and count(ep.file_id) = count(*)
        and bool_and(not ep.is_pack)
        and max(ep.air_date) is not null
        and max(ep.air_date) < current_date - interval '7 days'
      order by sum(ep.file_size) desc
      limit 50`,
  );

  return rows
    .filter((r) => !(r.upgraded_seasons ?? []).includes(r.season))
    .map((r) => ({
      workId: r.work_id,
      title: r.title,
      year: r.year,
      season: r.season,
      episodeCount: r.episode_count,
      ownedEpisodes: r.owned_episodes,
      totalBytes: Number(r.total_bytes) || 0,
      lastAirDate: r.last_air_date,
    }));
}

export async function queueSeasonPackUpgrade(db: pg.Pool, workId: string, season: number) {
  const { rows: [w] } = await db.query<{ id: string; title: string }>(
    `select id, title from work where id = $1 and kind = 'series' and status = 'active'`,
    [workId],
  );
  if (!w) return null;
  await db.query(
    `update work
        set metadata = jsonb_set(
          coalesce(metadata, '{}'::jsonb),
          '{seasonPackUpgraded}',
          coalesce(metadata->'seasonPackUpgraded', '[]'::jsonb) || to_jsonb($2::int),
          true
        )
      where id = $1`,
    [workId, season],
  );
  await enqueue(db, 'search-work', { workId, season, seasonPack: true, upgrade: true });
  await logActivity(db, { kind: 'tv.season_pack_upgrade', workId, message: `Queued season-pack upgrade search for ${w.title} Season ${season}` });
  publish('activity', { kind: 'tv.season_pack_upgrade', workId, season });
  return { ok: true, workId, title: w.title, season };
}

export async function runScheduledSeasonPackUpgrades(db: pg.Pool): Promise<{ queued: number }> {
  const cfg = await getRequestRulesConfig(db);
  if (!cfg.autoSeasonPackUpgrades) return { queued: 0 };
  const candidates = await findSeasonPackCandidates(db);
  let queued = 0;
  for (const c of candidates.slice(0, 5)) {
    const res = await queueSeasonPackUpgrade(db, c.workId, c.season);
    if (res) queued++;
  }
  return { queued };
}

// ---------- 3. Unified Household Activity Feed ----------
export type HouseholdActivityItem = {
  id: string;
  kind: 'rated' | 'watchlisted' | 'requested' | 'watched';
  username: string;
  avatar: string | null;
  workId: string | null;
  mediaType: 'movie' | 'tv' | 'music';
  tmdbId: number | null;
  title: string;
  year: number | null;
  poster: string | null;
  detail: string;
  at: string;
};

export function moviesTvPowerRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  // Unified Household Activity Feed (ratings, watchlist adds, requests & plays), respecting user rating caps.
  app.get<{ Querystring: { limit?: number } }>('/api/household/activity', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 5, maximum: 60 } } } },
  }, async (req) => {
    const limit = req.query.limit ?? 25;
    const ratingCap = req.user?.ratingCap ?? null;
    const cap = scopeFor(req.user);
    const capClause = cap ? `and ${withinAllowed('$2')}` : '';
    const params: unknown[] = cap ? [limit, cap] : [limit];

    const [ratings, watchlists, requests] = await Promise.all([
      db.query<{
        id: string; username: string; avatar: string | null; work_id: string; kind: string;
        title: string; year: number | null; poster: string | null; tmdb_id: string | null; rating: number; at: string;
      }>(
        `select ('rate:' || r.user_id || ':' || r.work_id) as id, u.username, u.avatar,
                w.id as work_id, w.kind, w.title, w.year, w.metadata->>'poster_path' as poster,
                (select e.value from external_id e where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current' limit 1) as tmdb_id,
                r.rating, r.rated_at::text as at
           from user_rating r
           join app_user u on u.id = r.user_id
           join work w on w.id = r.work_id
          where r.rating is not null and w.status = 'active' ${capClause}
          order by r.rated_at desc limit $1`,
        params,
      ),
      db.query<{
        id: string; username: string; avatar: string | null; type: 'movie' | 'tv';
        tmdb_id: number; title: string; year: number | null; at: string; payload: Record<string, unknown> | null;
      }>(
        `select ('wl:' || wl.user_id || ':' || wl.type || ':' || wl.tmdb_id) as id, u.username, u.avatar,
                wl.type, wl.tmdb_id, wl.title, wl.year, wl.added_at::text as at, s.payload
           from watchlist_item wl
           join app_user u on u.id = wl.user_id
           left join source_record s on s.provider = 'tmdb' and s.namespace = wl.type and s.value = wl.tmdb_id::text
          where wl.removed_at is null
          order by wl.added_at desc limit $1`,
        [limit],
      ),
      db.query<{
        id: string; username: string | null; avatar: string | null; work_id: string; kind: string;
        title: string; year: number | null; poster: string | null; tmdb_id: string | null; status: string; is_4k: boolean; at: string;
      }>(
        `select ('req:' || rq.id) as id, u.username, u.avatar,
                w.id as work_id, w.kind, w.title, w.year, w.metadata->>'poster_path' as poster,
                (select e.value from external_id e where e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current' limit 1) as tmdb_id,
                rq.status, rq.is_4k, rq.created_at::text as at
           from request rq
           left join app_user u on u.id = rq.user_id
           join work w on w.id = rq.work_id
          where w.status = 'active' ${capClause}
          order by rq.created_at desc limit $1`,
        params,
      ),
    ]);
    if (ratingCap) {
      watchlists.rows = watchlists.rows.filter((w) => w.payload && withinCap(certification(w.payload), ratingCap));
    }

    const feed: HouseholdActivityItem[] = [
      ...ratings.rows.map((r): HouseholdActivityItem => ({
        id: r.id,
        kind: 'rated',
        username: r.username,
        avatar: r.avatar,
        workId: r.work_id,
        mediaType: r.kind === 'movie' ? 'movie' : r.kind === 'series' ? 'tv' : 'music',
        tmdbId: r.tmdb_id ? Number(r.tmdb_id) || null : null,
        title: r.title,
        year: r.year,
        poster: r.poster,
        detail: `Rated ${(r.rating / 2).toFixed(1)}★`,
        at: r.at,
      })),
      ...watchlists.rows.map((w): HouseholdActivityItem => ({
        id: w.id,
        kind: 'watchlisted',
        username: w.username,
        avatar: w.avatar,
        workId: null,
        mediaType: w.type,
        tmdbId: w.tmdb_id,
        title: w.title,
        year: w.year,
        poster: null,
        detail: 'Added to watchlist',
        at: w.at,
      })),
      ...requests.rows.map((rq): HouseholdActivityItem => ({
        id: rq.id,
        kind: 'requested',
        username: rq.username ?? 'Household',
        avatar: rq.avatar,
        workId: rq.work_id,
        mediaType: rq.kind === 'movie' ? 'movie' : rq.kind === 'series' ? 'tv' : 'music',
        tmdbId: rq.tmdb_id ? Number(rq.tmdb_id) || null : null,
        title: rq.title,
        year: rq.year,
        poster: rq.poster,
        detail: `Requested${rq.is_4k ? ' (4K)' : ''} · ${rq.status}`,
        at: rq.at,
      })),
    ];

    feed.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return { items: feed.slice(0, limit) };
  });

  // Declarative Request & Library Rules Engine settings + budget readout + dry-run tester.
  app.get('/api/settings/request-rules', async () => getRequestRulesConfig(db));

  app.put<{ Body: Partial<RequestRulesConfig> }>('/api/settings/request-rules', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          minRating: { type: ['number', 'null'], minimum: 0, maximum: 10 },
          maxReleaseAgeYears: { type: ['integer', 'null'], minimum: 0, maximum: 150 },
          allowedGenres: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 60 } },
          blockedGenres: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 60 } },
          allow4kAutoApprove: { type: 'boolean' },
          monthlyBudget: { type: 'integer', minimum: 0, maximum: 500 },
          exemptRoles: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 40 } },
          autoSeasonPackUpgrades: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can edit request rules' });
    const cur = await getRequestRulesConfig(db);
    const next: RequestRulesConfig = { ...cur, ...req.body };
    await setSetting(db, 'requests.rulesEngine', next);
    return next;
  });

  app.get('/api/me/request-budget', async (req) => {
    const cfg = await getRequestRulesConfig(db);
    const userId = req.user?.id ?? null;
    const roles = req.user?.roles ?? ['admin'];
    const isExempt = roles.some((r) => cfg.exemptRoles.includes(r));
    let usedLast30Days = 0;
    if (userId) {
      const { rows: [r] } = await db.query<{ n: number }>(
        `select count(*)::int as n from request where user_id = $1 and created_at > now() - interval '30 days'`,
        [userId],
      );
      usedLast30Days = r?.n ?? 0;
    }
    return {
      usedLast30Days,
      monthlyBudget: cfg.monthlyBudget,
      exempt: isExempt,
      remaining: cfg.monthlyBudget > 0 && !isExempt ? Math.max(0, cfg.monthlyBudget - usedLast30Days) : null,
      rulesEnabled: cfg.enabled,
    };
  });

  app.post<{ Body: RuleEvaluationCandidate & { userRoles?: string[]; userMonthCount?: number } }>('/api/requests/evaluate-rule', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rating: { type: ['number', 'null'], minimum: 0, maximum: 10 },
          year: { type: ['integer', 'null'], minimum: 1880, maximum: 2100 },
          genres: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 60 } },
          is4k: { type: 'boolean' },
          userRoles: { type: 'array', items: { type: 'string', maxLength: 40 } },
          userMonthCount: { type: 'integer', minimum: 0 },
        },
      },
    },
  }, async (req) => {
    const cfg = await getRequestRulesConfig(db);
    return evaluateRequestRule(
      cfg,
      req.body,
      req.body.userMonthCount ?? 0,
      req.body.userRoles ?? ['request'],
    );
  });

  // Completed TV Season-Pack Upgrades
  app.get('/api/tv/season-pack-candidates', async () => ({
    candidates: await findSeasonPackCandidates(db),
  }));

  app.post<{ Params: { workId: string; season: number } }>('/api/tv/season-pack-upgrade/:workId/:season', {
    schema: {
      params: {
        type: 'object',
        properties: {
          workId: { type: 'string', pattern: UUID_RE },
          season: { type: 'integer', minimum: 1, maximum: 200 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can trigger season-pack upgrades' });
    const res = await queueSeasonPackUpgrade(db, req.params.workId, req.params.season);
    if (!res) return reply.code(404).send({ error: 'Series not found in library' });
    return res;
  });
}
