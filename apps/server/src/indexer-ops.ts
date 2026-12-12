// Prowlarr & Jackett Live Auto-Sync, Proxy/FlareSolverr Bridge, Aggregator Indexer Presets & Multi-Indexer Diagnostic Search.
import { jackettIndexers, prowlarrInspect, type ClientDiagnostic } from '@muse/acquire';
import type { Aggregator } from '@muse/cache';
import { parse } from '@muse/parser';
import { evaluate, type QualityTarget } from '@muse/quality';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { defaultQualityTargets, engineOptions, indexerFor, indexerOptions, wrapIndexerFetch, type IntegrationRow } from './acquire.ts';
export { wrapIndexerFetch };
import { can } from './auth.ts';
import { recordIndexerOutcome, reserveIndexerSlot } from './indexer-health.ts';
import { getSetting, logActivity, publish, setSetting } from './jobs.ts';
import { normalizeSettingsUrlSecrets, redactUrlCredentials, sealFields } from './secrets.ts';

export type IndexerPresetItem = {
  id: string;
  name: string;
  implementation: 'torznab' | 'newznab';
  privacy: 'public' | 'semi-private' | 'private';
  url: string;
  description: string;
  categories: ('movies' | 'tv' | 'anime' | 'music')[];
  defaultCategories: number[];
  requiresApiKey: boolean;
  needsFlareSolverr: boolean;
  recommendedOptions: {
    apiDailyLimit?: number;
    grabDailyLimit?: number;
    minimumSeeders?: number;
    minSeedRatio?: number;
    minSeedTimeMinutes?: number;
  };
};

export const BUILTIN_INDEXER_PRESETS: readonly IndexerPresetItem[] = [
  {
    id: 'nzbgeek',
    name: 'NZBgeek',
    implementation: 'newznab',
    privacy: 'private',
    url: 'https://api.nzbgeek.info',
    description: 'Popular community Usenet indexer covering movies, TV, anime, and music.',
    categories: ['movies', 'tv', 'anime', 'music'],
    defaultCategories: [2000, 5000, 5070, 3000],
    requiresApiKey: true,
    needsFlareSolverr: false,
    recommendedOptions: { apiDailyLimit: 2000, grabDailyLimit: 500 },
  },
  {
    id: 'drunkenslug',
    name: 'DrunkenSlug',
    implementation: 'newznab',
    privacy: 'private',
    url: 'https://api.drunkenslug.com',
    description: 'High-completion Usenet indexer for movies, TV, and 4K/remux releases.',
    categories: ['movies', 'tv', 'music'],
    defaultCategories: [2000, 5000, 3000],
    requiresApiKey: true,
    needsFlareSolverr: false,
    recommendedOptions: { apiDailyLimit: 1000, grabDailyLimit: 100 },
  },
  {
    id: 'animetosho-newznab',
    name: 'AnimeTosho (Usenet)',
    implementation: 'newznab',
    privacy: 'public',
    url: 'https://feed.animetosho.org',
    description: 'Keyless anime Usenet/NZB indexer mirroring seasonal fansub and Blu-ray releases.',
    categories: ['anime', 'tv'],
    defaultCategories: [5070, 5000],
    requiresApiKey: false,
    needsFlareSolverr: false,
    recommendedOptions: { apiDailyLimit: 1000 },
  },
  {
    id: 'animetosho-torznab',
    name: 'AnimeTosho (Torznab)',
    implementation: 'torznab',
    privacy: 'public',
    url: 'https://feed.animetosho.org',
    description: 'Keyless anime Torznab feed with direct magnet/torrent support.',
    categories: ['anime', 'tv'],
    defaultCategories: [5070, 5000],
    requiresApiKey: false,
    needsFlareSolverr: false,
    recommendedOptions: { apiDailyLimit: 1000, minimumSeeders: 2 },
  },
  {
    id: 'torrentleech',
    name: 'TorrentLeech (via Prowlarr/Jackett)',
    implementation: 'torznab',
    privacy: 'private',
    url: 'http://prowlarr:9696/1/api',
    description: 'General private tracker with 10-day / 1.0 ratio H&R protection defaults.',
    categories: ['movies', 'tv', 'anime', 'music'],
    defaultCategories: [2000, 5000, 5070, 3000],
    requiresApiKey: true,
    needsFlareSolverr: true,
    recommendedOptions: { apiDailyLimit: 1000, minimumSeeders: 2, minSeedRatio: 1.0, minSeedTimeMinutes: 14400 },
  },
  {
    id: 'generic-prowlarr-torznab',
    name: 'Custom Torznab (Prowlarr / Jackett)',
    implementation: 'torznab',
    privacy: 'semi-private',
    url: 'http://localhost:9696/1/api',
    description: 'Generic Torznab endpoint template for any Prowlarr or Jackett indexer bridge.',
    categories: ['movies', 'tv', 'anime', 'music'],
    defaultCategories: [2000, 5000, 5070, 3000],
    requiresApiKey: true,
    needsFlareSolverr: false,
    recommendedOptions: { apiDailyLimit: 1500, minimumSeeders: 2 },
  },
];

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
  const byUrl = new Map(existing.map((e) => [String(normalizeSettingsUrlSecrets(e.settings ?? {}).url ?? ''), e]));
  const seenUrls = new Set<string>();

  let added = 0;
  let updated = 0;
  let disabled = 0;

  for (const item of list) {
    const normSettings = normalizeSettingsUrlSecrets({ url: item.url, apiKey: item.apiKey });
    const normUrl = String(normSettings.url ?? item.url);
    const normApiKey = typeof normSettings.apiKey === 'string' ? normSettings.apiKey : item.apiKey;
    seenUrls.add(normUrl);
    const cur = byUrl.get(normUrl);
    const incomingManagedOpts: Record<string, unknown> = { ...(item.options ?? {}), managedBy: 'prowlarr' };
    if (!cur) {
      await db.query(
        `insert into indexer (name, implementation, settings, options, priority) values ($1, $2, $3, $4, $5)`,
        [item.name, item.kind, sealFields(normSettings), sealFields(incomingManagedOpts), item.priority ?? 25],
      );
      added++;
    } else {
      const mergedOptions = { ...(cur.options ?? {}), ...incomingManagedOpts };
      const optionsChanged = Object.entries(incomingManagedOpts).some(([k, v]) => cur.options?.[k] !== v);
      const needsUpdate = cur.name !== item.name
        || cur.settings?.apiKey !== normApiKey
        || cur.settings?.url !== normUrl
        || cur.implementation !== item.kind
        || (item.priority !== undefined && cur.priority !== item.priority)
        || optionsChanged;
      if (needsUpdate) {
        // Preserve admin's local `enabled` toggle and local Muse-only options (proxyUrl, flaresolverrUrl, downloadClientId).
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
      const curUrl = String(normalizeSettingsUrlSecrets(cur.settings ?? {}).url ?? '');
      if (cur.options?.managedBy === 'prowlarr' && cur.enabled && !seenUrls.has(curUrl)) {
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
  const byUrl = new Map(existing.map((e) => [String(normalizeSettingsUrlSecrets(e.settings ?? {}).url ?? ''), e]));
  const seenUrls = new Set<string>();

  let added = 0;
  let updated = 0;
  let disabled = 0;

  for (const item of list) {
    const normSettings = normalizeSettingsUrlSecrets({ url: item.url, apiKey: item.apiKey });
    const normUrl = String(normSettings.url ?? item.url);
    const normApiKey = typeof normSettings.apiKey === 'string' ? normSettings.apiKey : item.apiKey;
    seenUrls.add(normUrl);
    const cur = byUrl.get(normUrl);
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
        || cur.settings?.url !== normUrl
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
      const curUrl = String(normalizeSettingsUrlSecrets(cur.settings ?? {}).url ?? '');
      if (cur.options?.managedBy === 'jackett' && cur.enabled && !seenUrls.has(curUrl)) {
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

function isValidPreset(p: Record<string, unknown>): p is IndexerPresetItem {
  return typeof p.id === 'string'
    && typeof p.name === 'string'
    && (p.implementation === 'torznab' || p.implementation === 'newznab')
    && typeof p.url === 'string'
    && Array.isArray(p.categories);
}

export function indexerOpsRoutes(app: FastifyInstance, { db, fetch: f, agg }: { db: pg.Pool; fetch?: typeof fetch; agg?: Aggregator }) {
  /** Curated indexer presets from Aggregator with local built-in fallback. */
  app.get<{ Querystring: { protocol?: string; privacy?: string; category?: string } }>('/api/indexers/presets', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          protocol: { enum: ['torznab', 'newznab'] },
          privacy: { enum: ['public', 'semi-private', 'private'] },
          category: { enum: ['movies', 'tv', 'anime', 'music'] },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can browse indexer presets' });
    let source: 'aggregator' | 'builtin' = 'builtin';
    let version = '2026.12.1';
    let presets: IndexerPresetItem[] = [...BUILTIN_INDEXER_PRESETS];

    if (agg) {
      const remote = await agg.indexerPresets(req.query).catch(() => undefined);
      if (remote && Array.isArray(remote.presets)) {
        const valid = remote.presets.filter(isValidPreset);
        if (valid.length > 0 || remote.count === 0) {
          presets = valid;
          version = typeof remote.version === 'string' ? remote.version : version;
          source = 'aggregator';
        }
      }
    }

    if (source === 'builtin') {
      if (req.query.protocol) presets = presets.filter((p) => p.implementation === req.query.protocol);
      if (req.query.privacy) presets = presets.filter((p) => p.privacy === req.query.privacy);
      if (req.query.category) presets = presets.filter((p) => p.categories.includes(req.query.category as 'movies' | 'tv' | 'anime' | 'music'));
    }

    const { rows: installed } = await db.query<{ name: string; settings: { url?: string } }>(`select name, settings from indexer`);
    const installedUrls = new Set(installed.map((i) => String(i.settings?.url ?? '').toLowerCase()).filter(Boolean));
    const installedNames = new Set(installed.map((i) => i.name.toLowerCase()));

    return {
      source,
      version,
      presets: presets.map((p) => ({
        ...p,
        installed: installedUrls.has(p.url.toLowerCase()) || installedNames.has(p.name.toLowerCase()),
      })),
    };
  });

  /** One-click install an indexer from a preset with recommended H&R / daily API budget defaults. */
  app.post<{
    Params: { id: string };
    Body: { name?: string; url?: string; apiKey?: string; proxyUrl?: string; flaresolverrUrl?: string; dailyApiLimit?: number; dailyGrabLimit?: number };
  }>('/api/indexers/presets/:id/install', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', pattern: '^[a-z0-9-]{2,60}$' } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 120 },
          url: { type: 'string', maxLength: 500 },
          apiKey: { type: 'string', maxLength: 300 },
          proxyUrl: { type: 'string', maxLength: 500 },
          flaresolverrUrl: { type: 'string', maxLength: 500 },
          dailyApiLimit: { type: 'integer', minimum: 0, maximum: 1_000_000 },
          dailyGrabLimit: { type: 'integer', minimum: 0, maximum: 1_000_000 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can install indexers' });
    let list: IndexerPresetItem[] = [...BUILTIN_INDEXER_PRESETS];
    if (agg) {
      const remote = await agg.indexerPresets().catch(() => undefined);
      if (remote && Array.isArray(remote.presets)) {
        const valid = remote.presets.filter(isValidPreset);
        if (valid.length) list = valid;
      }
    }
    const presetItem = list.find((p) => p.id === req.params.id);
    if (!presetItem) return reply.code(404).send({ error: 'Indexer preset not found' });

    const finalUrl = validateHttpEndpoint(req.body.url?.trim() || presetItem.url);
    const proxyUrl = validateHttpEndpoint(req.body.proxyUrl);
    const flaresolverrUrl = validateHttpEndpoint(req.body.flaresolverrUrl);
    const apiKey = req.body.apiKey?.trim() ?? '';
    if (presetItem.requiresApiKey && !apiKey) {
      return reply.code(400).send({ error: `${presetItem.name} requires an API key` });
    }

    const name = req.body.name?.trim() || presetItem.name;
    const options = {
      dailyApiLimit: req.body.dailyApiLimit ?? presetItem.recommendedOptions.apiDailyLimit ?? 0,
      dailyGrabLimit: req.body.dailyGrabLimit ?? presetItem.recommendedOptions.grabDailyLimit ?? 0,
      minimumSeeders: presetItem.recommendedOptions.minimumSeeders ?? 1,
      minSeedRatio: presetItem.recommendedOptions.minSeedRatio ?? 0,
      minSeedTimeMinutes: presetItem.recommendedOptions.minSeedTimeMinutes ?? 0,
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(flaresolverrUrl ? { flaresolverrUrl } : {}),
    };

    const { rows: [created] } = await db.query<{ id: string; name: string }>(
      `insert into indexer (name, implementation, settings, options) values ($1, $2, $3, $4) returning id, name`,
      [name, presetItem.implementation, sealFields(normalizeSettingsUrlSecrets({ url: finalUrl, apiKey })), sealFields(options)],
    );
    publish('activity', { kind: 'indexer-installed', indexerId: created!.id });
    const safeOptions = {
      ...options,
      ...(options.proxyUrl ? { proxyUrl: redactUrlCredentials(options.proxyUrl) } : {}),
      ...(options.flaresolverrUrl ? { flaresolverrUrl: redactUrlCredentials(options.flaresolverrUrl) } : {}),
    };
    return reply.code(201).send({ id: created!.id, name: created!.name, implementation: presetItem.implementation, options: safeOptions });
  });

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
      `select id, name, implementation, settings, options, enabled from indexer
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
      const t0 = Date.now();
      try {
        const hits = await client.search({ type: searchType, q: req.body.query.trim(), limit: 40 });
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
}
