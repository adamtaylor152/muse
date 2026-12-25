// Intros and credits, found by ear: the same stretch of sound in two episodes of a season is the title sequence (near
// the start) or the credits (near the end). Each episode's first and last minutes are fingerprinted once with
// Chromaprint (ffmpeg decodes, fpcalc fingerprints), kept, and compared with its neighbours in the season.
// A chapter's name and an admin's correction both outrank what is found here (markers.ts).
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { setPriority } from 'node:os';
import { promisify } from 'node:util';
import type pg from 'pg';
import { analysed } from './analysis.ts';
import { resolveBin } from './bins.ts';
import { ffprobeAvailable } from './mediainfo.ts';

/** MUSE_MARKERS=off detects nothing (chapters are still read, and an admin can still set markers). */
export const markerDetectionEnabled = () => process.env.MUSE_MARKERS?.trim().toLowerCase() !== 'off';
let fpcalc: Promise<boolean> | undefined;
/** Whether detection can run here: it needs fpcalc (in Muse's image; elsewhere on PATH or at FPCALC) as well as ffmpeg. */
export const canDetectMarkers = async () =>
  (await ffprobeAvailable()) && (fpcalc ??= promisify(execFile)(resolveBin('fpcalc'), ['-version'], { timeout: 5000 }).then(() => true, () => false));

export const POINT_SEC = 1365 / 11025; // Chromaprint makes one point for every 1365 samples at 11025 Hz
// Each point is worked out from sixteen overlapping frames of 4096 samples, about 2.2 seconds of sound. A point that
// is only partly inside the shared stretch can still be close; one that is all inside is nearly identical (TIGHT_BITS).
// So a stretch runs from its first nearly identical point to this long after its last one starts.
const SPAN_MS = Math.round(((4096 + 15 * 1365) / 11025) * 1000);
const HEAD_SEC = 600, TAIL_SEC = 420;  // how much of each end is listened to (less for a short episode)
const MIN_SEC = 15;                    // shorter than this is a sting or a coincidence, not a segment
const MAX_INTRO_SEC = 240;             // longer than this is the same episode twice, or a recap episode
const GAP_SEC = 3.5;                   // a segment survives this long a stretch that does not match (a line spoken over the theme)
const MAX_BITS = 6;                    // two points are the same sound when at most this many of their 32 bits differ
const TIGHT_BITS = 2;                  // and wholly the same sound, not just overlapping it, at this many
const SNAP_MS = 3000;                  // a boundary this close to a chapter's edge is that edge

const bits = (x: number) => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
};

export type Run = { aStart: number; bStart: number; length: number };
/**
 * The longest stretch that two fingerprints share, in points, or null when it is shorter than `minPoints`.
 * Points that are exactly equal vote for how far apart the two stretches sit (few are, when the same theme starts at a
 * different fraction of a point in each file, so a handful of votes is enough; a wrong offset costs a walk and finds
 * nothing). The offsets with the most votes are then walked point by point, allowing small differences and short gaps.
 */
export function commonRun(a: Uint32Array, b: Uint32Array, minPoints = Math.round(MIN_SEC / POINT_SEC)): Run | null {
  const where = new Map<number, number[]>();
  b.forEach((v, j) => { const at = where.get(v); if (at) at.push(j); else where.set(v, [j]); });
  const votes = new Map<number, number>();
  a.forEach((v, i) => {
    const at = where.get(v);
    // A value that fills the other file (silence, a held tone) says nothing about where.
    if (at && at.length <= 40) for (const j of at) votes.set(j - i, (votes.get(j - i) ?? 0) + 1);
  });
  const shifts = [...votes].filter(([, n]) => n >= 3).sort((x, y) => y[1] - x[1]).slice(0, 12).flatMap(([d]) => [d - 1, d, d + 1]);
  const gap = Math.round(GAP_SEC / POINT_SEC);
  let best: Run | null = null;
  for (const d of new Set(shifts)) {
    const end = Math.min(a.length, b.length - d);
    // The points of the stretch being walked that match. A stray match just outside the shared stretch is within the
    // gap allowed, so each end is then drawn in to where matches are the rule (half of the next two seconds).
    // Then to its first and last nearly identical point: the ones before and after only overlap the stretch.
    let hits: number[] = [];
    const tight = new Set<number>();
    const dense = (from: number, to: number) => { let n = 0; for (const h of hits) if (h >= from && h < to) n++; return n >= 8; };
    const close = () => {
      while (hits.length && !(dense(hits[0]!, hits[0]! + 16) && tight.has(hits[0]!))) hits.shift();
      while (hits.length && !(dense(hits.at(-1)! - 15, hits.at(-1)! + 1) && tight.has(hits.at(-1)!))) hits.pop();
      const start = hits[0] ?? 0, length = hits.length ? hits.at(-1)! - start + 1 : 0;
      // Sound that does not change (silence between scenes) matches itself anywhere: not a segment.
      if (length >= minPoints && length > (best?.length ?? 0) && new Set(a.subarray(start, start + length)).size > length / 8) best = { aStart: start, bStart: start + d, length };
      hits = [];
      tight.clear();
    };
    for (let i = Math.max(0, -d); i < end; i++) {
      const differ = bits(a[i]! ^ b[i + d]!);
      if (differ > MAX_BITS) continue;
      if (hits.length && i - hits.at(-1)! > gap) close();
      hits.push(i);
      if (differ <= TIGHT_BITS) tight.add(i);
    }
    close();
  }
  return best;
}

/** Chromaprint's raw fingerprint of `lengthSec` of a file's first audio track from `startSec`, or null when it cannot be had. */
function fingerprint(path: string, startSec: number, lengthSec: number): Promise<Uint32Array | null> {
  return new Promise((done) => {
    // One thread each and the lowest priority: this runs behind everything else the machine is doing.
    const decode = spawn(resolveBin('ffmpeg'), ['-nostdin', '-v', 'error', '-threads', '1', '-ss', String(startSec), '-t', String(lengthSec), '-protocol_whitelist', 'file', '-i', path,
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', '11025', '-f', 'wav', '-'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10 * 60_000 });
    const print = spawn(resolveBin('fpcalc'), ['-raw', '-json', '-length', String(Math.ceil(lengthSec) + 1), '-'], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 10 * 60_000 });
    for (const child of [decode, print]) try { if (child.pid) setPriority(child.pid, 19); } catch { /* not allowed here: it runs at the usual priority */ }
    const kill = () => { decode.kill(); print.kill(); };
    process.once('exit', kill);
    decode.stdout.pipe(print.stdin).on('error', () => undefined); // fpcalc stopping early is not an error to report
    let out = '';
    print.stdout.on('data', (d: Buffer) => { out += d; });
    // Both must finish well: a decoder that stopped part way (a damaged file, the time limit) leaves fpcalc happy with
    // half the sound, and that must not be kept as the file's fingerprint.
    const ended = (child: ChildProcess) => new Promise<boolean>((r) => { child.on('error', () => r(false)); child.on('close', (code) => r(code === 0)); });
    void Promise.all([ended(decode), ended(print)]).then(([decoded, printed]) => {
      process.off('exit', kill);
      kill();
      try {
        const points = decoded && printed ? (JSON.parse(out) as { fingerprint?: number[] }).fingerprint : null;
        done(points?.length ? Uint32Array.from(points) : null);
      } catch { done(null); }
    });
    decode.on('error', () => print.kill());
    print.on('error', () => decode.kill());
  });
}

/** `version`: the file's size and date as this pass read them. Nothing is written for a file that has changed since. */
type Episode = { id: string; path: string; durationMs: number; episode: number; fixed: string[]; version: string };
const VERSION = `(size::text || ':' || coalesce(mtime::text, ''))`;
type Part = 'head' | 'tail';
type Heard = { startMs: number; points: Uint32Array };

/** What was heard of one end of a file: from the database, or listened to now and kept. Null when the file has no sound to read. */
async function heard(db: pg.Pool, file: Episode, part: Part): Promise<Heard | null> {
  const { rows: [kept] } = await db.query<{ startMs: number; points: Buffer }>(`select start_ms as "startMs", points from file_fingerprint where file_id = $1 and part = $2`, [file.id, part]);
  if (kept) return { startMs: kept.startMs, points: new Uint32Array(kept.points.buffer.slice(kept.points.byteOffset, kept.points.byteOffset + kept.points.byteLength)) };
  const total = file.durationMs / 1000;
  const length = Math.min(part === 'head' ? HEAD_SEC : TAIL_SEC, total * 0.3);
  const startMs = part === 'head' ? 0 : Math.round((total - length) * 1000);
  const points = await fingerprint(file.path, startMs / 1000, length);
  if (!points) return null;
  // ponytail: stored in this machine's byte order (little-endian on everything Muse runs on).
  await db.query(`insert into file_fingerprint (file_id, part, start_ms, points) select $1, $2, $3, $4 where exists (select 1 from file where id = $1 and ${VERSION} = $5) on conflict (file_id, part) do nothing`,
    [file.id, part, startMs, Buffer.from(points.buffer, points.byteOffset, points.byteLength), file.version]);
  return { startMs, points };
}

/**
 * Detects the intro and credits of every file of one season, and writes them where neither a chapter's name nor an
 * admin has spoken. Each episode is compared with its nearest other episodes (up to three) until one shares enough.
 */
export async function detectSeason(db: pg.Pool, files: Episode[]): Promise<number> {
  const runs = new Map<string, Run | null>();
  const ms = (points: number) => Math.round(points * POINT_SEC * 1000);
  let found = 0;
  for (const file of files) {
    const others = files.filter((o) => o.episode !== file.episode)
      .sort((x, y) => Math.abs(x.episode - file.episode) - Math.abs(y.episode - file.episode) || y.episode - x.episode).slice(0, 3);
    const { rows: chapters } = await db.query<{ startMs: number; endMs: number; kind: string; source: string }>(
      `select start_ms as "startMs", end_ms as "endMs", kind, source from file_marker where file_id = $1`, [file.id]);
    const edges = chapters.filter((c) => c.kind === 'chapter').flatMap((c) => [c.startMs, c.endMs]);
    const snap = (at: number) => edges.find((e) => Math.abs(e - at) <= SNAP_MS) ?? at;
    for (const [part, kind] of [['head', 'intro'], ['tail', 'credits']] as const) {
      // Fixed by an admin, or named by a chapter: not this pass's to decide.
      if (file.fixed.includes(kind) || chapters.some((c) => c.kind === kind && c.source !== 'detected')) continue;
      let segment: [number, number] | null = null;
      const mine = await heard(db, file, part);
      for (const other of mine ? others : []) {
        const [x, y] = file.id < other.id ? [file, other] : [other, file];
        const key = `${part}:${x.id}:${y.id}`;
        if (!runs.has(key)) {
          const theirs = await heard(db, other, part);
          const [a, b] = x === file ? [mine!, theirs] : [theirs, mine!];
          runs.set(key, a && b ? commonRun(a.points, b.points) : null);
          await new Promise((r) => setImmediate(r)); // between comparisons, let the server answer what is waiting
        }
        const run = runs.get(key);
        if (!run) continue;
        const start = mine!.startMs + ms(x === file ? run.aStart : run.bStart);
        const window = ms(mine!.points.length);
        // The whole of what was listened to matching is the same episode twice, not a segment.
        if (ms(run.length) + SPAN_MS > (kind === 'intro' ? MAX_INTRO_SEC * 1000 : window * 0.9)) continue;
        let [from, to] = [snap(start), snap(start + ms(run.length) + SPAN_MS)];
        if (from < 2000) from = 0; // a theme that opens the episode starts at its first frame
        if (file.durationMs - to < 10_000) to = Math.round(file.durationMs); // credits that run to the end, run to the end
        if (to - from >= MIN_SEC * 1000) segment = [from, to];
        break;
      }
      const c = await db.connect();
      try {
        await c.query('begin');
        // Under the file's lock, and only if no admin or chapter has spoken since this pass read the file.
        const { rows: [now] } = await c.query<{ fixed: string[] }>(`select markers_fixed as fixed from file where id = $1 and ${VERSION} = $2 for update`, [file.id, file.version]);
        if (now && !now.fixed.includes(kind) && !(await c.query(`select 1 from file_marker where file_id = $1 and kind = $2 and source <> 'detected'`, [file.id, kind])).rowCount) {
          await c.query(`delete from file_marker where file_id = $1 and kind = $2`, [file.id, kind]);
          if (segment) {
            await c.query(`insert into file_marker (file_id, kind, start_ms, end_ms, source) values ($1, $2, $3, $4, 'detected')`, [file.id, kind, ...segment]);
            found++;
          }
        }
        await c.query('commit');
      } catch (err) {
        await c.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    }
    await db.query(`update file set markers_detected_at = now() where id = $1 and ${VERSION} = $2`, [file.id, file.version]);
  }
  return found;
}

/**
 * The background pass: every season with an episode file that detection has not looked at (new, or changed on disk),
 * newest first, one season at a time, until `budgetMs` is used up. The whole season is gone over again, so the new
 * episode's neighbours can find in it what they could not find before; what was heard of them is not read again.
 * Answers whether seasons are still waiting. `added`: only what has just come in, where the library asks for that.
 * `go` is asked before each season: no ends the pass early. Passes (the task's, one for new files, one started by hand)
 * take turns, so a season is not listened to twice.
 */
let lastSweep: Promise<unknown> = Promise.resolve();
export function sweepMarkers(...args: Parameters<typeof sweep>): ReturnType<typeof sweep> {
  const next = lastSweep.then(() => sweep(...args));
  lastSweep = next.catch(() => undefined);
  return next;
}
async function sweep(db: pg.Pool, { budgetMs = 5 * 60_000, added = false, go = async () => true }: { budgetMs?: number; added?: number | false; go?: () => Promise<boolean> } = {}): Promise<{ seasons: number; found: number; remaining: boolean }> {
  const deadline = Date.now() + budgetMs;
  const episodes = `file f join unit u on u.id = f.unit_ids[1] and u.kind = 'episode' and u.numbering->'aired'->>'season' is not null
    where f.streams_probed_at is not null and f.chapters_read_at is not null and f.duration_ms > 60000
      and exists (select 1 from file_stream s where s.file_id = f.id and s.kind = 'audio')`;
  let seasons = 0, found = 0;
  for (;;) {
    const { rows: [next] } = await db.query<{ workId: string; season: number }>(
      `select f.work_id as "workId", (u.numbering->'aired'->>'season')::int as season from ${episodes} and f.markers_detected_at is null and ${analysed('markers', added)}
        group by 1, 2 order by max(f.imported_at) desc limit 1`);
    if (!next) return { seasons, found, remaining: false };
    if (Date.now() >= deadline || !(await go())) return { seasons, found, remaining: true };
    const { rows } = await db.query<Episode>(
      `select f.id, f.path, f.duration_ms::float8 as "durationMs", (u.numbering->'aired'->>'episode')::int as episode, f.markers_fixed as fixed, f.size::text || ':' || coalesce(f.mtime::text, '') as version
         from ${episodes} and f.work_id = $1 and (u.numbering->'aired'->>'season')::int = $2 order by 4, f.path`, [next.workId, next.season]);
    found += await detectSeason(db, rows);
    seasons++;
  }
}
