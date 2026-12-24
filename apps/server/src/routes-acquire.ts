import { CLIENT_OPTIONS, CONFIG, getConfig, INDEXER_OPTIONS, normalizeClientCategories, optionsSchema, sectionSchema, setConfig, type Config, type Section } from './config.ts';
import { explainFailure } from './explain.ts';
import { jackettIndexers, prowlarrInspect, type IndexerRelease, type QueueItem } from '@muse/acquire';
import { fromArrProfile, parseMusic, preset, PRESETS, testTarget, type ArrCustomFormat, type ArrQualityProfile, type PresetId, type QualityTarget } from '@muse/quality';
import { parse } from '@muse/parser';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { addToBlocklist, applyDownloadThrottle, applyLibraryRename, applyRename, autoMatchCategories, cancelPending, canSafelyDeleteDownloadData, clientFor, removeFromClient, DEFAULT_NAMING, downloadRemotePath, effectiveRemoveCompleted, findPreviewReleases, findReleases, grab, grabPendingNow, indexerFor, invalidateDownloadClientCache, libraryRenamePlan, localPath, NAMING_PRESETS, notifyHook, pathMappings, previewNaming, pushRelease, qualityLabel, queueSnapshot, renamePlan, type Decision, type IntegrationRow, type NamingFormat, type PathMapping, type PushReleaseInput, type StreamThrottleState, unitsFor as unitsForSeason } from './acquire.ts';
import { getDownloadsOverview, importTrackedDownload, syncTrackedDownloads } from './tracked-downloads.ts';
import { can } from './auth.ts';
import { recordIndexerOutcome, resetIndexerHealth } from './indexer-health.ts';
import { getJackettSyncConfig, getProwlarrSyncConfig, validateHttpEndpoint } from './indexer-ops.ts';
import { auditDownloadClient } from './integration-health.ts';
import { enqueue, getSetting, logActivity, publish, raise, setSetting } from './jobs.ts';
import { attentionActions } from './routes-core.ts';
import { importHooks } from './routes-import.ts';
import { redact, SECRET_KEYS } from './routes-mediaserver.ts';
import { normalizeSettingsUrlSecrets, redactUrlCredentials, sealFields, sealRecord, unsealRecord } from './secrets.ts';
import { visibleWorks } from './library.ts';
import { allowedRatings, certification, withinCap } from './routes-people.ts';

type Fetch = typeof fetch;
export type MetadataKeys = { tmdb?: string; tvdb?: string; omdb?: string; opensubtitles?: string };

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

/** Imported Sonarr/Radarr quality profiles become Quality Targets; anything the controls can't express is flagged for review. */
importHooks.qualityProfiles = async (db, plan) => {
  const map = new Map<number, string>();
  const app = plan.source.app;
  if (app !== 'sonarr' && app !== 'radarr') return map;
  for (const p of plan.qualityProfiles) {
    const r = fromArrProfile({ app, profile: p.raw as ArrQualityProfile, customFormats: plan.customFormats.map((c) => c.raw as ArrCustomFormat) });
    const name = (await db.query(`select 1 from quality_target where name = $1`, [r.target.name])).rowCount ? `${r.target.name} (${app})` : r.target.name;
    const { rows: [row] } = await db.query<{ id: string }>(`insert into quality_target (name, config) values ($1, $2) on conflict (name) do update set config = excluded.config returning id`, [name, { ...r.target, name }]);
    map.set(p.sourceId, row!.id);
    if (r.unmapped.length) {
      await raise(db, { kind: 'unmapped-format', tone: 'info', title: `Check “${name}”: ${r.unmapped.length} custom format${r.unmapped.length === 1 ? '' : 's'} became custom rules`, detail: r.unmapped.map((u) => u.name).join(', '), actions: [{ label: 'Open Quality Targets', action: 'open', payload: { to: '/settings' } }, { label: 'Looks fine', action: 'dismiss' }], dedupeKey: `unmapped:${row!.id}` });
    }
  }
  return map;
};

function integrationRoutes(app: FastifyInstance, db: pg.Pool, table: 'indexer' | 'download_client', f?: Fetch) {
  const base = table === 'indexer' ? '/api/indexers' : '/api/download-clients';
  const stripClientCategory = (settings: Record<string, unknown>) => {
    if (table !== 'download_client') return settings;
    const { category: _ignored, ...rest } = settings;
    return rest;
  };
  const test = async (r: IntegrationRow) => {
    try {
      if (table === 'indexer') {
        const idx = indexerFor(r, f);
        const res = await idx.test();
        if (res.ok && r.id) {
          const lat = idx.lastLatencyMs ?? 1;
          await db.query(
            `update indexer set last_ok_at = now(), last_error = null, failures = 0, disabled_until = null, latency_ms = $2 where id = $1`,
            [r.id, lat],
          ).catch(() => undefined);
          await recordIndexerOutcome(db, r.id, { ok: true, latencyMs: lat }).catch(() => undefined);
        }
        return res.ok ? res : { ...res, error: explainFailure(res.error, r.implementation, r.name) };
      }
      const report = await auditDownloadClient(db, { ...r, enabled: true }, f, { autoHeal: Boolean(r.id) });
      if (!report.reachable) {
        return { ok: false as const, error: explainFailure(report.error ?? '', r.implementation, r.name) };
      }
      return {
        ok: true as const,
        ...(report.version ? { version: report.version } : {}),
        ...(report.diagnostics.length ? { warnings: report.diagnostics } : {}),
        ...(report.autoHealedMapping ? { autoHealedMapping: report.autoHealedMapping } : {}),
        info: {
          version: report.version ?? undefined,
          apiVersion: report.apiVersion ?? undefined,
          defaultDownloadDir: report.defaultDownloadDir ?? undefined,
          categoryDownloadDir: report.categoryDownloadDir ?? undefined,
          categories: report.categories,
          availableCategories: report.availableCategories,
          categoryDirs: report.categoryDirs,
          freeSpaceBytes: report.freeSpaceBytes ?? undefined,
          paused: report.paused,
          directories: report.directories,
        },
      };
    } catch (err) {
      return { ok: false as const, error: explainFailure(err, r.implementation, r.name) };
    }
  };
  const cols = table === 'indexer' ? 'id, name, implementation, settings, options, enabled, priority, last_ok_at as "lastOkAt", last_error as "lastError", latency_ms as "latencyMs", failures, disabled_until as "disabledUntil"' : 'id, name, implementation, settings, options, enabled, category';
  const selectRowCols = table === 'indexer' ? 'id, name, implementation, settings, options, enabled, priority' : 'id, name, implementation, settings, options, enabled, category';
  const defaults = table === 'indexer' ? INDEXER_OPTIONS : CLIENT_OPTIONS;

  const redactIntegrationUrls = (obj: Record<string, unknown> | null | undefined) => {
    if (!obj) return {};
    const out = { ...obj };
    for (const k of ['url', 'proxyUrl', 'flaresolverrUrl']) {
      if (typeof out[k] === 'string' && out[k]) out[k] = redactUrlCredentials(out[k] as string);
    }
    return out;
  };

  app.get(base, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view integrations' });
    return (await db.query(`select ${cols} from ${table} order by name`)).rows.map((r) => ({
      ...r,
      settings: redactIntegrationUrls(redact(r.settings) as Record<string, unknown>),
      options: redactIntegrationUrls(
        table === 'download_client'
          ? { ...defaults, ...r.options, removeCompleted: effectiveRemoveCompleted(r) }
          : { ...defaults, ...r.options },
      ),
    }));
  });

  app.post<{ Body: { name: string; implementation: string; settings: Record<string, unknown>; options?: Record<string, unknown>; enabled?: boolean; priority?: number; category?: string } }>(base, {
    schema: { body: { type: 'object', required: ['name', 'implementation', 'settings'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1 }, implementation: { type: 'string' }, settings: { type: 'object', required: ['url'], properties: { url: { type: 'string', pattern: '^https?://' } } }, options: optionsSchema(table), enabled: { type: 'boolean' }, priority: { type: 'integer' }, category: { type: 'string' } } } },
  }, async (req, reply) => {
    if (table === 'download_client' && req.body.implementation.toLowerCase() === 'slskd' && req.body.options?.addPaused === true) {
      return reply.code(400).send({ error: 'slskd does not support adding downloads paused' });
    }
    const cleanSettings = normalizeSettingsUrlSecrets(stripClientCategory(req.body.settings));
    const normalizedOptions: Record<string, unknown> = { ...(req.body.options ?? {}) };
    if (table === 'download_client' && normalizedOptions.categories !== undefined) {
      normalizedOptions.categories = normalizeClientCategories(normalizedOptions.categories);
    }
    const hasPerMediaCats = table === 'download_client'
      && Object.keys(normalizeClientCategories(normalizedOptions.categories)).length > 0;
    const category = table === 'download_client'
      ? (req.body.category !== undefined
          ? req.body.category.trim()
          : (typeof req.body.settings.category === 'string' && req.body.settings.category.trim())
            || (hasPerMediaCats ? '' : 'muse'))
      : undefined;
    const r = { id: '', enabled: true, ...req.body, settings: cleanSettings, options: normalizedOptions, ...(category !== undefined ? { category } : {}) } as IntegrationRow;
    let result;
    try {
      result = await test(r);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    if (!result.ok) return reply.code(400).send({ error: result.error });
    const sealedOptions = sealFields(normalizedOptions);
    const { rows: [row] } = table === 'indexer'
      ? await db.query(`insert into indexer (name, implementation, settings, options, enabled, priority) values ($1, $2, $3, $4, $5, $6) returning id`, [r.name, r.implementation.toLowerCase(), sealFields(cleanSettings), sealedOptions, r.enabled, req.body.priority ?? 25])
      : await db.query(`insert into download_client (name, implementation, settings, options, enabled, category) values ($1, $2, $3, $4, $5, $6) returning id`, [r.name, r.implementation.toLowerCase(), sealFields(cleanSettings), sealedOptions, r.enabled, category]);
    const needsPostCreateHeal = table === 'download_client' && (
      ('info' in result
        && result.info
        && 'directories' in result.info
        && Array.isArray(result.info.directories)
        && result.info.directories.some((d) => d.status === 'unreadable'))
      || ('warnings' in result
        && Array.isArray(result.warnings)
        && result.warnings.some((w) => w.code === 'download-dir-subdir-pending'))
    );
    if (needsPostCreateHeal) {
      const healed = await test({ ...r, id: row.id }).catch(() => null);
      if (healed?.ok) result = healed;
    }
    return reply.code(201).send({ id: row.id, ...result });
  });

  /** Secrets left out of the body keep their stored value. */
  app.patch<{ Params: { id: string }; Body: { name?: string; settings?: Record<string, unknown>; options?: Record<string, unknown>; enabled?: boolean; priority?: number; category?: string; allowOffline?: boolean } }>(`${base}/:id`, {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 120 },
          settings: { type: 'object', properties: { url: { type: 'string', pattern: '^https?://' } } },
          options: optionsSchema(table),
          enabled: { type: 'boolean' },
          priority: { type: 'integer' },
          category: { type: 'string', maxLength: 120 },
          allowOffline: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    const { rows: [cur] } = await db.query<IntegrationRow>(`select ${selectRowCols} from ${table} where id = $1`, [req.params.id]);
    if (!cur) return reply.code(404).send({ error: 'Not found' });
    if (table === 'download_client' && cur.implementation.toLowerCase() === 'slskd' && req.body.options?.addPaused === true) {
      return reply.code(400).send({ error: 'slskd does not support adding downloads paused' });
    }
    const rawIncoming = stripClientCategory(
      Object.fromEntries(Object.entries(req.body.settings ?? {}).filter(([k, v]) => !(SECRET_KEYS.test(k) && (v === '' || (typeof v === 'object' && v !== null))))),
    );
    // Preserve stored credentialed URL if caller echoed back its redacted placeholder.
    if (typeof rawIncoming.url === 'string' && typeof cur.settings.url === 'string' && rawIncoming.url === redactUrlCredentials(cur.settings.url)) {
      rawIncoming.url = cur.settings.url;
    }
    const mergedSettings = normalizeSettingsUrlSecrets(stripClientCategory({ ...cur.settings, ...rawIncoming }));
    const incomingOpts: Record<string, unknown> = { ...(req.body.options ?? {}) };
    if (table === 'download_client' && incomingOpts.categories !== undefined) {
      incomingOpts.categories = normalizeClientCategories(incomingOpts.categories);
    }
    for (const k of ['proxyUrl', 'flaresolverrUrl']) {
      if (typeof incomingOpts[k] === 'string' && typeof cur.options?.[k] === 'string' && incomingOpts[k] === redactUrlCredentials(cur.options[k] as string)) {
        incomingOpts[k] = cur.options[k];
      }
    }
    const nextOptions = { ...(cur.options ?? {}), ...incomingOpts };
    const nextCategory = req.body.category !== undefined ? req.body.category.trim() : cur.category;
    const next: IntegrationRow = {
      ...cur,
      ...req.body,
      settings: mergedSettings,
      options: nextOptions,
      ...(table === 'download_client' ? { category: nextCategory } : {}),
    };
    let testResult: Awaited<ReturnType<typeof test>> | undefined;
    const proxyChanged = table === 'indexer' && (
      (incomingOpts.flaresolverrUrl !== undefined && String(incomingOpts.flaresolverrUrl ?? '') !== String(cur.options?.flaresolverrUrl ?? ''))
      || (incomingOpts.proxyUrl !== undefined && String(incomingOpts.proxyUrl ?? '') !== String(cur.options?.proxyUrl ?? ''))
    );
    const needsTest = Boolean(
      req.body.settings
      || req.body.enabled === true
      || (table === 'download_client' && (req.body.category !== undefined || req.body.options?.categories !== undefined) && next.enabled)
      || (proxyChanged && next.enabled),
    );
    if (needsTest && !req.body.allowOffline) {
      testResult = await test(next);
      if (!testResult.ok) return reply.code(400).send({ error: testResult.error });
    }
    const indexerSettingsChanged = table === 'indexer' && Boolean(req.body.settings);
    await db.query(
      table === 'indexer'
        ? `update indexer
           set name = $2, settings = $3, enabled = $4, priority = coalesce($5, priority), options = options || $6,
               failures = 0, disabled_until = null, retry_after_until = null, last_error = null,
               rss_cursor_guid = case when $7 then null else rss_cursor_guid end,
               rss_cursor_pub_date = case when $7 then null else rss_cursor_pub_date end
           where id = $1`
        : `update download_client set name = $2, settings = $3, enabled = $4, category = coalesce($5, category), options = options || $6 where id = $1`,
      table === 'indexer'
        ? [cur.id, next.name, sealFields(next.settings), next.enabled, req.body.priority ?? null, sealFields(incomingOpts), indexerSettingsChanged]
        : [cur.id, next.name, sealFields(next.settings), next.enabled, req.body.category !== undefined ? nextCategory : null, sealFields(incomingOpts)],
    );
    if (indexerSettingsChanged) {
      await db.query(
        `update indexer_health set consecutive_failures = 0, last_error = null, cooldown_until = null, updated_at = now() where indexer_id = $1`,
        [cur.id],
      ).catch(() => undefined);
    }
    if (table === 'indexer' && next.name !== cur.name) {
      await db.query(
        `update grab
         set release = jsonb_set(jsonb_set(release, '{indexer}', to_jsonb($2::text), true), '{indexerId}', to_jsonb($3::text), true)
         where release->>'indexerId' = $3 or (not (release ? 'indexerId') and lower(release->>'indexer') = lower($1))`,
        [cur.name, next.name, cur.id],
      );
    }
    if (table === 'download_client') invalidateDownloadClientCache(cur.id);
    return { ok: true, ...(testResult?.ok ? testResult : {}) };
  });

  app.delete<{ Params: { id: string } }>(`${base}/:id`, { schema: { params: uuidParam } }, async (req, reply) => {
    const r = await db.query(`delete from ${table} where id = $1`, [req.params.id]);
    if (table === 'download_client') invalidateDownloadClientCache(req.params.id);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Not found' });
  });

  app.post<{ Params: { id: string } }>(`${base}/:id/test`, { schema: { params: uuidParam } }, async (req, reply) => {
    const { rows: [r] } = await db.query<IntegrationRow>(`select ${selectRowCols} from ${table} where id = $1`, [req.params.id]);
    return r ? test(r) : reply.code(404).send({ error: 'Not found' });
  });

  if (table === 'download_client') {
    /** Probes a download client's live categories & save folders (either an existing client by ID or unsaved form values). */
    app.post<{ Body: { id?: string; implementation?: string; settings?: Record<string, unknown> } }>(`${base}/inspect`, {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', format: 'uuid' },
            implementation: { type: 'string', minLength: 1, maxLength: 60 },
            settings: { type: 'object', properties: { url: { type: 'string', pattern: '^https?://' } } },
          },
        },
      },
    }, async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can inspect download clients' });
      let cur: IntegrationRow | undefined;
      if (req.body.id) {
        const { rows: [existing] } = await db.query<IntegrationRow>(`select ${selectRowCols} from download_client where id = $1`, [req.body.id]);
        if (!existing) return reply.code(404).send({ error: 'Download client not found' });
        cur = existing;
      }
      const impl = (req.body.implementation || cur?.implementation || '').toLowerCase();
      if (!impl) return reply.code(400).send({ error: 'Download client implementation is required' });
      const rawIncoming = stripClientCategory(
        Object.fromEntries(Object.entries(req.body.settings ?? {}).filter(([k, v]) => !(SECRET_KEYS.test(k) && (v === '' || (typeof v === 'object' && v !== null))))),
      );
      if (cur && typeof rawIncoming.url === 'string' && typeof cur.settings.url === 'string' && rawIncoming.url === redactUrlCredentials(cur.settings.url)) {
        rawIncoming.url = cur.settings.url;
      }
      const mergedSettings = normalizeSettingsUrlSecrets({ ...(cur?.settings ?? {}), ...rawIncoming });
      if (typeof mergedSettings.url !== 'string' || !mergedSettings.url) {
        return reply.code(400).send({ error: 'Download client URL is required' });
      }
      try {
        const cli = clientFor({ id: cur?.id ?? '', name: cur?.name ?? impl, implementation: impl, settings: mergedSettings, options: {}, enabled: true }, f);
        if (cli.inspect) {
          const info = await cli.inspect();
          const available = info.categories ?? [];
          return {
            ok: true,
            version: info.version ?? null,
            categories: available,
            categoryDirs: info.categoryDirs ?? {},
            suggested: autoMatchCategories(available),
            defaultDownloadDir: info.defaultDownloadDir ?? null,
            diagnostics: info.diagnostics,
          };
        }
        const res = await cli.test();
        if (!res.ok) return reply.code(400).send({ error: explainFailure(res.error, impl) });
        return { ok: true, version: res.version ?? null, categories: [], categoryDirs: {}, suggested: {}, defaultDownloadDir: null, diagnostics: res.warnings ?? [] };
      } catch (err) {
        return reply.code(400).send({ error: explainFailure(err, impl) });
      }
    });
  }
}

export function acquireRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  integrationRoutes(app, db, 'indexer', f);
  integrationRoutes(app, db, 'download_client', f);

  attentionActions['indexer-retry'] = async (d, p) => {
    await resetIndexerHealth(d, String(p.id));
    return 'MUSE will use it on the next search.';
  };

  /** Connects Prowlarr, imports/updates all enabled indexers, and persists live auto-sync configuration. */
  app.post<{ Body: { url: string; apiKey: string } }>('/api/indexers/prowlarr', {
    schema: { body: { type: 'object', required: ['url', 'apiKey'], properties: { url: { type: 'string', pattern: '^https?://' }, apiKey: { type: 'string', minLength: 1 } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can connect Prowlarr' });
    const cleanUrl = validateHttpEndpoint(req.body.url);
    const cleanKey = req.body.apiKey.trim();
    let insp;
    try {
      insp = await prowlarrInspect({ url: cleanUrl, apiKey: cleanKey, fetch: f });
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const { rows: existingRows } = await db.query<{
      id: string; name: string; implementation: string; settings: { url?: string; apiKey?: string }; options: Record<string, unknown>; priority: number;
    }>(`select id, name, implementation, settings, options, priority from indexer`);
    const existingByUrl = new Map(
      existingRows
        .map((r) => [String(normalizeSettingsUrlSecrets(r.settings ?? {}).url ?? '').toLowerCase(), r] as const)
        .filter(([u]) => Boolean(u)),
    );
    let added = 0;
    let updated = 0;
    for (const i of insp.indexers) {
      const normSettings = normalizeSettingsUrlSecrets({ url: i.url, apiKey: i.apiKey });
      const normUrl = String(normSettings.url ?? i.url).toLowerCase();
      const cur = existingByUrl.get(normUrl);
      const managedOpts: Record<string, unknown> = { ...(i.options ?? {}), managedBy: 'prowlarr' };
      if (!cur) {
        const { rows: [inserted] } = await db.query<{ id: string }>(
          `insert into indexer (name, implementation, settings, options, priority) values ($1, $2, $3, $4, $5) returning id`,
          [i.name, i.kind, sealFields(normSettings), sealFields(managedOpts), i.priority ?? 25],
        );
        existingByUrl.set(normUrl, { id: inserted!.id, name: i.name, implementation: i.kind, settings: normSettings as { url?: string; apiKey?: string }, options: managedOpts, priority: i.priority ?? 25 });
        added++;
      } else {
        const mergedOptions = { ...(cur.options ?? {}), ...managedOpts };
        const needsUpdate = cur.name !== i.name
          || cur.settings?.apiKey !== (typeof normSettings.apiKey === 'string' ? normSettings.apiKey : i.apiKey)
          || cur.implementation !== i.kind
          || cur.options?.managedBy !== 'prowlarr';
        if (needsUpdate) {
          await db.query(
            `update indexer set name = $2, implementation = $3, settings = $4, priority = coalesce($5, priority), options = $6 where id = $1`,
            [cur.id, i.name, i.kind, sealFields(normSettings), i.priority ?? null, sealFields(mergedOptions)],
          );
          updated++;
        }
      }
    }
    const prevSync = await getProwlarrSyncConfig(db);
    await setSetting(db, 'prowlarr.sync', sealFields({
      enabled: prevSync.url ? prevSync.enabled : true,
      url: cleanUrl,
      apiKey: cleanKey,
      intervalHours: prevSync.intervalHours || 6,
      removeMissing: prevSync.removeMissing,
      lastSyncAt: new Date().toISOString(),
      lastResult: {
        added,
        updated,
        disabled: 0,
        total: insp.indexers.length,
        ...(insp.version ? { version: insp.version } : {}),
        failingCount: insp.failingCount,
        ...(insp.healthWarnings.length ? { healthWarnings: insp.healthWarnings } : {}),
      },
    }));
    return {
      added,
      total: insp.indexers.length,
      ...(insp.version ? { version: insp.version } : {}),
      failingCount: insp.failingCount,
      ...(insp.healthWarnings.length ? { healthWarnings: insp.healthWarnings } : {}),
    };
  });

  /** Connects Jackett, imports/updates every configured tracker individually, and persists live auto-sync configuration. */
  app.post<{ Body: { url: string; apiKey: string } }>('/api/indexers/jackett', {
    schema: { body: { type: 'object', required: ['url', 'apiKey'], properties: { url: { type: 'string', pattern: '^https?://' }, apiKey: { type: 'string', minLength: 1 } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can connect Jackett' });
    const cleanUrl = validateHttpEndpoint(req.body.url);
    const cleanKey = req.body.apiKey.trim();
    let list;
    try {
      list = await jackettIndexers({ url: cleanUrl, apiKey: cleanKey, fetch: f });
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const { rows: existingRows } = await db.query<{
      id: string; name: string; implementation: string; settings: { url?: string; apiKey?: string }; options: Record<string, unknown>;
    }>(`select id, name, implementation, settings, options from indexer`);
    const existingByUrl = new Map(
      existingRows
        .map((r) => [String(normalizeSettingsUrlSecrets(r.settings ?? {}).url ?? '').toLowerCase(), r] as const)
        .filter(([u]) => Boolean(u)),
    );
    let added = 0;
    let updated = 0;
    for (const i of list) {
      const normSettings = normalizeSettingsUrlSecrets({ url: i.url, apiKey: i.apiKey });
      const normUrl = String(normSettings.url ?? i.url).toLowerCase();
      const cur = existingByUrl.get(normUrl);
      if (!cur) {
        const opts = { managedBy: 'jackett', minimumSeeders: i.privacy === 'private' ? 1 : 2 };
        const { rows: [inserted] } = await db.query<{ id: string }>(
          `insert into indexer (name, implementation, settings, options) values ($1, $2, $3, $4) returning id`,
          [i.name, i.kind, sealFields(normSettings), sealFields(opts)],
        );
        existingByUrl.set(normUrl, { id: inserted!.id, name: i.name, implementation: i.kind, settings: normSettings as { url?: string; apiKey?: string }, options: opts });
        added++;
      } else {
        const mergedOptions = { ...(cur.options ?? {}), managedBy: 'jackett' };
        const needsUpdate = cur.name !== i.name
          || cur.settings?.apiKey !== (typeof normSettings.apiKey === 'string' ? normSettings.apiKey : i.apiKey)
          || cur.implementation !== i.kind
          || cur.options?.managedBy !== 'jackett';
        if (needsUpdate) {
          await db.query(
            `update indexer set name = $2, implementation = $3, settings = $4, options = $5 where id = $1`,
            [cur.id, i.name, i.kind, sealFields(normSettings), sealFields(mergedOptions)],
          );
          updated++;
        }
      }
    }
    const prevSync = await getJackettSyncConfig(db);
    await setSetting(db, 'jackett.sync', sealFields({
      enabled: prevSync.url ? prevSync.enabled : true,
      url: cleanUrl,
      apiKey: cleanKey,
      intervalHours: prevSync.intervalHours || 6,
      removeMissing: prevSync.removeMissing,
      lastSyncAt: new Date().toISOString(),
      lastResult: { added, updated, disabled: 0, total: list.length },
    }));
    return { added, total: list.length };
  });

  // ---------- Quality Targets ----------
  app.get('/api/quality/presets', async () => Object.keys(PRESETS).map((id) => ({ id, ...preset(id as PresetId) })));
  // Curated release-group lists (attribute pack) a target can copy into its trusted / never-use groups.
  app.get('/api/quality/group-lists', async () => {
    const { currentAttributePack } = await import('./changes.ts');
    return (await currentAttributePack(db))?.groupLists ?? {};
  });
  app.get('/api/quality/targets', async () => {
    const [defaultMusicTargetId, res] = await Promise.all([
      getSetting<string>(db, 'quality.defaultMusicTargetId'),
      db.query<{ id: string; name: string; config: QualityTarget; isDefault: boolean; titles: number; createdAt: Date | string }>(
        `select id, name, config, is_default as "isDefault",
                (select count(*) from work where target_id = q.id)::int as titles,
                created_at as "createdAt"
         from quality_target q order by name`,
      ),
    ]);
    const musicTargets = res.rows
      .filter((t) => t.config?.kind === 'music')
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault)
        || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
        || a.name.localeCompare(b.name));
    const effectiveMusicId = musicTargets.some((t) => t.id === defaultMusicTargetId)
      ? defaultMusicTargetId
      : (musicTargets[0]?.id ?? null);
    return res.rows.map(({ createdAt: _createdAt, ...t }) => ({
      ...t,
      isMusicDefault: t.config?.kind === 'music' && t.id === effectiveMusicId,
    }));
  });

  const targetSchema = { type: 'object', required: ['name', 'config'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1 }, config: { type: 'object', required: ['criteriaOrder'] }, isDefault: { type: 'boolean' } } } as const;
  type SaveTargetResult =
    | { ok: true; id: string }
    | { ok: false; status: 400 | 404 | 409; error: string };
  const saveTarget = async (id: string | null, b: { name: string; config: QualityTarget; isDefault?: boolean }): Promise<SaveTargetResult> => {
    const name = b.name.trim();
    if (!name) return { ok: false, status: 400, error: 'Target name cannot be empty' };
    const isMusic = b.config?.kind === 'music';
    const configToSave = { ...b.config, name };
    const client = await db.connect();
    try {
      await client.query('begin');
      const prevRow = id
        ? (await client.query<{ is_default: boolean; kind: string | null }>(`select is_default, config->>'kind' as kind from quality_target where id = $1`, [id])).rows[0]
        : undefined;
      if (!isMusic && b.isDefault) {
        await client.query(`update quality_target set is_default = false where is_default`);
      }
      const { rows: [row] } = id
        ? await client.query<{ id: string; is_default: boolean; kind: string | null }>(
          `update quality_target
             set name = $2,
                 config = $3,
                 is_default = case when $5 then false else coalesce($4, is_default) end
           where id = $1
           returning id, is_default, config->>'kind' as kind`,
          [id, name, configToSave, b.isDefault ?? null, isMusic],
        )
        : await client.query<{ id: string; is_default: boolean; kind: string | null }>(
          `insert into quality_target (name, config, is_default)
           values (
             $1,
             $2,
             case when $4 then false else coalesce($3, not exists (select 1 from quality_target where coalesce(config->>'kind', 'video') <> 'music')) end
           )
           returning id, is_default, config->>'kind' as kind`,
          [name, configToSave, b.isDefault ?? null, isMusic],
        );
      if (!row) {
        await client.query('rollback');
        return { ok: false, status: 404, error: 'Not found' };
      }
      if (isMusic) {
        if (b.isDefault === true) {
          await client.query(
            `insert into setting (key, value) values ('quality.defaultMusicTargetId', to_jsonb($1::text))
             on conflict (key) do update set value = excluded.value`,
            [row.id],
          );
        } else if (id && b.isDefault === false) {
          await client.query(
            `delete from setting where key = 'quality.defaultMusicTargetId' and (value #>> '{}') = $1`,
            [row.id],
          );
        } else if (prevRow?.is_default && prevRow.kind === 'music') {
          await client.query(
            `insert into setting (key, value) values ('quality.defaultMusicTargetId', to_jsonb($1::text))
             on conflict (key) do nothing`,
            [row.id],
          );
        }
      } else if (id) {
        await client.query(
          `delete from setting where key = 'quality.defaultMusicTargetId' and (value #>> '{}') = $1`,
          [row.id],
        );
      }
      await client.query('commit');
      return { ok: true, id: row.id };
    } catch (err) {
      await client.query('rollback');
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr?.code === '23505' && pgErr.constraint === 'quality_target_name_key') {
        return { ok: false, status: 409, error: `A Quality Target named “${name}” already exists. Edit the existing target or choose a different name.` };
      }
      throw err;
    } finally {
      client.release();
    }
  };
  app.post<{ Body: { name: string; config: QualityTarget; isDefault?: boolean } }>('/api/quality/targets', { schema: { body: targetSchema } }, async (req, reply) => {
    const res = await saveTarget(null, req.body);
    return res.ok ? reply.code(201).send({ id: res.id }) : reply.code(res.status).send({ error: res.error });
  });
  app.put<{ Params: { id: string }; Body: { name: string; config: QualityTarget; isDefault?: boolean } }>('/api/quality/targets/:id', { schema: { params: uuidParam, body: targetSchema } }, async (req, reply) => {
    const res = await saveTarget(req.params.id, req.body);
    return res.ok ? { id: res.id } : reply.code(res.status).send({ error: res.error });
  });
  /** Sets an existing target as the default for its media kind (video vs music) without overwriting its saved config. */
  app.post<{ Params: { id: string } }>('/api/quality/targets/:id/make-default', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can change default targets' });
    const { rows: [t] } = await db.query<{ id: string; kind: string | null }>(`select id, config->>'kind' as kind from quality_target where id = $1`, [req.params.id]);
    if (!t) return reply.code(404).send({ error: 'Not found' });
    if (t.kind === 'music') {
      await setSetting(db, 'quality.defaultMusicTargetId', t.id);
      return { id: t.id, kind: 'music' };
    }
    const client = await db.connect();
    try {
      await client.query('begin');
      await client.query(`update quality_target set is_default = false where is_default`);
      await client.query(`update quality_target set is_default = true where id = $1`, [t.id]);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    return { id: t.id, kind: 'video' };
  });
  app.delete<{ Params: { id: string } }>('/api/quality/targets/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    const [defaultMusicTargetId, targetRes] = await Promise.all([
      getSetting<string>(db, 'quality.defaultMusicTargetId'),
      db.query<{ id: string; is_default: boolean; kind: string | null }>(`select id, is_default, config->>'kind' as kind from quality_target where id = $1`, [req.params.id]),
    ]);
    const target = targetRes.rows[0];
    if (!target) return reply.code(404).send({ error: 'Not found' });
    if (target.is_default) return reply.code(400).send({ error: 'Pick another default before deleting this one' });
    if (target.kind === 'music' && defaultMusicTargetId === target.id) {
      const { rows: [other] } = await db.query<{ n: number }>(`select count(*)::int as n from quality_target where config->>'kind' = 'music' and id <> $1`, [target.id]);
      if ((other?.n ?? 0) > 0) return reply.code(400).send({ error: 'Pick another music default before deleting this one' });
    }
    const r = await db.query(`delete from quality_target where id = $1 and not is_default`, [req.params.id]);
    if (!r.rowCount) return reply.code(400).send({ error: 'Pick another default before deleting this one' });
    await db.query(`delete from setting where key = 'quality.defaultMusicTargetId' and (value #>> '{}') = $1`, [req.params.id]);
    return reply.code(204).send();
  });

  /** "Test this target": replays recently seen releases, the current library, and any pasted sample titles against an unsaved target. */
  app.post<{ Body: { config: QualityTarget; sampleTitles?: string[] } }>('/api/quality/test', async (req) => {
    const samples = (req.body.sampleTitles ?? []).map((s) => s.trim()).filter(Boolean);
    if (samples.length) {
      return testTarget(
        req.body.config,
        samples.map((title) => ({ release: parse(title), title })),
      );
    }
    const { rows } = await db.query<{ title: string; size: number | null }>(
      `select distinct on (t) t as title, s as size from (
         select jsonb_array_elements(data->'top')->>'title' as t, null::float8 as s from activity where kind = 'search'
         union all select release_title, size::float8 from file where release_title is not null
       ) x where t is not null limit 300`,
    );
    return testTarget(req.body.config, rows.map((r) => ({ release: parse(r.title), title: r.title, sizeBytes: r.size ?? undefined })));
  });

  // ---------- Interactive search ----------
  // Results are kept a few minutes, so sorting, filtering or reopening doesn't ask every indexer again.
  const recent = new Map<string, { at: number; body: unknown }>();
  const unitsFor = (workId: string, season?: number, episodes?: number[]) => unitsForSeason(db, workId, season, episodes);
  const formatDecisions = (decisions: Decision[], unitIds: string[]) => decisions.map((d, i) => {
    const r = d.candidate.release;
    const music = parseMusic(d.release.title);
    return {
      rank: i + 1, release: d.release, accepted: d.accepted, verdict: d.verdict, rejections: d.rejections, matches: d.matches, misses: d.misses, unitIds,
      music: music.formats.length ? music : null,
      // What the name says, for the sortable columns and for which episodes a release covers.
      facts: {
        quality: [r.resolution, r.source].filter(Boolean).join(' '), resolution: r.resolution ?? null, source: r.source ?? null, codec: r.videoCodec ?? null,
        hdr: r.hdr, audio: [...r.audioCodecs.slice(0, 1), r.audioChannels, r.atmos && 'atmos'].filter(Boolean), edition: r.edition ?? null,
        service: r.streamingService ?? null, proper: r.proper || r.repack, languages: r.languages, group: r.releaseGroup ?? null, season: r.season ?? r.seasons?.[0] ?? null, episodes: r.episodes ?? null, seasonPack: Boolean(r.seasonPack), title: r.title },
    };
  });

  app.get<{ Params: { id: string }; Querystring: { season?: string; episode?: string; version?: string; q?: string; fresh?: string; scope?: 'all' } }>('/api/works/:id/releases', {
    schema: { params: uuidParam, querystring: { type: 'object', properties: { season: { type: 'string', pattern: '^\\d+$' }, episode: { type: 'string', pattern: '^\\d+$' }, version: { type: 'string', format: 'uuid' }, q: { type: 'string', maxLength: 300 }, fresh: { type: 'string' }, scope: { enum: ['all'] } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can search indexers' });
    const key = JSON.stringify([req.params.id, req.query.season, req.query.episode, req.query.version, req.query.q?.trim(), req.query.scope]);
    const hit = recent.get(key);
    if (hit && !req.query.fresh && Date.now() - hit.at < 5 * 60_000) return hit.body;
    const season = req.query.season !== undefined ? Number(req.query.season) : undefined;
    const episode = req.query.episode !== undefined ? Number(req.query.episode) : undefined;
    const unitIds = await unitsFor(req.params.id, season, episode !== undefined ? [episode] : undefined);
    const want = season !== undefined
      ? { season, episodes: episode !== undefined ? [episode] : undefined, unitIds, label: '' }
      : req.query.scope === 'all'
        ? { unitIds: [], label: '' }
        : undefined;
    const text = req.query.q?.trim();
    if (req.query.version) {
      const { rows: [wk] } = await db.query<{ kind: string }>(`select kind from work where id = $1`, [req.params.id]);
      if (wk && (wk.kind === 'album' || wk.kind === 'track' || wk.kind === 'artist')) {
        throw Object.assign(new Error('Extra versions are not supported for music'), { statusCode: 400 });
      }
    }
    const { decisions } = await findReleases(db, req.params.id, want, f, req.query.version ?? null, 'interactive', text ? { text, anyTitle: true } : {});
    const body = formatDecisions(decisions, unitIds);
    recent.set(key, { at: Date.now(), body });
    if (recent.size > 200) recent.delete(recent.keys().next().value!);
    return body;
  });

  /** Admin: interactive release search for any movie, TV show, music album, or song (even before adding it to the library). */
  app.get<{
    Querystring: { type: 'movie' | 'tv' | 'album' | 'track'; tmdbId?: string; mbid?: string; artist?: string; title?: string; year?: string; imdbId?: string; tvdbId?: string; season?: string; episode?: string; q?: string; fresh?: string };
  }>('/api/releases/search', {
    schema: {
      querystring: {
        type: 'object',
        required: ['type'],
        additionalProperties: false,
        properties: {
          type: { enum: ['movie', 'tv', 'album', 'track'] },
          tmdbId: { type: 'string', pattern: '^[1-9]\\d*$' },
          mbid: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' },
          artist: { type: 'string', maxLength: 300 },
          title: { type: 'string', maxLength: 300 },
          year: { type: 'string', pattern: '^\\d{4}$' },
          imdbId: { type: 'string', pattern: '^tt\\d{4,12}$' },
          tvdbId: { type: 'string', pattern: '^[1-9]\\d*$' },
          season: { type: 'string', pattern: '^\\d+$' },
          episode: { type: 'string', pattern: '^\\d+$' },
          q: { type: 'string', maxLength: 300 },
          fresh: { type: 'string' },
        },
      },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can search indexers' });
    const isMusic = req.query.type === 'album' || req.query.type === 'track';
    if (!isMusic && !req.query.tmdbId) return reply.code(400).send({ error: 'tmdbId is required for movie and TV release searches' });
    if (isMusic && !req.query.title?.trim() && !req.query.q?.trim()) return reply.code(400).send({ error: 'title or q is required for music release searches' });
    const key = JSON.stringify(['preview', req.query.type, isMusic ? req.query.mbid?.trim().toLowerCase() : req.query.tmdbId, req.query.title?.trim(), req.query.artist?.trim(), req.query.season, req.query.episode, req.query.q?.trim()]);
    const hit = recent.get(key);
    if (hit && !req.query.fresh && Date.now() - hit.at < 5 * 60_000) return hit.body;
    const res = await findPreviewReleases(db, {
      type: req.query.type,
      tmdbId: req.query.tmdbId ? Number(req.query.tmdbId) : undefined,
      mbid: req.query.mbid,
      artist: req.query.artist,
      title: req.query.title,
      year: req.query.year ? Number(req.query.year) : undefined,
      imdbId: req.query.imdbId,
      tvdbId: req.query.tvdbId ? Number(req.query.tvdbId) : undefined,
      season: req.query.season !== undefined ? Number(req.query.season) : undefined,
      episode: req.query.episode !== undefined ? Number(req.query.episode) : undefined,
      text: req.query.q?.trim() || undefined,
    }, f);
    const body = formatDecisions(res.decisions, res.unitIds);
    recent.set(key, { at: Date.now(), body });
    if (recent.size > 200) recent.delete(recent.keys().next().value!);
    return body;
  });

  /** Admin: blocklist a bad/fake release directly from Interactive Search without downloading it first. */
  app.post<{ Params: { id: string }; Body: { title: string; guid?: string; infoHash?: string; indexer?: string; protocol?: string; sizeBytes?: number; reason?: string } }>('/api/works/:id/blocklist', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['title'],
        additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 500 },
          guid: { type: 'string', maxLength: 500 },
          infoHash: { type: 'string', maxLength: 128 },
          indexer: { type: 'string', maxLength: 200 },
          protocol: { type: 'string', maxLength: 32 },
          sizeBytes: { type: 'number', minimum: 0 },
          reason: { type: 'string', maxLength: 300 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can blocklist releases' });
    await addToBlocklist(db, {
      workId: req.params.id,
      title: req.body.title,
      guid: req.body.guid ?? null,
      infoHash: req.body.infoHash ?? null,
      indexerName: req.body.indexer ?? null,
      protocol: req.body.protocol ?? null,
      sizeBytes: req.body.sizeBytes ?? null,
      qualityLabel: qualityLabel(parse(req.body.title)),
      reasonCode: 'manual',
      reason: req.body.reason?.trim() || 'Blocked from interactive search',
    });
    for (const k of [...recent.keys()]) if (k.includes(req.params.id)) recent.delete(k);
    await logActivity(db, { kind: 'blocklisted', workId: req.params.id, message: `Blocklisted ${req.body.title}` });
    return reply.code(201).send({ ok: true });
  });

  /** Admin: trigger an immediate automatic search for a single season (picks the best season pack or missing episodes). */
  app.post<{ Params: { id: string; season: string } }>('/api/works/:id/season/:season/search', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, season: { type: 'string', pattern: '^\\d+$' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can search seasons' });
    const season = Number(req.params.season);
    const unitIds = await unitsFor(req.params.id, season);
    if (!unitIds.length) return reply.code(404).send({ error: `No episodes found for season ${season}` });
    const { decisions } = await findReleases(db, req.params.id, { season, unitIds, label: `Season ${season}` }, f, null, 'automatic');
    const best = decisions.find((d) => d.accepted);
    if (!best) return { grabbed: false, searched: decisions.length, message: `Searched ${decisions.length} releases for Season ${season}; none fit your Quality Target.` };
    const grabId = await grab(db, req.params.id, unitIds, { release: best.release, verdict: best.verdict }, f, null);
    if (!grabId) return reply.code(409).send({ error: 'No download client configured for this release protocol.' });
    return reply.code(201).send({ grabbed: true, grabId, release: best.release.title, verdict: best.verdict });
  });

  /** Grabs a release. `season`/`episodes` say which episodes it covers when the name doesn't (or says it wrong). */
  app.post<{ Params: { id: string }; Body: { release: IndexerRelease; unitIds?: string[]; season?: number; episodes?: number[]; verdict?: string; version?: string | null } }>('/api/works/:id/grab', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['release'],
        additionalProperties: false,
        properties: {
          release: {
            type: 'object',
            required: ['title', 'downloadUrl', 'protocol'],
            properties: {
              title: { type: 'string', minLength: 1, maxLength: 500 },
              downloadUrl: { type: 'string', minLength: 1, maxLength: 4000, pattern: '^(https?://|magnet:|slskd://)' },
              protocol: { enum: ['torrent', 'usenet', 'soulseek'] },
            },
          },
          unitIds: { type: 'array', maxItems: 500, items: { type: 'string', format: 'uuid' } },
          season: { type: 'integer', minimum: 0, maximum: 500 },
          episodes: { type: 'array', maxItems: 500, items: { type: 'integer', minimum: 0, maximum: 5000 } },
          verdict: { type: 'string', maxLength: 500 },
          version: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] },
        },
      },
    },
  }, async (req, reply) => {
    if (req.body.version) {
      const { rows: [wk] } = await db.query<{ kind: string }>(`select kind from work where id = $1`, [req.params.id]);
      if (wk && (wk.kind === 'album' || wk.kind === 'track' || wk.kind === 'artist')) {
        return reply.code(400).send({ error: 'Extra versions are not supported for music' });
      }
    }
    let unitIds: string[];
    if (req.body.season !== undefined) {
      unitIds = await unitsFor(req.params.id, req.body.season, req.body.episodes);
    } else if (req.body.unitIds?.length) {
      const uniqueIds = [...new Set(req.body.unitIds)];
      const { rows: owned } = await db.query<{ id: string }>(
        `select id from unit where work_id = $1 and id = any ($2::uuid[])`,
        [req.params.id, uniqueIds],
      );
      if (owned.length !== uniqueIds.length) {
        return reply.code(400).send({ error: 'One or more unitIds do not belong to this work' });
      }
      unitIds = uniqueIds;
    } else {
      unitIds = [];
    }
    const id = await grab(db, req.params.id, unitIds, { release: req.body.release, verdict: req.body.verdict }, f, req.body.version ?? null);
    return id ? reply.code(201).send({ grabId: id }) : reply.code(409).send({ error: 'No download client for this kind of release. Add one in Settings.' });
  });

  // ---------- Queue ----------
  app.get('/api/queue', async (req) => {
    const isAdmin = can(req.user, 'admin');
    const live = new Map(queueSnapshot().map((q) => [q.grabId, q]));
    const { rows } = await db.query<{
      id: string;
      workId: string;
      unitIds: string[];
      title: string;
      release: string | null;
      status: string;
      error: string | null;
      verdict: string | null;
      grabbedAt: Date;
      client: string | null;
    }>(
      `select g.id, g.work_id as "workId", g.unit_ids as "unitIds", w.title, g.release->>'title' as release, g.status, g.error, g.verdict, g.grabbed_at as "grabbedAt", c.name as client
       from grab g join work w on w.id = g.work_id left join download_client c on c.id = g.client_id
       where g.status in ('grabbed', 'downloading', 'importing') or g.updated_at > now() - interval '1 day' order by g.grabbed_at desc`,
    );
    const visible = req.user?.ratingCap
      ? await visibleWorks(db, [...new Set(rows.map((r) => r.workId))], allowedRatings(req.user.ratingCap))
      : null;
    return rows
      .filter((r) => !visible || visible.has(r.workId))
      .map((r) => ({
        ...r,
        ...(isAdmin ? {} : { release: null, error: null, verdict: null, client: null }),
        progress: live.get(r.id)?.progress ?? (r.status === 'imported' ? 1 : 0),
        etaSeconds: live.get(r.id)?.etaSeconds,
        state: live.get(r.id)?.state,
        sizeBytes: live.get(r.id)?.sizeBytes,
      }));
  });

  app.delete<{ Params: { id: string }; Querystring: { deleteData?: string; blocklist?: string } }>('/api/queue/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can remove downloads' });
    const { rows: [g] } = await db.query(`select g.status, g.client_item_id, g.work_id, g.release, c.id as cid, c.name, c.implementation, c.settings, c.enabled from grab g left join download_client c on c.id = g.client_id where g.id = $1`, [req.params.id]);
    if (!g) return reply.code(404).send({ error: 'Not in the queue' });
    const wantDeleteData = req.query.deleteData === 'true';
    if (wantDeleteData && g.status === 'imported') {
      return reply.code(409).send({ error: 'Refused to delete download data for an already imported grab' });
    }
    if (g.cid && g.client_item_id) {
      const cli = clientFor({ id: g.cid, name: g.name, implementation: g.implementation, settings: g.settings, enabled: g.enabled }, f);
      let deleteData = wantDeleteData;
      let hit: QueueItem | undefined;
      let mappings: PathMapping[] = [];
      if (wantDeleteData) {
        const [items, maps, filesRes, rootsRes] = await Promise.all([
          cli.list().catch(() => []),
          pathMappings(db),
          db.query<{ path: string }>(`select path from file`),
          db.query<{ path: string }>(`select path from root_folder`),
        ]);
        mappings = maps;
        hit = items.find((i) => i.id.toLowerCase() === String(g.client_item_id).toLowerCase());
        if (!hit || !canSafelyDeleteDownloadData(mappings, g.cid, hit, filesRes.rows.map((r) => r.path), rootsRes.rows.map((r) => r.path))) {
          return reply.code(409).send({ error: 'Refused to delete download data because its folder overlaps a library folder' });
        }
        deleteData = true;
      }
      try {
        await removeFromClient(db, cli, { id: g.cid, implementation: g.implementation }, g.client_item_id, deleteData, hit, mappings);
      } catch (err) {
        return reply.code(502).send({ error: `Could not cancel download in ${g.name}: ${(err as Error).message}` });
      }
    }
    if (req.query.blocklist === 'true') {
      await addToBlocklist(db, {
        workId: g.work_id,
        title: g.release.title,
        guid: g.release.guid,
        infoHash: g.release.infoHash,
        indexerId: g.release.indexerId,
        indexerName: g.release.indexer,
        protocol: g.release.protocol,
        sizeBytes: g.release.sizeBytes,
        qualityLabel: qualityLabel(parse(g.release.title)),
        reasonCode: 'queue-removed',
        reason: 'Removed from the queue',
      });
    }
    await db.query(`update grab set status = 'failed', error = 'Removed', updated_at = now() where id = $1`, [req.params.id]);
    await db.query(`update tracked_download set state = 'ignored', updated_at = now() where grab_id = $1`, [req.params.id]).catch(() => undefined);
    return reply.code(204).send();
  });

  /** Import a finished download by hand (for when automatic import is off in Settings → Download handling). */
  app.post<{ Params: { id: string } }>('/api/queue/:id/import', { schema: { params: uuidParam } }, async (req, reply) => {
    const item = queueSnapshot().find((q) => q.grabId === req.params.id);
    if (!item || !['completed', 'seeding'].includes(item.state)) return reply.code(409).send({ error: 'That download hasn’t finished yet' });
    const { rows: [g] } = await db.query<{ client_id: string }>(
      `update grab set status = 'importing', updated_at = now() where id = $1 and status <> 'imported' returning client_id`,
      [req.params.id],
    );
    if (!g) return reply.code(409).send({ error: 'This download has already been imported' });
    const remote = downloadRemotePath(item);
    await enqueue(db, 'import-download', { grabId: req.params.id, path: remote ? await localPath(db, g.client_id, remote) : remote, remote }, { dedupeKey: `import-download:${req.params.id}` });
    return reply.code(202).send({ queued: true });
  });

  /** Admin: blocklist one failed/stalled grab and immediately queue a search for a replacement release. */
  app.post<{ Params: { id: string } }>('/api/queue/:id/retry', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can retry downloads' });
    const { rows: [g] } = await db.query<{ status: string; work_id: string; release: Partial<IndexerRelease>; client_item_id: string | null; cid: string | null; name: string | null; implementation: string | null; settings: Record<string, unknown> | null; enabled: boolean | null }>(
      `select g.status, g.work_id, g.release, g.client_item_id, c.id as cid, c.name, c.implementation, c.settings, c.enabled
       from grab g left join download_client c on c.id = g.client_id where g.id = $1`,
      [req.params.id],
    );
    if (!g) return reply.code(404).send({ error: 'Not in the queue' });
    if (g.status === 'imported') return reply.code(409).send({ error: 'Cannot retry an already imported download' });
    if (g.cid && g.client_item_id) {
      const cli = clientFor({ id: g.cid, name: g.name!, implementation: g.implementation!, settings: g.settings!, enabled: Boolean(g.enabled) }, f);
      const [items, mappings, workFiles, rootsRes] = await Promise.all([
        cli.list().catch(() => []),
        pathMappings(db),
        db.query<{ path: string }>(`select path from file where work_id = $1`, [g.work_id]),
        db.query<{ path: string }>(`select path from root_folder`),
      ]);
      const hit = items.find((i) => i.id.toLowerCase() === g.client_item_id!.toLowerCase());
      const safeDelete = hit ? canSafelyDeleteDownloadData(mappings, g.cid, hit, workFiles.rows.map((wf) => wf.path), rootsRes.rows.map((r) => r.path)) : false;
      await removeFromClient(db, cli, { id: g.cid, implementation: g.implementation! }, g.client_item_id, safeDelete, hit, mappings).catch(() => undefined);
    }
    if (g.release?.title) {
      const torrentHash = g.release.infoHash ?? (g.release.protocol === 'torrent' ? g.client_item_id : null);
      await addToBlocklist(db, {
        workId: g.work_id,
        title: g.release.title,
        guid: g.release.guid ?? null,
        infoHash: torrentHash,
        indexerId: g.release.indexerId ?? null,
        indexerName: g.release.indexer ?? null,
        protocol: g.release.protocol ?? null,
        sizeBytes: g.release.sizeBytes ?? null,
        qualityLabel: qualityLabel(parse(g.release.title)),
        reasonCode: 'queue-retry',
        reason: 'Retried from download queue',
      });
    }
    await db.query(`delete from grab where id = $1`, [req.params.id]);
    await enqueue(db, 'search-work', { workId: g.work_id, manual: true }, { dedupeKey: `search-work:${g.work_id}` });
    return reply.code(202).send({ queued: true });
  });

  /** Admin: blocklist genuinely failed downloads (excluding local path/root errors and manual cancellations) and search replacements. */
  app.post('/api/queue/retry-failed', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can retry downloads' });
    const { rows } = await db.query<{
      id: string;
      work_id: string;
      release: Partial<IndexerRelease>;
      client_item_id: string | null;
      cid: string | null;
      name: string | null;
      implementation: string | null;
      settings: Record<string, unknown> | null;
      enabled: boolean | null;
    }>(
      `select g.id, g.work_id, g.release, g.client_item_id, c.id as cid, c.name, c.implementation, c.settings, c.enabled
       from grab g left join download_client c on c.id = g.client_id
       where g.status = 'failed'
         and g.updated_at > now() - interval '7 days'
         and coalesce(g.error, '') <> 'Removed'
         and coalesce(g.error, '') not ilike '%can’t see%'
         and coalesce(g.error, '') not ilike '%doesn’t know where%'`,
    );
    const workIds = [...new Set(rows.map((r) => r.work_id))];
    const [mappings, workFilesRes, rootsRes] = rows.length
      ? await Promise.all([
        pathMappings(db),
        db.query<{ path: string }>(`select path from file where work_id = any($1::uuid[])`, [workIds]),
        db.query<{ path: string }>(`select path from root_folder`),
      ])
      : [[], { rows: [] as { path: string }[] }, { rows: [] as { path: string }[] }];
    const filePaths = workFilesRes.rows.map((wf) => wf.path);
    const rootPaths = rootsRes.rows.map((r) => r.path);
    const clientItemsCache = new Map<string, Awaited<ReturnType<ReturnType<typeof clientFor>['list']>>>();
    const works = new Set<string>();
    for (const g of rows) {
      if (g.cid && g.client_item_id && g.implementation && g.settings) {
        const cli = clientFor({ id: g.cid, name: g.name!, implementation: g.implementation, settings: g.settings, enabled: Boolean(g.enabled) }, f);
        let items = clientItemsCache.get(g.cid);
        if (!items) {
          items = await cli.list().catch(() => []);
          clientItemsCache.set(g.cid, items);
        }
        const hit = items.find((i) => i.id.toLowerCase() === g.client_item_id!.toLowerCase());
        const safeDelete = hit ? canSafelyDeleteDownloadData(mappings, g.cid, hit, filePaths, rootPaths) : false;
        await removeFromClient(db, cli, { id: g.cid, implementation: g.implementation }, g.client_item_id, safeDelete, hit, mappings).catch(() => undefined);
      }
      if (g.release?.title) {
        const torrentHash = g.release.infoHash ?? (g.release.protocol === 'torrent' ? g.client_item_id : null);
        await addToBlocklist(db, {
          workId: g.work_id,
          title: g.release.title,
          guid: g.release.guid ?? null,
          infoHash: torrentHash,
          indexerId: g.release.indexerId ?? null,
          indexerName: g.release.indexer ?? null,
          protocol: g.release.protocol ?? null,
          sizeBytes: g.release.sizeBytes ?? null,
          qualityLabel: qualityLabel(parse(g.release.title)),
          reasonCode: 'batch-retry',
          reason: 'Batch retry of failed downloads',
        });
      }
      works.add(g.work_id);
    }
    if (rows.length) {
      const ids = rows.map((r) => r.id);
      await db.query(`update tracked_download set state = 'ignored', updated_at = now() where grab_id = any($1::uuid[])`, [ids]).catch(() => undefined);
      await db.query(`delete from grab where id = any ($1::uuid[])`, [ids]);
    }
    for (const workId of works) await enqueue(db, 'search-work', { workId, manual: true }, { dedupeKey: `search-work:${workId}` });
    return { retried: rows.length, works: works.size };
  });

  // ---------- Unified Tracked Downloads API (MUSE-90) ----------
  app.get('/api/downloads/overview', async (req) => {
    const isAdmin = can(req.user, 'admin');
    let visibleWorkIds: Set<string> | null = null;
    if (req.user?.ratingCap) {
      const { rows } = await db.query<{ work_id: string }>(
        `select distinct work_id from tracked_download where work_id is not null
         union
         select distinct work_id from grab where work_id is not null`,
      );
      visibleWorkIds = await visibleWorks(db, rows.map((r) => r.work_id), allowedRatings(req.user.ratingCap));
    }
    return getDownloadsOverview(db, { isAdmin, visibleWorkIds });
  });

  app.post('/api/downloads/poll', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can poll download clients' });
    const res = await syncTrackedDownloads(db, f);
    return { ok: true, ...res };
  });

  app.post<{ Params: { id: string }; Body?: { workId?: string; localPath?: string; mode?: 'keep' | 'move'; force?: boolean } }>('/api/downloads/:id/import', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workId: { type: 'string', format: 'uuid' },
          localPath: { type: 'string', maxLength: 1000 },
          mode: { type: 'string', enum: ['keep', 'move'] },
          force: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can import downloads' });
    const res = await importTrackedDownload(db, req.params.id, {
      workId: req.body?.workId,
      localPath: req.body?.localPath,
      mode: req.body?.mode,
      force: Boolean(req.body?.force),
      fetch: f,
    });
    if (!res.imported.length && res.blocked) return reply.code(409).send({ error: res.blocked, imported: [] });
    return { ok: true, imported: res.imported };
  });

  app.delete<{ Params: { id: string }; Querystring: { deleteData?: string; blocklist?: string; search?: string; ignore?: string } }>('/api/downloads/:id', {
    schema: { params: uuidParam },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can remove downloads' });
    const { rows: [td] } = await db.query<{
      id: string;
      grab_id: string | null;
      work_id: string | null;
      client_id: string;
      client_item_id: string;
      protocol: string;
      size_bytes: string | null;
      title: string;
      state: string;
      client_name: string;
      client_impl: string;
      client_settings: Record<string, unknown>;
      client_enabled: boolean;
      grab_release: Partial<IndexerRelease> | null;
    }>(
      `select td.id, td.grab_id, td.work_id, td.client_id, td.client_item_id, td.protocol, td.size_bytes, td.title, td.state,
              c.name as client_name, c.implementation as client_impl, c.settings as client_settings, c.enabled as client_enabled,
              g.release as grab_release
       from tracked_download td
       join download_client c on c.id = td.client_id
       left join grab g on g.id = td.grab_id
       where td.id = $1`,
      [req.params.id],
    );
    if (!td) return reply.code(404).send({ error: 'Download not found' });

    const wantIgnoreOnly = req.query.ignore === 'true';
    const wantDeleteData = req.query.deleteData === 'true';
    const wantBlocklist = req.query.blocklist === 'true';
    const wantSearch = req.query.search === 'true';

    if (wantDeleteData && td.state === 'imported') {
      return reply.code(409).send({ error: 'Refused to delete download data for an already imported item' });
    }

    if (!wantIgnoreOnly) {
      const cli = clientFor({ id: td.client_id, name: td.client_name, implementation: td.client_impl, settings: td.client_settings, enabled: td.client_enabled }, f);
      let deleteData = false;
      let hit: QueueItem | undefined;
      let mappings: PathMapping[] = [];
      if (wantDeleteData) {
        const [items, maps, filesRes, rootsRes] = await Promise.all([
          cli.list().catch(() => []),
          pathMappings(db),
          td.work_id
            ? db.query<{ path: string }>(`select path from file where work_id = $1`, [td.work_id])
            : Promise.resolve({ rows: [] as { path: string }[] }),
          db.query<{ path: string }>(`select path from root_folder`),
        ]);
        mappings = maps;
        hit = items.find((i) => i.id.toLowerCase() === td.client_item_id.toLowerCase());
        if (!hit || !canSafelyDeleteDownloadData(mappings, td.client_id, hit, filesRes.rows.map((r) => r.path), rootsRes.rows.map((r) => r.path))) {
          return reply.code(409).send({ error: 'Refused to delete download data because its folder overlaps a library folder' });
        }
        deleteData = true;
      }
      try {
        await removeFromClient(db, cli, { id: td.client_id, implementation: td.client_impl }, td.client_item_id, deleteData, hit, mappings);
      } catch (err) {
        return reply.code(502).send({
          error: `${td.client_name} rejected removal: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    if (wantBlocklist && td.work_id) {
      const rel = td.grab_release;
      const infoHash = rel?.infoHash ?? (td.protocol === 'torrent' ? td.client_item_id : null);
      await addToBlocklist(db, {
        workId: td.work_id,
        title: td.title,
        guid: rel?.guid ?? null,
        infoHash,
        indexerId: rel?.indexerId ?? null,
        indexerName: rel?.indexer ?? null,
        protocol: rel?.protocol ?? td.protocol,
        sizeBytes: rel?.sizeBytes ?? (td.size_bytes ? Number(td.size_bytes) : null),
        qualityLabel: qualityLabel(parse(td.title)),
        reasonCode: 'download-removed',
        reason: 'Removed from downloads',
      });
    }
    if (td.grab_id) {
      await db.query(`update grab set status = 'failed', error = 'Removed', updated_at = now() where id = $1 and status <> 'imported'`, [td.grab_id]);
    }
    await db.query(`update tracked_download set state = 'ignored', updated_at = now() where id = $1`, [td.id]);
    if (wantSearch && td.work_id) {
      await enqueue(db, 'search-work', { workId: td.work_id, manual: true }, { dedupeKey: `search-work:${td.work_id}` });
    }
    return reply.code(204).send();
  });

  app.post<{ Body: { action: 'import' | 'remove' | 'ignore'; ids: string[]; deleteData?: boolean; blocklist?: boolean; search?: boolean; force?: boolean } }>('/api/downloads/bulk', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'ids'],
        properties: {
          action: { type: 'string', enum: ['import', 'remove', 'ignore'] },
          ids: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', format: 'uuid' } },
          deleteData: { type: 'boolean' },
          blocklist: { type: 'boolean' },
          search: { type: 'boolean' },
          force: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run bulk download actions' });
    const { action, ids, deleteData = false, blocklist = false, search = false, force = false } = req.body;
    let processed = 0;
    const errors: { id: string; error: string }[] = [];

    if (action === 'ignore') {
      const r = await db.query(`update tracked_download set state = 'ignored', updated_at = now() where id = any($1::uuid[])`, [ids]);
      return { ok: true, processed: r.rowCount ?? 0, errors: [] };
    }

    if (action === 'import') {
      for (const id of ids) {
        const res = await importTrackedDownload(db, id, { force, fetch: f });
        if (res.imported.length) processed++;
        else errors.push({ id, error: res.blocked ?? 'Nothing imported' });
      }
      return { ok: true, processed, errors };
    }

    const { rows: bulkRows } = await db.query<{
      id: string; grab_id: string | null; work_id: string | null; client_id: string; client_item_id: string;
      protocol: string; size_bytes: string | null; title: string; state: string;
      client_name: string; client_impl: string; client_settings: Record<string, unknown>;
      client_enabled: boolean; grab_release: Partial<IndexerRelease> | null;
    }>(
      `select td.id, td.grab_id, td.work_id, td.client_id, td.client_item_id, td.protocol, td.size_bytes, td.title, td.state,
              c.name as client_name, c.implementation as client_impl, c.settings as client_settings, c.enabled as client_enabled,
              g.release as grab_release
       from tracked_download td
       join download_client c on c.id = td.client_id
       left join grab g on g.id = td.grab_id
       where td.id = any($1::uuid[])`,
      [ids],
    );
    const bulkById = new Map(bulkRows.map((r) => [r.id, r]));
    const bulkWorkIds = [...new Set(bulkRows.map((r) => r.work_id).filter((w): w is string => Boolean(w)))];
    const [mappings, filesRes, rootsRes] = deleteData
      ? await Promise.all([
        pathMappings(db),
        bulkWorkIds.length
          ? db.query<{ path: string }>(`select path from file where work_id = any($1::uuid[])`, [bulkWorkIds])
          : Promise.resolve({ rows: [] as { path: string }[] }),
        db.query<{ path: string }>(`select path from root_folder`),
      ])
      : [[], { rows: [] as { path: string }[] }, { rows: [] as { path: string }[] }];
    const filePaths = filesRes.rows.map((r) => r.path);
    const rootPaths = rootsRes.rows.map((r) => r.path);
    const clientListCache = new Map<string, Awaited<ReturnType<ReturnType<typeof clientFor>['list']>>>();

    for (const id of ids) {
      const td = bulkById.get(id);
      if (!td) continue;
      if (deleteData && td.state === 'imported') {
        errors.push({ id, error: 'Already imported' });
        continue;
      }
      const cli = clientFor({ id: td.client_id, name: td.client_name, implementation: td.client_impl, settings: td.client_settings, enabled: td.client_enabled }, f);
      let safeDel = false;
      let hit: QueueItem | undefined;
      if (deleteData) {
        let items = clientListCache.get(td.client_id);
        if (!items) {
          items = await cli.list().catch(() => []);
          clientListCache.set(td.client_id, items);
        }
        hit = items.find((i) => i.id.toLowerCase() === td.client_item_id.toLowerCase());
        safeDel = Boolean(hit && canSafelyDeleteDownloadData(mappings, td.client_id, hit, filePaths, rootPaths));
        if (!safeDel) {
          errors.push({ id, error: 'Refused to delete download data because its folder overlaps a library folder' });
          continue;
        }
      }
      try {
        await removeFromClient(db, cli, { id: td.client_id, implementation: td.client_impl }, td.client_item_id, safeDel, hit, mappings);
      } catch (err) {
        errors.push({ id, error: `${td.client_name} rejected removal: ${err instanceof Error ? err.message : String(err)}` });
        continue;
      }
      if (blocklist && td.work_id) {
        const rel = td.grab_release;
        const infoHash = rel?.infoHash ?? (td.protocol === 'torrent' ? td.client_item_id : null);
        await addToBlocklist(db, {
          workId: td.work_id,
          title: td.title,
          guid: rel?.guid ?? null,
          infoHash,
          indexerId: rel?.indexerId ?? null,
          indexerName: rel?.indexer ?? null,
          protocol: rel?.protocol ?? td.protocol,
          sizeBytes: rel?.sizeBytes ?? (td.size_bytes ? Number(td.size_bytes) : null),
          qualityLabel: qualityLabel(parse(td.title)),
          reasonCode: 'bulk-removed',
          reason: 'Bulk removed from downloads',
        });
      }
      if (td.grab_id) {
        await db.query(`update grab set status = 'failed', error = 'Removed', updated_at = now() where id = $1 and status <> 'imported'`, [td.grab_id]);
      }
      await db.query(`update tracked_download set state = 'ignored', updated_at = now() where id = $1`, [td.id]);
      if (search && td.work_id) {
        await enqueue(db, 'search-work', { workId: td.work_id, manual: true }, { dedupeKey: `search-work:${td.work_id}` });
      }
      processed++;
    }
    return { ok: true, processed, errors };
  });

  /** Admin: clear completed/failed history items from the active download queue view. */
  app.delete('/api/queue/failed', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can clear failed downloads' });
    const [r, tdRes] = await Promise.all([
      db.query(`delete from grab where status = 'failed'`),
      db.query(`update tracked_download set state = 'ignored', updated_at = now() where state in ('failed', 'failed_pending')`),
    ]);
    publish('queue', { clearedFailed: true });
    publish('downloads', { clearedFailed: true });
    return { cleared: (r.rowCount ?? 0) + (tdRes.rowCount ?? 0) };
  });

  // ---------- Pending releases (Smart Release Delay hold queue) ----------
  app.get('/api/queue/pending', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view pending releases' });
    const { rows } = await db.query<{
      id: string; workId: string; title: string; kind: string; year: number | null; wantLabel: string;
      releaseTitle: string; indexer: string | null; protocol: string | null; sizeBytes: number | null;
      verdict: string; reason: string; grabAfter: string; createdAt: string;
    }>(
      `select p.id, p.work_id as "workId", w.title, w.kind, w.year, p.want_label as "wantLabel",
              p.release->>'title' as "releaseTitle", p.release->>'indexer' as indexer,
              p.release->>'protocol' as protocol, (p.release->>'sizeBytes')::float8 as "sizeBytes",
              p.verdict, p.reason, p.grab_after as "grabAfter", p.created_at as "createdAt"
       from pending_release p join work w on w.id = p.work_id
       where p.status = 'pending' order by p.grab_after asc`,
    );
    return rows;
  });

  app.post<{ Params: { id: string } }>('/api/queue/pending/:id/grab', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can grab pending releases' });
    const res = await grabPendingNow(db, req.params.id, f);
    if (!res) return reply.code(404).send({ error: 'Pending release not found' });
    if (!res.grabId) return reply.code(409).send({ error: 'No download client configured for this release protocol.' });
    return reply.code(201).send({ grabId: res.grabId });
  });

  app.delete<{ Params: { id: string } }>('/api/queue/pending/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can cancel pending releases' });
    const ok = await cancelPending(db, req.params.id);
    return ok ? reply.code(204).send() : reply.code(404).send({ error: 'Pending release not found' });
  });

  // ---------- Streaming-aware Download Throttle (QoS) ----------
  app.get('/api/downloads/throttle', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view download throttle status' });
    const [cfg, state] = await Promise.all([
      getConfig(db, 'downloads'),
      getSetting<StreamThrottleState>(db, 'downloads.throttleState'),
    ]);
    return {
      enabled: cfg.throttleWhileStreaming,
      remoteOnly: cfg.throttleRemoteOnly,
      limitKbps: state?.limited ? state.limitKbps : cfg.throttleLimitKbps,
      configuredLimitKbps: cfg.throttleLimitKbps,
      mechanism: state?.mechanism ?? (cfg.throttleLimitKbps > 0 ? 'cap' : 'alt'),
      limited: Boolean(state?.limited),
      activeStreams: state?.activeStreams ?? 0,
      pendingClients: state?.pendingClients?.length ?? 0,
      updatedAt: state?.updatedAt ?? null,
    };
  });

  app.post<{ Body: { limited: boolean; limitKbps?: number } }>('/api/downloads/throttle', {
    schema: {
      body: {
        type: 'object',
        required: ['limited'],
        additionalProperties: false,
        properties: { limited: { type: 'boolean' }, limitKbps: { type: 'integer', minimum: 0, maximum: 10_000_000 } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can throttle downloads' });
    return applyDownloadThrottle(db, req.body.limited, { limitKbps: req.body.limitKbps, reason: 'manual override', fetch: f });
  });

  // ---------- Rename & Naming Format Studio 2.0 ----------
  app.get('/api/naming/presets', async () => ({
    presets: Object.entries(NAMING_PRESETS).map(([id, p]) => ({ id, ...p })),
    tokens: {
      movie: ['{title}', '{year}', '{quality}', '{resolution}', '{source}', '{hdr}', '{videoCodec}', '{audioCodec}', '{audioChannels}', '{edition}', '{releaseGroup}', '{museId}', '{tmdbId}', '{imdbId}'],
      series: ['{title}', '{year}', '{season:00}', '{episode:00}', '{episodeTitle}', '{quality}', '{resolution}', '{source}', '{hdr}', '{videoCodec}', '{audioCodec}', '{audioChannels}', '{releaseGroup}', '{museId}', '{tvdbId}', '{tmdbId}', '{imdbId}'],
      music: ['{artist}', '{album}', '{year}', '{track:00}', '{trackTitle}', '{audioFormat}', '{museId}'],
    },
  }));

  app.post<{ Body: { naming: Partial<NamingFormat>; colonReplacement?: Config['media']['colonReplacement'] } }>('/api/naming/preview', {
    schema: {
      body: {
        type: 'object',
        required: ['naming'],
        additionalProperties: false,
        properties: {
          naming: { type: 'object' },
          colonReplacement: { enum: ['delete', 'dash', 'spaceDash', 'smart'] },
        },
      },
    },
  }, async (req) => {
    const media = await getConfig(db, 'media');
    return previewNaming(req.body.naming, req.body.colonReplacement ?? media.colonReplacement);
  });

  app.get<{ Querystring: { limit?: number } }>('/api/rename/library', {
    schema: { querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 500 } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can preview library renames' });
    return libraryRenamePlan(db, req.query.limit ?? 200);
  });

  app.post<{ Body?: { workIds?: string[] } }>('/api/rename/library', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: { workIds: { type: 'array', maxItems: 500, items: { type: 'string', format: 'uuid' } } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can rename library files' });
    return applyLibraryRename(db, req.body?.workIds);
  });

  app.get<{ Params: { id: string } }>('/api/works/:id/rename', { schema: { params: uuidParam } }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can preview renames' });
    return renamePlan(db, req.params.id);
  });
  app.post<{ Params: { id: string } }>('/api/works/:id/rename', { schema: { params: uuidParam } }, async (req) => ({ renamed: await applyRename(db, req.params.id) }));

  // ---------- Release Push (autobrr / cross-seed / IRC announce bots) ----------
  app.post<{ Body: PushReleaseInput }>('/api/release/push', {
    schema: {
      body: {
        type: 'object',
        required: ['title', 'downloadUrl', 'protocol'],
        additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 500 },
          downloadUrl: { type: 'string', minLength: 1, maxLength: 2000, pattern: '^(https?://|magnet:)' },
          protocol: { enum: ['torrent', 'usenet'] },
          indexer: { type: 'string', maxLength: 200 },
          sizeBytes: { type: 'number', minimum: 0 },
          seeders: { type: 'integer', minimum: 0 },
          publishDate: { type: 'string', maxLength: 100 },
          infoHash: { type: 'string', maxLength: 128 },
          guid: { type: 'string', maxLength: 500 },
          categories: { type: 'array', items: { type: 'integer' } },
          flags: { type: 'array', items: { type: 'string' } },
          dryRun: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can push releases' });
    return pushRelease(db, req.body, f);
  });

  // ---------- Calendar, Personal Watchlist Feed & Release Radar ----------
  const userScope = async (userId: string) => {
    const [{ rows: wl }, { rows: watched }] = await Promise.all([
      db.query<{ type: 'movie' | 'tv'; tmdbId: number }>(`select type, tmdb_id as "tmdbId" from watchlist_item where user_id = $1 and removed_at is null`, [userId]),
      db.query<{ workId: string }>(
        `select distinct h.work_id as "workId" from play_history h join app_user u on u.id = $1
         where h.work_id is not null and h.account in (u.plex_id, u.jellyfin_id)`, [userId]),
    ]);
    const wlMovies = new Set(wl.filter((w) => w.type === 'movie').map((w) => String(w.tmdbId)));
    const wlTv = new Set(wl.filter((w) => w.type === 'tv').map((w) => String(w.tmdbId)));
    const watchedWorks = new Set(watched.map((w) => w.workId));
    return { wlMovies, wlTv, watchedWorks };
  };

  const calendar = async (from: string | null, to: string | null) => (await db.query<{
    id: string; workId: string; kind: 'episode' | 'movie' | 'album'; seriesTitle: string; title: string | null; artistName?: string | null; airDate: string | null;
    numbering: { aired?: { season: number; episode: number } }; monitored: boolean; tmdbId: string | null; mbid?: string | null;
    hasFile: boolean; downloadedAt: string | null; downloading: boolean; posterPath: string | null; backdropPath: string | null;
    releaseKind?: 'theatrical' | 'digital' | 'physical';
  }>(
    `select u.id, u.work_id as "workId", 'episode'::text as kind, w.title as "seriesTitle", u.title, null::text as "artistName", u.air_date as "airDate", u.numbering, u.monitored, e.value as "tmdbId", null::text as mbid,
            exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids)) as "hasFile",
            (select max(f.imported_at) from file f where f.work_id = u.work_id and u.id = any (f.unit_ids)) as "downloadedAt",
            exists (select 1 from grab g where g.work_id = u.work_id and u.id = any (g.unit_ids) and g.status in ('grabbed', 'downloading', 'importing')) as "downloading",
            coalesce(s.payload->>'poster_path', null) as "posterPath", coalesce(s.payload->>'backdrop_path', null) as "backdropPath"
     from unit u join work w on w.id = u.work_id
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where w.added_at is not null and u.kind = 'episode' and u.air_date between coalesce($1::date, current_date - 7) and coalesce($2::date, current_date + 30)
     union all
     select w.id, w.id, 'movie'::text, w.title, null, null::text,
            case when coalesce(s.payload->>'release_date', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (s.payload->>'release_date')::date end,
            '{}'::jsonb, w.monitored, e.value as "tmdbId", null::text, exists (select 1 from file where work_id = w.id),
            (select max(imported_at) from file where work_id = w.id), exists (select 1 from grab where work_id = w.id and status in ('grabbed', 'downloading', 'importing')),
            s.payload->>'poster_path', s.payload->>'backdrop_path'
     from work w join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.namespace = 'movie' and e.status = 'current'
     join source_record s on s.provider = 'tmdb' and s.namespace = 'movie' and s.value = e.value
     where w.added_at is not null
       and (case when coalesce(s.payload->>'release_date', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (s.payload->>'release_date')::date end) between coalesce($1::date, current_date - 7) and coalesce($2::date, current_date + 30)
     union all
     select w.id, w.id, 'album'::text, coalesce(w.metadata->>'artistName', 'Music'), w.title, w.metadata->>'artistName',
            case when coalesce(w.metadata->>'releaseDate', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (w.metadata->>'releaseDate')::date end,
            '{}'::jsonb, w.monitored, null::text, mb.value,
            exists (select 1 from file where work_id = w.id),
            (select max(imported_at) from file where work_id = w.id), exists (select 1 from grab where work_id = w.id and status in ('grabbed', 'downloading', 'importing')),
            w.metadata->>'poster_path', null::text
     from work w
     left join external_id mb on mb.work_id = w.id and mb.provider = 'musicbrainz' and mb.namespace = 'release_group' and mb.status = 'current'
     where w.added_at is not null and w.status = 'active' and w.kind = 'album'
       and (case when coalesce(w.metadata->>'releaseDate', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (w.metadata->>'releaseDate')::date end) between coalesce($1::date, current_date - 7) and coalesce($2::date, current_date + 30)
     order by "airDate"`,
    [from, to],
  )).rows;

  const filterForUser = async (rows: Awaited<ReturnType<typeof calendar>>, userId: string, from: string | null, to: string | null, ratingCap?: string | null) => {
    const scope = await userScope(userId);
    const keep = rows.filter((r) => {
      const isTv = Boolean(r.numbering?.aired);
      if (scope.watchedWorks.has(r.workId)) return true;
      if (r.tmdbId && (isTv ? scope.wlTv.has(r.tmdbId) : scope.wlMovies.has(r.tmdbId))) return true;
      return false;
    });
    // Also include watchlisted upcoming movies not yet in the library.
    const existingMovieTmdb = new Set(keep.filter((r) => !r.numbering?.aired && r.tmdbId).map((r) => r.tmdbId!));
    const { rows: wlOnly } = await db.query<{ tmdbId: number; title: string; airDate: string; posterPath: string | null; backdropPath: string | null; payload: Record<string, unknown> }>(
      `select wi.tmdb_id as "tmdbId", wi.title,
              (case when coalesce(s.payload->>'release_date', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (s.payload->>'release_date')::date end)::text as "airDate",
              s.payload->>'poster_path' as "posterPath", s.payload->>'backdrop_path' as "backdropPath", s.payload
       from watchlist_item wi
       join source_record s on s.provider = 'tmdb' and s.namespace = 'movie' and s.value = wi.tmdb_id::text
       where wi.user_id = $1 and wi.removed_at is null and wi.type = 'movie'
         and (case when coalesce(s.payload->>'release_date', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (s.payload->>'release_date')::date end) between coalesce($2::date, current_date - 7) and coalesce($3::date, current_date + 30)`,
      [userId, from, to],
    );
    for (const m of wlOnly) {
      if (existingMovieTmdb.has(String(m.tmdbId))) continue;
      if (ratingCap && !withinCap(certification(m.payload), ratingCap)) continue;
      keep.push({
        id: `wl-movie-${m.tmdbId}`,
        workId: `movie-${m.tmdbId}`,
        kind: 'movie',
        seriesTitle: m.title,
        title: null,
        airDate: m.airDate,
        numbering: {},
        monitored: false,
        tmdbId: String(m.tmdbId),
        hasFile: false,
        downloadedAt: null,
        downloading: false,
        posterPath: m.posterPath,
        backdropPath: m.backdropPath,
      });
    }
    return keep.sort((a, b) => (a.airDate ?? '').localeCompare(b.airDate ?? ''));
  };

  const parseIsoDate = (raw?: string) => (raw && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim()) ? raw.trim() : null);

  app.get<{ Querystring: { from?: string; to?: string; mine?: string } }>('/api/calendar', async (req) => {
    const from = parseIsoDate(req.query.from);
    const to = parseIsoDate(req.query.to);
    const raw = await calendar(from, to);
    const seen = await visibleWorks(db, [...new Set(raw.map((r) => r.workId))], allowedRatings(req.user?.ratingCap));
    const rows = raw.filter((r) => seen.has(r.workId));
    if (req.query.mine === 'true' && req.user) return filterForUser(rows, req.user.id, from, to, req.user.ratingCap);
    return rows;
  });

  /**
   * Release Radar: upcoming & recently dropped movies from the library and the user's watchlist with exact
   * theatrical, digital (VOD/streaming), and physical (Blu-ray) release dates parsed from TMDB `release_dates`.
   */
  app.get<{ Querystring: { daysAhead?: number; daysBehind?: number; mine?: string } }>('/api/release-radar', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          daysAhead: { type: 'integer', minimum: 1, maximum: 365 },
          daysBehind: { type: 'integer', minimum: 0, maximum: 90 },
          mine: { enum: ['true', 'false'] },
        },
      },
    },
  }, async (req) => {
    const ahead = req.query.daysAhead ?? 120;
    const behind = req.query.daysBehind ?? 14;
    const mine = req.query.mine === 'true';
    const uid = req.user?.id ?? null;

    const { rows: libMovies } = await db.query<{
      workId: string; title: string; year: number | null; tmdbId: string; monitored: boolean; hasFile: boolean;
      posterPath: string | null; payload: Record<string, unknown>;
    }>(
      `select w.id as "workId", w.title, w.year, e.value as "tmdbId", w.monitored,
              exists (select 1 from file f where f.work_id = w.id) as "hasFile",
              s.payload->>'poster_path' as "posterPath", s.payload
       from work w
       join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.namespace = 'movie' and e.status = 'current'
       join source_record s on s.provider = 'tmdb' and s.namespace = 'movie' and s.value = e.value
       where w.added_at is not null and w.status = 'active' and w.kind = 'movie'`,
    );

    const ratingCap = req.user?.ratingCap ?? null;
    const visible = await visibleWorks(db, libMovies.map((m) => m.workId), allowedRatings(ratingCap));
    const wlRows = uid
      ? (await db.query<{ tmdbId: number; title: string; year: number | null; payload: Record<string, unknown> | null }>(
        `select wi.tmdb_id as "tmdbId", wi.title, wi.year, s.payload
         from watchlist_item wi
         left join source_record s on s.provider = 'tmdb' and s.namespace = 'movie' and s.value = wi.tmdb_id::text
         where wi.user_id = $1 and wi.removed_at is null and wi.type = 'movie'`, [uid])).rows
      : [];
    const wlSet = new Set(wlRows.map((w) => String(w.tmdbId)));

    const nowMs = Date.now();
    const minMs = nowMs - behind * 86_400_000;
    const maxMs = nowMs + ahead * 86_400_000;
    const items = new Map<string, {
      workId: string | null; tmdbId: string; title: string; year: number | null; posterPath: string | null;
      inLibrary: boolean; monitored: boolean; hasFile: boolean; onWatchlist: boolean;
      theatrical: string | null; digital: string | null; physical: string | null;
      nextDate: string; nextKind: 'theatrical' | 'digital' | 'physical'; daysUntil: number;
    }>();

    const consider = (src: {
      workId: string | null; tmdbId: string; title: string; year: number | null; posterPath: string | null;
      inLibrary: boolean; monitored: boolean; hasFile: boolean; onWatchlist: boolean; payload: Record<string, unknown> | null;
    }) => {
      if (!src.payload) return;
      const m = extractReleaseMilestones(src.payload);
      const dates: { kind: 'theatrical' | 'digital' | 'physical'; date: string; ms: number }[] = [];
      if (m.theatrical) dates.push({ kind: 'theatrical', date: m.theatrical, ms: Date.parse(`${m.theatrical}T00:00:00Z`) });
      if (m.digital) dates.push({ kind: 'digital', date: m.digital, ms: Date.parse(`${m.digital}T00:00:00Z`) });
      if (m.physical) dates.push({ kind: 'physical', date: m.physical, ms: Date.parse(`${m.physical}T00:00:00Z`) });
      const inWindow = dates.filter((d) => !Number.isNaN(d.ms) && d.ms >= minMs && d.ms <= maxMs);
      if (!inWindow.length) return;
      // Pick the soonest upcoming milestone, or the most recent one if all are in the trailing window.
      const upcoming = inWindow.filter((d) => d.ms >= nowMs - 86_400_000).sort((a, b) => a.ms - b.ms);
      const next = upcoming[0] ?? inWindow.sort((a, b) => b.ms - a.ms)[0]!;
      items.set(src.tmdbId, {
        workId: src.workId,
        tmdbId: src.tmdbId,
        title: src.title,
        year: src.year,
        posterPath: src.posterPath,
        inLibrary: src.inLibrary,
        monitored: src.monitored,
        hasFile: src.hasFile,
        onWatchlist: src.onWatchlist,
        theatrical: m.theatrical ?? null,
        digital: m.digital ?? null,
        physical: m.physical ?? null,
        nextDate: next.date,
        nextKind: next.kind,
        daysUntil: Math.ceil((next.ms - nowMs) / 86_400_000),
      });
    };

    for (const m of libMovies) {
      if (!visible.has(m.workId)) continue;
      if (mine && !wlSet.has(m.tmdbId)) continue;
      consider({ ...m, inLibrary: true, onWatchlist: wlSet.has(m.tmdbId) });
    }
    for (const w of wlRows) {
      const key = String(w.tmdbId);
      if (items.has(key)) continue;
      if (ratingCap && (!w.payload || !withinCap(certification(w.payload), ratingCap))) continue;
      consider({
        workId: null,
        tmdbId: key,
        title: w.title,
        year: w.year,
        posterPath: (w.payload?.poster_path as string | undefined) ?? null,
        inLibrary: false,
        monitored: false,
        hasFile: false,
        onWatchlist: true,
        payload: w.payload,
      });
    }

    return [...items.values()].sort((a, b) => a.nextDate.localeCompare(b.nextDate) || a.title.localeCompare(b.title));
  });

  /**
   * Subscribe from any calendar app: /api/calendar.ics?key=<personal API key>. Past 30 days to 6 months ahead.
   * Optional filters: type=tv|movie, monitored=true (only what MUSE will download), mine=true (your watchlist & watched shows).
   */
  app.get<{ Querystring: { type?: 'tv' | 'movie' | 'music'; monitored?: boolean; mine?: boolean } }>('/api/calendar.ics', {
    schema: { querystring: { type: 'object', properties: { key: { type: 'string' }, type: { enum: ['tv', 'movie', 'music'] }, monitored: { type: 'boolean' }, mine: { type: 'boolean' } } } },
  }, async (req, reply) => {
    const { type, monitored, mine } = req.query;
    const d = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const esc = (t: string) => t.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r?\n|\r/g, '\\n');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const from = d(-30);
    const to = d(180);
    const raw = await calendar(from, to);
    const seen = await visibleWorks(db, [...new Set(raw.map((r) => r.workId))], allowedRatings(req.user?.ratingCap));
    let rows = raw.filter((r) => seen.has(r.workId));
    if (mine && req.user) rows = await filterForUser(rows, req.user.id, from, to, req.user.ratingCap);
    const matchesType = (r: (typeof rows)[number]) => !type || (type === 'tv' ? r.kind === 'episode' : type === 'music' ? r.kind === 'album' : r.kind === 'movie');
    const events = rows.filter((r) => r.airDate && matchesType(r) && (!monitored || r.monitored)).map((r) => {
      const day = r.airDate!.replaceAll('-', '');
      const ep = r.numbering?.aired ? ` S${String(r.numbering.aired.season).padStart(2, '0')}E${String(r.numbering.aired.episode).padStart(2, '0')}` : '';
      return ['BEGIN:VEVENT', `UID:${r.id}@muse`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${day}`, `SUMMARY:${esc(r.seriesTitle + ep + (r.title ? ` - ${r.title}` : ''))}`, 'END:VEVENT'].join('\r\n');
    });
    const calName = mine && req.user ? `Muse 360 (${req.user.username})` : 'Muse 360';
    return reply.type('text/calendar; charset=utf-8').send(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//MUSE//Calendar//EN', `X-WR-CALNAME:${esc(calName)}`, ...events, 'END:VCALENDAR', ''].join('\r\n'));
  });

  // ---------- Acquisition settings ----------
  app.get('/api/settings/media', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view media settings' });
    return { naming: { ...DEFAULT_NAMING, ...(await getSetting<Record<string, string>>(db, 'naming')) }, hardlinkOnly: Boolean(await getSetting(db, 'hardlinkOnly')), shareRuleTags: Boolean(await getSetting(db, 'shareRuleTags')) };
  });
  app.put<{ Body: { naming?: Record<string, string>; hardlinkOnly?: boolean; shareRuleTags?: boolean } }>('/api/settings/media', async (req) => {
    if (req.body.naming) await setSetting(db, 'naming', req.body.naming);
    if (req.body.hardlinkOnly !== undefined) await setSetting(db, 'hardlinkOnly', req.body.hardlinkOnly);
    if (req.body.shareRuleTags !== undefined) await setSetting(db, 'shareRuleTags', req.body.shareRuleTags === true);
    return { ok: true };
  });

  // Behaviour settings by section (Files and import, Download handling, Release searching).
  app.get<{ Params: { section: Section } }>('/api/settings/config/:section', {
    schema: { params: { type: 'object', properties: { section: { enum: Object.keys(CONFIG) } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view configuration settings' });
    return { values: await getConfig(db, req.params.section), defaults: CONFIG[req.params.section] };
  });
  for (const section of Object.keys(CONFIG) as Section[]) {
    app.put<{ Body: Partial<Config[typeof section]> }>(`/api/settings/config/${section}`, { schema: { body: sectionSchema(section) } },
      async (req) => ({ values: await setConfig(db, section, req.body), defaults: CONFIG[section] }));
  }

  // Owner's own metadata keys. Never sent back; only whether each is set. Used from the next start.
  app.get('/api/settings/metadata-keys', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view metadata keys' });
    const own = unsealRecord(await getSetting<MetadataKeys>(db, 'metadataKeys'));
    return { tmdb: Boolean(own.tmdb), tvdb: Boolean(own.tvdb), omdb: Boolean(own.omdb), opensubtitles: Boolean(own.opensubtitles) };
  });
  const keyField = { type: ['string', 'null'], maxLength: 500 };
  app.put<{ Body: { tmdb?: string | null; tvdb?: string | null; omdb?: string | null; opensubtitles?: string | null } }>('/api/settings/metadata-keys', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { tmdb: keyField, tvdb: keyField, omdb: keyField, opensubtitles: keyField } } },
  }, async (req) => {
    const own: MetadataKeys = { ...unsealRecord(await getSetting<MetadataKeys>(db, 'metadataKeys')) };
    for (const k of ['tmdb', 'tvdb', 'omdb', 'opensubtitles'] as const) {
      const v = req.body[k];
      if (v === null || v === '') delete own[k];
      else if (v) own[k] = v.trim();
    }
    await setSetting(db, 'metadataKeys', sealRecord(own));
    // TVDB & OMDb keys are resolved dynamically from metadataKeys (falling back to deployment env vars without mutating process.env).
    return { tmdb: Boolean(own.tmdb), tvdb: Boolean(own.tvdb), omdb: Boolean(own.omdb), opensubtitles: Boolean(own.opensubtitles), restart: Boolean('tmdb' in req.body) };
  });

  app.post('/api/search/missing', async (_req, reply) => {
    await enqueue(db, 'search-missing', {}, { dedupeKey: 'search-missing' });
    return reply.code(202).send({ queued: true });
  });
}

/** Extracts earliest theatrical (type 2/3), digital (type 4), and physical (type 5) YYYY-MM-DD dates from a TMDB movie payload. */
export function extractReleaseMilestones(payload: Record<string, unknown>): { theatrical?: string; digital?: string; physical?: string } {
  const results = (payload.release_dates as { results?: { iso_3166_1?: string; release_dates?: { type?: number; release_date?: string }[] }[] } | undefined)?.results ?? [];
  const preferred = results.filter((r) => r.iso_3166_1 === 'US');
  const pool = preferred.length ? preferred : results;
  const pick = (types: number[]) => {
    const dates = pool
      .flatMap((r) => r.release_dates ?? [])
      .filter((d) => d.type && types.includes(d.type) && typeof d.release_date === 'string' && d.release_date.length >= 10)
      .map((d) => d.release_date!.slice(0, 10))
      .sort();
    return dates[0];
  };
  const fallback = typeof payload.release_date === 'string' && payload.release_date.length >= 10 ? payload.release_date.slice(0, 10) : undefined;
  return {
    theatrical: pick([3, 2]) ?? fallback,
    digital: pick([4]),
    physical: pick([5]),
  };
}

/** Daily Release Radar job: notifies users when a movie they watchlisted or monitor hits Digital or Blu-ray release. */
export async function checkReleaseRadar(db: pg.Pool, nowMs = Date.now()) {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const cutoff = new Date(nowMs - 2 * 86_400_000).toISOString().slice(0, 10);
  const { rows } = await db.query<{ workId: string; title: string; tmdbId: string; payload: Record<string, unknown> }>(
    `select w.id as "workId", w.title, e.value as "tmdbId", s.payload
     from work w
     join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.namespace = 'movie' and e.status = 'current'
     join source_record s on s.provider = 'tmdb' and s.namespace = 'movie' and s.value = e.value
     where w.kind = 'movie' and w.added_at is not null and w.status = 'active'`,
  );
  let alerted = 0;
  for (const r of rows) {
    const m = extractReleaseMilestones(r.payload);
    for (const milestone of ['digital', 'physical'] as const) {
      const date = m[milestone];
      if (!date || date < cutoff || date > today) continue;
      const { rows: wlUsers } = await db.query<{ userId: string }>(`select user_id as "userId" from watchlist_item where type = 'movie' and tmdb_id = $1 and removed_at is null`, [Number(r.tmdbId)]);
      const targets: (string | null)[] = wlUsers.length ? wlUsers.map((u) => u.userId) : [null];
      for (const uid of targets) {
        const ins = await db.query(
          `insert into release_alert_sent (work_id, user_id, milestone) values ($1, $2, $3) on conflict do nothing`,
          [r.workId, uid, milestone],
        );
        if (!ins.rowCount) continue;
        const label = milestone === 'digital' ? 'now out on digital/streaming' : 'now out on Blu-ray';
        await notifyHook.send?.(db, {
          type: 'media.digest',
          workId: r.workId,
          userId: uid ?? undefined,
          title: `${r.title} is ${label}`,
          message: `Release Radar: ${r.title} reached its ${milestone} release date (${date}).`,
        }).catch(() => {});
        alerted++;
      }
    }
  }
  return { alerted };
}
