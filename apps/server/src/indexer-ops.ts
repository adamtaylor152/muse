// Prowlarr & Jackett Live Auto-Sync, Proxy/FlareSolverr Bridge & Multi-Indexer Diagnostic Search.
import { IndexerError, jackettIndexers, NewznabIndexer, prowlarrInspect, type ClientDiagnostic, type IndexerCaps } from '@muse/acquire';
import { parse } from '@muse/parser';
import { evaluate, type QualityTarget } from '@muse/quality';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { defaultQualityTargets, engineOptions, indexerFor, indexerOptions, refreshIndexerCaps, resolveIndexerCategories, wrapIndexerFetch, type IntegrationRow } from './acquire.ts';
export { wrapIndexerFetch };
import { can } from './auth.ts';
import { listIndexerHealth, recordIndexerOutcome, reserveIndexerSlot } from './indexer-health.ts';
import { getSetting, logActivity, publish, setSetting } from './jobs.ts';
import { normalizeSettingsUrlSecrets, redactUrlCredentials, sealFields } from './secrets.ts';

function normalizeSyncUrlKey(raw: string | undefined): string {
  return String(raw ?? '').trim().replace(/\/+$/, '').replace(/\/api$/i, '').toLowerCase();
}

const PRESERVED_LOCAL_INDEXER_KEYS = [
  'proxyUrl',
  'flaresolverrUrl',
  'downloadClientId',
  'categories',
  'dailyApiLimit',
  'dailyGrabLimit',
  'minSeedRatio',
  'minSeedTimeMinutes',
  'seedRatioLimit',
  'seedTimeMinutes',
] as const;

export type ProwlarrSyncConfig = {
  enabled: boolean;
  url: string;
  apiKey?: string;
  intervalHours: number;
  removeMissing: boolean;
  lastSyncAt?: string | null;
  lastResult?: {
    added: number;
    updated: number;
    disabled: number;
    total: number;
    version?: string;
    failingCount?: number;
    healthWarnings?: ClientDiagnostic[];
    error?: string;
  } | null;
};

export type JackettSyncConfig = {
  enabled: boolean;
  url: string;
  apiKey?: string;
  intervalHours: number;
  removeMissing: boolean;
  lastSyncAt?: string | null;
  lastResult?: { added: number; updated: number; disabled: number; total: number; error?: string } | null;
};

/** Validates an optional HTTP/HTTPS endpoint URL (proxy or FlareSolverr). */
export function validateHttpEndpoint(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error(`Invalid URL: ${trimmed}`), { statusCode: 400 });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('Endpoint URL must use http:// or https://'), { statusCode: 400 });
  }
  return parsed.toString().replace(/\/+$/, '');
}

export async function getProwlarrSyncConfig(db: pg.Pool): Promise<ProwlarrSyncConfig> {
  const saved = (await getSetting<Partial<ProwlarrSyncConfig>>(db, 'prowlarr.sync')) ?? {};
  return {
    enabled: Boolean(saved.enabled),
    url: saved.url ?? '',
    apiKey: saved.apiKey,
    intervalHours: Math.max(1, Number(saved.intervalHours) || 6),
    removeMissing: Boolean(saved.removeMissing),
    lastSyncAt: saved.lastSyncAt ?? null,
    lastResult: saved.lastResult ?? null,
  };
}

/** Runs a live sync against the configured Prowlarr instance: adds new indexers (with H&R/limits), updates changed keys/names, and optionally disables removed ones. */
export async function syncProwlarrIndexers(
  db: pg.Pool,
  opts: { force?: boolean; fetch?: typeof fetch } = {},
): Promise<{
  ran: boolean;
  added: number;
  updated: number;
  disabled: number;
  total: number;
  version?: string;
  failingCount?: number;
  healthWarnings?: ClientDiagnostic[];
  skippedReason?: string;
}> {
  const cfg = await getProwlarrSyncConfig(db);
  if (!cfg.url || !cfg.apiKey) {
    return { ran: false, added: 0, updated: 0, disabled: 0, total: 0, skippedReason: 'Prowlarr sync URL/API key not configured' };
  }
  if (!opts.force && !cfg.enabled) {
    return { ran: false, added: 0, updated: 0, disabled: 0, total: 0, skippedReason: 'Prowlarr auto-sync is disabled' };
  }
  if (!opts.force && cfg.lastSyncAt) {
    const elapsedMs = Date.now() - new Date(cfg.lastSyncAt).getTime();
    if (elapsedMs < cfg.intervalHours * 3_600_000 - 60_000) {
      return { ran: false, added: 0, updated: 0, disabled: 0, total: 0, skippedReason: 'Sync interval not elapsed yet' };
    }
  }

  let insp;
  try {
    insp = await prowlarrInspect({ url: cfg.url, apiKey: cfg.apiKey, fetch: opts.fetch });
  } catch (err) {
    const msg = (err as Error).message;
    await setSetting(db, 'prowlarr.sync', sealFields({
      ...cfg,
      lastSyncAt: new Date().toISOString(),
      lastResult: { added: 0, updated: 0, disabled: 0, total: 0, error: msg },
    }));
    throw err;
  }

  const list = insp.indexers;
  const { rows: existing } = await db.query<{
    id: string; name: string; implementation: string; settings: { url?: string; apiKey?: string }; options: Record<string, unknown>; enabled: boolean; priority: number;
  }>(`select id, name, implementation, settings, options, enabled, priority from indexer`);
  const byUrl = new Map(existing.map((e) => [normalizeSyncUrlKey(String(normalizeSettingsUrlSecrets(e.settings ?? {}).url ?? '')), e]));
  const seenUrls = new Set<string>();

  let added = 0;
  let updated = 0;
  let disabled = 0;

  for (const item of list) {
    const normSettings = normalizeSettingsUrlSecrets({ url: item.url, apiKey: item.apiKey });
    const normUrl = String(normSettings.url ?? item.url);
    const normKey = normalizeSyncUrlKey(normUrl);
    const normApiKey = typeof normSettings.apiKey === 'string' ? normSettings.apiKey : item.apiKey;
    seenUrls.add(normKey);
    const cur = byUrl.get(normKey);
    // prowlarrDisabledTill: Prowlarr's own failure backoff; activeIndexers skips the indexer until it passes.
    const incomingManagedOpts: Record<string, unknown> = { ...(item.options ?? {}), managedBy: 'prowlarr', prowlarrDisabledTill: item.disabledTill ?? null };
    if (!cur) {
      await db.query(
        `insert into indexer (name, implementation, settings, options, priority) values ($1, $2, $3, $4, $5)`,
        [item.name, item.kind, sealFields(normSettings), sealFields(incomingManagedOpts), item.priority ?? 25],
      );
      added++;
    } else {
      // Preserve admin's local overrides (proxyUrl, flaresolverrUrl, downloadClientId, categories, limits, H&R floors).
      const mergedOptions: Record<string, unknown> = { ...incomingManagedOpts, ...(cur.options ?? {}), managedBy: 'prowlarr' };
      for (const [k, v] of Object.entries(incomingManagedOpts)) {
        if ((PRESERVED_LOCAL_INDEXER_KEYS as readonly string[]).includes(k)) {
          const localVal = cur.options?.[k];
          const hasLocal = localVal !== undefined && localVal !== null && localVal !== '' && !(Array.isArray(localVal) && localVal.length === 0) && localVal !== 0;
          if (!hasLocal) mergedOptions[k] = v;
        } else {
          mergedOptions[k] = v;
        }
      }
      const optionsChanged = JSON.stringify(mergedOptions) !== JSON.stringify(cur.options ?? {});
      const needsUpdate = cur.name !== item.name
        || cur.settings?.apiKey !== normApiKey
        || normalizeSyncUrlKey(cur.settings?.url) !== normKey
        || cur.implementation !== item.kind
        || (item.priority !== undefined && cur.priority !== item.priority)
        || optionsChanged;
      if (needsUpdate) {
        await db.query(
          `update indexer set name = $2, implementation = $3, settings = $4, priority = coalesce($5, priority), options = $6 where id = $1`,
          [cur.id, item.name, item.kind, sealFields(normSettings), item.priority ?? null, sealFields(mergedOptions)],
        );
        updated++;
      }
    }
  }

  if (cfg.removeMissing) {
    for (const cur of existing) {
      const curKey = normalizeSyncUrlKey(String(normalizeSettingsUrlSecrets(cur.settings ?? {}).url ?? ''));
      if (cur.options?.managedBy === 'prowlarr' && cur.enabled && !seenUrls.has(curKey)) {
        await db.query(`update indexer set enabled = false where id = $1`, [cur.id]);
        disabled++;
      }
    }
  }

  const lastResult = {
    added,
    updated,
    disabled,
    total: list.length,
    ...(insp.version ? { version: insp.version } : {}),
    failingCount: insp.failingCount,
    ...(insp.healthWarnings.length ? { healthWarnings: insp.healthWarnings } : {}),
  };
  await setSetting(db, 'prowlarr.sync', sealFields({
    ...cfg,
    lastSyncAt: new Date().toISOString(),
    lastResult,
  }));
  if (added || updated || disabled) {
    await logActivity(db, {
      kind: 'prowlarr-sync',
      message: `Prowlarr sync: ${added} added, ${updated} updated, ${disabled} disabled (${list.length} total)`,
    });
    publish('activity', { kind: 'prowlarr-sync', ...lastResult });
  }
  return { ran: true, ...lastResult };
}

export async function getJackettSyncConfig(db: pg.Pool): Promise<JackettSyncConfig> {
  const saved = (await getSetting<Partial<JackettSyncConfig>>(db, 'jackett.sync')) ?? {};
  return {
    enabled: Boolean(saved.enabled),
    url: saved.url ?? '',
    apiKey: saved.apiKey,
    intervalHours: Math.max(1, Number(saved.intervalHours) || 6),
    removeMissing: Boolean(saved.removeMissing),
    lastSyncAt: saved.lastSyncAt ?? null,
    lastResult: saved.lastResult ?? null,
  };
}

/** Runs a live sync against the configured Jackett instance, importing each tracker individually via `t=indexers&configured=true`. */
export async function syncJackettIndexers(
  db: pg.Pool,
  opts: { force?: boolean; fetch?: typeof fetch } = {},
): Promise<{ ran: boolean; added: number; updated: number; disabled: number; total: number; skippedReason?: string }> {
  const cfg = await getJackettSyncConfig(db);
  if (!cfg.url || !cfg.apiKey) {
    return { ran: false, added: 0, updated: 0, disabled: 0, total: 0, skippedReason: 'Jackett sync URL/API key not configured' };
  }
  if (!opts.force && !cfg.enabled) {
    return { ran: false, added: 0, updated: 0, disabled: 0, total: 0, skippedReason: 'Jackett auto-sync is disabled' };
  }
  if (!opts.force && cfg.lastSyncAt) {
    const elapsedMs = Date.now() - new Date(cfg.lastSyncAt).getTime();
    if (elapsedMs < cfg.intervalHours * 3_600_000 - 60_000) {
      return { ran: false, added: 0, updated: 0, disabled: 0, total: 0, skippedReason: 'Sync interval not elapsed yet' };
    }
  }

  let list;
  try {
    list = await jackettIndexers({ url: cfg.url, apiKey: cfg.apiKey, fetch: opts.fetch });
  } catch (err) {
    const msg = (err as Error).message;
    await setSetting(db, 'jackett.sync', sealFields({
      ...cfg,
      lastSyncAt: new Date().toISOString(),
      lastResult: { added: 0, updated: 0, disabled: 0, total: 0, error: msg },
    }));
    throw err;
  }

  const { rows: existing } = await db.query<{
    id: string; name: string; implementation: string; settings: { url?: string; apiKey?: string }; options: Record<string, unknown>; enabled: boolean;
  }>(`select id, name, implementation, settings, options, enabled from indexer`);
  const byUrl = new Map(existing.map((e) => [normalizeSyncUrlKey(String(normalizeSettingsUrlSecrets(e.settings ?? {}).url ?? '')), e]));
  const seenUrls = new Set<string>();

  let added = 0;
  let updated = 0;
  let disabled = 0;

  for (const item of list) {
    const normSettings = normalizeSettingsUrlSecrets({ url: item.url, apiKey: item.apiKey });
    const normUrl = String(normSettings.url ?? item.url);
    const normKey = normalizeSyncUrlKey(normUrl);
    const normApiKey = typeof normSettings.apiKey === 'string' ? normSettings.apiKey : item.apiKey;
    seenUrls.add(normKey);
    const cur = byUrl.get(normKey);
    const incomingManagedOpts: Record<string, unknown> = { managedBy: 'jackett' };
    if (!cur) {
      await db.query(
        `insert into indexer (name, implementation, settings, options) values ($1, $2, $3, $4)`,
        [item.name, item.kind, sealFields(normSettings), sealFields({ managedBy: 'jackett', minimumSeeders: item.privacy === 'private' ? 1 : 2 })],
      );
      added++;
    } else {
      const mergedOptions = { ...(cur.options ?? {}), ...incomingManagedOpts };
      const needsUpdate = cur.name !== item.name
        || cur.settings?.apiKey !== normApiKey
        || normalizeSyncUrlKey(cur.settings?.url) !== normKey
        || cur.implementation !== item.kind
        || cur.options?.managedBy !== 'jackett';
      if (needsUpdate) {
        // Preserve admin's local `enabled` toggle and local Muse-only options (proxyUrl, flaresolverrUrl, downloadClientId).
        await db.query(
          `update indexer set name = $2, implementation = $3, settings = $4, options = $5 where id = $1`,
          [cur.id, item.name, item.kind, sealFields(normSettings), sealFields(mergedOptions)],
        );
        updated++;
      }
    }
  }

  if (cfg.removeMissing) {
    for (const cur of existing) {
      const curKey = normalizeSyncUrlKey(String(normalizeSettingsUrlSecrets(cur.settings ?? {}).url ?? ''));
      if (cur.options?.managedBy === 'jackett' && cur.enabled && !seenUrls.has(curKey)) {
        await db.query(`update indexer set enabled = false where id = $1`, [cur.id]);
        disabled++;
      }
    }
  }

  const lastResult = { added, updated, disabled, total: list.length };
  await setSetting(db, 'jackett.sync', sealFields({
    ...cfg,
    lastSyncAt: new Date().toISOString(),
    lastResult,
  }));
  if (added || updated || disabled) {
    await logActivity(db, {
      kind: 'jackett-sync',
      message: `Jackett sync: ${added} added, ${updated} updated, ${disabled} disabled (${list.length} total)`,
    });
    publish('activity', { kind: 'jackett-sync', ...lastResult });
  }
  return { ran: true, ...lastResult };
}

export function indexerOpsRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: typeof fetch }) {
  /** Read Prowlarr live auto-sync configuration (API key and URL credentials redacted). */
  app.get('/api/indexers/prowlarr/sync', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view Prowlarr sync' });
    const cfg = await getProwlarrSyncConfig(db);
    return {
      enabled: cfg.enabled,
      url: redactUrlCredentials(cfg.url),
      hasApiKey: Boolean(cfg.apiKey),
      intervalHours: cfg.intervalHours,
      removeMissing: cfg.removeMissing,
      lastSyncAt: cfg.lastSyncAt,
      lastResult: cfg.lastResult,
    };
  });

  /** Save Prowlarr live auto-sync configuration (preserves stored sealed API key and credentialed URL if omitted or echoed redacted). */
  app.put<{ Body: { enabled?: boolean; url?: string; apiKey?: string; intervalHours?: number; removeMissing?: boolean } }>('/api/indexers/prowlarr/sync', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          url: { type: 'string', maxLength: 500 },
          apiKey: { type: 'string', maxLength: 300 },
          intervalHours: { type: 'integer', minimum: 1, maximum: 168 },
          removeMissing: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure Prowlarr sync' });
    const cur = await getProwlarrSyncConfig(db);
    const incomingUrl = req.body.url !== undefined ? req.body.url.trim() : undefined;
    const nextUrl = incomingUrl === undefined
      ? cur.url
      : (cur.url && incomingUrl === redactUrlCredentials(cur.url) ? cur.url : validateHttpEndpoint(incomingUrl));
    const nextKey = req.body.apiKey !== undefined ? req.body.apiKey.trim() : cur.apiKey;
    const next: ProwlarrSyncConfig = {
      ...cur,
      ...(req.body.enabled !== undefined ? { enabled: req.body.enabled } : {}),
      ...(req.body.intervalHours !== undefined ? { intervalHours: req.body.intervalHours } : {}),
      ...(req.body.removeMissing !== undefined ? { removeMissing: req.body.removeMissing } : {}),
      url: nextUrl,
      apiKey: nextKey,
    };
    await setSetting(db, 'prowlarr.sync', sealFields(next));
    return {
      enabled: next.enabled,
      url: redactUrlCredentials(next.url),
      hasApiKey: Boolean(next.apiKey),
      intervalHours: next.intervalHours,
      removeMissing: next.removeMissing,
      lastSyncAt: next.lastSyncAt,
      lastResult: next.lastResult,
    };
  });

  /** Trigger a Prowlarr live sync right now. */
  app.post('/api/indexers/prowlarr/sync/run', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run Prowlarr sync' });
    try {
      return await syncProwlarrIndexers(db, { force: true, fetch: f });
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  /** Disconnect Prowlarr sync (optionally deleting indexers managed by Prowlarr). */
  app.delete<{ Querystring: { removeIndexers?: string } }>('/api/indexers/prowlarr/sync', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { removeIndexers: { enum: ['true', 'false', '1', '0'] } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can disconnect Prowlarr' });
    await db.query(`delete from setting where key = 'prowlarr.sync'`);
    let removedIndexers = 0;
    if (req.query.removeIndexers === 'true' || req.query.removeIndexers === '1') {
      const del = await db.query(`delete from indexer where options->>'managedBy' = 'prowlarr'`);
      removedIndexers = del.rowCount ?? 0;
    }
    return { ok: true, removedIndexers };
  });

  /** Read Jackett live auto-sync configuration (API key and URL credentials redacted). */
  app.get('/api/indexers/jackett/sync', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view Jackett sync' });
    const cfg = await getJackettSyncConfig(db);
    return {
      enabled: cfg.enabled,
      url: redactUrlCredentials(cfg.url),
      hasApiKey: Boolean(cfg.apiKey),
      intervalHours: cfg.intervalHours,
      removeMissing: cfg.removeMissing,
      lastSyncAt: cfg.lastSyncAt,
      lastResult: cfg.lastResult,
    };
  });

  /** Save Jackett live auto-sync configuration (preserves stored sealed API key and credentialed URL if omitted or echoed redacted). */
  app.put<{ Body: { enabled?: boolean; url?: string; apiKey?: string; intervalHours?: number; removeMissing?: boolean } }>('/api/indexers/jackett/sync', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          url: { type: 'string', maxLength: 500 },
          apiKey: { type: 'string', maxLength: 300 },
          intervalHours: { type: 'integer', minimum: 1, maximum: 168 },
          removeMissing: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure Jackett sync' });
    const cur = await getJackettSyncConfig(db);
    const incomingUrl = req.body.url !== undefined ? req.body.url.trim() : undefined;
    const nextUrl = incomingUrl === undefined
      ? cur.url
      : (cur.url && incomingUrl === redactUrlCredentials(cur.url) ? cur.url : validateHttpEndpoint(incomingUrl));
    const nextKey = req.body.apiKey !== undefined ? req.body.apiKey.trim() : cur.apiKey;
    const next: JackettSyncConfig = {
      ...cur,
      ...(req.body.enabled !== undefined ? { enabled: req.body.enabled } : {}),
      ...(req.body.intervalHours !== undefined ? { intervalHours: req.body.intervalHours } : {}),
      ...(req.body.removeMissing !== undefined ? { removeMissing: req.body.removeMissing } : {}),
      url: nextUrl,
      apiKey: nextKey,
    };
    await setSetting(db, 'jackett.sync', sealFields(next));
    return {
      enabled: next.enabled,
      url: redactUrlCredentials(next.url),
      hasApiKey: Boolean(next.apiKey),
      intervalHours: next.intervalHours,
      removeMissing: next.removeMissing,
      lastSyncAt: next.lastSyncAt,
      lastResult: next.lastResult,
    };
  });

  /** Trigger a Jackett live sync right now. */
  app.post('/api/indexers/jackett/sync/run', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run Jackett sync' });
    try {
      return await syncJackettIndexers(db, { force: true, fetch: f });
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  /** Disconnect Jackett sync (optionally deleting trackers managed by Jackett). */
  app.delete<{ Querystring: { removeIndexers?: string } }>('/api/indexers/jackett/sync', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { removeIndexers: { enum: ['true', 'false', '1', '0'] } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can disconnect Jackett' });
    await db.query(`delete from setting where key = 'jackett.sync'`);
    let removedIndexers = 0;
    if (req.query.removeIndexers === 'true' || req.query.removeIndexers === '1') {
      const del = await db.query(`delete from indexer where options->>'managedBy' = 'jackett'`);
      removedIndexers = del.rowCount ?? 0;
    }
    return { ok: true, removedIndexers };
  });

  /**
   * Interactive Multi-Indexer Diagnostic Search:
   * Queries all enabled (or selected) indexers in parallel, measures latency, evaluates top hits against a Quality Target,
   * and returns per-indexer diagnostics side-by-side.
   */
  app.post<{
    Body: { query: string; kind?: 'movie' | 'series' | 'music'; targetId?: string; indexerIds?: string[]; limit?: number };
  }>('/api/indexers/test-search', {
    schema: {
      body: {
        type: 'object',
        required: ['query'],
        additionalProperties: false,
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          kind: { enum: ['movie', 'series', 'music'] },
          targetId: { type: 'string', format: 'uuid' },
          indexerIds: { type: 'array', maxItems: 30, items: { type: 'string', format: 'uuid' } },
          limit: { type: 'integer', minimum: 1, maximum: 25 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run diagnostic indexer searches' });
    const kind = req.body.kind ?? 'movie';
    const perLimit = req.body.limit ?? 8;

    const { rows: indexers } = await db.query<IntegrationRow>(
      `select id, name, implementation, settings, options, enabled, caps, caps_fetched_at from indexer
       where enabled and ($1::uuid[] is null or id = any ($1::uuid[]))
       order by priority, name`,
      [req.body.indexerIds?.length ? req.body.indexerIds : null],
    );

    const defaults = await defaultQualityTargets(db);
    let target: QualityTarget = kind === 'music' ? defaults.music.config : defaults.video.config;
    let targetName = kind === 'music' ? defaults.music.name : defaults.video.name;
    if (req.body.targetId) {
      const { rows: [t] } = await db.query<{ name: string; config: QualityTarget }>(`select name, config from quality_target where id = $1`, [req.body.targetId]);
      if (t) { target = t.config; targetName = t.name; }
    }

    const engOpts = await engineOptions(db);
    const searchType = kind === 'movie' ? 'movie' : kind === 'series' ? 'tvsearch' : 'music';

    const results = await Promise.all(indexers.map(async (row) => {
      const opts = indexerOptions(row);
      const slot = await reserveIndexerSlot(db, row.id, opts, 'api');
      if (!slot.allowed) {
        return {
          indexerId: row.id,
          name: row.name,
          implementation: row.implementation,
          ok: false,
          latencyMs: 0,
          hitCount: 0,
          acceptedCount: 0,
          error: slot.reason ?? 'Indexer unavailable',
          topResults: [] as { title: string; sizeBytes?: number; seeders?: number; accepted: boolean; verdict: string; rejections: string[] }[],
        };
      }

      const client = indexerFor(row, f);
      const hadCachedCaps = Boolean(row.caps && row.caps_fetched_at && (Date.now() - new Date(row.caps_fetched_at).getTime() < 24 * 3_600_000));
      const t0 = Date.now();
      try {
        const liveCaps = client instanceof NewznabIndexer ? await client.caps(false) : null;
        const categories = resolveIndexerCategories(row, kind, liveCaps);
        const hits = await client.search({ type: searchType, q: req.body.query.trim(), limit: 40, ...(categories ? { categories } : {}) });
        if (!hadCachedCaps && liveCaps) {
          await db.query(`update indexer set caps = $2::jsonb, caps_fetched_at = now() where id = $1`, [row.id, JSON.stringify(liveCaps)]).catch(() => undefined);
        }
        const latencyMs = client.lastLatencyMs ?? Math.max(1, Date.now() - t0);
        await recordIndexerOutcome(db, row.id, { ok: true, latencyMs }).catch(() => undefined);

        let acceptedCount = 0;
        const evaluated = hits.map((h) => {
          const ageMinutes = h.publishedAt ? Math.max(0, (Date.now() - new Date(h.publishedAt).getTime()) / 60_000) : undefined;
          const ev = evaluate(
            {
              release: parse(h.title),
              title: h.title,
              sizeBytes: h.sizeBytes,
              seeders: h.seeders,
              indexer: row.name,
              protocol: h.protocol,
              ...(ageMinutes !== undefined && Number.isFinite(ageMinutes) ? { ageMinutes } : {}),
              ...(h.flags?.length ? { flags: h.flags as never } : {}),
              ...(h.passwordProtected ? { passwordProtected: true } : {}),
            },
            target,
            { ...engOpts, runtimeMinutes: kind === 'series' ? 45 : 120 },
          );
          if (ev.accepted) acceptedCount++;
          return {
            title: h.title,
            sizeBytes: h.sizeBytes,
            seeders: h.seeders,
            accepted: ev.accepted,
            verdict: ev.verdict,
            rejections: ev.rejections,
          };
        });
        evaluated.sort((a, b) => Number(b.accepted) - Number(a.accepted) || (b.seeders ?? 0) - (a.seeders ?? 0));

        return {
          indexerId: row.id,
          name: row.name,
          implementation: row.implementation,
          ok: true,
          latencyMs,
          hitCount: hits.length,
          acceptedCount,
          error: null as string | null,
          topResults: evaluated.slice(0, perLimit),
        };
      } catch (err) {
        const latencyMs = Math.max(1, Date.now() - t0);
        const msg = (err as Error).message;
        await recordIndexerOutcome(db, row.id, { ok: false, latencyMs, error: msg }).catch(() => undefined);
        return {
          indexerId: row.id,
          name: row.name,
          implementation: row.implementation,
          ok: false,
          latencyMs,
          hitCount: 0,
          acceptedCount: 0,
          error: msg,
          topResults: [],
        };
      }
    }));

    return {
      query: req.body.query.trim(),
      kind,
      targetName,
      queriedCount: results.length,
      totalHits: results.reduce((s, r) => s + r.hitCount, 0),
      totalAccepted: results.reduce((s, r) => s + r.acceptedCount, 0),
      indexers: results,
    };
  });

  /** Admin: unified Indexers overview combining redacted config, live health/budgets, cached caps, and RSS cursor state. */
  app.get('/api/indexers/overview', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view indexers overview' });
    const [healthList, { rows }] = await Promise.all([
      listIndexerHealth(db),
      db.query<{
        id: string;
        name: string;
        implementation: string;
        settings: Record<string, unknown>;
        options: Record<string, unknown>;
        enabled: boolean;
        priority: number;
        caps: IndexerCaps | null;
        caps_fetched_at: Date | null;
        rss_cursor_guid: string | null;
        rss_cursor_pub_date: Date | null;
        retry_after_until: Date | null;
      }>(
        `select id, name, implementation, settings, options, enabled, priority,
                caps, caps_fetched_at, rss_cursor_guid, rss_cursor_pub_date, retry_after_until
         from indexer
         order by priority asc, name asc`,
      ),
    ]);
    const healthById = new Map(healthList.map((h) => [h.indexerId, h]));
    const indexers = rows.map((r) => {
      const h = healthById.get(r.id);
      const opts = indexerOptions(r);
      const url = typeof r.settings?.url === 'string' ? redactUrlCredentials(r.settings.url) : '';
      const caps = r.caps;
      const supportedModes = caps
        ? (['search', 'tvsearch', 'movie', 'music'] as const).filter((m) => caps.modes?.[m]?.available)
        : [];
      return {
        id: r.id,
        name: r.name,
        implementation: r.implementation,
        protocol: r.implementation.toLowerCase() === 'newznab' ? 'usenet' : r.implementation.toLowerCase() === 'slskd' ? 'soulseek' : 'torrent',
        url,
        enabled: r.enabled,
        priority: r.priority,
        options: {
          ...opts,
          proxyUrl: opts.proxyUrl ? redactUrlCredentials(opts.proxyUrl) : '',
          flaresolverrUrl: opts.flaresolverrUrl ? redactUrlCredentials(opts.flaresolverrUrl) : '',
        },
        health: h ?? null,
        caps: caps ? {
          server: caps.server ?? null,
          modes: supportedModes,
          categoryCount: caps.categories?.length ?? 0,
          limits: caps.limits ?? null,
          fetchedAt: r.caps_fetched_at ? r.caps_fetched_at.toISOString() : null,
        } : null,
        rssCursorPubDate: r.rss_cursor_pub_date ? r.rss_cursor_pub_date.toISOString() : null,
        retryAfterUntil: r.retry_after_until ? r.retry_after_until.toISOString() : null,
      };
    });
    return {
      indexers,
      summary: {
        total: indexers.length,
        enabled: indexers.filter((i) => i.enabled).length,
        healthy: indexers.filter((i) => i.health?.status === 'healthy').length,
        cooldown: indexers.filter((i) => i.health?.status === 'cooldown').length,
        budgetExceeded: indexers.filter((i) => i.health?.status === 'budget-exceeded').length,
      },
    };
  });

  /** Admin: force-refresh `<caps>` XML for one indexer and persist it to PostgreSQL. */
  app.post<{ Params: { id: string } }>('/api/indexers/:id/refresh-caps', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can refresh indexer capabilities' });
    const { rows: [row] } = await db.query<IntegrationRow>(
      `select id, name, implementation, settings, options, enabled, priority, caps, caps_fetched_at from indexer where id = $1`,
      [req.params.id],
    );
    if (!row) return reply.code(404).send({ error: 'Indexer not found' });
    const caps = await refreshIndexerCaps(db, row, f, true);
    return { ok: true, id: row.id, caps };
  });

  /** Admin: test all enabled indexers in parallel, refreshing caps and unified health state. */
  app.post('/api/indexers/test-all', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can test indexers' });
    const { rows } = await db.query<IntegrationRow>(
      `select id, name, implementation, settings, options, enabled, priority, caps, caps_fetched_at
       from indexer where enabled order by priority, name`,
    );
    const results = await Promise.all(rows.map(async (row) => {
      const idx = indexerFor(row, f);
      const t0 = Date.now();
      const res = await idx.test();
      const latencyMs = idx.lastLatencyMs ?? Math.max(1, Date.now() - t0);
      if (res.ok) {
        if (idx instanceof NewznabIndexer) {
          const freshCaps = await idx.caps(false).catch(() => null);
          if (freshCaps) {
            await db.query(`update indexer set caps = $2::jsonb, caps_fetched_at = now() where id = $1`, [row.id, JSON.stringify(freshCaps)]).catch(() => undefined);
          }
        }
        await recordIndexerOutcome(db, row.id, { ok: true, latencyMs, countRequest: true }).catch(() => undefined);
      } else {
        await recordIndexerOutcome(db, row.id, { ok: false, latencyMs, error: res.error, countRequest: true }).catch(() => undefined);
      }
      return { id: row.id, name: row.name, implementation: row.implementation, latencyMs, ...res };
    }));
    return {
      tested: results.length,
      passed: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  });
}
