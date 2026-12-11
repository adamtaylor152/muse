// Track 3: Household Webhook Notifications (Discord, Telegram, ntfy, Generic),
// Franchise "Complete the Set" Request Flow, Storage Reclaim Autopilot (with 4K->1080p downgrade),
// and Personal Subscribable .ics Release Calendar Feeds.
import { createHash, randomBytes } from 'node:crypto';
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { listFranchises } from './franchises.ts';
import { enqueue, getSetting, logActivity, setSetting } from './jobs.ts';
import { openFields, sealFields } from './secrets.ts';
import { buildReclaimPlan, type ReclaimStrategy } from './storage-intel.ts';

export type HouseholdNotifyConfig = {
  enabled: boolean;
  discord: { enabled: boolean; webhookUrl: string };
  telegram: { enabled: boolean; botToken: string; chatId: string };
  ntfy: { enabled: boolean; url: string; topic: string; token: string };
  webhook: { enabled: boolean; url: string; secretHeader: string };
  events: {
    onRequestImported: boolean;
    onSeasonPackUpgrade: boolean;
    onNewAlbumRelease: boolean;
    onStorageAutopilot: boolean;
    onFranchiseRequested: boolean;
  };
};

export const DEFAULT_HOUSEHOLD_NOTIFY: HouseholdNotifyConfig = {
  enabled: false,
  discord: { enabled: false, webhookUrl: '' },
  telegram: { enabled: false, botToken: '', chatId: '' },
  ntfy: { enabled: false, url: 'https://ntfy.sh', topic: '', token: '' },
  webhook: { enabled: false, url: '', secretHeader: '' },
  events: {
    onRequestImported: true,
    onSeasonPackUpgrade: true,
    onNewAlbumRelease: true,
    onStorageAutopilot: true,
    onFranchiseRequested: true,
  },
};

export type StorageAutopilotConfig = {
  enabled: boolean;
  dryRunOnly: boolean;
  minAgeDays: number;
  targetGb: number;
  strategies: ReclaimStrategy[];
  downgrade4kTo1080p: boolean;
  notifyWebhook: boolean;
  lastRunAt: string | null;
  lastSummary: {
    reclaimableBytes: number;
    candidateCount: number;
    downgradedCount: number;
    dryRun: boolean;
  } | null;
};

export const DEFAULT_STORAGE_AUTOPILOT: StorageAutopilotConfig = {
  enabled: false,
  dryRunOnly: true,
  minAgeDays: 180,
  targetGb: 50,
  strategies: ['unwatched-4k', 'old-unwatched', 'extra-versions'],
  downgrade4kTo1080p: true,
  notifyWebhook: true,
  lastRunAt: null,
  lastSummary: null,
};

export async function getHouseholdNotifyConfig(db: pg.Pool): Promise<HouseholdNotifyConfig> {
  const raw = await getSetting<Record<string, unknown>>(db, 'household.notifications').catch(() => null);
  if (!raw || typeof raw !== 'object') return structuredClone(DEFAULT_HOUSEHOLD_NOTIFY);
  const opened = openFields(raw) as Partial<HouseholdNotifyConfig>;
  return {
    enabled: Boolean(opened.enabled),
    discord: { ...DEFAULT_HOUSEHOLD_NOTIFY.discord, ...(opened.discord ?? {}) },
    telegram: { ...DEFAULT_HOUSEHOLD_NOTIFY.telegram, ...(opened.telegram ?? {}) },
    ntfy: { ...DEFAULT_HOUSEHOLD_NOTIFY.ntfy, ...(opened.ntfy ?? {}) },
    webhook: { ...DEFAULT_HOUSEHOLD_NOTIFY.webhook, ...(opened.webhook ?? {}) },
    events: { ...DEFAULT_HOUSEHOLD_NOTIFY.events, ...(opened.events ?? {}) },
  };
}

export async function getStorageAutopilotConfig(db: pg.Pool): Promise<StorageAutopilotConfig> {
  const raw = await getSetting<Partial<StorageAutopilotConfig>>(db, 'storage.autopilot').catch(() => null);
  if (!raw || typeof raw !== 'object') return structuredClone(DEFAULT_STORAGE_AUTOPILOT);
  return {
    ...DEFAULT_STORAGE_AUTOPILOT,
    ...raw,
    strategies: Array.isArray(raw.strategies) && raw.strategies.length ? raw.strategies : DEFAULT_STORAGE_AUTOPILOT.strategies,
  };
}

export type NotifyEventKey = keyof HouseholdNotifyConfig['events'];

/** Fans out a household notification across enabled Discord, Telegram, ntfy, and generic webhook channels. */
export async function dispatchHouseholdWebhook(
  db: pg.Pool,
  event: NotifyEventKey | 'test',
  title: string,
  message: string,
  meta: Record<string, unknown> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ sent: string[]; errors: string[] }> {
  const cfg = await getHouseholdNotifyConfig(db);
  if (event !== 'test' && (!cfg.enabled || !cfg.events[event])) return { sent: [], errors: [] };

  const sent: string[] = [];
  const errors: string[] = [];

  // 1. Discord
  if (cfg.discord.enabled && cfg.discord.webhookUrl) {
    try {
      const res = await fetchImpl(cfg.discord.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: `**${title}**\n${message}` }),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) sent.push('discord');
      else errors.push(`discord:${res.status}`);
    } catch (e) {
      errors.push(`discord:${(e as Error).message}`);
    }
  }

  // 2. Telegram
  if (cfg.telegram.enabled && cfg.telegram.botToken && cfg.telegram.chatId) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(cfg.telegram.botToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: cfg.telegram.chatId, text: `${title}\n${message}` }),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) sent.push('telegram');
      else errors.push(`telegram:${res.status}`);
    } catch (e) {
      errors.push(`telegram:${(e as Error).message}`);
    }
  }

  // 3. ntfy
  if (cfg.ntfy.enabled && cfg.ntfy.url && cfg.ntfy.topic) {
    try {
      const base = cfg.ntfy.url.replace(/\/+$/, '');
      const headers: Record<string, string> = { Title: title };
      if (cfg.ntfy.token) headers.Authorization = `Bearer ${cfg.ntfy.token}`;
      const res = await fetchImpl(`${base}/${encodeURIComponent(cfg.ntfy.topic)}`, {
        method: 'POST',
        headers,
        body: message,
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) sent.push('ntfy');
      else errors.push(`ntfy:${res.status}`);
    } catch (e) {
      errors.push(`ntfy:${(e as Error).message}`);
    }
  }

  // 4. Generic Webhook
  if (cfg.webhook.enabled && cfg.webhook.url) {
    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (cfg.webhook.secretHeader) headers['x-muse-secret'] = cfg.webhook.secretHeader;
      const res = await fetchImpl(cfg.webhook.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ event, title, message, at: new Date().toISOString(), ...meta }),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) sent.push('webhook');
      else errors.push(`webhook:${res.status}`);
    } catch (e) {
      errors.push(`webhook:${(e as Error).message}`);
    }
  }

  return { sent, errors };
}

/** Runs a storage reclaim autopilot pass (dry-run preview or live 4K->1080p downgrade queue). */
export async function runStorageAutopilot(
  db: pg.Pool,
  opts: { dryRun?: boolean; fetch?: typeof fetch } = {},
): Promise<{
  dryRun: boolean;
  reclaimableBytes: number;
  candidateCount: number;
  downgradedCount: number;
  skippedProtected: number;
  items: Awaited<ReturnType<typeof buildReclaimPlan>>['items'];
}> {
  const cfg = await getStorageAutopilotConfig(db);
  const dryRun = opts.dryRun ?? cfg.dryRunOnly;
  const plan = await buildReclaimPlan(db, {
    strategies: cfg.strategies,
    minAgeDays: cfg.minAgeDays,
    targetGb: cfg.targetGb,
    fetch: opts.fetch,
  });

  let downgradedCount = 0;
  if (!dryRun && cfg.downgrade4kTo1080p) {
    // Queue 1080p downgrade search for unwatched 4K items rather than hard-deleting user media blindly
    const target1080 = await db.query<{ id: string }>(
      `select id from quality_target where lower(name) like '%1080%' order by id asc limit 1`,
    ).then((r) => r.rows[0]?.id ?? null).catch(() => null);

    for (const item of plan.items.filter((i) => i.strategy === 'unwatched-4k' && i.workId).slice(0, 20)) {
      if (target1080) {
        await db.query(`update work set target_id = $1, wanted = true where id = $2`, [target1080, item.workId]).catch(() => undefined);
      }
      await enqueue(db, 'search-work', { workId: item.workId, reason: 'storage-autopilot-downgrade-1080p' }, { dedupeKey: `downgrade:${item.workId}` }).catch(() => undefined);
      downgradedCount++;
    }
  }

  const summary = {
    reclaimableBytes: plan.totalReclaimableBytes,
    candidateCount: plan.items.length,
    downgradedCount,
    dryRun,
  };
  await setSetting(db, 'storage.autopilot', { ...cfg, lastRunAt: new Date().toISOString(), lastSummary: summary });
  await logActivity(db, {
    kind: 'storage.autopilot',
    message: `Storage autopilot (${dryRun ? 'dry-run' : 'live'}): ${plan.items.length} candidates (${(plan.totalReclaimableBytes / 1_073_741_824).toFixed(1)} GB reclaimable)${downgradedCount ? `, queued ${downgradedCount} 4K→1080p downgrades` : ''}`,
    data: summary,
  }).catch(() => undefined);

  if (cfg.notifyWebhook && plan.items.length > 0) {
    const gb = (plan.totalReclaimableBytes / 1_073_741_824).toFixed(1);
    await dispatchHouseholdWebhook(
      db,
      'onStorageAutopilot',
      dryRun ? 'MUSE Storage Autopilot (Dry-Run)' : 'MUSE Storage Autopilot Run',
      `Found ${plan.items.length} stale/oversized candidate${plan.items.length === 1 ? '' : 's'} totaling **${gb} GB** reclaimable${downgradedCount ? ` (${downgradedCount} queued for 1080p downgrade)` : ''}.`,
      summary,
      opts.fetch,
    );
  }

  return { dryRun, reclaimableBytes: plan.totalReclaimableBytes, candidateCount: plan.items.length, downgradedCount, skippedProtected: plan.skippedProtected, items: plan.items };
}

export function householdNotifyAndAutopilotRoutes(
  app: FastifyInstance,
  { db, tmdb, fetch: fetchImpl = fetch }: { db: pg.Pool; tmdb?: Tmdb; fetch?: typeof fetch },
) {
  // ---------- 1. Franchise "Complete the Set" Request Flow ----------
  app.post<{
    Params: { collectionId: string };
    Body?: { parts?: { tmdbId: number; title: string; year?: number | null; posterPath?: string | null }[]; is4k?: boolean; note?: string };
  }>('/api/franchises/:collectionId/request-missing', {
    schema: { params: { type: 'object', properties: { collectionId: { type: 'string', pattern: '^\\d+$' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin') && !can(req.user, 'request')) {
      return reply.code(403).send({ error: 'You do not have permission to request movies' });
    }
    const colId = Number(req.params.collectionId);
    const all = await listFranchises(db, tmdb);
    const franchise = all.find((f) => f.id === colId);
    const missingParts = franchise
      ? franchise.parts.filter((p) => !p.inLibrary).map((p) => ({ tmdbId: p.tmdbId, title: p.title, year: p.year, posterPath: p.posterPath }))
      : (req.body?.parts ?? []);

    if (!missingParts.length) return { ok: true, collectionId: colId, requested: 0, skipped: 0 };

    const existing = new Set(
      (await db.query<{ value: string }>(
        `select e.value from external_id e join work w on w.id = e.work_id
          where e.provider = 'tmdb' and e.namespace = 'movie' and e.status = 'current' and w.added_at is not null and w.status = 'active'`,
      )).rows.map((r) => Number(r.value)),
    );

    const isAdmin = !req.user || can(req.user, 'admin');
    const is4k = Boolean(req.body?.is4k);
    const note = req.body?.note?.trim() || `Complete the set: ${franchise?.name ?? `Collection #${colId}`}`;
    let requested = 0;
    let skipped = 0;

    for (const part of missingParts) {
      if (existing.has(part.tmdbId)) { skipped++; continue; }
      // Find or create work row for this TMDB movie
      const { rows: [found] } = await db.query<{ work_id: string }>(
        `select work_id from external_id where provider = 'tmdb' and namespace = 'movie' and value = $1 limit 1`,
        [String(part.tmdbId)],
      );
      let workId = found?.work_id;
      if (!workId) {
        const { rows: [created] } = await db.query<{ id: string }>(
          `insert into work (kind, title, year, metadata, status)
           values ('movie', $1, $2, $3::jsonb, 'active') returning id`,
          [part.title, part.year ?? null, JSON.stringify({ poster_path: part.posterPath ?? null })],
        );
        workId = created!.id;
        await db.query(
          `insert into external_id (work_id, provider, namespace, value, status) values ($1, 'tmdb', 'movie', $2, 'current') on conflict do nothing`,
          [workId, String(part.tmdbId)],
        );
      }
      // Avoid duplicate open request for same work
      const { rows: [openReq] } = await db.query<{ id: string }>(
        `select id from request where work_id = $1 and status in ('pending', 'approved') limit 1`,
        [workId],
      );
      if (openReq) { skipped++; continue; }
      await db.query(
        `insert into request (work_id, user_id, status, is_4k, note) values ($1, $2, $3, $4, $5)`,
        [workId, req.user?.id ?? null, isAdmin ? 'approved' : 'pending', is4k, note],
      );
      requested++;
    }

    if (requested > 0) {
      void dispatchHouseholdWebhook(
        db,
        'onFranchiseRequested',
        'Franchise Completion Requested',
        `${req.user?.username ?? 'Admin'} requested ${requested} missing movie${requested === 1 ? '' : 's'} from **${franchise?.name ?? `Collection #${colId}`}**.`,
        { collectionId: colId, requested },
        fetchImpl,
      );
    }

    return { ok: true, collectionId: colId, name: franchise?.name ?? `Collection #${colId}`, requested, skipped };
  });

  // ---------- 2. Storage Reclaim Autopilot ----------
  app.get('/api/storage/autopilot', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view storage autopilot' });
    return getStorageAutopilotConfig(db);
  });

  app.put<{ Body: Partial<StorageAutopilotConfig> }>('/api/storage/autopilot', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure storage autopilot' });
    const cur = await getStorageAutopilotConfig(db);
    const next: StorageAutopilotConfig = {
      ...cur,
      enabled: req.body?.enabled ?? cur.enabled,
      dryRunOnly: req.body?.dryRunOnly ?? cur.dryRunOnly,
      minAgeDays: req.body?.minAgeDays !== undefined ? Math.max(7, Math.min(3650, Number(req.body.minAgeDays) || 180)) : cur.minAgeDays,
      targetGb: req.body?.targetGb !== undefined ? Math.max(1, Math.min(100000, Number(req.body.targetGb) || 50)) : cur.targetGb,
      strategies: Array.isArray(req.body?.strategies) && req.body.strategies.length ? req.body.strategies : cur.strategies,
      downgrade4kTo1080p: req.body?.downgrade4kTo1080p ?? cur.downgrade4kTo1080p,
      notifyWebhook: req.body?.notifyWebhook ?? cur.notifyWebhook,
    };
    await setSetting(db, 'storage.autopilot', next);
    return next;
  });

  app.post<{ Body?: { dryRun?: boolean } }>('/api/storage/autopilot/run', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run storage autopilot' });
    return runStorageAutopilot(db, { dryRun: req.body?.dryRun, fetch: fetchImpl });
  });

  // ---------- 3. Household Webhook Notifications ----------
  app.get('/api/settings/household-notifications', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view household notifications' });
    const cfg = await getHouseholdNotifyConfig(db);
    // Redact raw secrets on GET
    return {
      enabled: cfg.enabled,
      discord: { enabled: cfg.discord.enabled, configured: Boolean(cfg.discord.webhookUrl) },
      telegram: { enabled: cfg.telegram.enabled, chatId: cfg.telegram.chatId, configured: Boolean(cfg.telegram.botToken && cfg.telegram.chatId) },
      ntfy: { enabled: cfg.ntfy.enabled, url: cfg.ntfy.url, topic: cfg.ntfy.topic, hasToken: Boolean(cfg.ntfy.token), configured: Boolean(cfg.ntfy.url && cfg.ntfy.topic) },
      webhook: { enabled: cfg.webhook.enabled, url: cfg.webhook.url, hasSecret: Boolean(cfg.webhook.secretHeader), configured: Boolean(cfg.webhook.url) },
      events: cfg.events,
    };
  });

  app.put<{
    Body: {
      enabled?: boolean;
      discord?: { enabled?: boolean; webhookUrl?: string };
      telegram?: { enabled?: boolean; botToken?: string; chatId?: string };
      ntfy?: { enabled?: boolean; url?: string; topic?: string; token?: string };
      webhook?: { enabled?: boolean; url?: string; secretHeader?: string };
      events?: Partial<HouseholdNotifyConfig['events']>;
    };
  }>('/api/settings/household-notifications', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure household notifications' });
    const cur = await getHouseholdNotifyConfig(db);
    const next: HouseholdNotifyConfig = {
      enabled: req.body?.enabled ?? cur.enabled,
      discord: {
        enabled: req.body?.discord?.enabled ?? cur.discord.enabled,
        webhookUrl: req.body?.discord?.webhookUrl?.trim() ? req.body.discord.webhookUrl.trim() : cur.discord.webhookUrl,
      },
      telegram: {
        enabled: req.body?.telegram?.enabled ?? cur.telegram.enabled,
        botToken: req.body?.telegram?.botToken?.trim() ? req.body.telegram.botToken.trim() : cur.telegram.botToken,
        chatId: req.body?.telegram?.chatId !== undefined ? req.body.telegram.chatId.trim() : cur.telegram.chatId,
      },
      ntfy: {
        enabled: req.body?.ntfy?.enabled ?? cur.ntfy.enabled,
        url: req.body?.ntfy?.url?.trim() ? req.body.ntfy.url.trim() : cur.ntfy.url,
        topic: req.body?.ntfy?.topic !== undefined ? req.body.ntfy.topic.trim() : cur.ntfy.topic,
        token: req.body?.ntfy?.token?.trim() ? req.body.ntfy.token.trim() : cur.ntfy.token,
      },
      webhook: {
        enabled: req.body?.webhook?.enabled ?? cur.webhook.enabled,
        url: req.body?.webhook?.url?.trim() ? req.body.webhook.url.trim() : cur.webhook.url,
        secretHeader: req.body?.webhook?.secretHeader?.trim() ? req.body.webhook.secretHeader.trim() : cur.webhook.secretHeader,
      },
      events: { ...cur.events, ...(req.body?.events ?? {}) },
    };
    await setSetting(db, 'household.notifications', sealFields(next));
    return { ok: true, enabled: next.enabled };
  });

  app.post('/api/settings/household-notifications/test', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can test household notifications' });
    const res = await dispatchHouseholdWebhook(
      db,
      'test',
      'Muse 360 Test Alert',
      'Household notifications are connected and ready for new imports, album drops, and storage autopilot reports.',
      { triggeredBy: req.user?.username ?? 'admin' },
      fetchImpl,
    );
    return { ok: res.errors.length === 0, ...res };
  });

  // ---------- 4. Personal Subscribable .ics Calendar Feed Key ----------
  app.post('/api/calendar/subscribe-key', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const token = `muse_cal_${randomBytes(18).toString('base64url')}`;
    const hash = createHash('sha256').update(token).digest('hex');
    await db.query(`update app_user set api_key = $2 where id = $1`, [req.user.id, hash]);
    return {
      ok: true,
      feeds: {
        all: `/api/calendar.ics?key=${token}`,
        mine: `/api/calendar.ics?key=${token}&mine=true`,
        movies: `/api/calendar.ics?key=${token}&type=movie`,
        tv: `/api/calendar.ics?key=${token}&type=tv`,
        music: `/api/calendar.ics?key=${token}&type=music`,
      },
    };
  });
}
