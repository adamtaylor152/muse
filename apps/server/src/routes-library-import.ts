// Admin routes for the from-scratch Library Import workspace (v3): server folder browser,
// multi-folder auto-detect, async discover+match scan sessions persisted in Postgres with
// server-side pagination, delta edit saves, inline TMDB/MusicBrainz search, ignored-folder
// management, Naming Studio organize preview, server-side session apply, and live enrichment status.
import type { Aggregator } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import type { MonitorPreset } from './library.ts';
import {
  addIgnoredPath,
  applyLibraryImport,
  browseDirectories,
  cancelLibraryScan,
  detectMediaSubfolders,
  exportSessionReport,
  getEnrichmentStatus,
  getIgnoredPaths,
  getIgnorePatterns,
  getLibraryScan,
  getSessionPage,
  getSessionUnmappedFiles,
  inspectScanItem,
  listRecentLibraryScans,
  previewLibraryOrganize,
  removeIgnoredPath,
  saveSessionEdits,
  searchCandidates,
  selectedItemsFromSession,
  sessionSummary,
  setIgnorePatterns,
  startLibraryScan,
  type ApplyItemInput,
  type ApplyLibraryInput,
  type ImportKind,
  type SessionEditDelta,
} from './library-import.ts';

function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (!can(req.user, 'admin')) {
    reply.code(403).send({ error: 'Only admins can import libraries.' });
    return false;
  }
  return true;
}

const ITEM_SCHEMA = {
  type: 'object',
  required: ['path', 'match'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', minLength: 1 },
    isLooseFile: { type: 'boolean' },
    loosePaths: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 5000 },
    flatAlbumDirs: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 500 },
    discRip: { enum: ['bluray', 'dvd', null] },
    monitored: { type: 'boolean' },
    monitorPreset: { enum: ['all', 'future', 'missing', 'first-season', 'latest-season', 'none'] },
    ordering: { enum: ['aired', 'dvd', 'absolute'] },
    targetId: { type: ['string', 'null'] },
    duplicateMode: { enum: ['replace', 'version', 'skip'] },
    tags: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 20 },
    match: {
      type: 'object',
      required: ['provider', 'id', 'title'],
      additionalProperties: false,
      properties: {
        provider: { enum: ['tmdb', 'musicbrainz', 'muse'] },
        id: { type: 'string', minLength: 1 },
        title: { type: 'string', minLength: 1 },
        year: { type: ['integer', 'null'] },
        posterPath: { type: ['string', 'null'] },
        overview: { type: ['string', 'null'] },
        rating: { type: ['number', 'null'] },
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
} as const;

export function libraryImportRoutes(
  app: FastifyInstance,
  { db, tmdb, agg, fetch: fetchImpl, musicFetch }: { db: pg.Pool; tmdb?: Tmdb; agg?: Aggregator; fetch?: typeof fetch; musicFetch?: typeof fetch },
) {
  const mf = musicFetch ?? fetchImpl;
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

  /** Auto-detects child Movies / TV / Music library folders inside a parent mount like /media or /data. */
  app.get<{ Querystring: { path: string } }>('/api/library-import/detect', {
    schema: {
      querystring: {
        type: 'object',
        required: ['path'],
        additionalProperties: false,
        properties: { path: { type: 'string', minLength: 1, maxLength: 1000 } },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    try {
      return { folders: await detectMediaSubfolders(req.query.path) };
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: (err as Error).message });
    }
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
    return searchCandidates(tmdb, req.query.kind, req.query.q, req.query.kind === 'music' ? mf : fetchImpl, db, agg);
  });

  /** Lists recent persisted scan sessions so admins can resume a large review after refreshing. */
  app.get('/api/library-import/sessions', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return listRecentLibraryScans(db);
  });

  /** Lists persistent ignored folders skipped by both Library Import and background scans. */
  app.get('/api/library-import/ignored', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return getIgnoredPaths(db);
  });

  /** Permanently ignores a folder path from Library Import & background root scans. */
  app.post<{ Body: { path: string } }>('/api/library-import/ignore', {
    schema: { body: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', minLength: 1, maxLength: 1000 } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    try {
      return { ignored: await addIgnoredPath(db, req.body.path) };
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: (err as Error).message });
    }
  });

  /** Removes a folder from the ignored list. */
  app.delete<{ Querystring: { path: string } }>('/api/library-import/ignored', {
    schema: { querystring: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', minLength: 1, maxLength: 1000 } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { ignored: await removeIgnoredPath(db, req.query.path) };
  });

  /** Lists custom glob ignore patterns (e.g. `*_sample.*`, `Trailers`, `Unsorted*`) skipped by import & root scans. */
  app.get('/api/library-import/ignore-patterns', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return getIgnorePatterns(db);
  });

  /** Replaces custom glob ignore patterns. */
  app.put<{ Body: { patterns: string[] } }>('/api/library-import/ignore-patterns', {
    schema: {
      body: {
        type: 'object',
        required: ['patterns'],
        additionalProperties: false,
        properties: { patterns: { type: 'array', items: { type: 'string', maxLength: 160 }, maxItems: 100 } },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { patterns: await setIgnorePatterns(db, req.body.patterns) };
  });

  /** Dry-run Naming Studio rename preview before importing (explicit item list). */
  app.post<{ Body: { rootPath: string; kind: ImportKind; items: ApplyItemInput[]; limit?: number } }>('/api/library-import/organize-preview', {
    schema: {
      body: {
        type: 'object',
        required: ['rootPath', 'kind', 'items'],
        additionalProperties: false,
        properties: {
          rootPath: { type: 'string', minLength: 1, maxLength: 1000 },
          kind: { enum: ['movie', 'series', 'music'] },
          limit: { type: 'integer', minimum: 1, maximum: 2000 },
          items: { type: 'array', minItems: 1, maxItems: 25000, items: ITEM_SCHEMA },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return previewLibraryOrganize(db, req.body);
  });

  /** Server-side Naming Studio rename preview built directly from a persisted session's selected items. */
  app.post<{ Params: { id: string }; Body: { limit?: number } }>('/api/library-import/:id/organize-preview', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 2000 } } },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const built = await selectedItemsFromSession(db, req.params.id);
    if (!built) return reply.code(404).send({ error: 'Scan session not found' });
    return previewLibraryOrganize(db, { rootPath: built.session.path, kind: built.session.kind, items: built.items, limit: req.body?.limit });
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
      const session = await startLibraryScan(db, tmdb, { path: req.body.path, kind: req.body.kind, agg, fetch: req.body.kind === 'music' ? mf : fetchImpl });
      return reply.code(202).send(sessionSummary(session));
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 400).send({ error: (err as Error).message });
    }
  });

  /** Persists delta edits (confirmations, selections, per-title overrides, or bulk actions) and returns fresh session stats. */
  app.patch<{ Params: { id: string }; Body: SessionEditDelta }>('/api/library-import/:id/edits', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          overrides: { type: 'object' },
          removeOverrides: { type: 'array', items: { type: 'string' }, maxItems: 5000 },
          selected: { type: 'object' },
          perItem: { type: 'object' },
          bulkAction: { enum: ['select-matched', 'keep-best-duplicates', 'deselect-all'] },
          replace: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const ok = await saveSessionEdits(db, req.params.id, req.body);
    if (!ok) return reply.code(404).send({ error: 'Scan session not found' });
    const page = await getSessionPage(db, req.params.id, { offset: 0, limit: 1 });
    return reply.code(200).send({ stats: page?.stats, confirmQueueIds: page?.confirmQueueIds ?? [] });
  });

  /** Server-side bulk apply from a persisted session's selected items (handles 25,000+ libraries without sending huge arrays from the browser). */
  app.post<{
    Params: { id: string };
    Body: {
      addRootFolder?: boolean;
      organizeLooseFiles?: boolean;
      organizeWithNaming?: boolean;
      monitored?: boolean;
      monitorPreset?: MonitorPreset;
      targetId?: string | null;
      tags?: string[];
      probeMediaInfo?: boolean;
      async?: boolean;
    };
  }>('/api/library-import/:id/apply-session', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          addRootFolder: { type: 'boolean' },
          organizeLooseFiles: { type: 'boolean' },
          organizeWithNaming: { type: 'boolean' },
          monitored: { type: 'boolean' },
          monitorPreset: { enum: ['all', 'future', 'missing', 'first-season', 'latest-season', 'none'] },
          targetId: { type: ['string', 'null'] },
          tags: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 20 },
          probeMediaInfo: { type: 'boolean' },
          async: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const built = await selectedItemsFromSession(db, req.params.id);
    if (!built) return reply.code(404).send({ error: 'Scan session not found' });
    if (!built.items.length) return reply.code(400).send({ error: 'Select at least one matched title to import.' });
    const { async: runAsync, ...opts } = req.body ?? {};
    const payload: ApplyLibraryInput = {
      sessionId: built.session.id,
      rootPath: built.session.path,
      kind: built.session.kind,
      ...opts,
      items: built.items,
    };
    if (runAsync) {
      void applyLibraryImport(db, payload, { watchRoots: app.watchRoots, fetch: payload.kind === 'music' ? mf : fetchImpl, agg });
      return reply.code(202).send({ started: true, sessionId: built.session.id, total: built.items.length });
    }
    const result = await applyLibraryImport(db, payload, { watchRoots: app.watchRoots, fetch: payload.kind === 'music' ? mf : fetchImpl, agg });
    return reply.code(200).send(result);
  });

  /** Returns live background enrichment progress (metadata, episodes, MediaInfo probe) for an imported session. */
  app.get<{ Params: { id: string } }>('/api/library-import/:id/enrichment', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return getEnrichmentStatus(db, req.params.id);
  });

  /** On-demand rich file & MediaInfo/NFO/tag inspector for a single scanned item inside the confirmation popup. */
  app.get<{ Params: { id: string; itemId: string } }>('/api/library-import/:id/inspect/:itemId', {
    schema: {
      params: {
        type: 'object',
        properties: { id: { type: 'string', format: 'uuid' }, itemId: { type: 'string', minLength: 1, maxLength: 100 } },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const info = await inspectScanItem(db, req.params.id, req.params.itemId);
    if (!info) return reply.code(404).send({ error: 'Item not found in scan session' });
    return info;
  });

  /** Returns imported TV files that still have no mapped episode, plus candidate episodes per show for inline mapping. */
  app.get<{ Params: { id: string } }>('/api/library-import/:id/unmapped', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return getSessionUnmappedFiles(db, req.params.id);
  });

  /** Exports filtered scan items as CSV or JSON for offline audit / cleanup. */
  app.get<{
    Params: { id: string };
    Querystring: { format?: 'csv' | 'json'; filter?: 'all' | 'ready' | 'review' | 'unmatched' | 'duplicates' | 'existing'; q?: string };
  }>('/api/library-import/:id/export', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          format: { enum: ['csv', 'json'] },
          filter: { enum: ['all', 'ready', 'review', 'unmatched', 'duplicates', 'existing'] },
          q: { type: 'string', maxLength: 200 },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const report = await exportSessionReport(db, req.params.id, {
      format: req.query.format ?? 'csv',
      filter: req.query.filter ?? 'all',
      q: req.query.q,
    });
    if (!report) return reply.code(404).send({ error: 'Scan session not found' });
    return reply
      .header('content-type', report.contentType)
      .header('content-disposition', `attachment; filename="${report.filename}"`)
      .send(report.body);
  });

  /** Returns scan progress, live stats, and server-side paginated/filtered items for a Library Import session. */
  app.get<{
    Params: { id: string };
    Querystring: { filter?: 'all' | 'ready' | 'review' | 'unmatched' | 'existing' | 'duplicates'; q?: string; offset?: number; limit?: number };
  }>('/api/library-import/:id', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          filter: { enum: ['all', 'ready', 'review', 'unmatched', 'existing', 'duplicates'] },
          q: { type: 'string', maxLength: 200 },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 5000 },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const page = await getSessionPage(db, req.params.id, req.query);
    if (!page) return reply.code(404).send({ error: 'That scan session has expired. Start a fresh scan.' });
    return page;
  });

  /** Cancels a running Library Import scan. */
  app.delete<{ Params: { id: string } }>('/api/library-import/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return (await cancelLibraryScan(db, req.params.id)) ? reply.code(204).send() : reply.code(404).send({ error: 'Scan not found' });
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
          organizeWithNaming: { type: 'boolean' },
          monitored: { type: 'boolean' },
          monitorPreset: { enum: ['all', 'future', 'missing', 'first-season', 'latest-season', 'none'] },
          targetId: { type: ['string', 'null'] },
          tags: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 20 },
          probeMediaInfo: { type: 'boolean' },
          async: { type: 'boolean' },
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 25000,
            items: ITEM_SCHEMA,
          },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { async: runAsync, ...body } = req.body;
    if (runAsync && body.sessionId && (await getLibraryScan(db, body.sessionId))) {
      void applyLibraryImport(db, body, { watchRoots: app.watchRoots, fetch: body.kind === 'music' ? mf : fetchImpl, agg });
      return reply.code(202).send({ started: true, sessionId: body.sessionId });
    }
    const result = await applyLibraryImport(db, body, { watchRoots: app.watchRoots, fetch: body.kind === 'music' ? mf : fetchImpl, agg });
    return reply.code(200).send(result);
  });
}
