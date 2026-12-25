// Scrub previews ("trickplay"): a small picture of a film every ten seconds, tiled into JPEG sheets, so a player can
// show where a seek will land. Made by ffmpeg from keyframes only (minutes for a film, not the hours a full decode
// takes), kept in Muse's cache folder: one folder per file, described by its index.json. Nothing is stored in the
// database, so an emptied cache simply fills again.
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { analysed, mayAnalyseNow } from './analysis.ts';
import { resolveBin } from './bins.ts';
import { cacheDir } from './paths.ts';
import { playbackRefusal } from './playback-policy.ts';
import { canTonemap, TONEMAP } from './transcode.ts';
import { playableFile, streamsFor, type PlayableFile } from './video.ts';

const INTERVAL_SEC = 10, COLS = 10, ROWS = 10, WIDTH = 240;
const RETRY_MS = 24 * 60 * 60_000;
/** What a client needs to find a picture: number `i` (time / intervalSec, at most count - 1) is on sheet `i / (cols * rows)`, counted along its rows. */
export type Trickplay = { intervalSec: number; width: number; height: number; cols: number; rows: number; sheets: number; count: number };
type Source = { id: string; path: string; size: number | null; durationMs: number | null };

/** MUSE_TRICKPLAY=off makes none (it reads every video file once, in the background and when a title is first played). */
export const trickplayEnabled = () => process.env.MUSE_TRICKPLAY?.trim().toLowerCase() !== 'off';
// In the folder: `<file id>/` (index.json and the sheets) once made, `<file id>.failed` (an empty file, its date the
// time) for a file that could not be read, `<file id>.<process id>.tmp/` while one is being made.
const root = () => join(cacheDir(), 'trickplay');
const dirOf = (fileId: string) => join(root(), fileId);
const failed = (fileId: string) => join(root(), `${fileId}.failed`);
const age = async (path: string) => Date.now() - ((await stat(path).catch(() => null))?.mtimeMs ?? 0);
/** A file's previews, unless they were made from an earlier version of it (it was converted or replaced in place). */
export const trickplayOf = async (file: { id: string; size: number | null }): Promise<Trickplay | null> => {
  try {
    const { size, ...index } = JSON.parse(await readFile(join(dirOf(file.id), 'index.json'), 'utf8')) as Trickplay & { size: number | null };
    return index.sheets > 0 && size === file.size ? index : null;
  } catch { return null; }
};

const run = (bin: 'ffmpeg' | 'ffprobe', args: string[]) => new Promise<string | null>((done) => {
  const child = spawn(resolveBin(bin), args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60 * 60_000 });
  const kill = () => child.kill();
  process.once('exit', kill); // not left running after Muse stops
  let out = '';
  child.stdout.on('data', (d: Buffer) => { out += d; });
  child.on('error', () => done(null));
  child.on('close', (code) => { process.off('exit', kill); done(code === 0 ? out : null); });
});

async function generate(file: Source, hdr: boolean): Promise<Trickplay | null> {
  const dir = dirOf(file.id), tmp = `${dir}.${process.pid}.tmp`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  // One picture for every ten seconds of the file's length, started or whole: where the keyframes run out before the
  // end, the last picture is repeated, so no time on the bar is without one.
  const count = file.durationMs ? Math.max(1, Math.ceil(file.durationMs / 1000 / INTERVAL_SEC)) : null;
  // Fewer frames first (round=up: each picture is the last keyframe at or before its time, not the nearest), then smaller (by the shape it is shown in, not the shape it is stored in), then HDR to
  // ordinary colours where this ffmpeg can, then onto the sheet. ponytail: a portrait video gets tall pictures.
  const filters = [
    `fps=1/${INTERVAL_SEC}:round=up:eof_action=pass`, `scale=w=${WIDTH}:h=trunc(${WIDTH}/dar/2)*2`, 'setsar=1', ...(hdr && await canTonemap() ? [TONEMAP] : []),
    ...(count ? ['tpad=stop_mode=clone:stop=-1', `trim=end_frame=${count}`] : []), `tile=${COLS}x${ROWS}`,
  ].join(',');
  const made = await run('ffmpeg', ['-nostdin', '-v', 'error', '-skip_frame', 'nokey', '-protocol_whitelist', 'file', '-i', file.path, '-map', '0:V:0', '-an', '-sn', '-dn',
    '-vf', filters, '-q:v', '6', '-start_number', '0', join(tmp, '%d.jpg')]);
  const sheets = made === null ? 0 : (await readdir(tmp)).length;
  // A sheet is cols by rows pictures, the last one padded out, so its own size says how big a picture is.
  const size = sheets ? (await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', join(tmp, '0.jpg')]))?.trim().split(',').map(Number) : null;
  if (size?.length !== 2 || !size.every((n) => n > 0)) {
    await rm(tmp, { recursive: true, force: true });
    // Marked, so it is not tried on every play, but only while the file is there to read: a library that is
    // unplugged is not a file that cannot be read.
    if (await stat(file.path).then(() => true, () => false)) await writeFile(failed(file.id), '');
    return null;
  }
  const index: Trickplay = { intervalSec: INTERVAL_SEC, width: size[0]! / COLS, height: size[1]! / ROWS, cols: COLS, rows: ROWS, sheets, count: count ?? sheets * COLS * ROWS };
  await writeFile(join(tmp, 'index.json'), JSON.stringify({ ...index, size: file.size }));
  await rm(dir, { recursive: true, force: true });
  await rename(tmp, dir);
  await rm(failed(file.id), { force: true });
  return index;
}

/** Whether a file that has no previews may get them by waiting: not while they are turned off, nor for a day after it could not be read. */
export const trickplayComing = async (fileId: string) => trickplayEnabled() && await age(failed(fileId)) > RETRY_MS;

// One film at a time, however many are asked for.
let last: Promise<unknown> = Promise.resolve();
const queued = new Map<string, Promise<Trickplay | null>>();
/** Makes a file's previews unless they exist, are being made, or failed in the last day. `go` is asked when its turn comes: a no leaves it for later. */
export function makeTrickplay(db: pg.Pool, file: Source, go = async () => true): Promise<Trickplay | null> {
  let job = queued.get(file.id);
  if (!job) {
    job = last.then(async () => {
      const have = await trickplayOf(file);
      if (have || !(await trickplayComing(file.id)) || !(await go())) return have;
      const { rows: [video] } = await db.query<{ hdr: string[] }>(`select hdr from file_stream where file_id = $1 and kind = 'video' order by idx limit 1`, [file.id]);
      return video ? generate(file, video.hdr.length > 0) : null;
    }).catch(() => null).finally(() => queued.delete(file.id));
    queued.set(file.id, job);
    last = job;
  }
  return job;
}

/**
 * The background pass: previews for every video file that has none (one that could not be read is tried again a day
 * later), newest first, until `budgetMs` is used up; and what is left of files that no longer exist, or of a server
 * that stopped part way, removed. Answers whether files are still waiting. `added`: only what has just come in, where
 * the library asks for that. `go` is asked before each file: no ends the pass early.
 * ponytail: lists every video file each run and looks for its folder; a column on `file` if a library gets big enough
 * to notice. A file changed in place is only noticed when it is next played. Two Muse servers with different
 * databases must not share a cache folder: each would clear the other's previews.
 */
export async function sweepTrickplay(db: pg.Pool, { budgetMs = 5 * 60_000, added = false, go = async () => true }: { budgetMs?: number; added?: number | false; go?: () => Promise<boolean> } = {}): Promise<{ made: number; remaining: boolean }> {
  const deadline = Date.now() + budgetMs;
  const { rows } = await db.query<Omit<Source, 'path'> & { path: string | null }>(
    `select f.id, f.size::float8 as size, f.duration_ms::float8 as "durationMs",
            case when f.streams_probed_at is not null and exists (select 1 from file_stream s where s.file_id = f.id and s.kind = 'video') and ${analysed('previews', added)} then f.path end as path
       from file f order by f.imported_at desc`);
  const ids = new Set(rows.map((r) => r.id));
  const have = new Set<string>();
  for (const name of await readdir(root()).catch(() => [])) {
    const [id, ...rest] = name.split('.');
    const kind = rest.at(-1);
    // Not in the list: gone, unless it was added (and played) since the list was read.
    const gone = () => db.query(`select 1 from file where id::text = $1`, [id]).then((r) => !r.rowCount);
    if ((!ids.has(id!) && await gone()) || (kind === 'tmp' && await age(join(root(), name)) > 2 * 60 * 60_000)) await rm(join(root(), name), { recursive: true, force: true });
    else if (!ids.has(id!)) continue;
    else if (!kind || (kind === 'failed' && await age(join(root(), name)) < RETRY_MS)) have.add(id!);
  }
  let made = 0;
  for (const f of rows) {
    if (!f.path || have.has(f.id)) continue;
    if (Date.now() >= deadline || !(await go())) return { made, remaining: true };
    // A disk that is away: passed over without starting ffmpeg, so the pass gets to the files that are there.
    if (!(await stat(f.path).catch(() => null))) continue;
    if (await makeTrickplay(db, { ...f, path: f.path }, go)) made++;
    else if (!(await go())) return { made, remaining: true };
  }
  return { made, remaining: false };
}

export function trickplayRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const id = { type: 'string', format: 'uuid' } as const;
  // Pictures of a film are part of playing it: the same file check, and the same playback rules (hours, home only, …).
  const refused = (req: FastifyRequest, reply: FastifyReply, file: PlayableFile) => {
    const why = playbackRefusal(req, req.user, { file });
    return why ? reply.code(403).send({ error: why, code: 'playback-policy' }) : undefined;
  };
  // Where a file's previews are, for any client that may play it. Not made yet: asking starts them, and says whether
  // asking again is worth it.
  app.get<{ Params: { id: string } }>('/api/video/files/:id/trickplay', { schema: { params: { type: 'object', properties: { id } } } }, async (req, reply) => {
    const found = await streamsFor(db, req.user, req.params.id); // its tracks are read now if they never were
    if (!found) return reply.code(404).send({ error: 'File not found' });
    const { file, streams } = found;
    const no = refused(req, reply, file);
    if (no) return no;
    const have = await trickplayOf(file);
    // `v` changes when the pictures are made again (the file changed), so a sheet a client kept is not shown for the new ones.
    if (have) return { ready: true, ...have, sheetUrl: `/api/video/files/${file.id}/trickplay/{n}.jpg?v=${file.size ?? 0}` };
    const pending = streams.some((s) => s.kind === 'video') && await trickplayComing(file.id) && await mayAnalyseNow(db, 'previews', file.id);
    if (pending) void makeTrickplay(db, file);
    return { ready: false, pending };
  });
  app.get<{ Params: { id: string; n: number } }>('/api/video/files/:id/trickplay/:n.jpg', { schema: { params: { type: 'object', properties: { id, n: { type: 'integer', minimum: 0, maximum: 9999 } } } } }, async (req, reply) => {
    const file = await playableFile(db, req.user, req.params.id);
    const have = file && await trickplayOf(file);
    if (!file || !have || req.params.n >= have.sheets) return reply.code(404).send({ error: 'Not found' });
    return refused(req, reply, file) ?? reply.type('image/jpeg').header('cache-control', 'private, max-age=86400').send(createReadStream(join(dirOf(file.id), `${req.params.n}.jpg`)));
  });
}
