import { readFile } from 'node:fs/promises';
import type { Aggregator } from '@muse/cache';
import type { ChangeEvent, Tmdb } from '@muse/metadata';
import { applyAttributePack, type AttributePack } from '@muse/parser';
import type pg from 'pg';
import { enqueue, getSetting, logActivity, raise, setSetting, transientRateLimitDelaySec } from './jobs.ts';
import { applyTitleDetails, recordMetadataFetchSuccess } from './library.ts';
import { createMatchCache, extractFolderMeta, matchVideoItem } from './library-import.ts';
import { resolveServerAsset } from './paths.ts';
import { attentionActions, undoActions } from './routes-core.ts';

type Fetch = typeof fetch;

/**
 * Folds a duplicate work into the canonical one: files, units, requests, issues, grabs and aliases move over,
 * the duplicate is marked merged. Everything moved is recorded so the merge can be undone from Activity.
 */
export async function mergeWorks(db: pg.Pool, fromId: string, intoId: string, reason: string) {
  if (fromId === intoId) return;
  const client = await db.connect();
  try {
    await client.query('begin');
    const moved: Record<string, string[]> = {};
    for (const table of ['file', 'unit', 'request', 'issue', 'grab', 'activity'] as const) {
      const key = table === 'activity' ? 'id::text' : 'id::text';
      const { rows } = await client.query<{ id: string }>(`update ${table} set work_id = $2 where work_id = $1 returning ${key} as id`, [fromId, intoId]);
      moved[table] = rows.map((r) => r.id);
    }
    // Collections and playlists follow the title too; a collection that already holds the survivor keeps the one entry.
    await client.query(
      `update collection_item ci set work_id = $2 where ci.work_id = $1
         and not exists (select 1 from collection_item o where o.collection_id = ci.collection_id and o.work_id = $2)`, [fromId, intoId]);
    await client.query(`delete from collection_item where work_id = $1`, [fromId]);
    await client.query(`update video_playlist_item set work_id = $2 where work_id = $1`, [fromId, intoId]);
    // People's watched state follows the title: episodes with their units, a film unless they already have one for the survivor.
    await client.query(
      `update watch_state ws set work_id = $2 where ws.work_id = $1
         and (ws.unit_id is not null or not exists (select 1 from watch_state o where o.user_id = ws.user_id and o.item_id = $2))`, [fromId, intoId]);
    await client.query(`delete from watch_state where work_id = $1`, [fromId]);
    const { rows: aliases } = await client.query<{ provider: string; namespace: string; value: string }>(
      `update external_id set work_id = $2 where work_id = $1 returning provider, namespace, value`, [fromId, intoId],
    );
    // The survivor joins the library only if the duplicate was in it (RETURNING would see the already-cleared added_at).
    const { rows: [src] } = await client.query<{ added: boolean; muse_id: string | null }>(`select added_at is not null as added, muse_id from work where id = $1`, [fromId]);
    const { rows: [w] } = await client.query<{ title: string }>(
      `update work set status = 'merged', merged_into = $2, added_at = null, muse_id = null, updated_at = now() where id = $1 returning title`, [fromId, intoId],
    );
    if (src?.added || src?.muse_id) {
      await client.query(
        `update work set added_at = case when $2 then coalesce(added_at, now()) else added_at end, muse_id = coalesce(muse_id, $3), updated_at = now() where id = $1`,
        [intoId, Boolean(src?.added), src?.muse_id ?? null],
      );
    }
    await client.query('commit');
    await logActivity(db, { kind: 'merged', workId: intoId, message: `Merged a duplicate of ${w?.title ?? 'a title'} (${reason})`, undo: { action: 'unmerge', from: fromId, into: intoId, moved, aliases } });
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

undoActions.unmerge = async (db, u) => {
  const { from, into, moved, aliases } = u as { from: string; into: string; moved: Record<string, string[]>; aliases: { provider: string; namespace: string; value: string }[] };
  for (const [table, ids] of Object.entries(moved)) {
    if (!ids.length) continue;
    await db.query(`update ${table} set work_id = $1 where id::text = any ($2::text[])`, [from, ids]);
  }
  // ponytail: episodes' watched state goes back with their units; a film's stays with the survivor.
  await db.query(`update watch_state set work_id = $1 where unit_id::text = any ($2::text[])`, [from, moved.unit ?? []]);
  for (const a of aliases) await db.query(`update external_id set work_id = $1 where provider = $2 and namespace = $3 and value = $4`, [from, a.provider, a.namespace, a.value]);
  await db.query(`update work set status = 'active', merged_into = null, added_at = now() where id = $1`, [from]);
  return `Split the titles apart again (was merged into ${into})`;
};

/** Maximum number of upstream `deleted` events accepted in a single feed batch before tripping the deletion-storm guard. */
const MAX_FEED_DELETES_PER_BATCH = 50;

/** Applies upstream changes to the library: refresh, re-point redirects (merging duplicates), and flag deletions. Files are never touched. */
export async function applyChanges(db: pg.Pool, events: ChangeEvent[], opts: { maxBatchDeletes?: number } = {}) {
  const maxDeletes = opts.maxBatchDeletes ?? MAX_FEED_DELETES_PER_BATCH;
  const deleteCount = events.reduce((n, e) => (e.kind === 'deleted' ? n + 1 : n), 0);
  const skipMassDeletes = deleteCount > maxDeletes;
  let applied = 0;
  for (const e of events) {
    if (e.kind === 'deleted' && skipMassDeletes) continue;
    const { rows: [owner] } = await db.query<{ work_id: string | null; unit_id: string | null }>(
      `select work_id, unit_id from external_id where provider = $1 and namespace = $2 and value = $3`, [e.provider, e.namespace, e.value],
    );
    if (!owner) continue;
    applied++;
    if (e.kind === 'updated' && owner.work_id) {
      await enqueue(db, 'refresh-metadata', { workId: owner.work_id, force: true }, { dedupeKey: `refresh-metadata:${owner.work_id}` });
    } else if (e.kind === 'reordered' && owner.work_id) {
      await enqueue(db, 'sync-episodes', { workId: owner.work_id, force: true }, { dedupeKey: `sync-episodes:${owner.work_id}` });
    } else if (e.kind === 'redirected' || e.kind === 'merged') {
      const { rows: [target] } = await db.query<{ work_id: string | null; unit_id: string | null }>(
        `select work_id, unit_id from external_id where provider = $1 and namespace = $2 and value = $3`, [e.provider, e.namespace, e.redirectTo],
      );
      await db.query(`update external_id set status = 'redirected', redirect_to = $4, last_seen = now() where provider = $1 and namespace = $2 and value = $3`, [e.provider, e.namespace, e.value, e.redirectTo]);
      if (owner.work_id && target?.work_id && target.work_id !== owner.work_id) {
        // Both records are in the library: one card, merged history (undoable).
        await mergeWorks(db, owner.work_id, target.work_id, `${e.provider} merged ${e.value} into ${e.redirectTo}`);
        if (e.provider === 'muse' && e.redirectTo) {
          await db.query(`update work set muse_id = $2, updated_at = now() where id = $1`, [target.work_id, e.redirectTo]);
        }
      } else if (owner.work_id && !target) {
        await db.query(`insert into external_id (provider, namespace, value, work_id) values ($1, $2, $3, $4) on conflict do nothing`, [e.provider, e.namespace, e.redirectTo, owner.work_id]);
        if (e.provider === 'muse' && e.redirectTo) {
          await db.query(`update work set muse_id = $2, updated_at = now() where id = $1`, [owner.work_id, e.redirectTo]);
        }
        await enqueue(db, 'refresh-metadata', { workId: owner.work_id }, { dedupeKey: `refresh-metadata:${owner.work_id}` });
      } else if (owner.unit_id && e.provider === 'muse' && e.redirectTo) {
        await db.query(`insert into external_id (provider, namespace, value, unit_id) values ($1, $2, $3, $4) on conflict do nothing`, [e.provider, e.namespace, e.redirectTo, owner.unit_id]);
        await db.query(`update unit set muse_id = $2, updated_at = now() where id = $1`, [owner.unit_id, e.redirectTo]);
      }
    } else if (e.kind === 'deleted') {
      await db.query(`update external_id set status = 'deleted', last_seen = now() where provider = $1 and namespace = $2 and value = $3`, [e.provider, e.namespace, e.value]);
      if (owner.unit_id) {
        // Episodes gone upstream are orphaned, not deleted.
        await db.query(`update unit set status = 'orphaned' where id = $1`, [owner.unit_id]);
        continue;
      }
      const { rows: [w] } = await db.query<{ title: string; year: number | null; other: number }>(
        `select title, year, (select count(*) from external_id x where x.work_id = w.id and x.status = 'current')::int as other from work w where id = $1`, [owner.work_id],
      );
      if (!w) continue;
      await raise(db, {
        kind: 'metadata-deleted', workId: owner.work_id,
        title: `${e.provider.toUpperCase()} removed ${w.title}${w.year ? ` (${w.year})` : ''}`,
        detail: w.other ? 'MUSE still knows it by other IDs, so nothing changes for now. Re-match to pick up fresh metadata.' : 'Your files are safe. Re-match it to keep metadata up to date.',
        actions: [{ label: 'Find a new match', action: 'rematch', payload: { workId: owner.work_id } }, { label: 'Keep as is', action: 'dismiss' }],
        dedupeKey: `deleted:${e.provider}:${e.namespace}:${e.value}`,
      });
    }
  }
  return applied;
}

/** Pulls the project feed's change stream (when FEED_URL is set) from the stored cursor. */
export async function feedSync(db: pg.Pool, feedUrl: string, f: Fetch = fetch) {
  let cursor = (await getSetting<string>(db, 'feed.cursor')) ?? '0';
  let total = 0;
  for (;;) {
    const res = await f(`${feedUrl.replace(/\/+$/, '')}/changes?cursor=${cursor}&limit=1000`);
    if (!res.ok) throw new Error(`Feed answered ${res.status}`);
    const page = (await res.json()) as { events: ChangeEvent[]; cursor: string; more: boolean };
    total += await applyChanges(db, page.events);
    cursor = page.cursor;
    await setSetting(db, 'feed.cursor', cursor);
    if (!page.more) break;
  }
  await syncAttributePack(db, feedUrl, f);
  await reportRuleTags(db, feedUrl, f);
  return total;
}

/**
 * Opt-in (setting shareRuleTags): sends the patterns of custom rules, the tags the parser lacked, so the attribute pack
 * can learn them. Only the patterns go, each once per install; nothing about the library.
 */
export async function reportRuleTags(db: pg.Pool, feedUrl: string, f: Fetch = fetch) {
  if (!(await getSetting<boolean>(db, 'shareRuleTags'))) return;
  const sent = new Set((await getSetting<string[]>(db, 'shareRuleTags.sent')) ?? []);
  const { rows } = await db.query<{ pattern: string }>(
    `select distinct r->>'pattern' as pattern from quality_target, json_array_elements(coalesce(config->'customRules', '[]'::json)) r where r->>'pattern' <> ''`,
  );
  const patterns = rows.map((r) => r.pattern).filter((p) => !sent.has(p) && p.length <= 200).slice(0, 50);
  if (!patterns.length) return;
  const res = await f(`${feedUrl.replace(/\/+$/, '')}/reports/tags`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patterns }) });
  if (res.ok) await setSetting(db, 'shareRuleTags.sent', [...sent, ...patterns]);
}

/** Takes the feed's attribute pack when it is newer than the one this install has, and teaches the parser. */
export async function syncAttributePack(db: pg.Pool, feedUrl: string, f: Fetch = fetch) {
  const res = await f(`${feedUrl.replace(/\/+$/, '')}/packs/attributes`);
  if (!res.ok) return;
  const pack = (await res.json()) as AttributePack;
  const have = await currentAttributePack(db);
  if (!Number.isInteger(pack.version) || (have && have.version >= pack.version)) return;
  await setSetting(db, 'pack.attributes', pack);
  applyAttributePack(pack);
  await logActivity(db, { kind: 'pack', message: `Learned new release tags (attribute pack ${pack.version})` });
}

/** The pack this install uses: the one the feed last sent, or the one shipped with MUSE if that is newer. */
export async function currentAttributePack(db: pg.Pool) {
  const stored = await getSetting<AttributePack>(db, 'pack.attributes');
  const bundled = await readFile(resolveServerAsset('packs', 'attributes.json'), 'utf8').then((t) => JSON.parse(t) as AttributePack, () => undefined);
  return !stored || (bundled && bundled.version > stored.version) ? bundled : stored;
}

/** At startup: teach the parser the current pack. */
export async function loadAttributePack(db: pg.Pool) {
  const pack = await currentAttributePack(db);
  if (pack) applyAttributePack(pack);
}

/** Without a feed: TMDB /changes for the titles this install holds (daily). */
export async function tmdbDirectChanges(db: pg.Pool, tmdb: Tmdb) {
  const since = (await getSetting<string>(db, 'tmdb.changes.since')) ?? new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const events: ChangeEvent[] = [];
  for (const kind of ['movie', 'tv'] as const) {
    for (let page = 1; ; page++) {
      const r = await tmdb.changes(kind, { startDate: since, endDate: today, page });
      events.push(...r.results.map((x) => ({ kind: 'updated' as const, provider: 'tmdb', namespace: kind, value: String(x.id), at: 0 })));
      if (page >= r.total_pages || page >= 50) break;
    }
  }
  await applyChanges(db, events);
  await setSetting(db, 'tmdb.changes.since', today);
}

export type RematchResult = {
  status: 'matched' | 'merged' | 'unmatched' | 'skipped';
  tmdbId?: string;
  mergedInto?: string;
  message: string;
};

/**
 * Re-matches a work whose TMDB ID was removed/stale using deterministic IMDb/TVDB lookups first,
 * then high-confidence title+year matching via matchVideoItem. Merges duplicates cleanly when the
 * newly discovered TMDB ID already belongs to another active work in the library.
 */
export async function rematchWork(
  db: pg.Pool,
  workId: string,
  tmdb: Tmdb | undefined,
  cache?: ReturnType<typeof createMatchCache>,
  opts: {
    enqueueRefresh?: boolean;
    excludeTmdbIds?: string[];
    verifyDeleted?: boolean;
    throwOnRateLimit?: boolean;
    agg?: Aggregator;
  } = {},
): Promise<RematchResult> {
  if (!tmdb && !opts.agg) return { status: 'skipped', message: 'No TMDB client configured.' };
  const { rows: [w] } = await db.query<{ id: string; title: string; year: number | null; kind: string; status: string }>(
    `select id, title, year, kind, status from work where id = $1`,
    [workId],
  );
  if (!w || w.status === 'merged' || (w.kind !== 'movie' && w.kind !== 'series')) {
    return { status: 'skipped', message: 'Nothing to match.' };
  }
  const type = w.kind === 'movie' ? 'movie' : 'tv';
  const extRows = (await db.query<{ provider: string; namespace: string; value: string; status: string }>(
    `select provider, namespace, value, status from external_id where work_id = $1`,
    [workId],
  )).rows;

  const excludedIds = new Set(opts.excludeTmdbIds ?? []);
  const deletedTmdbRows = extRows.filter((r) => r.provider === 'tmdb' && r.status === 'deleted');

  // Step 0: When re-matching a previously flagged `metadata-deleted` work, verify whether its existing
  // deleted TMDB ID actually still exists on TMDB (self-heals false-positive deletion alerts instead of
  // blacklisting the work's valid ID).
  if (opts.verifyDeleted !== false && deletedTmdbRows.length) {
    for (const row of deletedTmdbRows) {
      if (excludedIds.has(row.value)) continue;
      if (row.namespace !== type && !(type === 'tv' && row.namespace === 'series')) continue;
      if (!/^\d+$/.test(row.value)) continue;
      const numericId = Number(row.value);
      if (!numericId) continue;
      try {
        let details: ({ id?: number } & Record<string, unknown>) | undefined;
        if (opts.agg) {
          const batch = await opts.agg.titlesBatch<{ id?: number } & Record<string, unknown>>(
            [{ kind: type, id: numericId }],
            { cacheOnly: false, throwOnRateLimit: Boolean(opts.throwOnRateLimit) },
          );
          const hit = batch?.items?.[`${type}:${numericId}`];
          if (hit && typeof hit.id === 'number' && hit.id > 0) details = hit;
        }
        if (!details && tmdb) {
          const d = (type === 'movie' ? await tmdb.movie(numericId) : await tmdb.tv(numericId)) as { id?: number } & Record<string, unknown>;
          if (d && typeof d.id === 'number' && d.id > 0) details = d;
        }
        if (details && typeof details.id === 'number' && details.id > 0) {
          const verifiedId = String(details.id);
          recordMetadataFetchSuccess(db);
          await db.query(
            `update external_id set status = 'current', last_seen = now()
             where work_id = $1 and provider = 'tmdb' and namespace = $2 and value = $3`,
            [workId, row.namespace, row.value],
          );
          await applyTitleDetails(db, workId, type, details as { id: number } & Record<string, unknown>, {
            enqueueEpisodes: type === 'tv',
          });
          await db.query(
            `update attention set resolved_at = now() where work_id = $1 and kind = 'metadata-deleted' and resolved_at is null`,
            [workId],
          ).catch(() => undefined);
          return {
            status: 'matched',
            tmdbId: verifiedId,
            message: `Verified existing TMDB ${verifiedId} is still active and restored it.`,
          };
        }
      } catch (err) {
        if (opts.throwOnRateLimit && transientRateLimitDelaySec(err, 'refresh-metadata') !== null) throw err;
        // Confirmed missing or non-matching: continue to IMDb/TVDB/title rematch.
      }
    }
  }

  if (!tmdb) return { status: 'unmatched', message: 'No match found on TMDB. Your files are untouched.' };

  const deletedTmdbIds = new Set([
    ...deletedTmdbRows.map((r) => r.value),
    ...excludedIds,
  ]);

  // Step 1: Deterministic ID lookup via IMDb (most stable) then TVDB (critical for Sonarr TV imports).
  let newId: string | undefined;
  const lookupOrder = [
    ...extRows.filter((r) => r.provider === 'imdb' && r.status === 'current').map((r) => ({ source: 'imdb_id' as const, value: r.value })),
    ...extRows.filter((r) => r.provider === 'tvdb' && r.status === 'current').map((r) => ({ source: 'tvdb_id' as const, value: r.value })),
    ...extRows.filter((r) => r.provider === 'imdb' && r.status !== 'current').map((r) => ({ source: 'imdb_id' as const, value: r.value })),
    ...extRows.filter((r) => r.provider === 'tvdb' && r.status !== 'current').map((r) => ({ source: 'tvdb_id' as const, value: r.value })),
  ];
  for (const ref of lookupOrder) {
    try {
      const found = await tmdb.find(ref.value, ref.source);
      const hits = type === 'movie' ? found.movie_results : found.tv_results;
      const valid = hits.find((h) => !deletedTmdbIds.has(String(h.id)));
      if (valid) {
        newId = String(valid.id);
        break;
      }
    } catch (err) {
      if (opts.throwOnRateLimit && transientRateLimitDelaySec(err, 'refresh-metadata') !== null) throw err;
      // Fall through to next ID or title search.
    }
  }

  // Step 2: High-confidence title+year match via matchVideoItem (handles prefixes, numerals, genres, ±1 yr, 429 backoff & api_cache).
  if (!newId) {
    const importKind = w.kind === 'movie' ? 'movie' : 'series';
    const meta = extractFolderMeta(w.title, importKind);
    const matchCache = cache ?? createMatchCache({ purpose: 'import', attempts: 1, throwOnError: Boolean(opts.throwOnRateLimit) });
    const outcome = await matchVideoItem(tmdb, {
      kind: importKind,
      parsedTitle: meta.title || w.title,
      parsedYear: w.year ?? meta.year,
      parsedCountry: meta.country,
      altTitles: meta.altTitles,
      embeddedAliases: [],
      nfoSource: false,
    }, matchCache);
    if ((outcome.confidence === 'exact' || outcome.confidence === 'high') && outcome.match && !deletedTmdbIds.has(outcome.match.id)) {
      newId = outcome.match.id;
    } else if (outcome.match && deletedTmdbIds.has(outcome.match.id)) {
      const alt = outcome.alternatives.find((c) => c.score >= 88 && !deletedTmdbIds.has(c.id));
      if (alt) newId = alt.id;
    }
  }

  if (!newId) return { status: 'unmatched', message: 'No match found on TMDB. Your files are untouched.' };

  // Step 3: If another active work already owns this TMDB ID, merge cleanly (undoable in Activity).
  const { rows: [owner] } = await db.query<{ work_id: string }>(
    `select e.work_id from external_id e join work w on w.id = e.work_id
     where e.provider = 'tmdb' and e.namespace = $1 and e.value = $2 and w.status <> 'merged'`,
    [type, newId],
  );
  if (owner && owner.work_id !== workId) {
    await mergeWorks(db, workId, owner.work_id, `Rematched to TMDB ${newId}`);
    await db.query(
      `update attention set resolved_at = now() where work_id = $1 and kind = 'metadata-deleted' and resolved_at is null`,
      [workId],
    ).catch(() => undefined);
    return { status: 'merged', tmdbId: newId, mergedInto: owner.work_id, message: `Merged into existing TMDB ${newId} entry.` };
  }

  // Mark any stale TMDB IDs on this work as deleted and attach the new current TMDB ID.
  await db.query(
    `update external_id set status = 'deleted', last_seen = now() where work_id = $1 and provider = 'tmdb' and namespace = $2 and value <> $3 and status = 'current'`,
    [workId, type, newId],
  );
  await db.query(
    `insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', $1, $2, $3, 'current')
     on conflict (provider, namespace, value) do update set work_id = excluded.work_id, status = 'current', last_seen = now()`,
    [type, newId, workId],
  );
  await db.query(
    `update attention set resolved_at = now() where work_id = $1 and kind = 'metadata-deleted' and resolved_at is null`,
    [workId],
  ).catch(() => undefined);
  if (opts.enqueueRefresh !== false) {
    await enqueue(db, 'refresh-metadata', { workId }, { dedupeKey: `refresh-metadata:${workId}` });
  }
  return { status: 'matched', tmdbId: newId, message: `Matched to TMDB ${newId}.` };
}

attentionActions.rematch = async (db, p, tmdb) => {
  const res = await rematchWork(db, String(p.workId ?? ''), tmdb);
  return res.message;
};
