import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fillMaskedSecrets, readLidarr, readRadarr, readSeerr, readSonarr, summarize, type ImportPlan, type PlanClient, type Row } from '@muse/importers';
import type { Fetch } from '@muse/metadata';
import { parse } from '@muse/parser';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { enqueue, getSetting, logActivity, raise, setSetting } from './jobs.ts';
import { upsertWork, workForAliases } from './library.ts';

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

const IMPL: Record<string, string> = { Torznab: 'torznab', Newznab: 'newznab', QBittorrent: 'qbittorrent', Transmission: 'transmission', Deluge: 'deluge', RTorrent: 'rtorrent', Sabnzbd: 'sabnzbd', Nzbget: 'nzbget' };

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

/** Applies an import plan. Idempotent: re-running matches existing works by alias and skips integrations already present by name. */
export async function applyPlan(db: pg.Pool, plan: ImportPlan): Promise<ApplyResult> {
  const result: ApplyResult = { works: { created: 0, matched: 0 }, files: 0, indexers: 0, downloadClients: 0, users: 0, requests: 0, issues: 0, watchlist: 0 };
  const kind = plan.source.app === 'radarr' ? 'movie' : plan.source.app === 'lidarr' ? 'music' : 'series';

  const roots = new Map<string, string>();
  for (const r of plan.rootFolders) {
    const path = r.path.replace(/\/+$/, '');
    const { rows: [row] } = await db.query(`insert into root_folder (path, kind) values ($1, $2) on conflict (path) do update set path = excluded.path returning id`, [path, kind]);
    roots.set(path, row.id);
  }
  const rootFor = (p?: string) => [...roots].find(([r]) => p && (p === r || p.startsWith(`${r}/`)))?.[1] ?? null;
  const targets = (await importHooks.qualityProfiles?.(db, plan)) ?? new Map<number, string>();

  const sharedFolders: string[] = [];
  for (const w of plan.works) {
    const parentId = w.parent ? await workForAliases(db, [w.parent]) : undefined;
    let path = w.kind === 'album' ? null : w.path?.replace(/\/+$/, '') ?? null;
    // The old app let two titles share one folder (usually a duplicate entry). MUSE keeps one title per folder: the
    // later one comes in without a folder instead of stopping the whole import.
    if (path) {
      const holder = (await db.query<{ id: string }>(`select id from work where path = $1`, [path])).rows[0]?.id;
      if (holder && holder !== (await workForAliases(db, w.aliases))) {
        sharedFolders.push(`${w.title}${w.year ? ` (${w.year})` : ''}: ${path}`);
        path = null;
      }
    }
    const { id, created } = await upsertWork(db, { kind: w.kind, title: w.title, year: w.year, aliases: w.aliases, path, rootFolderId: rootFor(path ?? undefined), monitored: w.monitored, addedAt: w.addedAt });
    created ? result.works.created++ : result.works.matched++;
    const seasons = Object.fromEntries((w.units ?? []).filter((u) => u.episode === undefined).map((u) => [u.season, u.monitored]));
    await db.query(
      `update work set metadata = metadata || $2::jsonb, target_id = coalesce(target_id, $3) where id = $1`,
      [id, { importedMonitoring: seasons, ...(parentId ? { parentWorkId: parentId, artistName: (await db.query<{ title: string }>(`select title from work where id = $1`, [parentId])).rows[0]?.title } : {}) }, (w.qualityProfileSourceId !== undefined && targets.get(w.qualityProfileSourceId)) || null],
    );
    const files = w.files ?? [];
    if (files.length) {
      await db.query(
        `insert into file (work_id, path, size, release_title, facts, imported_at)
         select $1, p, s, r, f::jsonb, coalesce(d, now()) from unnest($2::text[], $3::bigint[], $4::text[], $5::text[], $6::timestamptz[]) as t(p, s, r, f, d) on conflict (path) do nothing`,
        [id, files.map((f) => f.path), files.map((f) => f.size), files.map((f) => f.sceneName ?? basename(f.path)),
          files.map((f) => JSON.stringify({ ...parse(f.sceneName || basename(f.path).replace(/\.[^.]+$/, '')), ...(f.releaseGroup ? { releaseGroup: f.releaseGroup } : {}) })),
          // The old app's date for the file, so stats show the library growing rather than one jump on import day. Unreadable or zero dates fall back to now.
          files.map((f) => (f.addedAt && Date.parse(f.addedAt) > 0 ? new Date(f.addedAt) : null))],
      );
      result.files += files.length;
    }
    if (w.kind === 'movie' || w.kind === 'series') await enqueue(db, 'refresh-metadata', { workId: id }, { dedupeKey: `refresh-metadata:${id}` });
  }

  if (sharedFolders.length) {
    plan.warnings.push(...sharedFolders.map((s) => `Shares a folder with another title, imported without one: ${s}`));
    await raise(db, { kind: 'shared-folder', tone: 'info', title: `${sharedFolders.length} title${sharedFolders.length === 1 ? '' : 's'} from ${plan.source.app} shared a folder with another title`, detail: `They were added without a folder; set one, or remove the duplicate. ${sharedFolders.slice(0, 20).join('; ')}${sharedFolders.length > 20 ? '; …' : ''}`, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `shared-folder:${plan.source.app}` });
  }

  for (const [table, items] of [['indexer', plan.indexers], ['download_client', plan.downloadClients]] as const) {
    for (const p of items) {
      const implementation = IMPL[p.implementation];
      if (!implementation) {
        plan.warnings.push(`${p.name} uses ${p.implementation}, which MUSE doesn’t support yet. Add it by hand or through Prowlarr.`);
        continue;
      }
      const exists = await db.query(`select 1 from ${table} where name = $1`, [p.name]);
      if (exists.rowCount) continue;
      const settings = integrationSettings(p);
      const masked = Object.values(p.settings).some((v) => v && typeof v === 'object' && 'masked' in v);
      await db.query(`insert into ${table} (name, implementation, settings, enabled${table === 'indexer' ? ', priority' : ''}) values ($1, $2, $3, $4${table === 'indexer' ? ', $5' : ''})`,
        table === 'indexer' ? [p.name, implementation, settings, p.enabled && !masked, p.priority ?? 25] : [p.name, implementation, settings, p.enabled && !masked]);
      if (masked) await raise(db, { kind: 'masked-secret', title: `Re-enter the password or API key for ${p.name}`, detail: `${plan.source.app} doesn’t share secrets over its API, so ${p.name} was imported switched off.`, actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings' } }, { label: 'Dismiss', action: 'dismiss' }], dedupeKey: `masked:${table}:${p.name}` });
      result[table === 'indexer' ? 'indexers' : 'downloadClients']++;
    }
  }

  const users = new Map<number, string>();
  for (const u of plan.users) {
    const username = u.username || u.plexUsername || u.email || u.displayName;
    const { rows: [row] } = await db.query(
      `insert into app_user (username, email, plex_id, jellyfin_id, roles) values ($1, $2, $3, $4, $5)
       on conflict (username) do update set email = coalesce(app_user.email, excluded.email) returning id`,
      [username, u.email ?? null, u.plexId ? String(u.plexId) : null, u.jellyfinUserId ?? null, u.roles],
    );
    users.set(u.sourceId, row.id);
    result.users++;
  }
  for (const r of plan.requests) {
    // The title is a placeholder until refresh-metadata fills in the real one from TMDB.
    // A pending or declined request isn't in the library yet.
    const { id } = await upsertWork(db, { kind: r.kind, title: 'Untitled', aliases: r.aliases, addedAt: r.createdAt ?? null, inLibrary: r.status === 'approved' || r.status === 'available' || r.status === 'failed' });
    await enqueue(db, 'refresh-metadata', { workId: id }, { dedupeKey: `refresh-metadata:${id}` });
    await db.query(
      `insert into request (work_id, user_id, status, seasons, is_4k, created_at) select $1, $2, $3, $4, $5, coalesce($6::timestamptz, now())
       where not exists (select 1 from request where work_id = $1 and user_id is not distinct from $2 and is_4k = $5)`,
      [id, r.requestedBy !== undefined ? users.get(r.requestedBy) ?? null : null, r.status === 'failed' ? 'approved' : r.status, r.seasons ?? [], r.is4k, r.createdAt ?? null],
    );
    result.requests++;
  }
  for (const i of plan.issues) {
    const workId = await workForAliases(db, i.aliases);
    if (!workId) continue;
    const { rows: [row] } = await db.query(
      `insert into issue (work_id, user_id, kind, message, status, created_at) values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now())) returning id`,
      [workId, i.createdBy !== undefined ? users.get(i.createdBy) ?? null : null, i.type, i.comments[0]?.message ?? 'Imported issue', i.status, i.createdAt ?? null],
    );
    for (const c of i.comments.slice(1)) await db.query(`insert into issue_comment (issue_id, user_id, message) values ($1, $2, $3)`, [row.id, c.user !== undefined ? users.get(c.user) ?? null : null, c.message]);
    result.issues++;
  }
  // Seerr watchlists become MUSE watchlists (Plex sync then carries them to Plex for linked people).
  for (const w of plan.watchlist ?? []) {
    const userId = users.get(w.user);
    const tmdb = w.aliases.find((a) => a.provider === 'tmdb');
    if (!userId || !tmdb) continue;
    const { rowCount } = await db.query(
      `insert into watchlist_item (user_id, type, tmdb_id, title, source) values ($1, $2, $3, $4, 'seerr') on conflict do nothing`,
      [userId, w.kind === 'movie' ? 'movie' : 'tv', Number(tmdb.value), w.title ?? 'Untitled'],
    );
    result.watchlist += rowCount ?? 0;
  }
  return result;
}

type PreviewBody = { app: 'sonarr' | 'radarr' | 'lidarr' | 'seerr'; url?: string; apiKey?: string; configDir?: string; databaseUrl?: string };

export function importRoutes(app: FastifyInstance, { db, fetch: fetchImpl }: { db: pg.Pool; fetch?: Fetch }) {
  /** Dry run: reads the old app and shows what would happen, without changing anything. */
  app.post<{ Body: PreviewBody }>('/api/import/preview', {
    schema: { body: { type: 'object', required: ['app'], additionalProperties: false, properties: { app: { enum: ['sonarr', 'radarr', 'lidarr', 'seerr'] }, url: { type: 'string', pattern: '^https?://' }, apiKey: { type: 'string' }, configDir: { type: 'string' }, databaseUrl: { type: 'string' } } } },
  }, async (req, reply) => {
    const b = req.body;
    let plan: ImportPlan;
    try {
      plan = await readSource(b, fetchImpl);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const id = randomUUID();
    await setSetting(db, `import:${id}`, plan);
    await setSetting(db, `import-src:${id}`, b);
    // How many titles MUSE already has: these are matched, not duplicated.
    const existing = await countKnown(db, plan);
    const summary = summarize(plan);
    return { id, ...summary, existing, unsupported: [...plan.indexers, ...plan.downloadClients].filter((p) => !IMPL[p.implementation]).map((p) => `${p.name} (${p.implementation})`) };
  });

  /** Fills secrets the API masked, from rows of the old app's database (Indexers / DownloadClients tables). */
  app.get('/api/import/sync', async () => ((await getSetting<SyncSource[]>(db, 'import.sync')) ?? []).map((x) => ({ id: x.id, app: x.app, from: x.url ?? x.configDir, lastSyncAt: x.lastSyncAt, lastError: x.lastError })));
  app.delete<{ Params: { id: string } }>('/api/import/sync/:id', async (req, reply) => {
    await setSetting(db, 'import.sync', ((await getSetting<SyncSource[]>(db, 'import.sync')) ?? []).filter((x) => x.id !== req.params.id));
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string }; Body: { indexers?: Row[]; downloadClients?: Row[] } }>('/api/import/:id/secrets', async (req, reply) => {
    const plan = await getSetting<ImportPlan>(db, `import:${req.params.id}`);
    if (!plan) return reply.code(404).send({ error: 'That preview has expired. Run it again.' });
    const filled = fillMaskedSecrets(plan, req.body as Parameters<typeof fillMaskedSecrets>[1]);
    await setSetting(db, `import:${req.params.id}`, filled);
    return summarize(filled);
  });

  app.post<{ Params: { id: string }; Body: { keepSyncing?: boolean } | undefined }>('/api/import/:id/apply', async (req, reply) => {
    if (!(await getSetting(db, `import:${req.params.id}`))) return reply.code(404).send({ error: 'That preview has expired. Run it again.' });
    const src = await getSetting<PreviewBody>(db, `import-src:${req.params.id}`);
    if (req.body?.keepSyncing && src) {
      const list = (await getSetting<SyncSource[]>(db, 'import.sync')) ?? [];
      const label = src.url ?? src.configDir ?? src.app;
      await setSetting(db, 'import.sync', [...list.filter((x) => !(x.app === src.app && (x.url ?? x.configDir) === label)), { ...src, id: randomUUID(), lastSyncAt: null, lastError: null }]);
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
  if (b.app === 'seerr') {
    if (!b.configDir) throw new Error('Give the folder that holds Seerr’s settings.json');
    return readSeerrConfig(b.configDir, b.databaseUrl);
  }
  if (!b.url || !b.apiKey) throw new Error('Give the address and API key (Settings → General in the old app)');
  const read = { sonarr: readSonarr, radarr: readRadarr, lidarr: readLidarr }[b.app];
  return read({ url: b.url, apiKey: b.apiKey, fetch: fetchImpl } as Parameters<typeof readSonarr>[0]);
  // ponytail: no per-episode fetch: applyPlan keeps season monitoring only, and a 4M-episode plan won't fit in one setting.
}

/** Side-by-side mode: re-read each old app (read-only) and bring over anything new, until the user stops it. */
export async function syncImportSources(db: pg.Pool, fetchImpl?: Fetch) {
  const list = (await getSetting<SyncSource[]>(db, 'import.sync')) ?? [];
  for (const src of list) {
    try {
      const r = await applyPlan(db, await readSource(src, fetchImpl));
      src.lastError = null;
      if (r.works.created || r.files) await logActivity(db, { kind: 'import', message: `Synced from ${src.app}: ${r.works.created} new titles, ${r.files} files` });
    } catch (err) {
      src.lastError = (err as Error).message.slice(0, 200);
    }
    src.lastSyncAt = new Date().toISOString();
  }
  await setSetting(db, 'import.sync', list);
}

export async function runImportJob(db: pg.Pool, id: string) {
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
