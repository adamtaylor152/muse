import { HttpError, Tvdb, type Tmdb } from '@muse/metadata';
import Fastify from 'fastify';
import pg from 'pg';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { addToLibrary, libraryIndex, libraryLookup, libraryPage, librarySearch, listLibrary, removeFromLibrary, type LibraryQuery, type TmdbType } from './library.ts';
import { attentionActions, coreRoutes } from './routes-core.ts';
import { importRoutes } from './routes-import.ts';
import { libraryImportRoutes } from './routes-library-import.ts';
import { wantedRoutes } from './routes-wanted.ts';
import { acquireRoutes } from './routes-acquire.ts';
import { authRoutes, can } from './auth.ts';
import { playsRoutes } from './plays.ts';
import { statsRoutes } from './stats.ts';
import { allowedRatings, capTop, certification, peopleRoutes, withinCap } from './routes-people.ts';
import { watchlistRoutes } from './watchlist.ts';
import { listsRoutes } from './lists.ts';
import { trakt, traktRoutes } from './trakt.ts';
import { plexSharingRoutes } from './plex-sharing.ts';
import { plexOpsRoutes } from './plex-ops.ts';
import { subtitleRoutes, type SubtitleToolRunner } from './subtitles.ts';
import { collectionRoutes } from './smart-collections.ts';
import { watchedRoutes } from './watched.ts';
import { ratingsRoutes } from './ratings.ts';
import { musicRoutes } from './music.ts';
import { musicDiscoverRoutes } from './music-discover.ts';
import { musicListRoutes } from './music-lists.ts';
import { musicPowerRoutes } from './music-power.ts';
import { mediaServerRoutes } from './routes-mediaserver.ts';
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
import { recordLog } from './diagnostics.ts';
import { enqueue } from './jobs.ts';
import { aggregator, type Aggregator, assembleTitle, cachedImage, cachedJson, imageDir } from '@muse/cache';
import { getSetting } from './jobs.ts';
import { openFields } from './secrets.ts';
import type { MetadataKeys } from './routes-acquire.ts';

// Calendar dates (air dates) stay 'YYYY-MM-DD' text end to end. As JS Dates they become local midnight, and their
// UTC form lands on the previous day for anyone east of UTC.
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);
// Secrets inside settings are stored sealed and read back plain.
pg.types.setTypeParser(pg.types.builtins.JSONB, (v) => openFields(JSON.parse(v)));

/** `aggregator`: base URL of MUSE's shared cloud cache, asked before TMDB, OMDb and image hosts. */
export function buildApp({
  db, tmdb, fetch: fetchImpl, images = imageDir(), aggregator: aggUrl, aggregatorToken, overlayRenderer, optimizerRunner, subtitleRunner, hookScriptRunner,
}: {
  db: pg.Pool; tmdb?: Tmdb; fetch?: typeof fetch; images?: string; aggregator?: string | Aggregator; aggregatorToken?: string;
  overlayRenderer?: OverlayRenderer; optimizerRunner?: OptimizerRunner; subtitleRunner?: SubtitleToolRunner; hookScriptRunner?: ScriptRunner;
}) {
  // /api/v1/… is the stable public API: the same routes as /api/…, which the web app uses and which may move on.
  const app = Fastify({ rewriteUrl: (req) => (req.url?.startsWith('/api/v1/') ? `/api${req.url.slice(7)}` : req.url!) });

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

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      // Upstream 404 means the title is gone from TMDB; anything else is an upstream failure.
      return reply.code(err.status === 404 ? 404 : 502).send({ error: err.status === 404 ? 'Not found on TMDB' : 'TMDB request failed' });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) {
      app.log.error(err);
      recordLog('error', 'http', (err as Error).message || 'Internal server error');
    }
    return reply.code(status).send({ error: status >= 500 ? 'Internal error' : (err as Error).message });
  });

  const needTmdb = () => {
    if (!tmdb) throw Object.assign(new Error('TMDB key not configured: set TMDB_API_KEY in .env'), { statusCode: 503 });
    return tmdb;
  };

  app.get('/api/health', async () => ({ ok: true, tmdb: Boolean(tmdb) }));

  // Someone with a rating cap sees only the films and shows rated within it (allowedRatings), here as everywhere.
  app.get('/api/library', async (req) => listLibrary(db, allowedRatings(req.user?.ratingCap)));
  app.get('/api/library/index', async (req) => libraryIndex(db, allowedRatings(req.user?.ratingCap)));
  app.post<{ Body: { keys: string[] } }>('/api/library/lookup', {
    schema: { body: { type: 'object', required: ['keys'], additionalProperties: false, properties: { keys: { type: 'array', maxItems: 500, items: { type: 'string', maxLength: 64 } } } } },
  }, async (req) => libraryLookup(db, req.body.keys, allowedRatings(req.user?.ratingCap)));
  app.get<{ Querystring: { q?: string; limit?: number } }>('/api/library/search', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { q: { type: 'string', maxLength: 200 }, limit: { type: 'integer', minimum: 1, maximum: 50 } } } },
  }, async (req) => librarySearch(db, req.query.q, req.query.limit ?? 8, allowedRatings(req.user?.ratingCap)));
  app.get<{ Querystring: LibraryQuery }>('/api/library/page', {
    schema: { querystring: { type: 'object', required: ['type'], additionalProperties: false, properties: {
      type: { enum: ['movie', 'tv', 'music'] }, kind: { enum: ['artist', 'album', 'track'] }, q: { type: 'string', maxLength: 200 }, status: { enum: ['available', 'wanted', 'skipped'] },
      decade: { type: 'integer', minimum: 1800, maximum: 2200 }, genre: { type: 'string', maxLength: 100 }, tag: { type: 'string', maxLength: 60 }, monitored: { type: 'boolean' },
      sort: { enum: ['added', 'title', 'year', 'size'] }, dir: { enum: ['asc', 'desc'] },
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 },
    } } },
  }, async (req) => libraryPage(db, req.query, allowedRatings(req.user?.ratingCap)));

  app.post<{ Body: { type: TmdbType; tmdbId: number } }>(
    '/api/library',
    {
      schema: {
        body: {
          type: 'object',
          required: ['type', 'tmdbId'],
          additionalProperties: false,
          properties: { type: { enum: ['movie', 'tv'] }, tmdbId: { type: 'integer', minimum: 1 } },
        },
      },
    },
    async (req, reply) => reply.code(201).send(await addToLibrary(db, needTmdb(), req.body.type, req.body.tmdbId)),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/library/:id',
    { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } },
    async (req, reply) => ((await removeFromLibrary(db, req.params.id)) ? reply.code(204).send() : reply.code(404).send({ error: 'Not in library' })),
  );

  const agg = typeof aggUrl === 'string' ? aggregator(aggUrl, { token: aggregatorToken, fetch: fetchImpl }) : aggUrl;
  authRoutes(app, { db, fetch: fetchImpl });
  coreRoutes(app, { db, tmdb });
  mediaServerRoutes(app, { db, fetch: fetchImpl });
  playsRoutes(app, { db, fetch: fetchImpl });
  statsRoutes(app, { db });
  importRoutes(app, { db, fetch: fetchImpl });
  libraryImportRoutes(app, { db, tmdb, fetch: fetchImpl });
  acquireRoutes(app, { db, fetch: fetchImpl });
  wantedRoutes(app, { db });
  peopleRoutes(app, { db, tmdb, fetch: fetchImpl });
  // Trakt for each person (sign-in goes through the aggregator), their watchlist kept in step, and lists.
  const t = trakt(db, agg, fetchImpl);
  traktRoutes(app, { db, t });
  watchlistRoutes(app, { db, tmdb, fetch: fetchImpl, t });
  listsRoutes(app, { db, tmdb, agg, fetch: fetchImpl, t, capped: (rows, cap, kindOf, limit) => capped(rows, cap, kindOf, limit) });
  plexSharingRoutes(app, { db, fetch: fetchImpl });
  plexOpsRoutes(app, { db, fetch: fetchImpl });
  subtitleRoutes(app, { db, fetch: fetchImpl, agg, runner: subtitleRunner });
  collectionRoutes(app, { db, fetch: fetchImpl });
  watchedRoutes(app, { db, fetch: fetchImpl });
  ratingsRoutes(app, { db, fetch: fetchImpl });
  const musicFetch = agg ? agg.musicFetch(fetchImpl ?? fetch) : fetchImpl;
  musicRoutes(app, { db, fetch: musicFetch });
  musicDiscoverRoutes(app, { db, fetch: musicFetch, agg });
  musicListRoutes(app, { db, fetch: musicFetch, agg });
  musicPowerRoutes(app, { db, fetch: musicFetch, agg });
  systemRoutes(app, { db, fetch: fetchImpl });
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
  attentionActions['media-sync'] = async (d) => void (await enqueue(d, 'media-sync', {}, { dedupeKey: 'media-sync' }));
  attentionActions['media-import'] = async (d) => { await enqueue(d, 'media-sync', { importMissing: true }, { dedupeKey: 'media-import' }); return 'Adding them to the library as not wanted. They show up as MUSE reads each one.'; };

  // A title page's whole record: assembled by the aggregator from every provider, or here from the keys this install has.
  const titleRecord = (kind: 'movie' | 'tv', id: number, query: Record<string, string> = {}) => {
    const qs = new URLSearchParams(query).toString();
    return cachedJson<Record<string, unknown>>(db, `/${kind}/${id}`, query, () => viaAggregator(`/v1/title/${kind}/${id}${qs ? `?${qs}` : ''}`, async () => {
      const omdbKey = (await getSetting<MetadataKeys>(db, 'metadataKeys'))?.omdb ?? process.env.OMDB_API_KEY;
      const tvdb = process.env.TVDB_API_KEY ? new Tvdb({ apiKey: process.env.TVDB_API_KEY, fetch: fetchImpl }) : undefined;
      return assembleTitle(db, kind, id, query, { tmdb: needTmdb(), tvdb, omdbKey, fetch: fetchImpl });
    }), 'title');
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
  const viaAggregator = async <T>(path: string, direct: () => Promise<T>): Promise<T> => {
    if (agg) {
      try {
        return await agg.json<T>(path);
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 404) throw err;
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
    const data = await cachedJson<{ results?: Row[]; combined_credits?: { cast?: Row[]; crew?: Row[] } }>(db, `/${path}`, req.query, () => viaAggregator(`/v1/tmdb/${path}${qs ? `?${qs}` : ''}`, () => needTmdb().get(`/${path}`, req.query)));
    if (!cap) return data;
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
    if (cap && !withinCap(cert, cap)) return reply.code(403).send({ error: cert && cert !== 'NR' ? `This is rated ${cert}, above your limit of ${cap}` : `This has no age rating, so it’s outside your limit of ${cap}` });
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

  // Admin: cloud metadata cache (aggregator) operational telemetry & on-demand refresh.
  const aggAdminToken = async () => process.env.MUSE_AGGREGATOR_ADMIN_TOKEN || (await getSetting<string>(db, 'aggregator.adminToken')) || undefined;
  app.get('/api/system/aggregator', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view aggregator stats' });
    if (!agg) return { enabled: false, configured: false };
    const tok = await aggAdminToken();
    if (!tok) return { enabled: true, configured: false };
    try {
      const stats = await agg.adminStats(tok);
      return { enabled: true, configured: true, stats };
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 502).send({ error: (err as Error).message });
    }
  });

  app.post<{ Body?: { target?: 'all' | 'music' | 'lists' | 'anime' | 'imdb' } }>('/api/system/aggregator/refresh', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { target: { enum: ['all', 'music', 'lists', 'anime', 'imdb'] } } } },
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

  // Posters, backdrops and photos: downloaded once (through the aggregator when there is one), then served from disk.
  const imageFetch = agg?.imageFetch ?? fetchImpl ?? fetch;
  app.get<{ Querystring: { u: string; fallback?: string; w?: number } }>(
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
          },
        },
      },
    },
    async (req, reply) => {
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
    const op = {
      tags: [path.split('/')[2]],
      parameters: [
        ...declared,
        ...pathParams.filter((p) => !declared.some((d) => d.name === p)).map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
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
