// A subscribed list kept as a collection on each Plex, Jellyfin, and Emby server (per Plex library, or one BoxSet per
// Jellyfin/Emby server). MUSE makes the collection, keeps it in step with the list, and deletes it when the subscription
// ends; it never touches others.
import type { JellyfinServer } from '@muse/mediaserver';
import type pg from 'pg';
import { connect, withPlex, type ServerRow } from './routes-mediaserver.ts';
import type { ListTitle } from './trakt.ts';

type Fetch = typeof fetch;
type Made = { server_id: string; section_key: string; rating_key: string };

/** Makes, updates or deletes the subscription's collections so they hold the list's titles each server/library has. */
export async function syncCollections(db: pg.Pool, f: Fetch | undefined, sub: { id: string; title: string }, items: ListTitle[]) {
  const want = (await db.query<{ server_id: string; kind: ServerRow['kind']; section_key: string; type: 'movie' | 'show'; keys: string[] }>(
    `select mi.server_id, m.kind,
       case when m.kind = 'plex' then mi.section_key else 'boxset' end as section_key,
       case when m.kind = 'plex' then mi.type else 'movie' end as type,
       array_agg(distinct mi.key) as keys
     from media_item mi join media_server m on m.id = mi.server_id and m.kind in ('plex', 'jellyfin', 'emby')
       join external_id e on e.work_id = mi.work_id and e.provider = 'tmdb' and e.status = 'current'
     where mi.type in ('movie', 'show') and e.namespace = (case mi.type when 'movie' then 'movie' else 'tv' end)
       and e.namespace || ':' || e.value = any($1)
     group by 1, 2, 3, 4`,
    [items.map((i) => `${i.media_type}:${i.id}`)])).rows;
  const made = (await db.query<Made>(`select server_id, section_key, rating_key from plex_collection where subscription_id = $1`, [sub.id])).rows;
  const errors: string[] = [];
  for (const id of new Set([...want, ...made].map((x) => x.server_id))) {
    const row = (await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [id])).rows[0];
    if (!row) continue;
    try {
      if (row.kind === 'jellyfin' || row.kind === 'emby') {
        const jf = connect(row, f) as JellyfinServer;
        const mine = want.find((x) => x.server_id === id);
        const existingRow = made.find((x) => x.server_id === id && x.section_key === 'boxset');
        if (!mine || !mine.keys.length) {
          if (existingRow) {
            await jf.deleteCollection(existingRow.rating_key);
            await db.query(`delete from plex_collection where subscription_id = $1 and server_id = $2`, [sub.id, id]);
          }
          continue;
        }
        let colId = existingRow?.rating_key;
        const has = colId ? await jf.collectionItems(colId) : null;
        if (!colId || has === null) {
          colId = await jf.createCollection(sub.title, mine.keys);
          await db.query(
            `insert into plex_collection (subscription_id, server_id, section_key, rating_key) values ($1, $2, 'boxset', $3)
             on conflict (subscription_id, server_id, section_key) do update set rating_key = $3`,
            [sub.id, id, colId],
          );
          continue;
        }
        const haveSet = new Set(has);
        const wantSet = new Set(mine.keys);
        const add = mine.keys.filter((k) => !haveSet.has(k));
        const remove = has.filter((k) => !wantSet.has(k));
        if (add.length) await jf.addToCollection(colId, add);
        if (remove.length) await jf.removeFromCollection(colId, remove);
        continue;
      }

      if (row.kind !== 'plex') continue;
      await withPlex(db, row, f, async (plex) => {
        for (const m of made.filter((x) => x.server_id === id && !want.some((w) => w.server_id === id && w.section_key === x.section_key))) {
          await plex.deleteCollection(m.rating_key); // nothing from the list in that library any more
          await db.query(`delete from plex_collection where subscription_id = $1 and server_id = $2 and section_key = $3`, [sub.id, id, m.section_key]);
        }
        const mine = want.filter((x) => x.server_id === id);
        if (!mine.length) return;
        const machineId = row.settings.machineId ?? (await plex.identity()).machineIdentifier;
        for (const w of mine) {
          const m = made.find((x) => x.server_id === id && x.section_key === w.section_key);
          const has = m ? await plex.collectionItems(m.rating_key) : null;
          if (!m || has === null) { // new, or someone deleted it in Plex: make it (again)
            const key = await plex.createCollection({ machineId, sectionKey: w.section_key, type: w.type, title: sub.title, keys: w.keys });
            await db.query(
              `insert into plex_collection (subscription_id, server_id, section_key, rating_key) values ($1, $2, $3, $4)
               on conflict (subscription_id, server_id, section_key) do update set rating_key = $4`, [sub.id, id, w.section_key, key]);
            await plex.promoteCollection(w.section_key, key).catch(() => undefined); // ponytail: on Home is a nicety; the collection is what matters
            continue;
          }
          const add = w.keys.filter((k) => !has.includes(k));
          if (add.length) await plex.addToCollection(m.rating_key, machineId, add);
          for (const k of has.filter((k) => !w.keys.includes(k))) await plex.removeFromCollection(m.rating_key, k);
        }
      });
    } catch (e) {
      errors.push(`${row.name}: ${(e as Error).message}`);
    }
  }
  return errors.length ? errors.join('; ') : undefined;
}

/** Deletes the subscription's collections from Plex, Jellyfin, and Emby (unsubscribed, or collections turned off). */
export const dropCollections = (db: pg.Pool, f: Fetch | undefined, subId: string) => syncCollections(db, f, { id: subId, title: '' }, []);
