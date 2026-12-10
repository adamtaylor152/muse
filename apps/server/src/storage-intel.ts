// Storage Intelligence & Disk Runway Planner:
// Per-root capacity gauges (statfs), growth-velocity runway forecasts from library_snapshot,
// space hogs, unwatched 4K remuxes, extra versions, orphan files on disk, and safe H&R-aware space reclamation.
import { lstat, readdir, realpath, stat, statfs } from 'node:fs/promises';
import { basename, dirname, join, resolve as resolvePath, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { AUDIO, recycle, refreshHook, VIDEO } from './acquire.ts';
import { can } from './auth.ts';
import { logActivity } from './jobs.ts';
import { isSystemJunkDir } from './library-import.ts';
import { getRetentionConfig, recycleWork } from './retention.ts';
import { hitAndRunProtectedWorkIds } from './seeding.ts';

export type RootStorageInfo = {
  id: string;
  path: string;
  kind: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPct: number;
  trackedBytes: number;
  fileCount: number;
  accessible: boolean;
};

export type RunwayForecast = {
  bytesPerDay: number;
  daysTo95Pct: number | null;
  daysToFull: number | null;
  sampleDays: number;
};

/** Computes storage growth velocity (bytes/day) and days-to-threshold from historical library snapshots. */
export function computeRunwayForecast(
  snapshots: { at: Date; bytes: number }[],
  totalBytes: number,
  freeBytes: number,
): RunwayForecast {
  if (snapshots.length < 2 || totalBytes <= 0) {
    return { bytesPerDay: 0, daysTo95Pct: null, daysToFull: null, sampleDays: snapshots.length };
  }
  const sorted = [...snapshots].sort((a, b) => a.at.getTime() - b.at.getTime());
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const spanDays = Math.max(1 / 24, (last.at.getTime() - first.at.getTime()) / 86_400_000);
  const deltaBytes = Math.max(0, last.bytes - first.bytes);
  const bytesPerDay = Math.round(deltaBytes / spanDays);
  if (bytesPerDay <= 0) {
    return { bytesPerDay: 0, daysTo95Pct: null, daysToFull: null, sampleDays: Math.max(1, Math.round(spanDays)) };
  }
  const bytesUntil95 = Math.max(0, freeBytes - totalBytes * 0.05);
  return {
    bytesPerDay,
    daysTo95Pct: Math.floor(bytesUntil95 / bytesPerDay),
    daysToFull: Math.floor(Math.max(0, freeBytes) / bytesPerDay),
    sampleDays: Math.max(1, Math.round(spanDays)),
  };
}

/** Finds media files sitting inside root folders that are not tracked in the `file` table. */
async function findOrphanFiles(
  roots: { id: string; path: string; kind: string }[],
  trackedPaths: Set<string>,
  maxFiles = 100,
): Promise<{ items: { path: string; rootId: string; rootPath: string; size: number; modifiedAt: string }[]; truncated: boolean }> {
  const orphans: { path: string; rootId: string; rootPath: string; size: number; modifiedAt: string }[] = [];
  let truncated = false;

  const walk = async (dir: string, rootId: string, rootPath: string, mediaRe: RegExp, depth: number) => {
    if (depth > 4 || truncated) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (truncated) break;
      if (e.name.startsWith('.') || isSystemJunkDir(e.name) || e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full, rootId, rootPath, mediaRe, depth + 1);
      } else if (e.isFile() && mediaRe.test(e.name)) {
        const resolved = resolvePath(full);
        if (trackedPaths.has(resolved)) continue;
        const st = await lstat(resolved).catch(() => null);
        if (!st || !st.isFile() || st.isSymbolicLink()) continue;
        if (orphans.length >= maxFiles) {
          truncated = true;
          break;
        }
        orphans.push({ path: resolved, rootId, rootPath, size: st.size, modifiedAt: st.mtime.toISOString() });
      }
    }
  };

  for (const r of roots) {
    if (truncated) break;
    const mediaRe = r.kind === 'music' ? AUDIO : VIDEO;
    await walk(resolvePath(r.path), r.id, resolvePath(r.path), mediaRe, 0);
  }
  orphans.sort((a, b) => b.size - a.size);
  return { items: orphans, truncated };
}

export async function getStorageOverview(db: pg.Pool, opts: { includeOrphans?: boolean } = {}) {
  const [rootsRes, perRootBytesRes, snapshotsRes, hogsRes, unwatched4kRes, extraVersionsRes, allFilesRes] = await Promise.all([
    db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder order by kind, path`),
    db.query<{ root_folder_id: string | null; bytes: string; files: number }>(
      `select w.root_folder_id, coalesce(sum(f.size), 0)::text as bytes, count(f.id)::int as files
       from file f join work w on w.id = f.work_id group by w.root_folder_id`,
    ),
    db.query<{ at: string | Date; total_bytes: string }>(
      `select day::text as at, bytes::text as total_bytes from library_snapshot where day >= current_date - 90 order by day asc`,
    ).catch(() => ({ rows: [] as { at: string | Date; total_bytes: string }[] })),
    db.query<{
      workId: string; title: string; year: number | null; kind: string; totalBytes: string; fileCount: number;
      lastWatched: Date | null; addedAt: Date | null; tags: string[];
    }>(
      `select w.id as "workId", w.title, w.year, w.kind,
              coalesce(sum(f.size), 0)::text as "totalBytes", count(f.id)::int as "fileCount",
              p.last_watched as "lastWatched", w.added_at as "addedAt", coalesce(w.tags, '{}') as tags
       from work w
       join file f on f.work_id = w.id
       left join (
         select work_id, max(stopped_at) as last_watched
         from play_history
         where complete
         group by work_id
       ) p on p.work_id = w.id
       where w.added_at is not null and w.status = 'active'
       group by w.id, p.last_watched
       order by sum(f.size) desc
       limit 25`,
    ),
    db.query<{
      workId: string; title: string; year: number | null; kind: string; bytes: string; addedAt: Date; tags: string[];
    }>(
      `select w.id as "workId", w.title, w.year, w.kind, coalesce(sum(f.size), 0)::text as bytes, w.added_at as "addedAt", coalesce(w.tags, '{}') as tags
       from work w
       join file f on f.work_id = w.id
       where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
         and (f.facts->>'resolution' = '2160p' or f.facts->>'source' = 'remux')
         and not exists (select 1 from play_history p where p.work_id = w.id and p.complete)
         and not exists (select 1 from retention_item ri where ri.work_id = w.id and ri.status = 'kept')
       group by w.id
       order by sum(f.size) desc
       limit 20`,
    ),
    db.query<{
      fileId: string; workId: string; title: string; path: string; size: string; version: string;
    }>(
      `select f.id as "fileId", f.work_id as "workId", w.title, f.path, f.size::text, f.facts->>'version' as version
       from file f join work w on w.id = f.work_id
       where f.facts ? 'version' and coalesce(f.facts->>'version', '') <> ''
       order by f.size desc
       limit 30`,
    ),
    opts.includeOrphans !== false
      ? db.query<{ path: string }>(`select path from file`)
      : Promise.resolve({ rows: [] as { path: string }[] }),
  ]);

  const trackedByRoot = new Map(perRootBytesRes.rows.map((r) => [r.root_folder_id ?? '', { bytes: Number(r.bytes), files: r.files }]));
  const roots: RootStorageInfo[] = [];
  let sumTotal = 0;
  let sumFree = 0;
  const seenFs = new Set<string>();

  for (const r of rootsRes.rows) {
    const tracked = trackedByRoot.get(r.id) ?? { bytes: 0, files: 0 };
    const [sf, st] = await Promise.all([
      statfs(r.path).catch(() => null),
      stat(r.path).catch(() => null),
    ]);
    if (sf) {
      const totalBytes = Number(sf.bsize) * Number(sf.blocks);
      const freeBytes = Number(sf.bsize) * Number(sf.bavail);
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      const usedPct = totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0;
      // Deduplicate identical filesystems by device ID so two roots on the same disk aren't double-counted.
      const volKey = st ? String(st.dev) : `${totalBytes}:${r.path}`;
      if (!seenFs.has(volKey)) {
        seenFs.add(volKey);
        sumTotal += totalBytes;
        sumFree += freeBytes;
      }
      roots.push({ id: r.id, path: r.path, kind: r.kind, totalBytes, freeBytes, usedBytes, usedPct, trackedBytes: tracked.bytes, fileCount: tracked.files, accessible: true });
    } else {
      roots.push({ id: r.id, path: r.path, kind: r.kind, totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPct: 0, trackedBytes: tracked.bytes, fileCount: tracked.files, accessible: false });
    }
  }

  const runway = computeRunwayForecast(
    snapshotsRes.rows.map((s) => ({
      at: s.at instanceof Date ? s.at : new Date(`${String(s.at).slice(0, 10)}T00:00:00Z`),
      bytes: Number(s.total_bytes),
    })),
    sumTotal,
    sumFree,
  );

  const orphanRes = opts.includeOrphans !== false
    ? await findOrphanFiles(rootsRes.rows, new Set(allFilesRes.rows.map((f) => resolvePath(f.path))))
    : { items: [], truncated: false };
  const orphans = orphanRes.items;

  return {
    summary: {
      totalBytes: sumTotal,
      freeBytes: sumFree,
      usedBytes: Math.max(0, sumTotal - sumFree),
      usedPct: sumTotal > 0 ? Number((((sumTotal - sumFree) / sumTotal) * 100).toFixed(1)) : 0,
      orphanBytes: orphans.reduce((s, o) => s + o.size, 0),
      unwatched4kBytes: unwatched4kRes.rows.reduce((s, x) => s + Number(x.bytes), 0),
      extraVersionsBytes: extraVersionsRes.rows.reduce((s, x) => s + Number(x.size), 0),
    },
    runway,
    roots,
    spaceHogs: hogsRes.rows.map((h) => ({
      ...h,
      totalBytes: Number(h.totalBytes),
      lastWatched: h.lastWatched ? h.lastWatched.toISOString() : null,
      addedAt: h.addedAt ? h.addedAt.toISOString() : null,
    })),
    unwatched4k: unwatched4kRes.rows.map((u) => ({
      ...u,
      bytes: Number(u.bytes),
      addedAt: u.addedAt.toISOString(),
    })),
    extraVersions: extraVersionsRes.rows.map((v) => ({ ...v, size: Number(v.size) })),
    orphans,
    orphansTruncated: orphanRes.truncated,
  };
}

export type ReclaimStrategy = 'extra-versions' | 'unwatched-4k' | 'old-unwatched' | 'orphan-files';
export type ReclaimCandidate = {
  id: string;
  strategy: ReclaimStrategy;
  workId?: string;
  fileId?: string;
  path?: string;
  title: string;
  bytes: number;
  reason: string;
};

export async function buildReclaimPlan(
  db: pg.Pool,
  opts: { strategies?: ReclaimStrategy[]; minAgeDays?: number; targetGb?: number; fetch?: typeof fetch } = {},
): Promise<{ totalReclaimableBytes: number; items: ReclaimCandidate[]; skippedProtected: number }> {
  const strategies = new Set<ReclaimStrategy>(opts.strategies?.length ? opts.strategies : ['extra-versions', 'unwatched-4k', 'orphan-files']);
  const minAgeDays = Math.max(0, opts.minAgeDays ?? 60);
  const retCfg = await getRetentionConfig(db);
  const excludeTags = new Set((retCfg.excludeTags ?? ['keep-forever']).map((t) => t.toLowerCase()));

  const candidates: ReclaimCandidate[] = [];
  let skippedProtected = 0;

  if (strategies.has('extra-versions')) {
    const { rows } = await db.query<{ fileId: string; workId: string; title: string; path: string; size: string; tags: string[] }>(
      `select f.id as "fileId", f.work_id as "workId", w.title, f.path, f.size::text, coalesce(w.tags, '{}') as tags
       from file f join work w on w.id = f.work_id
       where f.facts ? 'version' and coalesce(f.facts->>'version', '') <> ''
         and not exists (select 1 from retention_item ri where ri.work_id = w.id and ri.status = 'kept')
       order by f.size desc limit 50`,
    );
    for (const r of rows) {
      if (r.tags.some((t) => excludeTags.has(t.toLowerCase()))) { skippedProtected++; continue; }
      candidates.push({
        id: `version:${r.fileId}`,
        strategy: 'extra-versions',
        workId: r.workId,
        fileId: r.fileId,
        path: r.path,
        title: `${r.title} (extra copy)`,
        bytes: Number(r.size),
        reason: 'Secondary quality version file (primary copy remains in library)',
      });
    }
  }

  if (strategies.has('unwatched-4k') || strategies.has('old-unwatched')) {
    const only4k = strategies.has('unwatched-4k') && !strategies.has('old-unwatched');
    const { rows } = await db.query<{ workId: string; title: string; bytes: string; tags: string[]; is4k: boolean }>(
      `select w.id as "workId", w.title, coalesce(sum(f.size), 0)::text as bytes, coalesce(w.tags, '{}') as tags,
              bool_or(f.facts->>'resolution' = '2160p' or f.facts->>'source' = 'remux') as "is4k"
       from work w join file f on f.work_id = w.id
       where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
         and w.added_at <= now() - make_interval(days => $1)
         and not exists (select 1 from play_history p where p.work_id = w.id and p.complete)
         and not exists (select 1 from retention_item ri where ri.work_id = w.id and ri.status = 'kept')
       group by w.id
       order by sum(f.size) desc limit 60`,
      [minAgeDays],
    );
    for (const r of rows) {
      if (only4k && !r.is4k) continue;
      if (r.tags.some((t) => excludeTags.has(t.toLowerCase()))) { skippedProtected++; continue; }
      candidates.push({
        id: `work:${r.workId}`,
        strategy: r.is4k && strategies.has('unwatched-4k') ? 'unwatched-4k' : 'old-unwatched',
        workId: r.workId,
        title: r.title,
        bytes: Number(r.bytes),
        reason: r.is4k ? `Unwatched 4K/Remux title added >${minAgeDays}d ago` : `Unwatched title added >${minAgeDays}d ago`,
      });
    }
  }

  if (strategies.has('orphan-files')) {
    const [rootsRes, filesRes] = await Promise.all([
      db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder`),
      db.query<{ path: string }>(`select path from file`),
    ]);
    const orphans = await findOrphanFiles(rootsRes.rows, new Set(filesRes.rows.map((f) => resolvePath(f.path))), 50);
    for (const o of orphans.items) {
      candidates.push({
        id: `orphan:${o.path}`,
        strategy: 'orphan-files',
        path: o.path,
        title: basename(o.path),
        bytes: o.size,
        reason: `Untracked file inside ${o.rootPath}`,
      });
    }
  }

  // Deduplicate overlapping extra-version candidates whose whole work is already selected for reclaim.
  const wholeWorkIds = new Set(
    candidates
      .filter((c) => (c.strategy === 'unwatched-4k' || c.strategy === 'old-unwatched') && c.workId)
      .map((c) => c.workId!),
  );
  const dedupedCandidates = candidates.filter((c) => !(c.strategy === 'extra-versions' && c.workId && wholeWorkIds.has(c.workId)));

  // Enforce private tracker Hit-and-Run protection on every work candidate!
  const workIds = [...new Set(dedupedCandidates.map((c) => c.workId).filter((id): id is string => Boolean(id)))];
  const hnrProtected = await hitAndRunProtectedWorkIds(db, workIds, opts.fetch);
  const safe: ReclaimCandidate[] = [];
  for (const c of dedupedCandidates) {
    if (c.workId && hnrProtected.has(c.workId)) {
      skippedProtected++;
      continue;
    }
    safe.push(c);
  }

  safe.sort((a, b) => b.bytes - a.bytes);
  const targetBytes = opts.targetGb && opts.targetGb > 0 ? opts.targetGb * 1024 * 1024 * 1024 : 0;
  const picked: ReclaimCandidate[] = [];
  let acc = 0;
  for (const c of safe) {
    if (picked.length >= 100) break;
    picked.push(c);
    acc += c.bytes;
    if (targetBytes > 0 && acc >= targetBytes) break;
  }

  return { totalReclaimableBytes: acc, items: picked, skippedProtected };
}

export function storageIntelRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: typeof fetch }) {
  app.get<{ Querystring: { orphans?: string } }>('/api/storage/overview', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view storage intelligence' });
    return getStorageOverview(db, { includeOrphans: req.query.orphans !== '0' });
  });

  app.post<{ Body?: { strategies?: ReclaimStrategy[]; minAgeDays?: number; targetGb?: number } }>('/api/storage/reclaim/plan', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          strategies: { type: 'array', maxItems: 4, items: { enum: ['extra-versions', 'unwatched-4k', 'old-unwatched', 'orphan-files'] } },
          minAgeDays: { type: 'integer', minimum: 0, maximum: 3650 },
          targetGb: { type: 'number', minimum: 0, maximum: 100000 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can plan storage reclamation' });
    return buildReclaimPlan(db, { ...(req.body ?? {}), fetch: f });
  });

  app.post<{
    Body: { items: { strategy: ReclaimStrategy; workId?: string; fileId?: string; path?: string }[] };
  }>('/api/storage/reclaim/execute', {
    schema: {
      body: {
        type: 'object',
        required: ['items'],
        additionalProperties: false,
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            items: {
              type: 'object',
              required: ['strategy'],
              additionalProperties: false,
              properties: {
                strategy: { enum: ['extra-versions', 'unwatched-4k', 'old-unwatched', 'orphan-files'] },
                workId: { type: 'string', format: 'uuid' },
                fileId: { type: 'string', format: 'uuid' },
                path: { type: 'string', maxLength: 2000 },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can execute storage reclamation' });
    const retCfg = await getRetentionConfig(db);
    const excludeTags = new Set((retCfg.excludeTags ?? ['keep-forever']).map((t) => t.toLowerCase()));

    // Resolve work_id for every extra-versions fileId up front so H&R protection applies even when caller omits workId.
    const fileIds = [...new Set(req.body.items.filter((i) => i.strategy === 'extra-versions' && i.fileId).map((i) => i.fileId!))];
    const fileWorkIds = fileIds.length
      ? (await db.query<{ work_id: string }>(`select distinct work_id from file where id = any ($1::uuid[])`, [fileIds])).rows.map((r) => r.work_id)
      : [];
    const workIds = [...new Set([
      ...req.body.items.map((i) => i.workId).filter((id): id is string => Boolean(id)),
      ...fileWorkIds,
    ])];
    const hnrProtected = await hitAndRunProtectedWorkIds(db, workIds, f);

    const { rows: rootRows } = await db.query<{ path: string }>(`select path from root_folder`);
    const rootReals = await Promise.all(rootRows.map((r) => realpath(r.path).catch(() => resolvePath(r.path))));

    let recycledBytes = 0;
    let processed = 0;
    let skipped = 0;
    const touchedDirs = new Set<string>();

    for (const item of req.body.items) {
      if (item.workId && hnrProtected.has(item.workId)) { skipped++; continue; }

      if (item.strategy === 'extra-versions' && item.fileId) {
        const { rows: [fileRow] } = await db.query<{ id: string; work_id: string; path: string; size: string; root: string | null; tags: string[] }>(
          `select f.id, f.work_id, f.path, f.size::text, r.path as root, coalesce(w.tags, '{}') as tags
           from file f join work w on w.id = f.work_id left join root_folder r on r.id = w.root_folder_id
           where f.id = $1 and f.facts ? 'version' and coalesce(f.facts->>'version', '') <> ''
             and not exists (select 1 from retention_item ri where ri.work_id = w.id and ri.status = 'kept')`,
          [item.fileId],
        );
        if (!fileRow || fileRow.tags.some((t) => excludeTags.has(t.toLowerCase())) || hnrProtected.has(fileRow.work_id)) { skipped++; continue; }
        try {
          await recycle(db, fileRow.path, fileRow.root);
        } catch {
          skipped++;
          continue;
        }
        const stillThere = await lstat(fileRow.path).then(() => true, () => false);
        if (stillThere) { skipped++; continue; }
        await db.query(`delete from file where id = $1`, [fileRow.id]);
        recycledBytes += Number(fileRow.size);
        touchedDirs.add(dirname(fileRow.path));
        processed++;
      } else if ((item.strategy === 'unwatched-4k' || item.strategy === 'old-unwatched') && item.workId) {
        const { rows: [wk] } = await db.query<{ id: string; tags: string[]; bytes: string }>(
          `select w.id, coalesce(w.tags, '{}') as tags, coalesce((select sum(size) from file where work_id = w.id), 0)::text as bytes
           from work w
           where w.id = $1
             and w.added_at is not null and w.status = 'active'
             and not exists (select 1 from play_history p where p.work_id = w.id and p.complete)
             and not exists (select 1 from retention_item ri where ri.work_id = w.id and ri.status = 'kept')
             and ($2::text <> 'unwatched-4k' or exists (
               select 1 from file f where f.work_id = w.id and (f.facts->>'resolution' = '2160p' or f.facts->>'source' = 'remux')
             ))`,
          [item.workId, item.strategy],
        );
        if (!wk || wk.tags.some((t) => excludeTags.has(t.toLowerCase()))) { skipped++; continue; }
        try {
          await recycleWork(db, wk.id);
        } catch {
          skipped++;
          continue;
        }
        recycledBytes += Number(wk.bytes);
        processed++;
      } else if (item.strategy === 'orphan-files' && item.path) {
        const target = resolvePath(item.path);
        const st = await lstat(target).catch(() => null);
        if (!st || !st.isFile() || st.isSymbolicLink()) { skipped++; continue; }
        const realTarget = await realpath(target).catch(() => null);
        const ownerRoot = realTarget ? rootReals.find((r) => realTarget.startsWith(r + sep)) : undefined;
        if (!ownerRoot) { skipped++; continue; }
        const tracked = await db.query(`select 1 from file where path = $1`, [target]);
        if (tracked.rowCount) { skipped++; continue; }
        try {
          await recycle(db, target, ownerRoot);
        } catch {
          skipped++;
          continue;
        }
        const stillThere = await lstat(target).then(() => true, () => false);
        if (stillThere) { skipped++; continue; }
        recycledBytes += st.size;
        touchedDirs.add(dirname(target));
        processed++;
      } else {
        skipped++;
      }
    }

    if (touchedDirs.size) await refreshHook.refresh?.(db, [...touchedDirs]).catch(() => undefined);
    await logActivity(db, { kind: 'storage-reclaim', message: `Moved ${(recycledBytes / (1024 ** 3)).toFixed(2)} GB to recycle bin across ${processed} item(s)` });
    return { ok: true, processed, skipped, reclaimedBytes: recycledBytes, recycledBytes };
  });
}
