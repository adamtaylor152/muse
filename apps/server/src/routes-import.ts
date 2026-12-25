import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  fillMaskedSecrets,
  readLidarr,
  readRadarr,
  readSeerr,
  readSonarr,
  readTautulli,
  summarize,
  type ImportPlan,
  type PlanClient,
  type PlanWork,
  type Row,
  type StreamControl,
  type TautulliPlan,
  type TautulliUser,
} from '@muse/importers';
import type { Fetch } from '@muse/metadata';
import { parse } from '@muse/parser';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { clientCategories, pathMappings, type PathMapping } from './acquire.ts';
import { normalizeClientCategories, type ClientCategories } from './config.ts';
import { addUser, can } from './auth.ts';
import { registerImportQueueRoutes } from './import-queue.ts';
import { enqueue, getSetting, logActivity, raise, setSetting } from './jobs.ts';
import { upsertWork, workForAliases } from './library.ts';
import { isPathInside, normalizeRootPath } from './paths.ts';
import { refreshPlays } from './plays.ts';
import { sealFields } from './secrets.ts';

/** Hook for turning imported quality profiles into Quality Targets (set by the quality module). */
export const importHooks: { qualityProfiles?: (db: pg.Pool, plan: ImportPlan) => Promise<Map<number, string>> } = {};

const SEERR_TABLES = ['user', 'media', 'media_request', 'season_request', 'issue', 'issue_comment', 'watchlist', 'blacklist', 'blocklist'] as const;

/** Reads Seerr/Overseerr from its config folder (settings.json + db/db.sqlite3), or from its Postgres database. */
export async function readSeerrConfig(configDir: string, databaseUrl?: string): Promise<ImportPlan> {
  const settings = JSON.parse(await readFile(join(configDir, 'settings.json'), 'utf8'));
  const rows: Record<string, Row[]> = {};
  if (databaseUrl) {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      for (const t of SEERR_TABLES) rows[t] = await client.query(`select * from "${t}"`).then((r) => r.rows, () => undefined as never);
    } finally {
      await client.end();
    }
  } else {
    const sqlite = new DatabaseSync(join(configDir, 'db', 'db.sqlite3'), { readOnly: true });
    try {
      const have = new Set((sqlite.prepare(`select name from sqlite_master where type = 'table'`).all() as { name: string }[]).map((r) => r.name));
      for (const t of SEERR_TABLES) if (have.has(t)) rows[t] = sqlite.prepare(`select * from "${t}"`).all() as Row[];
    } finally {
      sqlite.close();
    }
  }
  for (const t of SEERR_TABLES) if (rows[t] === undefined) delete rows[t];
  return readSeerr({ settings, rows: rows as Parameters<typeof readSeerr>[0]['rows'] });
}

const SEERR_REQUIRED_TABLES = ['user', 'media', 'media_request', 'issue', 'issue_comment'] as const;
const SEERR_OPTIONAL_TABLES = ['watchlist', 'blocklist', 'blacklist'] as const;

/** Fast connection & table count probe for Seerr/Overseerr without loading every row into memory. */
export async function probeSeerrConfig(configDir: string, databaseUrl?: string): Promise<{
  app: 'seerr';
  detectedName: 'Seerr' | 'Overseerr';
  counts: Record<string, number>;
  warnings: string[];
}> {
  const settings = JSON.parse(await readFile(join(configDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
  const tableCounts: Record<string, number> = {};
  let hasSeerrTables = false;
  if (databaseUrl) {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      for (const t of SEERR_REQUIRED_TABLES) {
        const res = await client.query<{ n: number }>(`select count(*)::int as n from "${t}"`);
        tableCounts[t] = res.rows[0]?.n ?? 0;
      }
      for (const t of SEERR_OPTIONAL_TABLES) {
        try {
          const res = await client.query<{ n: number }>(`select count(*)::int as n from "${t}"`);
          tableCounts[t] = res.rows[0]?.n ?? 0;
          if (t === 'blocklist' || t === 'blacklist') hasSeerrTables = true;
        } catch (err) {
          if ((err as { code?: string }).code !== '42P01') throw err;
        }
      }
    } finally {
      await client.end();
    }
  } else {
    const sqlite = new DatabaseSync(join(configDir, 'db', 'db.sqlite3'), { readOnly: true });
    try {
      const have = new Set((sqlite.prepare(`select name from sqlite_master where type = 'table'`).all() as { name: string }[]).map((r) => r.name));
      const missing = SEERR_REQUIRED_TABLES.filter((t) => !have.has(t));
      if (missing.length) {
        throw new Error(`That database doesn’t look like a Seerr / Overseerr database (missing table${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}).`);
      }
      hasSeerrTables = have.has('blocklist') || have.has('blacklist');
      for (const t of [...SEERR_REQUIRED_TABLES, ...SEERR_OPTIONAL_TABLES] as const) {
        if (!have.has(t)) continue;
        const row = sqlite.prepare(`select count(*) as n from "${t}"`).get() as { n: number } | undefined;
        tableCounts[t] = Number(row?.n ?? 0);
      }
    } finally {
      sqlite.close();
    }
  }
  const counts: Record<string, number> = {};
  if (tableCounts.user) counts.users = tableCounts.user;
  if (tableCounts.media_request) counts.requests = tableCounts.media_request;
  if (tableCounts.issue) counts.issues = tableCounts.issue;
  if (tableCounts.watchlist) counts.watchlist = tableCounts.watchlist;
  const detectedName = hasSeerrTables || 'jellyfin' in settings ? 'Seerr' : 'Overseerr';
  return {
    app: 'seerr',
    detectedName,
    counts,
    warnings: ['Passwords and Plex or Jellyfin sign-in tokens are not imported. Users sign in again after the move.'],
  };
}

export const IMPL: Record<string, string> = {
  Torznab: 'torznab',
  Newznab: 'newznab',
  QBittorrent: 'qbittorrent',
  Transmission: 'transmission',
  Deluge: 'deluge',
  RTorrent: 'rtorrent',
  Sabnzbd: 'sabnzbd',
  Nzbget: 'nzbget',
};

/** *arr settings → MUSE's common settings shape (url, apiKey, username, password, category). */
export function integrationSettings(p: PlanClient): Record<string, unknown> {
  const s = p.settings as Record<string, unknown>;
  const val = (k: string) => (s[k] && typeof s[k] === 'object' && 'masked' in (s[k] as object) ? undefined : s[k]);
  if (typeof s.baseUrl === 'string') {
    return { url: `${s.baseUrl.replace(/\/+$/, '')}${typeof s.apiPath === 'string' ? s.apiPath : '/api'}`, apiKey: val('apiKey'), categories: s.categories };
  }
  const host = String(s.host ?? 'localhost');
  const url = `${s.useSsl ? 'https' : 'http'}://${host}:${s.port ?? ''}${typeof s.urlBase === 'string' && s.urlBase ? `/${s.urlBase.replace(/^\/+|\/+$/g, '')}` : ''}`;
  return { url, username: val('username'), password: val('password'), apiKey: val('apiKey'), category: s.tvCategory ?? s.movieCategory ?? s.musicCategory ?? s.category ?? undefined };
}

export type ApplyResult = { works: { created: number; matched: number }; files: number; indexers: number; downloadClients: number; users: number; requests: number; issues: number; watchlist: number };

export type PlanSettingsContext = {
  roots: Map<string, string>;
  targets: Map<number, string>;
  indexers: number;
  downloadClients: number;
  unsupported: string[];
  rootFolderMap?: Record<string, string>;
};

/** Normalizes a `{ sourceRoot -> museRoot }` mapping object by trimming trailing slashes and dropping empty/identity entries. */
export function normalizeRootFolderMap(raw?: Record<string, string> | null): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const from = normalizeRootPath(k);
    const to = normalizeRootPath(v);
    if (!from || !to || from === to) continue;
    out[from] = to;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Rewrites an imported *arr path using the longest matching `rootFolderMap` prefix (handles `/` and `\` cleanly). */
export function remapImportPath(rawPath: string, rootFolderMap?: Record<string, string>): string {
  if (!rootFolderMap) return rawPath;
  const entries = Object.entries(rootFolderMap)
    .map(([from, to]) => [from.replace(/\\/g, '/').replace(/\/+$/, ''), to.replace(/\\/g, '/').replace(/\/+$/, '')] as const)
    .filter(([from, to]) => Boolean(from && to && from !== to))
    .sort((a, b) => b[0].length - a[0].length);
  if (!entries.length) return rawPath;

  const norm = rawPath.replace(/\\/g, '/');
  const isWin = rawPath.includes('\\') || /^[a-zA-Z]:/.test(rawPath);
  const normLower = norm.toLowerCase();
  for (const [from, to] of entries) {
    const fromLower = from.toLowerCase();
    const matched = isWin || /^[a-zA-Z]:/.test(from)
      ? normLower === fromLower || normLower.startsWith(`${fromLower}/`)
      : norm === from || norm.startsWith(`${from}/`);
    if (matched) {
      const tail = norm.slice(from.length).replace(/^\/+/, '');
      return tail ? `${to}/${tail}` : to;
    }
  }
  return rawPath;
}

/** Applies root folders, quality targets, indexers, download clients, and remote path mappings idempotently. */
export async function applyPlanSettings(
  db: pg.Pool,
  plan: ImportPlan,
  opts: { rootFolderMap?: Record<string, string> } = {},
): Promise<PlanSettingsContext> {
  const kind = plan.source.app === 'radarr' ? 'movie' : plan.source.app === 'lidarr' ? 'music' : 'series';
  const rootFolderMap = normalizeRootFolderMap(opts.rootFolderMap);
  const roots = new Map<string, string>();
  for (const r of plan.rootFolders) {
    const path = normalizeRootPath(remapImportPath(r.path, rootFolderMap));
    const { rows: [row] } = await db.query<{ id: string }>(
      `insert into root_folder (path, kind) values ($1, $2) on conflict (path) do update set path = excluded.path returning id`,
      [path, kind],
    );
    roots.set(path, row!.id);
  }
  const targets = (await importHooks.qualityProfiles?.(db, plan)) ?? new Map<number, string>();

  let indexers = 0;
  let downloadClients = 0;
  const unsupported: string[] = [];
  const clientHostToId = new Map<string, string>();

  for (const [table, items] of [['indexer', plan.indexers], ['download_client', plan.downloadClients]] as const) {
    for (const p of items) {
      const implementation = IMPL[p.implementation];
      if (!implementation) {
        plan.warnings.push(`${p.name} uses ${p.implementation}, which MUSE doesn’t support yet. Add it by hand or through Prowlarr.`);
        unsupported.push(`${p.name} (${p.implementation})`);
        continue;
      }
      const existing = table === 'download_client'
        ? await db.query<{ id: string; options: Record<string, unknown> | null; category: string | null }>(`select id, options, category from download_client where name = $1`, [p.name])
        : await db.query<{ id: string }>(`select id from ${table} where name = $1`, [p.name]);
      const settings = integrationSettings(p);
      if (existing.rowCount) {
        if (table === 'download_client') {
          const exRow = existing.rows[0] as { id: string; options: Record<string, unknown> | null; category: string | null };
          if (typeof settings.url === 'string') {
            try { clientHostToId.set(new URL(settings.url).hostname.toLowerCase(), exRow.id); } catch { /* ignore */ }
          }
          // Merge this *arr app's media-type category into options.categories[kind] so Radarr + Sonarr + Lidarr
          // sharing one SABnzbd / qBittorrent client preserve all of their categories instead of losing later apps.
          const incomingCat = typeof settings.category === 'string' ? settings.category.trim() : '';
          if (incomingCat) {
            const curCats = clientCategories({ options: exRow.options ?? undefined });
            if (!curCats[kind]) {
              const mergedCats: ClientCategories = normalizeClientCategories({ ...curCats, [kind]: incomingCat });
              await db.query(
                `update download_client set options = jsonb_set(coalesce(options, '{}'::jsonb), '{categories}', $2::jsonb, true) where id = $1`,
                [exRow.id, JSON.stringify(mergedCats)],
              );
            }
          }
        }
        continue;
      }
      const masked = Object.values(p.settings).some((v) => v && typeof v === 'object' && 'masked' in v);
      if (table === 'indexer') {
        await db.query(
          `insert into indexer (name, implementation, settings, enabled, priority) values ($1, $2, $3, $4, $5)`,
          [p.name, implementation, sealFields(settings), p.enabled && !masked, p.priority ?? 25],
        );
        indexers++;
      } else {
        const { category, ...cleanClientSettings } = settings;
        const catStr = typeof category === 'string' && category.trim() ? category.trim() : '';
        const initialCats: ClientCategories = catStr ? { [kind]: catStr } : {};
        const initialOptions = Object.keys(initialCats).length ? { categories: initialCats } : {};
        const { rows: [inserted] } = await db.query<{ id: string }>(
          `insert into download_client (name, implementation, settings, options, enabled, category) values ($1, $2, $3, $4, $5, $6) returning id`,
          [p.name, implementation, sealFields(cleanClientSettings), initialOptions, p.enabled && !masked, catStr || 'muse'],
        );
        if (inserted && typeof cleanClientSettings.url === 'string') {
          try { clientHostToId.set(new URL(cleanClientSettings.url).hostname.toLowerCase(), inserted.id); } catch { /* ignore */ }
        }
        downloadClients++;
      }
      if (masked) {
        await raise(db, {
          kind: 'masked-secret',
          title: `Re-enter the password or API key for ${p.name}`,
          detail: `${plan.source.app} doesn’t share secrets over its API, so ${p.name} was imported switched off.`,
          actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings' } }, { label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `masked:${table}:${p.name}`,
        });
      }
    }
  }

  if (plan.remotePathMappings?.length) {
    const existingMappings = await pathMappings(db);
    const nextMappings: PathMapping[] = [...existingMappings];
    let addedMapping = false;
    for (const m of plan.remotePathMappings) {
      const clientId = m.host ? (clientHostToId.get(m.host.toLowerCase()) ?? null) : null;
      const dup = nextMappings.some((x) => x.clientId === clientId && x.remote === m.remotePath && x.local === m.localPath);
      if (!dup) {
        nextMappings.push({ id: randomUUID(), clientId, remote: m.remotePath, local: m.localPath });
        addedMapping = true;
      }
    }
    if (addedMapping) await setSetting(db, 'pathMappings', nextMappings);
  }

  return { roots, targets, indexers, downloadClients, unsupported, ...(rootFolderMap ? { rootFolderMap } : {}) };
}

const FILE_INSERT_CHUNK = 500;
const MAX_PG_INT4 = 2_147_483_647;

function clampPgInt4(v: number | null | undefined): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const r = Math.round(v);
  if (r < 0) return 0;
  return r > MAX_PG_INT4 ? MAX_PG_INT4 : r;
}

/** Applies a batch of works + their files (chunked so shows with thousands of episodes stay fast and safe). */
export async function applyWorkBatch(
  db: pg.Pool,
  works: PlanWork[],
  ctx: { roots: Map<string, string>; targets: Map<number, string>; sharedFolders: string[]; rootFolderMap?: Record<string, string> },
): Promise<{ created: number; matched: number; files: number }> {
  // Re-validate live root_folder & quality_target IDs on every batch so a concurrent remap or delete
  // during a long-running background import (e.g. 79k+ Sonarr shows) can never trigger a stale FK violation.
  const loadLiveRoots = async () => {
    const { rows } = await db.query<{ id: string; path: string }>(`select id, path from root_folder`);
    const liveIds = new Set(rows.map((r) => r.id));
    const entries: [string, string][] = rows.map((r) => [normalizeRootPath(r.path), r.id]);
    for (const [p, id] of ctx.roots) {
      if (liveIds.has(id) && !entries.some(([, existingId]) => existingId === id)) {
        entries.push([normalizeRootPath(p), id]);
      }
    }
    // Longest root path first so nested roots match before parent folders.
    entries.sort((a, b) => b[0].length - a[0].length);
    return entries;
  };
  let rootEntries = await loadLiveRoots();
  const rootFor = (p?: string) => rootEntries.find(([r]) => p && isPathInside(r, p))?.[1] ?? null;

  const liveTargetIds = new Set(
    (await db.query<{ id: string }>(`select id from quality_target`)).rows.map((r) => r.id),
  );
  const artistTitleCache = new Map<string, string | undefined>();
  let created = 0;
  let matched = 0;
  let totalFiles = 0;

  for (const w of works) {
    const parentId = w.parent ? await workForAliases(db, [w.parent]) : undefined;
    let path = w.kind === 'album' ? null : (w.path ? normalizeRootPath(remapImportPath(w.path, ctx.rootFolderMap)) : null);
    // The old app let two titles share one folder (usually a duplicate entry). MUSE keeps one title per folder: the
    // later one comes in without a folder instead of stopping the whole import.
    if (path) {
      const holder = (await db.query<{ id: string }>(`select id from work where path = $1`, [path])).rows[0]?.id;
      if (holder && holder !== (await workForAliases(db, w.aliases))) {
        ctx.sharedFolders.push(`${w.title}${w.year ? ` (${w.year})` : ''}: ${path}`);
        path = null;
      }
    }
    let upserted: Awaited<ReturnType<typeof upsertWork>>;
    try {
      upserted = await upsertWork(db, {
        kind: w.kind,
        title: w.title,
        year: w.year,
        aliases: w.aliases,
        path,
        rootFolderId: rootFor(path ?? undefined),
        monitored: w.monitored,
        addedAt: w.addedAt,
      });
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23503' && pgErr.constraint === 'work_root_folder_id_fkey') {
        // Root folder was deleted/remapped between our batch check and insert — refresh live roots and retry cleanly.
        rootEntries = await loadLiveRoots();
        upserted = await upsertWork(db, {
          kind: w.kind,
          title: w.title,
          year: w.year,
          aliases: w.aliases,
          path,
          rootFolderId: rootFor(path ?? undefined),
          monitored: w.monitored,
          addedAt: w.addedAt,
        });
      } else {
        throw err;
      }
    }
    if (upserted.created) created++;
    else matched++;

    let artistName: string | undefined;
    if (parentId) {
      if (!artistTitleCache.has(parentId)) {
        artistTitleCache.set(parentId, (await db.query<{ title: string }>(`select title from work where id = $1`, [parentId])).rows[0]?.title);
      }
      artistName = artistTitleCache.get(parentId);
    }
    const seasons = Object.fromEntries((w.units ?? []).filter((u) => u.episode === undefined).map((u) => [u.season, u.monitored]));
    const rawTargetId = (w.qualityProfileSourceId !== undefined && ctx.targets.get(w.qualityProfileSourceId)) || null;
    const safeTargetId = rawTargetId && liveTargetIds.has(rawTargetId) ? rawTargetId : null;
    const metaPatch = {
      importedMonitoring: seasons,
      ...(parentId ? { parentWorkId: parentId, artistName } : {}),
      ...(w.posterPath ? { poster_path: w.posterPath } : {}),
      ...(w.backdropPath ? { backdrop_path: w.backdropPath } : {}),
      ...(w.overview ? { overview: w.overview } : {}),
      ...(w.rating !== undefined ? { vote_average: w.rating } : {}),
      ...(w.certification ? { certification: w.certification } : {}),
      ...(w.scores ? { scores: w.scores } : {}),
      ...(w.genres?.length ? { genres: w.genres } : {}),
    };
    // For a work we already had: its season choices before this sync, whether it has metadata yet, and whether backfill
    // is backing off it. Decides below whether the sync needs to queue anything for it.
    const prior = upserted.created || (w.kind !== 'movie' && w.kind !== 'series')
      ? undefined
      : (await db.query<{ monitoring: Record<string, boolean> | null; has_metadata: boolean; backing_off: boolean }>(
        `select w.metadata->'importedMonitoring' as monitoring,
                (exists (select 1 from source_record ms where ms.provider = 'muse' and ms.value = w.muse_id)
                 or exists (select 1 from external_id te
                            join source_record ts on ts.provider = 'tmdb' and ts.namespace = (case when te.namespace = 'series' then 'tv' else te.namespace end) and ts.value = te.value
                            where te.work_id = w.id and te.provider = 'tmdb' and te.status = 'current')
                 or exists (select 1 from source_record tv join external_id e on e.provider = 'tvdb' and e.value = tv.value and e.status = 'current'
                            where tv.provider = 'tvdb' and e.work_id = w.id)) as has_metadata,
                exists (select 1 from work_hydrate_backoff b where b.work_id = w.id and b.retry_after > now()) as backing_off
         from work w where w.id = $1`,
        [upserted.id],
      ).catch(() => ({ rows: [] }))).rows[0];
    try {
      await db.query(
        `update work set metadata = metadata || $2::jsonb, target_id = coalesce(target_id, $3) where id = $1`,
        [upserted.id, metaPatch, safeTargetId],
      );
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23503' && pgErr.constraint === 'work_target_id_fkey') {
        if (safeTargetId) liveTargetIds.delete(safeTargetId);
        await db.query(
          `update work set metadata = metadata || $2::jsonb where id = $1`,
          [upserted.id, metaPatch],
        );
      } else {
        throw err;
      }
    }

    const files = w.files ?? [];
    for (let i = 0; i < files.length; i += FILE_INSERT_CHUNK) {
      const slice = files.slice(i, i + FILE_INSERT_CHUNK);
      // When importing an album (e.g. from Lidarr), heal any file at that path previously stranded on a parent artist work.
      const onConflictSql = w.kind === 'album'
        ? `on conflict (path) do update set work_id = excluded.work_id where exists (select 1 from work ow where ow.id = file.work_id and ow.kind = 'artist')`
        : `on conflict (path) do nothing`;
      await db.query(
        `insert into file (work_id, path, size, release_title, facts, imported_at)
         select $1, p, s, r, f::jsonb, coalesce(d, now()) from unnest($2::text[], $3::bigint[], $4::text[], $5::text[], $6::timestamptz[]) as t(p, s, r, f, d) ${onConflictSql}`,
        [
          upserted.id,
          slice.map((f) => remapImportPath(f.path, ctx.rootFolderMap)),
          slice.map((f) => f.size),
          slice.map((f) => f.sceneName ?? basename(f.path)),
          slice.map((f) => JSON.stringify({ ...parse(f.sceneName || basename(f.path).replace(/\.[^.]+$/, '')), ...(f.releaseGroup ? { releaseGroup: f.releaseGroup } : {}) })),
          // The old app's date for the file, so stats show the library growing rather than one jump on import day. Unreadable or zero dates fall back to now.
          slice.map((f) => (f.addedAt && Date.parse(f.addedAt) > 0 ? new Date(f.addedAt) : null)),
        ],
      );
      totalFiles += slice.length;
    }

    if (w.kind === 'movie' || w.kind === 'series') {
      const hasTmdbId = w.aliases.some((a) => a.provider === 'tmdb' && /^\d+$/.test(a.value));
      // For bulk imports (> 50 works), let batched backfill-metadata (50/call cacheOnly first) hydrate works that
      // already carry a TMDB ID instead of enqueueing tens of thousands of individual refresh-metadata jobs.
      // The periodic sync re-reads every title: refresh only new works, and ones still without metadata that backfill
      // isn't backing off (it can't run TVDB-only), so existing titles don't spend provider quota every 30 minutes.
      const wanted = upserted.created || (prior !== undefined && !prior.has_metadata && !prior.backing_off);
      if (wanted && (!hasTmdbId || works.length <= 50)) {
        await enqueue(db, 'refresh-metadata', { workId: upserted.id }, { dedupeKey: `refresh-metadata:${upserted.id}` });
      }
      if (w.kind === 'series' && prior && JSON.stringify(prior.monitoring ?? {}) !== JSON.stringify(seasons)) {
        // Season choices changed in the source app: re-apply them to the episodes. Queued even alongside a refresh,
        // since not every refresh path (TVDB-only) queues an episode sync; the shared dedupe key keeps it to one job.
        await enqueue(db, 'sync-episodes', { workId: upserted.id }, { dedupeKey: `sync-episodes:${upserted.id}` });
      }
    }
  }

  if (works.some((w) => w.kind === 'movie' || w.kind === 'series')) {
    await enqueue(db, 'backfill-metadata', {}, { dedupeKey: 'schedule:backfill-metadata' });
  }

  return { created, matched, files: totalFiles };
}

export async function raiseSharedFolders(db: pg.Pool, appName: string, sharedFolders: string[], warnings?: string[]) {
  if (!sharedFolders.length) return;
  warnings?.push(...sharedFolders.map((s) => `Shares a folder with another title, imported without one: ${s}`));
  await raise(db, {
    kind: 'shared-folder',
    tone: 'info',
    title: `${sharedFolders.length} title${sharedFolders.length === 1 ? '' : 's'} from ${appName} shared a folder with another title`,
    detail: `They were added without a folder; set one, or remove the duplicate. ${sharedFolders.slice(0, 20).join('; ')}${sharedFolders.length > 20 ? '; …' : ''}`,
    actions: [{ label: 'Dismiss', action: 'dismiss' }],
    dedupeKey: `shared-folder:${appName}`,
  });
}

/** Applies Seerr users, requests, issues, and watchlist items with optional chunk progress and pause/cancel support. */
export async function applySeerrData(
  db: pg.Pool,
  plan: ImportPlan,
  opts: {
    onProgress?: (info: { processedItems: number; totalItems: number; users: number; requests: number; issues: number; watchlist: number }) => Promise<void> | void;
    shouldStop?: () => Promise<StreamControl> | StreamControl;
  } = {},
): Promise<{ users: number; requests: number; issues: number; watchlist: number; stopped: StreamControl }> {
  const totalItems = plan.users.length + plan.requests.length + plan.issues.length + (plan.watchlist?.length ?? 0);
  let processed = 0;
  let usersCount = 0;
  let requestsCount = 0;
  let issuesCount = 0;
  let watchlistCount = 0;

  const users = new Map<number, string>();
  for (let i = 0; i < plan.users.length; i += 100) {
    const stop = (await opts.shouldStop?.()) ?? false;
    if (stop) return { users: usersCount, requests: requestsCount, issues: issuesCount, watchlist: watchlistCount, stopped: stop };
    const slice = plan.users.slice(i, i + 100);
    for (const u of slice) {
      const username = u.username || u.plexUsername || u.email || u.displayName;
      // Someone already here keeps what they have. A new person starts with what the admin chose for accounts nobody
      // invited (the sign-in defaults), as one who signs in for the first time does, not with every library.
      // Nobody becomes someone who runs this server by being brought over: an admin gives those roles here, by hand.
      const roles = u.roles.filter((r) => !['admin', 'manage_users', 'manage_settings'].includes(r));
      const { rows: [had] } = await db.query<{ id: string }>(`update app_user set email = coalesce(email, $2) where username = $1 returning id`, [username, u.email ?? null]);
      users.set(u.sourceId, had?.id ?? await addUser(db, { username, email: u.email ?? null, plexId: u.plexId ? String(u.plexId) : undefined, jellyfinId: u.jellyfinUserId ?? undefined, roles, exactUsername: true, uninvited: true }));
      usersCount++;
      processed++;
    }
    await opts.onProgress?.({ processedItems: processed, totalItems, users: usersCount, requests: requestsCount, issues: issuesCount, watchlist: watchlistCount });
  }

  const bulkDefer = plan.requests.length > 20;
  for (let i = 0; i < plan.requests.length; i += 100) {
    const stop = (await opts.shouldStop?.()) ?? false;
    if (stop) return { users: usersCount, requests: requestsCount, issues: issuesCount, watchlist: watchlistCount, stopped: stop };
    const slice = plan.requests.slice(i, i + 100);
    for (const r of slice) {
      const { id } = await upsertWork(db, { kind: r.kind, title: 'Untitled', aliases: r.aliases, addedAt: r.createdAt ?? null, inLibrary: r.status === 'approved' || r.status === 'available' || r.status === 'failed' });
      const hasBatchableId = r.aliases.some((a) => (a.provider === 'tmdb' || a.provider === 'tvdb' || a.provider === 'imdb' || a.provider === 'muse') && Boolean(a.value));
      if (!bulkDefer || !hasBatchableId) {
        await enqueue(db, 'refresh-metadata', { workId: id }, { dedupeKey: `refresh-metadata:${id}` });
      }
      await db.query(
        `insert into request (work_id, user_id, status, seasons, is_4k, created_at) select $1, $2, $3, $4, $5, coalesce($6::timestamptz, now())
         where not exists (select 1 from request where work_id = $1 and user_id is not distinct from $2 and is_4k = $5)`,
        [id, r.requestedBy !== undefined ? users.get(r.requestedBy) ?? null : null, r.status === 'failed' ? 'approved' : r.status, r.seasons ?? [], r.is4k, r.createdAt ?? null],
      );
      requestsCount++;
      processed++;
    }
    await opts.onProgress?.({ processedItems: processed, totalItems, users: usersCount, requests: requestsCount, issues: issuesCount, watchlist: watchlistCount });
  }
  if (bulkDefer && requestsCount > 0) {
    await enqueue(db, 'backfill-metadata', {}, { dedupeKey: 'schedule:backfill-metadata' });
  }

  for (let i = 0; i < plan.issues.length; i += 100) {
    const stop = (await opts.shouldStop?.()) ?? false;
    if (stop) return { users: usersCount, requests: requestsCount, issues: issuesCount, watchlist: watchlistCount, stopped: stop };
    const slice = plan.issues.slice(i, i + 100);
    for (const issue of slice) {
      const workId = await workForAliases(db, issue.aliases);
      if (workId) {
        const userId = issue.createdBy !== undefined ? users.get(issue.createdBy) ?? null : null;
        const message = issue.comments[0]?.message ?? 'Imported issue';
        // Idempotent issue lookup so pausing/resuming a Seerr import never duplicates issues or comments.
        const existingIssue = await db.query<{ id: string }>(
          `select id from issue
           where work_id = $1 and user_id is not distinct from $2 and kind = $3 and message = $4
             and ($5::timestamptz is null or created_at = $5::timestamptz)
           limit 1`,
          [workId, userId, issue.type, message, issue.createdAt ?? null],
        );
        let issueId = existingIssue.rows[0]?.id;
        if (!issueId) {
          const { rows: [row] } = await db.query<{ id: string }>(
            `insert into issue (work_id, user_id, kind, message, status, created_at) values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now())) returning id`,
            [workId, userId, issue.type, message, issue.status, issue.createdAt ?? null],
          );
          issueId = row!.id;
          issuesCount++;
        }
        for (const c of issue.comments.slice(1)) {
          const commentUserId = c.user !== undefined ? users.get(c.user) ?? null : null;
          await db.query(
            `insert into issue_comment (issue_id, user_id, message)
             select $1, $2, $3
             where not exists (
               select 1 from issue_comment where issue_id = $1 and user_id is not distinct from $2 and message = $3
             )`,
            [issueId, commentUserId, c.message],
          );
        }
      }
      processed++;
    }
    await opts.onProgress?.({ processedItems: processed, totalItems, users: usersCount, requests: requestsCount, issues: issuesCount, watchlist: watchlistCount });
  }

  const wl = plan.watchlist ?? [];
  for (let i = 0; i < wl.length; i += 100) {
    const stop = (await opts.shouldStop?.()) ?? false;
    if (stop) return { users: usersCount, requests: requestsCount, issues: issuesCount, watchlist: watchlistCount, stopped: stop };
    const slice = wl.slice(i, i + 100);
    for (const w of slice) {
      const userId = users.get(w.user);
      const tmdb = w.aliases.find((a) => a.provider === 'tmdb');
      if (userId && tmdb) {
        const { rowCount } = await db.query(
          `insert into watchlist_item (user_id, type, tmdb_id, title, source) values ($1, $2, $3, $4, 'seerr') on conflict do nothing`,
          [userId, w.kind === 'movie' ? 'movie' : 'tv', Number(tmdb.value), w.title ?? 'Untitled'],
        );
        watchlistCount += rowCount ?? 0;
      }
      processed++;
    }
    await opts.onProgress?.({ processedItems: processed, totalItems, users: usersCount, requests: requestsCount, issues: issuesCount, watchlist: watchlistCount });
  }

  return { users: usersCount, requests: requestsCount, issues: issuesCount, watchlist: watchlistCount, stopped: false };
}

/** Applies an import plan. Idempotent: re-running matches existing works by alias and skips integrations already present by name. */
export async function applyPlan(db: pg.Pool, plan: ImportPlan, opts: { rootFolderMap?: Record<string, string> } = {}): Promise<ApplyResult> {
  const settings = await applyPlanSettings(db, plan, opts);
  const sharedFolders: string[] = [];
  const worksRes = await applyWorkBatch(db, plan.works, {
    roots: settings.roots,
    targets: settings.targets,
    sharedFolders,
    rootFolderMap: settings.rootFolderMap,
  });
  await raiseSharedFolders(db, plan.source.app, sharedFolders, plan.warnings);
  const seerrRes = await applySeerrData(db, plan);

  return {
    works: { created: worksRes.created, matched: worksRes.matched },
    files: worksRes.files,
    indexers: settings.indexers,
    downloadClients: settings.downloadClients,
    users: seerrRes.users,
    requests: seerrRes.requests,
    issues: seerrRes.issues,
    watchlist: seerrRes.watchlist,
  };
}

const TAUTULLI_TABLES = ['session_history', 'session_history_metadata', 'session_history_media_info', 'users'] as const;

/** Reads Tautulli's SQLite database (tautulli.db) read-only into a normalized TautulliPlan with deterministic ID order. */
export function readTautulliDb(dbPath: string): TautulliPlan {
  const sqlite = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const have = new Set((sqlite.prepare(`select name from sqlite_master where type = 'table'`).all() as { name: string }[]).map((r) => r.name));
    if (!have.has('session_history')) throw new Error('That SQLite file doesn’t look like a Tautulli database (no session_history table).');
    const rows: Record<string, Row[]> = {};
    for (const t of TAUTULLI_TABLES) {
      if (!have.has(t)) continue;
      rows[t] = sqlite.prepare(t === 'session_history' ? `select * from "session_history" order by id asc` : `select * from "${t}"`).all() as Row[];
    }
    return readTautulli({ rows: rows as Parameters<typeof readTautulli>[0]['rows'] });
  } finally {
    sqlite.close();
  }
}

/**
 * Streams a Tautulli SQLite database in bounded pages (`where id > ? order by id asc limit ?`)
 * yielding to the event loop between pages so 500k+ play databases never block HTTP requests
 * and resume deterministically by play ID even if older rows are deleted.
 */
export async function streamTautulliDb(
  dbPath: string,
  opts: {
    afterPlayId?: number;
    pageSize?: number;
    onPage: (page: { plan: TautulliPlan; totalRows: number; processedRows: number; lastPlayId: number }) => Promise<void>;
    shouldStop?: () => Promise<StreamControl> | StreamControl;
  },
): Promise<{ stopped: StreamControl; totalRows: number; processedRows: number; lastPlayId?: number }> {
  const sqlite = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const have = new Set((sqlite.prepare(`select name from sqlite_master where type = 'table'`).all() as { name: string }[]).map((r) => r.name));
    if (!have.has('session_history')) throw new Error('That SQLite file doesn’t look like a Tautulli database (no session_history table).');

    const totalRow = sqlite.prepare(`select count(*) as n from "session_history"`).get() as { n: number } | undefined;
    const totalRows = Number(totalRow?.n ?? 0);
    const users = have.has('users') ? (sqlite.prepare(`select * from "users"`).all() as Row[]) : [];
    const pageSize = Math.max(100, opts.pageSize ?? 2000);
    let cursor = opts.afterPlayId ?? -1;
    let processedRows = cursor >= 0
      ? Number(((sqlite.prepare(`select count(*) as n from "session_history" where id <= ?`).get(cursor) as { n: number } | undefined)?.n ?? 0))
      : 0;
    let lastPlayId = opts.afterPlayId;

    const historyStmt = sqlite.prepare(`select * from "session_history" where id > ? order by id asc limit ?`);
    const metaStmt = have.has('session_history_metadata')
      ? sqlite.prepare(`select * from "session_history_metadata" where id >= ? and id <= ?`)
      : null;
    const infoStmt = have.has('session_history_media_info')
      ? sqlite.prepare(`select * from "session_history_media_info" where id >= ? and id <= ?`)
      : null;

    for (;;) {
      const stop = (await opts.shouldStop?.()) ?? false;
      if (stop) return { stopped: stop, totalRows, processedRows, lastPlayId };

      const slice = historyStmt.all(cursor, pageSize) as Row[];
      if (!slice.length) break;
      const minId = Number(slice[0]!.id);
      const maxId = Number(slice[slice.length - 1]!.id);
      const metaRows = metaStmt ? (metaStmt.all(minId, maxId) as Row[]) : [];
      const infoRows = infoStmt ? (infoStmt.all(minId, maxId) as Row[]) : [];
      const plan = readTautulli({
        rows: {
          session_history: slice,
          session_history_metadata: metaRows,
          session_history_media_info: infoRows,
          users,
        },
      });
      cursor = maxId;
      lastPlayId = maxId;
      processedRows += slice.length;
      await opts.onPage({ plan, totalRows, processedRows, lastPlayId: maxId });
      // Yield to the Node event loop between SQLite pages so live HTTP/SSE requests stay responsive.
      await new Promise<void>((r) => setImmediate(r));
    }

    return { stopped: false, totalRows, processedRows, lastPlayId };
  } finally {
    sqlite.close();
  }
}

/** Fast SQLite aggregate probe for tautulli.db so huge watch histories validate in milliseconds. */
export async function probeTautulliDb(db: pg.Pool, dbPath: string, serverId?: string): Promise<{
  app: 'tautulli';
  serverId: string;
  counts: { plays: number; movies: number; episodes: number; tracks: number; users: number };
  span?: { from: string; to: string };
  unmatchedUsers: TautulliUser[];
  warnings: string[];
}> {
  const resolvedServerId = await resolveTautulliServer(db, serverId);
  const sqlite = new DatabaseSync(dbPath, { readOnly: true });
  let plays = 0;
  let movies = 0;
  let episodes = 0;
  let tracks = 0;
  let minAt: number | null = null;
  let maxAt: number | null = null;
  const userRows: TautulliUser[] = [];
  try {
    const have = new Set((sqlite.prepare(`select name from sqlite_master where type = 'table'`).all() as { name: string }[]).map((r) => r.name));
    if (!have.has('session_history')) throw new Error('That SQLite file doesn’t look like a Tautulli database (no session_history table).');
    const agg = sqlite.prepare(
      `select
         count(*) as total,
         sum(case when media_type = 'movie' then 1 else 0 end) as movies,
         sum(case when media_type = 'episode' then 1 else 0 end) as episodes,
         sum(case when media_type = 'track' then 1 else 0 end) as tracks,
         min(started) as min_at,
         max(coalesce(stopped, started)) as max_at
       from session_history
       where media_type in ('movie', 'episode', 'track') and started is not null`,
    ).get() as { total: number; movies: number; episodes: number; tracks: number; min_at: number | null; max_at: number | null } | undefined;
    plays = Number(agg?.total ?? 0);
    movies = Number(agg?.movies ?? 0);
    episodes = Number(agg?.episodes ?? 0);
    tracks = Number(agg?.tracks ?? 0);
    minAt = agg?.min_at ?? null;
    maxAt = agg?.max_at ?? null;

    const uMap = new Map<string, { username?: string; friendlyName?: string; email?: string; thumb?: string }>();
    if (have.has('users')) {
      for (const r of sqlite.prepare(`select * from "users"`).all() as Row[]) {
        const uid = r.user_id !== null && r.user_id !== undefined ? String(r.user_id).trim() : '';
        if (!uid) continue;
        uMap.set(uid, {
          username: r.username ? String(r.username) : undefined,
          friendlyName: r.friendly_name ? String(r.friendly_name) : undefined,
          email: r.email ? String(r.email) : undefined,
          thumb: (r.custom_avatar_url || r.thumb) ? String(r.custom_avatar_url || r.thumb) : undefined,
        });
      }
    }
    const grouped = sqlite.prepare(
      `select coalesce(cast(user_id as text), '0') as uid, max(user) as uname, count(*) as plays
       from session_history
       where media_type in ('movie', 'episode', 'track') and started is not null
       group by coalesce(cast(user_id as text), '0')
       order by plays desc`,
    ).all() as { uid: string; uname: string | null; plays: number }[];
    for (const g of grouped) {
      const info = uMap.get(g.uid);
      userRows.push({
        userId: g.uid,
        username: info?.username || g.uname || 'Local',
        friendlyName: info?.friendlyName,
        email: info?.email,
        thumb: info?.thumb,
        plays: Number(g.plays ?? 0),
      });
    }
  } finally {
    sqlite.close();
  }

  const knownPlexIds = new Set((await db.query<{ plex_id: string }>(`select plex_id from app_user where plex_id is not null`)).rows.map((r) => r.plex_id));
  const ownerId = await getSetting<string>(db, 'plex.ownerId');
  if (ownerId) knownPlexIds.add('1');
  const unmatchedUsers = userRows.filter((u) => !knownPlexIds.has(u.userId));

  return {
    app: 'tautulli',
    serverId: resolvedServerId,
    counts: { plays, movies, episodes, tracks, users: userRows.length },
    ...(minAt && maxAt ? { span: { from: new Date(minAt * 1000).toISOString(), to: new Date(maxAt * 1000).toISOString() } } : {}),
    unmatchedUsers,
    warnings: [],
  };
}

export async function resolveTautulliServer(db: pg.Pool, serverId?: string, opts: { strict?: boolean } = {}): Promise<string> {
  if (serverId) {
    const { rows: [s] } = await db.query<{ id: string }>(`select id from media_server where id = $1`, [serverId]);
    if (s) return s.id;
    if (opts.strict) {
      throw new Error('The Plex server selected for this Tautulli import was removed. Choose a Plex server and queue a new import.');
    }
  }
  const { rows: [s] } = await db.query<{ id: string }>(`select id from media_server where kind = 'plex' order by created_at limit 1`);
  if (!s) throw new Error('Connect a Plex server first (Settings → Plex and Jellyfin) so imported plays belong to it.');
  return s.id;
}

/** Applies a Tautulli history plan into play_event (source = 'tautulli'), deduplicating against existing live/Plex history. */
export async function applyTautulli(
  db: pg.Pool,
  plan: TautulliPlan,
  serverId: string,
  userMap: Record<string, string> = {},
  opts: {
    startIndex?: number;
    onProgress?: (info: { processedItems: number; totalItems: number; imported: number; skipped: number; matched: number }) => Promise<void> | void;
    shouldStop?: () => Promise<StreamControl> | StreamControl;
  } = {},
): Promise<{ imported: number; skipped: number; matched: number; stopped: StreamControl; processedItems: number }> {
  const ownerId = (await getSetting<string>(db, 'plex.ownerId')) ?? undefined;
  const mediaByKey = new Map(
    (await db.query<{ key: string; work_id: string | null; unit_id: string | null }>(`select key, work_id, unit_id from media_item where server_id = $1`, [serverId]))
      .rows.map((r) => [r.key, r]),
  );
  const worksByTitle = new Map<string, string>();
  for (const w of (await db.query<{ id: string; kind: string; title: string; year: number | null }>(`select id, kind, title, year from work where kind in ('movie', 'series', 'album')`)).rows) {
    worksByTitle.set(`${w.kind}:${w.title.toLowerCase()}:${w.year ?? ''}`, w.id);
    worksByTitle.set(`${w.kind}:${w.title.toLowerCase()}:`, w.id);
  }
  const aliasCache = new Map<string, string | undefined>();
  const resolveWork = async (p: TautulliPlan['plays'][number]): Promise<{ workId: string | null; unitId: string | null }> => {
    const byKey = mediaByKey.get(p.ratingKey);
    if (byKey?.work_id) return { workId: byKey.work_id, unitId: byKey.unit_id };
    for (const a of p.aliases) {
      const k = `${a.provider}:${a.namespace}:${a.value}`;
      if (!aliasCache.has(k)) aliasCache.set(k, await workForAliases(db, [a]));
      const wid = aliasCache.get(k);
      if (wid) return { workId: wid, unitId: null };
    }
    const kind = p.mediaType === 'movie' ? 'movie' : p.mediaType === 'episode' ? 'series' : 'album';
    const lookupTitle = p.mediaType === 'episode' ? (p.showTitle ?? p.title) : p.mediaType === 'track' ? (p.albumTitle ?? p.title) : p.title;
    const byTitle = worksByTitle.get(`${kind}:${lookupTitle.toLowerCase()}:${p.year ?? ''}`) ?? worksByTitle.get(`${kind}:${lookupTitle.toLowerCase()}:`);
    return { workId: byTitle ?? null, unitId: null };
  };

  let imported = 0;
  let skipped = 0;
  let matched = 0;
  const start = Math.max(0, Math.min(opts.startIndex ?? 0, plan.plays.length));

  for (let i = start; i < plan.plays.length; i += 400) {
    const stop = (await opts.shouldStop?.()) ?? false;
    if (stop) {
      if (imported > 0) await refreshPlays(db);
      return { imported, skipped, matched, stopped: stop, processedItems: i };
    }
    const slice = plan.plays.slice(i, i + 400);
    const rows = [];
    for (const p of slice) {
      const { workId, unitId } = await resolveWork(p);
      if (workId) matched++;
      const mapped = userMap[p.accountId] || (p.accountId === '1' && ownerId ? ownerId : p.accountId);
      rows.push({
        session: `tautulli:${p.id}`,
        item: p.ratingKey,
        account: mapped,
        name: p.accountName,
        thumb: p.accountThumb ?? null,
        type: p.mediaType,
        title: p.title,
        show: p.showTitle ?? null,
        album: p.albumTitle ?? null,
        season: clampPgInt4(p.season),
        episode: clampPgInt4(p.episode),
        workId,
        unitId,
        pos: clampPgInt4(p.positionMs) ?? 0,
        dur: clampPgInt4(p.durationMs),
        watched: clampPgInt4(p.watchedMs) ?? 0,
        decision: p.decision ?? null,
        player: p.player,
        stream: p.stream,
        at: Math.round(Math.abs(p.startedAt) > 1e12 ? p.startedAt / 1000 : p.startedAt),
      });
    }
    const r = await db.query(
      `insert into play_event (server_id, session, item_key, account, account_name, account_thumb, media_type, title, show_title, album_title, season, episode,
         work_id, unit_id, state, position_ms, duration_ms, watched_ms, decision, player, stream, source, at)
       select $1, x.session, x.item, x.account, x.name, x.thumb, x.type, x.title, x.show, x.album, x.season, x.episode,
         x."workId", x."unitId", 'stopped', x.pos, x.dur, x.watched, x.decision, x.player, x.stream, 'tautulli', to_timestamp(x.at)
       from jsonb_to_recordset($2::jsonb) as x(session text, item text, account text, name text, thumb text, type text, title text, show text, album text, season int, episode int,
         "workId" uuid, "unitId" uuid, pos int, dur int, watched int, decision text, player jsonb, stream jsonb, at bigint)
       where not exists (
         select 1 from play_event e where e.server_id = $1 and e.source in ('live', 'plex_history')
           and e.account = x.account and e.item_key = x.item and abs(extract(epoch from e.at) - x.at) < 300
       )
       on conflict (server_id, session) where source = 'tautulli' do nothing`,
      [serverId, JSON.stringify(rows)],
    );
    const ins = r.rowCount ?? 0;
    imported += ins;
    skipped += slice.length - ins;
    const processedItems = i + slice.length;
    await opts.onProgress?.({ processedItems, totalItems: plan.plays.length, imported, skipped, matched });
  }
  await refreshPlays(db);
  return { imported, skipped, matched, stopped: false, processedItems: plan.plays.length };
}

export type PreviewBody = {
  app: 'sonarr' | 'radarr' | 'lidarr' | 'seerr' | 'tautulli';
  url?: string;
  apiKey?: string;
  configDir?: string;
  databaseUrl?: string;
  databaseUrlSecret?: string;
  dbPath?: string;
  serverId?: string;
  rootFolderMap?: Record<string, string>;
};

/** Registers or refreshes a side-by-side read-only sync source (credentials sealed at rest). */
export async function registerSyncSource(db: pg.Pool, src: PreviewBody) {
  if (src.app === 'tautulli') return;
  const list = (await getSetting<SyncSource[]>(db, 'import.sync')) ?? [];
  const label = src.url ?? src.configDir ?? src.app;
  const rootFolderMap = normalizeRootFolderMap(src.rootFolderMap);
  const stored: SyncSource = {
    app: src.app,
    ...(src.url ? { url: src.url } : {}),
    ...(src.apiKey ? { apiKey: src.apiKey } : {}),
    ...(src.configDir ? { configDir: src.configDir } : {}),
    ...(src.databaseUrl || src.databaseUrlSecret ? { databaseUrlSecret: src.databaseUrlSecret ?? src.databaseUrl } : {}),
    ...(rootFolderMap ? { rootFolderMap } : {}),
    id: randomUUID(),
    lastSyncAt: null,
    lastError: null,
  };
  await setSetting(
    db,
    'import.sync',
    sealFields([...list.filter((x) => !(x.app === src.app && (x.url ?? x.configDir) === label)), stored]),
  );
}

async function buildTautulliPreview(db: pg.Pool, plan: TautulliPlan, serverId: string) {
  const id = randomUUID();
  await setSetting(db, `import-tautulli:${id}`, { plan, serverId });
  const knownPlexIds = new Set((await db.query<{ plex_id: string }>(`select plex_id from app_user where plex_id is not null`)).rows.map((r) => r.plex_id));
  const ownerId = await getSetting<string>(db, 'plex.ownerId');
  if (ownerId) knownPlexIds.add('1');
  const existingKeys = new Set(
    (await db.query<{ key: string }>(`select key from media_item where server_id = $1 and work_id is not null`, [serverId])).rows.map((r) => r.key),
  );
  const existingSessions = new Set(
    (await db.query<{ session: string }>(`select session from play_event where server_id = $1 and source = 'tautulli'`, [serverId])).rows.map((r) => r.session),
  );
  const matched = plan.plays.filter((p) => existingKeys.has(p.ratingKey) || p.aliases.length > 0).length;
  const duplicates = plan.plays.filter((p) => existingSessions.has(`tautulli:${p.id}`)).length;
  const unmatchedUsers = plan.users.filter((u) => !knownPlexIds.has(u.userId));
  return {
    id,
    app: 'tautulli' as const,
    serverId,
    counts: plan.counts,
    span: plan.span,
    existing: duplicates,
    matchedPct: plan.plays.length ? Math.round((matched / plan.plays.length) * 100) : 0,
    unmatchedUsers,
    maskedSecrets: 0,
    unsupported: [] as string[],
    warnings: plan.warnings,
  };
}

export function importRoutes(app: FastifyInstance, { db, fetch: fetchImpl }: { db: pg.Pool; fetch?: Fetch }) {
  const requireAdmin = (req: { user?: Parameters<typeof can>[0] }, reply: { code: (n: number) => { send: (body: unknown) => unknown } }) => {
    if (!can(req.user, 'admin')) {
      reply.code(403).send({ error: 'Only admins can manage app imports' });
      return false;
    }
    return true;
  };

  // Register the new fast probe + persistent sequential import queue endpoints.
  registerImportQueueRoutes(app, { db, fetch: fetchImpl });

  /** Dry run: reads the old app and shows what would happen, without changing anything. */
  app.post<{ Body: PreviewBody }>('/api/import/preview', {
    schema: { body: { type: 'object', required: ['app'], additionalProperties: false, properties: { app: { enum: ['sonarr', 'radarr', 'lidarr', 'seerr', 'tautulli'] }, url: { type: 'string', pattern: '^https?://' }, apiKey: { type: 'string' }, configDir: { type: 'string' }, databaseUrl: { type: 'string' }, dbPath: { type: 'string' }, serverId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const b = req.body;
    if (b.app === 'tautulli') {
      if (!b.dbPath) return reply.code(400).send({ error: 'Give the path to tautulli.db (or upload a copy)' });
      try {
        const serverId = await resolveTautulliServer(db, b.serverId);
        const plan = readTautulliDb(b.dbPath);
        return await buildTautulliPreview(db, plan, serverId);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }
    let plan: ImportPlan;
    try {
      plan = await readSource(b, fetchImpl);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const id = randomUUID();
    await setSetting(db, `import:${id}`, sealFields(plan));
    const storedSrc: PreviewBody = {
      ...b,
      ...(b.databaseUrl ? { databaseUrlSecret: b.databaseUrl, databaseUrl: undefined } : {}),
    };
    await setSetting(db, `import-src:${id}`, sealFields(storedSrc));
    // How many titles MUSE already has: these are matched, not duplicated.
    const existing = await countKnown(db, plan);
    const summary = summarize(plan);
    return { id, ...summary, existing, unsupported: [...plan.indexers, ...plan.downloadClients].filter((p) => !IMPL[p.implementation]).map((p) => `${p.name} (${p.implementation})`) };
  });

  /** Upload a tautulli.db SQLite file directly from the browser for dry-run preview. */
  app.register(async (tautulliScope) => {
    tautulliScope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 512 * 2 ** 20 }, (_req, body, done) => done(null, body));
    tautulliScope.post<{ Querystring: { serverId?: string } }>('/api/import/tautulli/upload', async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.subarray(0, 15).toString() !== 'SQLite format 3') {
        return reply.code(400).send({ error: 'That doesn’t look like a SQLite database file (tautulli.db).' });
      }
      const tmp = join(tmpdir(), `muse-tautulli-${randomUUID()}.db`);
      try {
        const serverId = await resolveTautulliServer(db, req.query.serverId);
        await writeFile(tmp, body);
        const plan = readTautulliDb(tmp);
        return await buildTautulliPreview(db, plan, serverId);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      } finally {
        await rm(tmp, { force: true });
      }
    });
  });

  /** Fills secrets the API masked, from rows of the old app's database (Indexers / DownloadClients tables). */
  app.get('/api/import/sync', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view import sync sources' });
    return ((await getSetting<SyncSource[]>(db, 'import.sync')) ?? []).map((x) => ({ id: x.id, app: x.app, from: x.url ?? x.configDir, lastSyncAt: x.lastSyncAt, lastError: x.lastError }));
  });
  app.delete<{ Params: { id: string } }>('/api/import/sync/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    await setSetting(db, 'import.sync', sealFields(((await getSetting<SyncSource[]>(db, 'import.sync')) ?? []).filter((x) => x.id !== req.params.id)));
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string }; Body: { indexers?: Row[]; downloadClients?: Row[] } }>('/api/import/:id/secrets', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const plan = await getSetting<ImportPlan>(db, `import:${req.params.id}`);
    if (!plan) return reply.code(404).send({ error: 'That preview has expired. Run it again.' });
    const filled = fillMaskedSecrets(plan, req.body as Parameters<typeof fillMaskedSecrets>[1]);
    await setSetting(db, `import:${req.params.id}`, sealFields(filled));
    return summarize(filled);
  });

  app.post<{ Params: { id: string }; Body: { keepSyncing?: boolean; userMap?: Record<string, string> } | undefined }>('/api/import/:id/apply', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const isTautulli = Boolean(await getSetting(db, `import-tautulli:${req.params.id}`));
    if (!isTautulli && !(await getSetting(db, `import:${req.params.id}`))) return reply.code(404).send({ error: 'That preview has expired. Run it again.' });
    if (isTautulli) {
      await enqueue(db, 'apply-import', { id: req.params.id, kind: 'tautulli', userMap: req.body?.userMap ?? {} }, { dedupeKey: `apply-import:${req.params.id}` });
      return reply.code(202).send({ queued: true });
    }
    const src = await getSetting<PreviewBody>(db, `import-src:${req.params.id}`);
    if (req.body?.keepSyncing && src) {
      await registerSyncSource(db, src);
    }
    await enqueue(db, 'apply-import', { id: req.params.id }, { dedupeKey: `apply-import:${req.params.id}` });
    return reply.code(202).send({ queued: true });
  });
}

/** How many of the plan's titles MUSE already has (by any alias), in one query however large the plan. */
async function countKnown(db: pg.Pool, plan: ImportPlan) {
  const rows = plan.works.flatMap((w, i) => w.aliases.map((a) => [i, a.provider, a.namespace, a.value] as const));
  if (!rows.length) return 0;
  const { rows: [r] } = await db.query<{ n: number }>(
    `select count(distinct a.i)::int as n from unnest($1::int[], $2::text[], $3::text[], $4::text[]) as a(i, p, ns, v)
     join external_id e on e.provider = a.p and e.namespace = a.ns and e.value = a.v and e.work_id is not null`,
    [rows.map((x) => x[0]), rows.map((x) => x[1]), rows.map((x) => x[2]), rows.map((x) => x[3])],
  );
  return r!.n;
}

type SyncSource = PreviewBody & { id: string; lastSyncAt: string | null; lastError: string | null };

async function readSource(b: PreviewBody, fetchImpl?: Fetch): Promise<ImportPlan> {
  if (b.app === 'tautulli') throw new Error('Tautulli history is imported once rather than synced');
  if (b.app === 'seerr') {
    if (!b.configDir) throw new Error('Give the folder that holds Seerr’s settings.json');
    return readSeerrConfig(b.configDir, b.databaseUrlSecret ?? b.databaseUrl);
  }
  if (!b.url || !b.apiKey) throw new Error('Give the address and API key (Settings → General in the old app)');
  const read = { sonarr: readSonarr, radarr: readRadarr, lidarr: readLidarr }[b.app];
  return read({ url: b.url, apiKey: b.apiKey, fetch: fetchImpl } as Parameters<typeof readSonarr>[0]);
  // ponytail: no per-episode fetch: applyPlan keeps season monitoring only, and a 4M-episode plan won't fit in one setting.
}

/** Side-by-side mode: re-read each old app (read-only) and bring over anything new, until the user stops it. */
export async function syncImportSources(db: pg.Pool, fetchImpl?: Fetch) {
  const snapshot = (await getSetting<SyncSource[]>(db, 'import.sync')) ?? [];
  const updates = new Map<string, { lastSyncAt: string; lastError: string | null }>();
  for (const src of snapshot) {
    let lastError: string | null = null;
    try {
      const r = await applyPlan(db, await readSource(src, fetchImpl), { rootFolderMap: src.rootFolderMap });
      if (r.works.created || r.files) await logActivity(db, { kind: 'import', message: `Synced from ${src.app}: ${r.works.created} new titles, ${r.files} files` });
    } catch (err) {
      lastError = (err as Error).message.slice(0, 200);
    }
    updates.set(src.id, { lastSyncAt: new Date().toISOString(), lastError });
  }
  if (!updates.size) return;
  // Re-read current storage and merge by ID so sources registered during network I/O are never lost.
  const latest = (await getSetting<SyncSource[]>(db, 'import.sync')) ?? [];
  const merged = latest.map((src) => {
    const u = updates.get(src.id);
    return u ? { ...src, lastSyncAt: u.lastSyncAt, lastError: u.lastError } : src;
  });
  await setSetting(db, 'import.sync', sealFields(merged));
}

export async function runImportJob(db: pg.Pool, id: string, opts: { kind?: string; userMap?: Record<string, string> } = {}) {
  if (opts.kind === 'tautulli') {
    const saved = await getSetting<{ plan: TautulliPlan; serverId: string }>(db, `import-tautulli:${id}`);
    if (!saved) return;
    const started = Date.now();
    const r = await applyTautulli(db, saved.plan, saved.serverId, opts.userMap);
    await db.query(`delete from setting where key = $1`, [`import-tautulli:${id}`]);
    await logActivity(db, {
      kind: 'plays-imported',
      message: `Imported ${r.imported.toLocaleString()} plays from Tautulli${r.skipped ? ` (${r.skipped} duplicates skipped)` : ''} (${Math.round((Date.now() - started) / 1000)}s)`,
      data: r,
    });
    return;
  }
  const plan = await getSetting<ImportPlan>(db, `import:${id}`);
  if (!plan) return;
  const started = Date.now();
  const r = await applyPlan(db, plan);
  await db.query(`delete from setting where key = any ($1)`, [[`import:${id}`, `import-src:${id}`]]);
  const parts = [
    r.works.created && `${r.works.created} titles added`, r.works.matched && `${r.works.matched} already in MUSE`, r.files && `${r.files} files`,
    r.indexers && `${r.indexers} indexers`, r.downloadClients && `${r.downloadClients} download clients`, r.users && `${r.users} users`, r.requests && `${r.requests} requests`, r.issues && `${r.issues} issues`,
  ].filter(Boolean);
  await logActivity(db, { kind: 'import', message: `Imported from ${plan.source.app}: ${parts.join(', ') || 'nothing new'} (${Math.round((Date.now() - started) / 1000)}s)`, data: r });
}
