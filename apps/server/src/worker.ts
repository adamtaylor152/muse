import { IndexerError } from '@muse/acquire';
import { someoneWatching } from './analysis.ts';
import { mayCarryOn } from './schedules.ts';
import { isTmdbNotFoundError, type Tmdb } from '@muse/metadata';
import { applyChanges, feedSync, rematchWork, tmdbDirectChanges } from './changes.ts';
import type pg from 'pg';
import { activeIndexers, TITLES_SQL, checkQueue, retryDownloadDataDelete, considerRelease, emptyRecycleBin, importDownload, indexerFor, indexerOptions, matchesMusicRelease, normTitle, processPendingReleases, resolveIndexerCategories, searchWork } from './acquire.ts';
import { importTrackedDownload } from './tracked-downloads.ts';
import { importFiles, type ImportItem } from './folder-import.ts';
import { getConfig } from './config.ts';
import { recordIndexerOutcome, reserveIndexerSlot } from './indexer-health.ts';
import { enqueue, getSetting, metadataCooldownRemainingMs, pruneJobs, setMetadataCooldown, setSetting, transientRateLimitDelaySec, type Handler } from './jobs.ts';
import { imageDir, pruneApiCache, pruneImageCache } from '@muse/cache';
import { signOutExpiredDevices } from './auth.ts';
import { parse } from '@muse/parser';
import { ALL_EPISODES, ALL_FILES, backfillMetadata, refreshMetadata, resolveTvdbClient, runMuseIdLinkTick, syncEpisodes, syncTvdbOrderings, verifyTmdbDeletionSafe } from './library.ts';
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
import { pushWatchedJob, syncPlexWatched } from './watched.ts';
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
import { ffprobeAvailable, mediaInfoPatch } from './mediainfo.ts';
import { indexStreamsJob, probeFileStreams } from './streams.ts';
import { sweepTrickplay, trickplayEnabled } from './trickplay.ts';
import { sweepChapters } from './markers.ts';
import { canDetectMarkers, markerDetectionEnabled, sweepMarkers } from './markers-detect.ts';
import { enforcePlaybackPolicy, reapStalePlayback, throttleForStreams } from './playback.ts';
import { mapFileUnits, scanFolder, scanRoot, type RootFolder } from './scanner.ts';

const root = async (db: pg.Pool, id: unknown) =>
  (await db.query<RootFolder>(`select id, path, kind from root_folder where id = $1`, [id])).rows[0];

/** Job handlers, keyed by job kind. Integrations add theirs in main.ts. */
export function coreHandlers(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  f?: typeof fetch,
  agg?: Aggregator,
  opts: { hasDirectTmdbKey?: boolean } = {},
): Record<string, Handler> {
  const hasDirectTmdbKey = Boolean(opts.hasDirectTmdbKey);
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
    // Started by hand it reads every folder; on its schedule it leaves out libraries set to be scanned only by hand.
    'scan-all': async ({ manual }) => {
      for (const r of (await db.query<RootFolder>(`select r.id, r.path, r.kind from root_folder r join library l on l.id = r.library_id where $1 or l.options->>'scan' is distinct from 'manual'`, [manual === true])).rows) await scanRoot(db, tmdb, r, { agg });
    },
    'search-work': async ({ workId }) => searchWork(db, String(workId), f),
    'delete-download-data': async (payload, meta) => retryDownloadDataDelete(db, payload, meta, f),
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
      // Posters and covers, 5 GB unless MUSE_IMAGE_CACHE_MAX_MB says otherwise (0 = no limit).
      const imageMb = Number(process.env.MUSE_IMAGE_CACHE_MAX_MB ?? 5000);
      if (imageMb > 0) await pruneImageCache(imageDir(), imageMb * 1024 * 1024).catch(() => undefined);
      await pruneLibraryImportSessions(db);
      await pruneOrphanStagedImports(db);
      await db.query(`delete from session where expires_at < now()`).catch(() => undefined);
      await signOutExpiredDevices(db).catch(() => undefined);
      await db.query(
        `delete from tracked_download where state in ('imported', 'ignored', 'failed') and updated_at < now() - interval '30 days'`,
      ).catch(() => undefined);
      await db.query(`delete from music_sync_tombstone where deleted_at < now() - interval '90 days'`).catch(() => undefined);
      await db.query(
        `update music_spotify_import set payload = '{}'::jsonb where status in ('done', 'error') and updated_at < now() - interval '7 days' and payload <> '{}'::jsonb`,
      ).catch(() => undefined);
    },
    // RSS: parallel, cursor-paginated feed sync across all active indexers; matches by external IDs first, then normalized title.
    'rss-sync': async (payload) => {
      // Scheduled every minute; runs when the configured interval (Settings → Release searching) has passed (manual runs bypass cooldown).
      const manual = Boolean(payload?.manual);
      const { rssIntervalMinutes } = await getConfig(db, 'indexing');
      const last = (await getSetting<number>(db, 'rss.lastRun')) ?? 0;
      if (!manual && (!rssIntervalMinutes || Date.now() - last < rssIntervalMinutes * 60_000 - 30_000)) return;
      await setSetting(db, 'rss.lastRun', Date.now());
      const idx = await activeIndexers(db, 'rss');
      if (!idx.length) return;

      const [{ rows: works }, { rows: extIds }, { rows: cursorRows }] = await Promise.all([
        db.query<{ id: string; kind: string; titles: string[]; artist: string | null }>(
          `select w.id, w.kind, ${TITLES_SQL} as titles, w.metadata->>'artistName' as artist from work w
           left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
           left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
           where w.added_at is not null and w.monitored and w.status = 'active' and w.kind in ('movie', 'series', 'album', 'track')`,
        ),
        db.query<{ work_id: string; provider: string; value: string }>(
          `select e.work_id, e.provider, e.value
           from external_id e
           join work w on w.id = e.work_id
           where w.added_at is not null and w.monitored and w.status = 'active'
             and e.provider in ('imdb', 'tvdb', 'tmdb') and e.work_id is not null`,
        ),
        db.query<{ id: string; rss_cursor_guid: string | null; rss_cursor_pub_date: Date | null }>(
          `select id, rss_cursor_guid, rss_cursor_pub_date from indexer where id = any($1::uuid[])`,
          [idx.map((r) => r.id)],
        ),
      ]);

      const byImdb = new Map<string, Set<string>>();
      const byTvdb = new Map<string, Set<string>>();
      const byTmdb = new Map<string, Set<string>>();
      const addId = (map: Map<string, Set<string>>, key: string, workId: string) => {
        let s = map.get(key);
        if (!s) { s = new Set(); map.set(key, s); }
        s.add(workId);
      };
      for (const e of extIds) {
        if (e.provider === 'imdb') addId(byImdb, e.value.toLowerCase().replace(/^tt/, ''), e.work_id);
        else if (e.provider === 'tvdb') addId(byTvdb, e.value, e.work_id);
        else if (e.provider === 'tmdb') addId(byTmdb, e.value, e.work_id);
      }

      // A title can belong to several works (remakes): each is asked, and the year decides.
      const byTitle = new Map<string, Set<string>>();
      const albums: { id: string; kind: 'album' | 'track'; artist: string | null; title: string }[] = [];
      for (const w of works) {
        if (w.kind === 'album' || w.kind === 'track') {
          const title = w.titles[0] ?? '';
          if (title) albums.push({ id: w.id, kind: w.kind, artist: w.artist, title });
          continue;
        }
        for (const t of w.titles) {
          const nk = t ? normTitle(t) : '';
          if (nk) addId(byTitle, nk, w.id);
        }
      }

      const cursors = new Map(cursorRows.map((c) => [c.id, c]));
      const RSS_PAGE_SIZE = 100;
      const RSS_MAX_PAGES = 3;

      const fetched = await Promise.allSettled(idx.map(async (row) => {
        const client = indexerFor(row, f);
        const categories = resolveIndexerCategories(row, null);
        const cursor = cursors.get(row.id);
        const cursorGuid = cursor?.rss_cursor_guid ?? null;
        const cursorTime = cursor?.rss_cursor_pub_date ? cursor.rss_cursor_pub_date.getTime() : null;
        const collected: Awaited<ReturnType<typeof client.rss>> = [];
        let newestGuid: string | null = null;
        let newestDate: Date | null = null;
        let incomplete = false;

        for (let page = 0; page < RSS_MAX_PAGES; page++) {
          const slot = await reserveIndexerSlot(db, row.id, indexerOptions(row), 'api');
          if (!slot.allowed) { incomplete = true; break; }
          const t0 = Date.now();
          let pageReleases;
          try {
            pageReleases = await client.rss({
              ...(categories ? { categories } : {}),
              limit: RSS_PAGE_SIZE,
              ...(page > 0 ? { offset: page * RSS_PAGE_SIZE } : {}),
            });
            const lat = client.lastLatencyMs ?? Math.max(1, Date.now() - t0);
            await recordIndexerOutcome(db, row.id, { ok: true, latencyMs: lat }).catch(() => undefined);
          } catch (err) {
            const errorKind = err instanceof IndexerError ? err.kind : undefined;
            const retryAfterSeconds = err instanceof IndexerError ? err.retryAfterSeconds : undefined;
            await recordIndexerOutcome(db, row.id, {
              ok: false,
              latencyMs: Date.now() - t0,
              error: (err as Error).message,
              errorKind,
              retryAfterSeconds,
            }).catch(() => undefined);
            incomplete = true;
            break;
          }
          if (!pageReleases.length) break;

          let hitCursor = false;
          for (const r of pageReleases) {
            if (!newestGuid && r.guid) newestGuid = r.guid;
            const pubRaw = r.feedPubDate ?? r.publishedAt;
            const pub = pubRaw ? new Date(pubRaw) : null;
            if (pub && !Number.isNaN(pub.getTime()) && (!newestDate || pub > newestDate)) newestDate = pub;
            if (cursorGuid && r.guid === cursorGuid) { hitCursor = true; break; }
            if (cursorTime !== null && pub && !Number.isNaN(pub.getTime()) && pub.getTime() < cursorTime) {
              hitCursor = true;
              break;
            }
            r.indexerId = row.id;
            collected.push(r);
          }
          if (hitCursor || pageReleases.length < RSS_PAGE_SIZE || !cursorGuid) break;
        }

        if (!incomplete && (newestGuid || newestDate)) {
          await db.query(
            `update indexer
                set rss_cursor_guid = coalesce($2, rss_cursor_guid),
                    rss_cursor_pub_date = case
                      when $3::timestamptz is null then rss_cursor_pub_date
                      when rss_cursor_pub_date is null then $3::timestamptz
                      else greatest(rss_cursor_pub_date, $3::timestamptz)
                    end
              where id = $1`,
            [row.id, newestGuid, newestDate],
          ).catch(() => undefined);
        }
        return collected;
      }));

      for (const res of fetched) {
        if (res.status !== 'fulfilled') continue;
        for (const r of res.value) {
          const candidateWorkIds = new Set<string>();
          if (r.tvdbId) for (const id of byTvdb.get(String(r.tvdbId)) ?? []) candidateWorkIds.add(id);
          if (r.tmdbId) for (const id of byTmdb.get(String(r.tmdbId)) ?? []) candidateWorkIds.add(id);
          if (r.imdbId) for (const id of byImdb.get(r.imdbId.toLowerCase().replace(/^tt/, '')) ?? []) candidateWorkIds.add(id);
          const parsedNorm = normTitle(parse(r.title).title);
          if (parsedNorm) for (const id of byTitle.get(parsedNorm) ?? []) candidateWorkIds.add(id);

          let handled = false;
          for (const id of candidateWorkIds) {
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
    'sync-watchlists': async () => syncWatchlists(db, tmdb, f, t, { hasDirectTmdbKey }),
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
    'analyze-audio': async (payload) => {
      const { ok, hours } = await mayCarryOn(db, 'analyze-audio', payload);
      if (!ok) return;
      const { processed } = await analyzePendingAudioFiles(db, typeof payload.limit === 'number' ? payload.limit : 15);
      if (hours && processed && !payload.manual) return { rescheduleAfterMs: 1000 }; // its hours are all it gets, so it uses them
    },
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
    'backfill-metadata': async (payload) => {
      if (!(await mayCarryOn(db, 'backfill-metadata', payload)).ok) return;
      const res = await backfillMetadata(db, tmdb, agg, { hasDirectTmdbKey, fetch: f, fromWorker: true });
      // Return rescheduleAfterMs so runOne atomically requeues the running schedule:backfill-metadata row instead of
      // letting ON CONFLICT hit the running row and immediately mark it done.
      if (res.needsContinue) return { rescheduleAfterMs: 3000 };
    },
    'link-muse-ids': async (payload) => {
      const expectedSweepId = typeof payload?.sweepId === 'string' ? payload.sweepId : undefined;
      const res = await runMuseIdLinkTick(db, agg, {
        resumeOnly: true,
        expectedSweepId,
        workBatches: 25,
        episodeBatches: 30,
        pauseMs: 25,
      });
      if (res.skipped || !res.state?.running) return;
      if (res.transientAborted) return { rescheduleAfterMs: 15_000 };
      return { rescheduleAfterMs: 250 };
    },
    'refresh-metadata': async ({ workId, force }) => {
      const tvdbClient = await resolveTvdbClient(db, agg, f);
      if (!tmdb && !agg && !tvdbClient?.series) return;
      try {
        await refreshMetadata(db, tmdb, String(workId), agg, { hasDirectTmdbKey, fetch: f, force: Boolean(force), tvdb: tvdbClient });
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
    'sync-albums': async ({ workId }) => {
      await syncAlbums(db, musicBrainz(musicF), String(workId), agg);
      await mapMusicFiles(db, String(workId));
    },
    'sync-album-tracks': async ({ workId }) => syncAlbumTracks(db, musicBrainz(musicF), String(workId), agg),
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
    'sync-episodes': async ({ workId, searchAfter, force }) => {
      const tvdbClient = await resolveTvdbClient(db, agg, f);
      const tmdbCoolingDown = !hasDirectTmdbKey && metadataCooldownRemainingMs(db) > 0;
      if (!tmdb && !tvdbClient) return;
      const source = await syncEpisodes(db, tmdbCoolingDown ? undefined : tmdb, String(workId), {
        tvdb: tvdbClient,
        agg,
        fetch: f,
        force: Boolean(force),
      });
      if (source === 'none') {
        const { rows: ext } = await db.query<{ provider: string }>(
          `select provider from external_id where work_id = $1 and status = 'current' and provider in ('tmdb', 'tvdb')`,
          [String(workId)],
        );
        const hasTmdb = ext.some((r) => r.provider === 'tmdb');
        const hasTvdb = ext.some((r) => r.provider === 'tvdb');
        if (tmdbCoolingDown && tmdb && hasTmdb) {
          // TVDB did not supply episodes and TMDB is cooling down: defer this job until cooldown ends without burning attempts.
          const waitMs = Math.max(60_000, metadataCooldownRemainingMs(db));
          throw Object.assign(
            new Error('TMDB metadata is cooling down; deferring TMDB episode sync'),
            { status: 429, cooldownUntilMs: Date.now() + waitMs },
          );
        }
        if ((hasTvdb && tvdbClient) || (hasTmdb && tmdb)) {
          throw new Error(`No episodes returned by configured metadata providers for series ${workId}`);
        }
        return;
      }
      // When episodes came from TMDB, enrich with TVDB's absolute and DVD orders; TVDB-first sync already populated them.
      if (source !== 'tvdb' && tvdbClient) await syncTvdbOrderings(db, tvdbClient, String(workId)).catch(() => 0);
      await mapFileUnits(db, String(workId));
      if (searchAfter) await enqueue(db, 'search-work', { workId: String(workId) }, { dedupeKey: `search-work:${workId}`, priority: 10 });
    },
    'index-streams': async (payload) => {
      if (!(await mayCarryOn(db, 'index-streams', payload)).ok) return;
      const more = await indexStreamsJob(db);
      if (more || !(await ffprobeAvailable())) return more;
      if (await sweepChapters(db)) return { rescheduleAfterMs: 1000 };
    },
    // What takes a video file's whole length to work out (analysis.ts). Within the task's hours, unless the file has just
    // been added to a library that wants it at once; and between streams, unless an admin started it by hand.
    'analyze-video': async (payload) => {
      const added = typeof payload.added === 'number' && payload.added;
      const inHours = async () => added !== false || (await mayCarryOn(db, 'analyze-video', payload)).ok;
      const quiet = async () => payload.manual === true || !(await someoneWatching(db));
      const go = async () => (await inHours()) && (await quiet());
      if (!(await inHours()) || !(await ffprobeAvailable())) return;
      if (!(await quiet())) return { rescheduleAfterMs: 5 * 60_000 };
      // Intros and credits first: a season takes seconds, a library's pictures take days.
      const markers = markerDetectionEnabled() && await canDetectMarkers() ? await sweepMarkers(db, { added, go }) : undefined;
      const previews = trickplayEnabled() && !(markers?.remaining && markers.seasons > 0) ? await sweepTrickplay(db, { added, go }) : undefined;
      const progress = Boolean(markers?.seasons || previews?.made);
      // A file that came in during a pass for new ones was not on its list: such a pass goes round until it finds nothing.
      if (!markers?.remaining && !previews?.remaining && !(added !== false && progress)) return;
      if (!(await inHours())) return;
      if (!(await quiet())) return { rescheduleAfterMs: 5 * 60_000 };
      return { rescheduleAfterMs: progress ? 1000 : 5 * 60_000 };
    },
    'reap-playback': async () => { await reapStalePlayback(db); await enforcePlaybackPolicy(db); await throttleForStreams(db, f); },
    'push-watched': async (payload, meta) => pushWatchedJob(db, f, payload, meta),
    'probe-work': async ({ workId }) => {
      if (!(await ffprobeAvailable())) return;
      const { rows } = await db.query<{ id: string; path: string }>(
        `select id, path from file where work_id = $1 order by path`,
        [String(workId)],
      );
      for (const file of rows) {
        const info = await probeFileStreams(db, file);
        if (!info) continue;
        await db.query(
          `update file set facts = coalesce(facts, '{}'::jsonb) || $2::jsonb where id = $1`,
          [file.id, JSON.stringify(mediaInfoPatch(info))],
        );
      }
    },
  };
}
