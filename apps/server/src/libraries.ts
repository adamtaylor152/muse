// Libraries: named groups of root folders of one kind. Per-library options, and later per-user access, hang off library.id.
import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { scopeFor, withinScope, type Scope } from './access.ts';
import { can } from './auth.ts';
import { getSetting, setSetting } from './jobs.ts';

export type LibraryKind = 'movie' | 'series' | 'music';
export type Library = {
  id: string; name: string; kind: LibraryKind;
  /** Where folders added without a library land. One per kind. */
  isDefault: boolean;
  works: number; createdAt: string; updatedAt: string;
  /** Admins only: settings, and where the library lives on disk. */
  options?: Record<string, unknown>;
  folders?: { id: string; path: string }[];
};

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const nameProp = { type: 'string', minLength: 1, maxLength: 120, pattern: '\\S' } as const;
/** What Muse reads. Other keys are stored and left alone. (`enum`, as a `boolean` would quietly turn null into false.) */
const optionsProp = { type: 'object', properties: { showOnHome: { enum: [true, false] }, showInSearch: { enum: [true, false] }, scan: { enum: ['live', 'periodic', 'manual'] }, previews: { enum: ['never', 'scheduled', 'added'] }, markers: { enum: ['never', 'scheduled', 'added'] } } } as const;
const MAX_OPTIONS_BYTES = 16 * 1024;
const optionsTooBig = (o?: Record<string, unknown>) => o !== undefined && Buffer.byteLength(JSON.stringify(o)) > MAX_OPTIONS_BYTES;

// `works` counts what the caller may see ($3 is their scope): a count over hidden titles says how many are hidden.
const SELECT = `
  select l.id, l.name, l.kind, l.is_default as "isDefault", l.options, l.created_at as "createdAt", l.updated_at as "updatedAt",
         (select count(*) from work w join root_folder r on r.id = w.root_folder_id where r.library_id = l.id and w.added_at is not null and w.status = 'active' and ${withinScope('$3')})::int as works,
         coalesce((select json_agg(json_build_object('id', r.id, 'path', r.path) order by r.path) from root_folder r where r.library_id = l.id), '[]') as folders
    from library l`;

const pgCode = (err: unknown) => (err as { code?: string }).code;

/** `admin` adds what members must not see: options and disk paths. */
export async function listLibraries(db: pg.Pool, opts: { id?: string; admin?: boolean; only?: string[] | null; scope?: Scope } = {}): Promise<Library[]> {
  // `only`: the libraries the caller is limited to (access.ts); null or absent = all.
  const { rows } = await db.query<Library>(
    `${SELECT} where ($1::uuid is null or l.id = $1) and ($2::text[] is null or l.id::text = any ($2)) order by l.kind, l.created_at, l.id`,
    [opts.id ?? null, opts.only ?? null, opts.scope ?? null],
  );
  return opts.admin ? rows : rows.map(({ folders: _folders, options: _options, ...rest }) => rest);
}

export function libraryRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  // Writes are admin-only through the auth guard (anything outside MEMBER_WRITES); reads hide options and disk paths from members.
  // Home from the library: the featured titles and rows on Home come from titles here, not from what is trending
  // elsewhere. One yes or no for the whole household; everyone signed in reads it, an admin sets it.
  // Never chosen: a server with no indexer and no download client cannot add what a catalogue would offer, so Home shows its own library.
  app.get('/api/settings/home', async () => {
    const chosen = await getSetting<boolean>(db, 'home.libraryOnly');
    if (typeof chosen === 'boolean') return { libraryOnly: chosen };
    const { rows: [r] } = await db.query<{ fetches: boolean }>(`select exists (select 1 from indexer) or exists (select 1 from download_client) as fetches`);
    return { libraryOnly: !r!.fetches };
  });
  app.put<{ Body: { libraryOnly: boolean } }>('/api/settings/home', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['libraryOnly'], properties: { libraryOnly: { type: 'boolean' } } } },
  }, async (req) => {
    await setSetting(db, 'home.libraryOnly', req.body.libraryOnly);
    return { libraryOnly: req.body.libraryOnly };
  });

  app.get('/api/libraries', async (req) => listLibraries(db, { admin: can(req.user, 'admin'), only: scopeFor(req.user)?.libraries, scope: scopeFor(req.user) }));

  app.get<{ Params: { id: string } }>('/api/libraries/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    const [library] = await listLibraries(db, { id: req.params.id, admin: can(req.user, 'admin'), only: scopeFor(req.user)?.libraries, scope: scopeFor(req.user) });
    return library ?? reply.code(404).send({ error: 'Library not found' });
  });

  app.post<{ Body: { name: string; kind: LibraryKind; options?: Record<string, unknown> } }>('/api/libraries', {
    schema: { body: { type: 'object', required: ['name', 'kind'], additionalProperties: false, properties: { name: nameProp, kind: { enum: ['movie', 'series', 'music'] }, options: optionsProp } } },
  }, async (req, reply) => {
    if (optionsTooBig(req.body.options)) return reply.code(400).send({ error: 'Library options are too large' });
    try {
      const { rows: [row] } = await db.query<{ id: string }>(
        `insert into library (name, kind, options) values ($1, $2, $3) returning id`,
        [req.body.name.trim(), req.body.kind, JSON.stringify(req.body.options ?? {})],
      );
      const [library] = await listLibraries(db, { id: row!.id, admin: true });
      return library ? reply.code(201).send(library) : reply.code(404).send({ error: 'Library not found' }); // deleted in between
    } catch (err) {
      if (pgCode(err) === '23505') return reply.code(409).send({ error: 'A library with that name already exists' });
      throw err;
    }
  });

  // `options` replaces the stored object; send the whole thing. A library's kind never changes: its folders are scanned as that kind.
  app.patch<{ Params: { id: string }; Body: { name?: string; options?: Record<string, unknown> } }>('/api/libraries/:id', {
    schema: { params: uuidParam, body: { type: 'object', additionalProperties: false, properties: { name: nameProp, options: optionsProp } } },
  }, async (req, reply) => {
    // Unknown properties (such as `kind`) are stripped by the schema, so an empty change is checked here.
    if (req.body.name === undefined && req.body.options === undefined) return reply.code(400).send({ error: 'Send a name or options to change' });
    if (optionsTooBig(req.body.options)) return reply.code(400).send({ error: 'Library options are too large' });
    try {
      const r = await db.query(
        `update library set name = coalesce($2, name), options = coalesce($3, options), updated_at = now() where id = $1`,
        [req.params.id, req.body.name?.trim() ?? null, req.body.options ? JSON.stringify(req.body.options) : null],
      );
      if (!r.rowCount) return reply.code(404).send({ error: 'Library not found' });
      if (req.body.options) (app as FastifyInstance & { watchRoots?: () => void }).watchRoots?.();
      const [library] = await listLibraries(db, { id: req.params.id, admin: true });
      return library ?? reply.code(404).send({ error: 'Library not found' }); // deleted in between
    } catch (err) {
      if (pgCode(err) === '23505') return reply.code(409).send({ error: 'A library with that name already exists' });
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>('/api/libraries/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    try {
      const r = await db.query(`delete from library where id = $1`, [req.params.id]);
      return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Library not found' });
    } catch (err) {
      if (pgCode(err) === '23503') return reply.code(409).send({ error: 'Move or remove this library’s folders first' });
      throw err;
    }
  });

  /** Move a root folder to another library of the same kind. */
  app.patch<{ Params: { id: string }; Body: { libraryId: string } }>('/api/root-folders/:id', {
    schema: { params: uuidParam, body: { type: 'object', required: ['libraryId'], additionalProperties: false, properties: { libraryId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can move root folders' });
    try {
      const { rows: [row] } = await db.query(
        `update root_folder set library_id = $2 where id = $1 returning id, path, kind, library_id as "libraryId"`,
        [req.params.id, req.body.libraryId],
      );
      if (row) (app as FastifyInstance & { watchRoots?: () => void }).watchRoots?.(); // its new library may be scanned another way
      return row ?? reply.code(404).send({ error: 'Folder not found' });
    } catch (err) {
      if (pgCode(err) === '23503') return libraryMismatch(db, req.body.libraryId, reply);
      throw err;
    }
  });
}

/** Answers a root_folder → library key violation: the library is gone (404) or is of another kind (400). */
export async function libraryMismatch(db: pg.Pool, libraryId: string, reply: FastifyReply) {
  const { rowCount } = await db.query(`select 1 from library where id = $1`, [libraryId]);
  return rowCount
    ? reply.code(400).send({ error: 'Pick a library of the same kind as the folder' })
    : reply.code(404).send({ error: 'Library not found' });
}
