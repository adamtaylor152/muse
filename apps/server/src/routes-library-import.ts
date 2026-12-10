// Admin routes for the from-scratch Library Import workspace: server folder browser,
// async discover+match scan sessions with live SSE progress, inline TMDB/MusicBrainz search,
// and bulk import apply.
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import {
  applyLibraryImport,
  browseDirectories,
  cancelLibraryScan,
  getLibraryScan,
  searchCandidates,
  sessionSummary,
  startLibraryScan,
  type ApplyLibraryInput,
  type ImportKind,
} from './library-import.ts';

function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (!can(req.user, 'admin')) {
    reply.code(403).send({ error: 'Only admins can import libraries.' });
    return false;
  }
  return true;
}

export function libraryImportRoutes(
  app: FastifyInstance,
  { db, tmdb, fetch: fetchImpl }: { db: pg.Pool; tmdb?: Tmdb; fetch?: typeof fetch },
) {
  /** Safe server-side directory browser so admins can pick media folders without guessing container paths. */
  app.get<{ Querystring: { path?: string } }>('/api/library-import/browse', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', maxLength: 1000 } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    try {
      return await browseDirectories(db, req.query.path);
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: (err as Error).message });
    }
  });

  /** Starts an asynchronous discover + multi-signal match scan of a media folder. Streams progress via SSE (`library-import`). */
  app.post<{ Body: { path: string; kind: ImportKind } }>('/api/library-import/scan', {
    schema: {
      body: {
        type: 'object',
        required: ['path', 'kind'],
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1000 },
          kind: { enum: ['movie', 'series', 'music'] },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    try {
      const session = await startLibraryScan(db, tmdb, { path: req.body.path, kind: req.body.kind, fetch: fetchImpl });
      return reply.code(202).send(sessionSummary(session));
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: (err as Error).message });
    }
  });

  /** Returns scan progress and paginated/filtered items for a Library Import session. */
  app.get<{
    Params: { id: string };
    Querystring: { filter?: 'all' | 'ready' | 'review' | 'unmatched' | 'existing'; q?: string; offset?: number; limit?: number };
  }>('/api/library-import/:id', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          filter: { enum: ['all', 'ready', 'review', 'unmatched', 'existing'] },
          q: { type: 'string', maxLength: 200 },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 5000 },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const session = getLibraryScan(req.params.id);
    if (!session) return reply.code(404).send({ error: 'That scan session has expired. Start a fresh scan.' });

    const doneItems = session.items.filter(Boolean);
    const filter = req.query.filter ?? 'all';
    const needle = (req.query.q ?? '').trim().toLowerCase();
    let list = doneItems.filter((it) => {
      if (filter === 'ready') return !it.alreadyInLibrary && (it.confidence === 'exact' || it.confidence === 'high');
      if (filter === 'review') return !it.alreadyInLibrary && it.confidence === 'review';
      if (filter === 'unmatched') return !it.alreadyInLibrary && it.confidence === 'unmatched';
      if (filter === 'existing') return it.alreadyInLibrary;
      return true;
    });
    if (needle) {
      list = list.filter((it) =>
        it.name.toLowerCase().includes(needle)
        || it.relPath.toLowerCase().includes(needle)
        || it.parsedTitle.toLowerCase().includes(needle)
        || (it.match?.title.toLowerCase().includes(needle) ?? false),
      );
    }

    const offset = req.query.offset ?? 0;
    const limit = req.query.limit ?? 5000;
    return {
      ...sessionSummary(session),
      filteredTotal: list.length,
      items: list.slice(offset, offset + limit),
    };
  });

  /** Cancels a running Library Import scan. */
  app.delete<{ Params: { id: string } }>('/api/library-import/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return cancelLibraryScan(req.params.id) ? reply.code(204).send() : reply.code(404).send({ error: 'Scan not found' });
  });

  /** Live manual match search (supports title, title + year, TMDB/IMDb/TVDB IDs, and MusicBrainz artists/MBIDs). */
  app.get<{ Querystring: { kind: ImportKind; q: string } }>('/api/library-import/search', {
    schema: {
      querystring: {
        type: 'object',
        required: ['kind', 'q'],
        additionalProperties: false,
        properties: {
          kind: { enum: ['movie', 'series', 'music'] },
          q: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return searchCandidates(tmdb, req.query.kind, req.query.q, fetchImpl);
  });

  /** Bulk imports confirmed items into MUSE. Set `async: true` to stream progress over SSE for huge libraries. */
  app.post<{ Body: ApplyLibraryInput & { async?: boolean } }>('/api/library-import/apply', {
    schema: {
      body: {
        type: 'object',
        required: ['rootPath', 'kind', 'items'],
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', format: 'uuid' },
          rootPath: { type: 'string', minLength: 1, maxLength: 1000 },
          kind: { enum: ['movie', 'series', 'music'] },
          addRootFolder: { type: 'boolean' },
          organizeLooseFiles: { type: 'boolean' },
          monitored: { type: 'boolean' },
          targetId: { type: ['string', 'null'] },
          async: { type: 'boolean' },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 25000,
            items: {
              type: 'object',
              required: ['path', 'match'],
              additionalProperties: false,
              properties: {
                path: { type: 'string', minLength: 1 },
                isLooseFile: { type: 'boolean' },
                monitored: { type: 'boolean' },
                targetId: { type: ['string', 'null'] },
                match: {
                  type: 'object',
                  required: ['provider', 'id', 'title'],
                  additionalProperties: false,
                  properties: {
                    provider: { enum: ['tmdb', 'musicbrainz'] },
                    id: { type: 'string', minLength: 1 },
                    title: { type: 'string', minLength: 1 },
                    year: { type: ['integer', 'null'] },
                    posterPath: { type: ['string', 'null'] },
                    overview: { type: ['string', 'null'] },
                    aliases: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['provider', 'namespace', 'value'],
                        additionalProperties: false,
                        properties: {
                          provider: { type: 'string' },
                          namespace: { type: 'string' },
                          value: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { async: runAsync, ...body } = req.body;
    if (runAsync && body.sessionId && getLibraryScan(body.sessionId)) {
      void applyLibraryImport(db, body, { watchRoots: app.watchRoots, fetch: fetchImpl });
      return reply.code(202).send({ started: true, sessionId: body.sessionId });
    }
    const result = await applyLibraryImport(db, body, { watchRoots: app.watchRoots, fetch: fetchImpl });
    return reply.code(200).send(result);
  });
}
