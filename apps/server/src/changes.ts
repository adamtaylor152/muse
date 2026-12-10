import { readFile } from 'node:fs/promises';
import type { ChangeEvent, Tmdb } from '@muse/metadata';
import { applyAttributePack, type AttributePack } from '@muse/parser';
import type pg from 'pg';
import { enqueue, getSetting, logActivity, raise, setSetting } from './jobs.ts';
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
    const { rows: aliases } = await client.query<{ provider: string; namespace: string; value: string }>(
      `update external_id set work_id = $2 where work_id = $1 returning provider, namespace, value`, [fromId, intoId],
    );
    const { rows: [w] } = await client.query<{ title: string; added: boolean }>(
      `update work set status = 'merged', merged_into = $2, added_at = null, updated_at = now() where id = $1 returning title, added_at is not null as added`, [fromId, intoId],
    );
    await client.query(`update work set added_at = coalesce(added_at, now()) where id = $1`, [intoId]);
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
  for (const a of aliases) await db.query(`update external_id set work_id = $1 where provider = $2 and namespace = $3 and value = $4`, [from, a.provider, a.namespace, a.value]);
  await db.query(`update work set status = 'active', merged_into = null, added_at = now() where id = $1`, [from]);
  return `Split the titles apart again (was merged into ${into})`;
};

/** Applies upstream changes to the library: refresh, re-point redirects (merging duplicates), and flag deletions. Files are never touched. */
export async function applyChanges(db: pg.Pool, events: ChangeEvent[]) {
  let applied = 0;
  for (const e of events) {
    const { rows: [owner] } = await db.query<{ work_id: string | null; unit_id: string | null }>(
      `select work_id, unit_id from external_id where provider = $1 and namespace = $2 and value = $3`, [e.provider, e.namespace, e.value],
    );
    if (!owner) continue;
    applied++;
    if (e.kind === 'updated' && owner.work_id) {
      await enqueue(db, 'refresh-metadata', { workId: owner.work_id }, { dedupeKey: `refresh-metadata:${owner.work_id}` });
    } else if (e.kind === 'reordered' && owner.work_id) {
      await enqueue(db, 'sync-episodes', { workId: owner.work_id }, { dedupeKey: `sync-episodes:${owner.work_id}` });
    } else if (e.kind === 'redirected' || e.kind === 'merged') {
      const { rows: [target] } = await db.query<{ work_id: string | null }>(
        `select work_id from external_id where provider = $1 and namespace = $2 and value = $3`, [e.provider, e.namespace, e.redirectTo],
      );
      await db.query(`update external_id set status = 'redirected', redirect_to = $4, last_seen = now() where provider = $1 and namespace = $2 and value = $3`, [e.provider, e.namespace, e.value, e.redirectTo]);
      if (owner.work_id && target?.work_id && target.work_id !== owner.work_id) {
        // Both records are in the library: one card, merged history (undoable).
        await mergeWorks(db, owner.work_id, target.work_id, `${e.provider} merged ${e.value} into ${e.redirectTo}`);
      } else if (owner.work_id && !target) {
        await db.query(`insert into external_id (provider, namespace, value, work_id) values ($1, $2, $3, $4) on conflict do nothing`, [e.provider, e.namespace, e.redirectTo, owner.work_id]);
        await enqueue(db, 'refresh-metadata', { workId: owner.work_id }, { dedupeKey: `refresh-metadata:${owner.work_id}` });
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

attentionActions.rematch = async (db, p, tmdb) => {
  const { rows: [w] } = await db.query<{ title: string; year: number | null; kind: string; imdb: string | null }>(
    `select w.title, w.year, w.kind, (select value from external_id where work_id = w.id and provider = 'imdb' and status = 'current' limit 1) as imdb from work w where id = $1`, [p.workId],
  );
  if (!w || !tmdb) return 'Nothing to match.';
  const type = w.kind === 'movie' ? 'movie' : 'tv';
  // Prefer the IMDb ID (stable), then title and year.
  let id = w.imdb ? (type === 'movie' ? (await tmdb.find(w.imdb, 'imdb_id')).movie_results : (await tmdb.find(w.imdb, 'imdb_id')).tv_results)[0]?.id : undefined;
  if (!id) {
    const r = await tmdb.get<{ results: { id: number }[] }>(`/search/${type}`, { query: w.title, ...(w.year ? { [type === 'movie' ? 'year' : 'first_air_date_year']: String(w.year) } : {}) });
    id = r.results[0]?.id;
  }
  if (!id) return 'No match found on TMDB. Your files are untouched.';
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', $1, $2, $3) on conflict (provider, namespace, value) do nothing`, [type, String(id), p.workId]);
  await enqueue(db, 'refresh-metadata', { workId: String(p.workId) }, { dedupeKey: `refresh-metadata:${p.workId}` });
  return `Matched to TMDB ${id}.`;
};
