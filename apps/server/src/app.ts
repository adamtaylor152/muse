import { HttpError, type Tmdb } from '@muse/metadata';
import Fastify from 'fastify';
import type pg from 'pg';
import { addToLibrary, listLibrary, removeFromLibrary, type TmdbType } from './library.ts';
import { attentionActions, coreRoutes } from './routes-core.ts';
import { importRoutes } from './routes-import.ts';
import { acquireRoutes } from './routes-acquire.ts';
import { authRoutes } from './auth.ts';
import { peopleRoutes } from './routes-people.ts';
import { musicRoutes } from './music.ts';
import { mediaServerRoutes } from './routes-mediaserver.ts';
import { enqueue } from './jobs.ts';

export function buildApp({ db, tmdb, fetch: fetchImpl }: { db: pg.Pool; tmdb?: Tmdb; fetch?: typeof fetch }) {
  const app = Fastify();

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
  importRoutes(app, { db, fetch: fetchImpl });
  acquireRoutes(app, { db, fetch: fetchImpl });
  peopleRoutes(app, { db, tmdb, fetch: fetchImpl });
  musicRoutes(app, { db, fetch: fetchImpl });
  attentionActions['media-sync'] = async (d) => void (await enqueue(d, 'media-sync', {}, { dedupeKey: 'media-sync' }));

  // Read-only TMDB passthrough for discovery; the key stays on the server.
  app.get<{ Params: { '*': string }; Querystring: Record<string, string> }>('/api/tmdb/*', async (req, reply) => {
    const path = req.params['*'];
    if (!/^[a-z0-9_/-]+$/i.test(path) || path.includes('..')) return reply.code(400).send({ error: 'Bad path' });
    return needTmdb().get(`/${path}`, req.query);
  });

  return app;
}
