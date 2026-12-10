// Dual-Version 4K + 1080p Companion Automation ("Kill the Second Radarr/Sonarr"):
// Uses live Plex/Jellyfin transcode analytics + work.metadata->'versions' to automatically maintain
// a 1080p Direct-Play companion alongside 4K HDR/Remux titles when remote transcodes happen or by tag,
// and optionally prunes idle 1080p companions after N days without remote plays (respecting H&R protection).
import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { recycle, refreshHook, versionsOf } from './acquire.ts';
import { can } from './auth.ts';
import { enqueue, getSetting, logActivity, publish, setSetting } from './jobs.ts';
import { hitAndRunProtectedWorkIds } from './seeding.ts';

export type Companion4kConfig = {
  enabled: boolean;
  companionTargetId: string | null;
  autoTag: string;
  transcodeThreshold: number;
  pruneIdleDays: number;
};

export const DEFAULT_COMPANION_4K_CONFIG: Companion4kConfig = {
  enabled: false,
  companionTargetId: null,
  autoTag: '4k-dual',
  transcodeThreshold: 2,
  pruneIdleDays: 0,
};

export async function getCompanion4kConfig(db: pg.Pool): Promise<Companion4kConfig> {
  const saved = (await getSetting<Partial<Companion4kConfig>>(db, 'companion4k.config')) ?? {};
  return {
    ...DEFAULT_COMPANION_4K_CONFIG,
    ...saved,
    autoTag: (saved.autoTag ?? DEFAULT_COMPANION_4K_CONFIG.autoTag).trim().toLowerCase(),
  };
}

/** Resolves the configured 1080p companion Quality Target, or picks the best matching 1080p video target if unset. */
async function resolveCompanionTargetId(db: pg.Pool, cfg: Companion4kConfig): Promise<string | null> {
  if (cfg.companionTargetId) {
    const { rows: [t] } = await db.query<{ id: string }>(`select id from quality_target where id = $1`, [cfg.companionTargetId]);
    if (t) return t.id;
  }
  const { rows: [t] } = await db.query<{ id: string }>(
    `select id from quality_target
     where coalesce(config->>'kind', 'video') = 'video'
       and (name ilike '%1080p%' or config->'resolutions'->>'2160p' = 'never')
     order by is_default desc, created_at asc limit 1`,
  );
  return t?.id ?? null;
}

async function addVersionToWork(db: pg.Pool, workId: string, targetId: string, reason: string, triggerSearch = true): Promise<boolean> {
  const cur = await versionsOf(db, workId);
  if (cur.includes(targetId)) {
    await db.query(
      `insert into companion_4k_state (work_id, companion_target_id, reason) values ($1, $2, $3) on conflict (work_id) do nothing`,
      [workId, targetId, reason],
    );
    return false;
  }
  const next = [...cur, targetId];
  await db.query(
    `update work set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{versions}', $2::jsonb, true) where id = $1`,
    [workId, JSON.stringify(next)],
  );
  await db.query(
    `insert into companion_4k_state (work_id, companion_target_id, reason, added_at)
     values ($1, $2, $3, now())
     on conflict (work_id) do update set companion_target_id = excluded.companion_target_id, reason = excluded.reason`,
    [workId, targetId, reason],
  );
  if (triggerSearch) {
    await enqueue(db, 'search-work', { workId, version: targetId }, { dedupeKey: `search-work:${workId}:v:${targetId}`, priority: -4 });
  }
  return true;
}

async function pruneCompanionFromWork(
  db: pg.Pool,
  workId: string,
  targetId: string,
  opts: { fetch?: typeof fetch } = {},
): Promise<{ removedFiles: number; recycledBytes: number; skippedProtected?: boolean }> {
  const hnr = await hitAndRunProtectedWorkIds(db, [workId], opts.fetch);
  if (hnr.has(workId)) return { removedFiles: 0, recycledBytes: 0, skippedProtected: true };

  const { rows: files } = await db.query<{ id: string; path: string; size: string; root: string | null }>(
    `select f.id, f.path, f.size::text, r.path as root
     from file f join work w on w.id = f.work_id left join root_folder r on r.id = w.root_folder_id
     where f.work_id = $1 and f.facts->>'version' = $2`,
    [workId, targetId],
  );

  let removedFiles = 0;
  let recycledBytes = 0;
  const touchedDirs = new Set<string>();
  for (const file of files) {
    try {
      await recycle(db, file.path, file.root);
    } catch {
      continue;
    }
    const stillThere = await lstat(file.path).then(() => true, () => false);
    if (stillThere) continue;
    await db.query(`delete from file where id = $1`, [file.id]);
    removedFiles++;
    recycledBytes += Number(file.size);
    touchedDirs.add(dirname(file.path));
  }

  const cur = await versionsOf(db, workId);
  const next = cur.filter((v) => v !== targetId);
  await db.query(
    `update work set metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{versions}', $2::jsonb, true) where id = $1`,
    [workId, JSON.stringify(next)],
  );
  await db.query(`delete from companion_4k_state where work_id = $1`, [workId]);
  if (touchedDirs.size) await refreshHook.refresh?.(db, [...touchedDirs]).catch(() => undefined);
  return { removedFiles, recycledBytes };
}

export async function getCompanion4kOverview(db: pg.Pool) {
  const cfg = await getCompanion4kConfig(db);
  const resolvedTargetId = await resolveCompanionTargetId(db, cfg);

  const [worksRes, targetsRes] = await Promise.all([
    db.query<{
      workId: string;
      title: string;
      year: number | null;
      kind: string;
      tags: string[];
      versions: string[];
      sizeBytes: string;
      hasCompanionFile: boolean;
      companionBytes: string;
      remoteTranscodes: number;
      lastRemotePlay: Date | null;
      managedReason: string | null;
      managedAddedAt: Date | null;
    }>(
      `select w.id as "workId", w.title, w.year, w.kind,
              coalesce(w.tags, '{}') as tags,
              array(select jsonb_array_elements_text(coalesce(w.metadata->'versions', '[]'))) as versions,
              coalesce(sum(f.size) filter (where f.facts->>'resolution' = '2160p' or f.facts->>'source' = 'remux'), 0)::text as "sizeBytes",
              bool_or(f.facts ? 'version' and coalesce(f.facts->>'version', '') <> '') as "hasCompanionFile",
              coalesce(sum(f.size) filter (where f.facts ? 'version' and coalesce(f.facts->>'version', '') <> ''), 0)::text as "companionBytes",
              coalesce(p.remote_transcodes, 0)::int as "remoteTranscodes",
              p.last_remote_play as "lastRemotePlay",
              cs.reason as "managedReason",
              cs.added_at as "managedAddedAt"
       from work w
       join file f on f.work_id = w.id
       left join companion_4k_state cs on cs.work_id = w.id
       left join (
         select work_id,
                count(*) filter (where decision = 'transcode' and coalesce(stream->>'location', '') = 'wan' and stopped_at >= now() - interval '90 days')::int as remote_transcodes,
                max(stopped_at) filter (where coalesce(stream->>'location', '') = 'wan') as last_remote_play
         from play_history
         group by work_id
       ) p on p.work_id = w.id
       where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
       group by w.id, p.remote_transcodes, p.last_remote_play, cs.reason, cs.added_at
       having bool_or(f.facts->>'resolution' = '2160p' or f.facts->>'source' = 'remux')
       order by coalesce(p.remote_transcodes, 0) desc, sum(f.size) desc
       limit 80`,
    ),
    db.query<{ id: string; name: string }>(`select id, name from quality_target where coalesce(config->>'kind', 'video') = 'video' order by name`),
  ]);

  const items = worksRes.rows.map((r) => {
    const hasVersion = resolvedTargetId ? r.versions.includes(resolvedTargetId) : r.versions.length > 0;
    const matchesTag = Boolean(cfg.autoTag && r.tags.some((t) => t.toLowerCase() === cfg.autoTag));
    return {
      workId: r.workId,
      title: r.title,
      year: r.year,
      kind: r.kind,
      tags: r.tags,
      sizeBytes: Number(r.sizeBytes),
      hasCompanionVersion: hasVersion,
      hasCompanionFile: r.hasCompanionFile,
      companionBytes: Number(r.companionBytes),
      remoteTranscodes: r.remoteTranscodes,
      lastRemotePlay: r.lastRemotePlay ? r.lastRemotePlay.toISOString() : null,
      managedReason: r.managedReason,
      managedAddedAt: r.managedAddedAt ? r.managedAddedAt.toISOString() : null,
      eligibleForAuto: matchesTag || (cfg.transcodeThreshold > 0 && r.remoteTranscodes >= cfg.transcodeThreshold),
    };
  });

  const hotspots = items.filter((i) => !i.hasCompanionVersion);
  const managedCompanions = items.filter((i) => i.hasCompanionVersion || i.hasCompanionFile);

  return {
    config: cfg,
    resolvedTargetId,
    videoTargets: targetsRes.rows,
    summary: {
      total4kWorks: items.length,
      withCompanion: managedCompanions.length,
      remoteTranscodeHotspots: hotspots.filter((h) => h.remoteTranscodes > 0).length,
      autoManagedCount: items.filter((i) => Boolean(i.managedReason)).length,
    },
    hotspots,
    managedCompanions,
  };
}

export async function syncCompanion4k(db: pg.Pool, opts: { dryRun?: boolean; force?: boolean; fetch?: typeof fetch } = {}) {
  const cfg = await getCompanion4kConfig(db);
  if (!opts.force && !cfg.enabled) {
    return { ran: false, dryRun: Boolean(opts.dryRun), added: [] as { workId: string; title: string; reason: string }[], pruned: [] as { workId: string; title: string; recycledBytes: number }[] };
  }
  const targetId = await resolveCompanionTargetId(db, cfg);
  if (!targetId) {
    return { ran: false, dryRun: Boolean(opts.dryRun), error: 'No 1080p video Quality Target configured', added: [], pruned: [] };
  }

  const overview = await getCompanion4kOverview(db);
  const added: { workId: string; title: string; reason: string }[] = [];
  const pruned: { workId: string; title: string; recycledBytes: number }[] = [];

  for (const h of overview.hotspots) {
    if (!h.eligibleForAuto) continue;
    const byTag = Boolean(cfg.autoTag && h.tags.some((t) => t.toLowerCase() === cfg.autoTag));
    const reason = byTag
      ? `Tagged "${cfg.autoTag}"`
      : `${h.remoteTranscodes} remote 4K transcode(s) in last 90d`;
    if (!opts.dryRun) {
      await addVersionToWork(db, h.workId, targetId, reason, true);
    }
    added.push({ workId: h.workId, title: h.title, reason });
  }

  if (cfg.pruneIdleDays > 0) {
    const cutoffMs = Date.now() - cfg.pruneIdleDays * 86_400_000;
    for (const m of overview.managedCompanions) {
      if (!m.managedReason || !m.managedAddedAt) continue;
      // Never auto-prune works explicitly pinned by autoTag.
      if (cfg.autoTag && m.tags.some((t) => t.toLowerCase() === cfg.autoTag)) continue;
      const addedMs = new Date(m.managedAddedAt).getTime();
      const lastPlayMs = m.lastRemotePlay ? new Date(m.lastRemotePlay).getTime() : 0;
      if (addedMs > cutoffMs || lastPlayMs > cutoffMs) continue;
      if (!opts.dryRun) {
        const res = await pruneCompanionFromWork(db, m.workId, targetId, { fetch: opts.fetch });
        if (res.skippedProtected) continue;
        pruned.push({ workId: m.workId, title: m.title, recycledBytes: res.recycledBytes });
      } else {
        pruned.push({ workId: m.workId, title: m.title, recycledBytes: m.companionBytes });
      }
    }
  }

  if (!opts.dryRun && (added.length || pruned.length)) {
    await logActivity(db, {
      kind: 'companion-4k',
      message: `4K Companion sync: enabled ${added.length} 1080p companion(s), pruned ${pruned.length} idle copy/copies`,
    });
    publish('activity', { kind: 'companion-4k', added: added.length, pruned: pruned.length });
  }

  return { ran: true, dryRun: Boolean(opts.dryRun), added, pruned };
}

export function companion4kRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: typeof fetch }) {
  const workParam = { type: 'object', properties: { workId: { type: 'string', format: 'uuid' } } } as const;

  app.get('/api/companion-4k/overview', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage 4K companions' });
    return getCompanion4kOverview(db);
  });

  app.put<{ Body: Partial<Companion4kConfig> }>('/api/companion-4k/config', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          companionTargetId: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] },
          autoTag: { type: 'string', maxLength: 60 },
          transcodeThreshold: { type: 'integer', minimum: 0, maximum: 50 },
          pruneIdleDays: { type: 'integer', minimum: 0, maximum: 365 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can configure 4K companions' });
    const cur = await getCompanion4kConfig(db);
    const next: Companion4kConfig = {
      ...cur,
      ...req.body,
      autoTag: (req.body.autoTag ?? cur.autoTag).trim().toLowerCase(),
    };
    await setSetting(db, 'companion4k.config', next);
    return next;
  });

  app.post<{ Params: { workId: string }; Body?: { targetId?: string; search?: boolean } }>('/api/companion-4k/works/:workId/enable', {
    schema: {
      params: workParam,
      body: {
        type: 'object',
        additionalProperties: false,
        properties: { targetId: { type: 'string', format: 'uuid' }, search: { type: 'boolean' } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can add 1080p companions' });
    const { rows: [w] } = await db.query<{ id: string; title: string; kind: string }>(`select id, title, kind from work where id = $1`, [req.params.workId]);
    if (!w) return reply.code(404).send({ error: 'Work not found' });
    if (w.kind !== 'movie' && w.kind !== 'series') return reply.code(400).send({ error: '1080p companions apply to movies and TV shows only' });

    const cfg = await getCompanion4kConfig(db);
    const targetId = req.body?.targetId ?? (await resolveCompanionTargetId(db, cfg));
    if (!targetId) return reply.code(400).send({ error: 'Select a 1080p Quality Target first' });

    const added = await addVersionToWork(db, w.id, targetId, 'Enabled manually from 4K Companion Manager', req.body?.search !== false);
    await logActivity(db, { kind: 'companion-4k', workId: w.id, message: `Enabled 1080p Direct-Play companion for ${w.title}` });
    publish('activity', { kind: 'companion-4k', workId: w.id });
    return { ok: true, workId: w.id, targetId, added, queuedSearch: req.body?.search !== false };
  });

  app.post<{ Params: { workId: string }; Body?: { targetId?: string } }>('/api/companion-4k/works/:workId/prune', {
    schema: {
      params: workParam,
      body: { type: 'object', additionalProperties: false, properties: { targetId: { type: 'string', format: 'uuid' } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can prune 1080p companions' });
    const { rows: [w] } = await db.query<{ id: string; title: string }>(`select id, title from work where id = $1`, [req.params.workId]);
    if (!w) return reply.code(404).send({ error: 'Work not found' });

    const cfg = await getCompanion4kConfig(db);
    const { rows: [cs] } = await db.query<{ companion_target_id: string | null }>(`select companion_target_id from companion_4k_state where work_id = $1`, [w.id]);
    const targetId = req.body?.targetId ?? cs?.companion_target_id ?? (await resolveCompanionTargetId(db, cfg));
    if (!targetId) return reply.code(400).send({ error: 'No companion target identified for this work' });

    const res = await pruneCompanionFromWork(db, w.id, targetId, { fetch: f });
    if (res.skippedProtected) return reply.code(409).send({ error: 'Protected by active Hit-and-Run torrent seeding' });
    await logActivity(db, { kind: 'companion-4k', workId: w.id, message: `Pruned 1080p companion copy for ${w.title} (${res.removedFiles} file(s))` });
    publish('activity', { kind: 'companion-4k', workId: w.id });
    return { ok: true, workId: w.id, ...res };
  });

  app.post<{ Body?: { dryRun?: boolean } }>('/api/companion-4k/sync', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { dryRun: { type: 'boolean' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can sync 4K companions' });
    return syncCompanion4k(db, { dryRun: Boolean(req.body?.dryRun), force: true, fetch: f });
  });
}
