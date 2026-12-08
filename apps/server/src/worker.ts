import { HttpError, Tvdb, type Tmdb } from '@muse/metadata';
import { applyChanges, feedSync, tmdbDirectChanges } from './changes.ts';
import type pg from 'pg';
import { activeIndexers, checkQueue, emptyRecycleBin, importDownload, indexerFor, searchWork } from './acquire.ts';
import { getConfig } from './config.ts';
import { enqueue, getSetting, pruneJobs, setSetting, type Handler } from './jobs.ts';
import { parse } from '@muse/parser';
import { ALL_EPISODES, ALL_FILES, refreshMetadata, syncEpisodes, syncTvdbOrderings } from './library.ts';
import { runImportJob, syncImportSources } from './routes-import.ts';
import { syncMediaServers } from './routes-mediaserver.ts';
import { backupJob, retentionJob, syncWatchlists } from './routes-people.ts';
import { mapMusicFiles, musicBrainz, syncAlbums, syncAlbumTracks } from './music.ts';
import { mapFileUnits, scanFolder, scanRoot, type RootFolder } from './scanner.ts';

const root = async (db: pg.Pool, id: unknown) =>
  (await db.query<RootFolder>(`select id, path, kind from root_folder where id = $1`, [id])).rows[0];

/** Job handlers, keyed by job kind. Integrations add theirs in main.ts. */
export function coreHandlers(db: pg.Pool, tmdb: Tmdb | undefined, f?: typeof fetch): Record<string, Handler> {
  return {
    'scan-root': async ({ rootId }) => {
      const r = await root(db, rootId);
      if (r) await scanRoot(db, tmdb, r);
    },
    'scan-folder': async ({ rootId, dir }) => {
      const r = await root(db, rootId);
      if (r) await scanFolder(db, tmdb, r, String(dir));
    },
    'scan-all': async () => {
      for (const r of (await db.query<RootFolder>(`select id, path, kind from root_folder`)).rows) await scanRoot(db, tmdb, r);
    },
    'search-work': async ({ workId }) => searchWork(db, String(workId), f),
    // A few titles per run, so indexers aren't flooded: missing ones first, then upgrades, longest-unsearched first.
    'search-missing': async () => {
      const { backgroundSearchesPerRun: n } = await getConfig(db, 'indexing');
      if (!n) return;
      const { rows } = await db.query<{ id: string }>(
        `select w.id from work w
         left join (${ALL_FILES}) fs on fs.work_id = w.id
         left join (${ALL_EPISODES}) ep on ep.work_id = w.id
         where w.added_at is not null and w.monitored and w.kind in ('movie', 'series') and w.status = 'active'
         order by (coalesce(fs.files, 0) > 0 and coalesce(ep.total, 0) = coalesce(ep.have, 0)), w.last_search_at nulls first, w.added_at desc
         limit $1`, [n]);
      for (const r of rows) await enqueue(db, 'search-work', { workId: r.id }, { dedupeKey: `search-work:${r.id}`, priority: -5 });
    },
    'prune-jobs': async () => {
      await pruneJobs(db);
      await db.query(`delete from api_cache where fetched_at < now() - interval '30 days'`); // well past any TTL
    },
    // RSS: new releases on any indexer that look like a monitored title trigger a search for that title.
    'rss-sync': async () => {
      // Scheduled every minute; runs when the configured interval (Settings → Release searching) has passed.
      const { rssIntervalMinutes } = await getConfig(db, 'indexing');
      const last = (await getSetting<number>(db, 'rss.lastRun')) ?? 0;
      if (!rssIntervalMinutes || Date.now() - last < rssIntervalMinutes * 60_000 - 30_000) return;
      await setSetting(db, 'rss.lastRun', Date.now());
      const idx = await activeIndexers(db, 'rss');
      const { rows: works } = await db.query<{ id: string; title: string }>(`select id, title from work where added_at is not null and monitored and kind in ('movie', 'series')`);
      const norm = (t: string) => t.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();
      const byTitle = new Map(works.map((w) => [norm(w.title), w.id]));
      for (const row of idx) {
        const releases = await indexerFor(row, f).rss({ limit: 100 }).catch(() => []);
        for (const r of releases) {
          const id = byTitle.get(norm(parse(r.title).title));
          if (id) await enqueue(db, 'search-work', { workId: id }, { dedupeKey: `search-work:${id}` });
        }
      }
    },
    retention: async () => retentionJob(db),
    'empty-recycle-bin': async () => { await emptyRecycleBin(db); },
    'sync-watchlists': async () => syncWatchlists(db, tmdb, f),
    backup: async () => backupJob(db),
    'check-queue': async () => checkQueue(db, f),
    'import-download': async ({ grabId, path }) => importDownload(db, String(grabId), path ? String(path) : null),
    'apply-import': async ({ id }) => runImportJob(db, String(id)),
    'sync-imports': async () => syncImportSources(db, f),
    'media-sync': async ({ importMissing }) => syncMediaServers(db, { importMissing: Boolean(importMissing), fetch: f }),
    'refresh-metadata': async ({ workId }) => {
      if (!tmdb) return;
      try {
        await refreshMetadata(db, tmdb, String(workId));
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 404)) throw err;
        // Gone from TMDB: flag it (files untouched) instead of retrying forever.
        const { rows } = await db.query<{ namespace: string; value: string }>(`select namespace, value from external_id where work_id = $1 and provider = 'tmdb' and status = 'current'`, [workId]);
        await applyChanges(db, rows.map((r) => ({ kind: 'deleted' as const, provider: 'tmdb', namespace: r.namespace, value: r.value, at: 0 })));
      }
    },
    // Artist folders found by the scanner: exact-name match on MusicBrainz, then the discography.
    'identify-artist': async ({ workId }) => {
      const mb = musicBrainz(f);
      const { rows: [w] } = await db.query<{ title: string }>(`select title from work where id = $1 and kind = 'artist' and not exists (select 1 from external_id where work_id = $1 and provider = 'musicbrainz')`, [workId]);
      if (!w) return;
      const hit = (await mb.searchArtists(w.title, { limit: 5 })).find((a) => a.name.toLowerCase() === w.title.toLowerCase());
      if (!hit) return;
      await db.query(`insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'artist', $1, $2) on conflict do nothing`, [hit.mbid, workId]);
      await syncAlbums(db, mb, String(workId));
      await mapMusicFiles(db, String(workId));
    },
    'sync-album-tracks': async ({ workId }) => syncAlbumTracks(db, musicBrainz(f), String(workId)),
    'sync-artists': async () => {
      const mb = musicBrainz(f);
      for (const r of (await db.query<{ id: string }>(`select id from work where kind = 'artist' and added_at is not null`)).rows) await syncAlbums(db, mb, r.id);
    },
    'feed-sync': async () => {
      if (process.env.FEED_URL) await feedSync(db, process.env.FEED_URL, f);
      else if (tmdb) await tmdbDirectChanges(db, tmdb);
    },
    'sync-episodes': async ({ workId }) => {
      if (!tmdb) return;
      await syncEpisodes(db, tmdb, String(workId));
      // TVDB's absolute and DVD orders when a key is set; failures leave the computed ones in place.
      if (process.env.TVDB_API_KEY) await syncTvdbOrderings(db, new Tvdb({ apiKey: process.env.TVDB_API_KEY, fetch: f }), String(workId)).catch(() => 0);
      await mapFileUnits(db, String(workId));
    },
  };
}
