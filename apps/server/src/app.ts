import { tmpdir } from 'node:os';
import { statfs } from 'node:fs/promises';
import { HttpError, Tvdb, type Tmdb } from '@muse/metadata';
import Fastify from 'fastify';
import pg from 'pg';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { addToLibrary, hydratePageArtwork, libraryIndex, libraryLookup, libraryMatchingIds, libraryPage, librarySearch, listLibrary, removeFromLibrary, type LibraryQuery, type TmdbType } from './library.ts';
import { attentionActions, coreRoutes } from './routes-core.ts';
import { libraryRoutes } from './libraries.ts';
import { migrationRoutes } from './migration.ts';
import { streamRoutes } from './streams.ts';
import { playbackRoutes } from './playback.ts';
import { importRoutes } from './routes-import.ts';
import { libraryImportRoutes } from './routes-library-import.ts';
import { wantedRoutes } from './routes-wanted.ts';
import { acquireRoutes } from './routes-acquire.ts';
import { releaseDatesHook } from './acquire.ts';
import { authRoutes, can } from './auth.ts';
import { profileRoutes } from './profiles.ts';
import { deviceRoutes } from './devices.ts';
import { deviceSignInRoutes } from './device-sign-in.ts';
import { clientApiRoutes } from './client-api.ts';
import { clientEventRoutes } from './client-events.ts';
import { downloadRoutes, sweepDownloads } from './downloads.ts';
import { serverCert, serverCertRoutes, type ServerCert } from './server-cert.ts';
import { remoteAccess, remoteAccessRoutes, type RemoteAccess } from './remote-access.ts';
import { playbackPreferenceRoutes } from './playback-preferences.ts';
import { localTlsRoutes, type LocalTls } from './local-tls.ts';
import { playsRoutes } from './plays.ts';
import { statsRoutes } from './stats.ts';
import { capTop, certification, peopleRoutes, withinCap } from './routes-people.ts';
import { watchlistRoutes } from './watchlist.ts';
import { getList, listsRoutes, matches as matchesList } from './lists.ts';
import { trakt, traktRoutes } from './trakt.ts';
import { plexSharingRoutes } from './plex-sharing.ts';
import { plexOpsRoutes } from './plex-ops.ts';
import { subtitleRoutes, type SubtitleToolRunner } from './subtitles.ts';
import { collectionRoutes } from './smart-collections.ts';
import { nativeCollectionRoutes } from './native-collections.ts';
import { videoSubtitleRoutes } from './video-subtitles.ts';
import { transcodeRoot, transcodeRoutes } from './transcode.ts';
import { trickplayRoutes } from './trickplay.ts';
import { markerRoutes } from './markers.ts';
import { videoRoutes } from './video.ts';
import { watchStateRoutes } from './watch-state.ts';
import { watchedRoutes } from './watched.ts';
import { ratingsRoutes } from './ratings.ts';
import { musicRoutes } from './music.ts';
import { musicDiscoverRoutes } from './music-discover.ts';
import { musicListRoutes } from './music-lists.ts';
import { musicPowerRoutes } from './music-power.ts';
import { musicSocialRoutes } from './music-social.ts';
import { musicStudioRoutes } from './music-studio.ts';
import { musicAudioRoutes } from './music-audio.ts';
import { musicSurgeryRoutes } from './music-surgery.ts';
import { musicConnectRoutes } from './music-connect.ts';
import { musicIntelligenceRoutes } from './music-intelligence.ts';
import { musicMobileRoutes } from './music-mobile.ts';
import { musicRemoteRoutes } from './music-remote.ts';
import { musicAlexaRoutes } from './music-alexa.ts';
import { musicRadioRoutes } from './music-radio.ts';
import { musicAutomationRoutes } from './music-automation.ts';
import { musicSpotifyRoutes } from './music-spotify.ts';
import { moviesTvPowerRoutes } from './movies-tv-power.ts';
import { openSubsonicAndScrobbleRoutes } from './opensubsonic.ts';
import { householdNotifyAndAutopilotRoutes } from './household-notify.ts';
import { smartHomeRoutes } from './smart-home.ts';
import { mediaServerRoutes } from './routes-mediaserver.ts';
import type { DockerTransport } from './docker-discovery.ts';
import { systemRoutes } from './routes-system.ts';
import { franchiseRoutes } from './franchises.ts';
import { compatArrRoutes } from './compat-arr.ts';
import { overlayRoutes, type OverlayRenderer } from './overlays.ts';
import { seedingRoutes } from './seeding.ts';
import { optimizerRoutes, type OptimizerRunner } from './media-optimizer.ts';
import { indexerHealthRoutes } from './indexer-health.ts';
import { hookRoutes, type ScriptRunner } from './hooks.ts';
import { qualityPackRoutes } from './quality-packs.ts';
import { queueRescueRoutes } from './queue-rescue.ts';
import { storageIntelRoutes } from './storage-intel.ts';
import { xemRoutes } from './xem.ts';
import { discoveryPersonalRoutes } from './discovery-personal.ts';
import { backlogHunterRoutes } from './backlog-hunter.ts';
import { companion4kRoutes } from './companion-4k.ts';
import { newsletterRoutes } from './newsletter.ts';
import { issueRemediationRoutes } from './issue-remediation.ts';
import { indexerOpsRoutes } from './indexer-ops.ts';
import { integrationHealthRoutes } from './integration-health.ts';
import { ffmpegAvailable, recordLog } from './diagnostics.ts';
import { enqueue, getSetting, metadataCooldownRemainingMs, setSetting } from './jobs.ts';
import {
  aggregator,
  type Aggregator,
  type AggregatorArtwork,
  aggregatorImageUrl,
  type AnimeRelations,
  assembleTitle,
  cachedImage,
  cachedJson,
  imageDir,
  isAggregatorImageUrl,
  type MovieReleaseDates,
} from '@muse/cache';
import { openFields, unsealRecord } from './secrets.ts';
import type { MetadataKeys } from './routes-acquire.ts';
import { canAccessWork, capLabel, scopeFor } from './access.ts';

// Calendar dates (air dates) stay 'YYYY-MM-DD' text end to end. As JS Dates they become local midnight, and their
// UTC form lands on the previous day for anyone east of UTC.
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);
// Secrets inside settings are stored sealed and read back plain.
pg.types.setTypeParser(pg.types.builtins.JSONB, (v) => openFields(JSON.parse(v)));

/** `aggregator`: base URL of MUSE's shared cloud cache, asked before TMDB, OMDb and image hosts. */
/** Less free space than this where converted video is written and health says the disk is low (2 GiB: a few minutes of 4K). */
const LOW_DISK_BYTES = 2 * 2 ** 30;
type DiskState = 'ok' | 'low' | 'unknown';
let disk: { at: number; state: DiskState } = { at: 0, state: 'unknown' };
let readingDisk: Promise<DiskState> | undefined;
/**
 * Free space where converted video is written (the first place a full disk stops playback), for the public health
 * answer: read at most twice a minute and one read at a time, and never waited on for more than two seconds, so a
 * folder on a network share that has stopped answering cannot hold the health check or pile up waiting reads.
 */
function diskState(): Promise<DiskState> {
  if (Date.now() - disk.at < 30_000) return Promise.resolve(disk.state);
  readingDisk ??= statfs(transcodeRoot())
    // Not made yet (nothing has been converted since the start): the disk it will be made on.
    .catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? statfs(tmpdir()) : Promise.reject(e)))
    .then((s): DiskState => (s.bavail * s.bsize < LOW_DISK_BYTES ? 'low' : 'ok'), (): DiskState => 'unknown')
    .then((state) => {
      disk = { at: Date.now(), state };
      readingDisk = undefined;
      return state;
    });
  return Promise.race([readingDisk, new Promise<DiskState>((r) => setTimeout(r, 2000, 'unknown').unref())]);
}

export function buildApp({
  db, tmdb, hasDirectTmdbKey, fetch: fetchImpl, probeFetch, dockerTransport, images = imageDir(), aggregator: aggUrl, aggregatorToken, overlayRenderer, optimizerRunner, subtitleRunner, hookScriptRunner, allowLoopbackSpeakers, alexaFetchCert, localTls, serverCert: givenCert, remoteAccess: remote,
}: {
  db: pg.Pool; tmdb?: Tmdb; hasDirectTmdbKey?: boolean; fetch?: typeof fetch; probeFetch?: typeof fetch; dockerTransport?: DockerTransport; images?: string; aggregator?: string | Aggregator; aggregatorToken?: string;
  overlayRenderer?: OverlayRenderer; optimizerRunner?: OptimizerRunner; subtitleRunner?: SubtitleToolRunner; hookScriptRunner?: ScriptRunner; allowLoopbackSpeakers?: boolean;
  alexaFetchCert?: (url: string) => Promise<string>;
  /** Local HTTPS (local-tls.ts); main.ts makes it when the aggregator is on. */
  localTls?: LocalTls;
  /** The server's own certificate (server-cert.ts); main.ts passes the one it serves. Otherwise read when first needed. */
  serverCert?: ServerCert;
  /** Port mapping and reachability (remote-access.ts); main.ts makes the one that runs in the background. */
  remoteAccess?: RemoteAccess;
}) {
  // /api/v1/… is the stable public API: the same routes as /api/…, which the web app uses and which may move on.
  // A request must arrive whole within an hour, or MUSE_REQUEST_TIMEOUT_MINUTES (a large backup being uploaded is the slow case); Fastify's own
  // default is no limit, which lets a client hold a connection open by sending a body one byte at a time.
  const app = Fastify({ requestTimeout: (Number(process.env.MUSE_REQUEST_TIMEOUT_MINUTES) || 60) * 60_000, rewriteUrl: (req) => (req.url?.startsWith('/api/v1/') ? `/api${req.url.slice(7)}` : req.url!) });

  // A stop waits for answers being sent, and someone part way through a film never finishes theirs: after two seconds
  // what is left is cut, so conversions are stopped and the database closed before whoever asked for the stop gives up.
  app.addHook('preClose', async () => { setTimeout(() => app.server.closeAllConnections(), 2000).unref(); });

  // Every route's own validation schema doubles as the public API description at /api/openapi.json.
  const routes: { method: string | string[]; url: string; schema?: Record<string, unknown> }[] = [];
  app.addHook('onRoute', (r) => { if (r.url.startsWith('/api/')) routes.push({ method: r.method, url: r.url, schema: r.schema as Record<string, unknown> | undefined }); });
  app.get('/api/openapi.json', async () => openApi(routes));

  // Gzip larger JSON/text bodies (a big library's index is tens of MB; JSON shrinks ~8x). Streams (live events) pass through.
  const zip = promisify(gzip);
  app.addHook('onSend', async (req, reply, payload) => {
    if ((typeof payload !== 'string' && !Buffer.isBuffer(payload)) || payload.length < 2048 || reply.getHeader('content-encoding')
      || !/json|text|javascript|xml|svg/.test(String(reply.getHeader('content-type') ?? ''))) return payload;
    reply.header('vary', 'accept-encoding');
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) return payload;
    reply.header('content-encoding', 'gzip').removeHeader('content-length');
    return zip(payload, { level: 5 });
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      const isMusic = /\/v1\/music\/|musicbrainz\.org|listenbrainz\.org|lrclib\.net|coverartarchive\.org/i.test(err.url);
      // Upstream 404 means the title is gone from TMDB/MusicBrainz; 429/403 surface clear actionable feedback.
      if (err.status === 404) return reply.code(404).send({ error: isMusic ? 'Not found in music metadata' : 'Not found on TMDB' });
      if (err.status === 429) {
        if (err.retryAfterSec) reply.header('retry-after', String(Math.ceil(err.retryAfterSec)));
        return reply.code(429).send({
          error: isMusic
            ? 'Music metadata search is temporarily rate limited. Please wait a moment and try again.'
            : 'Metadata search is temporarily rate limited. Please wait a moment and try again, or add your own TMDB API key in Settings → Media.',
        });
      }
      if (err.status === 403) {
        return reply.code(403).send({
          error: isMusic
            ? 'Music metadata access is temporarily blocked. Check System → Aggregator.'
            : 'Metadata service access is temporarily blocked. Check System → Aggregator or add your own TMDB API key in Settings → Media.',
        });
      }
      return reply.code(502).send({
        error: err.status === 503
          ? (isMusic
              ? 'Music metadata service is temporarily unavailable. Try again shortly.'
              : 'Metadata service is temporarily unavailable. Try again shortly or add your own TMDB API key in Settings → Media.')
          : (isMusic ? 'Music metadata request failed' : 'TMDB request failed'),
      });
    }
    const e = err as { statusCode?: number; retryAfterSec?: number; message?: string };
    const status = e.statusCode ?? 500;
    if (status === 429 && e.retryAfterSec) reply.header('retry-after', String(Math.ceil(e.retryAfterSec)));
    if (status >= 500) {
      app.log.error(err);
      const routePath = req.routeOptions?.url || '';
      const prefix = routePath ? `${req.method} ${routePath}: ` : '';
      recordLog('error', 'http', `${prefix}${e.message || 'Internal server error'}`);
    }
    return reply.code(status).send({ error: status >= 500 ? 'Internal error' : (e.message || 'Request failed') });
  });

  const needTmdb = () => {
    if (!tmdb) throw Object.assign(new Error('TMDB key not configured: set TMDB_API_KEY in .env'), { statusCode: 503 });
    return tmdb;
  };

  const agg = typeof aggUrl === 'string' ? aggregator(aggUrl, { token: aggregatorToken, fetch: fetchImpl }) : aggUrl;
  const canDirectTmdb = hasDirectTmdbKey ?? Boolean(tmdb);

  // Public, so it says only whether each thing is there, never versions, paths or sizes. `ok` follows the database
  // alone: the container's health check restarts on it, and a restart mends neither a missing ffmpeg nor a full disk.
  app.get('/api/health', async (_req, reply) => {
    const [dbOk, ffmpeg, disk] = await Promise.all([
      db.query('select 1').then(() => true, () => false),
      ffmpegAvailable(),
      diskState(),
    ]);
    if (!dbOk) return reply.code(503).send({ ok: false, db: false, ffmpeg, disk, error: 'database_unavailable' });
    return { ok: true, db: true, tmdb: Boolean(tmdb), ffmpeg, disk };
  });

  // Someone with a rating cap sees only the films and shows rated within it or limited to chosen libraries sees only what their scope allows (access.ts), here as everywhere.
  app.get('/api/library', async (req) => listLibrary(db, scopeFor(req.user)));
  app.get('/api/library/index', async (req) => libraryIndex(db, scopeFor(req.user)));
  app.post<{ Body: { keys: string[] } }>('/api/library/lookup', {
    schema: { body: { type: 'object', required: ['keys'], additionalProperties: false, properties: { keys: { type: 'array', maxItems: 500, items: { type: 'string', maxLength: 64 } } } } },
  }, async (req) => libraryLookup(db, req.body.keys, scopeFor(req.user)));
  app.get<{ Querystring: { q?: string; limit?: number; shown?: LibraryQuery['shown'] } }>('/api/library/search', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { q: { type: 'string', maxLength: 200 }, limit: { type: 'integer', minimum: 1, maximum: 50 }, shown: { enum: ['home', 'search'] } } } },
  }, async (req) => {
    const items = await librarySearch(db, req.query.q, req.query.limit ?? 8, scopeFor(req.user), req.query.shown);
    return hydratePageArtwork(db, tmdb, items, { agg, hasDirectTmdbKey: canDirectTmdb, inlineBudgetMs: 1200, inlineMax: 12 });
  });
  app.get<{ Querystring: LibraryQuery }>('/api/library/page', {
    schema: { querystring: { type: 'object', required: ['type'], additionalProperties: false, properties: {
      type: { enum: ['movie', 'tv', 'music'] }, kind: { enum: ['artist', 'album', 'track'] }, q: { type: 'string', maxLength: 200 }, status: { enum: ['available', 'wanted', 'skipped'] },
      decade: { type: 'integer', minimum: 1800, maximum: 2200 }, genre: { type: 'string', maxLength: 100 }, tag: { type: 'string', maxLength: 60 }, monitored: { type: 'boolean' },
      targetId: { type: 'string', maxLength: 64 }, rootFolderId: { type: 'string', maxLength: 64 },
      sort: { enum: ['added', 'title', 'year', 'size'] }, dir: { enum: ['asc', 'desc'] },
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 }, shown: { enum: ['home', 'search'] },
    } } },
  }, async (req) => {
    const page = await libraryPage(db, req.query, scopeFor(req.user));
    return { ...page, items: await hydratePageArtwork(db, tmdb, page.items, { agg, hasDirectTmdbKey: canDirectTmdb }) };
  });

  /** Admin: all work IDs matching the active library filter (for Mass Editor "Select all matching"). */
  app.get<{ Querystring: LibraryQuery }>('/api/library/ids', {
    schema: { querystring: { type: 'object', required: ['type'], additionalProperties: false, properties: {
      type: { enum: ['movie', 'tv', 'music'] }, kind: { enum: ['artist', 'album', 'track'] }, q: { type: 'string', maxLength: 200 }, status: { enum: ['available', 'wanted', 'skipped'] },
      decade: { type: 'integer', minimum: 1800, maximum: 2200 }, genre: { type: 'string', maxLength: 100 }, tag: { type: 'string', maxLength: 60 }, monitored: { type: 'boolean' },
      targetId: { type: 'string', maxLength: 64 }, rootFolderId: { type: 'string', maxLength: 64 },
      sort: { enum: ['added', 'title', 'year', 'size'] }, dir: { enum: ['asc', 'desc'] },
      limit: { type: 'integer', minimum: 1, maximum: 5000 },
    } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can list bulk IDs' });
    return libraryMatchingIds(db, req.query, scopeFor(req.user));
  });

  app.post<{ Body: { type: TmdbType; tmdbId: number; monitored?: boolean; search?: boolean } }>(
    '/api/library',
    {
      schema: {
        body: {
          type: 'object',
          required: ['type', 'tmdbId'],
          additionalProperties: false,
          properties: {
            type: { enum: ['movie', 'tv'] },
            tmdbId: { type: 'integer', minimum: 1 },
            monitored: { type: 'boolean' },
            search: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => reply.code(201).send(await addToLibrary(db, needTmdb(), req.body.type, req.body.tmdbId, {
      ...(req.body.monitored !== undefined ? { monitored: req.body.monitored } : {}),
      ...(req.body.search !== undefined ? { search: req.body.search } : {}),
      agg,
    })),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/library/:id',
    { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } },
    // Admins, and members an admin lets remove titles (the `delete` role), for titles they may see.
    async (req, reply) => ((await canAccessWork(db, req.user, req.params.id)) && (await removeFromLibrary(db, req.params.id)) ? reply.code(204).send() : reply.code(404).send({ error: 'Not in library' })),
  );

  releaseDatesHook.lookup = agg ? (tmdbId) => agg.releaseDates(tmdbId, 'US') : undefined;
  const musicFetch = agg ? agg.musicFetch(fetchImpl ?? fetch) : fetchImpl;
  authRoutes(app, { db, fetch: fetchImpl, aggregatorUrl: agg?.url ?? null });
  profileRoutes(app, { db });
  deviceRoutes(app, { db });
  let ownCert: Promise<ServerCert> | undefined;
  // A failure is not kept: the next request tries again.
  const cert = () => (ownCert ??= (givenCert ? Promise.resolve(givenCert) : serverCert(db)).catch((err) => { ownCert = undefined; throw err; }));
  serverCertRoutes(app, { cert });
  deviceSignInRoutes(app, { db, cert });
  clientApiRoutes(app, { db });
  remoteAccessRoutes(app, { remote: remote ?? remoteAccess(db) });
  playbackPreferenceRoutes(app, { db });
  localTlsRoutes(app, { db, tls: localTls });
  libraryRoutes(app, { db });
  migrationRoutes(app, { db, fetch: fetchImpl });
  streamRoutes(app, { db });
  const transcoder = transcodeRoutes(app, { db });
  playbackRoutes(app, { db, transcoder });
  downloadRoutes(app, { db, transcoder });
  clientEventRoutes(app, { db, onKeepAlive: (user, deviceId) => sweepDownloads(db, user, deviceId) });
  coreRoutes(app, { db, tmdb, agg, hasDirectTmdbKey: canDirectTmdb, fetch: fetchImpl });
  mediaServerRoutes(app, { db, fetch: fetchImpl });
  playsRoutes(app, { db, fetch: fetchImpl });
  statsRoutes(app, { db });
  importRoutes(app, { db, fetch: fetchImpl });
  libraryImportRoutes(app, { db, tmdb, agg, fetch: fetchImpl, musicFetch });
  acquireRoutes(app, { db, fetch: fetchImpl });
  wantedRoutes(app, { db, fetch: fetchImpl });
  peopleRoutes(app, { db, tmdb, agg, fetch: fetchImpl, musicFetch });
  // Trakt for each person (sign-in goes through the aggregator), their watchlist kept in step, and lists.
  const t = trakt(db, agg, fetchImpl);
  traktRoutes(app, { db, t });
  watchlistRoutes(app, { db, tmdb, fetch: fetchImpl, t, hasDirectTmdbKey: canDirectTmdb });
  listsRoutes(app, { db, tmdb, agg, fetch: fetchImpl, t, capped: (rows, cap, kindOf, limit) => capped(rows, cap, kindOf, limit) });
  plexSharingRoutes(app, { db, fetch: fetchImpl });
  plexOpsRoutes(app, { db, tmdb, fetch: fetchImpl });
  subtitleRoutes(app, { db, fetch: fetchImpl, agg, runner: subtitleRunner });
  collectionRoutes(app, { db, fetch: fetchImpl });
  nativeCollectionRoutes(app, {
    db, log: app.log,
    // The same titles the list's collection on Plex holds: the list, through the subscription's filters (lists.ts).
    listKeys: async (sub) => (await getList({ db, tmdb, agg, fetch: fetchImpl, t }, sub.userId, sub.listId)).items
      .filter((i) => matchesList(i, sub.options)).map((i) => `${i.media_type}:${i.id}`),
  });
  watchedRoutes(app, { db, fetch: fetchImpl });
  watchStateRoutes(app, { db });
  videoRoutes(app, { db });
  trickplayRoutes(app, { db });
  markerRoutes(app, { db });
  videoSubtitleRoutes(app, { db });
  ratingsRoutes(app, { db, fetch: fetchImpl });
  musicRoutes(app, { db, fetch: musicFetch, agg });
  musicDiscoverRoutes(app, { db, fetch: musicFetch, agg });
  musicListRoutes(app, { db, fetch: musicFetch, agg });
  musicPowerRoutes(app, { db, fetch: musicFetch, agg });
  musicSocialRoutes(app, { db });
  musicStudioRoutes(app, { db, fetch: musicFetch });
  musicAudioRoutes(app, { db });
  musicSurgeryRoutes(app, { db });
  const connect = musicConnectRoutes(app, { db, allowLoopbackSpeakers });
  // Radio Browser is a free public mirror pool; prefer the shared aggregator cache when available,
  // but fall back directly to Radio Browser mirrors if the aggregator route is unimplemented or down.
  const baseRadioFetch = fetchImpl ?? fetch;
  const radioFetch = agg ? agg.musicFetch(baseRadioFetch, { allowDirectFallback: true }) : baseRadioFetch;
  musicRadioRoutes(app, { db, fetch: radioFetch, directFetch: baseRadioFetch, agg, allowLoopbackSpeakers, images });
  musicIntelligenceRoutes(app, { db, fetch: musicFetch, agg });
  musicMobileRoutes(app, { db, aggregatorUrl: agg?.url, cert });
  musicRemoteRoutes(app, { db, fetch: fetchImpl });
  musicAlexaRoutes(app, { db, allowLoopbackSpeakers, fetchCert: alexaFetchCert });
  smartHomeRoutes(app, { db, players: connect.manager, ensurePlayersLoaded: connect.ensureConfigLoaded });
  musicAutomationRoutes(app, { db, agg, fetch: musicFetch });
  musicSpotifyRoutes(app, { db, fetch: fetchImpl, musicFetch, agg });
  openSubsonicAndScrobbleRoutes(app, { db, fetch: fetchImpl });
  moviesTvPowerRoutes(app, { db });
  householdNotifyAndAutopilotRoutes(app, { db, tmdb, fetch: fetchImpl });
  systemRoutes(app, { db, fetch: fetchImpl, probeFetch: probeFetch ?? fetchImpl, dockerTransport, hasTmdb: Boolean(tmdb), hasAggregator: Boolean(agg) });
  franchiseRoutes(app, { db, tmdb });
  compatArrRoutes(app, { db, tmdb, fetch: fetchImpl });
  overlayRoutes(app, { db, fetch: fetchImpl, runner: overlayRenderer });
  seedingRoutes(app, { db, fetch: fetchImpl });
  optimizerRoutes(app, { db, fetch: fetchImpl, runner: optimizerRunner });
  indexerHealthRoutes(app, { db });
  hookRoutes(app, { db, fetch: fetchImpl, scriptRunner: hookScriptRunner });
  qualityPackRoutes(app, { db, agg });
  queueRescueRoutes(app, { db, fetch: fetchImpl });
  storageIntelRoutes(app, { db, fetch: fetchImpl });
  xemRoutes(app, { db, agg, fetch: fetchImpl });
  discoveryPersonalRoutes(app, { db, tmdb });
  backlogHunterRoutes(app, { db });
  companion4kRoutes(app, { db, fetch: fetchImpl });
  newsletterRoutes(app, { db, fetch: fetchImpl });
  issueRemediationRoutes(app, { db, fetch: fetchImpl, agg, optimizerRunner });
  indexerOpsRoutes(app, { db, fetch: fetchImpl });
  integrationHealthRoutes(app, { db, fetch: fetchImpl });
  attentionActions['media-sync'] = async (d) => void (await enqueue(d, 'media-sync', {}, { dedupeKey: 'media-sync' }));
  attentionActions['media-import'] = async (d) => { await enqueue(d, 'media-sync', { importMissing: true }, { dedupeKey: 'media-import' }); return 'Adding them to the library as not wanted. They show up as MUSE reads each one.'; };

  // A title page's whole record: assembled by the aggregator from every provider, or here from the keys this install has.
  // Always serves locally stored data (api_cache or source_record) or zero-quota aggregator cache when TMDB is unavailable/cooling down.
  const localSourceRecord = async (kind: 'movie' | 'tv', id: number) =>
    (await db.query<{ payload: Record<string, unknown> }>(
      `select payload from source_record where provider = 'tmdb' and namespace = $1 and value = $2`,
      [kind, String(id)],
    ).catch(() => ({ rows: [] as { payload: Record<string, unknown> }[] }))).rows[0]?.payload;

  const titleRecord = async (kind: 'movie' | 'tv', id: number, query: Record<string, string> = {}) => {
    const qs = new URLSearchParams(query).toString();
    const tmdbCoolingDown = metadataCooldownRemainingMs(db) > 0 && !canDirectTmdb;
    if (tmdbCoolingDown) {
      // Check api_cache first (full assembled title); if absent, serve saved source_record directly WITHOUT
      // writing a slim summary into api_cache under the permanent `title:` key.
      const cacheKey = `title:/${kind}/${id}?${new URLSearchParams(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)))}`;
      const { rows: [hit] } = await db.query<{ body: Record<string, unknown> }>(
        `select body from api_cache where key = $1`,
        [cacheKey],
      ).catch(() => ({ rows: [] as { body: Record<string, unknown> }[] }));
      if (hit?.body) return hit.body;
      const saved = await localSourceRecord(kind, id);
      if (saved) return saved;
      if (agg) {
        const cached = await agg.titlesBatch<Record<string, unknown>>([{ kind, id }], { cacheOnly: true }).catch(() => undefined);
        const batchHit = cached?.items?.[`${kind}:${id}`];
        if (batchHit && typeof batchHit.id === 'number') return batchHit;
      }
    }
    try {
      const record = await cachedJson<Record<string, unknown>>(db, `/${kind}/${id}`, query, () => viaAggregator(`/v1/title/${kind}/${id}${qs ? `?${qs}` : ''}`, async () => {
        const ownKeys = unsealRecord(await getSetting<MetadataKeys>(db, 'metadataKeys'));
        const omdbKey = ownKeys.omdb ?? process.env.OMDB_API_KEY;
        const tvdbKey = ownKeys.tvdb ?? process.env.TVDB_API_KEY;
        const tvdb = tvdbKey ? new Tvdb({ apiKey: tvdbKey, fetch: fetchImpl }) : undefined;
        return assembleTitle(db, kind, id, query, { tmdb: needTmdb(), tvdb, omdbKey, fetch: fetchImpl });
      }), 'title', { preferStale: tmdbCoolingDown });
      if (record && typeof record.id === 'number') {
        void db.query(
          `insert into source_record (provider, namespace, value, payload)
           select 'tmdb', $1, $2, $3::jsonb
           where exists (select 1 from external_id where provider = 'tmdb' and namespace = $1 and value = $2 and work_id is not null)
           on conflict (provider, namespace, value) do update set payload = excluded.payload, fetched_at = now()
           where source_record.payload->'muse' is null or excluded.payload->'muse' is not null`,
          [kind, String(record.id), JSON.stringify(record)],
        ).catch(() => undefined);
      }
      return record;
    } catch (err) {
      const status = (err as { statusCode?: number; status?: number }).statusCode ?? (err as { status?: number }).status;
      if (status !== 404) {
        const saved = await localSourceRecord(kind, id);
        if (saved) return saved;
        if (agg) {
          const cached = await agg.titlesBatch<Record<string, unknown>>([{ kind, id }], { cacheOnly: true }).catch(() => undefined);
          const hit = cached?.items?.[`${kind}:${id}`];
          if (hit && typeof hit.id === 'number') return hit;
        }
      }
      throw err;
    }
  };

  // Someone with a rating cap (a kid's Plex Home profile, or set by an admin) sees only titles rated within it; one
  // with no US rating (or "NR") is left out too. One cached title lookup per result, 20 at a time; with `limit`, it stops
  // once that many are kept (a long list's shelf needn't read every title).
  const capped = async <T extends { id: number }>(rows: T[], cap: string, kindOf: (r: T) => string | undefined, limit = Infinity) => {
    const out: T[] = [];
    for (let i = 0; i < rows.length && out.length < limit; i += 20) {
      const batch = rows.slice(i, i + 20);
      const keep = await Promise.all(batch.map(async (r) => {
        const kind = kindOf(r);
        if (kind !== 'movie' && kind !== 'tv') return true; // people
        return withinCap(certification(await titleRecord(kind, r.id).catch(() => ({}))), cap);
      }));
      out.push(...batch.filter((_, j) => keep[j]));
    }
    return out.slice(0, limit);
  };

  // Discovery data: the local cache first, then the shared aggregator, then TMDB itself (if this install has a key).
  const viaAggregator = async <T>(path: string, direct: () => Promise<T>, aggOpts?: { headers?: Record<string, string> }): Promise<T> => {
    if (agg) {
      try {
        return await agg.json<T>(path, undefined, aggOpts);
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404) throw err;
        // Without a user-supplied direct TMDB key, never bypass the aggregator to call TMDB/TVMaze/Wikidata/OMDb directly.
        if (!canDirectTmdb) throw err;
      }
    }
    return direct();
  };

  app.get<{ Params: { '*': string }; Querystring: Record<string, string> }>('/api/tmdb/*', async (req, reply) => {
    let path = req.params['*'];
    if (!/^[a-z0-9_/-]+$/i.test(path) || path.includes('..')) return reply.code(400).send({ error: 'Bad path' });
    const cap = req.user?.ratingCap;
    // Under a cap, the popular and upcoming rows ask TMDB for titles rated up to it (else most would be filtered away).
    const top = cap ? capTop(cap) : undefined;
    const rated = { movie: top?.movie, tv: top?.tv }[path.split('/')[0]!];
    if (rated && /^(movie\/(popular|upcoming)|tv\/popular)$/.test(path)) {
      Object.assign(req.query, { certification_country: 'US', 'certification.lte': rated, sort_by: 'popularity.desc' },
        path === 'movie/upcoming' ? { 'primary_release_date.gte': new Date().toISOString().slice(0, 10) } : {});
      path = `discover/${path.split('/')[0]}`;
    }
    const qs = new URLSearchParams(req.query).toString();
    type Row = { id: number; media_type?: string };
    const isInteractiveSearch = path.startsWith('search/');
    const tmdbCoolingDown = metadataCooldownRemainingMs(db) > 0 && !canDirectTmdb;
    const directTitleMatch = /^(movie|tv)\/(\d+)$/.exec(path);
    let data: { results?: Row[]; combined_credits?: { cast?: Row[]; crew?: Row[] } } | undefined;
    if (tmdbCoolingDown && directTitleMatch) {
      const cacheKey = `tmdb:/${path}?${new URLSearchParams(Object.entries(req.query).sort(([a], [b]) => a.localeCompare(b)))}`;
      const { rows: [hit] } = await db.query<{ body: { results?: Row[]; combined_credits?: { cast?: Row[]; crew?: Row[] } } }>(
        `select body from api_cache where key = $1`,
        [cacheKey],
      ).catch(() => ({ rows: [] as { body: { results?: Row[]; combined_credits?: { cast?: Row[]; crew?: Row[] } } }[] }));
      if (hit?.body) {
        data = hit.body;
      } else {
        const saved = await localSourceRecord(directTitleMatch[1] as 'movie' | 'tv', Number(directTitleMatch[2]));
        if (saved) data = saved as { results?: Row[]; combined_credits?: { cast?: Row[]; crew?: Row[] } };
      }
    }
    if (!data) {
      try {
        data = await cachedJson<{ results?: Row[]; combined_credits?: { cast?: Row[]; crew?: Row[] } }>(
          db,
          `/${path}`,
          req.query,
          () => viaAggregator(
            `/v1/tmdb/${path}${qs ? `?${qs}` : ''}`,
            () => needTmdb().get(`/${path}`, req.query, isInteractiveSearch ? { headers: { 'x-muse-purpose': 'interactive' }, attempts: 1 } : undefined),
            isInteractiveSearch ? { headers: { 'x-muse-purpose': 'interactive' } } : undefined,
          ),
          'tmdb',
          { preferStale: tmdbCoolingDown },
        );
      } catch (err) {
        const status = (err as { statusCode?: number; status?: number }).statusCode ?? (err as { status?: number }).status;
        if (status !== 404 && directTitleMatch) {
          const saved = await localSourceRecord(directTitleMatch[1] as 'movie' | 'tv', Number(directTitleMatch[2]));
          if (saved) data = saved as { results?: Row[]; combined_credits?: { cast?: Row[]; crew?: Row[] } };
          else throw err;
        } else {
          throw err;
        }
      }
    }
    if (!cap) return data;
    // A single title (and its videos, images, seasons) gets the same check as /api/title: lists are filtered below.
    const single = /^(movie|tv)\/(\d+)(\/|$)/.exec(path);
    if (single && !withinCap(certification(await titleRecord(single[1] as 'movie' | 'tv', Number(single[2])).catch(() => ({}))), cap)) {
      return reply.code(403).send({ error: `This is outside your limit of ${capLabel(cap)}` });
    }
    // A person's page keeps the person, but only their titles within the cap.
    const cc = data?.combined_credits;
    if (cc) return { ...data, combined_credits: { ...cc, cast: await capped(cc.cast ?? [], cap, (r) => r.media_type), crew: await capped(cc.crew ?? [], cap, (r) => r.media_type) } };
    if (!Array.isArray(data?.results)) return data;
    const fallback = /(^|\/)person(\/|$)/.test(path) ? 'person' : /(^|\/)tv(\/|$)/.test(path) ? 'tv' : 'movie';
    return { ...data, results: await capped(data.results, cap, (r) => r.media_type ?? fallback) };
  });

  // What's popular across MUSE installs this week, from the aggregator (only it can count installs). Nothing without one.
  app.get<{ Querystring: { kind: 'movie' | 'tv' } }>('/api/popular', {
    schema: { querystring: { type: 'object', required: ['kind'], properties: { kind: { enum: ['movie', 'tv'] } } } },
  }, async (req) => {
    if (!agg) return { titles: [] };
    const data = await agg.json<{ titles: { id: number }[] }>(`/v1/popular?kind=${req.query.kind}&days=7&limit=20`).catch(() => ({ titles: [] }));
    return req.user?.ratingCap ? { titles: await capped(data.titles, req.user.ratingCap, () => req.query.kind) } : data;
  });

  // A title page (refused above the viewer's rating cap).
  app.get<{ Params: { kind: 'movie' | 'tv'; id: number }; Querystring: { language?: string; include_video_language?: string } }>('/api/title/:kind/:id', {
    schema: {
      params: { type: 'object', properties: { kind: { enum: ['movie', 'tv'] }, id: { type: 'integer', minimum: 1 } } },
      querystring: { type: 'object', additionalProperties: false, properties: { language: { type: 'string', pattern: '^[a-zA-Z-]{2,10}$' }, include_video_language: { type: 'string', pattern: '^[a-z,]{0,30}$' } } },
    },
  }, async (req, reply) => {
    const { kind, id } = req.params;
    const query = Object.fromEntries(Object.entries(req.query).filter(([, v]) => v)) as Record<string, string>;
    const t = await titleRecord(kind, id, query);
    const cert = certification(t);
    const cap = req.user?.ratingCap;
    if (cap && !withinCap(cert, cap)) return reply.code(403).send({ error: cert && cert !== 'NR' ? `This is rated ${cert}, above your limit of ${capLabel(cap)}` : `This has no age rating, so it’s outside your limit of ${capLabel(cap)}` });
    if (!cap) return t;
    // "More like this" too: a copy with only what's within the cap (the cached record stays whole).
    const more = async (k: 'recommendations' | 'similar') => {
      const v = t[k] as { results?: { id: number; media_type?: string }[] } | undefined;
      return v?.results ? { [k]: { ...v, results: await capped(v.results, cap, (r) => r.media_type ?? kind) } } : {};
    };
    return { ...t, ...(await more('recommendations')), ...(await more('similar')) };
  });


  // Anime ID crosswalk (AniDB ↔ TVDB ↔ TMDB ↔ MAL ↔ AniList ↔ Kitsu ↔ IMDb) from the shared aggregator.
  app.get<{ Params: { provider: string; id: string } }>('/api/anime/map/:provider/:id', {
    schema: {
      params: {
        type: 'object',
        properties: {
          provider: { enum: ['anidb', 'tvdb', 'tmdb', 'mal', 'anilist', 'kitsu', 'imdb'] },
          id: { type: 'string', pattern: '^(tt\\d+|\\d{1,10})$' },
        },
      },
    },
  }, async (req) => {
    if (!agg) return { provider: req.params.provider, id: req.params.id, matches: [] };
    const data = await agg.animeMap(req.params.provider, req.params.id).catch(() => undefined);
    return { provider: req.params.provider, id: req.params.id, matches: data?.matches ?? [] };
  });

  // Transparent ClearLogos, Fanart.tv backdrops/banners, and HD artist portraits from the shared aggregator.
  app.get<{ Params: { kind: 'movie' | 'tv' | 'artist' | 'album'; id: string }; Querystring: { tmdb?: number } }>('/api/artwork/:kind/:id', {
    schema: {
      params: {
        type: 'object',
        properties: {
          kind: { enum: ['movie', 'tv', 'artist', 'album'] },
          id: { type: 'string', minLength: 1, maxLength: 64, pattern: '^([0-9a-fA-F-]+|ms_[a-z]{1,2}_[0-9A-Za-z]{26})$' },
        },
      },
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { tmdb: { type: 'integer', minimum: 1 } },
      },
    },
  }, async (req) => {
    const { kind, id } = req.params;
    const tmdb = req.query.tmdb;
    const empty: AggregatorArtwork = { kind, id, source: 'none', clearLogo: null, clearArt: null, banner: null, thumb: null, backdrop: null, discArt: null, posters: [] };
    if (!agg) return empty;
    const hit = await cachedJson<AggregatorArtwork>(
      db,
      `/artwork/${kind}/${id}`,
      tmdb ? { tmdb: String(tmdb) } : {},
      async () => {
        const res = await agg.artwork(kind, id, tmdb);
        if (!res) throw new Error('Artwork unavailable');
        return res;
      },
      'artwork',
    ).catch(() => null);
    return hit ?? empty;
  });

  // AniList franchise & watch-order timeline, annotated with TMDB links and local library ownership.
  app.get<{ Params: { provider: string; id: string } }>('/api/anime/relations/:provider/:id', {
    schema: {
      params: {
        type: 'object',
        properties: {
          provider: { enum: ['anidb', 'tvdb', 'tmdb', 'mal', 'anilist', 'kitsu', 'imdb'] },
          id: { type: 'string', pattern: '^(tt\\d+|\\d{1,10})$' },
        },
      },
    },
  }, async (req) => {
    if (!agg) return { found: false as const };
    const rel = await cachedJson<AnimeRelations>(
      db,
      `/anime/relations/${req.params.provider}/${req.params.id}`,
      {},
      async () => {
        const res = await agg.animeRelations(req.params.provider, req.params.id);
        if (!res) throw new Error('Anime relations unavailable');
        return res;
      },
      'anime',
    ).catch(() => null);
    if (!rel) return { found: false as const };

    // Resolve TMDB IDs (via in-memory crosswalk on the aggregator) and local library status in parallel.
    const entries = (rel.watchOrder ?? []).slice(0, 20);
    const mapped = await Promise.all(entries.map(async (e) => {
      const m = await agg.animeMap('anilist', String(e.anilistId)).catch(() => undefined);
      const first = m?.matches?.[0] as { tmdb?: number | null; type?: string | null } | undefined;
      const tmdbId = typeof first?.tmdb === 'number' && first.tmdb > 0 ? first.tmdb : null;
      const mediaType: 'movie' | 'tv' = (first?.type === 'MOVIE' || e.format === 'MOVIE') ? 'movie' : 'tv';
      return { ...e, tmdbId, mediaType };
    }));

    const tmdbIds = [...new Set(mapped.map((e) => e.tmdbId).filter((v): v is number => v !== null).map(String))];
    const ownedByTmdb = new Map<string, { workId: string; status: 'available' | 'wanted' | 'skipped' }>();
    if (tmdbIds.length) {
      const { rows } = await db.query<{ namespace: string; value: string; id: string; monitored: boolean; has_files: boolean }>(
        `select e.namespace, e.value, w.id, w.monitored, exists (select 1 from file f where f.work_id = w.id) as has_files
         from external_id e join work w on w.id = e.work_id
         where e.provider = 'tmdb' and e.namespace in ('movie', 'tv') and e.value = any ($1::text[]) and w.added_at is not null and w.status = 'active'`,
        [tmdbIds],
      );
      for (const r of rows) {
        ownedByTmdb.set(`${r.namespace}:${r.value}`, {
          workId: r.id,
          status: r.has_files ? 'available' : r.monitored ? 'wanted' : 'skipped',
        });
      }
    }

    return {
      found: true as const,
      ...rel,
      watchOrder: mapped.map((e) => {
        const hit = e.tmdbId ? (ownedByTmdb.get(`${e.mediaType}:${e.tmdbId}`) ?? ownedByTmdb.get(`tv:${e.tmdbId}`) ?? ownedByTmdb.get(`movie:${e.tmdbId}`)) : undefined;
        return {
          ...e,
          inLibrary: Boolean(hit),
          workId: hit?.workId ?? null,
          libraryStatus: hit?.status ?? ('none' as const),
        };
      }),
    };
  });

  // Exact Theatrical, Digital, and Physical (Blu-ray) street dates + streaming providers for a movie.
  app.get<{ Params: { tmdbId: number }; Querystring: { region?: string } }>('/api/releases/dates/:tmdbId', {
    schema: {
      params: { type: 'object', properties: { tmdbId: { type: 'integer', minimum: 1 } } },
      querystring: { type: 'object', additionalProperties: false, properties: { region: { type: 'string', pattern: '^[A-Za-z]{2}$' } } },
    },
  }, async (req) => {
    const tmdbId = req.params.tmdbId;
    const region = (req.query.region ?? 'US').toUpperCase();
    const empty: MovieReleaseDates = {
      tmdbId, region, premiere: null, theatrical: null, digital: null, physical: null, tv: null,
      bestAvailableDate: null, releasedDigitally: false, certification: null, streamingProviders: [],
    };
    if (!agg) return empty;
    const hit = await cachedJson<MovieReleaseDates>(
      db,
      `/releases/dates/${tmdbId}`,
      { region },
      async () => {
        const res = await agg.releaseDates(tmdbId, region);
        if (!res) throw new Error('Release dates unavailable');
        return res;
      },
      'releases',
    ).catch(() => null);
    return hit ?? empty;
  });

  // 1-call batch hydration for movie/TV titles or music artists/albums through the aggregator.
  app.post<{ Body: { kind: 'titles' | 'music'; items: Record<string, unknown>[]; cacheOnly?: boolean; language?: string } }>('/api/aggregator/batch', {
    schema: {
      body: {
        type: 'object',
        required: ['kind', 'items'],
        additionalProperties: false,
        properties: {
          kind: { enum: ['titles', 'music'] },
          items: { type: 'array', maxItems: 50, items: { type: 'object' } },
          cacheOnly: { type: 'boolean' },
          language: { type: 'string', pattern: '^[a-zA-Z-]{2,10}$' },
        },
      },
    },
  }, async (req) => {
    if (!agg || !req.body.items.length) return { requested: req.body.items.length, items: {} };
    if (req.body.kind === 'titles') {
      const valid = req.body.items
        .filter((i): i is { kind: 'movie' | 'tv'; id: number } => (i.kind === 'movie' || i.kind === 'tv') && typeof i.id === 'number' && Number.isInteger(i.id) && i.id > 0);
      if (!valid.length) return { requested: 0, hydrated: 0, cacheHits: 0, items: {} };
      return (await agg.titlesBatch(valid, { cacheOnly: req.body.cacheOnly, language: req.body.language }).catch(() => undefined))
        ?? { requested: valid.length, hydrated: 0, cacheHits: 0, items: {} };
    }
    const valid = req.body.items
      .filter((i): i is { kind: 'artist' | 'album'; mbid: string } => (i.kind === 'artist' || i.kind === 'album') && typeof i.mbid === 'string' && /^[0-9a-f-]{36}$/i.test(i.mbid));
    if (!valid.length) return { requested: 0, items: {} };
    return (await agg.musicBatch(valid).catch(() => undefined)) ?? { requested: valid.length, items: {} };
  });

  // Admin: cloud metadata cache (aggregator) operational telemetry, live upstream quotas & on-demand refresh.
  const aggAdminToken = async () => process.env.MUSE_AGGREGATOR_ADMIN_TOKEN || (await getSetting<string>(db, 'aggregator.adminToken')) || undefined;
  let directImagesMemo: { value: boolean; expiresAt: number } | null = null;
  const directImagesEnabled = async (): Promise<boolean> => {
    if (!agg) return false;
    if (directImagesMemo && Date.now() < directImagesMemo.expiresAt) return directImagesMemo.value;
    const saved = await getSetting<boolean>(db, 'cache.directImages');
    const value = saved ?? (process.env.MUSE_DIRECT_IMAGES === '1');
    directImagesMemo = { value, expiresAt: Date.now() + 15_000 };
    return value;
  };
  app.get('/api/system/aggregator', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view aggregator stats' });
    if (!agg) return { enabled: false, configured: false, directImages: false, aggregatorUrl: null };
    const [tok, quotas, directImages] = await Promise.all([aggAdminToken(), agg.quotas().catch(() => undefined), directImagesEnabled()]);
    const base = { enabled: true, directImages, aggregatorUrl: agg.url };
    if (!tok) return { ...base, configured: false, ...(quotas ? { quotas } : {}) };
    try {
      const stats = await agg.adminStats(tok);
      return { ...base, configured: true, ...(quotas ? { quotas } : {}), stats };
    } catch (err) {
      if (quotas) return { ...base, configured: false, quotas, statsError: (err as Error).message };
      return reply.code((err as { statusCode?: number }).statusCode ?? 502).send({ error: (err as Error).message });
    }
  });

  app.put<{ Body: { directImages: boolean } }>('/api/system/aggregator/settings', {
    schema: { body: { type: 'object', required: ['directImages'], additionalProperties: false, properties: { directImages: { type: 'boolean' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can change cache delivery settings' });
    if (!agg) return reply.code(400).send({ error: 'The shared metadata cache is off' });
    await setSetting(db, 'cache.directImages', req.body.directImages);
    directImagesMemo = { value: req.body.directImages, expiresAt: Date.now() + 15_000 };
    return { ok: true, directImages: req.body.directImages, aggregatorUrl: agg.url };
  });

  app.post<{ Body?: { target?: 'all' | 'music' | 'lists' | 'anime' | 'imdb' | 'packs' | 'hygiene' | 'r2' | 'art' | 'evict' | 'digest' } }>('/api/system/aggregator/refresh', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { target: { enum: ['all', 'music', 'lists', 'anime', 'imdb', 'packs', 'hygiene', 'r2', 'art', 'evict', 'digest'] } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can refresh the aggregator' });
    if (!agg) return reply.code(400).send({ error: 'The shared metadata cache is off' });
    const tok = await aggAdminToken();
    if (!tok) return reply.code(400).send({ error: 'Set MUSE_AGGREGATOR_ADMIN_TOKEN to run aggregator admin actions' });
    try {
      return await agg.adminRefresh(tok, req.body?.target ?? 'all');
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 502).send({ error: (err as Error).message });
    }
  });

  app.get('/api/system/aggregator/installs', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view aggregator installs' });
    if (!agg) return { flagged: [], revoked: [] };
    const tok = await aggAdminToken();
    if (!tok) return reply.code(400).send({ error: 'Set MUSE_AGGREGATOR_ADMIN_TOKEN to manage aggregator installs' });
    try {
      return await agg.adminInstalls(tok);
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 502).send({ error: (err as Error).message });
    }
  });

  app.post<{ Params: { id: string } }>('/api/system/aggregator/installs/:id/unflag', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can unflag installs' });
    if (!agg) return reply.code(400).send({ error: 'The shared metadata cache is off' });
    const tok = await aggAdminToken();
    if (!tok) return reply.code(400).send({ error: 'Set MUSE_AGGREGATOR_ADMIN_TOKEN to manage aggregator installs' });
    try {
      return await agg.adminUnflagInstall(tok, req.params.id);
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 502).send({ error: (err as Error).message });
    }
  });

  app.post<{ Params: { id: string }; Body?: { reason?: string } }>('/api/system/aggregator/installs/:id/revoke', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can revoke installs' });
    if (!agg) return reply.code(400).send({ error: 'The shared metadata cache is off' });
    const tok = await aggAdminToken();
    if (!tok) return reply.code(400).send({ error: 'Set MUSE_AGGREGATOR_ADMIN_TOKEN to manage aggregator installs' });
    try {
      return await agg.adminRevokeInstall(tok, req.params.id, req.body?.reason);
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 502).send({ error: (err as Error).message });
    }
  });

  app.post<{ Querystring: { dryRun?: string } }>('/api/system/aggregator/digest', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can send aggregator digests' });
    if (!agg) return reply.code(400).send({ error: 'The shared metadata cache is off' });
    const tok = await aggAdminToken();
    if (!tok) return reply.code(400).send({ error: 'Set MUSE_AGGREGATOR_ADMIN_TOKEN to send aggregator digests' });
    try {
      const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
      return await agg.adminDigest(tok, dryRun);
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 502).send({ error: (err as Error).message });
    }
  });

  // Posters, backdrops and photos: downloaded once (through the aggregator when there is one), then served from disk —
  // or redirected straight to the aggregator / R2 edge CDN when direct edge image delivery is enabled.
  const imageFetch = agg?.imageFetch ?? fetchImpl ?? fetch;
  app.get<{ Querystring: { u: string; fallback?: string; w?: number; proxy?: '0' | '1' } }>(
    '/api/img',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['u'],
          properties: {
            u: { type: 'string', maxLength: 500 },
            fallback: { type: 'string', maxLength: 500 },
            w: { type: 'integer', minimum: 64, maximum: 1200 },
            proxy: { enum: ['0', '1'] },
          },
        },
      },
    },
    async (req, reply) => {
      if (agg && req.query.proxy !== '1' && !req.query.fallback && isAggregatorImageUrl(req.query.u) && await directImagesEnabled()) {
        return reply
          .code(302)
          .header('location', aggregatorImageUrl(agg.url, req.query.u, req.query.w))
          .header('cache-control', 'public, max-age=3600')
          .send();
      }
      // Plex avatars come straight from plex.tv (the aggregator only fetches artwork).
      const img = await cachedImage(
        images,
        req.query.u,
        req.query.u.startsWith('https://plex.tv/') ? fetchImpl ?? fetch : imageFetch,
        { fallbackUrl: req.query.fallback, width: req.query.w },
      );
      if (img.status !== 200) return reply.code(img.status).header('cache-control', img.status === 404 ? 'public, max-age=86400' : 'no-store').send();
      return reply.type(img.type).header('cache-control', 'public, max-age=31536000, immutable').send(img.body);
    },
  );

  return app;
}

type RouteInfo = { method: string | string[]; url: string; schema?: Record<string, unknown> };

/** OpenAPI 3.1 from the registered routes. JSON Schema validation rules map across as they are. */
export function openApi(routes: RouteInfo[]) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of routes) {
    if (r.url === '/api/openapi.json') continue;
    const path = r.url.replace(/:(\w+)/g, '{$1}');
    const s = r.schema ?? {};
    const params = (where: 'path' | 'query', schema: unknown) => {
      const props = (schema as { properties?: Record<string, unknown>; required?: string[] } | undefined);
      return Object.entries(props?.properties ?? {}).map(([name, sch]) => ({ name, in: where, required: where === 'path' || Boolean(props?.required?.includes(name)), schema: sch }));
    };
    const pathParams = [...r.url.matchAll(/:(\w+)/g)].map((m) => m[1]!);
    const declared = params('path', s.params);
    const isHardwareStream = path === '/api/music/players/stream/{token}';
    const op = {
      tags: [path.split('/')[2]],
      ...(isHardwareStream
        ? {
            description: 'Capability-authenticated audio stream for hardware speakers (Sonos, Google Cast, DLNA, Jukebox). Authenticated solely by the revocable stream token in the path; no session cookie or X-Api-Key is required.',
            security: [],
          }
        : {}),
      parameters: [
        ...declared,
        ...pathParams.filter((p) => !declared.some((d) => d.name === p)).map((name) => ({
          name,
          in: 'path',
          required: true,
          ...(isHardwareStream && name === 'token'
            ? { description: 'Revocable capability token (optionally suffixed with .ext) minted by Muse for the active hardware playback session.' }
            : {}),
          schema: { type: 'string' },
        })),
        ...params('query', s.querystring),
      ],
      ...(s.body ? { requestBody: { required: true, content: { 'application/json': { schema: s.body } } } } : {}),
      responses: { default: { description: 'JSON; errors are { "error": "plain-language message" }' } },
    };
    for (const m of [r.method].flat()) {
      if (m === 'HEAD' || m === 'OPTIONS') continue;
      (paths[path] ??= {})[m.toLowerCase()] = op;
    }
  }
  return {
    openapi: '3.1.0',
    info: { title: 'MUSE API', version: '1', description: 'Everything the MUSE web app does goes through this API. For scripts and integrations, call it under /api/v1/ (for example /api/v1/library/page): those paths stay stable while /api/ follows the newest version. Authenticate with a session cookie or an X-Api-Key header (make a key under Settings → Your account).' },
    components: { securitySchemes: { apiKey: { type: 'apiKey', in: 'header', name: 'X-Api-Key' } } },
    security: [{ apiKey: [] }],
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => a.localeCompare(b))),
  };
}
