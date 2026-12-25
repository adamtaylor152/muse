// Per-stream media facts (file_stream) and a keyframe index (file_keyframes), filled from ffprobe at scan time and by a
// background sweep, so playback can choose tracks and cut segments without probing at play time.
import { analyseAdded } from './analysis.ts';
import { extraName } from './extras.ts';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { resolveBin } from './bins.ts';
import {
  ffprobeAvailable, isAtmos, isPictureStream, isTextSubtitle, parseFfprobeOutput, probeRaw, videoHdr,
  type FfprobeOutput, type FfprobeStream, type MediaInfo, type ProbeRunner,
} from './mediainfo.ts';
import { withinAllowed, type Allowed } from './library.ts';
import { scopeFor } from './access.ts';
import { saveChapters } from './markers.ts';

export type FileStream = {
  /** The stream's index in the container, as ffmpeg addresses it. */
  idx: number;
  kind: 'video' | 'audio' | 'subtitle';
  codec: string | null; profile: string | null; level: number | null;
  language: string | null; title: string | null;
  isDefault: boolean; isForced: boolean;
  bitRate: number | null;
  width: number | null; height: number | null; bitDepth: number | null; frameRate: number | null;
  pixFmt: string | null; colorTransfer: string | null; colorPrimaries: string | null;
  hdr: string[]; dvProfile: number | null;
  channels: number | null; channelLayout: string | null; sampleRate: number | null; atmos: boolean;
  isText: boolean | null; isHearingImpaired: boolean;
};

/** Lists a file's keyframe times in seconds for one stream, or null when it cannot be read. */
export type KeyframeRunner = (filePath: string, streamIdx: number) => Promise<number[] | null>;

const num = (v: unknown) => {
  const n = Number(v);
  return v !== undefined && v !== null && v !== '' && Number.isFinite(n) ? n : null;
};
const int = (v: unknown) => { const n = num(v); return n === null ? null : Math.round(n); };
const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** "24000/1001" → 23.976 */
function frameRate(s: FfprobeStream): number | null {
  for (const raw of [s.avg_frame_rate, s.r_frame_rate]) {
    const [a, b] = (raw ?? '').split('/').map(Number);
    if (a && Number.isFinite(a)) {
      const fps = b ? a / b : a;
      if (fps > 0 && fps < 1000) return Math.round(fps * 1000) / 1000;
    }
  }
  return null;
}

function bitDepth(s: FfprobeStream): number | null {
  const raw = int(s.bits_per_raw_sample) || int(s.bits_per_sample);
  if (raw) return raw;
  if (s.codec_type !== 'video' || !s.pix_fmt) return null;
  const m = s.pix_fmt.match(/(?:p|p0|gray)(\d\d)(?:le|be)?$/); // yuv420p10le, p010le, gray10le → 10; nv12, yuv420p → 8
  return m ? Number(m[1]) : 8;
}

/** One entry per playable video, audio and subtitle stream, in container order. Cover art, attachments and data are left out. */
export function parseStreams(raw: FfprobeOutput): FileStream[] {
  const out: FileStream[] = [];
  const all = raw.streams ?? [];
  all.forEach((s, position) => {
    const kind = s.codec_type;
    if ((kind !== 'video' && kind !== 'audio' && kind !== 'subtitle') || isPictureStream(s, all)) return;
    const tags = Object.fromEntries(Object.entries(s.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const language = text(tags.language)?.toLowerCase() ?? null;
    const video = kind === 'video';
    const audio = kind === 'audio';
    out.push({
      idx: s.index ?? position,
      kind,
      codec: text(s.codec_name)?.toLowerCase() ?? null,
      profile: text(s.profile),
      level: video && (s.level ?? -99) > 0 ? s.level! : null,
      language: language === 'und' ? null : language,
      title: text(tags.title),
      isDefault: Boolean(s.disposition?.default),
      isForced: Boolean(s.disposition?.forced),
      bitRate: int(s.bit_rate) ?? int(tags.bps),
      width: video ? int(s.width) : null,
      height: video ? int(s.height) : null,
      bitDepth: bitDepth(s),
      frameRate: video ? frameRate(s) : null,
      pixFmt: video ? text(s.pix_fmt) : null,
      colorTransfer: video ? text(s.color_transfer) : null,
      colorPrimaries: video ? text(s.color_primaries) : null,
      hdr: video ? videoHdr(s) ?? [] : [],
      dvProfile: video ? int(s.side_data_list?.find((d) => d.dv_profile !== undefined)?.dv_profile) : null,
      channels: audio ? int(s.channels) : null,
      channelLayout: audio ? text(s.channel_layout) : null,
      sampleRate: audio ? int(s.sample_rate) : null,
      atmos: audio && isAtmos(s),
      isText: kind === 'subtitle' ? isTextSubtitle(s.codec_name) : null,
      isHearingImpaired: Boolean(s.disposition?.hearing_impaired),
    });
  });
  return out;
}

export const STREAM_COLS = `idx, kind, codec, profile, level, language, title, is_default as "isDefault", is_forced as "isForced",
  bit_rate::float8 as "bitRate", width, height, bit_depth as "bitDepth", frame_rate as "frameRate", pix_fmt as "pixFmt",
  color_transfer as "colorTransfer", color_primaries as "colorPrimaries", hdr, dv_profile as "dvProfile",
  channels, channel_layout as "channelLayout", sample_rate as "sampleRate", atmos, is_text as "isText",
  is_hearing_impaired as "isHearingImpaired"`;

/**
 * Replaces a file's stream rows with what ffprobe just reported. The keyframe index is left alone: a file that changed
 * on disk has already lost it (the file_streams_stale trigger), and re-probing an unchanged file must not throw away
 * an index that took a full read of the file to build. Returns null when the file row is gone.
 */
export async function saveFileStreams(db: pg.Pool, fileId: string, raw: FfprobeOutput): Promise<FileStream[] | null> {
  const streams = parseStreams(raw);
  const duration = num(raw.format?.duration);
  const hasVideo = streams.some((s) => s.kind === 'video');
  const c = await db.connect();
  try {
    await c.query('begin');
    // One writer per file at a time (a scan and the sweep can both reach it).
    if (!(await c.query(`select 1 from file where id = $1 for update`, [fileId])).rowCount) {
      await c.query('rollback');
      return null;
    }
    await c.query(`delete from file_stream where file_id = $1`, [fileId]);
    await c.query(
      `insert into file_stream (file_id, idx, kind, codec, profile, level, language, title, is_default, is_forced, bit_rate,
         width, height, bit_depth, frame_rate, pix_fmt, color_transfer, color_primaries, hdr, dv_profile,
         channels, channel_layout, sample_rate, atmos, is_text, is_hearing_impaired)
       select $1, s.idx, s.kind, s.codec, s.profile, s.level, s.language, s.title, s."isDefault", s."isForced", s."bitRate",
         s.width, s.height, s."bitDepth", s."frameRate", s."pixFmt", s."colorTransfer", s."colorPrimaries", s.hdr, s."dvProfile",
         s.channels, s."channelLayout", s."sampleRate", s.atmos, s."isText", s."isHearingImpaired"
       from jsonb_to_recordset($2::jsonb) as s(idx int, kind text, codec text, profile text, level int, language text, title text,
         "isDefault" boolean, "isForced" boolean, "bitRate" bigint, width int, height int, "bitDepth" int, "frameRate" real,
         "pixFmt" text, "colorTransfer" text, "colorPrimaries" text, hdr text[], "dvProfile" int, channels int,
         "channelLayout" text, "sampleRate" int, atmos boolean, "isText" boolean, "isHearingImpaired" boolean)
       on conflict (file_id, idx) do nothing`,
      [fileId, JSON.stringify(streams)],
    );
    await saveChapters(c, fileId, raw);
    // No video stream (music, audio-only): there are no keyframes to index, so the file is complete now.
    if (!hasVideo) await c.query(`delete from file_keyframes where file_id = $1`, [fileId]);
    await c.query(
      `update file set streams_probed_at = now(), stream_probe_failed_at = null, stream_probe_failures = 0, duration_ms = $2,
              keyframes_indexed_at = case when $3 then keyframes_indexed_at else now() end
        where id = $1`,
      [fileId, duration !== null && duration > 0 ? Math.round(duration * 1000) : null, hasVideo],
    );
    await c.query('commit');
  } catch (err) {
    await c.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
  if (hasVideo) await analyseAdded(db, fileId).catch(() => undefined); // the task finds it later all the same
  return streams;
}

/**
 * Probes one file, stores its stream rows and returns the summary MediaInfo that file.facts keeps. A failure to store
 * the rows does not fail the probe: the sweep comes back for them.
 */
export async function probeFileStreams(db: pg.Pool, file: { id: string; path: string }, runner?: ProbeRunner): Promise<MediaInfo | null> {
  const raw = await probeRaw(file.path, runner);
  if (!raw) return null;
  await saveFileStreams(db, file.id, raw).catch(() => undefined);
  return parseFfprobeOutput(raw);
}

/** MUSE_KEYFRAME_INDEX=off skips the background keyframe pass (it reads every video file once); tracks are still read. */
export const keyframeIndexEnabled = () => process.env.MUSE_KEYFRAME_INDEX !== 'off';

// ponytail: lists every packet of the video stream, so ffprobe reads the whole file once (minutes for a large remux on a
// slow disk). It runs in the background, one file at a time, newest files first; read the container's own cue/sample
// tables, or index on first play, if that hurts.
const defaultKeyframeRunner: KeyframeRunner = (filePath, streamIdx) => new Promise((resolve) => {
  const child = spawn(
    resolveBin('ffprobe'),
    ['-v', 'error', '-select_streams', String(streamIdx), '-show_entries', 'packet=pts_time,dts_time,flags:format=start_time', '-of', 'csv=p=1', '-protocol_whitelist', 'file', filePath],
    { stdio: ['ignore', 'pipe', 'ignore'], timeout: 30 * 60_000 },
  );
  const kill = () => child.kill();
  process.once('exit', kill); // do not leave a half-hour read running after Muse stops
  const times: number[] = [];
  let start = 0;
  createInterface({ input: child.stdout }).on('line', (line) => {
    const [section, a, b, flags] = line.split(',');
    if (section === 'format') { start = Number(a) || 0; return; }
    if (section !== 'packet' || !flags?.startsWith('K')) return;
    const t = Number.isFinite(Number(a)) ? Number(a) : Number(b); // some containers (AVI, some TS) carry no pts: use dts
    if (Number.isFinite(t)) times.push(t);
  });
  const done = (ok: boolean) => {
    process.off('exit', kill);
    // Transport streams start at an arbitrary clock value; times are kept from the start of the file.
    resolve(ok && times.length ? times.map((t) => t - start) : null);
  };
  child.on('error', () => done(false));
  child.on('close', (code) => done(code === 0));
});

/** Seconds → ascending, de-duplicated, non-negative milliseconds. */
export const keyframeMs = (seconds: number[]) =>
  [...new Set(seconds.map((t) => Math.max(0, Math.round(t * 1000))))].sort((a, b) => a - b);

async function indexKeyframes(db: pg.Pool, file: { id: string; path: string; probedAt: string }, runner: KeyframeRunner): Promise<boolean> {
  const { rows: [video] } = await db.query<{ idx: number }>(
    `select idx from file_stream where file_id = $1 and kind = 'video' order by is_default desc, idx limit 1`, [file.id],
  );
  if (!video) {
    await db.query(`update file set keyframes_indexed_at = now() where id = $1 and streams_probed_at = $2::timestamptz`, [file.id, file.probedAt]);
    return true;
  }
  const seconds = await runner(file.path, video.idx).catch(() => null);
  if (!seconds?.length) return false;
  // Guarded on the probe this pass started from: a file replaced (and even re-probed) while ffprobe was reading it
  // keeps waiting for an index of its own.
  await db.query(
    `with done as (
       update file set keyframes_indexed_at = now(), stream_probe_failed_at = null, stream_probe_failures = 0
        where id = $1 and streams_probed_at = $4::timestamptz returning id
     )
     insert into file_keyframes (file_id, stream_idx, pts_ms) select id, $2, $3::int[] from done
     on conflict (file_id) do update set stream_idx = excluded.stream_idx, pts_ms = excluded.pts_ms, indexed_at = now()`,
    [file.id, video.idx, keyframeMs(seconds), file.probedAt],
  );
  return true;
}

/**
 * A file's keyframe times for its video stream, or null when they cannot be had.
 * ponytail: a file the background pass has not reached is read now, while the player waits (see defaultKeyframeRunner).
 */
const indexing = new Map<string, Promise<unknown>>(); // reads under way
const unreadable = new Map<string, number>(); // file id -> when it may be tried again
export async function keyframesOf(db: pg.Pool, file: { id: string; path: string }): Promise<{ streamIdx: number; ptsMs: number[] } | null> {
  const read = async () => (await db.query<{ streamIdx: number; ptsMs: number[] }>(`select stream_idx as "streamIdx", pts_ms as "ptsMs" from file_keyframes where file_id = $1`, [file.id])).rows[0] ?? null;
  const have = await read();
  if (have) return have;
  const { rows: [f] } = await db.query<{ probedAt: string | null }>(`select streams_probed_at::text as "probedAt" from file where id = $1`, [file.id]);
  if (!f?.probedAt || !keyframeIndexEnabled()) return null;
  // One read of a file at a time, however many players ask; a file that could not be read is not tried again for ten minutes.
  if (!indexing.has(file.id)) {
    const probedAt = f.probedAt;
    if ((unreadable.get(file.id) ?? 0) > Date.now()) return null;
    // Two files are read at a time for players that are waiting. A third plays without an index straight away
    // (nobody waits behind someone else's file) and the background pass reaches it later.
    if (indexing.size >= 2) return null;
    indexing.set(file.id, indexKeyframes(db, { ...file, probedAt }, defaultKeyframeRunner).catch(() => false).then((ok) => {
      indexing.delete(file.id);
      if (ok) return void unreadable.delete(file.id);
      unreadable.set(file.id, Date.now() + 10 * 60_000);
      for (const [id, until] of unreadable) if (until <= Date.now() || unreadable.size > 1000) unreadable.delete(id);
    }));
  }
  await indexing.get(file.id);
  return read();
}

export type StreamSweep = { probed: number; keyframed: number; failed: number; remaining: number };

/**
 * Backfill and catch-all: gives every file that lacks them stream rows and a keyframe index, whichever code path added
 * it, newest files first. Stream probes (fast) all go before keyframe indexing (slow). Stops after `budgetMs`;
 * `remaining` says whether to come back. A file ffprobe cannot read waits an hour, then twice as long after each
 * further failure (up to about ten days).
 */
export async function sweepFileStreams(
  db: pg.Pool,
  opts: { budgetMs?: number; batch?: number; probe?: ProbeRunner; keyframes?: KeyframeRunner | false } = {},
): Promise<StreamSweep> {
  const res: StreamSweep = { probed: 0, keyframed: 0, failed: 0, remaining: 0 };
  const deadline = Date.now() + (opts.budgetMs ?? 60_000);
  const keyframes = opts.keyframes === false ? null : opts.keyframes ?? (keyframeIndexEnabled() ? defaultKeyframeRunner : null);
  const DUE = `(f.stream_probe_failed_at is null or f.stream_probe_failed_at < now() - interval '1 hour' * power(2, least(f.stream_probe_failures, 9) - 1))`;
  const UNPROBED = `f.streams_probed_at is null and ${DUE}`;
  const UNINDEXED = `f.streams_probed_at is not null and f.keyframes_indexed_at is null and ${DUE}`;
  const failed = async (id: string) => {
    res.failed++;
    await db.query(`update file set stream_probe_failed_at = now(), stream_probe_failures = stream_probe_failures + 1 where id = $1`, [id]);
  };
  // Each file is tried once per run, so one that cannot finish now (replaced while being read) does not spin the loop.
  const tried: string[] = [];
  // probedAt as text: a JS Date would drop the microseconds the keyframe guard compares.
  const pending = (where: string) => db.query<{ id: string; path: string; probedAt: string }>(
    `select f.id, f.path, f.streams_probed_at::text as "probedAt" from file f
      where ${where} and f.id <> all ($2::uuid[]) order by f.imported_at desc limit $1`,
    [opts.batch ?? 25, tried],
  );
  while (Date.now() < deadline) {
    let { rows } = await pending(UNPROBED);
    const probing = rows.length > 0;
    if (!probing && keyframes) ({ rows } = await pending(UNINDEXED));
    if (!rows.length) break;
    for (const file of rows) {
      if (Date.now() >= deadline) break;
      if (!probing) tried.push(file.id);
      try {
        if (probing) {
          const raw = await probeRaw(file.path, opts.probe);
          if (!raw) { await failed(file.id); continue; }
          if (await saveFileStreams(db, file.id, raw)) res.probed++;
          else tried.push(file.id); // deleted meanwhile
        } else if (await indexKeyframes(db, file, keyframes!)) {
          res.keyframed++;
        } else {
          await failed(file.id);
        }
      } catch {
        await failed(file.id).catch(() => undefined);
      }
    }
  }
  res.remaining = (await db.query<{ n: number }>(
    `select count(*)::int as n from (select 1 from file f where (${UNPROBED}) or (${keyframes ? UNINDEXED : 'false'}) limit 10000) x`,
  )).rows[0]!.n;
  return res;
}

/** The `index-streams` job: a sweep per run, asking to be run again while files are waiting and progress is being made. */
export async function indexStreamsJob(db: pg.Pool, opts: Parameters<typeof sweepFileStreams>[1] = {}): Promise<void | { rescheduleAfterMs: number }> {
  if (!opts.probe && !(await ffprobeAvailable())) return;
  const res = await sweepFileStreams(db, opts);
  if (res.remaining > 0 && res.probed + res.keyframed > 0) return { rescheduleAfterMs: 1000 };
}

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

type FileStreams = {
  fileId: string; workId: string; unitIds: string[]; durationMs: number | null; probedAt: string | null;
  /** Set when the file is an extra of its title (a trailer, a featurette), with the name to show for it. */
  extra: string | null; name: string | null;
  streams: FileStream[];
  keyframes: { streamIndex: number; count: number; indexedAt: string } | null;
};

async function fileStreams(db: pg.Pool, where: 'f.id = $1' | 'f.work_id = $1', id: string, allowed: Allowed): Promise<FileStreams[]> {
  const { rows } = await db.query<FileStreams & { path: string }>(
    `select f.id as "fileId", f.work_id as "workId", f.unit_ids as "unitIds", f.duration_ms::float8 as "durationMs",
            f.streams_probed_at as "probedAt", f.size::float8 as size, f.extra, f.path,
            coalesce((select json_agg(s order by s.idx) from (select ${STREAM_COLS} from file_stream where file_id = f.id) s), '[]') as streams,
            (select json_build_object('streamIndex', k.stream_idx, 'count', cardinality(k.pts_ms), 'indexedAt', k.indexed_at)
               from file_keyframes k where k.file_id = f.id) as keyframes
       from file f join work w on w.id = f.work_id
      where ${where} and ${withinAllowed('$2')}
      order by f.path`,
    [id, allowed],
  );
  // The path stays on the server: only the extra's own name goes out.
  return rows.map(({ path, ...f }) => ({ ...f, name: f.extra ? extraName(path) : null }));
}

export function streamRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  app.get<{ Params: { id: string } }>('/api/files/:id/streams', { schema: { params: uuidParam } }, async (req, reply) => {
    const [file] = await fileStreams(db, 'f.id = $1', req.params.id, scopeFor(req.user));
    return file ?? reply.code(404).send({ error: 'File not found' });
  });

  app.get<{ Params: { id: string } }>('/api/works/:id/streams', { schema: { params: uuidParam } }, async (req) =>
    fileStreams(db, 'f.work_id = $1', req.params.id, scopeFor(req.user)));

  app.get<{ Params: { id: string } }>('/api/files/:id/keyframes', { schema: { params: uuidParam } }, async (req, reply) => {
    const [file] = await fileStreams(db, 'f.id = $1', req.params.id, scopeFor(req.user));
    if (!file) return reply.code(404).send({ error: 'File not found' });
    const { rows: [k] } = await db.query<{ streamIndex: number; ptsMs: number[]; indexedAt: string }>(
      `select stream_idx as "streamIndex", pts_ms as "ptsMs", indexed_at as "indexedAt" from file_keyframes where file_id = $1`,
      [req.params.id],
    );
    return k ? { fileId: file.fileId, ...k } : reply.code(404).send({ error: 'Keyframes are not indexed for this file yet' });
  });
}
