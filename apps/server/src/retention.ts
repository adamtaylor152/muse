// Leaving Soon & retention lifecycle: queues watched titles into a Plex Collection or Jellyfin/Emby BoxSet for a grace period before recycling.
import { retentionCandidates, type Fetch, type JellyfinServer } from '@muse/mediaserver';
import { dirname } from 'node:path';
import type pg from 'pg';
import { recycle, refreshHook } from './acquire.ts';
import { getSetting, logActivity, raise, resolve, setSetting } from './jobs.ts';
import { connect, withPlex } from './routes-mediaserver.ts';

export type RetentionConfig = {
  keepDaysAfterWatched: number;
  graceDays: number;
  collectionName: string;
  pinToHome: boolean;
  rescueOnPlay: boolean;
  autoRecycle: boolean;
  excludeTags?: string[];
};

export const DEFAULT_RETENTION: RetentionConfig = {
  keepDaysAfterWatched: 0,
  graceDays: 14,
  collectionName: 'Leaving Soon',
  pinToHome: true,
  rescueOnPlay: true,
  autoRecycle: false,
  excludeTags: ['keep-forever'],
};

export async function getRetentionConfig(db: pg.Pool): Promise<RetentionConfig> {
  const raw = (await getSetting<Partial<RetentionConfig>>(db, 'retention')) ?? {};
  const excludeTags = Array.isArray(raw.excludeTags)
    ? [...new Set(raw.excludeTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))]
    : DEFAULT_RETENTION.excludeTags;
  return {
    keepDaysAfterWatched: Number(raw.keepDaysAfterWatched) || 0,
    graceDays: raw.graceDays === undefined ? DEFAULT_RETENTION.graceDays : Math.max(0, Number(raw.graceDays) || 0),
    collectionName: (raw.collectionName ?? DEFAULT_RETENTION.collectionName).trim() || DEFAULT_RETENTION.collectionName,
    pinToHome: raw.pinToHome ?? DEFAULT_RETENTION.pinToHome,
    rescueOnPlay: raw.rescueOnPlay ?? DEFAULT_RETENTION.rescueOnPlay,
    autoRecycle: raw.autoRecycle ?? DEFAULT_RETENTION.autoRecycle,
    excludeTags,
  };
}

type PlexServerRow = Parameters<typeof withPlex>[1];

/**
 * Keeps a "Leaving Soon" collection in step with `retention_item` rows in `queued` state on every Plex, Jellyfin, and Emby server,
 * pinning it to Plex Home when configured and deleting the collection when empty.
 */
export async function syncLeavingSoonCollections(db: pg.Pool, fetchImpl?: Fetch) {
  const cfg = await getRetentionConfig(db);
  const { rows: servers } = await db.query<PlexServerRow>(`select id, kind, name, settings from media_server where kind in ('plex', 'jellyfin', 'emby')`);
  if (!servers.length) return { servers: 0, synced: 0 };

  const { rows: queued } = await db.query<{ work_id: string }>(`select work_id from retention_item where status = 'queued'`);
  const queuedIds = queued.map((r) => r.work_id);

  let synced = 0;
  for (const row of servers) {
    try {
      const saved = (await getSetting<Record<string, string>>(db, `retention.collections:${row.id}`)) ?? {};
      const next: Record<string, string> = { ...saved };
      const { rows: mediaRows } = queuedIds.length
        ? await db.query<{ key: string; section_key: string; type: 'movie' | 'show' }>(
          `select key, section_key, type from media_item where server_id = $1 and work_id = any ($2::uuid[]) and type in ('movie', 'show')`,
          [row.id, queuedIds],
        )
        : { rows: [] };

      if (row.kind === 'jellyfin' || row.kind === 'emby') {
        const jf = connect(row, fetchImpl) as JellyfinServer;
        const wantIds = [...new Set(mediaRows.map((m) => m.key))];
        let colId = next.boxset;
        if (!colId) {
          const cols = await jf.collections().catch(() => []);
          const found = cols.find((c) => c.title.toLowerCase() === cfg.collectionName.toLowerCase());
          if (found) colId = found.ratingKey;
        }
        if (!wantIds.length) {
          if (colId) {
            await jf.deleteCollection(colId).catch(() => {});
            delete next.boxset;
          }
        } else {
          const existing = colId ? await jf.collectionItems(colId).catch(() => null) : null;
          if (!colId || existing === null) {
            colId = await jf.createCollection(cfg.collectionName, wantIds);
            next.boxset = colId;
            synced += wantIds.length;
          } else {
            const haveSet = new Set(existing);
            const wantSet = new Set(wantIds);
            const toAdd = wantIds.filter((k) => !haveSet.has(k));
            const toRemove = existing.filter((k) => !wantSet.has(k));
            if (toAdd.length) await jf.addToCollection(colId, toAdd);
            if (toRemove.length) await jf.removeFromCollection(colId, toRemove).catch(() => {});
            next.boxset = colId;
            synced += wantIds.length;
          }
        }
        await setSetting(db, `retention.collections:${row.id}`, next);
        continue;
      }

      const bySection = new Map<string, { type: 'movie' | 'show'; keys: string[] }>();
      for (const m of mediaRows) {
        const entry = bySection.get(m.section_key) ?? { type: m.type, keys: [] };
        entry.keys.push(m.key);
        bySection.set(m.section_key, entry);
      }

      await withPlex(db, row, fetchImpl, async (plex) => {
        const machineId = row.settings.machineId ?? (await plex.identity()).machineIdentifier;
        const sections = (await plex.sections()).filter((s) => s.type === 'movie' || s.type === 'show');
        for (const section of sections) {
          const want = bySection.get(section.key);
          const wantKeys = want ? [...new Set(want.keys)] : [];
          let colKey = next[section.key];
          // Look up by title if we haven't stored a key yet (or after a reinstall).
          if (!colKey) {
            const cols = await plex.collections(section.key).catch(() => []);
            const found = cols.find((c) => c.title.toLowerCase() === cfg.collectionName.toLowerCase());
            if (found) colKey = found.ratingKey;
          }

          if (!wantKeys.length) {
            if (colKey) {
              await plex.deleteCollection(colKey).catch(() => {});
              delete next[section.key];
            }
            continue;
          }

          const existing = colKey ? await plex.collectionItems(colKey).catch(() => null) : null;
          if (!colKey || existing === null) {
            // New collection, or it was removed in Plex: create (or recreate) it.
            colKey = await plex.createCollection({ machineId, sectionKey: section.key, type: section.type as 'movie' | 'show', title: cfg.collectionName, keys: wantKeys });
            next[section.key] = colKey;
            if (cfg.pinToHome) await plex.promoteCollection(section.key, colKey).catch(() => {});
            synced += wantKeys.length;
            continue;
          }

          const haveSet = new Set(existing);
          const wantSet = new Set(wantKeys);
          const toAdd = wantKeys.filter((k) => !haveSet.has(k));
          const toRemove = existing.filter((k) => !wantSet.has(k));
          if (toAdd.length) await plex.addToCollection(colKey, machineId, toAdd);
          for (const k of toRemove) await plex.removeFromCollection(colKey, k).catch(() => {});
          if (cfg.pinToHome) await plex.promoteCollection(section.key, colKey).catch(() => {});
          next[section.key] = colKey;
          synced += wantKeys.length;
        }
      });

      await setSetting(db, `retention.collections:${row.id}`, next);
    } catch (err) {
      await logActivity(db, { kind: 'retention-sync-failed', message: `Couldn’t update ${cfg.collectionName} on ${row.name}: ${(err as Error).message.slice(0, 140)}`, data: { serverId: row.id } });
    }
  }
  return { servers: servers.length, synced };
}

/** Moves all files of a work to the recycle bin, unmonitors it, removes it from the Leaving Soon queue and notifies media servers. */
export async function recycleWork(db: pg.Pool, workId: string): Promise<{ title?: string; files: number }> {
  const { rows: [w] } = await db.query<{ title: string }>(`select title from work where id = $1`, [workId]);
  const { rows } = await db.query<{ path: string; root: string | null }>(
    `select f.path, r.path as root from file f join work w on w.id = f.work_id left join root_folder r on r.id = w.root_folder_id where f.work_id = $1`,
    [workId],
  );
  const dirs = new Set<string>();
  for (const f of rows) {
    await recycle(db, f.path, f.root);
    dirs.add(dirname(f.path));
  }
  await db.query(`delete from file where work_id = $1`, [workId]);
  await db.query(`update work set added_at = null, monitored = false where id = $1`, [workId]);
  await db.query(`delete from retention_item where work_id = $1`, [workId]);
  if (dirs.size) await refreshHook.refresh?.(db, [...dirs]);
  const { dispatchAutomationHooks } = await import('./hooks.ts');
  void dispatchAutomationHooks(db, { event: 'delete', workId, title: w?.title, message: `Recycled ${w?.title ?? 'title'} (${rows.length} files)` }).catch(() => undefined);
  return { title: w?.title, files: rows.length };
}

/**
 * Rescues a title from Leaving Soon. When `permanent` is true (user clicked Keep), it stays protected until unkept;
 * when false (a new play started on Plex), the queue row is removed so the normal watch timer starts fresh.
 */
export async function rescueFromRetention(db: pg.Pool, workId: string, opts: { permanent?: boolean; reason?: string; fetch?: Fetch } = {}) {
  const { rows: [cur] } = await db.query<{ status: string; title: string }>(
    `select ri.status, w.title from retention_item ri join work w on w.id = ri.work_id where ri.work_id = $1`,
    [workId],
  );
  if (!cur && !opts.permanent) return false;
  if (opts.permanent) {
    await db.query(
      `insert into retention_item (work_id, status, expires_at, reason, updated_at) values ($1, 'kept', now(), $2, now())
       on conflict (work_id) do update set status = 'kept', reason = excluded.reason, updated_at = now()`,
      [workId, opts.reason ?? 'Kept by admin'],
    );
  } else {
    if (cur?.status !== 'queued') return false;
    await db.query(`delete from retention_item where work_id = $1 and status = 'queued'`, [workId]);
  }
  const title = cur?.title ?? (await db.query<{ title: string }>(`select title from work where id = $1`, [workId])).rows[0]?.title ?? 'Title';
  await logActivity(db, {
    kind: 'retention-rescued',
    workId,
    message: opts.permanent ? `Kept ${title} out of clean-up` : `Rescued ${title} from Leaving Soon (${opts.reason ?? 'new play'})`,
  });
  await syncLeavingSoonCollections(db, opts.fetch);
  return true;
}

/**
 * Daily (and on-demand) retention pass:
 * 1. Rescues queued titles that were watched since they entered Leaving Soon.
 * 2. Queues newly eligible titles for the configured grace period.
 * 3. Syncs the "Leaving Soon" Plex Collection on every Plex server.
 * 4. For expired items: auto-recycles when enabled, or raises a Needs attention suggestion.
 */
export async function runRetention(db: pg.Pool, fetchImpl?: Fetch, nowMs = Date.now()) {
  const cfg = await getRetentionConfig(db);
  if (!cfg.keepDaysAfterWatched) {
    await db.query(`delete from retention_item where status = 'queued'`);
    await syncLeavingSoonCollections(db, fetchImpl);
    await resolve(db, 'retention');
    return { queued: 0, expired: 0, recycled: 0 };
  }

  // Drop queued items whose files are already gone or whose tags are now excluded.
  await db.query(`delete from retention_item ri where ri.status = 'queued' and not exists (select 1 from file f where f.work_id = ri.work_id)`);
  const excludedTags = cfg.excludeTags ?? [];
  if (excludedTags.length) {
    const { rows: rescuedByTag } = await db.query<{ work_id: string; title: string }>(
      `delete from retention_item ri using work w
       where ri.work_id = w.id and ri.status = 'queued' and w.tags && $1::text[]
       returning ri.work_id, w.title`,
      [excludedTags],
    );
    for (const r of rescuedByTag) {
      await logActivity(db, { kind: 'retention-rescued', workId: r.work_id, message: `Rescued ${r.title} from ${cfg.collectionName} (excluded tag)` });
    }
  }

  // Rescue queued items that received a play after being queued.
  if (cfg.rescueOnPlay) {
    const { rows: played } = await db.query<{ work_id: string; title: string }>(
      `delete from retention_item ri using work w
       where ri.work_id = w.id and ri.status = 'queued'
         and exists (select 1 from play_history p where p.work_id = ri.work_id and p.started_at > ri.queued_at)
       returning ri.work_id, w.title`,
    );
    for (const p of played) {
      await logActivity(db, { kind: 'retention-rescued', workId: p.work_id, message: `Rescued ${p.title} from ${cfg.collectionName} after a new play` });
    }
  }

  // Find candidate titles past keepDaysAfterWatched (excluding kept titles, excluded tags, and titles with an unwatched request by their requester).
  const { rows } = await db.query<{ id: string; title: string; watched: number | null; views: number; added: Date }>(
    `select w.id, w.title,
       greatest((w.metadata->'watch'->>'lastViewedAt')::bigint, extract(epoch from p.last)::bigint) as watched,
       greatest(coalesce((w.metadata->'watch'->>'viewCount')::int, 0), coalesce(p.n, 0)) as views,
       w.added_at as added
     from work w
     left join (select work_id, max(stopped_at) as last, count(*)::int as n from play_history where complete group by work_id) p on p.work_id = w.id
     where w.added_at is not null and w.kind in ('movie', 'series')
       and ($1::text[] = '{}' or not (w.tags && $1::text[]))
       and exists (select 1 from file where work_id = w.id)
       and not exists (select 1 from retention_item ri where ri.work_id = w.id and ri.status = 'kept')
       and not exists (
         select 1 from request r join app_user u on u.id = r.user_id
         where r.work_id = w.id and r.status = 'available' and coalesce(u.plex_id, u.jellyfin_id) is not null
           and not exists (select 1 from play_history h where h.work_id = w.id and h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text) and h.complete)
       )`,
    [excludedTags],
  );

  const rawPicks = retentionCandidates(
    rows.map((r) => ({ id: r.id, watchedAt: r.watched ? r.watched * 1000 : undefined, viewCount: r.views, addedAt: r.added.getTime() })),
    { keepDaysAfterWatched: cfg.keepDaysAfterWatched },
    nowMs,
  );
  const { hitAndRunProtectedWorkIds } = await import('./seeding.ts');
  const hnrBlocked = await hitAndRunProtectedWorkIds(db, rawPicks.map((p) => p.id), fetchImpl);
  const picks = rawPicks.filter((p) => !hnrBlocked.has(p.id));

  const expiresAt = new Date(nowMs + cfg.graceDays * 86_400_000);
  for (const p of picks) {
    await db.query(
      `insert into retention_item (work_id, status, queued_at, expires_at, reason, updated_at)
       values ($1, 'queued', to_timestamp($2::double precision / 1000), $3, $4, now())
       on conflict (work_id) do update set reason = excluded.reason, updated_at = now() where retention_item.status = 'queued'`,
      [p.id, nowMs, expiresAt, p.reason],
    );
  }

  // Handle items whose grace period has elapsed (double-checking excluded tags and active Hit-and-Run protection).
  const { rows: rawExpired } = await db.query<{ work_id: string; title: string }>(
    `select ri.work_id, w.title from retention_item ri join work w on w.id = ri.work_id
     where ri.status = 'queued' and ri.expires_at <= to_timestamp($1::double precision / 1000)
       and ($2::text[] = '{}' or not (w.tags && $2::text[]))
     order by ri.expires_at`,
    [nowMs, excludedTags],
  );
  const expiredHnr = await hitAndRunProtectedWorkIds(db, rawExpired.map((e) => e.work_id), fetchImpl);
  const expired = rawExpired.filter((e) => !expiredHnr.has(e.work_id));

  let recycled = 0;
  if (expired.length && cfg.autoRecycle) {
    for (const e of expired) {
      await recycleWork(db, e.work_id);
      recycled++;
    }
    await logActivity(db, {
      kind: 'retention-recycled',
      message: `Recycled ${recycled} ${recycled === 1 ? 'title' : 'titles'} after the ${cfg.graceDays}-day ${cfg.collectionName} grace period`,
      data: { titles: expired.map((e) => e.title) },
    });
    await resolve(db, 'retention');
  } else if (expired.length) {
    const titles = expired.map((e) => e.title);
    await raise(db, {
      kind: 'retention', tone: 'info',
      title: `${expired.length} watched ${expired.length === 1 ? 'title' : 'titles'} could free up space`,
      detail: `${titles.slice(0, 5).join(', ')}${titles.length > 5 ? ` and ${titles.length - 5} more` : ''}. Watched more than ${cfg.keepDaysAfterWatched} days ago${cfg.graceDays ? ` and finished ${cfg.graceDays} days in ${cfg.collectionName}` : ''}.`,
      actions: [{ label: 'Move to recycle folder', action: 'retention-remove', payload: { workIds: expired.map((e) => e.work_id) } }, { label: 'Keep them', action: 'dismiss' }],
      dedupeKey: 'retention',
    });
  } else {
    await resolve(db, 'retention');
  }

  if (cfg.graceDays > 0 || recycled > 0) await syncLeavingSoonCollections(db, fetchImpl);
  const { rows: [cnt] } = await db.query<{ n: number }>(`select count(*)::int as n from retention_item where status = 'queued'`);
  return { queued: cnt!.n, expired: expired.length, recycled };
}
