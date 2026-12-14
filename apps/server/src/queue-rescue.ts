// Interactive Queue Rescue & Manual Import Studio:
// Inspect failed, stalled, or ambiguous downloads, preview/override file-to-work/episode mappings inline,
// import with one click (auto-unpacking archives safely if needed), or blocklist + grab next best release.
import { randomUUID } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve as resolvePath, sep } from 'node:path';
import type { IndexerRelease } from '@muse/acquire';
import { parse } from '@muse/parser';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { addToBlocklist, allClientCategories, AUDIO, canSafelyDeleteDownloadData, clientFor, downloadRemotePath, finalizeImportedWorkRequests, importFile, localPath, pathMappings, qualityLabel, refreshHook, targetFor, VIDEO, workInfo, type IntegrationRow, type WorkInfo } from './acquire.ts';
import { can } from './auth.ts';
import { getConfig } from './config.ts';
import { dispatchAutomationHooks } from './hooks.ts';
import { evaluatePreImportQuality } from './import-decision.ts';
import { enqueue, logActivity, publish, resolve as resolveAttention } from './jobs.ts';
import { mapMusicFiles } from './music.ts';
import { mapFileUnits } from './scanner.ts';
import { findArchives, unpackDownloadArchives } from './unpack.ts';
import { getSceneMappings, sceneToCanonical } from './xem.ts';

type StagedUnpack = {
  grabId: string;
  dir: string;
  cleanup: () => Promise<void>;
  timer: NodeJS.Timeout;
  inUse: boolean;
};
const rescueStaging = new Map<string, StagedUnpack>();
const STAGING_TTL_MS = 15 * 60_000;

async function releaseStaging(stagingId: string) {
  const entry = rescueStaging.get(stagingId);
  if (!entry || entry.inUse) return;
  rescueStaging.delete(stagingId);
  clearTimeout(entry.timer);
  await entry.cleanup().catch(() => undefined);
}

async function clearGrabStaging(grabId: string) {
  for (const [id, entry] of rescueStaging) {
    if (entry.grabId === grabId && !entry.inUse) await releaseStaging(id);
  }
}

export type RescueFileGuess = {
  path: string;
  name: string;
  size: number;
  mediaKind: 'video' | 'audio';
  parsedTitle: string;
  quality: string;
  season: number | null;
  episodes: number[];
  mappedSeason: number | null;
  mappedEpisodes: number[];
  suggestedUnitIds: string[];
  fromArchive?: boolean;
};

async function scanDownloadMedia(rootPath: string, rootReal?: string): Promise<{ path: string; size: number; mediaKind: 'video' | 'audio' }[]> {
  const st = await lstat(rootPath).catch(() => null);
  if (!st || st.isSymbolicLink()) return [];
  const baseReal = rootReal ?? (await realpath(rootPath).catch(() => resolvePath(rootPath)));
  if (st.isFile()) {
    const r = await realpath(rootPath).catch(() => null);
    if (!r || (r !== baseReal && !r.startsWith(baseReal + sep))) return [];
    if (VIDEO.test(rootPath)) return [{ path: rootPath, size: st.size, mediaKind: 'video' }];
    if (AUDIO.test(rootPath)) return [{ path: rootPath, size: st.size, mediaKind: 'audio' }];
    return [];
  }
  const out: { path: string; size: number; mediaKind: 'video' | 'audio' }[] = [];
  const entries = await readdir(rootPath, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (e.name.startsWith('.muse-unpack-') || e.isSymbolicLink()) continue;
    const full = join(rootPath, e.name);
    if (e.isDirectory()) {
      out.push(...(await scanDownloadMedia(full, baseReal)));
    } else if (e.isFile() && !/(^|[ ._-])sample([ ._-]|$)/i.test(e.name)) {
      const fst = await lstat(full).catch(() => null);
      if (!fst || fst.isSymbolicLink()) continue;
      const r = await realpath(full).catch(() => null);
      if (!r || (r !== baseReal && !r.startsWith(baseReal + sep))) continue;
      if (VIDEO.test(e.name)) out.push({ path: full, size: fst.size, mediaKind: 'video' });
      else if (AUDIO.test(e.name)) out.push({ path: full, size: fst.size, mediaKind: 'audio' });
    }
  }
  return out;
}

/** Resolves the best local filesystem path for a grab (re-applying current path mappings to the client's or stored remote path). */
async function resolveGrabLocalPath(
  db: pg.Pool,
  grab: { id: string; client_id: string | null; client_item_id: string | null },
  explicitPath?: string,
  f?: typeof fetch,
): Promise<string | null> {
  if (explicitPath?.trim()) return resolvePath(explicitPath.trim());

  // 1. Check most recent import-download job payload for this grab and re-apply current path mappings to `remote`.
  const { rows: [job] } = await db.query<{ payload: { path?: string; remote?: string } }>(
    `select payload from job where kind = 'import-download' and payload->>'grabId' = $1 order by created_at desc limit 1`,
    [grab.id],
  );
  if (job?.payload?.remote && grab.client_id) {
    return resolvePath(await localPath(db, grab.client_id, job.payload.remote));
  }

  // 2. Ask the download client directly and apply path mappings.
  if (grab.client_id && grab.client_item_id) {
    const { rows: [dc] } = await db.query<IntegrationRow>(
      `select id, name, implementation, settings, options, enabled, category from download_client where id = $1`,
      [grab.client_id],
    );
    if (dc) {
      const cats = allClientCategories(dc);
      const items = await clientFor(dc, f).list(cats.length === 1 ? cats[0] : undefined).catch(() => []);
      const hit = items.find((i) => i.id.toLowerCase() === grab.client_item_id!.toLowerCase());
      const remote = hit ? downloadRemotePath(hit) : null;
      if (remote) {
        return resolvePath(await localPath(db, dc.id, remote));
      }
    }
  }
  if (job?.payload?.path) return resolvePath(job.payload.path);
  return null;
}

export function queueRescueRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: typeof fetch }) {
  const uuidParam = { type: 'object', properties: { grabId: { type: 'string', format: 'uuid' } } } as const;

  /** Lists grabs that need rescue (failed, stuck in importing, or recent grabs ready for manual override). */
  app.get('/api/queue/rescue', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can inspect queue rescue' });
    const { rows } = await db.query<{
      id: string;
      workId: string;
      title: string;
      kind: string;
      status: string;
      error: string | null;
      release: IndexerRelease;
      clientName: string | null;
      updatedAt: Date;
    }>(
      `select g.id, g.work_id as "workId", w.title, w.kind, g.status, g.error, g.release, c.name as "clientName", g.updated_at as "updatedAt"
       from grab g
       join work w on w.id = g.work_id
       left join download_client c on c.id = g.client_id
       where g.status in ('failed', 'importing', 'downloading', 'grabbed')
       order by (case when g.status = 'failed' then 0 when g.status = 'importing' then 1 else 2 end), g.updated_at desc
       limit 50`,
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        workId: r.workId,
        title: r.title,
        kind: r.kind,
        status: r.status,
        error: r.error,
        releaseTitle: r.release?.title ?? 'Unknown release',
        indexer: r.release?.indexer ?? null,
        clientName: r.clientName,
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  });

  /** Inspects a grab's download folder and returns Muse's guessed file-to-episode/work mappings for manual confirmation. */
  app.get<{ Params: { grabId: string }; Querystring: { path?: string; unpack?: string } }>('/api/queue/rescue/:grabId', {
    schema: {
      params: uuidParam,
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', maxLength: 1000 },
          unpack: { type: 'string', enum: ['0', '1', 'true', 'false'] },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can inspect download files' });
    const { rows: [g] } = await db.query<{
      id: string; work_id: string; client_id: string | null; client_item_id: string | null; status: string; error: string | null; release: IndexerRelease;
    }>(`select id, work_id, client_id, client_item_id, status, error, release from grab where id = $1`, [req.params.grabId]);
    if (!g) return reply.code(404).send({ error: 'Grab not found' });

    const [w, resolvedPath, unitsRes, mappings] = await Promise.all([
      workInfo(db, g.work_id),
      resolveGrabLocalPath(db, g, req.query.path, f),
      db.query<{ id: string; title: string | null; season: number | null; episode: number | null }>(
        `select id, title, (numbering->'aired'->>'season')::int as season, (numbering->'aired'->>'episode')::int as episode
         from unit where work_id = $1 and kind = 'episode' order by 3, 4`,
        [g.work_id],
      ),
      getSceneMappings(db, g.work_id),
    ]);
    if (!w) return reply.code(404).send({ error: 'Work not found' });

    const unitBySE = new Map<string, string>();
    for (const u of unitsRes.rows) {
      if (u.season !== null && u.episode !== null) unitBySE.set(`${u.season}:${u.episode}`, u.id);
    }

    const buildGuess = (item: { path: string; size: number; mediaKind: 'video' | 'audio' }, fromArchive = false): RescueFileGuess => {
      const parsed = parse(basename(item.path, extname(item.path)));
      const rawSeason = parsed.season ?? null;
      const rawEps = parsed.episodes ?? [];
      const rawAbs = parsed.absoluteEpisodes ?? [];

      const pairs: { season: number; episode: number }[] = [];
      if (mappings.length && rawSeason !== null && rawEps.length > 0) {
        for (const ep of rawEps) {
          const translated = sceneToCanonical(mappings, { season: rawSeason, episode: ep });
          pairs.push(translated ?? { season: rawSeason, episode: ep });
        }
      } else if (mappings.length && rawAbs.length > 0) {
        for (const abs of rawAbs) {
          const translated = sceneToCanonical(mappings, { absolute: abs });
          if (translated) pairs.push(translated);
        }
      } else if (rawSeason !== null && rawEps.length > 0) {
        for (const ep of rawEps) pairs.push({ season: rawSeason, episode: ep });
      }

      const distinctSeasons = [...new Set(pairs.map((p) => p.season))];
      const mappedSeason = pairs.length > 0
        ? (distinctSeasons.length === 1 ? distinctSeasons[0]! : null)
        : rawSeason;
      const mappedEpisodes = pairs.length > 0 ? pairs.map((p) => p.episode) : [...rawEps];
      const suggestedUnitIds = [...new Set(
        pairs
          .map((p) => unitBySE.get(`${p.season}:${p.episode}`))
          .filter((id): id is string => Boolean(id)),
      )];

      return {
        path: item.path,
        name: basename(item.path),
        size: item.size,
        mediaKind: item.mediaKind,
        parsedTitle: parsed.title || basename(item.path),
        quality: qualityLabel(parsed),
        season: rawSeason,
        episodes: rawEps,
        mappedSeason,
        mappedEpisodes,
        suggestedUnitIds,
        ...(fromArchive ? { fromArchive: true } : {}),
      };
    };

    const files: RescueFileGuess[] = [];
    let archiveCount = 0;
    let stagingId: string | null = null;
    if (resolvedPath) {
      const scanned = await scanDownloadMedia(resolvedPath);
      const archives = await findArchives(resolvedPath);
      archiveCount = archives.length;
      for (const item of scanned) files.push(buildGuess(item, false));

      const wantUnpack = req.query.unpack === '1' || req.query.unpack === 'true';
      if (wantUnpack && archiveCount > 0) {
        await clearGrabStaging(g.id);
        const unpacked = await unpackDownloadArchives(resolvedPath);
        if (unpacked) {
          const id = randomUUID();
          const timer = setTimeout(() => { void releaseStaging(id); }, STAGING_TTL_MS);
          timer.unref();
          rescueStaging.set(id, { grabId: g.id, dir: unpacked.stagingDir, cleanup: unpacked.cleanup, timer, inUse: false });
          stagingId = id;
          const extracted = await scanDownloadMedia(unpacked.stagingDir);
          for (const item of extracted) files.push(buildGuess(item, true));
        }
      }
    }

    return {
      grab: {
        id: g.id,
        workId: g.work_id,
        workTitle: w.title,
        workKind: w.kind,
        status: g.status,
        error: g.error,
        releaseTitle: g.release?.title ?? 'Unknown release',
      },
      downloadPath: resolvedPath,
      archiveCount,
      stagingId,
      units: unitsRes.rows,
      files,
    };
  });

  /** Manually imports confirmed file mappings for a grab, updating file/unit links and resolving Needs Attention. */
  app.post<{
    Params: { grabId: string };
    Body: {
      downloadPath?: string;
      stagingId?: string;
      mode?: 'keep' | 'move';
      unpackArchives?: boolean;
      force?: boolean;
      items: { filePath: string; workId?: string; season?: number; episodes?: number[]; unitIds?: string[] }[];
    };
  }>('/api/queue/rescue/:grabId/import', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['items'],
        additionalProperties: false,
        properties: {
          downloadPath: { type: 'string', maxLength: 1000 },
          stagingId: { type: 'string', format: 'uuid' },
          mode: { enum: ['keep', 'move'] },
          unpackArchives: { type: 'boolean' },
          force: { type: 'boolean' },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 200,
            items: {
              type: 'object',
              required: ['filePath'],
              additionalProperties: false,
              properties: {
                filePath: { type: 'string', minLength: 1, maxLength: 2000 },
                workId: { type: 'string', format: 'uuid' },
                season: { type: 'integer', minimum: 0, maximum: 99 },
                episodes: { type: 'array', maxItems: 50, items: { type: 'integer', minimum: 0, maximum: 5000 } },
                unitIds: { type: 'array', maxItems: 50, items: { type: 'string', format: 'uuid' } },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run manual import rescue' });
    const { rows: [g] } = await db.query<{
      id: string; work_id: string; status: string; client_id: string | null; client_item_id: string | null; release: IndexerRelease & { version?: string };
    }>(`select id, work_id, status, client_id, client_item_id, release from grab where id = $1`, [req.params.grabId]);
    if (!g) return reply.code(404).send({ error: 'Grab not found' });
    if (g.status === 'imported') return reply.code(409).send({ error: 'This grab has already been imported' });

    // Guard against importing partial/in-flight client downloads unless explicitly forced.
    if ((g.status === 'grabbed' || g.status === 'downloading') && g.client_id && g.client_item_id && !req.body.force) {
      const { rows: [dc] } = await db.query<IntegrationRow>(
        `select id, name, implementation, settings, options, enabled, category from download_client where id = $1`,
        [g.client_id],
      );
      if (dc) {
        const cats = allClientCategories(dc);
        const items = await clientFor(dc, f).list(cats.length === 1 ? cats[0] : undefined).catch(() => []);
        const hit = items.find((i) => i.id.toLowerCase() === g.client_item_id!.toLowerCase());
        if (hit && hit.state !== 'completed' && hit.state !== 'seeding') {
          return reply.code(409).send({ error: `Download is still ${hit.state} on ${dc.name} — wait until completed or pass force: true` });
        }
      }
    }

    const baseDir = await resolveGrabLocalPath(db, g, req.body.downloadPath, f);
    if (!baseDir) return reply.code(400).send({ error: 'Provide the local downloadPath to import from' });
    const realBase = await realpath(baseDir).catch(() => null);
    if (!realBase) return reply.code(404).send({ error: `Download path not found on disk: ${baseDir}` });

    const staged = req.body.stagingId ? rescueStaging.get(req.body.stagingId) : undefined;
    if (req.body.stagingId && (!staged || staged.grabId !== g.id || staged.inUse)) {
      return reply.code(400).send({ error: 'Archive staging preview expired — unpack archives again before importing' });
    }
    // Lock staged directory during preflight so the 15-min TTL timer or a concurrent preview cannot delete files,
    // while preserving the staging entry if a 4xx preflight validation error occurs before the grab is claimed.
    let claimedStaging: StagedUnpack | undefined;
    if (staged) {
      staged.inUse = true;
      clearTimeout(staged.timer);
    }

    let unpacked: Awaited<ReturnType<typeof unpackDownloadArchives>> = null;
    try {
      if (req.body.unpackArchives && !staged) {
        unpacked = await unpackDownloadArchives(baseDir).catch(() => null);
      }
      const allowedRoots = [
        realBase,
        ...(staged ? [await realpath(staged.dir).catch(() => staged.dir)] : []),
        ...(unpacked ? [await realpath(unpacked.stagingDir).catch(() => unpacked!.stagingDir)] : []),
      ];

      // Preflight every item BEFORE moving any files or claiming the grab.
      const workCache = new Map<string, WorkInfo>();
      const prepared: {
        work: WorkInfo;
        absFile: string;
        unitIds: string[];
        season?: number;
        episodes?: number[];
        manual: boolean;
      }[] = [];

      for (const item of req.body.items) {
        const targetWorkId = item.workId ?? g.work_id;
        let w = workCache.get(targetWorkId);
        if (!w) {
          const found = await workInfo(db, targetWorkId);
          if (!found) return reply.code(404).send({ error: `Work ${targetWorkId} not found` });
          w = found;
          workCache.set(targetWorkId, w);
        }

        const absFile = resolvePath(item.filePath);
        const st = await lstat(absFile).catch(() => null);
        if (!st || !st.isFile() || st.isSymbolicLink()) {
          return reply.code(400).send({ error: `File not found or invalid: ${basename(absFile)}` });
        }
        if (!VIDEO.test(absFile) && !AUDIO.test(absFile)) {
          return reply.code(400).send({ error: `File is not a supported video or audio file: ${basename(absFile)}` });
        }
        const realFile = await realpath(absFile);
        const inside = allowedRoots.some((r) => realFile === r || realFile.startsWith(r + sep));
        if (!inside) {
          return reply.code(400).send({ error: `File ${basename(absFile)} is outside this download folder` });
        }

        const uniqueUnitIds = item.unitIds?.length ? [...new Set(item.unitIds)] : [];
        let season = item.season;
        let episodes = item.episodes?.length ? item.episodes : undefined;

        if (uniqueUnitIds.length) {
          const { rows: unitRows } = await db.query<{ id: string; season: number | null; episode: number | null }>(
            `select id, (numbering->'aired'->>'season')::int as season, (numbering->'aired'->>'episode')::int as episode
             from unit where work_id = $1 and id = any ($2::uuid[]) order by 2, 3`,
            [targetWorkId, uniqueUnitIds],
          );
          if (unitRows.length !== uniqueUnitIds.length) {
            return reply.code(400).send({ error: `One or more selected episodes do not belong to ${w.title}` });
          }
          // Derive canonical season/episodes from confirmed unit rows before placement so rename-on-import targets the exact destination.
          const numbered = unitRows.filter((u) => u.season !== null && u.episode !== null);
          if (numbered.length) {
            const targetSeason = season ?? numbered[0]!.season!;
            if (season === undefined) season = targetSeason;
            if (!episodes) {
              const epsInSeason = numbered.filter((u) => u.season === targetSeason).map((u) => u.episode!);
              if (epsInSeason.length) episodes = epsInSeason;
            }
          }
        }

        const manual = uniqueUnitIds.length > 0 || item.season !== undefined || Boolean(item.episodes?.length);
        prepared.push({ work: w, absFile, unitIds: uniqueUnitIds, season, episodes, manual });
      }

      const releaseFacts = parse(g.release?.title ?? '');
      const mode = req.body.mode ?? 'keep';

      if (!req.body.force) {
        const mediaCfg = await getConfig(db, 'media');
        for (const p of prepared) {
          if (!VIDEO.test(p.absFile)) continue;
          const own = parse(basename(p.absFile, extname(p.absFile)));
          const baseFacts = {
            ...releaseFacts,
            ...own,
            ...(p.season !== undefined ? { season: p.season } : {}),
            ...(p.episodes?.length ? { episodes: p.episodes } : {}),
            ...(g.release?.version ? { version: g.release.version } : {}),
          };
          const target = await targetFor(db, p.work.id, null);
          const decision = await evaluatePreImportQuality(db, {
            workId: p.work.id,
            workKind: p.work.kind,
            runtimeMin: p.work.runtime ?? null,
            filePath: p.absFile,
            releaseTitle: g.release?.title ?? basename(p.absFile),
            facts: baseFacts,
            unitIds: p.unitIds,
            version: g.release?.version ?? null,
            target,
            propersMode: mediaCfg.propers,
            force: false,
          });
          if (!decision.allowed) {
            return reply.code(409).send({
              error: decision.reason ?? `Blocked ${basename(p.absFile)} by quality/sample check (enable Override quality & sample checks to force import)`,
            });
          }
        }
      }

      // Acquire the same per-grab advisory lock as importDownload so automated and manual imports never collide on disk.
      const lockClient = await db.connect();
      let locked = false;
      let unlockErr: Error | undefined;
      try {
        const lockRes = await lockClient.query<{ locked: boolean }>(`select pg_try_advisory_lock(hashtext($1)) as locked`, [`import-grab:${g.id}`]);
        locked = Boolean(lockRes.rows[0]?.locked);
        if (!locked) return reply.code(409).send({ error: 'This download is currently being imported — try again in a moment' });

        // Atomically claim the grab so concurrent automated/manual imports cannot race.
        const claimed = await db.query(
          `update grab set status = 'importing', updated_at = now() where id = $1 and status not in ('imported', 'importing') returning id`,
          [g.id],
        );
        if (!claimed.rowCount) return reply.code(409).send({ error: 'This grab has already been imported or is currently importing' });
        if (staged && req.body.stagingId) {
          rescueStaging.delete(req.body.stagingId);
          claimedStaging = staged;
        }

        const imported: string[] = [];
        const touchedWorks = new Map<string, WorkInfo>();

        try {
          for (const p of prepared) {
            const own = parse(basename(p.absFile, extname(p.absFile)));
            const facts = {
              ...releaseFacts,
              ...own,
              ...(p.season !== undefined ? { season: p.season } : {}),
              ...(p.episodes?.length ? { episodes: p.episodes } : {}),
              ...(p.work.kind === 'album' || p.work.kind === 'track' ? { file: basename(p.absFile, extname(p.absFile)) } : {}),
              ...(g.release?.version ? { version: g.release.version } : {}),
              ...(p.manual ? { manual: true } : {}),
            };
            const dest = await importFile(db, p.work, p.absFile, g.release?.title ?? basename(p.absFile), facts, mode);
            if (p.unitIds.length) {
              await db.query(`update file set unit_ids = $2 where path = $1 and work_id = $3`, [dest, p.unitIds, p.work.id]);
            }
            imported.push(dest);
            touchedWorks.set(p.work.id, p.work);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1`, [g.id, msg]);
          return reply.code(500).send({ error: msg, imported });
        }

        for (const [wid] of touchedWorks) {
          await mapFileUnits(db, wid).catch(() => undefined);
          await mapMusicFiles(db, wid).catch(() => undefined);
        }

        await db.query(`update grab set status = 'imported', error = null, updated_at = now() where id = $1`, [g.id]);
        await db.query(
          `update tracked_download
           set state = 'imported', status = 'ok', stage = null, status_messages = '[]'::jsonb, importing_started_at = null, updated_at = now()
           where grab_id = $1`,
          [g.id],
        );
        for (const [, w] of touchedWorks) {
          await finalizeImportedWorkRequests(db, w, releaseFacts);
        }
        await resolveAttention(db, `import:${g.id}`).catch(() => undefined);
        await logActivity(db, { kind: 'imported', workId: g.work_id, message: `Manually rescued and imported ${imported.length} file(s) from ${g.release?.title ?? 'download'}`, data: { files: imported } });
        await refreshHook.refresh?.(db, [...new Set(imported.map((p) => dirname(p)))]);
        void dispatchAutomationHooks(db, { event: 'import', workId: g.work_id, quality: qualityLabel(releaseFacts), path: imported[0] }, { fetch: f }).catch(() => undefined);
        publish('queue', { rescued: g.id });
        publish('downloads', { rescued: g.id });
        return { ok: true, grabId: g.id, imported };
      } finally {
        if (locked) {
          await lockClient.query(`select pg_advisory_unlock(hashtext($1))`, [`import-grab:${g.id}`]).catch((err: unknown) => {
            unlockErr = err instanceof Error ? err : new Error(String(err));
          });
        }
        lockClient.release(unlockErr);
      }
    } finally {
      if (claimedStaging) {
        await claimedStaging.cleanup().catch(() => undefined);
      } else if (staged && req.body.stagingId && rescueStaging.get(req.body.stagingId) === staged) {
        // Preflight returned early before claiming the grab: unlock and restart the TTL so the admin can retry without re-unpacking.
        staged.inUse = false;
        staged.timer = setTimeout(() => {
          const cur = rescueStaging.get(req.body.stagingId!);
          if (cur === staged && !cur.inUse) {
            rescueStaging.delete(req.body.stagingId!);
            void cur.cleanup().catch(() => undefined);
          }
        }, STAGING_TTL_MS);
        staged.timer.unref?.();
      }
      await unpacked?.cleanup();
    }
  });

  /** One-click recovery: blocklists the bad release, optionally removes it from the download client, and triggers a fresh search. */
  app.post<{ Params: { grabId: string }; Body?: { removeFromClient?: boolean; reason?: string } }>('/api/queue/rescue/:grabId/retry-next', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        additionalProperties: false,
        properties: { removeFromClient: { type: 'boolean' }, reason: { type: 'string', maxLength: 300 } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can blocklist and retry grabs' });
    const { rows: [g] } = await db.query<{
      id: string; status: string; work_id: string; client_id: string | null; client_item_id: string | null; release: IndexerRelease;
    }>(`select id, status, work_id, client_id, client_item_id, release from grab where id = $1`, [req.params.grabId]);
    if (!g) return reply.code(404).send({ error: 'Grab not found' });
    if (g.status === 'imported') return reply.code(409).send({ error: 'Cannot retry an already imported download' });

    const reason = req.body?.reason?.trim() || 'Rejected via Queue Rescue';
    await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1`, [g.id, reason]);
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
        reasonCode: 'queue-rescue',
        reason,
      });
    }
    if (req.body?.removeFromClient !== false && g.client_id && g.client_item_id) {
      const { rows: [dc] } = await db.query<IntegrationRow>(
        `select id, name, implementation, settings, options, enabled, category from download_client where id = $1`,
        [g.client_id],
      );
      if (dc) {
        // Same rule as the queue's own retry: only delete the data when it can't be a library file imported in place.
        const cli = clientFor(dc, f);
        const [items, mappings, workFiles, roots] = await Promise.all([
          cli.list().catch(() => []),
          pathMappings(db),
          db.query<{ path: string }>(`select path from file where work_id = $1`, [g.work_id]),
          db.query<{ path: string }>(`select path from root_folder`),
        ]);
        const hit = items.find((i) => i.id.toLowerCase() === g.client_item_id!.toLowerCase());
        const safeDelete = hit ? canSafelyDeleteDownloadData(mappings, g.client_id, hit, workFiles.rows.map((r) => r.path), roots.rows.map((r) => r.path)) : false;
        await cli.remove(g.client_item_id, safeDelete).catch(() => undefined);
      }
    }
    await resolveAttention(db, `import:${g.id}`).catch(() => undefined);
    await enqueue(db, 'search-work', { workId: g.work_id, manual: true }, { dedupeKey: `search-work:${g.work_id}:retry:${g.id}` });
    await logActivity(db, { kind: 'failed', workId: g.work_id, message: `Blocklisted ${g.release?.title ?? 'download'} and queued search for next best release` });
    publish('queue', { retried: g.id });
    return { ok: true, grabId: g.id, workId: g.work_id, queuedSearch: true };
  });

  /** Admin: inspect a tracked download (including external/untracked client items) for the Slide-Over Manual Import Inspector. */
  app.get<{ Params: { id: string }; Querystring: { path?: string; workId?: string } }>('/api/downloads/:id/inspect', {
    schema: {
      params: {
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string', format: 'uuid' } },
      },
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', maxLength: 1000 },
          workId: { type: 'string', format: 'uuid' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can inspect downloads' });
    const { rows: [td] } = await db.query<{
      id: string; grab_id: string | null; client_id: string; client_name: string; origin: string;
      work_id: string | null; title: string; state: string; status: string;
      status_messages: { code: string; level: string; message: string }[];
      output_path: string | null; local_path: string | null;
    }>(
      `select td.id, td.grab_id, td.client_id, c.name as client_name, td.origin,
              td.work_id, td.title, td.state, td.status, td.status_messages, td.output_path, td.local_path
       from tracked_download td
       join download_client c on c.id = td.client_id
       where td.id = $1`,
      [req.params.id],
    );
    if (!td) return reply.code(404).send({ error: 'Tracked download not found' });

    const effectiveWorkId = req.query.workId ?? td.work_id;
    let resolvedPath = req.query.path?.trim() || td.local_path || null;
    if (!resolvedPath && td.output_path) {
      resolvedPath = await localPath(db, td.client_id, td.output_path);
    }

    const [w, unitsRes, mappings] = await Promise.all([
      effectiveWorkId ? workInfo(db, effectiveWorkId) : Promise.resolve(null),
      effectiveWorkId
        ? db.query<{ id: string; title: string | null; season: number | null; episode: number | null }>(
          `select id, title, (numbering->'aired'->>'season')::int as season, (numbering->'aired'->>'episode')::int as episode
           from unit where work_id = $1 and kind = 'episode' order by 3, 4`,
          [effectiveWorkId],
        )
        : Promise.resolve({ rows: [] as { id: string; title: string | null; season: number | null; episode: number | null }[] }),
      effectiveWorkId ? getSceneMappings(db, effectiveWorkId) : Promise.resolve([]),
    ]);

    const unitBySE = new Map<string, string>();
    for (const u of unitsRes.rows) {
      if (u.season !== null && u.episode !== null) unitBySE.set(`${u.season}:${u.episode}`, u.id);
    }

    const files: RescueFileGuess[] = [];
    let archiveCount = 0;
    if (resolvedPath) {
      const [scanned, archives] = await Promise.all([
        scanDownloadMedia(resolvedPath),
        findArchives(resolvedPath),
      ]);
      archiveCount = archives.length;
      for (const item of scanned) {
        const parsed = parse(basename(item.path, extname(item.path)));
        const rawSeason = parsed.season ?? null;
        const rawEps = parsed.episodes ?? [];
        const rawAbs = parsed.absoluteEpisodes ?? [];
        const pairs: { season: number; episode: number }[] = [];
        if (mappings.length && rawSeason !== null && rawEps.length > 0) {
          for (const ep of rawEps) pairs.push(sceneToCanonical(mappings, { season: rawSeason, episode: ep }) ?? { season: rawSeason, episode: ep });
        } else if (mappings.length && rawAbs.length > 0) {
          for (const abs of rawAbs) {
            const translated = sceneToCanonical(mappings, { absolute: abs });
            if (translated) pairs.push(translated);
          }
        } else if (rawSeason !== null && rawEps.length > 0) {
          for (const ep of rawEps) pairs.push({ season: rawSeason, episode: ep });
        }
        const distinctSeasons = [...new Set(pairs.map((p) => p.season))];
        const mappedSeason = pairs.length > 0 ? (distinctSeasons.length === 1 ? distinctSeasons[0]! : null) : rawSeason;
        const mappedEpisodes = pairs.length > 0 ? pairs.map((p) => p.episode) : [...rawEps];
        const suggestedUnitIds = [...new Set(
          pairs.map((p) => unitBySE.get(`${p.season}:${p.episode}`)).filter((id): id is string => Boolean(id)),
        )];
        files.push({
          path: item.path,
          name: basename(item.path),
          size: item.size,
          mediaKind: item.mediaKind,
          parsedTitle: parsed.title || basename(item.path),
          quality: qualityLabel(parsed),
          season: rawSeason,
          episodes: rawEps,
          mappedSeason,
          mappedEpisodes,
          suggestedUnitIds,
        });
      }
    }

    return {
      download: {
        id: td.id,
        grabId: td.grab_id,
        clientId: td.client_id,
        clientName: td.client_name,
        origin: td.origin,
        workId: effectiveWorkId,
        workTitle: w?.title ?? null,
        workKind: w?.kind ?? null,
        title: td.title,
        state: td.state,
        status: td.status,
        statusMessages: Array.isArray(td.status_messages) ? td.status_messages : [],
        outputPath: td.output_path,
      },
      downloadPath: resolvedPath,
      archiveCount,
      units: unitsRes.rows,
      files,
    };
  });
}
