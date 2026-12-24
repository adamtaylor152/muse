// Markers of a video file: its chapters, and the segments a viewer may want to skip (intro, credits, recap, preview).
// Chapters are read from the file with its tracks (streams.ts). A segment comes from a chapter's name ("Intro",
// "End Credits"), from detection, or from an admin, who can set or clear one; what an admin did is never overwritten.
import { stat } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { probeRaw, type FfprobeOutput } from './mediainfo.ts';
import { playableFile } from './video.ts';

export const SEGMENT_KINDS = ['intro', 'credits', 'recap', 'preview'] as const;
export type SegmentKind = typeof SEGMENT_KINDS[number];
export type Chapter = { startMs: number; endMs: number; title: string | null };
export type Segment = { kind: SegmentKind; startMs: number; endMs: number; source: 'file' | 'detected' | 'manual' };
/** `fixed`: the segment kinds an admin has set or cleared on this file, which nothing automatic touches. */
export type Markers = { chapters: Chapter[]; segments: Segment[]; fixed: SegmentKind[] };

/** The file's chapters as ffprobe lists them, in order; ones without a length are left out. */
export function chaptersOf(raw: FfprobeOutput): Chapter[] {
  return (raw.chapters ?? [])
    .map((c) => ({ startMs: Math.round(Number(c.start_time) * 1000), endMs: Math.round(Number(c.end_time) * 1000), title: c.tags?.title?.trim() || null }))
    .filter((c) => c.startMs >= 0 && c.endMs > c.startMs && c.endMs < 2 ** 31) // a time that is not a number fails these too
    .sort((a, b) => a.startMs - b.startMs)
    .filter((c, i, all) => i === 0 || c.startMs !== all[i - 1]!.startMs);
}

// How discs and encoders name these chapters. Whole names only: "Introduction to the case" is not an intro.
const NAMES: [SegmentKind, RegExp][] = [
  ['intro', /^(intro|opening|op|opening credits|opening titles|title sequence|main titles?|theme song)$/i],
  ['credits', /^(credits|end credits|closing credits|ending|ed|outro)$/i],
  ['recap', /^(recap|previously|previously on.*)$/i],
  ['preview', /^(preview|next time|next episode|next on.*)$/i],
];
/**
 * The segments that chapter names give, one per kind (the first). Guards against a name that means something else:
 * an intro or recap is short and in the first half; credits and a preview are short, in the second half, and the
 * last chapter or the one before it (a last act called "Ending" is not the credits).
 */
export function segmentsFromChapters(chapters: Chapter[]): Segment[] {
  const end = chapters.at(-1)?.endMs ?? 0;
  const found: Segment[] = [];
  for (const [i, c] of chapters.entries()) {
    const kind = NAMES.find(([, name]) => c.title && name.test(c.title))?.[0];
    if (!kind || found.some((s) => s.kind === kind)) continue;
    const early = kind === 'intro' || kind === 'recap';
    const length = c.endMs - c.startMs;
    if (early ? length > 5 * 60_000 || c.startMs > end / 2 : length > 15 * 60_000 || c.startMs < end / 2 || i < chapters.length - 2) continue;
    found.push({ kind, startMs: c.startMs, endMs: c.endMs, source: 'file' });
  }
  return found;
}

/**
 * Writes the segments that the file's stored chapters name, for the kinds no admin has fixed. A chapter's word beats
 * a detected segment of the same kind. Runs inside the caller's transaction.
 */
async function deriveSegments(c: pg.PoolClient | pg.Pool, fileId: string) {
  const { rows } = await c.query<Chapter>(`select start_ms as "startMs", end_ms as "endMs", title from file_marker where file_id = $1 and kind = 'chapter' order by start_ms`, [fileId]);
  const { rows: [file] } = await c.query<{ fixed: string[] }>(`select markers_fixed as fixed from file where id = $1`, [fileId]);
  const segments = segmentsFromChapters(rows).filter((s) => !file?.fixed.includes(s.kind));
  await c.query(`delete from file_marker where file_id = $1 and kind <> 'chapter' and (source = 'file' or (source = 'detected' and kind = any($2)))`, [fileId, segments.map((s) => s.kind)]);
  for (const s of segments) await c.query(`insert into file_marker (file_id, kind, start_ms, end_ms, source) values ($1, $2, $3, $4, 'file')`, [fileId, s.kind, s.startMs, s.endMs]);
}

/** Replaces a file's chapters with what ffprobe just reported, and the segments they name. Inside saveFileStreams' transaction. */
export async function saveChapters(c: pg.PoolClient, fileId: string, raw: FfprobeOutput) {
  await c.query(`delete from file_marker where file_id = $1 and kind = 'chapter'`, [fileId]);
  await c.query(
    `insert into file_marker (file_id, kind, start_ms, end_ms, title, source)
     select $1, 'chapter', m."startMs", m."endMs", m.title, 'file' from jsonb_to_recordset($2::jsonb) as m("startMs" int, "endMs" int, title text)`,
    [fileId, JSON.stringify(chaptersOf(raw))],
  );
  await deriveSegments(c, fileId);
  await c.query(`update file set chapters_read_at = now() where id = $1`, [fileId]);
}

/**
 * Reads the chapters of files whose tracks were read before Muse kept chapters, newest first, until `budgetMs` is
 * used up. A file that is not there to read (a library that is unplugged) is left for the next pass; one that is
 * there and cannot be read is marked as done: it is read again when it changes.
 * Answers whether to come straight back for more.
 */
export async function sweepChapters(db: pg.Pool, budgetMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  const left: string[] = []; // not there to read, or failed to save: not asked for again in this pass
  for (;;) {
    const { rows } = await db.query<{ id: string; path: string }>(
      `select id, path from file where streams_probed_at is not null and chapters_read_at is null and id <> all($1::uuid[]) order by imported_at desc limit 50`, [left]);
    for (const f of rows) {
      if (Date.now() >= deadline) return true;
      const raw = await probeRaw(f.path);
      if (!raw && !(await stat(f.path).then(() => true, () => false))) { left.push(f.id); continue; }
      const c = await db.connect();
      try {
        await c.query('begin');
        // Still the file that was listed, and not probed again meanwhile.
        if ((await c.query(`select 1 from file where id = $1 and path = $2 and chapters_read_at is null for update`, [f.id, f.path])).rowCount) {
          if (raw) await saveChapters(c, f.id, raw);
          else await c.query(`update file set chapters_read_at = now() where id = $1`, [f.id]);
        }
        await c.query('commit');
      } catch {
        await c.query('rollback').catch(() => undefined);
        left.push(f.id); // one file's trouble does not stop the rest
      } finally {
        c.release();
      }
    }
    if (rows.length < 50) return false;
  }
}

export async function markersOf(db: pg.Pool, fileId: string): Promise<Markers> {
  const { rows } = await db.query<{ kind: string; startMs: number; endMs: number; title: string | null; source: Segment['source'] }>(
    `select kind, start_ms as "startMs", end_ms as "endMs", title, source from file_marker where file_id = $1 order by start_ms`, [fileId]);
  const { rows: [file] } = await db.query<{ fixed: SegmentKind[] }>(`select markers_fixed as fixed from file where id = $1`, [fileId]);
  return {
    fixed: file?.fixed ?? [],
    chapters: rows.filter((r) => r.kind === 'chapter').map(({ startMs, endMs, title }) => ({ startMs, endMs, title })),
    segments: rows.filter((r) => r.kind !== 'chapter').map(({ kind, startMs, endMs, source }) => ({ kind: kind as SegmentKind, startMs, endMs, source })),
  };
}

export function markerRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, kind: { type: 'string', enum: SEGMENT_KINDS } } } as const;
  type Edit = { Params: { id: string; kind: SegmentKind } };
  // The file, for an admin; otherwise the answer to send. Someone who may not play the file is not told it exists.
  const editable = async (req: { user?: { roles: string[] }; params: { id: string } }) => {
    const file = await playableFile(db, req.user as Parameters<typeof playableFile>[1], req.params.id);
    if (!file) return { code: 404, error: 'File not found' } as const;
    return !req.user || req.user.roles.includes('admin') ? { file } : { code: 403, error: 'Only an admin can change this' } as const;
  };

  // A file's chapters and skippable segments, for any client that may play it.
  app.get<{ Params: { id: string } }>('/api/video/files/:id/markers', { schema: { params: { type: 'object', properties: { id: params.properties.id } } } }, async (req, reply) => {
    const file = await playableFile(db, req.user, req.params.id);
    return file ? markersOf(db, file.id) : reply.code(404).send({ error: 'File not found' });
  });

  // An admin sets where a segment starts and ends. It stays as set: detection and chapter names leave this kind alone.
  app.put<Edit & { Body: { startMs: number; endMs: number } }>('/api/video/files/:id/markers/:kind', {
    schema: { params, body: { type: 'object', required: ['startMs', 'endMs'], additionalProperties: false, properties: { startMs: { type: 'integer', minimum: 0 }, endMs: { type: 'integer', minimum: 1, maximum: 2_000_000_000 } } } },
  }, async (req, reply) => {
    const found = await editable(req);
    if (!found.file) return reply.code(found.code).send({ error: found.error });
    const { startMs, endMs } = req.body;
    if (endMs <= startMs) return reply.code(400).send({ error: 'A segment ends after it starts' });
    if (found.file.durationMs && endMs > found.file.durationMs + 1000) return reply.code(400).send({ error: 'That is past the end of the file' });
    await fix(found.file.id, req.params.kind, [startMs, endMs]);
    return markersOf(db, found.file.id);
  });

  // An admin clears a segment. It stays cleared, unless `auto` hands the kind back to chapter names and detection.
  app.delete<Edit & { Querystring: { auto?: boolean } }>('/api/video/files/:id/markers/:kind', {
    schema: { params, querystring: { type: 'object', additionalProperties: false, properties: { auto: { type: 'boolean' } } } },
  }, async (req, reply) => {
    const found = await editable(req);
    if (!found.file) return reply.code(found.code).send({ error: found.error });
    await fix(found.file.id, req.params.kind, null, req.query.auto);
    return markersOf(db, found.file.id);
  });

  async function fix(fileId: string, kind: SegmentKind, range: [number, number] | null, auto = false) {
    const c = await db.connect();
    try {
      await c.query('begin');
      await c.query(`select 1 from file where id = $1 for update`, [fileId]); // the same lock as a probe of the file
      await c.query(`delete from file_marker where file_id = $1 and kind = $2`, [fileId, kind]);
      // Handed back: detection looks at the file (and its season) again at its next pass.
      await c.query(`update file set markers_fixed = case when $3 then array_remove(markers_fixed, $2) else array_append(array_remove(markers_fixed, $2), $2) end,
                            markers_detected_at = case when $3 then null else markers_detected_at end where id = $1`, [fileId, kind, auto]);
      if (range) await c.query(`insert into file_marker (file_id, kind, start_ms, end_ms, source) values ($1, $2, $3, $4, 'manual')`, [fileId, kind, ...range]);
      if (auto) await deriveSegments(c, fileId);
      await c.query('commit');
    } catch (err) {
      await c.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }
}
