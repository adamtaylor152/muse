// Client-Inventory-First Tracked Download Service (MUSE-90):
// Mirrors Sonarr v4 / Radarr v5 TrackedDownloadService semantics in clean-room TypeScript + PostgreSQL:
// - Single-writer advisory-locked polling across ALL enabled download clients (even with 0 active Muse grabs)
// - Adopts external/migrated/manual downloads in watched categories and auto-matches against the library
// - Explicit state machine (queued | downloading | post_processing | import_pending | import_blocked | importing | imported | failed_pending | failed | ignored)
// - Byte-progress stall detection, stale-'importing' crash watchdog, and live client telemetry persistence
import { access, stat } from 'node:fs/promises';
import { basename, dirname, extname, resolve as resolvePath } from 'node:path';
import type pg from 'pg';
import type { IndexerRelease, QueueItem } from '@muse/acquire';
import { parse } from '@muse/parser';
import { getConfig, INDEXER_OPTIONS, type Config } from './config.ts';
import { explainFailure } from './explain.ts';
import { dispatchAutomationHooks } from './hooks.ts';
import { evaluatePreImportQuality } from './import-decision.ts';
import { evaluateHitAndRun } from './indexer-health.ts';
import { enqueue, getSetting, logActivity, logHook, publish, raise, resolve } from './jobs.ts';
import { mapMusicFiles } from './music.ts';
import {
  applySelfHealedPathMapping,
  discoverClientPathMapping,
  localPath,
  mapPath,
  pathMappings,
} from './path-healing.ts';
import { isPathInside } from './paths.ts';
import { findSubtitleArchives, unpackDownloadArchives } from './unpack.ts';
import { getSceneMappings, sceneToCanonical } from './xem.ts';
import {
  allClientCategories,
  canSafelyDeleteDownloadData,
  removeFromClient,
  cleanupUsenetJobFolder,
  clientCategoryFor,
  clientFor,
  downloadRemotePath,
  effectiveRemoveCompleted,
  failGrab,
  finalizeImportedWorkRequests,
  grabSizeCapMb,
  importDownload,
  importFile,
  mediaFiles,
  normTitle,
  notifyHook,
  overSizeCap,
  refreshHook,
  releaseMatchKey,
  setQueueSnapshot,
  targetFor,
  workInfo,
  type ImportMode,
  type IntegrationRow,
} from './acquire.ts';

type Fetch = typeof fetch;

/** Each grab's size cap in MB (undefined: no limit), looked up once per grab rather than every poll. */
const grabSizeCaps = new Map<string, number | undefined>();

export type TrackedState =
  | 'queued'
  | 'downloading'
  | 'post_processing'
  | 'import_pending'
  | 'import_blocked'
  | 'importing'
  | 'imported'
  | 'failed_pending'
  | 'failed'
  | 'ignored';

export type TrackedStatus = 'ok' | 'warning' | 'error';

export type StatusMessage = {
  code: string;
  level?: 'info' | 'warning' | 'error';
  message: string;
};

const POLL_LOCK_KEY = 78341201;
const STALE_IMPORTING_MINUTES = 20;
const MISSING_GRACE_MS = 2 * 60_000;
const INSPECT_TTL_MS = 5 * 60_000;
const VIDEO_EXT_RE = /\.(mkv|mp4|m4v|avi|mov|wmv|ts|m2ts|webm)$/i;
const AUDIO_EXT_RE = /\.(flac|alac|wav|aiff|aif|ape|wv|dsf|dff|mp3|m4a|aac|ogg|opus|wma)$/i;

const inspectCache = new Map<string, { at: number; freeSpaceBytes: number | null; paused: boolean; version: string | null }>();
const exists = (p: string) => access(p).then(() => true, () => false);
const isMusicKind = (kind: string) => kind === 'album' || kind === 'track';

function clientProtocol(implementation: string): 'usenet' | 'torrent' | 'soulseek' {
  const impl = implementation.toLowerCase();
  if (impl === 'sabnzbd' || impl === 'nzbget') return 'usenet';
  if (impl === 'slskd') return 'soulseek';
  return 'torrent';
}

function itemMatchesWatchedCategories(item: QueueItem, watchedCats: string[], clientImpl?: string): boolean {
  if (!watchedCats.length) return true;
  if (watchedCats.some((c) => c === '*')) return true;
  const isSab = clientImpl?.toLowerCase() === 'sabnzbd';
  const cat = item.category?.trim().toLowerCase();
  if (isSab && watchedCats.some((c) => c.toLowerCase() === 'default') && (!cat || cat === '*' || cat === 'default')) {
    return true;
  }
  if (!cat) return false;
  return watchedCats.some((c) => c.toLowerCase() === cat);
}

const MAX_INT4 = 2_147_483_647;
const clampInt4 = (v: number | null | undefined): number | null => {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  return Math.max(0, Math.min(MAX_INT4, Math.round(v)));
};

type ActiveWorkRow = { id: string; kind: string; title: string; year: number | null };

/** Matches an external/untracked client item name against a preloaded index of local movies & TV series (no per-item DB scan). */
async function matchExternalItemToWork(
  db: pg.Pool,
  worksByNormTitle: Map<string, ActiveWorkRow[]>,
  itemName: string,
  category?: string,
): Promise<{ workId: string; unitIds: string[] } | null> {
  const parsed = parse(itemName);
  const titleKey = normTitle(parsed.title || '');
  if (titleKey.length < 2) return null;

  const isLikelySeries = parsed.season !== undefined || Boolean(parsed.episodes?.length) || Boolean(parsed.seasonPack);
  const catLower = (category ?? '').toLowerCase();
  const catHint: 'movie' | 'series' | null = /tv|sonarr|series|show|anime/.test(catLower)
    ? 'series'
    : /movie|radarr|film|cinema/.test(catLower)
      ? 'movie'
      : null;

  const desiredKind = isLikelySeries ? 'series' : catHint;
  const bucket = worksByNormTitle.get(titleKey) ?? [];
  const candidates = bucket.filter((w) => {
    if (desiredKind && w.kind !== desiredKind) return false;
    if (parsed.year && w.year && Math.abs(parsed.year - w.year) > 1) return false;
    return true;
  });

  if (candidates.length !== 1) return null;
  const match = candidates[0]!;
  let unitIds: string[] = [];
  if (match.kind === 'series' && parsed.season !== undefined && parsed.episodes?.length) {
    const { rows: units } = await db.query<{ id: string }>(
      `select id from unit
       where work_id = $1 and kind = 'episode'
         and (numbering->'aired'->>'season')::int = $2
         and (numbering->'aired'->>'episode')::int = any($3::int[])`,
      [match.id, parsed.season, parsed.episodes],
    );
    unitIds = units.map((u) => u.id);
  }
  return { workId: match.id, unitIds };
}

/**
 * Single-writer Tracked Download poll across ALL enabled download clients.
 * Updates live client telemetry, reconciles Muse grabs + external category downloads,
 * reclaims stale 'importing' locks, detects real byte-progress stalls, and triggers safe imports.
 */
export async function syncTrackedDownloads(db: pg.Pool, f?: Fetch): Promise<{ polledClients: number; trackedCount: number }> {
  const lockClient = await db.connect();
  let locked = false;
  let unlockErr: Error | undefined;
  try {
    const lockRes = await lockClient.query<{ locked: boolean }>(`select pg_try_advisory_lock($1) as locked`, [POLL_LOCK_KEY]);
    locked = Boolean(lockRes.rows[0]?.locked);
    if (!locked) return { polledClients: 0, trackedCount: 0 };

    // 1. Stale-'importing' watchdog: reclaim any crash-orphaned imports older than 20 minutes.
    await db.query(
      `update tracked_download
       set state = 'import_pending', stage = null, importing_started_at = null, updated_at = now()
       where state = 'importing' and coalesce(importing_started_at, updated_at) < now() - ($1::int * interval '1 minute')`,
      [STALE_IMPORTING_MINUTES],
    );
    await db.query(
      `update grab
       set status = 'downloading', updated_at = now()
       where status = 'importing' and updated_at < now() - ($1::int * interval '1 minute')`,
      [STALE_IMPORTING_MINUTES],
    );

    const [
      { rows: clients },
      { rows: grabs },
      { rows: idxRows },
      { rows: existingTracked },
      mappings,
      handling,
      { rows: rootRows },
    ] = await Promise.all([
      db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client where enabled order by coalesce((options->>'priority')::int, 1), name`),
      db.query<{ id: string; work_id: string; work_kind: string; title: string; client_id: string; client_item_id: string; status: string; release: IndexerRelease; unit_ids: string[]; grabbed_at: Date; updated_at: Date }>(
        `select g.id, g.work_id, w.kind as work_kind, w.title, g.client_id, g.client_item_id, g.status, g.release, g.unit_ids, g.grabbed_at, g.updated_at
         from grab g join work w on w.id = g.work_id join download_client c on c.id = g.client_id
         where g.status in ('grabbed', 'downloading', 'importing')
            or (g.status = 'imported' and g.updated_at > now() - interval '30 days')`,
      ),
      db.query<{ id: string; name: string; options: Record<string, unknown> }>(`select id, name, options from indexer`),
      db.query<{
        id: string;
        client_id: string;
        client_item_id: string;
        origin: string;
        grab_id: string | null;
        state: TrackedState;
        status: TrackedStatus;
        status_messages: StatusMessage[];
        work_id: string | null;
        unit_ids: string[];
        last_progress_bytes: string;
        last_progress_at: Date;
        local_path: string | null;
      }>(`select id, client_id, client_item_id, origin, grab_id, state, status, status_messages, work_id, unit_ids, last_progress_bytes, last_progress_at, local_path from tracked_download`),
      pathMappings(db),
      getConfig(db, 'downloads'),
      db.query<{ path: string }>(`select path from root_folder`),
    ]);

    const rootPaths = rootRows.map((r) => r.path);
    const idxOptsById = new Map(idxRows.map((i) => [i.id, { ...INDEXER_OPTIONS, ...(i.options ?? {}) }]));
    const idxOptsByName = new Map(idxRows.map((i) => [i.name, { ...INDEXER_OPTIONS, ...(i.options ?? {}) }]));
    const grabsByClient = Map.groupBy(grabs, (g) => g.client_id);
    const trackedByKey = new Map(existingTracked.map((t) => [`${t.client_id}:${t.client_item_id.toLowerCase()}`, t]));

    const snapshot: (QueueItem & { grabId: string; workId: string; title: string; client: string })[] = [];
    let polledClients = 0;
    let trackedCount = 0;
    let worksByNormTitle: Map<string, ActiveWorkRow[]> | null = null;
    const loadWorksIndex = async (): Promise<Map<string, ActiveWorkRow[]>> => {
      if (worksByNormTitle) return worksByNormTitle;
      const { rows } = await db.query<ActiveWorkRow>(
        `select id, kind, title, year from work
         where added_at is not null and status = 'active' and kind in ('movie', 'series')`,
      );
      worksByNormTitle = new Map();
      for (const w of rows) {
        const k = normTitle(w.title);
        if (!k) continue;
        const arr = worksByNormTitle.get(k);
        if (arr) arr.push(w);
        else worksByNormTitle.set(k, [w]);
      }
      return worksByNormTitle;
    };

    for (const row of clients) {
      const cli = clientFor(row, f);
      const proto = clientProtocol(row.implementation);
      const configuredCats = allClientCategories(row);
      const singleFilterCat = configuredCats.length === 1 && configuredCats[0] !== '*' ? configuredCats[0] : undefined;

      let items: QueueItem[];
      try {
        items = await cli.list(singleFilterCat);
        polledClients++;
        await resolve(db, `client:${row.id}`);
      } catch (err) {
        const detail = explainFailure(err, row.implementation, row.name);
        await db.query(
          `insert into download_client_state (client_id, reachable, last_error, polled_at)
           values ($1, false, $2, now())
           on conflict (client_id) do update set reachable = false, last_error = excluded.last_error, polled_at = now()`,
          [row.id, detail],
        );
        await raise(db, {
          kind: 'client-down',
          title: `Can’t reach ${row.name}`,
          cause: err,
          detail,
          actions: [{ label: 'Open client settings', action: 'open', payload: { to: '/settings?s=clients' } }, { label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `client:${row.id}`,
        });
        continue;
      }

      // Periodically refresh free space / paused / version telemetry (cached 5m to avoid RPC overhead).
      let cachedInfo = inspectCache.get(row.id);
      if ((!cachedInfo || Date.now() - cachedInfo.at > INSPECT_TTL_MS) && cli.inspect && (!f || f === fetch)) {
        const info = await cli.inspect(configuredCats.length ? configuredCats : undefined).catch(() => null);
        if (info) {
          cachedInfo = {
            at: Date.now(),
            freeSpaceBytes: info.freeSpaceBytes ?? null,
            paused: Boolean(info.paused),
            version: info.version ?? null,
          };
          inspectCache.set(row.id, cachedInfo);
        }
      }

      let unfilteredItems: QueueItem[] | null | undefined = undefined;
      const loadUnfiltered = async (): Promise<QueueItem[] | null> => {
        if (unfilteredItems !== undefined) return unfilteredItems;
        if (!singleFilterCat) {
          unfilteredItems = items;
          return unfilteredItems;
        }
        unfilteredItems = await cli.list().catch(() => null);
        return unfilteredItems;
      };

      const { rows: claimedRows } = await db.query<{ client_item_id: string }>(
        `select client_item_id from grab where client_id = $1 and client_item_id is not null and updated_at > now() - interval '30 days'`,
        [row.id],
      );
      const claimedItemIds = new Set(claimedRows.map((r) => r.client_item_id.toLowerCase()));
      const seenItemIds = new Set<string>();
      const matchedItemIdsForGrabs = new Set<string>();

      const gs = grabsByClient.get(row.id) ?? [];

      // 2. Reconcile Muse-grabbed downloads for this client.
      for (const g of gs) {
        const expectedCat = clientCategoryFor(row, g.work_kind);
        let item = items.find((i) => i.id.toLowerCase() === g.client_item_id.toLowerCase());
        if (!item) {
          if (g.status === 'imported') continue;
          const allItems = await loadUnfiltered();
          if (allItems === null) continue;
          let moved = allItems.find((i) => i.id.toLowerCase() === g.client_item_id.toLowerCase());
          if (!moved) {
            const wantKey = releaseMatchKey(g.release.title ?? '');
            if (wantKey.length >= 6) {
              const nameMatches = allItems
                .filter((i) => !claimedItemIds.has(i.id.toLowerCase()) && releaseMatchKey(i.name) === wantKey)
                .sort((a, b) => Number(b.state === 'completed') - Number(a.state === 'completed'));
              if (nameMatches.length > 0) {
                moved = nameMatches[0]!;
                claimedItemIds.add(moved.id.toLowerCase());
                const prevClientItemId = g.client_item_id;
                await db.query(`update grab set client_item_id = $2, updated_at = now() where id = $1`, [g.id, moved.id]);
                if (prevClientItemId && prevClientItemId.toLowerCase() !== moved.id.toLowerCase()) {
                  await db.query(
                    `delete from tracked_download where client_id = $1 and lower(client_item_id) = lower($2) and grab_id = $3`,
                    [row.id, prevClientItemId, g.id],
                  );
                  trackedByKey.delete(`${row.id}:${prevClientItemId.toLowerCase()}`);
                }
                g.client_item_id = moved.id;
              }
            }
          }
          if (moved) {
            item = moved;
            if (expectedCat && expectedCat !== '*' && moved.category?.toLowerCase() !== expectedCat.toLowerCase()) {
              await raise(db, {
                kind: 'category-mismatch',
                tone: 'info',
                title: `${row.name} put a download in the wrong category`,
                detail: `Expected category “${expectedCat}” for ${g.release.title}, but ${row.name} reported “${moved.category || 'Default'}”.`,
                actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings?s=clients' } }, { label: 'Dismiss', action: 'dismiss' }],
                dedupeKey: `category-mismatch:${row.id}`,
              });
            }
          } else {
            const ageMs = Date.now() - Math.max(g.grabbed_at.getTime(), g.updated_at.getTime());
            if (ageMs >= MISSING_GRACE_MS && g.status !== 'importing') {
              const reason = `Disappeared from ${row.name} before import — check if ${row.name} auto-removes completed downloads or clears history`;
              await db.query(
                `update grab set status = 'failed', error = $2, updated_at = now() where id = $1 and status in ('grabbed', 'downloading')`,
                [g.id, reason],
              );
              await db.query(
                `update tracked_download set state = 'failed', status = 'error', status_messages = $2::jsonb, updated_at = now() where grab_id = $1`,
                [g.id, JSON.stringify([{ code: 'disappeared', message: reason }])],
              );
              await raise(db, {
                kind: 'client-auto-removed',
                title: `A download disappeared from ${row.name} before Muse could import it`,
                detail: `${g.release.title} is no longer in ${row.name}. Check your client's history retention or auto-remove settings.`,
                actions: [{ label: 'Check client settings', action: 'open', payload: { to: '/settings?s=clients' } }, { label: 'Dismiss', action: 'dismiss' }],
                dedupeKey: `client-auto-removed:${row.id}`,
              });
              await logActivity(db, { kind: 'failed', workId: g.work_id, message: `${g.release.title} disappeared from ${row.name} before import.` });
            }
            continue;
          }
        }

        const itemKey = item.id.toLowerCase();
        seenItemIds.add(itemKey);
        matchedItemIdsForGrabs.add(itemKey);

        if (g.status === 'imported') {
          if (effectiveRemoveCompleted(row) && item.state === 'completed') {
            const ixOpts = (g.release?.indexerId ? idxOptsById.get(g.release.indexerId) : undefined)
              ?? idxOptsByName.get(g.release?.indexer ?? '')
              ?? INDEXER_OPTIONS;
            const mergedOpts = {
              ...ixOpts,
              minSeedRatio: Math.max(Number(ixOpts.minSeedRatio ?? 0), Number(g.release?.minimumRatio ?? 0)),
              minSeedTimeMinutes: Math.max(Number(ixOpts.minSeedTimeMinutes ?? 0), Number(g.release?.minimumSeedTimeMinutes ?? 0)),
            };
            const hnr = evaluateHitAndRun(item.ratio, Math.floor((item.seedingSeconds ?? 0) / 60), mergedOpts);
            if (!hnr.protected) {
              const { rows: workFiles } = await db.query<{ path: string }>(`select path from file where work_id = $1`, [g.work_id]);
              const deleteData = canSafelyDeleteDownloadData(mappings, row.id, item, workFiles.map((wf) => wf.path), rootPaths);
              await removeFromClient(db, cli, row, item.id, deleteData, item, mappings).catch((err: unknown) => {
                logHook.record?.('warn', 'downloads', `Could not remove completed job ${item.id} from ${row.name}: ${err instanceof Error ? err.message : String(err)}`);
              });
            }
          }
          continue;
        }

        snapshot.push({ ...item, grabId: g.id, workId: g.work_id, title: g.title, client: row.name });

        const remote = downloadRemotePath(item);
        const mappedLocal = remote ? mapPath(mappings, row.id, remote) : null;
        const prev = trackedByKey.get(`${row.id}:${itemKey}`);
        const prevBytes = Number(prev?.last_progress_bytes ?? 0);
        const curBytes = Math.max(0, Math.round(item.downloadedBytes || 0));
        const progressed = curBytes > prevBytes || !prev;
        const lastProgressAt = progressed ? new Date() : prev.last_progress_at;

        // Compute tracked state & stall check using real byte progress.
        const stalledMs = Date.now() - lastProgressAt.getTime();
        const isStalledTooLong = handling.stallMinutes > 0
          && (item.state === 'stalled' || (item.state === 'downloading' && (item.downloadSpeedBps ?? 0) === 0 && !item.stage))
          && stalledMs > handling.stallMinutes * 60_000;

        let trackedState: TrackedState = g.status === 'importing' ? 'importing'
          : item.stage ? 'post_processing'
            : item.state === 'completed' || item.state === 'seeding' ? 'import_pending'
              : item.state === 'failed' ? 'failed'
                : item.state === 'queued' || item.state === 'paused' ? 'queued'
                  : 'downloading';
        let trackedStatus: TrackedStatus = item.state === 'failed' ? 'error' : (item.state === 'stalled' || item.trackerError) ? 'warning' : 'ok';
        const messages: StatusMessage[] = [];
        if (item.errorMessage) messages.push({ code: 'client-error', message: item.errorMessage });
        if (item.trackerError) messages.push({ code: 'tracker-error', message: item.trackerError });
        if (item.state === 'paused') messages.push({ code: 'paused', message: `Paused in ${row.name}` });
        if (item.state === 'stalled') messages.push({ code: 'stalled', message: `Stalled in ${row.name} (no byte progress)` });

        await db.query(
          `insert into tracked_download (
             client_id, client_item_id, protocol, origin, grab_id, work_id, unit_ids, title, category,
             state, status, status_messages, stage, size_bytes, downloaded_bytes, progress,
             speed_bytes_sec, upload_speed_bytes_sec, eta_seconds, seeders, leechers, ratio, seeding_seconds,
             output_path, local_path, last_progress_bytes, last_progress_at, last_seen_at, updated_at
           ) values (
             $1, $2, $3, 'muse', $4, $5, $6, $7, $8,
             $9, $10, $11::jsonb, $12, $13, $14, $15,
             $16, $17, $18, $19, $20, $21, $22,
             $23, $24, $25, $26, now(), now()
           )
           on conflict (client_id, client_item_id) do update set
             origin = 'muse',
             grab_id = excluded.grab_id,
             work_id = excluded.work_id,
             unit_ids = excluded.unit_ids,
             title = excluded.title,
             category = excluded.category,
             state = case
               when tracked_download.state in ('importing', 'imported', 'ignored') then tracked_download.state
               else excluded.state
             end,
             status = case
               when tracked_download.state in ('importing', 'imported', 'ignored') then tracked_download.status
               else excluded.status
             end,
             status_messages = case
               when tracked_download.state in ('importing', 'imported', 'ignored') then tracked_download.status_messages
               else excluded.status_messages
             end,
             stage = excluded.stage,
             size_bytes = excluded.size_bytes,
             downloaded_bytes = excluded.downloaded_bytes,
             progress = excluded.progress,
             speed_bytes_sec = excluded.speed_bytes_sec,
             upload_speed_bytes_sec = excluded.upload_speed_bytes_sec,
             eta_seconds = excluded.eta_seconds,
             seeders = excluded.seeders,
             leechers = excluded.leechers,
             ratio = excluded.ratio,
             seeding_seconds = excluded.seeding_seconds,
             output_path = excluded.output_path,
             local_path = excluded.local_path,
             last_progress_bytes = greatest(tracked_download.last_progress_bytes, excluded.last_progress_bytes),
             last_progress_at = case
               when excluded.downloaded_bytes > tracked_download.last_progress_bytes then now()
               else tracked_download.last_progress_at
             end,
             last_seen_at = now(),
             updated_at = now()`,
          [
            row.id, item.id, proto, g.id, g.work_id, g.unit_ids ?? [], g.release.title || item.name, item.category ?? null,
            trackedState, trackedStatus, JSON.stringify(messages), item.stage ?? null,
            Math.max(0, Math.round(item.sizeBytes || 0)), curBytes, item.progress ?? 0,
            Math.max(0, Math.round(item.downloadSpeedBps || 0)), Math.max(0, Math.round(item.uploadSpeedBps || 0)),
            clampInt4(item.etaSeconds), clampInt4(item.seeders), clampInt4(item.leechers), item.ratio ?? null, clampInt4(item.seedingSeconds),
            remote, mappedLocal, curBytes, lastProgressAt,
          ],
        );
        trackedCount++;

        if (g.status === 'importing') continue;

        // The real size, once the client knows it, held to the limits the search used: catches magnets and indexers that gave no or a wrong size.
        if ((g.status === 'grabbed' || g.status === 'downloading') && item.sizeBytes > 0 && item.state !== 'completed' && item.state !== 'seeding') {
          if (!grabSizeCaps.has(g.id)) {
            if (grabSizeCaps.size > 5000) grabSizeCaps.clear(); // ponytail: crude bound; a cleared cap is just looked up again
            const version = (g.release as { version?: string | null }).version ?? null;
            grabSizeCaps.set(g.id, await grabSizeCapMb(db, g.work_id, g.unit_ids ?? [], version, g.release).catch(() => undefined));
          }
          const tooLarge = overSizeCap(item.sizeBytes, grabSizeCaps.get(g.id), g.release.sizeBytes);
          if (tooLarge) {
            // Removed even when "remove failed downloads" is off: leaving it would download what the limit forbids.
            await failGrab(db, g, tooLarge, row, { ...handling, removeFailed: true }, f, item);
            await db.query(
              `update tracked_download set state = 'failed', status = 'error', status_messages = $2::jsonb, updated_at = now() where grab_id = $1`,
              [g.id, JSON.stringify([{ code: 'too-large', message: tooLarge }])],
            );
            continue;
          }
        }

        if ((item.state === 'completed' || item.state === 'seeding') && handling.completedHandling) {
          const claimed = await db.query(
            `update grab set status = 'importing', updated_at = now() where id = $1 and status in ('grabbed', 'downloading')`,
            [g.id],
          );
          if (claimed.rowCount) {
            await enqueue(db, 'import-download', { grabId: g.id, path: mappedLocal, remote }, { dedupeKey: `import-download:${g.id}` });
          }
        } else if (item.state === 'completed' || item.state === 'seeding') {
          if (g.status !== 'downloading') {
            await db.query(`update grab set status = 'downloading', updated_at = now() where id = $1 and status = 'grabbed'`, [g.id]);
          }
        } else if (item.state === 'failed' || isStalledTooLong) {
          const reason = item.errorMessage ?? (isStalledTooLong ? `Stalled with no progress for ${handling.stallMinutes}m` : 'Download failed');
          await failGrab(db, g, reason, row, handling, f, item);
          await db.query(
            `update tracked_download set state = 'failed', status = 'error', status_messages = $2::jsonb, updated_at = now() where grab_id = $1`,
            [g.id, JSON.stringify([{ code: isStalledTooLong ? 'stalled' : 'client-failed', message: reason }])],
          );
        } else if (item.state === 'downloading' && progressed) {
          await db.query(`update grab set status = 'downloading', updated_at = now() where id = $1 and status in ('grabbed', 'downloading')`, [g.id]);
        }
      }

      // 3. Reconcile ALL external/untracked items in watched categories (solves 25-page SABnzbd backlog & migrated items!).
      let activeCount = 0;
      let readyCount = 0;
      let seedingCount = 0;
      let totalDownBps = 0;
      let totalUpBps = 0;

      for (const item of items) {
        totalDownBps += Math.max(0, Math.round(item.downloadSpeedBps || 0));
        totalUpBps += Math.max(0, Math.round(item.uploadSpeedBps || 0));
        if (['downloading', 'queued', 'stalled', 'paused'].includes(item.state)) activeCount++;
        else if (item.state === 'seeding') seedingCount++;
        else if (item.state === 'completed') readyCount++;

        const itemKey = item.id.toLowerCase();
        if (matchedItemIdsForGrabs.has(itemKey)) continue;
        if (!itemMatchesWatchedCategories(item, configuredCats, row.implementation)) continue;
        // Deduplicate slskd child track items when a parent album grab already owns the same Soulseek user::folder prefix.
        if (proto === 'soulseek') {
          if ([...matchedItemIdsForGrabs].some((m) => itemKey.startsWith(`${m}/`))) continue;
        }

        seenItemIds.add(itemKey);
        const prev = trackedByKey.get(`${row.id}:${itemKey}`);
        // Never adopt or overwrite Muse-originated grabs (including failed/blocked grabs) in the external adoption loop!
        if (prev && (prev.origin === 'muse' || prev.grab_id || prev.state === 'ignored' || prev.state === 'imported')) {
          await db.query(`update tracked_download set last_seen_at = now() where id = $1`, [prev.id]);
          continue;
        }
        if (!prev && claimedItemIds.has(itemKey)) continue;

        const remote = downloadRemotePath(item);
        const mappedLocal = remote ? mapPath(mappings, row.id, remote) : null;
        const curBytes = Math.max(0, Math.round(item.downloadedBytes || 0));

        let workId = prev?.work_id ?? null;
        let unitIds = prev?.unit_ids ?? [];
        if (!workId) {
          const matched = await matchExternalItemToWork(db, await loadWorksIndex(), item.name, item.category);
          if (matched) {
            workId = matched.workId;
            unitIds = matched.unitIds;
          }
        }

        const isCompleted = item.state === 'completed' || item.state === 'seeding';
        let state: TrackedState;
        let status: TrackedStatus = 'ok';
        let messages: StatusMessage[] = [];

        if (prev?.state === 'importing') {
          state = 'importing';
        } else if (item.state === 'failed') {
          state = 'failed';
          status = 'error';
          messages.push({ code: 'client-failed', message: item.errorMessage ?? `${row.name} reported a failed download.` });
        } else if (item.stage) {
          state = 'post_processing';
        } else if (isCompleted) {
          const prevBlockCodes = new Set((prev?.status_messages ?? []).map((m) => m.code));
          const prevBlocked = prev?.state === 'import_blocked';
          const resolvedUnmatched = prevBlocked && prevBlockCodes.has('unmatched-external') && Boolean(workId);
          const resolvedPath = prevBlocked && prevBlockCodes.has('path-mismatch') && Boolean(mappedLocal && await exists(mappedLocal));

          if (!workId) {
            state = 'import_blocked';
            status = 'warning';
            messages.push({ code: 'unmatched-external', message: `Completed in ${row.name} but doesn’t match a title in your library yet. Open Manual Import to assign.` });
          } else if (!mappedLocal) {
            state = 'import_blocked';
            status = 'warning';
            messages.push({ code: 'missing-path', message: `${row.name} did not report a file path for this completed download.` });
          } else if (!(await exists(mappedLocal))) {
            state = 'import_blocked';
            status = 'error';
            messages.push({ code: 'path-mismatch', message: `Container path ${remote ?? mappedLocal} is not visible to Muse. Auto-heal or add a path mapping.` });
          } else if (prevBlocked && !resolvedUnmatched && !resolvedPath) {
            // Preserve non-path/non-match block reasons (downgrade, sample, no-media-files, import-error) so we never loop every 30s!
            state = 'import_blocked';
            status = prev.status;
            messages = prev.status_messages ?? [];
          } else {
            state = 'import_pending';
            messages.push({ code: 'external-matched', message: `Auto-matched from ${row.name} — ready to import into your library.` });
          }
        } else if (item.state === 'stalled') {
          state = 'downloading';
          status = 'warning';
          messages.push({ code: 'stalled', message: `Stalled in ${row.name}` });
        } else if (item.state === 'queued' || item.state === 'paused') {
          state = 'queued';
        } else {
          state = 'downloading';
        }

        try {
          const { rows: [upserted] } = await db.query<{ id: string; state: TrackedState }>(
            `insert into tracked_download (
               client_id, client_item_id, protocol, origin, work_id, unit_ids, title, category,
               state, status, status_messages, stage, size_bytes, downloaded_bytes, progress,
               speed_bytes_sec, upload_speed_bytes_sec, eta_seconds, seeders, leechers, ratio, seeding_seconds,
               output_path, local_path, last_progress_bytes, last_progress_at, last_seen_at, updated_at
             ) values (
               $1, $2, $3, 'external', $4, $5, $6, $7,
               $8, $9, $10::jsonb, $11, $12, $13, $14,
               $15, $16, $17, $18, $19, $20, $21,
               $22, $23, $24, now(), now(), now()
             )
             on conflict (client_id, client_item_id) do update set
               work_id = coalesce(tracked_download.work_id, excluded.work_id),
               unit_ids = case when cardinality(tracked_download.unit_ids) > 0 then tracked_download.unit_ids else excluded.unit_ids end,
               title = excluded.title,
               category = excluded.category,
               state = case
                 when tracked_download.state in ('importing', 'imported', 'ignored') then tracked_download.state
                 else excluded.state
               end,
               status = case
                 when tracked_download.state in ('importing', 'imported', 'ignored') then tracked_download.status
                 else excluded.status
               end,
               status_messages = case
                 when tracked_download.state in ('importing', 'imported', 'ignored') then tracked_download.status_messages
                 else excluded.status_messages
               end,
               stage = excluded.stage,
               size_bytes = excluded.size_bytes,
               downloaded_bytes = excluded.downloaded_bytes,
               progress = excluded.progress,
               speed_bytes_sec = excluded.speed_bytes_sec,
               upload_speed_bytes_sec = excluded.upload_speed_bytes_sec,
               eta_seconds = excluded.eta_seconds,
               seeders = excluded.seeders,
               leechers = excluded.leechers,
               ratio = excluded.ratio,
               seeding_seconds = excluded.seeding_seconds,
               output_path = excluded.output_path,
               local_path = excluded.local_path,
               last_progress_bytes = greatest(tracked_download.last_progress_bytes, excluded.last_progress_bytes),
               last_progress_at = case
                 when excluded.downloaded_bytes > tracked_download.last_progress_bytes then now()
                 else tracked_download.last_progress_at
               end,
               last_seen_at = now(),
               updated_at = now()
             returning id, state`,
            [
              row.id, item.id, proto, workId, unitIds, item.name, item.category ?? null,
              state, status, JSON.stringify(messages), item.stage ?? null,
              Math.max(0, Math.round(item.sizeBytes || 0)), curBytes, item.progress ?? 0,
              Math.max(0, Math.round(item.downloadSpeedBps || 0)), Math.max(0, Math.round(item.uploadSpeedBps || 0)),
              clampInt4(item.etaSeconds), clampInt4(item.seeders), clampInt4(item.leechers), item.ratio ?? null, clampInt4(item.seedingSeconds),
              remote, mappedLocal, curBytes,
            ],
          );
          trackedCount++;

          // Automatically adopt and enqueue matched external downloads when enabled!
          if (upserted && upserted.state === 'import_pending' && workId && handling.completedHandling && handling.adoptExternalDownloads) {
            await enqueue(db, 'import-tracked-download', { trackedId: upserted.id }, { dedupeKey: `import-tracked:${upserted.id}` });
          }
        } catch (itemErr) {
          console.error('[tracked-downloads] failed to sync external item', item.id, itemErr instanceof Error ? itemErr.message : itemErr);
        }
      }

      // Persist live client telemetry snapshot.
      await db.query(
        `insert into download_client_state (
           client_id, reachable, paused, version, download_speed_bps, upload_speed_bps,
           free_space_bytes, active_count, ready_count, seeding_count, last_error, polled_at
         ) values ($1, true, $2, $3, $4, $5, $6, $7, $8, $9, null, now())
         on conflict (client_id) do update set
           reachable = true,
           paused = excluded.paused,
           version = coalesce(excluded.version, download_client_state.version),
           download_speed_bps = excluded.download_speed_bps,
           upload_speed_bps = excluded.upload_speed_bps,
           free_space_bytes = coalesce(excluded.free_space_bytes, download_client_state.free_space_bytes),
           active_count = excluded.active_count,
           ready_count = excluded.ready_count,
           seeding_count = excluded.seeding_count,
           last_error = null,
           polled_at = now()`,
        [
          row.id,
          cachedInfo?.paused ?? false,
          cachedInfo?.version ?? null,
          totalDownBps,
          totalUpBps,
          cachedInfo?.freeSpaceBytes ?? null,
          activeCount,
          readyCount,
          seedingCount,
        ],
      );

      // Remove external tracked rows that were deleted from the client and are no longer active.
      if (seenItemIds.size > 0) {
        await db.query(
          `delete from tracked_download
           where client_id = $1 and origin = 'external' and state not in ('importing', 'imported')
             and lower(client_item_id) <> all($2::text[])`,
          [row.id, [...seenItemIds]],
        );
      } else {
        await db.query(
          `delete from tracked_download
           where client_id = $1 and origin = 'external' and state not in ('importing', 'imported')`,
          [row.id],
        );
      }
    }

    setQueueSnapshot(snapshot);
    publish('queue', snapshot);
    publish('downloads', { updatedAt: new Date().toISOString() });
    return { polledClients, trackedCount };
  } finally {
    if (locked) {
      await lockClient.query(`select pg_advisory_unlock($1)`, [POLL_LOCK_KEY]).catch((err: unknown) => {
        unlockErr = err instanceof Error ? err : new Error(String(err));
      });
    }
    lockClient.release(unlockErr);
  }
}

/**
 * Safely imports a tracked download (either Muse-grabbed or external/adopted from SABnzbd/qBittorrent)
 * through the pre-import gatekeeper, atomic file placement, Usenet folder cleanup, and immediate history removal.
 */
export async function importTrackedDownload(
  db: pg.Pool,
  trackedId: string,
  opts?: { workId?: string; localPath?: string; mode?: 'keep' | 'move'; force?: boolean; fetch?: Fetch },
): Promise<{ imported: string[]; blocked?: string }> {
  const { rows: [td] } = await db.query<{
    id: string;
    client_id: string;
    client_item_id: string;
    protocol: string;
    origin: string;
    grab_id: string | null;
    work_id: string | null;
    unit_ids: string[];
    title: string;
    state: TrackedState;
    output_path: string | null;
    local_path: string | null;
    client_name: string;
    client_impl: string;
    client_settings: Record<string, unknown>;
    client_options: Record<string, unknown> | null;
    client_enabled: boolean;
  }>(
    `select td.*, c.name as client_name, c.implementation as client_impl, c.settings as client_settings, c.options as client_options, c.enabled as client_enabled
     from tracked_download td join download_client c on c.id = td.client_id
     where td.id = $1`,
    [trackedId],
  );
  if (!td || td.state === 'imported') return { imported: [] };

  // If linked to a Muse grab, run the canonical grab importer (which also updates tracked_download).
  if (td.grab_id) {
    const resolvedLocal = opts?.localPath?.trim()
      || (td.output_path ? await localPath(db, td.client_id, td.output_path) : null)
      || td.local_path;
    await importDownload(db, td.grab_id, resolvedLocal, td.output_path ?? resolvedLocal, { force: opts?.force, retry: true, fetch: opts?.fetch });
    const { rows: [after] } = await db.query<{ state: string; status_messages: StatusMessage[] }>(`select state, status_messages from tracked_download where id = $1`, [trackedId]);
    if (after?.state === 'imported') return { imported: [td.title] };
    return { imported: [], blocked: after?.status_messages?.[0]?.message ?? 'Import blocked' };
  }

  // External/adopted client download import with advisory lock.
  const lockClient = await db.connect();
  let locked = false;
  let unlockErr: Error | undefined;
  try {
    const lockRes = await lockClient.query<{ locked: boolean }>(`select pg_try_advisory_lock(hashtext($1)) as locked`, [`import-tracked:${trackedId}`]);
    locked = Boolean(lockRes.rows[0]?.locked);
    if (!locked) return { imported: [] };

    const targetWorkId = opts?.workId ?? td.work_id;
    if (!targetWorkId) {
      const msg = 'No library title assigned. Open Manual Import to pick the matching movie, show, or album.';
      await db.query(
        `update tracked_download set state = 'import_blocked', status = 'warning', status_messages = $2::jsonb, updated_at = now() where id = $1`,
        [trackedId, JSON.stringify([{ code: 'unmatched-external', message: msg }])],
      );
      return { imported: [], blocked: msg };
    }

    const w = await workInfo(db, targetWorkId);
    if (!w) {
      const msg = 'Matched title is no longer in your library.';
      await db.query(
        `update tracked_download set state = 'import_blocked', status = 'warning', status_messages = $2::jsonb, updated_at = now() where id = $1`,
        [trackedId, JSON.stringify([{ code: 'work-missing', message: msg }])],
      );
      return { imported: [], blocked: msg };
    }

    const rawRemote = td.output_path ?? opts?.localPath?.trim() ?? td.local_path;
    let path = opts?.localPath?.trim()
      || (rawRemote ? await localPath(db, td.client_id, rawRemote) : null)
      || td.local_path;
    if (!path || !rawRemote) {
      const msg = `${td.client_name} did not report a completed file path.`;
      await db.query(
        `update tracked_download set state = 'import_blocked', status = 'warning', status_messages = $2::jsonb, updated_at = now() where id = $1`,
        [trackedId, JSON.stringify([{ code: 'missing-path', message: msg }])],
      );
      return { imported: [], blocked: msg };
    }

    const claimed = await db.query(
      `update tracked_download set state = 'importing', work_id = $2, stage = 'probing', importing_started_at = now(), updated_at = now()
       where id = $1 and state not in ('importing', 'imported')`,
      [trackedId, w.id],
    );
    if (!claimed.rowCount) return { imported: [] };

    const isUsenet = td.protocol === 'usenet' || ['sabnzbd', 'nzbget'].includes(td.client_impl.toLowerCase());
    const wantExt = isMusicKind(w.kind) ? AUDIO_EXT_RE : VIDEO_EXT_RE;
    let unpacked: Awaited<ReturnType<typeof unpackDownloadArchives>> = null;
    let unpackedSubs: Awaited<ReturnType<typeof unpackDownloadArchives>> = null;

    try {
      if (!(await exists(path))) {
        const discovered = await discoverClientPathMapping(db, td.client_id, [{ remotePath: rawRemote, name: td.title }]);
        let healedPath: string | null = null;
        if (discovered && !discovered.ambiguous) {
          const candidate = mapPath([{ id: 'healed', clientId: td.client_id, remote: discovered.remote, local: discovered.local }], td.client_id, rawRemote);
          if (await exists(candidate)) {
            await applySelfHealedPathMapping(db, {
              clientId: td.client_id,
              clientName: td.client_name,
              discovered,
              workId: w.id,
            });
            healedPath = candidate;
          }
        }
        if (!healedPath) {
          const msg = `Muse can’t read ${path}. Map ${dirname(rawRemote)} in Settings → Download clients.`;
          await db.query(
            `update tracked_download set state = 'import_blocked', status = 'error', stage = null, importing_started_at = null, status_messages = $2::jsonb, updated_at = now() where id = $1`,
            [trackedId, JSON.stringify([{ code: 'path-mismatch', message: msg }])],
          );
          return { imported: [], blocked: msg };
        }
        path = healedPath;
      }

      const { rows: rootRows } = await db.query<{ path: string }>(`select path from root_folder`);
      const resSource = resolvePath(path);
      const sourceOutsideLibrary = !rootRows.some((r) => {
        const resRoot = resolvePath(r.path);
        return isPathInside(resRoot, resSource) || isPathInside(resSource, resRoot);
      });

      let files = await mediaFiles(path, wantExt);
      let unpackErr: { code: string; message: string } | null = null;
      const dlCfg = await getConfig(db, 'downloads');
      if (!files.length && dlCfg.autoUnpack) {
        await db.query(`update tracked_download set stage = 'unpacking', updated_at = now() where id = $1`, [trackedId]);
        try {
          unpacked = await unpackDownloadArchives(path);
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'ARCHIVE_ENCRYPTED' || code === 'ARCHIVE_CORRUPT' || code === 'ARCHIVE_UNSAFE' || code === 'MISSING_UNPACK_TOOL') {
            unpackErr = { code: code.toLowerCase().replace(/_/g, '-'), message: (err as Error).message };
          }
        }
        if (unpacked) files = await mediaFiles(unpacked.stagingDir, wantExt);
      } else if (files.length && !isMusicKind(w.kind) && dlCfg.autoUnpack) {
        const subArchives = await findSubtitleArchives(path);
        if (subArchives.length) {
          unpackedSubs = await unpackDownloadArchives(path, subArchives).catch(() => null);
        }
      }
      if (!files.length) {
        const msg = unpackErr?.message ?? `No importable ${isMusicKind(w.kind) ? 'audio' : 'video'} files found in ${path}.`;
        await db.query(
          `update tracked_download set state = 'import_blocked', status = 'error', stage = null, importing_started_at = null, status_messages = $2::jsonb, updated_at = now() where id = $1`,
          [trackedId, JSON.stringify([{ code: unpackErr?.code ?? 'no-media-files', message: msg }])],
        );
        return { imported: [], blocked: msg };
      }

      if (w.kind === 'movie' && files.length > 1) {
        const sized = await Promise.all(files.map(async (fPath) => ({ file: fPath, size: (await stat(fPath)).size })));
        files = [sized.reduce((a, b) => (b.size > a.size ? b : a)).file];
      }

      const releaseFacts = parse(td.title);
      const sceneRules = w.kind === 'series' ? await getSceneMappings(db, w.id).catch(() => []) : [];
      const mediaCfg = await getConfig(db, 'media');
      const target = await targetFor(db, w.id, null);
      const importMode: ImportMode = opts?.mode === 'keep'
        ? 'keep'
        : opts?.mode === 'move'
          ? (!unpacked && sourceOutsideLibrary ? 'move' : 'keep')
          : (isUsenet && !unpacked && sourceOutsideLibrary ? 'move' : 'keep');

      const unitBySE = new Map<string, string>();
      if (w.kind === 'series') {
        const { rows: epRows } = await db.query<{ id: string; s: number | null; e: number | null }>(
          `select id, (numbering->'aired'->>'season')::int as s, (numbering->'aired'->>'episode')::int as e
           from unit where work_id = $1 and kind = 'episode'`,
          [w.id],
        );
        for (const u of epRows) if (u.s !== null && u.e !== null) unitBySE.set(`${u.s}:${u.e}`, u.id);
      }

      await db.query(`update tracked_download set stage = $2, local_path = $3, updated_at = now() where id = $1`, [trackedId, importMode === 'move' ? 'moving' : 'hardlinking', path]);

      const imported: string[] = [];
      const blockedReasons: StatusMessage[] = [];

      for (const file of files) {
        const own = parse(basename(file, extname(file)));
        const isSingle = files.length === 1;
        let mappedSeason = own.season ?? (isSingle ? releaseFacts.season : undefined);
        let mappedEpisodes = own.episodes?.length ? own.episodes : (isSingle ? releaseFacts.episodes : undefined);
        let canonicalMapped = false;

        if (w.kind === 'series' && sceneRules.length && mappedSeason !== undefined && mappedEpisodes?.length) {
          const pairs = mappedEpisodes.map((ep) => sceneToCanonical(sceneRules, { season: mappedSeason!, episode: ep }) ?? { season: mappedSeason!, episode: ep });
          const seasons = [...new Set(pairs.map((p) => p.season))];
          if (seasons.length === 1) {
            mappedSeason = seasons[0]!;
            mappedEpisodes = pairs.map((p) => p.episode);
            canonicalMapped = true;
          }
        }
        if (w.kind === 'series' && files.length > 1 && !mappedEpisodes?.length) continue;

        const baseFacts = {
          ...releaseFacts,
          ...(mappedEpisodes ? { season: mappedSeason, episodes: mappedEpisodes } : {}),
          ...(canonicalMapped ? { canonicalMapped: true } : {}),
          ...(isMusicKind(w.kind) ? { file: basename(file, extname(file)) } : {}),
        };
        const resolvedUnitIds = w.kind === 'series' && mappedSeason !== undefined && mappedEpisodes?.length
          ? mappedEpisodes.map((ep) => unitBySE.get(`${mappedSeason}:${ep}`)).filter((id): id is string => Boolean(id))
          : td.unit_ids;

        const decision = await evaluatePreImportQuality(db, {
          workId: w.id,
          workKind: w.kind,
          runtimeMin: w.runtime,
          originalLanguage: w.original_language,
          filePath: file,
          releaseTitle: td.title,
          facts: baseFacts,
          unitIds: resolvedUnitIds,
          version: null,
          target,
          propersMode: mediaCfg.propers,
          force: opts?.force,
        });
        if (!decision.allowed) {
          blockedReasons.push({ code: decision.code, message: decision.reason });
          continue;
        }
        const extraSubDirs = [
          ...(unpacked ? [unpacked.stagingDir] : []),
          ...(unpackedSubs ? [unpackedSubs.stagingDir] : []),
          ...(unpacked && path !== unpacked.stagingDir ? [path] : []),
        ];
        imported.push(await importFile(db, w, file, td.title, decision.enrichedFacts, importMode, {
          isSingleVideo: !isMusicKind(w.kind) && files.length === 1,
          extraSubDirs,
          fromStaging: Boolean(unpacked),
        }));
      }

      if (!imported.length) {
        const primary = blockedReasons[0];
        const msg = primary?.message ?? `Couldn’t match files in ${path} to episodes. Use Manual Import.`;
        await db.query(
          `update tracked_download set state = 'import_blocked', status = $2, stage = null, importing_started_at = null, status_messages = $3::jsonb, updated_at = now() where id = $1`,
          [trackedId, primary?.code === 'downgrade' ? 'warning' : 'error', JSON.stringify(blockedReasons.length ? blockedReasons : [{ code: 'unmatched', message: msg }])],
        );
        return { imported: [], blocked: msg };
      }

      if (w.kind === 'album') await mapMusicFiles(db, w.id).catch(() => undefined);
      if (isUsenet && sourceOutsideLibrary && opts?.mode !== 'keep') await cleanupUsenetJobFolder(db, path).catch(() => undefined);

      // Clean Usenet client history immediately after verified import (unless user explicitly requested Keep).
      if (isUsenet && opts?.mode !== 'keep' && effectiveRemoveCompleted({ implementation: td.client_impl, options: td.client_options ?? undefined })) {
        const cli = clientFor({
          id: td.client_id,
          name: td.client_name,
          implementation: td.client_impl,
          settings: td.client_settings,
          options: td.client_options ?? undefined,
          enabled: td.client_enabled,
        }, opts?.fetch);
        await cli.remove(td.client_item_id, false).catch((err: unknown) => {
          logHook.record?.('warn', 'downloads', `Could not remove completed job ${td.client_item_id} from ${td.client_name}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }

      await db.query(
        `update tracked_download set state = 'imported', status = 'ok', stage = null, importing_started_at = null, status_messages = '[]'::jsonb, updated_at = now() where id = $1`,
        [trackedId],
      );
      await logActivity(db, { kind: 'imported', workId: w.id, message: `Imported external download ${td.title} from ${td.client_name}`, data: { files: imported } });
      await notifyHook.send?.(db, { type: 'imported', workId: w.id });
      void dispatchAutomationHooks(db, { event: 'import', workId: w.id, title: w.title, year: w.year, kind: w.kind, path: imported[0] }).catch(() => undefined);
      await refreshHook.refresh?.(db, [...new Set(imported.map((fp) => dirname(fp)))]);
      await finalizeImportedWorkRequests(db, w, releaseFacts);
      publish('downloads', { updatedAt: new Date().toISOString() });
      return { imported };
    } catch (err) {
      const msg = (err as Error).message || 'Unexpected error while importing external download';
      const errCode = (err as { code?: string }).code === 'library-path-error' ? 'library-path-error' : 'import-error';
      await db.query(
        `update tracked_download set state = 'import_blocked', status = 'error', stage = null, importing_started_at = null, status_messages = $2::jsonb, updated_at = now() where id = $1`,
        [trackedId, JSON.stringify([{ code: errCode, message: msg }])],
      ).catch(() => undefined);
      return { imported: [], blocked: msg };
    } finally {
      await unpacked?.cleanup().catch(() => undefined);
      await unpackedSubs?.cleanup().catch(() => undefined);
    }
  } finally {
    if (locked) {
      await lockClient.query(`select pg_advisory_unlock(hashtext($1))`, [`import-tracked:${trackedId}`]).catch((err: unknown) => {
        unlockErr = err instanceof Error ? err : new Error(String(err));
      });
    }
    lockClient.release(unlockErr);
  }
}

export type DownloadsOverviewResponse = {
  clients: {
    id: string;
    name: string;
    implementation: string;
    protocol: 'usenet' | 'torrent' | 'soulseek';
    reachable: boolean;
    paused: boolean;
    version: string | null;
    downloadSpeedBps: number;
    uploadSpeedBps: number;
    freeSpaceBytes: number | null;
    activeCount: number;
    readyCount: number;
    seedingCount: number;
    lastError: string | null;
    polledAt: string | null;
    hasPathIssue: boolean;
  }[];
  items: {
    id: string;
    grabId: string | null;
    clientId: string;
    clientName: string;
    clientItemId: string;
    protocol: string;
    origin: 'muse' | 'external';
    workId: string | null;
    workTitle: string;
    workKind: string | null;
    workYear: number | null;
    posterPath: string | null;
    backdropPath: string | null;
    unitIds: string[];
    unitLabel: string | null;
    releaseTitle: string | null;
    qualityLabel: string | null;
    indexer: string | null;
    verdict: string | null;
    category: string | null;
    state: TrackedState;
    status: TrackedStatus;
    statusMessages: StatusMessage[];
    stage: string | null;
    sizeBytes: number;
    downloadedBytes: number;
    progress: number;
    speedBps: number;
    uploadSpeedBps: number;
    etaSeconds: number | null;
    seeders: number | null;
    leechers: number | null;
    ratio: number | null;
    seedingSeconds: number | null;
    outputPath: string | null;
    localPath: string | null;
    updatedAt: string;
  }[];
  summary: {
    totalDownloadBps: number;
    totalUploadBps: number;
    activeCount: number;
    processingCount: number;
    readyCount: number;
    blockedCount: number;
    externalCount: number;
    failedCount: number;
  };
};

/** Returns the unified real-time Downloads Command Center overview (clients + tracked Muse & external items). */
export async function getDownloadsOverview(
  db: pg.Pool,
  opts: { isAdmin: boolean; visibleWorkIds?: Set<string> | null },
): Promise<DownloadsOverviewResponse> {
  const [{ rows: clientRows }, { rows: tdRows }, { rows: unpolledGrabRows }] = await Promise.all([
    db.query<{
      id: string;
      name: string;
      implementation: string;
      reachable: boolean | null;
      paused: boolean | null;
      version: string | null;
      download_speed_bps: string | null;
      upload_speed_bps: string | null;
      free_space_bytes: string | null;
      active_count: number | null;
      ready_count: number | null;
      seeding_count: number | null;
      last_error: string | null;
      polled_at: Date | null;
    }>(
      `select c.id, c.name, c.implementation,
              s.reachable, s.paused, s.version, s.download_speed_bps, s.upload_speed_bps,
              s.free_space_bytes, s.active_count, s.ready_count, s.seeding_count, s.last_error, s.polled_at
       from download_client c
       left join download_client_state s on s.client_id = c.id
       where c.enabled
       order by coalesce((c.options->>'priority')::int, 1), c.name`,
    ),
    db.query<{
      id: string;
      grab_id: string | null;
      client_id: string;
      client_name: string;
      client_item_id: string;
      protocol: string;
      origin: 'muse' | 'external';
      work_id: string | null;
      work_title: string | null;
      work_kind: string | null;
      work_year: number | null;
      poster_path: string | null;
      backdrop_path: string | null;
      unit_ids: string[];
      title: string;
      category: string | null;
      state: TrackedState;
      status: TrackedStatus;
      status_messages: StatusMessage[];
      stage: string | null;
      size_bytes: string;
      downloaded_bytes: string;
      progress: number;
      speed_bytes_sec: string;
      upload_speed_bytes_sec: string;
      eta_seconds: number | null;
      seeders: number | null;
      leechers: number | null;
      ratio: number | null;
      seeding_seconds: number | null;
      output_path: string | null;
      local_path: string | null;
      verdict: string | null;
      indexer: string | null;
      updated_at: Date;
    }>(
      `select td.id, td.grab_id, td.client_id, c.name as client_name, td.client_item_id,
              td.protocol, td.origin, td.work_id, w.title as work_title, w.kind as work_kind,
              w.year as work_year, w.metadata->>'poster_path' as poster_path, w.metadata->>'backdrop_path' as backdrop_path,
              td.unit_ids, td.title,
              td.category, td.state, td.status, td.status_messages, td.stage,
              td.size_bytes, td.downloaded_bytes, td.progress, td.speed_bytes_sec,
              td.upload_speed_bytes_sec, td.eta_seconds, td.seeders, td.leechers,
              td.ratio, td.seeding_seconds, td.output_path, td.local_path,
              g.verdict, g.release->>'indexer' as indexer, td.updated_at
       from tracked_download td
       join download_client c on c.id = td.client_id
       left join work w on w.id = td.work_id
       left join grab g on g.id = td.grab_id
       where td.state not in ('ignored')
         and (td.state <> 'imported' or td.updated_at > now() - interval '24 hours')
       order by
         case td.state
           when 'importing' then 0
           when 'post_processing' then 1
           when 'downloading' then 2
           when 'import_blocked' then 3
           when 'import_pending' then 4
           when 'queued' then 5
           when 'failed' then 6
           else 7
         end,
         td.updated_at desc
       limit 250`,
    ),
    db.query<{
      id: string;
      client_id: string | null;
      client_name: string | null;
      client_item_id: string | null;
      protocol: string | null;
      work_id: string;
      work_title: string;
      work_kind: string;
      work_year: number | null;
      poster_path: string | null;
      backdrop_path: string | null;
      unit_ids: string[];
      title: string;
      status: string;
      error: string | null;
      verdict: string | null;
      indexer: string | null;
      size_bytes: string | null;
      grabbed_at: Date;
    }>(
      `select g.id, g.client_id, c.name as client_name, g.client_item_id,
              g.release->>'protocol' as protocol, g.work_id,
              w.title as work_title, w.kind as work_kind, w.year as work_year,
              w.metadata->>'poster_path' as poster_path, w.metadata->>'backdrop_path' as backdrop_path,
              coalesce(g.unit_ids, '{}'::uuid[]) as unit_ids,
              coalesce(g.release->>'title', w.title) as title,
              g.status, g.error, g.verdict, g.release->>'indexer' as indexer,
              g.release->>'sizeBytes' as size_bytes, g.grabbed_at
       from grab g
       join work w on w.id = g.work_id
       left join download_client c on c.id = g.client_id
       where not exists (select 1 from tracked_download td where td.grab_id = g.id)
         and (g.status in ('grabbed', 'downloading', 'importing', 'failed')
              or (g.status = 'imported' and g.grabbed_at > now() - interval '24 hours'))
       order by g.grabbed_at desc
       limit 100`,
    ),
  ]);

  // Resolve human-readable episode/track labels for unit_ids (fixes the "5 episodes all say Severance" UI bug!).
  const allUnitIds = [...new Set([
    ...tdRows.flatMap((r) => r.unit_ids ?? []),
    ...unpolledGrabRows.flatMap((r) => r.unit_ids ?? []),
  ])];
  const unitMeta = new Map<string, { season: number | null; episode: number | null; title: string | null }>();
  if (allUnitIds.length) {
    const { rows: uRows } = await db.query<{ id: string; s: number | null; e: number | null; title: string | null }>(
      `select id, (numbering->'aired'->>'season')::int as s, (numbering->'aired'->>'episode')::int as e, title
       from unit where id = any($1::uuid[])`,
      [allUnitIds],
    );
    for (const u of uRows) unitMeta.set(u.id, { season: u.s, episode: u.e, title: u.title });
  }

  const formatUnitLabel = (row: { unit_ids: string[]; title: string; work_year: number | null }): string | null => {
    if (row.unit_ids?.length) {
      const units = row.unit_ids.map((id) => unitMeta.get(id)).filter((u): u is NonNullable<typeof u> => Boolean(u));
      if (units.length === 1 && units[0]!.season !== null && units[0]!.episode !== null) {
        const s = String(units[0]!.season).padStart(2, '0');
        const e = String(units[0]!.episode).padStart(2, '0');
        return units[0]!.title ? `S${s} E${e} · ${units[0]!.title}` : `S${s} E${e}`;
      }
      if (units.length > 1) {
        const seasons = [...new Set(units.map((u) => u.season).filter((s): s is number => s !== null))];
        if (seasons.length === 1) return `Season ${String(seasons[0]!).padStart(2, '0')} · ${units.length} episodes`;
        return `${units.length} episodes`;
      }
    }
    const parsed = parse(row.title);
    if (parsed.season !== undefined && parsed.episodes?.length === 1) {
      return `S${String(parsed.season).padStart(2, '0')} E${String(parsed.episodes[0]!).padStart(2, '0')}`;
    }
    if (parsed.season !== undefined && (parsed.seasonPack || (parsed.episodes?.length ?? 0) > 1)) {
      return `Season ${String(parsed.season).padStart(2, '0')}`;
    }
    return row.work_year ? String(row.work_year) : null;
  };

  const pathIssueClients = new Set<string>();
  const filteredRows = tdRows.filter((r) => {
    if (opts.visibleWorkIds && r.work_id && !opts.visibleWorkIds.has(r.work_id)) return false;
    if (!opts.isAdmin && r.origin === 'external' && !r.work_id) return false;
    return true;
  });

  const trackedItems = filteredRows.map((r) => {
    const msgs = Array.isArray(r.status_messages)
      ? r.status_messages.map((m) => ({
          ...m,
          level: m.level ?? (r.status === 'error' ? 'error' as const : r.status === 'warning' ? 'warning' as const : 'info' as const),
        }))
      : [];
    if (msgs.some((m) => m.code === 'path-mismatch')) pathIssueClients.add(r.client_id);
    const parsed = parse(r.title);
    const qParts = [parsed.resolution, parsed.source, ...(parsed.hdr ?? []).slice(0, 1)].filter(Boolean);
    return {
      id: r.id,
      grabId: r.grab_id,
      clientId: r.client_id,
      clientName: opts.isAdmin ? r.client_name : '',
      clientItemId: opts.isAdmin ? r.client_item_id : '',
      protocol: r.protocol,
      origin: r.origin,
      workId: r.work_id,
      workTitle: r.work_title ?? (opts.isAdmin ? r.title : 'Download'),
      workKind: r.work_kind,
      workYear: r.work_year,
      posterPath: r.poster_path,
      backdropPath: r.backdrop_path,
      unitIds: r.unit_ids ?? [],
      unitLabel: formatUnitLabel(r),
      releaseTitle: opts.isAdmin ? r.title : null,
      qualityLabel: qParts.length ? qParts.join(' ') : null,
      indexer: opts.isAdmin ? (r.indexer ?? (r.origin === 'external' ? `External · ${r.client_name}` : null)) : null,
      verdict: opts.isAdmin ? r.verdict : null,
      category: opts.isAdmin ? r.category : null,
      state: r.state,
      status: r.status,
      statusMessages: opts.isAdmin ? msgs : [],
      stage: r.stage,
      sizeBytes: Number(r.size_bytes) || 0,
      downloadedBytes: Number(r.downloaded_bytes) || 0,
      progress: Number(r.progress) || 0,
      speedBps: Number(r.speed_bytes_sec) || 0,
      uploadSpeedBps: Number(r.upload_speed_bytes_sec) || 0,
      etaSeconds: r.eta_seconds,
      seeders: r.seeders,
      leechers: r.leechers,
      ratio: r.ratio,
      seedingSeconds: r.seeding_seconds,
      outputPath: opts.isAdmin ? r.output_path : null,
      localPath: opts.isAdmin ? r.local_path : null,
      updatedAt: r.updated_at.toISOString(),
    };
  });

  const fallbackGrabItems = unpolledGrabRows
    .filter((g) => !opts.visibleWorkIds || opts.visibleWorkIds.has(g.work_id))
    .map((g) => {
      const parsed = parse(g.title);
      const qParts = [parsed.resolution, parsed.source, ...(parsed.hdr ?? []).slice(0, 1)].filter(Boolean);
      const state: TrackedState = g.status === 'failed'
        ? 'failed'
        : g.status === 'imported'
          ? 'imported'
          : g.status === 'importing'
            ? 'importing'
            : g.status === 'downloading'
              ? 'downloading'
              : 'queued';
      const status: TrackedStatus = g.status === 'failed' ? 'error' : 'ok';
      return {
        id: g.id,
        grabId: g.id,
        clientId: g.client_id ?? '',
        clientName: opts.isAdmin ? (g.client_name ?? '') : '',
        clientItemId: opts.isAdmin ? (g.client_item_id ?? '') : '',
        protocol: g.protocol ?? 'torrent',
        origin: 'muse' as const,
        workId: g.work_id,
        workTitle: g.work_title,
        workKind: g.work_kind,
        workYear: g.work_year,
        posterPath: g.poster_path,
        backdropPath: g.backdrop_path,
        unitIds: g.unit_ids ?? [],
        unitLabel: formatUnitLabel(g),
        releaseTitle: opts.isAdmin ? g.title : null,
        qualityLabel: qParts.length ? qParts.join(' ') : null,
        indexer: opts.isAdmin ? g.indexer : null,
        verdict: opts.isAdmin ? g.verdict : null,
        category: null,
        state,
        status,
        statusMessages: opts.isAdmin && g.error ? [{ code: 'grab-error', level: 'error' as const, message: g.error }] : [],
        stage: null,
        sizeBytes: Number(g.size_bytes) || 0,
        downloadedBytes: 0,
        progress: g.status === 'imported' ? 1 : 0,
        speedBps: 0,
        uploadSpeedBps: 0,
        etaSeconds: null,
        seeders: null,
        leechers: null,
        ratio: null,
        seedingSeconds: null,
        outputPath: null,
        localPath: null,
        updatedAt: g.grabbed_at.toISOString(),
      };
    });

  const items = [...trackedItems, ...fallbackGrabItems];

  const clients = clientRows.map((c) => ({
    id: c.id,
    name: c.name,
    implementation: c.implementation,
    protocol: clientProtocol(c.implementation),
    reachable: c.reachable ?? true,
    paused: c.paused ?? false,
    version: c.version,
    downloadSpeedBps: Number(c.download_speed_bps) || 0,
    uploadSpeedBps: Number(c.upload_speed_bps) || 0,
    freeSpaceBytes: c.free_space_bytes !== null ? Number(c.free_space_bytes) : null,
    activeCount: c.active_count ?? 0,
    readyCount: c.ready_count ?? 0,
    seedingCount: c.seeding_count ?? 0,
    lastError: c.last_error,
    polledAt: c.polled_at ? c.polled_at.toISOString() : null,
    hasPathIssue: pathIssueClients.has(c.id),
  }));

  return {
    clients: opts.isAdmin ? clients : [],
    items,
    summary: {
      totalDownloadBps: clients.reduce((s, c) => s + c.downloadSpeedBps, 0),
      totalUploadBps: clients.reduce((s, c) => s + c.uploadSpeedBps, 0),
      activeCount: items.filter((i) => ['queued', 'downloading'].includes(i.state)).length,
      processingCount: items.filter((i) => ['post_processing', 'importing'].includes(i.state)).length,
      readyCount: items.filter((i) => i.state === 'import_pending').length,
      blockedCount: items.filter((i) => i.state === 'import_blocked').length,
      externalCount: items.filter((i) => i.origin === 'external' && i.state !== 'imported').length,
      failedCount: items.filter((i) => i.state === 'failed' || i.state === 'failed_pending').length,
    },
  };
}
