import { constants as fsConstants } from 'node:fs';
import { moveRefused } from './folder-import.ts';
import { copyFile, link, lstat, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import type { Aggregator } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import { upgradesWanted, whatWouldBeatThis } from '@muse/quality';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { applyLibraryRename, currentFileFromRow, recycle, refreshHook, removeEmptyFolders, targetFor } from './acquire.ts';
import { authEvents, can } from './auth.ts';
import { findDuplicates, removeDuplicates } from './cleanup.ts';
import { dispatchAutomationHooks } from './hooks.ts';
import { enqueue, events, logActivity, publish, resolve, type AttentionAction } from './jobs.ts';
import { libraryMismatch } from './libraries.ts';
import { type CustomDetails, entryById, getMuseIdLinkState, hydratePageArtwork, hydrateSeriesEpisodes, linkLibraryMuseIds, museIdCoverageStats, refreshMetadata, removeFromLibrary, runMuseIdLinkTick, upsertWork, claimFolder } from './library.ts';
import { ffprobeAvailable, mediaInfoPatch } from './mediainfo.ts';
import { probeFileStreams } from './streams.ts';
import { exportLibraryNfoSidecars, writeWorkNfoSidecars } from './nfo.ts';
import { isAbsoluteCrossPlatform, isRunningInContainer, normalizeRootPath } from './paths.ts';
import { refreshMediaServers } from './routes-mediaserver.ts';
import { forgetWanted } from './routes-wanted.ts';
import { mapFileUnits, scanProgress, withScannerExclusion } from './scanner.ts';
import { formatPathProbeError, probeLocalDirectory, suggestLocalPathForRemote } from './storage-audit.ts';
import { scopeFor } from './access.ts';

type DupCandidate = { id: string; kind: string; title: string; year: number | null; path: string | null; files: number; identified: boolean };

/** Title as people mean it: no accents, case, punctuation, leading article ("The Office" = "Office, The"), "&" = "and". */
export const titleKey = (t: string) => t.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ')
  .replace(/,\s*(the|a|an)\s*$/, '').replace(/^(the|a|an)\s+/, '').replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Same kind and title key, with years at most one apart (release vs air dates differ) or one year unknown.
 * ponytail: groups chain through years (2001, 2002, 2003 form one group); split on year gaps if that shows up.
 */
export function possibleDuplicates(works: DupCandidate[]) {
  const byKey = Map.groupBy(works, (w) => `${w.kind}\u0000${titleKey(w.title)}`);
  const groups: DupCandidate[][] = [];
  for (const same of byKey.values()) {
    if (same.length < 2) continue;
    const dated = same.filter((w) => w.year != null).sort((a, b) => a.year! - b.year!);
    const undated = same.filter((w) => w.year == null);
    const runs: DupCandidate[][] = [];
    for (const w of dated) {
      const run = runs.at(-1);
      if (run && w.year! - run.at(-1)!.year! <= 1) run.push(w); else runs.push([w]);
    }
    if (undated.length) (runs.length === 1 ? runs[0]!.push(...undated) : runs.push(undated));
    groups.push(...runs.filter((r) => r.length > 1));
  }
  return groups;
}

/**
 * Wraps a heavy read so callers share it: one run at a time, and anyone arriving mid-run waits for the single next run
 * (fresh data, never a pile-up). The web app re-asks on every activity event; unshared, 60 events meant 60 full-library
 * reads at once and an out-of-memory crash.
 */
export function shared<T>(run: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined, next: Promise<T> | undefined;
  const call = (): Promise<T> => {
    if (!running) return (running = run().finally(() => { running = undefined; }));
    return (next ??= running.then(() => undefined, () => undefined).then(() => { next = undefined; return call(); }));
  };
  return call;
}

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { statusCode: 404 });

/** Undo handlers for activity entries, keyed by undo.action. Other modules register theirs. */
export const undoActions: Record<string, (db: pg.Pool, undo: Record<string, unknown>) => Promise<string | void>> = {};

/** Handlers for "Needs attention" fix buttons. Other modules register theirs. */
export const attentionActions: Record<string, (db: pg.Pool, payload: Record<string, unknown>, tmdb?: Tmdb) => Promise<string | void>> = {
  dismiss: async () => undefined,
  'match-folder': async (db, p) => {
    const { dir, rootId, type, tmdbId } = p as { dir: string; rootId: string; type: 'movie' | 'tv'; tmdbId: number };
    const kind = type === 'movie' ? 'movie' : 'series';
    const aliases = [{ provider: 'tmdb', namespace: type, value: String(tmdbId) }];
    await claimFolder(db, dir, aliases); // a film kept under its folder name takes the match
    const w = await upsertWork(db, { kind, title: basename(dir), aliases, path: dir, rootFolderId: rootId });
    await enqueue(db, 'refresh-metadata', { workId: w.id }, { dedupeKey: `refresh-metadata:${w.id}` });
    await enqueue(db, 'scan-folder', { rootId, dir }, { dedupeKey: `scan-folder:${dir}` });
    return 'Matched. Muse is reading the folder now.';
  },
};

export function coreRoutes(
  app: FastifyInstance,
  { db, tmdb, agg, hasDirectTmdbKey, fetch: fetchImpl }: { db: pg.Pool; tmdb?: Tmdb; agg?: Aggregator; hasDirectTmdbKey?: boolean; fetch?: typeof fetch },
) {
  // ---------- Root folders ----------
  app.get('/api/root-folders', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view root folders' });
    const { rows } = await db.query<{ id: string; path: string; kind: 'movie' | 'series' | 'music'; works: number }>(
      `select r.id, r.path, r.kind, r.library_id as "libraryId", (select count(*) from work w where w.root_folder_id = r.id)::int as works from root_folder r order by r.path`,
    );
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const gid = typeof process.getgid === 'function' ? process.getgid() : null;
    const inContainer = isRunningInContainer();
    return Promise.all(rows.map(async (r) => {
      const probe = await probeLocalDirectory(r.path);
      let suggestedPath: string | undefined;
      if (!probe.readable) {
        suggestedPath = await suggestLocalPathForRemote(db, r.path, { kind: r.kind }).catch(() => undefined);
      }
      const error = !probe.readable
        ? formatPathProbeError(probe, { uid, gid, inContainer })
        : !probe.writable
          ? `Muse 360 can read ${r.path}, but can’t write to it${uid !== null ? ` (UID ${uid}, GID ${gid ?? uid})` : ''}. Check folder permissions${inContainer ? ' or container PUID/PGID' : ''}.`
          : undefined;
      return {
        ...r,
        exists: probe.exists,
        readable: probe.readable,
        writable: probe.writable,
        status: probe.status,
        ...(error ? { error } : {}),
        ...(suggestedPath ? { suggestedPath } : {}),
      };
    }));
  });

  app.post<{ Body: { path: string; kind: 'movie' | 'series' | 'music'; libraryId?: string } }>('/api/root-folders', {
    schema: { body: { type: 'object', required: ['path', 'kind'], additionalProperties: false, properties: { path: { type: 'string', minLength: 1 }, kind: { enum: ['movie', 'series', 'music'] }, libraryId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can add root folders' });
    if (!req.body.path.trim()) return reply.code(400).send({ error: process.platform === 'win32' ? 'Use a full path, like D:\\Media\\Movies' : 'Use a full path, like /media/movies' });
    const path = normalizeRootPath(req.body.path);
    if (!isAbsoluteCrossPlatform(path)) return reply.code(400).send({ error: process.platform === 'win32' ? 'Use a full path, like D:\\Media\\Movies' : 'Use a full path, like /media/movies' });
    const probe = await probeLocalDirectory(path);
    if (!probe.readable) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      const gid = typeof process.getgid === 'function' ? process.getgid() : null;
      return reply.code(400).send({ error: formatPathProbeError(probe, { uid, gid }), probe });
    }
    // No libraryId: a new folder joins the default library of its kind (created on first use by the database trigger),
    // and a folder that is already known stays in its library unless its kind changes.
    let row: { id: string; path: string; kind: string; libraryId: string };
    // A named library must be of this kind: checked here, because for a folder already in that library the database
    // would read the unchanged id as "none given" and quietly pick the new kind's default.
    if (req.body.libraryId) {
      const { rows: [l] } = await db.query<{ kind: string }>(`select kind from library where id = $1`, [req.body.libraryId]);
      if (l?.kind !== req.body.kind) return libraryMismatch(db, req.body.libraryId, reply);
    }
    try {
      row = (await db.query<{ id: string; path: string; kind: string; libraryId: string }>(
        `insert into root_folder (path, kind, library_id) values ($1, $2, $3)
         on conflict (path) do update set kind = excluded.kind${req.body.libraryId ? ', library_id = excluded.library_id' : ''}
         returning id, path, kind, library_id as "libraryId"`,
        [path, req.body.kind, req.body.libraryId ?? null],
      )).rows[0]!;
    } catch (err) {
      if ((err as { code?: string }).code === '23503' && req.body.libraryId) return libraryMismatch(db, req.body.libraryId, reply);
      throw err;
    }
    await enqueue(db, 'scan-root', { rootId: row.id }, { dedupeKey: `scan-root:${row.id}` });
    app.watchRoots?.();
    return reply.code(201).send(row);
  });

  /** Admin: safely remap an existing root folder (e.g. from Radarr/Sonarr `/movies`) to the path Muse sees (`/media/movies`), rewriting work & file paths atomically. */
  app.post<{ Params: { id: string }; Body: { path: string } }>('/api/root-folders/:id/remap', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', minLength: 1, maxLength: 1000 } } },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can remap root folders' });
    const newPath = normalizeRootPath(req.body.path);
    if (!newPath || !isAbsoluteCrossPlatform(newPath)) {
      return reply.code(400).send({ error: process.platform === 'win32' ? 'Use a full path, like D:\\Media\\Movies' : 'Use a full path, like /media/movies' });
    }
    const probe = await probeLocalDirectory(newPath);
    if (!probe.readable) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      const gid = typeof process.getgid === 'function' ? process.getgid() : null;
      return reply.code(400).send({ error: formatPathProbeError(probe, { uid, gid }), probe });
    }

    const client = await db.connect();
    try {
      await client.query('begin');
      const { rows: [oldRoot] } = await client.query<{ id: string; path: string; kind: string }>(
        `select id, path, kind from root_folder where id = $1 for update`,
        [req.params.id],
      );
      if (!oldRoot) {
        await client.query('rollback');
        return reply.code(404).send({ error: 'Folder not found' });
      }
      const oldPath = normalizeRootPath(oldRoot.path);
      if (oldPath === newPath) {
        await client.query('commit');
        return { id: oldRoot.id, path: oldPath, kind: oldRoot.kind, worksUpdated: 0, filesUpdated: 0, merged: false };
      }

      const { rows: [existingTarget] } = await client.query<{ id: string; path: string; kind: string; sameLibrary: boolean }>(
        `select id, path, kind, library_id = (select library_id from root_folder where id = $2) as "sameLibrary"
           from root_folder where path = $1 and id <> $2 for update`,
        [newPath, oldRoot.id],
      );
      // Merging into a folder of another library would move its titles there unasked.
      if (existingTarget && !existingTarget.sameLibrary) {
        await client.query('rollback');
        return reply.code(409).send({ error: 'That path is already a folder in another library. Move one of the two folders into the other’s library first, then remap.' });
      }
      const targetRootId = existingTarget?.id ?? oldRoot.id;
      const oldPrefix = oldPath === '/' ? '/' : `${oldPath}/`;
      const newPrefix = newPath === '/' ? '/' : `${newPath}/`;

      // Rewrite work.path + root_folder_id safely (avoiding unique work.path collisions if destination path is already owned).
      const { rows: worksToUpdate } = await client.query<{ id: string; path: string | null }>(
        `select id, path from work
         where root_folder_id = $1
            or path = $2
            or left(path, length($3)) = $3`,
        [oldRoot.id, oldPath, oldPrefix],
      );
      let worksUpdated = 0;
      for (const w of worksToUpdate) {
        let nextWorkPath = w.path;
        if (w.path === oldPath) nextWorkPath = newPath;
        else if (w.path && w.path.startsWith(oldPrefix)) nextWorkPath = newPrefix + w.path.slice(oldPrefix.length);
        if (nextWorkPath && nextWorkPath !== w.path) {
          const dup = await client.query<{ id: string }>(`select id from work where path = $1 and id <> $2 limit 1`, [nextWorkPath, w.id]);
          if (dup.rowCount) {
            await client.query(`update work set root_folder_id = $2, updated_at = now() where id = $1`, [w.id, targetRootId]);
            continue;
          }
        }
        await client.query(`update work set path = $2, root_folder_id = $3, updated_at = now() where id = $1`, [w.id, nextWorkPath, targetRootId]);
        worksUpdated++;
      }

      // Rewrite file.path prefix safely (skipping files whose new path already exists in the file table).
      const { rows: filesToUpdate } = await client.query<{ id: string; path: string }>(
        `select id, path from file where left(path, length($1)) = $1`,
        [oldPrefix],
      );
      let filesUpdated = 0;
      for (const f of filesToUpdate) {
        const nextFilePath = newPrefix + f.path.slice(oldPrefix.length);
        const dup = await client.query<{ id: string }>(`select id from file where path = $1 and id <> $2 limit 1`, [nextFilePath, f.id]);
        if (dup.rowCount) continue;
        await client.query(`update file set path = $2 where id = $1`, [f.id, nextFilePath]);
        filesUpdated++;
      }

      if (existingTarget) {
        await client.query(`delete from root_folder where id = $1`, [oldRoot.id]);
      } else {
        await client.query(`update root_folder set path = $2 where id = $1`, [oldRoot.id, newPath]);
      }

      await client.query('commit');

      // Automatically unblock downloads previously stuck on EACCES / unmounted library path errors for this folder.
      const unblockedTracked = await db.query(
        `update tracked_download td
            set state = 'import_pending', status = 'ok', stage = null, importing_started_at = null, status_messages = '[]'::jsonb, updated_at = now()
          where td.state = 'import_blocked'
            and (
              td.work_id in (select id from work where root_folder_id = $1)
              or td.status_messages::text ~* 'EACCES|EROFS|library-path-error|permission denied|isn’t mounted|not writable'
            )`,
        [targetRootId],
      ).catch(() => ({ rowCount: 0 }));
      const unblockedGrabs = await db.query(
        `update grab g
            set status = 'downloading', error = null, updated_at = now()
          where g.status = 'failed'
            and g.work_id in (select id from work where root_folder_id = $1)
            and coalesce(g.error, '') ~* 'EACCES|EROFS|permission denied|isn’t mounted|not writable|doesn’t exist'`,
        [targetRootId],
      ).catch(() => ({ rowCount: 0 }));
      const retriedDownloads = Math.max(unblockedTracked.rowCount ?? 0, unblockedGrabs.rowCount ?? 0);

      await enqueue(db, 'scan-root', { rootId: targetRootId }, { dedupeKey: `scan-root:${targetRootId}` });
      if (retriedDownloads > 0) {
        await enqueue(db, 'check-queue', {}, { dedupeKey: 'check-queue' }).catch(() => undefined);
        publish('downloads', { updatedAt: new Date().toISOString() });
      }
      app.watchRoots?.();
      await logActivity(db, {
        kind: 'config',
        message: `Remapped library folder ${oldPath} → ${newPath} (${worksUpdated} titles, ${filesUpdated} files updated${retriedDownloads > 0 ? `, ${retriedDownloads} blocked downloads queued for retry` : ''})`,
      });
      return {
        id: targetRootId,
        path: newPath,
        kind: existingTarget?.kind ?? oldRoot.kind,
        writable: probe.writable,
        worksUpdated,
        filesUpdated,
        retriedDownloads,
        merged: Boolean(existingTarget),
      };
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  app.delete<{ Params: { id: string } }>('/api/root-folders/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    const r = await db.query(`delete from root_folder where id = $1`, [req.params.id]);
    app.watchRoots?.();
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Folder not found' });
  });

  app.post<{ Params: { id: string } }>('/api/root-folders/:id/scan', { schema: { params: uuidParam } }, async (req, reply) => {
    await enqueue(db, 'scan-root', { rootId: req.params.id }, { dedupeKey: `scan-root:${req.params.id}` });
    return reply.code(202).send({ queued: true });
  });

  // Which folders are being scanned now and how far each has got, with how many titles are still waiting for their details.
  // The pages that would otherwise show an empty library poll this while a first scan runs.
  app.get('/api/library/scans', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can see folder scans' });
    const { rows } = await db.query<{ rootId: string; path: string; kind: string; state: 'queued' | 'running'; titles: number }>(
      `select r.id as "rootId", r.path, r.kind,
              case when bool_or(j.status = 'running' and j.kind = 'scan-root') then 'running' else 'queued' end as state,
              (select count(*)::int from work w where w.root_folder_id = r.id and w.status = 'active') as titles
         from root_folder r join library l on l.id = r.library_id
         join job j on j.status in ('queued', 'running') and j.run_after <= now()
                   and ((j.kind = 'scan-all' and (l.options->>'scan' is distinct from 'manual' or j.payload->>'manual' = 'true')) or (j.kind = 'scan-root' and j.payload->>'rootId' = r.id::text))
        group by r.id order by r.path`);
    const { rows: [m] } = await db.query<{ n: number }>(
      `select count(*)::int as n from job where status in ('queued', 'running') and kind in ('refresh-metadata', 'sync-episodes', 'identify-artist', 'sync-albums')`);
    return {
      // A folder is being read while it has a count (scanRoot clears it at the end); during a scan of every folder the rest wait their turn.
      folders: rows.map((r) => {
        const p = scanProgress.get(r.rootId);
        return { ...r, state: p ? 'running' as const : r.state, done: p?.done ?? null, total: p?.total ?? null };
      }),
      matching: m!.n,
    };
  });

  // ---------- Works ----------
  app.get<{ Params: { id: string } }>('/api/works/:id', { schema: { params: uuidParam } }, async (req) => {
    const allowed = scopeFor(req.user);
    const initial = await entryById(db, req.params.id, allowed);
    if (!initial) throw notFound('Title');
    let [entry = initial] = (initial.kind === 'movie' || initial.kind === 'series')
      ? await hydratePageArtwork(db, tmdb, [initial], { agg, hasDirectTmdbKey, inlineBudgetMs: 1500, inlineMax: 1 })
      : [initial];
    if (entry.kind === 'series' && (!entry.episodes || entry.episodes.total === 0)) {
      const hydrated = await hydrateSeriesEpisodes(db, tmdb, entry.id, { agg, fetch: fetchImpl, hasDirectTmdbKey });
      if (hydrated) entry = (await entryById(db, req.params.id, allowed)) ?? entry;
    }
    const id = req.params.id;
    const isAdmin = can(req.user, 'admin');
    const canManageRequests = can(req.user, 'manage_requests');
    const canManageIssues = can(req.user, 'manage_issues');
    const uid = req.user?.id ?? null;
    const [files, units, activity, requests, issues, origLang, workMeta, extIds] = await Promise.all([
      db.query(`select id, path, size::float8 as size, release_title as "releaseTitle", facts, unit_ids as "unitIds", imported_at as "importedAt", extra from file where work_id = $1 order by path`, [id]),
      db.query(
        `select u.id, u.parent_id as "parentId", u.muse_id as "museId", u.kind, u.title, u.air_date as "airDate", u.numbering, u.monitored, u.status,
                u.metadata->>'poster' as poster, u.metadata->>'still' as still, u.metadata->>'overview' as overview, (u.metadata->>'runtime')::int as runtime,
                (u.metadata->>'lengthMs')::int as "lengthMs", u.metadata->>'recordingMbid' as "recordingMbid",
                exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids)) as "hasFile"
         from unit u where u.work_id = $1 order by (u.numbering->'aired'->>'season')::int nulls first, (u.numbering->'aired'->>'episode')::int nulls first, (u.numbering->>'disc')::int nulls first, coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, (u.numbering->'track'->>'number')::int) nulls first`,
        [id],
      ),
      isAdmin
        ? db.query(`select id, at, kind, message, data from activity where work_id = $1 order by at desc limit 50`, [id])
        : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
      canManageRequests
        ? db.query(`select r.id, r.status, r.seasons, r.is_4k as "is4k", r.created_at as "createdAt", u.username from request r left join app_user u on u.id = r.user_id where r.work_id = $1 order by r.created_at desc`, [id])
        : uid
          ? db.query(`select r.id, r.status, r.seasons, r.is_4k as "is4k", r.created_at as "createdAt", u.username from request r left join app_user u on u.id = r.user_id where r.work_id = $1 and r.user_id = $2 order by r.created_at desc`, [id, uid])
          : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
      canManageIssues
        ? db.query(`select id, kind, message, status, created_at as "createdAt" from issue where work_id = $1 order by created_at desc`, [id])
        : uid
          ? db.query(`select id, kind, message, status, created_at as "createdAt" from issue where work_id = $1 and user_id = $2 order by created_at desc`, [id, uid])
          : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
      db.query<{ lang: string | null }>(
        `select s.payload->>'original_language' as lang from external_id e
         join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
         where e.work_id = $1 and e.provider = 'tmdb' and e.status = 'current' limit 1`,
        [id],
      ),
      db.query<{ metadata: Record<string, unknown>; genres: string[]; artistMbid: string | null }>(
        `select w.metadata, w.genres,
                (select e.value from external_id e where e.work_id::text = w.metadata->>'parentWorkId' and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current' limit 1) as "artistMbid"
         from work w where w.id = $1`,
        [id],
      ),
      db.query<{ provider: string; namespace: string; value: string }>(
        `select provider, namespace, value from external_id where work_id = $1 and status = 'current'`,
        [id],
      ),
    ]);
    const seasons = units.rows.filter((u) => u.kind === 'season').map((s) => ({
      ...s,
      number: s.numbering?.aired?.season,
      episodes: units.rows.filter((e) => e.parentId === s.id).map((e) => ({ ...e, number: e.numbering?.aired?.episode })),
    }));
    const tracks = units.rows
      .filter((u) => u.kind === 'track')
      .map((t) => ({
        id: t.id,
        museId: t.museId ?? null,
        title: t.title,
        disc: Number(t.numbering?.disc ?? 1),
        track: Number(t.numbering?.track ?? 0),
        lengthMs: t.lengthMs ?? null,
        recordingMbid: t.recordingMbid ?? null,
        monitored: t.monitored,
        status: t.status,
        hasFile: t.hasFile,
      }))
      .sort((a, b) => a.disc - b.disc || a.track - b.track);
    const idOf = (p: string) => extIds.rows.find((r) => r.provider === p)?.value ?? null;
    const externalIds = {
      muse: entry.museId ?? idOf('muse'),
      tmdb: idOf('tmdb') ?? (entry.tmdbId ? String(entry.tmdbId) : null),
      tvdb: idOf('tvdb'),
      imdb: idOf('imdb'),
      musicbrainz: idOf('musicbrainz') ?? entry.mbid ?? null,
    };
    const wm = workMeta.rows[0];
    const music = entry.type === 'music' && wm ? {
      mbid: entry.mbid,
      artistMbid: entry.kind === 'artist' ? entry.mbid : (wm.artistMbid ?? (wm.metadata?.artistMbid as string | undefined) ?? null),
      parentWorkId: entry.parentWorkId,
      artistName: entry.artistName,
      albumTitle: (wm.metadata?.albumTitle as string | undefined) ?? null,
      albumMbid: (wm.metadata?.albumMbid as string | undefined) ?? null,
      lengthMs: (wm.metadata?.lengthMs as number | undefined) ?? null,
      genres: wm.genres ?? [],
      edition: (wm.metadata?.edition as Record<string, unknown> | undefined) ?? null,
      releaseDate: (wm.metadata?.releaseDate as string | undefined) ?? null,
      primaryType: (wm.metadata?.primaryType as string | undefined) ?? null,
      country: (wm.metadata?.country as string | undefined) ?? null,
      begin: (wm.metadata?.begin as string | undefined) ?? null,
      end: (wm.metadata?.end as string | undefined) ?? null,
      links: (wm.metadata?.links as { label: string; url: string }[] | undefined) ?? [],
    } : null;
    let upgradeStatus: { wanted: boolean; summary: string } | null = null;
    const mainFile = files.rows.find((f) => !f.facts?.version) ?? files.rows[0];
    if (mainFile && (entry.kind === 'movie' || entry.kind === 'album' || entry.kind === 'track')) {
      const target = await targetFor(db, id).catch(() => undefined);
      if (target) {
        const current = currentFileFromRow({
          path: mainFile.path,
          releaseTitle: mainFile.releaseTitle,
          facts: mainFile.facts,
          size: mainFile.size,
          firstImportedAt: mainFile.importedAt,
          isMusic: entry.kind === 'album' || entry.kind === 'track',
        });
        const ctx = { originalLanguage: origLang.rows[0]?.lang ?? undefined };
        const wanted = upgradesWanted(current, target, ctx);
        upgradeStatus = { wanted, summary: whatWouldBeatThis(current, target, ctx) };
      }
    }
    const visibleFiles = isAdmin
      ? files.rows
      : files.rows.map((f) => ({ id: f.id, size: f.size, facts: f.facts, unitIds: f.unitIds, importedAt: f.importedAt }));
    return { entry, externalIds, files: visibleFiles, seasons, tracks, music, activity: activity.rows, requests: requests.rows, issues: issues.rows, upgradeStatus };
  });

  app.patch<{ Params: { id: string }; Body: { monitored?: boolean; targetId?: string | null; ordering?: 'aired' | 'dvd' | 'absolute'; versions?: string[]; tags?: string[]; custom?: { [K in keyof CustomDetails]?: CustomDetails[K] | null } } }>('/api/works/:id', {
    schema: { params: uuidParam, body: { type: 'object', additionalProperties: false, properties: {
      monitored: { type: 'boolean' }, targetId: { type: ['string', 'null'], format: 'uuid' }, ordering: { enum: ['aired', 'dvd', 'absolute'] },
      versions: { type: 'array', maxItems: 4, uniqueItems: true, items: { type: 'string', format: 'uuid' } },
      tags: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 40 } },
      // The admin's own details for a film or show. A value sets and locks that field; null unlocks it, and the next refresh brings the catalogue's back.
      custom: { type: 'object', additionalProperties: false, minProperties: 1, properties: {
        title: { type: ['string', 'null'], minLength: 1, maxLength: 300, pattern: '\\S' }, year: { type: ['integer', 'null'], minimum: 1870, maximum: 2200 },
        overview: { type: ['string', 'null'], minLength: 1, maxLength: 4000, pattern: '\\S' },
        poster_path: { type: ['string', 'null'], pattern: '^/[A-Za-z0-9_.-]+\\.(jpg|png|webp)$' }, backdrop_path: { type: ['string', 'null'], pattern: '^/[A-Za-z0-9_.-]+\\.(jpg|png|webp)$' },
      } },
    } } },
  }, async (req, reply) => {
    const { monitored, targetId, ordering, versions, tags, custom } = req.body;
    if (custom) {
      if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can edit a title’s details' });
      if (!Object.keys(custom).length) return reply.code(400).send({ error: 'Nothing to change' }); // unknown fields are dropped before this runs
      const set = Object.fromEntries(Object.entries(custom).filter(([, v]) => v !== null).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
      // Films and shows only: music has its own cover and edition choices. The trigger work_keep_custom puts a typed
      // title and year on the row in this same write.
      const r = await db.query(
        `update work set metadata = jsonb_set(metadata, '{custom}', (coalesce(metadata->'custom', '{}'::jsonb) - $2::text[]) || $3::jsonb), updated_at = now()
         where id = $1 and kind in ('movie', 'series')`, [req.params.id, Object.keys(custom), set]);
      if (!r.rowCount) return reply.code(400).send({ error: 'Details can be edited for films and shows' });
      publish('library', { workId: req.params.id });
    }
    if (versions) {
      if (versions.length) {
        const { rows: [wk] } = await db.query<{ kind: string }>(`select kind from work where id = $1`, [req.params.id]);
        if (!wk) throw notFound('Title');
        if (wk.kind === 'album' || wk.kind === 'track' || wk.kind === 'artist') {
          return reply.code(400).send({ error: 'Extra versions are not supported for music' });
        }
      }
      // Extra copies at other quality targets (e.g. 4K next to 1080p); each is searched and upgraded on its own.
      const known = await db.query(`select 1 from quality_target where id = any ($1::uuid[])`, [versions]);
      if (known.rowCount !== versions.length) return reply.code(400).send({ error: 'Unknown quality target' });
      await db.query(`update work set metadata = metadata || jsonb_build_object('versions', $2::jsonb) where id = $1`, [req.params.id, JSON.stringify(versions)]);
      if (versions.length) await enqueue(db, 'search-work', { workId: req.params.id }, { dedupeKey: `search-work:${req.params.id}` });
    }
    if (ordering) {
      await db.query(`update work set metadata = metadata || jsonb_build_object('ordering', $2::text) where id = $1`, [req.params.id, ordering]);
      await mapFileUnits(db, req.params.id);
    }
    const cleanTags = tags ? [...new Set(tags.map((t) => t.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '')).filter(Boolean))].slice(0, 20) : null;
    const r = await db.query(
      `update work set monitored = coalesce($2, monitored), target_id = case when $4 then $3::uuid else target_id end, tags = case when $6 then $5::text[] else tags end, updated_at = now() where id = $1 returning id`,
      [req.params.id, monitored ?? null, targetId ?? null, targetId !== undefined, cleanTags ?? [], tags !== undefined],
    );
    if (!r.rowCount) throw notFound('Title');
    if (monitored) await enqueue(db, 'search-work', { workId: req.params.id }, { dedupeKey: `search-work:${req.params.id}` });
    return entryById(db, req.params.id);
  });

  app.get('/api/tags', async () => (await db.query<{ tag: string; count: number; primaryType: 'movie' | 'tv' | 'music' }>(
    `with tagged as (
       select unnest(tags) as tag,
              case when kind = 'movie' then 'movie' when kind = 'series' then 'tv' else 'music' end as media_type
       from work where added_at is not null and status = 'active'
     ),
     per_type as (
       select tag, media_type, count(*)::int as n,
              row_number() over (partition by tag order by count(*) desc, media_type asc) as rn
       from tagged group by tag, media_type
     )
     select t.tag, count(*)::int as count, p.media_type as "primaryType"
     from tagged t join per_type p on p.tag = t.tag and p.rn = 1
     group by t.tag, p.media_type order by count desc, t.tag asc`,
  )).rows);

  /** Monitoring a season monitors its episodes too. */
  app.patch<{ Params: { id: string }; Body: { monitored: boolean } }>('/api/units/:id', {
    schema: { params: uuidParam, body: { type: 'object', required: ['monitored'], additionalProperties: false, properties: { monitored: { type: 'boolean' } } } },
  }, async (req, reply) => {
    const r = await db.query(`update unit set monitored = $2, updated_at = now() where id = $1 or parent_id = $1`, [req.params.id, req.body.monitored]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Episode not found' });
  });

  app.post<{ Params: { id: string } }>('/api/works/:id/monitor-future', { schema: { params: uuidParam } }, async (req, reply) => {
    await db.query(`update unit set monitored = (air_date is null or air_date > current_date) where work_id = $1 and kind = 'episode'`, [req.params.id]);
    return reply.code(204).send();
  });

  type MonitorPreset = 'all' | 'future' | 'missing' | 'first-season' | 'latest-season' | 'none';
  const applyMonitorPreset = async (id: string, p: MonitorPreset): Promise<number> => {
    if (p === 'all') {
      await db.query(`update unit set monitored = ((numbering->'aired'->>'season')::int > 0) where work_id = $1 and kind in ('season', 'episode')`, [id]);
    } else if (p === 'none') {
      await db.query(`update unit set monitored = false where work_id = $1 and kind in ('season', 'episode')`, [id]);
    } else if (p === 'future') {
      await db.query(`update unit set monitored = (air_date is null or air_date > current_date) where work_id = $1 and kind = 'episode'`, [id]);
      await db.query(`update unit s set monitored = exists (select 1 from unit e where e.parent_id = s.id and e.monitored) where s.work_id = $1 and s.kind = 'season'`, [id]);
    } else if (p === 'missing') {
      await db.query(`update unit u set monitored = ((u.numbering->'aired'->>'season')::int > 0 and not exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids))) where u.work_id = $1 and u.kind = 'episode'`, [id]);
      await db.query(`update unit s set monitored = exists (select 1 from unit e where e.parent_id = s.id and e.monitored) where s.work_id = $1 and s.kind = 'season'`, [id]);
    } else if (p === 'first-season' || p === 'latest-season') {
      const agg = p === 'first-season' ? 'min' : 'max';
      const { rows: [sn] } = await db.query<{ s: number | null }>(`select ${agg}((numbering->'aired'->>'season')::int) as s from unit where work_id = $1 and kind = 'season' and (numbering->'aired'->>'season')::int > 0`, [id]);
      const targetSeason = sn?.s ?? 1;
      await db.query(`update unit set monitored = ((numbering->'aired'->>'season')::int = $2) where work_id = $1 and kind in ('season', 'episode')`, [id, targetSeason]);
    }
    const r = await db.query(`update work set monitored = $2, updated_at = now() where id = $1`, [id, p !== 'none']);
    return r.rowCount ?? 0;
  };

  /** Admin: Sonarr-grade series monitoring strategies in one clean call ('all', 'future', 'missing', 'first-season', 'latest-season', 'none'). */
  app.post<{ Params: { id: string }; Body: { preset: MonitorPreset } }>('/api/works/:id/monitor-preset', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['preset'], additionalProperties: false, properties: { preset: { enum: ['all', 'future', 'missing', 'first-season', 'latest-season', 'none'] } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can change series monitoring' });
    await applyMonitorPreset(req.params.id, req.body.preset);
    forgetWanted();
    return { ok: true, preset: req.body.preset };
  });

  app.post<{ Params: { id: string } }>('/api/works/:id/search', { schema: { params: uuidParam } }, async (req, reply) => {
    // Said plainly instead of queueing a search that can find nothing.
    if (!(await db.query(`select 1 from indexer limit 1`)).rowCount) {
      return reply.code(409).send({ error: 'No indexer is set up, so there is nowhere to search. Muse organises the files already in your folders; to have it look for titles, add an indexer in Settings.' });
    }
    await enqueue(db, 'search-work', { workId: req.params.id, manual: true }, { dedupeKey: `search-work:${req.params.id}` });
    return reply.code(202).send({ queued: true });
  });

  /** Admin: inspect every file for a work with ffprobe and persist real codec/HDR/audio/subtitle MediaInfo into file.facts. */
  app.post<{ Params: { id: string } }>('/api/works/:id/probe', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can inspect media files' });
    const available = await ffprobeAvailable();
    if (!available) return reply.code(503).send({ error: 'ffprobe is not installed on this server' });
    const { rows } = await db.query<{ id: string; path: string }>(`select id, path from file where work_id = $1 order by path`, [req.params.id]);
    let probed = 0;
    for (const f of rows) {
      const info = await probeFileStreams(db, f);
      if (!info) continue;
      // Atomic JSONB merge preserves any concurrent admin edits (e.g. manual episode match) made while ffprobe ran.
      await db.query(
        `update file set facts = coalesce(facts, '{}'::jsonb) || $2::jsonb where id = $1`,
        [f.id, JSON.stringify(mediaInfoPatch(info))],
      );
      probed++;
    }
    forgetWanted();
    return { total: rows.length, probed };
  });

  /** Admin bulk operations over selected library works (Sonarr/Radarr-grade Mass Editor). */
  type BulkAction =
    | 'edit'
    | 'monitor'
    | 'unmonitor'
    | 'monitor-preset'
    | 'set-target'
    | 'set-root'
    | 'set-ordering'
    | 'rename'
    | 'search'
    | 'refresh-metadata'
    | 'notify-servers'
    | 'keep'
    | 'add-collection'
    | 'add-tag'
    | 'remove-tag'
    | 'remove';
  type BulkError = { workId: string; title?: string; error: string };

  const normalizeTagName = (raw: string) => raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '');

  const notifyServersForPaths = async (paths: string[]): Promise<number> => {
    const clean = [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
    if (!clean.length) return 0;
    const outer = clean.filter((p) => !clean.some((q) => q !== p && p.startsWith(`${q}${sep}`)));
    const { rows: servers } = await db.query<{ id: string }>(`select id from media_server`);
    if (refreshHook.refresh) {
      await refreshHook.refresh(db, outer).catch(() => undefined);
    } else if (servers.length > 0) {
      await refreshMediaServers(db, outer, fetchImpl).catch(() => undefined);
    }
    return servers.length;
  };

  const moveWorksToRoot = async (
    ids: string[],
    rootFolderId: string | null,
    moveFiles: boolean,
    notifyMediaServers: boolean,
  ): Promise<{ updated: number; movedFiles: number; notifiedServers: number; errors: BulkError[] }> => {
    let destRootPath: string | null = null;
    if (rootFolderId) {
      const { rows: [known] } = await db.query<{ path: string }>(`select path from root_folder where id = $1`, [rootFolderId]);
      if (!known) throw Object.assign(new Error('Unknown root folder'), { statusCode: 400 });
      destRootPath = resolvePath(known.path);
    }

    if (!moveFiles || !destRootPath) {
      const r = await db.query(`update work set root_folder_id = $2, updated_at = now() where id = any ($1::uuid[])`, [ids, rootFolderId ?? null]);
      return { updated: r.rowCount ?? 0, movedFiles: 0, notifiedServers: 0, errors: [] };
    }

    const SIDECAR_RE = /\.(srt|ass|ssa|vtt|sub|nfo|jpg|jpeg|png)$/i;
    const FOLDER_SIDECAR_RE = /^(poster|folder|cover|fanart|backdrop|banner|clearlogo|logo|thumb)\.(jpg|jpeg|png)$|^(tvshow|movie|album|artist)\.nfo$/i;
    const { rows: works } = await db.query<{ id: string; title: string; year: number | null; path: string | null; old_root: string | null }>(
      `select w.id, w.title, w.year, w.path, r.path as old_root
       from work w left join root_folder r on r.id = w.root_folder_id
       where w.id = any ($1::uuid[])`,
      [ids],
    );
    const touchedDirs = new Set<string>();
    const errors: BulkError[] = [];
    let updated = 0;
    let movedFiles = 0;

    const moveNoClobber = async (from: string, to: string) => {
      await mkdir(dirname(to), { recursive: true });
      try {
        await link(from, to);
        await unlink(from);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EXDEV') {
          await copyFile(from, to, fsConstants.COPYFILE_EXCL);
          await unlink(from);
        } else if (code === 'EEXIST') {
          throw Object.assign(new Error(`Destination file already exists: ${to}`), { statusCode: 409 });
        } else {
          throw err;
        }
      }
    };
    const pathExistsOnDisk = async (p: string): Promise<boolean> => {
      try {
        await lstat(p);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    };

    for (const w of works) {
      try {
        await withScannerExclusion(w.id, async () => {
          const safeFolder = w.path
            ? (w.old_root && resolvePath(w.path).startsWith(resolvePath(w.old_root) + sep)
              ? relative(resolvePath(w.old_root), resolvePath(w.path))
              : basename(w.path))
            : `${w.title.replace(/[<>:"/\\|?*]+/g, '').trim() || w.id}${w.year ? ` (${w.year})` : ''}`;
          const newWorkPath = join(destRootPath, safeFolder);
          const { rows: files } = await db.query<{ id: string; path: string }>(`select id, path from file where work_id = $1`, [w.id]);

          // Phase 1: pre-validate source stat errors and destination collisions (DB + disk) before moving anything.
          type PlannedMove = { fileId: string; from: string; to: string; sidecars: { from: string; to: string }[] };
          const planned: PlannedMove[] = [];
          const folderSidecars: { from: string; to: string }[] = [];
          const plannedDests = new Set<string>();
          const plannedSrcs = new Set<string>();
          for (const f of files) {
            const absFrom = resolvePath(f.path);
            let rel = basename(absFrom);
            if (w.path && absFrom.startsWith(resolvePath(w.path) + sep)) rel = relative(resolvePath(w.path), absFrom);
            const absTo = join(newWorkPath, rel);
            if (absTo === absFrom) continue;

            let srcStat;
            try {
              srcStat = await stat(absFrom);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
              throw err;
            }
            if (!srcStat.isFile()) continue;

            if (plannedDests.has(absTo)) {
              throw Object.assign(new Error(`Destination path collision for ${basename(absTo)}`), { statusCode: 409 });
            }
            const { rows: dup } = await db.query(`select 1 from file where path = $1 and id <> $2`, [absTo, f.id]);
            if (dup.length > 0 || (await pathExistsOnDisk(absTo))) {
              throw Object.assign(new Error(`Destination file already exists: ${basename(absTo)}`), { statusCode: 409 });
            }
            plannedDests.add(absTo);
            plannedSrcs.add(absFrom);

            // Discover matching subtitle/NFO/artwork sidecars next to the media file so they travel with it.
            const sidecars: { from: string; to: string }[] = [];
            const srcDir = dirname(absFrom);
            const dstDir = dirname(absTo);
            const stem = basename(absFrom, extname(absFrom));
            const entries = await readdir(srcDir, { withFileTypes: true }).catch(() => []);
            for (const e of entries) {
              if (!e.isFile() || !SIDECAR_RE.test(e.name) || !e.name.startsWith(`${stem}.`)) continue;
              const sFrom = join(srcDir, e.name);
              const sTo = join(dstDir, e.name);
              if (sTo === sFrom || plannedSrcs.has(sFrom)) continue;
              if (plannedDests.has(sTo) || (await pathExistsOnDisk(sTo))) {
                throw Object.assign(new Error(`Destination sidecar already exists: ${e.name}`), { statusCode: 409 });
              }
              plannedDests.add(sTo);
              plannedSrcs.add(sFrom);
              sidecars.push({ from: sFrom, to: sTo });
            }
            planned.push({ fileId: f.id, from: absFrom, to: absTo, sidecars });
          }

          // Also bring along work-folder NFO/artwork sidecars (poster.jpg, tvshow.nfo, movie.nfo, etc.) when the work has a folder.
          if (w.path && resolvePath(w.path) !== newWorkPath) {
            const oldWorkDir = resolvePath(w.path);
            const dirEntries = await readdir(oldWorkDir, { withFileTypes: true }).catch(() => []);
            for (const e of dirEntries) {
              if (!e.isFile() || !FOLDER_SIDECAR_RE.test(e.name)) continue;
              const sFrom = join(oldWorkDir, e.name);
              const sTo = join(newWorkPath, e.name);
              if (sTo === sFrom || plannedSrcs.has(sFrom) || plannedDests.has(sTo) || (await pathExistsOnDisk(sTo))) continue;
              plannedDests.add(sTo);
              plannedSrcs.add(sFrom);
              folderSidecars.push({ from: sFrom, to: sTo });
            }
          }

          // Phase 2: perform atomic no-clobber moves, then commit DB updates in a transaction; roll back files on error.
          const movedPairs: { from: string; to: string }[] = [];
          const client = await db.connect();
          try {
            for (const item of planned) {
              await moveNoClobber(item.from, item.to);
              movedPairs.push({ from: item.from, to: item.to });
              for (const sc of item.sidecars) {
                await moveNoClobber(sc.from, sc.to);
                movedPairs.push(sc);
              }
            }
            for (const sc of folderSidecars) {
              await moveNoClobber(sc.from, sc.to);
              movedPairs.push(sc);
            }
            await client.query('begin');
            for (const item of planned) {
              await client.query(`update file set path = $2 where id = $1`, [item.fileId, item.to]);
            }
            await client.query(`update work set root_folder_id = $2, path = $3, updated_at = now() where id = $1`, [w.id, rootFolderId, newWorkPath]);
            await client.query('commit');
          } catch (err) {
            await client.query('rollback').catch(() => undefined);
            for (const pair of movedPairs.reverse()) {
              await moveNoClobber(pair.to, pair.from).catch(() => undefined);
            }
            throw err;
          } finally {
            client.release();
          }

          for (const item of planned) {
            touchedDirs.add(dirname(item.from));
            touchedDirs.add(dirname(item.to));
            movedFiles++;
            if (w.old_root) await removeEmptyFolders(dirname(item.from), resolvePath(w.old_root)).catch(() => undefined);
          }
          if (w.path && w.old_root && folderSidecars.length) {
            await removeEmptyFolders(resolvePath(w.path), resolvePath(w.old_root)).catch(() => undefined);
          }
          updated++;
        });
      } catch (err) {
        errors.push({ workId: w.id, title: w.title, error: err instanceof Error ? err.message : String(err) });
      }
    }

    let notifiedServers = 0;
    if (notifyMediaServers && touchedDirs.size) {
      notifiedServers = await notifyServersForPaths([...touchedDirs]);
    }
    return { updated, movedFiles, notifiedServers, errors };
  };

  app.post<{
    Body: {
      workIds: string[];
      action: BulkAction;
      monitored?: boolean;
      targetId?: string | null;
      rootFolderId?: string | null;
      moveFiles?: boolean;
      preset?: MonitorPreset;
      ordering?: 'aired' | 'dvd' | 'absolute';
      collectionId?: string;
      tag?: string;
      addTags?: string[];
      removeTags?: string[];
      notifyMediaServers?: boolean;
      deleteFiles?: boolean;
    };
  }>('/api/works/bulk', {
    schema: {
      body: {
        type: 'object',
        required: ['workIds', 'action'],
        additionalProperties: false,
        properties: {
          workIds: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'string', format: 'uuid' } },
          action: {
            enum: [
              'edit', 'monitor', 'unmonitor', 'monitor-preset', 'set-target', 'set-root', 'set-ordering',
              'rename', 'search', 'refresh-metadata', 'notify-servers', 'keep', 'add-collection', 'add-tag', 'remove-tag', 'remove',
            ],
          },
          monitored: { type: 'boolean' },
          targetId: { type: ['string', 'null'], format: 'uuid' },
          rootFolderId: { type: ['string', 'null'], format: 'uuid' },
          moveFiles: { type: 'boolean' },
          preset: { enum: ['all', 'future', 'missing', 'first-season', 'latest-season', 'none'] },
          ordering: { enum: ['aired', 'dvd', 'absolute'] },
          collectionId: { type: 'string', format: 'uuid' },
          tag: { type: 'string', minLength: 1, maxLength: 40 },
          addTags: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 40 } },
          removeTags: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 40 } },
          notifyMediaServers: { type: 'boolean' },
          deleteFiles: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run bulk actions' });
    const ids = [...new Set(req.body.workIds)];
    const { action } = req.body;
    const shouldNotify = req.body.notifyMediaServers !== false;
    let updated = 0;
    let movedFiles = 0;
    let notifiedServers = 0;
    const errors: BulkError[] = [];

    if (action === 'edit') {
      const hasPreset = req.body.preset !== undefined;
      const hasMonitored = req.body.monitored !== undefined;
      const hasTarget = req.body.targetId !== undefined;
      const hasRoot = req.body.rootFolderId !== undefined;
      const hasOrdering = req.body.ordering !== undefined;
      const addTags = [...new Set((req.body.addTags ?? []).map(normalizeTagName).filter(Boolean))];
      const removeTags = [...new Set((req.body.removeTags ?? []).map(normalizeTagName).filter(Boolean))];
      if (!hasPreset && !hasMonitored && !hasTarget && !hasRoot && !hasOrdering && !addTags.length && !removeTags.length) {
        return reply.code(400).send({ error: 'Choose at least one field to change' });
      }
      if (hasTarget && req.body.targetId) {
        const known = await db.query(`select 1 from quality_target where id = $1`, [req.body.targetId]);
        if (!known.rowCount) return reply.code(400).send({ error: 'Unknown quality target' });
      }
      if (hasRoot && req.body.rootFolderId) {
        const known = await db.query(`select 1 from root_folder where id = $1`, [req.body.rootFolderId]);
        if (!known.rowCount) return reply.code(400).send({ error: 'Unknown root folder' });
      }
      if (hasPreset && req.body.preset) {
        let count = 0;
        for (const id of ids) count += await applyMonitorPreset(id, req.body.preset);
        updated = Math.max(updated, count);
      } else if (hasMonitored) {
        const r = await db.query(`update work set monitored = $2, updated_at = now() where id = any ($1::uuid[])`, [ids, req.body.monitored]);
        updated = Math.max(updated, r.rowCount ?? 0);
      }
      if (hasTarget) {
        const r = await db.query(`update work set target_id = $2, updated_at = now() where id = any ($1::uuid[])`, [ids, req.body.targetId ?? null]);
        updated = Math.max(updated, r.rowCount ?? 0);
      }
      if (hasOrdering && req.body.ordering) {
        const { rows: seriesRows } = await db.query<{ id: string }>(
          `update work set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('ordering', $2::text), updated_at = now()
           where id = any ($1::uuid[]) and kind = 'series' returning id`,
          [ids, req.body.ordering],
        );
        for (const s of seriesRows) await mapFileUnits(db, s.id).catch(() => undefined);
        updated = Math.max(updated, seriesRows.length);
      }
      for (const tag of addTags) {
        const r = await db.query(
          `update work set tags = (select array_agg(distinct t order by t) from unnest(array_append(tags, $2)) t), updated_at = now() where id = any ($1::uuid[])`,
          [ids, tag],
        );
        updated = Math.max(updated, r.rowCount ?? 0);
      }
      for (const tag of removeTags) {
        const r = await db.query(`update work set tags = array_remove(tags, $2), updated_at = now() where id = any ($1::uuid[])`, [ids, tag]);
        updated = Math.max(updated, r.rowCount ?? 0);
      }
      if (hasRoot) {
        const res = await moveWorksToRoot(ids, req.body.rootFolderId ?? null, Boolean(req.body.moveFiles), shouldNotify);
        updated = Math.max(updated, res.updated);
        movedFiles += res.movedFiles;
        notifiedServers = Math.max(notifiedServers, res.notifiedServers);
        errors.push(...res.errors);
      }
      if (req.body.notifyMediaServers === true && !notifiedServers) {
        const { rows: fileDirs } = await db.query<{ p: string }>(`select path as p from file where work_id = any ($1::uuid[])`, [ids]);
        const { rows: workDirs } = await db.query<{ p: string }>(`select path as p from work where id = any ($1::uuid[]) and path is not null`, [ids]);
        const dirs = [...fileDirs.map((r) => dirname(r.p)), ...workDirs.map((r) => r.p)];
        if (dirs.length) notifiedServers = await notifyServersForPaths(dirs);
      }
    } else if (action === 'monitor' || action === 'unmonitor') {
      const r = await db.query(`update work set monitored = $2, updated_at = now() where id = any ($1::uuid[])`, [ids, action === 'monitor']);
      updated = r.rowCount ?? 0;
    } else if (action === 'monitor-preset') {
      if (!req.body.preset) return reply.code(400).send({ error: 'Pick a monitoring preset first' });
      for (const id of ids) updated += await applyMonitorPreset(id, req.body.preset);
    } else if (action === 'set-target') {
      if (req.body.targetId) {
        const known = await db.query(`select 1 from quality_target where id = $1`, [req.body.targetId]);
        if (!known.rowCount) return reply.code(400).send({ error: 'Unknown quality target' });
      }
      const r = await db.query(`update work set target_id = $2, updated_at = now() where id = any ($1::uuid[])`, [ids, req.body.targetId ?? null]);
      updated = r.rowCount ?? 0;
    } else if (action === 'set-ordering') {
      if (!req.body.ordering) return reply.code(400).send({ error: 'Pick an episode ordering first' });
      const { rows: seriesRows } = await db.query<{ id: string }>(
        `update work set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('ordering', $2::text), updated_at = now()
         where id = any ($1::uuid[]) and kind = 'series' returning id`,
        [ids, req.body.ordering],
      );
      for (const s of seriesRows) await mapFileUnits(db, s.id).catch(() => undefined);
      updated = seriesRows.length;
    } else if (action === 'set-root') {
      const res = await moveWorksToRoot(ids, req.body.rootFolderId ?? null, Boolean(req.body.moveFiles), shouldNotify);
      updated = res.updated;
      movedFiles = res.movedFiles;
      notifiedServers = res.notifiedServers;
      errors.push(...res.errors);
    } else if (action === 'rename') {
      const res = await applyLibraryRename(db, ids, { notifyMediaServers: shouldNotify });
      updated = res.works;
      movedFiles = res.renamed;
      if (shouldNotify && res.touchedDirs.length) {
        const { rows: servers } = await db.query<{ id: string }>(`select id from media_server`);
        notifiedServers = servers.length;
      }
    } else if (action === 'search') {
      const r = await db.query(
        `insert into job (kind, payload, run_after, dedupe_key, priority)
         select 'search-work', jsonb_build_object('workId', id, 'manual', true), now() + make_interval(secs => (n - 1) * 5), 'search-work:' || id, -3
         from unnest($1::uuid[]) with ordinality as t(id, n)
         on conflict (dedupe_key) where dedupe_key is not null and status in ('queued', 'running') do nothing`,
        [ids],
      );
      updated = r.rowCount ?? 0;
    } else if (action === 'refresh-metadata') {
      const { rows: works } = await db.query<{ id: string; kind: string }>(`select id, kind from work where id = any ($1::uuid[])`, [ids]);
      let idx = 0;
      for (const w of works) {
        const runAfter = new Date(Date.now() + idx * 1500);
        idx++;
        if (w.kind === 'artist') {
          await enqueue(db, 'sync-albums', { workId: w.id }, { dedupeKey: `sync-albums:${w.id}`, runAfter, priority: -2 });
        } else if (w.kind === 'album') {
          await enqueue(db, 'sync-album-tracks', { workId: w.id }, { dedupeKey: `sync-album-tracks:${w.id}`, runAfter, priority: -2 });
        } else {
          await enqueue(db, 'refresh-metadata', { workId: w.id, force: true }, { dedupeKey: `refresh-metadata:${w.id}`, runAfter, priority: -2 });
        }
        updated++;
      }
    } else if (action === 'notify-servers') {
      const { rows: fileDirs } = await db.query<{ p: string }>(`select path as p from file where work_id = any ($1::uuid[])`, [ids]);
      const { rows: workDirs } = await db.query<{ p: string }>(`select path as p from work where id = any ($1::uuid[]) and path is not null`, [ids]);
      const dirs = [...fileDirs.map((r) => dirname(r.p)), ...workDirs.map((r) => r.p)];
      notifiedServers = await notifyServersForPaths(dirs);
      updated = ids.length;
    } else if (action === 'keep') {
      for (const id of ids) {
        await db.query(
          `insert into retention_item (work_id, status, expires_at, reason, updated_at) values ($1, 'kept', now(), 'Protected via bulk action', now())
           on conflict (work_id) do update set status = 'kept', reason = excluded.reason, updated_at = now()`,
          [id],
        );
      }
      updated = ids.length;
    } else if (action === 'add-collection') {
      if (!req.body.collectionId) return reply.code(400).send({ error: 'Pick a smart collection first' });
      const { rows: [col] } = await db.query<{ rules: { workIds?: string[] } }>(`select rules from smart_collection where id = $1`, [req.body.collectionId]);
      if (!col) return reply.code(404).send({ error: 'Smart collection not found' });
      const merged = [...new Set([...(col.rules?.workIds ?? []), ...ids])];
      await db.query(`update smart_collection set rules = rules || jsonb_build_object('workIds', $2::jsonb) where id = $1`, [req.body.collectionId, JSON.stringify(merged)]);
      updated = ids.length;
    } else if (action === 'add-tag' || action === 'remove-tag') {
      const clean = normalizeTagName(req.body.tag ?? '');
      if (!clean) return reply.code(400).send({ error: 'Enter a tag name first' });
      const r = action === 'add-tag'
        ? await db.query(`update work set tags = (select array_agg(distinct t order by t) from unnest(array_append(tags, $2)) t), updated_at = now() where id = any ($1::uuid[])`, [ids, clean])
        : await db.query(`update work set tags = array_remove(tags, $2), updated_at = now() where id = any ($1::uuid[])`, [ids, clean]);
      updated = r.rowCount ?? 0;
    } else if (action === 'remove') {
      const deleteFiles = Boolean(req.body.deleteFiles);
      const touchedDirs = new Set<string>();
      for (const id of ids) {
        try {
          if (deleteFiles) {
            const { rows: [w] } = await db.query<{ title: string }>(`select title from work where id = $1`, [id]);
            const { rows: files } = await db.query<{ path: string; root: string | null }>(
              `select f.path, r.path as root from file f join work w on w.id = f.work_id left join root_folder r on r.id = w.root_folder_id where f.work_id = $1`,
              [id],
            );
            for (const f of files) {
              await recycle(db, f.path, f.root);
              touchedDirs.add(dirname(f.path));
              if (f.root) await removeEmptyFolders(dirname(f.path), resolvePath(f.root)).catch(() => undefined);
              movedFiles++;
            }
            await db.query(`delete from file where work_id = $1`, [id]);
            await db.query(`delete from retention_item where work_id = $1`, [id]);
            await removeFromLibrary(db, id);
            void dispatchAutomationHooks(db, { event: 'delete', workId: id, title: w?.title, message: `Removed ${w?.title ?? 'title'} (${files.length} files)` }).catch(() => undefined);
            updated++;
          } else {
            const removed = await removeFromLibrary(db, id);
            if (removed) updated++;
          }
        } catch (err) {
          errors.push({ workId: id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (deleteFiles && shouldNotify && touchedDirs.size) {
        notifiedServers = await notifyServersForPaths([...touchedDirs]);
      }
    }

    forgetWanted();
    const parts = [
      `Applied “${action}” to ${updated} ${updated === 1 ? 'title' : 'titles'}`,
      movedFiles ? `(${movedFiles} files ${action === 'remove' ? 'recycled' : 'moved/renamed'})` : '',
      notifiedServers ? `(notified ${notifiedServers} media ${notifiedServers === 1 ? 'server' : 'servers'})` : '',
    ].filter(Boolean).join(' ');
    await logActivity(db, { kind: 'bulk-action', message: parts, data: { action, count: updated, movedFiles, notifiedServers, errorCount: errors.length } });
    return {
      ok: true,
      action,
      updated,
      ...(movedFiles ? { movedFiles } : {}),
      ...(notifiedServers ? { notifiedServers } : {}),
      ...(errors.length ? { errors } : {}),
    };
  });

  // ---------- Library health: what MUSE can't fully account for ----------
  const libraryHealth = shared(async () => {
    const [unidentified, unmapped, orphaned, folders, duplicates] = await Promise.all([
      db.query(`select w.id, w.title, w.year, w.kind, w.path from work w where w.added_at is not null and w.status = 'active'
                and not exists (select 1 from external_id e where e.work_id = w.id and e.status = 'current' and e.provider in ('tmdb', 'tvdb', 'musicbrainz')) order by w.title limit 200`),
      db.query(`select f.id, f.path, w.id as "workId", w.title from file f join work w on w.id = f.work_id
                where w.kind in ('series', 'album') and cardinality(f.unit_ids) = 0 and f.extra is null order by w.title, f.path limit 200`),
      db.query(`select u.id, u.title, u.numbering, w.id as "workId", w.title as "workTitle" from unit u join work w on w.id = u.work_id
                where u.status = 'orphaned' and exists (select 1 from file f where u.id = any (f.unit_ids)) order by w.title limit 200`),
      db.query<{ id: string; title: string; path: string }>(`select id, title, path from work where added_at is not null and path is not null order by title`),
      db.query<DupCandidate>(`select w.id, w.kind, w.title, w.year, w.path, (select count(*)::int from file f where f.work_id = w.id) as files,
                exists (select 1 from external_id e where e.work_id = w.id and e.status = 'current') as identified
                from work w where w.added_at is not null and w.status = 'active' order by w.added_at`),
    ]);
    // One directory listing per parent folder (a few per library), not a stat per title: 100k stats on a NAS take minutes.
    const missing: typeof folders.rows = [];
    for (const [dir, ws] of Map.groupBy(folders.rows, (w) => dirname(w.path))) {
      if (missing.length >= 200) break; // only 200 are shown: don't stat tens of thousands of absent folders
      const names = await readdir(dir).then((n) => new Set(n)).catch(() => undefined);
      if (!names) { missing.push(...ws); continue; }
      // Not listed under that exact name: confirm with stat (case-insensitive drives).
      for (const w of ws) {
        if (missing.length >= 200) break;
        if (!names.has(basename(w.path)) && !(await stat(w.path).catch(() => undefined))) missing.push(w);
      }
    }
    return { unidentified: unidentified.rows, unmappedFiles: unmapped.rows, orphanedEpisodes: orphaned.rows, missingFolders: missing.slice(0, 200), duplicates: possibleDuplicates(duplicates.rows).slice(0, 200).map((g) => g.map(({ kind: _, ...w }) => w)) };
  });
  app.get('/api/library/health', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view library health' });
    return libraryHealth();
  });

  /** Cleanup: extra copies of the same movie or episode, on disk or in Plex and Jellyfin, and which one stays. */
  const duplicateCopies = shared(() => findDuplicates(db));
  app.get('/api/library/duplicates', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view library duplicates' });
    const groups = await duplicateCopies();
    return { groups, freeableBytes: groups.reduce((n, g) => n + g.remove.reduce((m, c) => m + c.size, 0), 0) };
  });
  /** Moves the extra copies to the recycle folder (all, or just `paths`); the best copy always stays. Undoable from Activity. */
  app.post<{ Body: { paths?: string[] } }>('/api/library/duplicates/clean', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { paths: { type: 'array', maxItems: 10_000, items: { type: 'string', minLength: 1 } } } } },
  }, async (req) => removeDuplicates(db, req.body?.paths));

  /** Folds another copy of the same title into this one (undoable from Activity). */
  app.post<{ Params: { id: string }; Body: { from: string } }>('/api/works/:id/merge', {
    schema: { params: uuidParam, body: { type: 'object', required: ['from'], additionalProperties: false, properties: { from: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    const { rows } = await db.query<{ id: string; kind: string }>(`select id, kind from work where id = any ($1::uuid[]) and status = 'active'`, [[req.params.id, req.body.from]]);
    if (rows.length !== 2 || req.params.id === req.body.from) return reply.code(404).send({ error: 'Pick two different titles in your library' });
    if (rows[0]!.kind !== rows[1]!.kind) return reply.code(400).send({ error: 'Only titles of the same kind can be merged' });
    const { mergeWorks } = await import('./changes.ts'); // changes.ts imports this module
    await mergeWorks(db, req.body.from, req.params.id, 'merged by hand');
    return reply.code(204).send();
  });

  /** Manual match: point a file at episodes or tracks by hand. Kept on later scans. */
  /**
   * A file that was filed under the wrong title goes to the right one: it is moved into that title's folder and named
   * like its other files, by the same import that brings in loose files. ponytail: the old title forgets the file at
   * once; if the move fails the file is still on disk and the next scan of its folder finds it again.
   */
  app.post<{ Params: { id: string }; Body: { workId: string; season?: number; episodes?: number[] } }>('/api/files/:id/move', {
    schema: { params: uuidParam, body: { type: 'object', required: ['workId'], additionalProperties: false, properties: {
      workId: { type: 'string', format: 'uuid' }, season: { type: 'integer', minimum: 0 }, episodes: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'integer', minimum: 0 } },
    } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can move a file to another title' });
    const { rows: [f] } = await db.query<{ work_id: string; path: string; extra: string | null; facts: Parameters<typeof moveRefused>[1]['facts'] }>(`select work_id, path, extra, facts from file where id = $1`, [req.params.id]);
    if (!f) return reply.code(404).send({ error: 'File not found' });
    if (f.extra) return reply.code(400).send({ error: 'A trailer or other extra belongs to the folder it is in. Move it into the other title’s folder and scan the library' });
    const { rows: [to] } = await db.query<{ title: string; kind: string }>(`select title, kind from work where id = $1 and status = 'active' and kind in ('movie', 'series')`, [req.body.workId]);
    if (!to || req.body.workId === f.work_id) return reply.code(400).send({ error: 'Choose another film or show in the library' });
    if (to.kind === 'series' && !req.body.episodes?.length) return reply.code(400).send({ error: 'Say which season and episode this file is' });
    const item = { fileId: req.params.id, path: f.path, workId: req.body.workId, ...(to.kind === 'series' ? { season: req.body.season ?? 1, episodes: req.body.episodes } : {}) };
    const no = await moveRefused(db, { ...item, facts: f.facts });
    if (no) return reply.code(409).send({ error: no });
    await enqueue(db, 'import-files', { items: [item], mode: 'move' }, { priority: 10, dedupeKey: `move:${req.params.id}` });
    return reply.code(202).send({ queued: true, title: to.title });
  });

  app.patch<{ Params: { id: string }; Body: { unitIds: string[] } }>('/api/files/:id', {
    schema: { params: uuidParam, body: { type: 'object', required: ['unitIds'], additionalProperties: false, properties: { unitIds: { type: 'array', items: { type: 'string', format: 'uuid' } } } } },
  }, async (req, reply) => {
    const { rows: [f] } = await db.query<{ work_id: string }>(`select work_id from file where id = $1`, [req.params.id]);
    if (!f) return reply.code(404).send({ error: 'File not found' });
    const { rows: units } = await db.query<{ id: string; season: number | null; episode: number | null }>(
      `select id, (numbering->'aired'->>'season')::int as season, (numbering->'aired'->>'episode')::int as episode from unit where work_id = $1 and id = any ($2::uuid[])`, [f.work_id, req.body.unitIds]);
    if (units.length !== req.body.unitIds.length) return reply.code(400).send({ error: 'Those episodes belong to another title' });
    // Episodes: rewrite the stored facts so mapping stays consistent; anything else is pinned.
    const eps = units.filter((u) => u.episode !== null);
    const facts = eps.length === units.length && units.length
      ? { season: eps[0]!.season, episodes: eps.map((u) => u.episode), manual: true }
      : { manual: true };
    await db.query(`update file set unit_ids = $2, facts = facts || $3::jsonb where id = $1`, [req.params.id, req.body.unitIds, facts]);
    await logActivity(db, { kind: 'matched', workId: f.work_id, message: `Matched a file by hand to ${units.length} ${units.length === 1 ? 'item' : 'items'}` });
    return reply.code(204).send();
  });

  /** Identify a title by hand with a TMDB ID, MusicBrainz ID, or canonical MuseID (search results in the UI supply it). */
  app.post<{ Params: { id: string }; Body: { type: 'movie' | 'tv' | 'artist' | 'album'; tmdbId?: number; mbid?: string; museId?: string } }>('/api/works/:id/match', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['type'],
        additionalProperties: false,
        properties: {
          type: { enum: ['movie', 'tv', 'artist', 'album'] },
          tmdbId: { type: 'integer' },
          mbid: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' },
          museId: { type: 'string', pattern: '^ms_(m|s|ar|al|tr)_[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}$' },
        },
      },
    },
  }, async (req, reply) => {
    const rawMuseId = req.body.museId?.trim();
    const normMuseId = rawMuseId
      ? rawMuseId.replace(/^(ms_(?:m|s|ar|al|tr)_)([0-9A-HJKMNP-TV-Z]{26})$/i, (_m, p: string, u: string) => `${p.toLowerCase()}${u.toUpperCase()}`)
      : null;

    if (req.body.type === 'artist' || req.body.type === 'album') {
      if (!req.body.mbid && !normMuseId) return reply.code(400).send({ error: 'Pick a MusicBrainz or MuseID match first' });
      const ns = req.body.type === 'artist' ? 'artist' : 'release_group';
      const museNs = req.body.type;
      const mbid = req.body.mbid?.toLowerCase();
      const client = await db.connect();
      try {
        await client.query('begin');
        const { rows: [work] } = await client.query<{ id: string }>(`select id from work where id = $1 for update`, [req.params.id]);
        if (!work) { await client.query('rollback'); return reply.code(404).send({ error: 'Not found' }); }
        if (normMuseId) {
          const { rows: [mOwner] } = await client.query<{ id: string }>(
            `select id from work where lower(muse_id) = lower($1) and id <> $2 and status <> 'merged' limit 1`,
            [normMuseId, req.params.id],
          );
          if (mOwner) {
            await client.query('rollback');
            return reply.code(409).send({ error: 'Another item in your library already has that MuseID match. Merge the two under Library health.' });
          }
        }
        if (mbid) {
          const { rows: [owner] } = await client.query<{ work_id: string | null; value: string }>(
            `select work_id, value from external_id where provider = 'musicbrainz' and namespace = $1 and lower(value) = $2 for update`,
            [ns, mbid],
          );
          if (owner?.work_id && owner.work_id !== req.params.id) {
            await client.query('rollback');
            return reply.code(409).send({ error: 'Another item in your library already has that MusicBrainz match. Merge the two under Library health.' });
          }
          await client.query(
            `delete from external_id where work_id = $1 and provider = 'musicbrainz' and namespace = $2 and status = 'current' and lower(value) <> $3`,
            [req.params.id, ns, mbid],
          );
          if (owner) {
            await client.query(
              `update external_id set work_id = $1, status = 'current', redirect_to = null where provider = 'musicbrainz' and namespace = $2 and value = $3`,
              [req.params.id, ns, owner.value],
            );
          } else {
            await client.query(
              `insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', $1, $2, $3) on conflict do nothing`,
              [ns, mbid, req.params.id],
            );
          }
        }
        // Clear any stale MuseID binding on re-match; attach the new MuseID only if explicitly provided.
        await client.query(`delete from external_id where work_id = $1 and provider = 'muse'`, [req.params.id]);
        await client.query(`update work set muse_id = $2, updated_at = now() where id = $1`, [req.params.id, normMuseId]);
        if (normMuseId) {
          await client.query(
            `insert into external_id (provider, namespace, value, work_id) values ('muse', $1, $2, $3)
             on conflict (provider, namespace, value) do update set work_id = excluded.work_id, status = 'current', redirect_to = null`,
            [museNs, normMuseId, req.params.id],
          );
        }
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw err;
      } finally {
        client.release();
      }
      if (req.body.type === 'artist') await enqueue(db, 'sync-albums', { workId: req.params.id }, { dedupeKey: `sync-albums:${req.params.id}` });
      else await enqueue(db, 'sync-album-tracks', { workId: req.params.id }, { dedupeKey: `sync-album-tracks:${req.params.id}` });
      return reply.code(202).send({ queued: true });
    }

    if (!req.body.tmdbId && !normMuseId) return reply.code(400).send({ error: 'Pick a TMDB or MuseID match first' });
    const museNs = req.body.type === 'movie' ? 'movie' : 'series';
    const client = await db.connect();
    try {
      await client.query('begin');
      const { rows: [work] } = await client.query<{ id: string }>(`select id from work where id = $1 for update`, [req.params.id]);
      if (!work) { await client.query('rollback'); return reply.code(404).send({ error: 'Not found' }); }
      if (normMuseId) {
        const { rows: [mOwner] } = await client.query<{ id: string }>(
          `select id from work where lower(muse_id) = lower($1) and id <> $2 and status <> 'merged' limit 1`,
          [normMuseId, req.params.id],
        );
        if (mOwner) {
          await client.query('rollback');
          return reply.code(409).send({ error: 'Another title in your library already has that MuseID match. Merge the two under Library health.' });
        }
      }
      if (req.body.tmdbId) {
        const tmdbVal = String(req.body.tmdbId);
        const { rows: [owner] } = await client.query<{ work_id: string | null }>(
          `select work_id from external_id where provider = 'tmdb' and namespace in ($1, $2) and value = $3 for update`,
          [req.body.type, museNs, tmdbVal],
        );
        if (owner?.work_id && owner.work_id !== req.params.id) {
          await client.query('rollback');
          return reply.code(409).send({ error: 'Another title in your library already has that match. Merge the two under Library health.' });
        }
        // Remove stale TMDB bindings for this work so the new match takes effect cleanly.
        await client.query(
          `delete from external_id where work_id = $1 and provider = 'tmdb' and value <> $2`,
          [req.params.id, tmdbVal],
        );
        await client.query(
          `insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', $1, $2, $3, 'current')
           on conflict (provider, namespace, value) do update set work_id = excluded.work_id, status = 'current', redirect_to = null`,
          [req.body.type, tmdbVal, req.params.id],
        );
      }
      // Clear stale MuseID so re-match never stays pinned to the previous title's MuseID.
      await client.query(`delete from external_id where work_id = $1 and provider = 'muse'`, [req.params.id]);
      await client.query(`update work set muse_id = $2, updated_at = now() where id = $1`, [req.params.id, normMuseId]);
      if (normMuseId) {
        await client.query(
          `insert into external_id (provider, namespace, value, work_id, status) values ('muse', $1, $2, $3, 'current')
           on conflict (provider, namespace, value) do update set work_id = excluded.work_id, status = 'current', redirect_to = null`,
          [museNs, normMuseId, req.params.id],
        );
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    // A film kept under its folder name had a notice asking for this match.
    const { rows: [at] } = await db.query<{ path: string | null }>(`select path from work where id = $1`, [req.params.id]);
    if (at?.path) await resolve(db, `unmatched:${at.path}`);
    await enqueue(db, 'refresh-metadata', { workId: req.params.id, force: true }, { dedupeKey: `refresh-metadata:${req.params.id}` });
    if (req.body.type === 'tv') await enqueue(db, 'sync-episodes', { workId: req.params.id, force: true }, { dedupeKey: `sync-episodes:${req.params.id}` });
    return reply.code(202).send({ queued: true });
  });

  /** Admin: force-refresh a single work's metadata directly from canonical MuseID / TMDB / MusicBrainz. */
  app.post<{ Params: { id: string } }>('/api/works/:id/refresh', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can refresh work metadata' });
    const { rows: [w] } = await db.query<{ kind: string }>(`select kind from work where id = $1`, [req.params.id]);
    if (!w) throw notFound('Title');
    if (w.kind === 'movie' || w.kind === 'series') {
      await refreshMetadata(db, tmdb, req.params.id, agg, { hasDirectTmdbKey, fetch: fetchImpl, force: true });
      const refreshed = await entryById(db, req.params.id, scopeFor(req.user));
      return { ok: true, entry: refreshed ?? null };
    }
    if (w.kind === 'artist') {
      await enqueue(db, 'sync-albums', { workId: req.params.id }, { dedupeKey: `sync-albums:${req.params.id}` });
      return reply.code(202).send({ ok: true, queued: true });
    }
    if (w.kind === 'album') {
      await enqueue(db, 'sync-album-tracks', { workId: req.params.id }, { dedupeKey: `sync-album-tracks:${req.params.id}` });
      return reply.code(202).send({ ok: true, queued: true });
    }
    return { ok: true };
  });

  /** Admin: write Kodi / Jellyfin .nfo sidecar file(s) with canonical MuseID + crosswalk IDs for a single work. */
  app.post<{ Params: { id: string } }>('/api/works/:id/nfo', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can write .nfo sidecars' });
    const res = await writeWorkNfoSidecars(db, req.params.id);
    if (res.written.length > 0) {
      await logActivity(db, { kind: 'nfo', workId: req.params.id, message: `Wrote ${res.written.length} .nfo sidecar${res.written.length === 1 ? '' : 's'}` });
    }
    return res;
  });

  /** Admin: bulk export Kodi / Jellyfin .nfo sidecars across library works with local folders/files. */
  app.post<{ Body?: { kind?: 'movie' | 'series' | 'artist' | 'album'; limit?: number } }>('/api/library/export-nfo', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: {
          kind: { enum: ['movie', 'series', 'artist', 'album'] },
          limit: { type: 'integer', minimum: 1, maximum: 25000 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can export .nfo sidecars' });
    const res = await exportLibraryNfoSidecars(db, req.body ?? {});
    if (res.filesWritten > 0) {
      await logActivity(db, { kind: 'nfo', message: `Exported ${res.filesWritten} .nfo sidecars across ${res.works} titles` });
    }
    return res;
  });

  /** Canonical MuseID coverage percentages across Movies, Series, Episodes, Artists, and Albums. */
  app.get('/api/system/muse-id/stats', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view MuseID stats' });
    const [stats, linkJob] = await Promise.all([museIdCoverageStats(db), getMuseIdLinkState(db)]);
    return { ...stats, linkJob };
  });

  /** Admin: run a zero-quota cacheOnly MuseID linkage sweep across existing library works and episodes. */
  app.post<{ Body?: { maxBatches?: number; kinds?: ('movie' | 'series' | 'artist' | 'album')[] } }>('/api/system/muse-id/backfill', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: {
          maxBatches: { type: 'integer', minimum: 1, maximum: 200 },
          kinds: { type: 'array', items: { enum: ['movie', 'series', 'artist', 'album'] }, maxItems: 4 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can link library MuseIDs' });
    if (req.body?.kinds?.length || req.body?.maxBatches !== undefined) {
      const result = await linkLibraryMuseIds(db, agg, {
        maxBatches: req.body?.maxBatches ?? 40,
        kinds: req.body?.kinds,
      });
      const stats = await museIdCoverageStats(db);
      if (result.linked > 0) {
        await logActivity(db, { kind: 'muse-id', message: `Linked ${result.linked.toLocaleString()} titles to canonical MuseIDs (zero upstream quota)` });
      }
      return { ...result, stats };
    }
    const tick = await runMuseIdLinkTick(db, agg, {
      reset: true,
      workBatches: 10,
      episodeBatches: 10,
      pauseMs: 15,
    });
    let backgroundQueued = false;
    if (tick.state?.running && tick.state.sweepId) {
      await enqueue(
        db,
        'link-muse-ids',
        { sweepId: tick.state.sweepId },
        { dedupeKey: `link-muse-ids:${tick.state.sweepId}`, priority: 5 },
      );
      backgroundQueued = true;
    }
    const stats = await museIdCoverageStats(db);
    return {
      checked: tick.tickWorksChecked,
      linked: tick.tickWorksLinked,
      episodesLinked: tick.tickEpisodesLinked,
      remaining: Math.max(0, (stats.movies.total - stats.movies.linked) + (stats.series.total - stats.series.linked) + (stats.artists.total - stats.artists.linked) + (stats.albums.total - stats.albums.linked)),
      byKind: tick.tickByKind,
      backgroundQueued,
      linkJob: tick.state,
      stats,
    };
  });

  // ---------- Activity, attention, live events ----------
  app.get<{ Querystring: { before?: string; limit?: string; kind?: string; q?: string } }>('/api/activity', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view system activity' });
    const kind = req.query.kind?.trim() || null;
    const q = req.query.q?.trim() ? `%${req.query.q.trim()}%` : null;
    return (await db.query(
      `select a.id, a.at, a.kind, a.work_id as "workId", w.title, a.message, a.data, a.undo is not null as undoable
       from activity a left join work w on w.id = a.work_id
       where ($1::bigint is null or a.id < $1)
         and ($2::text is null or a.kind = $2)
         and ($3::text is null or a.message ilike $3 or coalesce(w.title, '') ilike $3)
       order by a.id desc limit $4`,
      [req.query.before ?? null, kind, q, Math.min(Number(req.query.limit) || 50, 200)],
    )).rows;
  });

  app.post<{ Params: { id: string } }>('/api/activity/:id/undo', async (req, reply) => {
    const { rows: [a] } = await db.query<{ undo: { action: string; workId?: string; from?: string; to?: string; moves?: { from: string; to: string }[] } | null; work_id: string | null }>(`select undo, work_id from activity where id = $1`, [req.params.id]);
    if (!a?.undo) return reply.code(404).send({ error: 'Nothing to undo' });
    const registered = undoActions[a.undo.action];
    if (registered) {
      const message = await registered(db, a.undo as Record<string, unknown>);
      await db.query(`update activity set undo = null where id = $1`, [req.params.id]);
      await logActivity(db, { kind: 'undo', workId: a.work_id, message: message ?? 'Undone' });
      return { ok: true };
    }
    if (a.undo.action === 'readd' && a.undo.workId) {
      await db.query(`update work set added_at = now(), monitored = true where id = $1`, [a.undo.workId]);
      await db.query(`update activity set undo = null where id = $1`, [req.params.id]);
      await logActivity(db, { kind: 'undo', workId: a.undo.workId, message: 'Undid a removal' });
      return { ok: true };
    }
    // File moves (upgrade replacements, renames) are reversed on disk; the next scan re-reads them.
    const moves = a.undo.action === 'restore-file' && a.undo.from && a.undo.to ? [{ from: a.undo.from, to: a.undo.to }] : a.undo.action === 'rename-back' ? a.undo.moves ?? [] : [];
    if (!moves.length) return reply.code(400).send({ error: 'This can’t be undone' });
    for (const m of moves) {
      await mkdir(dirname(m.to), { recursive: true });
      await rename(m.from, m.to);
      await db.query(`update file set path = $2 where path = $1`, [m.from, m.to]);
    }
    await db.query(`update activity set undo = null where id = $1`, [req.params.id]);
    const { rows: [w] } = await db.query<{ root_folder_id: string; path: string }>(`select root_folder_id, path from work where id = $1`, [a.work_id]);
    if (w?.path) await enqueue(db, 'scan-folder', { rootId: w.root_folder_id, dir: w.path }, { dedupeKey: `scan-folder:${w.path}` });
    await logActivity(db, { kind: 'undo', workId: a.work_id, message: `Undid: moved ${moves.length} file${moves.length === 1 ? '' : 's'} back` });
    return { ok: true };
  });

  app.get<{ Querystring: { kind?: string; limit?: string; offset?: string } }>('/api/attention', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view attention items' });
    const kind = req.query.kind && req.query.kind !== 'all' ? req.query.kind : null;
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 200, 500));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    return (await db.query(
      `select a.id, a.kind, a.tone, a.title, a.detail, a.actions, a.work_id as "workId", a.created_at as "createdAt"
       from attention a
       where a.resolved_at is null and ($1::text is null or a.kind = $1)
       order by a.tone = 'problem' desc, a.created_at desc
       limit $2 offset $3`,
      [kind, limit, offset],
    )).rows;
  });

  app.get('/api/attention/summary', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view attention items' });
    const [totalsRes, byKindRes, previewRes] = await Promise.all([
      db.query<{ total: number; problems: number; info: number; suggested: number }>(
        `select count(*)::int as total,
                count(*) filter (where tone = 'problem')::int as problems,
                count(*) filter (where tone <> 'problem')::int as info,
                count(*) filter (
                  where kind = 'unmatched-folder'
                    and exists (
                      select 1 from jsonb_array_elements(coalesce(actions, '[]'::jsonb)) as a
                      where a->>'action' = 'match-folder'
                    )
                )::int as suggested
         from attention where resolved_at is null`,
      ),
      db.query<{ kind: string; count: number; tone: 'problem' | 'info' }>(
        `select kind, count(*)::int as count,
                case when bool_or(tone = 'problem') then 'problem' else 'info' end as tone
         from attention where resolved_at is null
         group by kind
         order by count desc, kind asc`,
      ),
      db.query<{ id: string; kind: string; tone: 'problem' | 'info'; title: string }>(
        `select id, kind, tone, title from attention
         where resolved_at is null
         order by tone = 'problem' desc, created_at desc
         limit 5`,
      ),
    ]);
    const t = totalsRes.rows[0] ?? { total: 0, problems: 0, info: 0, suggested: 0 };
    return {
      total: t.total,
      problems: t.problems,
      info: t.info,
      suggestedCount: t.suggested,
      byKind: byKindRes.rows.map((r) => ({
        ...r,
        canAutoMatch: r.kind === 'metadata-deleted' || r.kind === 'unmatched-folder',
      })),
      preview: previewRes.rows,
    };
  });

  app.get('/api/attention/bulk-status', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view bulk rematch status' });
    const { getBulkAttentionStatus } = await import('./attention-bulk.ts');
    return getBulkAttentionStatus(db);
  });

  app.post<{ Body: { kind?: 'metadata-deleted' | 'unmatched-folder' | 'all'; onUnmatched?: 'keep' | 'dismiss' } }>('/api/attention/bulk-rematch', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { enum: ['metadata-deleted', 'unmatched-folder', 'all'] },
          onUnmatched: { enum: ['keep', 'dismiss'] },
        },
      },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can bulk auto-match attention items' });
    const { startBulkAttentionRematch } = await import('./attention-bulk.ts');
    const result = await startBulkAttentionRematch(db, tmdb, {
      kind: req.body?.kind ?? 'all',
      onUnmatched: req.body?.onUnmatched ?? 'keep',
      agg,
    });
    if (result.error) return reply.code(400).send({ error: result.error, status: result.status });
    return result;
  });

  app.post('/api/attention/bulk-accept-suggestions', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can accept suggested matches' });
    const { startBulkAcceptSuggestions } = await import('./attention-bulk.ts');
    return startBulkAcceptSuggestions(db);
  });

  app.post('/api/attention/bulk-cancel', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can cancel bulk rematch' });
    const { cancelBulkAttentionRematch } = await import('./attention-bulk.ts');
    return { ok: true, status: cancelBulkAttentionRematch(db) };
  });

  app.post<{ Body: { kind?: string } }>('/api/attention/bulk-dismiss', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', minLength: 1, maxLength: 80 },
        },
      },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can dismiss attention items' });
    const kind = req.body?.kind && req.body.kind !== 'all' ? req.body.kind : null;
    const { rowCount } = await db.query(
      `update attention set resolved_at = now() where resolved_at is null and ($1::text is null or kind = $1)`,
      [kind],
    );
    const resolved = rowCount ?? 0;
    if (resolved > 0) {
      publish('attention', { bulkDismiss: true, kind: kind ?? 'all', resolved });
      await logActivity(db, { kind: 'attention', message: `Dismissed ${resolved.toLocaleString()} attention item${resolved === 1 ? '' : 's'}${kind ? ` (${kind})` : ''}` });
    }
    return { ok: true, resolved };
  });

  app.post<{ Params: { id: string; index: string } }>('/api/attention/:id/actions/:index', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can resolve attention items' });
    const { rows: [a] } = await db.query<{ actions: AttentionAction[]; dedupe_key: string }>(`select actions, dedupe_key from attention where id = $1 and resolved_at is null`, [req.params.id]);
    const action = a?.actions[Number(req.params.index)];
    if (!a || !action) return reply.code(404).send({ error: 'That fix is no longer available' });
    const handler = attentionActions[action.action];
    if (!handler) return reply.code(400).send({ error: 'Unknown fix' });
    const message = await handler(db, action.payload ?? {}, tmdb);
    await resolve(db, a.dedupe_key);
    return { ok: true, message: message ?? 'Done.' };
  });

  // Server-sent events: activity, attention, queue progress. No refresh buttons.
  let sseClosing = false;
  const activeSse = new Set<() => void>();
  const sseOpen = new Map<string, number>(); // open event streams per person
  app.addHook('preClose', (done) => {
    sseClosing = true;
    for (const closeStream of [...activeSse]) closeStream();
    activeSse.clear();
    done();
  });

  app.get('/api/events', (req, reply) => {
    if (sseClosing) return reply.code(503).send({ error: 'Server is shutting down' });
    // Twenty open streams a person (every tab and device has one): past that, the newest is refused.
    const who = req.user?.id ?? 'local';
    if ((sseOpen.get(who) ?? 0) >= 20) return reply.code(429).send({ error: 'Too many open connections for this account. Close a tab and try again.' });
    sseOpen.set(who, (sseOpen.get(who) ?? 0) + 1);
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    reply.raw.write(': connected\n\n');
    const isAdmin = !req.user || can(req.user, 'admin');
    const viewerKey = req.user?.id ?? 'local';
    const sessionHash = req.sessionTokenHash;
    const send = (e: { type: string; data: unknown }) => {
      if (closed) return;
      if (!isAdmin && (e.type === 'log' || e.type === 'attention' || e.type === 'attention-bulk' || e.type === 'queue' || e.type === 'library-import' || e.type === 'import-queue')) return;
      if (e.type === 'music-connect' && e.data && typeof e.data === 'object' && 'ownerKey' in e.data) {
        const owner = (e.data as { ownerKey?: string | null }).ownerKey;
        if (owner && owner !== 'local' && owner !== viewerKey && !isAdmin) return;
      }
      if (e.type === 'music-jam' && !isAdmin && e.data && typeof e.data === 'object') {
        const jam = (e.data as { jam?: { hostUserId?: string; participants?: { id?: string }[] } }).jam;
        if (jam) {
          const allowed = jam.hostUserId === viewerKey || (Array.isArray(jam.participants) && jam.participants.some((p) => p?.id === viewerKey));
          if (!allowed) return;
        }
      }
      // For non-admins, send an empty refresh signal on 'activity' and 'downloads' so household views refresh without leaking admin details.
      const payload = !isAdmin && (e.type === 'activity' || e.type === 'downloads') ? {} : e.data;
      if (!reply.raw.writableEnded) reply.raw.write(`event: ${e.type}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const ping = setInterval(() => {
      if (!reply.raw.writableEnded) reply.raw.write(': ping\n\n');
    }, 25_000);
    ping.unref();
    let closed = false;
    let counted = true;
    const onSessionRevoked = (revokedHash: string) => {
      if (sessionHash && revokedHash === sessionHash) closeStream();
    };
    const onUserRevoked = (revokedUserId: string) => {
      if (req.user && req.user.id === revokedUserId) closeStream();
    };
    const onSetupComplete = () => {
      if (!req.user) closeStream();
    };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      events.off('event', send);
      authEvents.off('session-revoked', onSessionRevoked);
      authEvents.off('user-revoked', onUserRevoked);
      authEvents.off('setup-complete', onSetupComplete);
      activeSse.delete(closeStream);
      if (!counted) return;
      counted = false;
      if ((sseOpen.get(who) ?? 1) <= 1) sseOpen.delete(who); else sseOpen.set(who, sseOpen.get(who)! - 1);
    };
    const closeStream = () => {
      cleanup();
      if (!reply.raw.writableEnded) reply.raw.end();
    };
    activeSse.add(closeStream);
    events.on('event', send);
    authEvents.on('session-revoked', onSessionRevoked);
    authEvents.on('user-revoked', onUserRevoked);
    authEvents.on('setup-complete', onSetupComplete);
    req.raw.on('close', cleanup);
    // A connection that went away while the request was being checked has already said so: nothing would ever tidy it.
    if (req.raw.destroyed || reply.raw.destroyed) cleanup();
  });
}

declare module 'fastify' {
  interface FastifyInstance {
    watchRoots?: () => void;
  }
}
