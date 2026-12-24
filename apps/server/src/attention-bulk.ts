// Background bulk auto-matcher for Needs Attention items (`metadata-deleted` and `unmatched-folder`).
// Processes thousands of open items with bounded concurrency, shared local api_cache + 429 backoff,
// live throttled SSE progress (`attention-bulk`), and clean pause/cancel support.
import { basename } from 'node:path';
import type { Aggregator } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import type pg from 'pg';
import { rematchWork } from './changes.ts';
import { enqueue, logActivity, publish, type AttentionAction } from './jobs.ts';
import { claimFolder, reverifyDeletedWorks, upsertWork } from './library.ts';
import { buildMediaServerIndex, createMatchCache, extractEmbeddedIds, extractFolderMeta, lookupMediaServerHint, matchVideoItem } from './library-import.ts';

export type BulkRematchKind = 'metadata-deleted' | 'unmatched-folder' | 'all';
export type BulkUnmatchedPolicy = 'keep' | 'dismiss';
export type BulkAttentionMode = 'rematch' | 'accept-suggestions';

export type BulkRematchStatus = {
  running: boolean;
  cancelled: boolean;
  mode: BulkAttentionMode;
  kind: BulkRematchKind;
  onUnmatched: BulkUnmatchedPolicy;
  total: number;
  processed: number;
  matched: number;
  merged: number;
  unmatched: number;
  dismissed: number;
  failed: number;
  currentTitle: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
};

type RunnerState = {
  status: BulkRematchStatus;
  cancelRequested: boolean;
  promise: Promise<void> | null;
};

const runners = new WeakMap<pg.Pool, RunnerState>();

function idleStatus(): BulkRematchStatus {
  return {
    running: false,
    cancelled: false,
    mode: 'rematch',
    kind: 'all',
    onUnmatched: 'keep',
    total: 0,
    processed: 0,
    matched: 0,
    merged: 0,
    unmatched: 0,
    dismissed: 0,
    failed: 0,
    currentTitle: null,
    startedAt: null,
    finishedAt: null,
    error: null,
  };
}

export function getBulkAttentionStatus(db: pg.Pool): BulkRematchStatus {
  const existing = runners.get(db);
  return existing ? { ...existing.status } : idleStatus();
}

export function cancelBulkAttentionRematch(db: pg.Pool): BulkRematchStatus {
  const existing = runners.get(db);
  if (existing && existing.status.running) {
    existing.cancelRequested = true;
    existing.status.cancelled = true;
    publish('attention-bulk', { ...existing.status });
  }
  return getBulkAttentionStatus(db);
}

/** Resolves once any in-flight bulk auto-match run for `db` finishes (used by tests and graceful shutdown). */
export async function waitForBulkAttention(db: pg.Pool): Promise<BulkRematchStatus> {
  const existing = runners.get(db);
  if (existing?.promise) await existing.promise;
  return getBulkAttentionStatus(db);
}

type AttentionRowDb = {
  id: string;
  kind: string;
  title: string;
  work_id: string | null;
  actions: AttentionAction[] | null;
  dedupe_key: string;
};

/**
 * Starts a background bulk auto-match pass across open `metadata-deleted` and/or `unmatched-folder`
 * Needs Attention items. Returns immediately with the initial status snapshot.
 */
export async function startBulkAttentionRematch(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  opts: { kind?: BulkRematchKind; onUnmatched?: BulkUnmatchedPolicy; concurrency?: number; agg?: Aggregator } = {},
): Promise<{ started: boolean; alreadyRunning: boolean; status: BulkRematchStatus; error?: string }> {
  if (!tmdb && !opts.agg) {
    return {
      started: false,
      alreadyRunning: false,
      status: getBulkAttentionStatus(db),
      error: 'Connect TMDB (or the Muse aggregator) first so Muse 360 can look up matches.',
    };
  }
  const existing = runners.get(db);
  if (existing?.status.running) {
    return { started: false, alreadyRunning: true, status: { ...existing.status } };
  }

  const kind: BulkRematchKind = opts.kind ?? 'all';
  const onUnmatched: BulkUnmatchedPolicy = opts.onUnmatched ?? 'keep';
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 8));

  const { rows } = await db.query<AttentionRowDb>(
    `select id, kind, title, work_id, actions, dedupe_key
     from attention
     where resolved_at is null
       and (
         ($1 = 'all' and kind in ('metadata-deleted', 'unmatched-folder'))
         or kind = $1
       )
     order by created_at asc`,
    [kind],
  );

  const nowIso = new Date().toISOString();
  const state: RunnerState = {
    cancelRequested: false,
    promise: null,
    status: {
      running: rows.length > 0,
      cancelled: false,
      mode: 'rematch',
      kind,
      onUnmatched,
      total: rows.length,
      processed: 0,
      matched: 0,
      merged: 0,
      unmatched: 0,
      dismissed: 0,
      failed: 0,
      currentTitle: null,
      startedAt: nowIso,
      finishedAt: rows.length === 0 ? nowIso : null,
      error: null,
    },
  };
  runners.set(db, state);
  publish('attention-bulk', { ...state.status });

  if (rows.length === 0) {
    return { started: true, alreadyRunning: false, status: { ...state.status } };
  }

  const [rootRowsRes, movieMsIndex, seriesMsIndex] = await Promise.all([
    db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder`),
    buildMediaServerIndex(db, 'movie'),
    buildMediaServerIndex(db, 'series'),
  ]);
  const rootRows = rootRowsRes.rows;
  const cache = createMatchCache({ db, purpose: 'import', attempts: 1, isCancelled: () => state.cancelRequested });

  let cursor = 0;
  let lastBulkEmit = 0;
  let resolvedSinceEmit = 0;

  const emitProgress = (force = false) => {
    const now = Date.now();
    if (force || now - lastBulkEmit >= 350) {
      lastBulkEmit = now;
      publish('attention-bulk', { ...state.status });
    }
    if (force || resolvedSinceEmit >= 25) {
      resolvedSinceEmit = 0;
      publish('attention', { bulk: true });
    }
  };

  const resolveRow = async (id: string) => {
    await db.query(`update attention set resolved_at = now() where id = $1 and resolved_at is null`, [id]);
    resolvedSinceEmit++;
  };

  const processOne = async (row: AttentionRowDb) => {
    state.status.currentTitle = row.title;
    try {
      if (row.kind === 'metadata-deleted') {
        const rematchAction = (row.actions ?? []).find((a) => a.action === 'rematch');
        const workId = row.work_id ?? (typeof rematchAction?.payload?.workId === 'string' ? rematchAction.payload.workId : null);
        if (!workId) {
          await resolveRow(row.id);
          return;
        }
        const res = await rematchWork(db, workId, tmdb, cache, { agg: opts.agg });
        if (res.status === 'matched') {
          state.status.matched++;
          await resolveRow(row.id);
        } else if (res.status === 'merged') {
          state.status.merged++;
          await resolveRow(row.id);
        } else if (res.status === 'skipped') {
          await resolveRow(row.id);
        } else {
          state.status.unmatched++;
          if (onUnmatched === 'dismiss') {
            state.status.dismissed++;
            await resolveRow(row.id);
          }
        }
        return;
      }

      if (row.kind === 'unmatched-folder') {
        if (!tmdb) {
          state.status.unmatched++;
          return;
        }
        const matchAction = (row.actions ?? []).find((a) => a.action === 'match-folder');
        const dir = typeof matchAction?.payload?.dir === 'string'
          ? matchAction.payload.dir
          : row.dedupe_key.startsWith('unmatched:')
            ? row.dedupe_key.slice('unmatched:'.length)
            : null;
        if (!dir) {
          state.status.unmatched++;
          if (onUnmatched === 'dismiss') {
            state.status.dismissed++;
            await resolveRow(row.id);
          }
          return;
        }
        const rootId = typeof matchAction?.payload?.rootId === 'string'
          ? matchAction.payload.rootId
          : rootRows.find((r) => dir.startsWith(r.path.endsWith('/') ? r.path : `${r.path}/`))?.id ?? null;
        const root = rootRows.find((r) => r.id === rootId);
        const importKind: 'movie' | 'series' = matchAction?.payload?.type === 'tv' || root?.kind === 'series' ? 'series' : 'movie';
        const name = basename(dir);
        const embedded = extractEmbeddedIds(name, importKind);
        const meta = extractFolderMeta(name, importKind);
        const msHint = lookupMediaServerHint(importKind === 'movie' ? movieMsIndex : seriesMsIndex, { path: dir, name, primaryFile: null });
        const outcome = await matchVideoItem(tmdb, {
          kind: importKind,
          parsedTitle: meta.title || name,
          parsedYear: meta.year,
          parsedCountry: meta.country,
          altTitles: meta.altTitles,
          embeddedAliases: embedded,
          nfoSource: false,
        }, { cache, mediaServerHint: msHint });

        if ((outcome.confidence === 'exact' || outcome.confidence === 'high') && outcome.match) {
          const m = outcome.match;
          await claimFolder(db, dir, m.aliases);
          const work = await upsertWork(db, {
            kind: importKind,
            title: m.title,
            year: m.year ?? meta.year,
            aliases: m.aliases,
            path: dir,
            rootFolderId: rootId,
          });
          await enqueue(db, 'refresh-metadata', { workId: work.id }, { dedupeKey: `refresh-metadata:${work.id}` });
          if (rootId) await enqueue(db, 'scan-folder', { rootId, dir }, { dedupeKey: `scan-folder:${dir}` });
          state.status.matched++;
          await resolveRow(row.id);
        } else {
          state.status.unmatched++;
          if (onUnmatched === 'dismiss') {
            state.status.dismissed++;
            await resolveRow(row.id);
          }
        }
      }
    } catch {
      state.status.failed++;
    } finally {
      state.status.processed++;
      emitProgress(false);
    }
  };

  const run = async () => {
    try {
      // Fast batch pre-pass for `metadata-deleted`: verify up to 50 titles per aggregator call so
      // thousands of false-positive "TMDB removed ..." items self-heal in seconds before per-item rematch.
      let remainingRows = rows;
      const deletedRows = rows.filter((r) => r.kind === 'metadata-deleted');
      if (opts.agg && deletedRows.length > 0 && !state.cancelRequested) {
        const workIdForRow = (r: AttentionRowDb) => {
          const rematchAction = (r.actions ?? []).find((a) => a.action === 'rematch');
          return r.work_id ?? (typeof rematchAction?.payload?.workId === 'string' ? rematchAction.payload.workId : null);
        };
        const candidateWorkIds = [...new Set(deletedRows.map(workIdForRow).filter((id): id is string => Boolean(id)))];
        if (candidateWorkIds.length > 0) {
          state.status.currentTitle = `Verifying ${candidateWorkIds.length} flagged TMDB IDs in batches…`;
          emitProgress(true);
          const rev = await reverifyDeletedWorks(db, tmdb, opts.agg, {
            workIds: candidateWorkIds,
            maxBatches: Math.ceil(candidateWorkIds.length / 50) + 2,
            pauseMs: 100,
            isCancelled: () => state.cancelRequested,
          });
          if (rev.restoredWorkIds.length > 0) {
            const restoredSet = new Set(rev.restoredWorkIds);
            const nextRows: AttentionRowDb[] = [];
            for (const r of rows) {
              if (r.kind === 'metadata-deleted') {
                const wid = workIdForRow(r);
                if (wid && restoredSet.has(wid)) {
                  await resolveRow(r.id);
                  state.status.matched++;
                  state.status.processed++;
                  continue;
                }
              }
              nextRows.push(r);
            }
            remainingRows = nextRows;
            emitProgress(true);
          }
        }
      }

      const workers = Array.from({ length: Math.min(concurrency, remainingRows.length) }, async () => {
        while (!state.cancelRequested) {
          const idx = cursor++;
          if (idx >= remainingRows.length) break;
          await processOne(remainingRows[idx]!);
        }
      });
      await Promise.all(workers);
      const parts: string[] = [];
      if (state.status.matched) parts.push(`${state.status.matched} matched`);
      if (state.status.merged) parts.push(`${state.status.merged} merged`);
      if (state.status.dismissed) parts.push(`${state.status.dismissed} kept as is`);
      if (state.status.unmatched && onUnmatched === 'keep') parts.push(`${state.status.unmatched} still need review`);
      if (state.status.failed) parts.push(`${state.status.failed} failed`);
      await logActivity(db, {
        kind: 'rematch',
        message: `Auto-match ${state.cancelRequested ? 'stopped' : 'finished'} (${state.status.processed}/${state.status.total}): ${parts.join(', ') || 'nothing changed'}`,
      }).catch(() => undefined);
    } catch (err) {
      state.status.error = (err as Error).message || 'Bulk auto-match failed';
    } finally {
      state.status.running = false;
      state.status.currentTitle = null;
      state.status.finishedAt = new Date().toISOString();
      emitProgress(true);
    }
  };

  state.promise = run();
  return { started: true, alreadyRunning: false, status: { ...state.status } };
}

/**
 * Bulk-accepts every open `unmatched-folder` Needs Attention row that already has a
 * `match-folder` ("Use <Title>") suggestion. Requires zero TMDB API calls and streams
 * live progress over the shared `attention-bulk` SSE channel.
 */
export async function startBulkAcceptSuggestions(
  db: pg.Pool,
  opts: { concurrency?: number } = {},
): Promise<{ started: boolean; alreadyRunning: boolean; status: BulkRematchStatus }> {
  const existing = runners.get(db);
  if (existing?.status.running) {
    return { started: false, alreadyRunning: true, status: { ...existing.status } };
  }

  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 8));
  const { rows } = await db.query<AttentionRowDb>(
    `select id, kind, title, work_id, actions, dedupe_key
     from attention
     where resolved_at is null
       and kind = 'unmatched-folder'
       and exists (
         select 1 from jsonb_array_elements(coalesce(actions, '[]'::jsonb)) as a
         where a->>'action' = 'match-folder'
       )
     order by created_at asc`,
  );

  const nowIso = new Date().toISOString();
  const state: RunnerState = {
    cancelRequested: false,
    promise: null,
    status: {
      running: rows.length > 0,
      cancelled: false,
      mode: 'accept-suggestions',
      kind: 'unmatched-folder',
      onUnmatched: 'keep',
      total: rows.length,
      processed: 0,
      matched: 0,
      merged: 0,
      unmatched: 0,
      dismissed: 0,
      failed: 0,
      currentTitle: null,
      startedAt: nowIso,
      finishedAt: rows.length === 0 ? nowIso : null,
      error: null,
    },
  };
  runners.set(db, state);
  publish('attention-bulk', { ...state.status });

  if (rows.length === 0) {
    return { started: true, alreadyRunning: false, status: { ...state.status } };
  }

  let cursor = 0;
  let lastBulkEmit = 0;
  let resolvedSinceEmit = 0;

  const emitProgress = (force = false) => {
    const now = Date.now();
    if (force || now - lastBulkEmit >= 350) {
      lastBulkEmit = now;
      publish('attention-bulk', { ...state.status });
    }
    if (force || resolvedSinceEmit >= 25) {
      resolvedSinceEmit = 0;
      publish('attention', { bulk: true });
    }
  };

  const processOne = async (row: AttentionRowDb) => {
    state.status.currentTitle = row.title;
    try {
      const matchAction = (row.actions ?? []).find((a) => a.action === 'match-folder');
      const p = matchAction?.payload as { dir?: unknown; rootId?: unknown; type?: unknown; tmdbId?: unknown } | undefined;
      const dir = typeof p?.dir === 'string' && p.dir ? p.dir : null;
      const rootId = typeof p?.rootId === 'string' && p.rootId ? p.rootId : null;
      const type: 'movie' | 'tv' | null = p?.type === 'movie' || p?.type === 'tv' ? p.type : null;
      const tmdbId = Number(p?.tmdbId);
      if (!dir || !type || !Number.isInteger(tmdbId) || tmdbId <= 0) {
        state.status.unmatched++;
        return;
      }
      const labelTitle = typeof matchAction?.label === 'string' ? matchAction.label.replace(/^Use\s+/i, '').trim() : '';
      const kind = type === 'movie' ? 'movie' : 'series';
      await claimFolder(db, dir, [{ provider: 'tmdb', namespace: type, value: String(tmdbId) }]);
      const w = await upsertWork(db, {
        kind,
        title: labelTitle || basename(dir),
        aliases: [{ provider: 'tmdb', namespace: type, value: String(tmdbId) }],
        path: dir,
        rootFolderId: rootId,
      });
      await enqueue(db, 'refresh-metadata', { workId: w.id }, { dedupeKey: `refresh-metadata:${w.id}` });
      if (rootId) await enqueue(db, 'scan-folder', { rootId, dir }, { dedupeKey: `scan-folder:${dir}` });
      await db.query(`update attention set resolved_at = now() where id = $1 and resolved_at is null`, [row.id]);
      resolvedSinceEmit++;
      state.status.matched++;
    } catch {
      state.status.failed++;
    } finally {
      state.status.processed++;
      emitProgress(false);
    }
  };

  const run = async () => {
    try {
      const workers = Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
        while (!state.cancelRequested) {
          const idx = cursor++;
          if (idx >= rows.length) break;
          await processOne(rows[idx]!);
        }
      });
      await Promise.all(workers);
      const parts: string[] = [];
      if (state.status.matched) parts.push(`${state.status.matched.toLocaleString()} matched`);
      if (state.status.failed) parts.push(`${state.status.failed.toLocaleString()} failed`);
      await logActivity(db, {
        kind: 'rematch',
        message: `Accepted suggested matches ${state.cancelRequested ? '(stopped)' : ''} (${state.status.processed}/${state.status.total}): ${parts.join(', ') || 'nothing changed'}`.replace(/\s+/g, ' '),
      }).catch(() => undefined);
    } catch (err) {
      state.status.error = (err as Error).message || 'Bulk accept failed';
    } finally {
      state.status.running = false;
      state.status.currentTitle = null;
      state.status.finishedAt = new Date().toISOString();
      emitProgress(true);
    }
  };

  state.promise = run();
  return { started: true, alreadyRunning: false, status: { ...state.status } };
}
