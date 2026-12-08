import { HttpError, Tvdb, type Tmdb } from '@muse/metadata';
import Fastify from 'fastify';
import pg from 'pg';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { addToLibrary, libraryIndex, libraryLookup, libraryPage, librarySearch, listLibrary, removeFromLibrary, type LibraryQuery, type TmdbType } from './library.ts';
import { attentionActions, coreRoutes } from './routes-core.ts';
import { importRoutes } from './routes-import.ts';
import { wantedRoutes } from './routes-wanted.ts';
import { acquireRoutes } from './routes-acquire.ts';
import { authRoutes } from './auth.ts';
import { playsRoutes } from './plays.ts';
import { statsRoutes } from './stats.ts';
import { peopleRoutes } from './routes-people.ts';
import { watchlistRoutes } from './watchlist.ts';
import { plexSharingRoutes } from './plex-sharing.ts';
import { musicRoutes } from './music.ts';
import { mediaServerRoutes } from './routes-mediaserver.ts';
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
export function buildApp({ db, tmdb, fetch: fetchImpl, images = imageDir(), aggregator: aggUrl, aggregatorToken }: { db: pg.Pool; tmdb?: Tmdb; fetch?: typeof fetch; images?: string; aggregator?: string | Aggregator; aggregatorToken?: string }) {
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
    if (status >= 500) app.log.error(err);
    return reply.code(status).send({ error: status >= 500 ? 'Internal error' : (err as Error).message });
  });

  const needTmdb = () => {
    if (!tmdb) throw Object.assign(new Error('TMDB key not configured: set TMDB_API_KEY in .env'), { statusCode: 503 });
    return tmdb;
  };

  app.get('/api/health', async () => ({ ok: true, tmdb: Boolean(tmdb) }));

  app.get('/api/library', async () => listLibrary(db));
  app.get('/api/library/index', async () => libraryIndex(db));
  app.post<{ Body: { keys: string[] } }>('/api/library/lookup', {
    schema: { body: { type: 'object', required: ['keys'], additionalProperties: false, properties: { keys: { type: 'array', maxItems: 500, items: { type: 'string', maxLength: 64 } } } } },
  }, async (req) => libraryLookup(db, req.body.keys));
  app.get<{ Querystring: { q?: string; limit?: number } }>('/api/library/search', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { q: { type: 'string', maxLength: 200 }, limit: { type: 'integer', minimum: 1, maximum: 50 } } } },
  }, async (req) => librarySearch(db, req.query.q, req.query.limit ?? 8));
  app.get<{ Querystring: LibraryQuery }>('/api/library/page', {
    schema: { querystring: { type: 'object', required: ['type'], additionalProperties: false, properties: {
      type: { enum: ['movie', 'tv', 'music'] }, q: { type: 'string', maxLength: 200 }, status: { enum: ['available', 'wanted', 'skipped'] },
      decade: { type: 'integer', minimum: 1800, maximum: 2200 }, genre: { type: 'string', maxLength: 100 }, monitored: { type: 'boolean' },
      sort: { enum: ['added', 'title', 'year', 'size'] }, dir: { enum: ['asc', 'desc'] },
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 },
    } } },
  }, async (req) => libraryPage(db, req.query));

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

  authRoutes(app, { db, fetch: fetchImpl });
  coreRoutes(app, { db, tmdb });
  mediaServerRoutes(app, { db, fetch: fetchImpl });
  playsRoutes(app, { db });
  statsRoutes(app, { db });
  importRoutes(app, { db, fetch: fetchImpl });
  acquireRoutes(app, { db, fetch: fetchImpl });
  wantedRoutes(app, { db });
  peopleRoutes(app, { db, tmdb, fetch: fetchImpl });
  watchlistRoutes(app, { db, tmdb, fetch: fetchImpl });
  plexSharingRoutes(app, { db, fetch: fetchImpl });
  musicRoutes(app, { db, fetch: fetchImpl });
  attentionActions['media-sync'] = async (d) => void (await enqueue(d, 'media-sync', {}, { dedupeKey: 'media-sync' }));
  attentionActions['media-import'] = async (d) => { await enqueue(d, 'media-sync', { importMissing: true }, { dedupeKey: 'media-import' }); return 'Adding them to the library as not wanted. They show up as MUSE reads each one.'; };

  // Discovery data: the local cache first, then the shared aggregator, then TMDB itself (if this install has a key).
  const agg = typeof aggUrl === 'string' ? aggregator(aggUrl, { token: aggregatorToken, fetch: fetchImpl }) : aggUrl;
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
    const path = req.params['*'];
    if (!/^[a-z0-9_/-]+$/i.test(path) || path.includes('..')) return reply.code(400).send({ error: 'Bad path' });
    const qs = new URLSearchParams(req.query).toString();
    return cachedJson(db, `/${path}`, req.query, () => viaAggregator(`/v1/tmdb/${path}${qs ? `?${qs}` : ''}`, () => needTmdb().get(`/${path}`, req.query)));
  });

  // What's popular across MUSE installs this week, from the aggregator (only it can count installs). Nothing without one.
  app.get<{ Querystring: { kind: 'movie' | 'tv' } }>('/api/popular', {
    schema: { querystring: { type: 'object', required: ['kind'], properties: { kind: { enum: ['movie', 'tv'] } } } },
  }, async (req) => {
    if (!agg) return { titles: [] };
    return agg.json<{ titles: unknown[] }>(`/v1/popular?kind=${req.query.kind}&days=7&limit=20`).catch(() => ({ titles: [] }));
  });

  // MUSE's lists, from the aggregator: its own charts (top rated, trending, coming soon…) and copies of public Trakt and
  // TMDB lists. Without an aggregator there are none.
  app.get('/api/lists', async () => {
    if (!agg) return { lists: [] };
    return agg.json<{ lists: unknown[] }>('/v1/lists').catch(() => ({ lists: [] }));
  });
  app.get<{ Querystring: { q: string } }>('/api/lists/search', {
    schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', minLength: 2, maxLength: 100 } } } },
  }, async (req) => {
    if (!agg) return { lists: [] };
    return agg.json<{ lists: unknown[] }>(`/v1/lists/search?q=${encodeURIComponent(req.query.q)}`).catch(() => ({ lists: [] }));
  });
  /** A pasted link (Trakt, TMDB or IMDb list) as a list ID, or why it can't be one. */
  app.get<{ Querystring: { url: string } }>('/api/lists/resolve', {
    schema: { querystring: { type: 'object', required: ['url'], properties: { url: { type: 'string', maxLength: 500 } } } },
  }, async (req, reply) => {
    if (/\bimdb\.com\//i.test(req.query.url)) return reply.code(404).send({ error: 'IMDb lists can’t be read yet: IMDb turns away servers. Uploading an IMDb export is coming.' });
    if (!agg) return reply.code(503).send({ error: 'Lists come from the MUSE aggregator, and this install doesn’t use it' });
    return agg.json<{ id: string }>(`/v1/lists/resolve?url=${encodeURIComponent(req.query.url)}`).catch((err: { statusCode?: number; message: string }) =>
      reply.code(err.statusCode === 404 ? 404 : 502).send({ error: err.statusCode === 404 ? 'That isn’t a list MUSE can read' : 'Lists aren’t available right now' }));
  });
  app.get<{ Params: { id: string } }>('/api/lists/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: '^(muse|trakt|tmdb)-[a-z0-9-]{1,40}$' } } } },
  }, async (req, reply) => {
    if (!agg) return reply.code(503).send({ error: 'Lists come from the MUSE aggregator, and this install doesn’t use it' });
    return agg.json(`/v1/lists/${req.params.id}`).catch((err: { statusCode?: number }) =>
      reply.code(err.statusCode === 404 ? 404 : 502).send({ error: err.statusCode === 404 ? 'No such list' : 'Lists aren’t available right now' }));
  });

  // A title page's whole record: assembled by the aggregator from every provider, or here from the keys this install has.
  app.get<{ Params: { kind: 'movie' | 'tv'; id: number }; Querystring: { language?: string; include_video_language?: string } }>('/api/title/:kind/:id', {
    schema: {
      params: { type: 'object', properties: { kind: { enum: ['movie', 'tv'] }, id: { type: 'integer', minimum: 1 } } },
      querystring: { type: 'object', additionalProperties: false, properties: { language: { type: 'string', pattern: '^[a-zA-Z-]{2,10}$' }, include_video_language: { type: 'string', pattern: '^[a-z,]{0,30}$' } } },
    },
  }, async (req) => {
    const { kind, id } = req.params;
    const query = Object.fromEntries(Object.entries(req.query).filter(([, v]) => v)) as Record<string, string>;
    const qs = new URLSearchParams(query).toString();
    return cachedJson(db, `/${kind}/${id}`, query, () => viaAggregator(`/v1/title/${kind}/${id}${qs ? `?${qs}` : ''}`, async () => {
      const omdbKey = (await getSetting<MetadataKeys>(db, 'metadataKeys'))?.omdb ?? process.env.OMDB_API_KEY;
      const tvdb = process.env.TVDB_API_KEY ? new Tvdb({ apiKey: process.env.TVDB_API_KEY, fetch: fetchImpl }) : undefined;
      return assembleTitle(db, kind, id, query, { tmdb: needTmdb(), tvdb, omdbKey, fetch: fetchImpl });
    }), 'title');
  });


  // Posters, backdrops and photos: downloaded once (through the aggregator when there is one), then served from disk.
  const imageFetch = agg?.imageFetch ?? fetchImpl ?? fetch;
  app.get<{ Querystring: { u: string } }>(
    '/api/img',
    { schema: { querystring: { type: 'object', required: ['u'], properties: { u: { type: 'string', maxLength: 500 } } } } },
    async (req, reply) => {
      // Plex avatars come straight from plex.tv (the aggregator only fetches artwork).
      const img = await cachedImage(images, req.query.u, req.query.u.startsWith('https://plex.tv/') ? fetchImpl ?? fetch : imageFetch);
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
