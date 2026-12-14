import { isTmdbNotFoundError, Tvdb, type Tmdb } from '@muse/metadata';
import { applyChanges, feedSync, rematchWork, tmdbDirectChanges } from './changes.ts';
import type pg from 'pg';
import { activeIndexers, ALT_TITLES_SQL, checkQueue, considerRelease, emptyRecycleBin, importDownload, indexerFor, indexerOptions, matchesMusicRelease, processPendingReleases, searchWork } from './acquire.ts';
import { importTrackedDownload } from './tracked-downloads.ts';
import { importFiles, type ImportItem } from './folder-import.ts';
import { getConfig } from './config.ts';
import { recordIndexerOutcome, reserveIndexerSlot } from './indexer-health.ts';
import { enqueue, getSetting, pruneJobs, setMetadataCooldown, setSetting, transientRateLimitDelaySec, type Handler } from './jobs.ts';
import { pruneApiCache } from '@muse/cache';
import { parse } from '@muse/parser';
import { ALL_EPISODES, ALL_FILES, backfillMetadata, refreshMetadata, syncEpisodes, syncTvdbOrderings, verifyTmdbDeletionSafe } from './library.ts';
import { runImportJob, syncImportSources } from './routes-import.ts';
import { syncMediaServers } from './routes-mediaserver.ts';
import { importServerHistory, refreshPlays } from './plays.ts';
import { runHunterCycle } from './backlog-hunter.ts';
import { syncCompanion4k } from './companion-4k.ts';
import { sendNewsletterDigest } from './newsletter.ts';
import { syncJackettIndexers, syncProwlarrIndexers } from './indexer-ops.ts';
import { auditIntegrations } from './integration-health.ts';
import { enforceShareExpiries } from './plex-sharing.ts';
import { fetchMissingSubtitles } from './subtitles.ts';
import { syncSmartCollections } from './smart-collections.ts';
import { syncMonitoredFranchises } from './franchises.ts';
import { applyOverlays, getOverlayConfig } from './overlays.ts';
import { enforceSeedingGoals } from './seeding.ts';
import { checkReleaseRadar } from './routes-acquire.ts';
import { backupJob, retentionJob } from './routes-people.ts';
import { syncWatchlists } from './watchlist.ts';
import { syncPlexWatched } from './watched.ts';
import { syncLists, syncSubscription } from './lists.ts';
import { syncMusicLists, syncMusicSubscription } from './music-lists.ts';
import { checkMusicRadar, runScheduledSmartMixSync, syncListenBrainzScrobbles } from './music-power.ts';
import { runConcertAlertsCheck, runListenBrainzPlaylistAutoSync } from './music-automation.ts';
import { runSpotifyImportJob } from './music-spotify.ts';
import { analyzeAudioFile, analyzePendingAudioFiles } from './music-audio.ts';
import { runScheduledSeasonPackUpgrades } from './movies-tv-power.ts';
import { getStorageAutopilotConfig, runStorageAutopilot } from './household-notify.ts';
import { sendAllTraktHistory, trakt as traktClient } from './trakt.ts';
import type { Aggregator } from '@muse/cache';
import { librarySnapshot } from './stats.ts';
import { refreshPlexTokens } from './identity.ts';
import { mapMusicFiles, musicBrainz, syncAlbums, syncAlbumTracks } from './music.ts';
import { pruneLibraryImportSessions } from './library-import.ts';
import { pruneOrphanStagedImports } from './import-queue.ts';
import { ffprobeAvailable, mediaInfoPatch, probeFile } from './mediainfo.ts';
import { mapFileUnits, scanFolder, scanRoot, type RootFolder } from './scanner.ts';

const root = async (db: pg.Pool, id: unknown) =>
  (await db.query<RootFolder>(`select id, path, kind from root_folder where id = $1`, [id])).rows[0];

/** Job handlers, keyed by job kind. Integrations add theirs in main.ts. */
export function coreHandlers(db: pg.Pool, tmdb: Tmdb | undefined, f?: typeof fetch, agg?: Aggregator): Record<string, Handler> {
  const t = traktClient(db, agg, f);
  const lists = { db, tmdb, agg, fetch: f, t };
  const musicF = agg ? agg.musicFetch(f ?? fetch) : f;
  return {
    'scan-root': async ({ rootId }) => {
      const r = await root(db, rootId);
      if (r) await scanRoot(db, tmdb, r, { agg });
    },
    'scan-folder': async ({ rootId, dir }) => {
      const r = await root(db, rootId);
      if (r) await scanFolder(db, tmdb, r, String(dir), undefined, { agg });
    },
    'scan-all': async () => {
      for (const r of (await db.query<RootFolder>(`select id, path, kind from root_folder`)).rows) await scanRoot(db, tmdb, r, { agg });
    },
    'search-work': async ({ workId }) => searchWork(db, String(workId), f),
    // A few titles per run, so indexers aren't flooded: missing ones first, then upgrades, longest-unsearched first.
    'search-missing': async ({ kind }) => {
      const { backgroundSearchesPerRun: n } = await getConfig(db, 'indexing');
      if (!n) return;
      const scopeKind = kind === 'movie' || kind === 'series' || kind === 'album' ? kind : null;
      const { rows } = await db.query<{ id: string }>(
        `select w.id from work w
         left join (${ALL_FILES}) fs on fs.work_id = w.id
         left join (${ALL_EPISODES}) ep on ep.work_id = w.id
         where w.added_at is not null and w.monitored
           and (($2::text is null and w.kind in ('movie', 'series', 'album')) or w.kind = $2)
           and w.status = 'active'
         order by (coalesce(fs.files, 0) > 0 and coalesce(ep.total, 0) = coalesce(ep.have, 0)), w.last_search_at nulls first, w.added_at desc
         limit $1`, [n, scopeKind]);
      for (const r of rows) await enqueue(db, 'search-work', { workId: r.id }, { dedupeKey: `search-work:${r.id}`, priority: -5 });
    },
    'check-pending': async () => { await processPendingReleases(db, f); },
    'prune-jobs': async () => {
      await pruneJobs(db);
      await pruneApiCache(db);
      await pruneLibraryImportSessions(db);
      await pruneOrphanStagedImports(db);
    },
    // RSS: each new release on an indexer's feed is judged on its own against the title it names (any of its names).
    'rss-sync': async (payload) => {
      // Scheduled every minute; runs when the configured interval (Settings → Release searching) has passed (manual runs bypass cooldown).
      const manual = Boolean(payload?.manual);
      const { rssIntervalMinutes } = await getConfig(db, 'indexing');
      const last = (await getSetting<number>(db, 'rss.lastRun')) ?? 0;
      if (!manual && (!rssIntervalMinutes || Date.now() - last < rssIntervalMinutes * 60_000 - 30_000)) return;
      await setSetting(db, 'rss.lastRun', Date.now());
      const idx = await activeIndexers(db, 'rss');
      const { rows: works } = await db.query<{ id: string; kind: string; titles: string[]; artist: string | null }>(
        `select w.id, w.kind, array[w.title] || ${ALT_TITLES_SQL} as titles, w.metadata->>'artistName' as artist from work w
         left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
         left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
         where w.added_at is not null and w.monitored and w.kind in ('movie', 'series', 'album', 'track')`);
      const norm = (t: string) => t.toLowerCase().normalize('NFKD').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();
      // A title can belong to several works (remakes): each is asked, and the year decides.
      const byTitle = new Map<string, Set<string>>();
      const albums: { id: string; kind: 'album' | 'track'; artist: string | null; title: string }[] = [];
      for (const w of works) {
        if (w.kind === 'album' || w.kind === 'track') {
          const title = w.titles[0] ?? '';
          if (title) albums.push({ id: w.id, kind: w.kind, artist: w.artist, title });
          continue;
        }
        for (const t of w.titles) if (t) byTitle.set(norm(t), (byTitle.get(norm(t)) ?? new Set()).add(w.id));
      }
      for (const row of idx) {
        const slot = await reserveIndexerSlot(db, row.id, indexerOptions(row), 'api');
        if (!slot.allowed) continue;
        const client = indexerFor(row, f);
        const t0 = Date.now();
        let releases;
        try {
          releases = await client.rss({ limit: 100 });
          const lat = client.lastLatencyMs ?? Math.max(1, Date.now() - t0);
          await recordIndexerOutcome(db, row.id, { ok: true, latencyMs: lat }).catch(() => undefined);
        } catch (err) {
          await recordIndexerOutcome(db, row.id, { ok: false, latencyMs: Date.now() - t0, error: (err as Error).message }).catch(() => undefined);
          continue;
        }
        for (const r of releases) {
          r.indexerId = row.id;
          let handled = false;
          for (const id of byTitle.get(norm(parse(r.title).title)) ?? []) {
            if (await considerRelease(db, id, r, f).catch(() => false)) { handled = true; break; }
          }
          if (!handled && albums.length) {
            for (const a of albums) {
              if (matchesMusicRelease(r.title, a.title, a.artist, a.kind)) {
                if (await considerRelease(db, a.id, r, f).catch(() => false)) break;
              }
            }
          }
        }
      }
    },
    // Files picked on the Import files page, linked, copied or moved into the library.
    'import-files': async ({ items, mode }) => { await importFiles(db, items as ImportItem[], mode === 'move' ? 'move' : 'keep'); },
    retention: async () => retentionJob(db, f),
    'media-digest': async () => { await sendNewsletterDigest(db, { fetch: f }); },
    'backlog-hunter': async () => { await runHunterCycle(db, { mode: 'scheduled' }); },
    'sync-companion-4k': async () => { await syncCompanion4k(db, { fetch: f }); },
    'sync-prowlarr': async () => { await syncProwlarrIndexers(db, { fetch: f }); },
    'sync-jackett': async () => { await syncJackettIndexers(db, { fetch: f }); },
    'check-integrations': async () => { await auditIntegrations(db, { fetch: f, updateAttention: true }); },
    'plex-share-expiry': async () => { await enforceShareExpiries(db, f); },
    'fetch-subtitles': async ({ workId }) => { await fetchMissingSubtitles(db, f, { workId: workId ? String(workId) : undefined, agg }); },
    'sync-smart-collections': async () => { await syncSmartCollections(db, f); },
    'sync-franchises': async () => { await syncMonitoredFranchises(db, tmdb); },
    'sync-overlays': async () => {
      const cfg = await getOverlayConfig(db);
      if (cfg.enabled && cfg.autoSync) await applyOverlays(db, { fetch: f });
    },
    'enforce-seeding': async () => {
      const res = await enforceSeedingGoals(db, f);
      if (res.errors.length) throw new Error(`Seeding enforcement had ${res.errors.length} error(s): ${res.errors.join('; ')}`);
    },
    'release-radar': async () => { await checkReleaseRadar(db); },
    'empty-recycle-bin': async () => { await emptyRecycleBin(db); },
    'sync-watchlists': async () => syncWatchlists(db, tmdb, f, t),
    // What people marked watched (or unwatched) on Plex, Jellyfin, and Emby.
    'sync-plex-watched': async (payload) => syncPlexWatched(db, f, undefined, { jellyfinOnly: Boolean(payload?.jellyfinOnly) }),
    // Lists people subscribed to: every few hours, and one at once when it's subscribed to or changed.
    'sync-lists': async () => { await syncLists(lists); await syncMusicLists(db, musicF, agg); },
    'trakt-history': async () => sendAllTraktHistory(db, t),
    'listenbrainz-scrobble': async () => {
      const res = await syncListenBrainzScrobbles(db, musicF);
      if (res.errors > 0) throw new Error(`ListenBrainz scrobble failed for ${res.errors} ${res.errors === 1 ? 'account' : 'accounts'}`);
    },
    'music-radar': async () => { await checkMusicRadar(db, musicF); },
    'sync-smart-mixes': async () => { await runScheduledSmartMixSync(db, musicF); },
    'analyze-audio': async ({ limit }) => { await analyzePendingAudioFiles(db, typeof limit === 'number' ? limit : 15); },
    'analyze-audio-file': async ({ fileId }) => { if (typeof fileId === 'string') await analyzeAudioFile(db, fileId); },
    'check-artist-concerts': async () => { await runConcertAlertsCheck(db, agg, f); },
    'sync-lb-playlists': async () => { await runListenBrainzPlaylistAutoSync(db, musicF); },
    'spotify-import': async ({ importId }, meta) => {
      if (typeof importId === 'string') {
        await runSpotifyImportJob(db, importId, {
          fetch: f,
          musicFetch: musicF,
          agg,
          workerBatchLimit: 20,
          willRetry: Boolean(meta && meta.attempts < meta.maxAttempts),
        });
      }
    },
    'season-pack-upgrades': async () => { await runScheduledSeasonPackUpgrades(db); },
    'storage-autopilot': async () => {
      const cfg = await getStorageAutopilotConfig(db);
      if (cfg.enabled) await runStorageAutopilot(db, { fetch: f });
    },
    'sync-list': async ({ id }) => { await syncSubscription(lists, String(id)); },
    'sync-music-list': async ({ id }) => { await syncMusicSubscription(db, musicF, String(id), agg); },
    backup: async () => backupJob(db),
    'check-queue': async () => checkQueue(db, f),
    'import-download': async ({ grabId, path, remote }) => importDownload(db, String(grabId), path ? String(path) : null, remote ? String(remote) : null, { fetch: f }),
    'import-tracked-download': async ({ trackedId, workId, force }) => {
      await importTrackedDownload(db, String(trackedId), {
        workId: workId ? String(workId) : undefined,
        force: Boolean(force),
        fetch: f,
      });
    },
    'apply-import': async ({ id, kind, userMap }) => runImportJob(db, String(id), { kind: kind ? String(kind) : undefined, userMap: userMap as Record<string, string> | undefined }),
    'sync-imports': async () => syncImportSources(db, f),
    'media-sync': async ({ importMissing }) => syncMediaServers(db, { importMissing: Boolean(importMissing), fetch: f }),
    'media-sync-quick': async (payload) => syncMediaServers(db, {
      quick: true,
      forceDelta: Boolean(payload?.forceDelta),
      serverId: payload?.serverId ? String(payload.serverId) : undefined,
      fetch: f,
    }),
    'refresh-plays': async () => { await refreshPlays(db); },
    'library-snapshot': async () => librarySnapshot(db),
    'plex-tokens': async () => { await refreshPlexTokens(db, f); },
    'import-plex-history': async ({ serverId }) => { await importServerHistory(db, String(serverId), f); },
    'backfill-metadata': async () => {
      await backfillMetadata(db, tmdb, agg);
    },
    'refresh-metadata': async ({ workId }) => {
      if (!tmdb && !agg) return;
      try {
        await refreshMetadata(db, tmdb, String(workId), agg);
      } catch (err) {
        // Only treat a confirmed TMDB resource-not-found 404 on /movie/:id or /tv/:id as a deleted ID.
        // Proxy/HTML 404s, Fastify missing-route 404s, or /find/... 404s must never mark a work deleted.
        if (!isTmdbNotFoundError(err, /^(?:\/3|\/v1\/tmdb)\/(?:movie|tv)\/\d+$/)) throw err;
        const { rows } = await db.query<{ kind: string; namespace: string; value: string }>(
          `select w.kind, e.namespace, e.value from work w join external_id e on e.work_id = w.id
           where w.id = $1 and e.provider = 'tmdb' and e.status = 'current'`,
          [workId],
        );
        if (!rows.length) return;
        const type = rows[0]!.kind === 'series' ? 'tv' : 'movie';
        const matchingRows = rows.filter((r) => r.namespace === type || (type === 'tv' && r.namespace === 'series'));
        if (!matchingRows.length) return;

        // Deletion-storm & canary guard: if multiple consecutive titles return 404 without a single 200,
        // verify a known-good canary TMDB ID before marking anything deleted or raising Needs Attention.
        const guard = await verifyTmdbDeletionSafe(db, tmdb, agg, type);
        if (!guard.safe) {
          throw Object.assign(
            new Error(`Metadata deletion guard paused (${guard.reason ?? 'upstream anomaly'}): retrying later`),
            { statusCode: 503 },
          );
        }

        // Try automatic recovery via IMDb, TVDB, or high-confidence title+year match BEFORE marking the
        // existing TMDB ID deleted. Rate-limit errors must propagate so jobs back off instead of raising
        // false "TMDB removed ..." alerts.
        let recovered: Awaited<ReturnType<typeof rematchWork>>;
        try {
          recovered = await rematchWork(db, String(workId), tmdb, undefined, {
            enqueueRefresh: false,
            excludeTmdbIds: matchingRows.map((r) => r.value),
            verifyDeleted: false,
            throwOnRateLimit: true,
            agg,
          });
        } catch (rematchErr) {
          const delay = transientRateLimitDelaySec(rematchErr, 'refresh-metadata');
          if (delay !== null) {
            setMetadataCooldown(db, delay * 1000);
            throw rematchErr;
          }
          recovered = { status: 'unmatched' as const, message: '' };
        }
        if (recovered.status === 'matched') {
          await refreshMetadata(db, tmdb, String(workId), agg).catch(() => undefined);
          return;
        }
        if (recovered.status === 'merged' || recovered.status === 'skipped') return;
        // Confirmed TMDB 404, canary healthy, and rematch ran cleanly without finding a replacement:
        // mark the stale TMDB ID deleted and flag it in Needs Attention (files untouched).
        await applyChanges(db, matchingRows.map((r) => ({ kind: 'deleted' as const, provider: 'tmdb', namespace: r.namespace, value: r.value, at: 0 })));
      }
    },
    // Artist folders found by the scanner: exact-name match via aggregator/MusicBrainz, then the discography.
    'identify-artist': async ({ workId }) => {
      const mb = musicBrainz(musicF);
      const { rows: [w] } = await db.query<{ title: string }>(`select title from work where id = $1 and kind = 'artist' and not exists (select 1 from external_id where work_id = $1 and provider = 'musicbrainz')`, [workId]);
      if (!w) return;
      const hit = (await mb.searchArtists(w.title, { limit: 5 })).find((a) => a.name.toLowerCase() === w.title.toLowerCase());
      if (!hit) return;
      await db.query(`insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'artist', $1, $2) on conflict do nothing`, [hit.mbid, workId]);
      await syncAlbums(db, mb, String(workId), agg);
      await mapMusicFiles(db, String(workId));
    },
    'sync-album-tracks': async ({ workId }) => syncAlbumTracks(db, musicBrainz(musicF), String(workId)),
    'sync-artists': async () => {
      const mb = musicBrainz(musicF);
      // Only refresh monitored artists stale for 7+ days (capped per daily run) so huge libraries never flood MusicBrainz.
      const { rows } = await db.query<{ id: string }>(
        `select id from work
         where kind = 'artist' and added_at is not null and monitored
           and coalesce(updated_at, added_at) < now() - interval '7 days'
         order by coalesce(updated_at, added_at) asc
         limit 50`,
      );
      for (const r of rows) await syncAlbums(db, mb, r.id, agg);
    },
    'feed-sync': async () => {
      if (process.env.FEED_URL) await feedSync(db, process.env.FEED_URL, f);
      else if (tmdb) await tmdbDirectChanges(db, tmdb);
    },
    'sync-episodes': async ({ workId, searchAfter }) => {
      if (!tmdb) return;
      await syncEpisodes(db, tmdb, String(workId));
      // TVDB's absolute and DVD orders via local key or zero-config through the aggregator; failures leave computed orders in place.
      const tvdbClient: Pick<Tvdb, 'episodes'> | undefined = process.env.TVDB_API_KEY
        ? new Tvdb({ apiKey: process.env.TVDB_API_KEY, fetch: f })
        : agg
          ? {
            episodes: async (id, order = 'default', page = 0) => {
              const res = await agg.tvdbEpisodes(id, order, page);
              if (!res) throw new Error(`TVDB episode ordering unavailable from aggregator (series ${id}, page ${page})`);
              return res;
            },
          }
          : undefined;
      if (tvdbClient) await syncTvdbOrderings(db, tvdbClient, String(workId)).catch(() => 0);
      await mapFileUnits(db, String(workId));
      if (searchAfter) await enqueue(db, 'search-work', { workId: String(workId) }, { dedupeKey: `search-work:${workId}`, priority: 10 });
    },
    'probe-work': async ({ workId }) => {
      if (!(await ffprobeAvailable())) return;
      const { rows } = await db.query<{ id: string; path: string }>(
        `select id, path from file where work_id = $1 order by path`,
        [String(workId)],
      );
      for (const file of rows) {
        const info = await probeFile(file.path);
        if (!info) continue;
        await db.query(
          `update file set facts = coalesce(facts, '{}'::jsonb) || $2::jsonb where id = $1`,
          [file.id, JSON.stringify(mediaInfoPatch(info))],
        );
      }
    },
  };
}
