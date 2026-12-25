import { randomBytes } from 'node:crypto';
import { markLiveFetch } from '@muse/acquire';
import { Tmdb } from '@muse/metadata';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { buildApp } from './app.ts';
import { acceptTlsOnSamePort, localTls } from './local-tls.ts';
import { serverCert } from './server-cert.ts';
import { remoteAccess } from './remote-access.ts';
import { startImportQueueWorker } from './import-queue.ts';
import { startWorker } from './jobs.ts';
import { migrate } from './migrate.ts';
import { watchRoots, type RootFolder } from './scanner.ts';
import { coreHandlers } from './worker.ts';
import { serveWeb } from './web.ts';
import { refreshHook } from './acquire.ts';
import { loadAttributePack } from './changes.ts';
import { getSetting, setSetting } from './jobs.ts';
import type { MetadataKeys } from './routes-acquire.ts';
import { queueRefresh } from './routes-mediaserver.ts';
import { startActivity } from './plays.ts';
import { plexClientId, sealStoredTokens } from './identity.ts';
import { unsealRecord } from './secrets.ts';
import { aggregator, PROVIDER_RATES, throttle } from '@muse/cache';
import { resolveServerAsset } from './paths.ts';

// "Today" (what has aired, what's on the calendar) is the day where MUSE runs, not in the database's time zone.
// Set TZ in containers, e.g. TZ=America/Chicago.
// Disable per-gather parallel workers by default so Postgres never exhausts the 64 MB /dev/shm default in
// Docker/Unraid containers ("could not resize shared memory segment ... No space left on device").
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const parsedParallel = process.env.MUSE_PG_PARALLEL_WORKERS !== undefined ? Number(process.env.MUSE_PG_PARALLEL_WORKERS) : 0;
const parallelWorkers = Number.isInteger(parsedParallel) && parsedParallel >= 0 && parsedParallel <= 16 ? parsedParallel : 0;
const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  options: `-c TimeZone=${timeZone} -c max_parallel_workers_per_gather=${parallelWorkers}`,
});
const client = await db.connect();
try {
  await migrate(client);
} finally {
  client.release();
}

await sealStoredTokens(db); // tokens saved before encryption
await plexClientId(db); // plex.tv wants it on every call: this makes it the default
await loadAttributePack(db);

// Keys set in Settings → Media (an owner's own) win over the ones MUSE ships with.
// TVDB and OMDb overrides are read dynamically from settings (falling back to env vars), so env vars stay intact.
const own = unsealRecord(await getSetting<MetadataKeys>(db, 'metadataKeys'));
const key = own.tmdb || process.env.TMDB_API_KEY || undefined; // an empty TMDB_API_KEY= (as in .env.example) means none
// MUSE's shared cloud cache, asked before TMDB, OMDb, music providers and image hosts. MUSE_AGGREGATOR_URL=off talks to the providers directly.
const aggUrl = process.env.MUSE_AGGREGATOR_URL ?? 'https://api.ajtaylor.net';
const paced = throttle(fetch, PROVIDER_RATES);
// Each install registers once for its own token (kept in settings) so the aggregator can limit it on its own.
const agg = aggUrl === 'off' ? undefined : aggregator(aggUrl, {
  token: process.env.MUSE_AGGREGATOR_TOKEN,
  store: { get: () => getSetting<string>(db, 'aggregator.token'), set: (t) => setSetting(db, 'aggregator.token', t) },
  fallbackFetch: paced,
});
// The aggregator also publishes the change stream (edits, merged IDs, deletions): every install follows it unless
// FEED_URL points somewhere else.
if (agg && !process.env.FEED_URL) process.env.FEED_URL = `${aggUrl.replace(/\/+$/, '')}/v1`;
// Every TMDB and music read (title/artist/album pages, charts, adding to the library, refreshes, matching scanned files)
// goes to the aggregator first; providers themselves only when it's away, paced because licences ask us not to hammer APIs.
// With the aggregator, MUSE works without a TMDB key of its own.
const hasDirectTmdbKey = Boolean(key);
const tmdb = key || agg ? new Tmdb({ apiKey: key ?? 'none', fetch: agg ? agg.tmdbFetch(paced, { hasDirectKey: hasDirectTmdbKey }) : paced }) : undefined;
// Demo only (docs/DEMO.md): plex.tv calls go to the stand-in in scripts/preview/fakes.ts; other outbound calls stay paced.
const plexTv = process.env.MUSE_PLEX_TV_URL;
const outbound: typeof fetch = markLiveFetch(
  plexTv
    ? (((input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.startsWith('https://plex.tv/')) return fetch(url.replace(/^https:\/\/plex\.tv(?=\/)/, plexTv), init);
        return paced(input, init);
      }) as typeof fetch)
    : paced,
);
// Local HTTPS on the LAN (<id>.lan.muse360.tv, certificates through the aggregator). MUSE_LOCAL_HTTPS=off turns it off.
const lanTls = agg && process.env.MUSE_LOCAL_HTTPS !== 'off' ? localTls(db, agg) : undefined;
const ownCert = await serverCert(db);
const port = Number(process.env.PORT ?? 4000);
const host = process.env.HOST ?? '127.0.0.1';
// Reaching Muse from outside the home: the router's port is kept open (once the owner turns that on) and the address
// sent to Muse's cloud (once the owner turns that on). The server's id is the one apps learn when they pair.
const reach = remoteAccess(db, {
  agg, port, host, background: true,
  serverId: async () => {
    const saved = (await getSetting<string>(db, 'music.mobile.serverId'))?.trim();
    if (saved) return saved;
    const fresh = `muse-srv-${randomBytes(8).toString('hex')}`;
    await setSetting(db, 'music.mobile.serverId', fresh);
    return fresh;
  },
});
const app = buildApp({ db, tmdb, hasDirectTmdbKey, aggregator: agg, fetch: outbound, probeFetch: fetch, localTls: lanTls, serverCert: ownCert, remoteAccess: reach });

const HOUR = 3_600_000;
refreshHook.refresh = async (d, paths) => queueRefresh(d, paths);
// MUSE_WORKER=off serves the UI and API only: no scheduled jobs, searches, downloads or folder watching (demos, read-only copies).
const workerOn = process.env.MUSE_WORKER !== 'off';
const stopWorker = workerOn ? startWorker(db, coreHandlers(db, tmdb, outbound, agg, { hasDirectTmdbKey }), [
  { kind: 'scan-all', everyMs: 12 * HOUR },
  { kind: 'index-streams', everyMs: HOUR / 2 }, // stream rows and keyframes for files that lack them; keeps itself going while any wait
  { kind: 'analyze-video', everyMs: HOUR / 2 }, // intros and credits, seek and chapter pictures (analysis.ts)
  { kind: 'check-queue', everyMs: 30_000 },
  { kind: 'reap-playback', everyMs: 60_000 }, // end native playback sessions whose player went quiet
  { kind: 'check-pending', everyMs: 60_000 },
  { kind: 'rss-sync', everyMs: 60_000 }, // runs at the interval set in Settings → Release searching
  { kind: 'empty-recycle-bin', everyMs: 24 * HOUR },
  { kind: 'prune-jobs', everyMs: 24 * HOUR },
  { kind: 'search-missing', everyMs: 6 * HOUR },
  { kind: 'backlog-hunter', everyMs: HOUR / 4 }, // runs at the interval configured in Backlog Hunter
  { kind: 'sync-companion-4k', everyMs: 6 * HOUR },
  { kind: 'sync-prowlarr', everyMs: 6 * HOUR },
  { kind: 'sync-jackett', everyMs: 6 * HOUR },
  { kind: 'check-integrations', everyMs: HOUR / 2 },
  { kind: 'media-sync', everyMs: 6 * HOUR },
  { kind: 'media-sync-quick', everyMs: HOUR / 4 }, // only Plex libraries that changed
  { kind: 'refresh-plays', everyMs: 5 * 60_000 },
  { kind: 'library-snapshot', everyMs: 24 * HOUR },
  { kind: 'plex-tokens', everyMs: 24 * HOUR }, // keep Plex tokens alive; renew Plex JWTs
  { kind: 'retention', everyMs: 24 * HOUR },
  { kind: 'media-digest', everyMs: 24 * HOUR },
  { kind: 'plex-share-expiry', everyMs: 6 * HOUR },
  { kind: 'fetch-subtitles', everyMs: 6 * HOUR },
  { kind: 'sync-smart-collections', everyMs: 6 * HOUR },
  { kind: 'sync-franchises', everyMs: 24 * HOUR },
  { kind: 'sync-overlays', everyMs: 24 * HOUR },
  { kind: 'enforce-seeding', everyMs: HOUR / 2 },
  { kind: 'release-radar', everyMs: 24 * HOUR },
  { kind: 'sync-watchlists', everyMs: HOUR / 2 },
  { kind: 'sync-plex-watched', everyMs: HOUR / 2 },
  { kind: 'sync-lists', everyMs: 3 * HOUR },
  { kind: 'trakt-history', everyMs: HOUR / 4 },
  { kind: 'listenbrainz-scrobble', everyMs: HOUR / 4 },
  { kind: 'music-radar', everyMs: 24 * HOUR },
  { kind: 'sync-smart-mixes', everyMs: HOUR },
  { kind: 'analyze-audio', everyMs: HOUR / 2 },
  { kind: 'check-artist-concerts', everyMs: 24 * HOUR },
  { kind: 'sync-lb-playlists', everyMs: 6 * HOUR },
  { kind: 'season-pack-upgrades', everyMs: 7 * 24 * HOUR },
  { kind: 'storage-autopilot', everyMs: 7 * 24 * HOUR },
  { kind: 'sync-artists', everyMs: 24 * HOUR },
  { kind: 'backup', everyMs: 24 * HOUR },
  { kind: 'sync-imports', everyMs: HOUR / 2 },
  { kind: 'backfill-metadata', everyMs: HOUR / 2 },
  { kind: 'feed-sync', everyMs: process.env.FEED_URL ? HOUR / 4 : 24 * HOUR },
]) : () => {};

// Filesystem watcher, re-armed whenever root folders change.
let unwatch = () => {};
let armed = 0;
app.watchRoots = () => {
  if (!workerOn) return;
  const turn = ++armed;
  // A library set to be checked twice a day, or only by hand, is not watched.
  void db.query<RootFolder>(`select r.id, r.path, r.kind from root_folder r join library l on l.id = r.library_id where coalesce(l.options->>'scan', 'live') = 'live'`).then(({ rows }) => {
    if (turn !== armed) return; // a later change has been read since
    unwatch();
    unwatch = watchRoots(db, rows);
  }).catch((e: unknown) => app.log.error(e, 'could not re-arm the folder watcher'));
};
app.watchRoots();
// Live play recording from every Plex server.
const stopActivity = workerOn ? startActivity(db) : () => {};
// Dedicated sequential migration/import queue runner (never blocks main job worker).
const stopImportQueue = workerOn ? startImportQueueWorker(db, outbound) : async () => {};

// The built web app (pnpm build), served from the same port so one process is all a deployment needs.
const bundledWeb = resolveServerAsset('web');
const web = resolve(
  process.env.WEB_DIR
    ?? (process.env.MUSE_APP_DIR && existsSync(join(bundledWeb, 'index.html'))
      ? bundledWeb
      : fileURLToPath(new URL('../../web/dist', import.meta.url))),
);
if (existsSync(join(web, 'index.html'))) app.register(async (scope) => serveWeb(scope, web));

await app.listen({ port, host });
// More connections than this are refused rather than left to use up the process's files. MUSE_MAX_CONNECTIONS changes it.
app.server.maxConnections = Number(process.env.MUSE_MAX_CONNECTIONS) > 0 ? Number(process.env.MUSE_MAX_CONNECTIONS) : 2000;
// TLS on the same port: the local HTTPS name for browsers, and the server's own certificate for apps that pinned it at pairing.
acceptTlsOnSamePort(app.server, () => lanTls?.secureContext(), ownCert, () => lanTls?.status().host);
console.log(`MUSE server on http://localhost:${port}${tmdb ? '' : ' (no TMDB_API_KEY and the metadata cache is off: discovery and adding are disabled)'}`);
process.send?.({ type: 'ready', port, host });

// Graceful shutdown for native desktop, systemd, launchd, Windows, and Docker stops.
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`MUSE server stopping (${signal})…`);
  const hardExit = setTimeout(() => process.exit(1), 8000);
  hardExit.unref();
  try {
    // All at once, so nothing slow here keeps the server from closing its connections and ending its conversions in the
    // time there is. The database goes last: each of these may still have something to note in it. The router's port is
    // given back, but not worth holding up a stop for long.
    stopActivity();
    unwatch();
    await Promise.all([
      app.close(),
      Promise.race([reach.stop(), new Promise((r) => setTimeout(r, 4000).unref())]).catch(() => undefined),
      stopImportQueue(),
      stopWorker(),
    ]);
    await db.end();
  } catch (err) {
    console.error('Shutdown error:', (err as Error).message);
  }
  clearTimeout(hardExit);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('message', (msg) => {
  if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'shutdown') {
    void shutdown('ipc');
  }
});
