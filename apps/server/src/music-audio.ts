// Milestone 2 — Audiophile Audio Engine backend:
// FFmpeg EBU R128 loudness analysis, Sweet Fades intro/outro cues, 200-bar waveform peaks,
// album loudness rollup, and adaptive cached transcoding (Opus / AAC / MP3 / FLAC) with HTTP Range & offset seeking.
import { fileKbps } from './playback-policy.ts';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { resolveBin } from './bins.ts';
import { enqueue, getSetting, publish } from './jobs.ts';
import { AUDIO_MIME, cleanMusicTrackTitle, COVER, streamableAudioSql } from './music.ts';
import { resolvedLikedTrackFilesCte } from './music-studio.ts';
import { cacheDir } from './paths.ts';
import { refreshPlays } from './plays.ts';

const execFileP = promisify(execFile);
const TARGET_LUFS = -14.0;
const WAVEFORM_BARS = 200;
const PCM_SAMPLE_RATE = 4000;
const MAX_TRANSCODE_CACHE_BYTES = 500 * 1024 * 1024; // 500 MB bounded LRU disk cache

export type StreamProfile = 'original' | 'high' | 'medium' | 'low';
export type TranscodeFormat = 'opus' | 'aac' | 'mp3' | 'flac';

export type Ebur128Result = {
  integratedLufs: number | null;
  loudnessRange: number | null;
  truePeakDb: number | null;
};

export type AudioAnalysisRecord = {
  fileId: string;
  trackLufs: number | null;
  trackPeakDb: number | null;
  trackGainDb: number | null;
  albumLufs: number | null;
  albumGainDb: number | null;
  albumPeakDb: number | null;
  loudnessRange: number | null;
  bpm: number | null;
  musicalKey: string | null;
  introEndSec: number | null;
  outroStartSec: number | null;
  durationSec: number | null;
  waveformPeaks: number[] | null;
  analyzedAt: string;
};

/** Parses FFmpeg's `ebur128=peak=true` Summary block from stderr. */
export function parseEbur128Summary(stderr: string): Ebur128Result {
  const idx = stderr.lastIndexOf('Summary:');
  const block = idx >= 0 ? stderr.slice(idx) : stderr;
  const iMatch = /\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS/i.exec(block);
  const lraMatch = /\bLRA:\s*(-?\d+(?:\.\d+)?)\s*LU/i.exec(block);
  const peakMatch = /\bPeak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/i.exec(block);
  const integratedLufs = iMatch ? Number(iMatch[1]) : null;
  const loudnessRange = lraMatch ? Number(lraMatch[1]) : null;
  const truePeakDb = peakMatch ? Number(peakMatch[1]) : null;
  return {
    integratedLufs: integratedLufs !== null && Number.isFinite(integratedLufs) ? Number(integratedLufs.toFixed(2)) : null,
    loudnessRange: loudnessRange !== null && Number.isFinite(loudnessRange) ? Number(loudnessRange.toFixed(2)) : null,
    truePeakDb: truePeakDb !== null && Number.isFinite(truePeakDb) ? Number(truePeakDb.toFixed(2)) : null,
  };
}

/** Computes clamped ReplayGain / EBU R128 offset in dB to reach target streaming loudness (-14 LUFS). */
export function computeGainDb(lufs: number | null, targetLufs = TARGET_LUFS): number | null {
  if (lufs === null || !Number.isFinite(lufs)) return null;
  const raw = targetLufs - lufs;
  return Number(Math.max(-18, Math.min(12, raw)).toFixed(2));
}

/**
 * Downsamples 16-bit signed little-endian mono PCM into normalized waveform bars (0..255)
 * and estimates musical intro/outro Sweet Fade cue points from RMS energy envelopes.
 */
export function computeWaveformAndFadeCues(
  pcm16le: Buffer,
  sampleRate: number,
  bars = WAVEFORM_BARS,
): { peaks: number[]; introEndSec: number; outroStartSec: number; durationSec: number } {
  const totalSamples = Math.floor(pcm16le.length / 2);
  if (totalSamples <= 0 || sampleRate <= 0) {
    return { peaks: Array.from({ length: bars }, () => 24), introEndSec: 0, outroStartSec: 0, durationSec: 0 };
  }
  const durationSec = Number((totalSamples / sampleRate).toFixed(2));
  const rawPeaks = new Float64Array(bars);
  const rmsBars = new Float64Array(bars);
  let globalMax = 0;

  for (let b = 0; b < bars; b++) {
    const start = Math.floor((b * totalSamples) / bars);
    const end = Math.max(start + 1, Math.floor(((b + 1) * totalSamples) / bars));
    let peak = 0;
    let sumSq = 0;
    let count = 0;
    for (let s = start; s < end && s < totalSamples; s++) {
      const val = Math.abs(pcm16le.readInt16LE(s * 2)) / 32768;
      if (val > peak) peak = val;
      sumSq += val * val;
      count++;
    }
    rawPeaks[b] = peak;
    rmsBars[b] = count > 0 ? Math.sqrt(sumSq / count) : 0;
    if (peak > globalMax) globalMax = peak;
  }

  const norm = globalMax > 0.001 ? 255 / globalMax : 0;
  const peaks = Array.from(rawPeaks, (v) => Math.max(6, Math.min(255, Math.round(v * norm))));

  // Estimate body RMS (median of middle 60% of track) to detect soft intros & natural outro tails.
  const midStart = Math.floor(bars * 0.2);
  const midEnd = Math.max(midStart + 1, Math.floor(bars * 0.8));
  const midRms = Array.from(rmsBars.slice(midStart, midEnd)).sort((a, b) => a - b);
  const bodyRms = midRms[Math.floor(midRms.length / 2)] ?? 0.1;
  const threshold = Math.max(0.015, bodyRms * 0.32);

  const secPerBar = durationSec / bars;
  const maxCueWindow = Math.min(14, durationSec * 0.2);

  // Intro end: first bar where energy reaches threshold (clamped to [0, maxCueWindow]).
  let introBar = 0;
  for (let b = 0; b < bars; b++) {
    if (rmsBars[b]! >= threshold) {
      introBar = b;
      break;
    }
  }
  const introEndSec = Number(Math.min(maxCueWindow, introBar * secPerBar).toFixed(2));

  // Outro start: last bar where energy stays above threshold (clamped to [duration - maxCueWindow, duration - 0.5]).
  let outroBar = bars - 1;
  for (let b = bars - 1; b >= 0; b--) {
    if (rmsBars[b]! >= threshold) {
      outroBar = b;
      break;
    }
  }
  const rawOutro = (outroBar + 1) * secPerBar;
  const minOutro = Math.max(0, durationSec - maxCueWindow);
  const maxOutro = Math.max(0, durationSec - 0.5);
  const outroStartSec = Number(Math.max(minOutro, Math.min(maxOutro, rawOutro)).toFixed(2));

  return { peaks, introEndSec, outroStartSec, durationSec };
}

/** Computes the ideal Sweet Fade overlap duration in seconds between outgoing and incoming tracks. */
export function computeSweetFadeDuration(
  outgoing: { outroStartSec?: number | null; durationSec?: number | null } | null | undefined,
  incoming: { introEndSec?: number | null } | null | undefined,
  fallbackSec = 4,
): number {
  const dur = outgoing?.durationSec ?? 0;
  const outro = outgoing?.outroStartSec ?? null;
  if (!dur || outro === null || outro >= dur) return fallbackSec;
  const tail = Math.max(0.5, dur - outro);
  const intro = Math.max(0, incoming?.introEndSec ?? 0);
  const overlap = Math.min(12, Math.max(1.5, tail + Math.min(intro * 0.5, 3)));
  return Number(overlap.toFixed(2));
}

async function probeTags(filePath: string): Promise<{ bpm: number | null; musicalKey: string | null }> {
  try {
    const { stdout } = await execFileP(
      resolveBin('ffprobe'),
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-protocol_whitelist', 'file', filePath],
      { timeout: 6000, maxBuffer: 512 * 1024 },
    );
    const parsed = JSON.parse(stdout) as { format?: { tags?: Record<string, string> } };
    const tags = parsed.format?.tags ?? {};
    const getTag = (...names: string[]) => {
      for (const [k, v] of Object.entries(tags)) {
        if (names.includes(k.toLowerCase()) && v && v.trim()) return v.trim();
      }
      return null;
    };
    const rawBpm = getTag('bpm', 'tbpm', 'tmpo');
    const bpmNum = rawBpm ? Number(rawBpm.replace(/[^\d.]/g, '')) : NaN;
    const bpm = Number.isFinite(bpmNum) && bpmNum >= 30 && bpmNum <= 300 ? Number(bpmNum.toFixed(1)) : null;
    const rawKey = getTag('initialkey', 'tkey', 'key');
    const musicalKey = rawKey ? rawKey.slice(0, 16) : null;
    return { bpm, musicalKey };
  } catch {
    return { bpm: null, musicalKey: null };
  }
}

async function runFfmpegEbur128(filePath: string): Promise<Ebur128Result> {
  const { stderr } = await execFileP(
    resolveBin('ffmpeg'),
    ['-nostats', '-protocol_whitelist', 'file', '-i', filePath, '-vn', '-filter_complex', 'ebur128=peak=true', '-f', 'null', '-'],
    { timeout: 45_000, maxBuffer: 4 * 1024 * 1024 },
  );
  return parseEbur128Summary(stderr);
}

function runFfmpegPcmDownsample(filePath: string): Promise<Buffer> {
  return new Promise((resolveP, rejectP) => {
    const proc = spawn(
      resolveBin('ffmpeg'),
      ['-v', 'error', '-protocol_whitelist', 'file', '-i', filePath, '-vn', '-ac', '1', '-ar', String(PCM_SAMPLE_RATE), '-f', 's16le', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const chunks: Buffer[] = [];
    let total = 0;
    const MAX_PCM_BYTES = 24 * 1024 * 1024; // caps ~50 minutes of 4kHz mono PCM
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      rejectP(new Error('ffmpeg waveform extraction timed out'));
    }, 30_000);

    proc.stdout.on('data', (chunk: Buffer) => {
      if (total < MAX_PCM_BYTES) {
        const take = Math.min(chunk.length, MAX_PCM_BYTES - total);
        chunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        total += take;
      }
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      rejectP(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && total === 0) return rejectP(new Error(`ffmpeg exited with code ${code}`));
      resolveP(Buffer.concat(chunks, total));
    });
  });
}

const analyzeInFlight = new Map<string, Promise<AudioAnalysisRecord | null>>();

/** Analyzes an owned audio file using bundled FFmpeg, stores EBU R128 + waveform + Sweet Fade cues, and updates album loudness rollup. */
export async function analyzeAudioFile(db: pg.Pool, fileId: string): Promise<AudioAnalysisRecord | null> {
  const pending = analyzeInFlight.get(fileId);
  if (pending) return pending;

  const job = (async (): Promise<AudioAnalysisRecord | null> => {
    const { rows: [row] } = await db.query<{ id: string; work_id: string; kind: string; path: string }>(
      `select f.id, f.work_id, w.kind, f.path
         from file f join work w on w.id = f.work_id
        where f.id = $1 and w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'`,
      [fileId],
    );
    if (!row) return null;
    const st = await stat(row.path).catch(() => null);
    if (!st || !st.isFile()) return null;

    const [ebur, pcm, tags] = await Promise.all([
      runFfmpegEbur128(row.path).catch((): Ebur128Result => ({ integratedLufs: null, loudnessRange: null, truePeakDb: null })),
      runFfmpegPcmDownsample(row.path).catch(() => Buffer.alloc(0)),
      probeTags(row.path),
    ]);

    const wf = computeWaveformAndFadeCues(pcm, PCM_SAMPLE_RATE, WAVEFORM_BARS);
    const trackGainDb = computeGainDb(ebur.integratedLufs);

    await db.query(
      `insert into audio_analysis (
         file_id, track_lufs, track_peak_db, track_gain_db, loudness_range,
         bpm, musical_key, intro_end_sec, outro_start_sec, duration_sec,
         waveform_peaks, file_mtime, analyzed_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::smallint[], $12, now())
       on conflict (file_id) do update set
         track_lufs = excluded.track_lufs,
         track_peak_db = excluded.track_peak_db,
         track_gain_db = excluded.track_gain_db,
         loudness_range = excluded.loudness_range,
         bpm = coalesce(excluded.bpm, audio_analysis.bpm),
         musical_key = coalesce(excluded.musical_key, audio_analysis.musical_key),
         intro_end_sec = excluded.intro_end_sec,
         outro_start_sec = excluded.outro_start_sec,
         duration_sec = excluded.duration_sec,
         waveform_peaks = excluded.waveform_peaks,
         file_mtime = excluded.file_mtime,
         analyzed_at = now()`,
      [
        row.id, ebur.integratedLufs, ebur.truePeakDb, trackGainDb, ebur.loudnessRange,
        tags.bpm, tags.musicalKey, wf.introEndSec, wf.outroStartSec, wf.durationSec || null,
        wf.peaks, st.mtime,
      ],
    );

    // Recompute album-wide loudness rollup (energy-averaged LUFS & max true peak across analyzed album tracks).
    if (row.kind === 'album') {
      const { rows: albRows } = await db.query<{ track_lufs: number | null; track_peak_db: number | null }>(
        `select a.track_lufs, a.track_peak_db
           from audio_analysis a
           join file f on f.id = a.file_id
          where f.work_id = $1 and a.track_lufs is not null`,
        [row.work_id],
      );
      if (albRows.length) {
        // Energy-domain average: 10 * log10(mean(10^(LUFS/10)))
        const meanPower = albRows.reduce((s, r) => s + 10 ** ((r.track_lufs ?? -14) / 10), 0) / albRows.length;
        const albumLufs = Number((10 * Math.log10(Math.max(1e-9, meanPower))).toFixed(2));
        const albumGainDb = computeGainDb(albumLufs);
        const peaks = albRows.map((r) => r.track_peak_db).filter((v): v is number => v !== null && Number.isFinite(v));
        const albumPeakDb = peaks.length ? Number(Math.max(...peaks).toFixed(2)) : null;
        await db.query(
          `update audio_analysis a
              set album_lufs = $2, album_gain_db = $3, album_peak_db = $4
             from file f
            where f.id = a.file_id and f.work_id = $1`,
          [row.work_id, albumLufs, albumGainDb, albumPeakDb],
        );
      }
    }

    return loadAudioAnalysis(db, row.id);
  })();

  const tracked = job.finally(() => {
    if (analyzeInFlight.get(fileId) === tracked) analyzeInFlight.delete(fileId);
  });
  analyzeInFlight.set(fileId, tracked);
  return tracked;
}

export async function loadAudioAnalysis(db: pg.Pool, fileId: string): Promise<AudioAnalysisRecord | null> {
  const { rows: [r] } = await db.query<{
    file_id: string;
    track_lufs: number | null;
    track_peak_db: number | null;
    track_gain_db: number | null;
    album_lufs: number | null;
    album_gain_db: number | null;
    album_peak_db: number | null;
    loudness_range: number | null;
    bpm: number | null;
    musical_key: string | null;
    intro_end_sec: number | null;
    outro_start_sec: number | null;
    duration_sec: number | null;
    waveform_peaks: number[] | null;
    analyzed_at: string;
  }>(
    `select file_id, track_lufs, track_peak_db, track_gain_db, album_lufs, album_gain_db, album_peak_db,
            loudness_range, bpm, musical_key, intro_end_sec, outro_start_sec, duration_sec, waveform_peaks, analyzed_at
       from audio_analysis where file_id = $1`,
    [fileId],
  );
  if (!r) return null;
  return {
    fileId: r.file_id,
    trackLufs: r.track_lufs,
    trackPeakDb: r.track_peak_db,
    trackGainDb: r.track_gain_db,
    albumLufs: r.album_lufs,
    albumGainDb: r.album_gain_db,
    albumPeakDb: r.album_peak_db,
    loudnessRange: r.loudness_range,
    bpm: r.bpm,
    musicalKey: r.musical_key,
    introEndSec: r.intro_end_sec,
    outroStartSec: r.outro_start_sec,
    durationSec: r.duration_sec,
    waveformPeaks: r.waveform_peaks,
    analyzedAt: r.analyzed_at,
  };
}

/** Background batch analyzer: processes unanalyzed or modified music files incrementally. */
export async function analyzePendingAudioFiles(db: pg.Pool, limit = 15): Promise<{ processed: number; failed: number }> {
  const streamable = streamableAudioSql('f');
  const { rows } = await db.query<{ id: string }>(
    `select f.id
       from file f
       join work w on w.id = f.work_id
       left join audio_analysis a on a.file_id = f.id
      where w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'
        and ${streamable}
        and (a.file_id is null or (f.mtime is not null and a.file_mtime is not null and f.mtime > a.file_mtime)
          -- ponytail: a failed pass (ffmpeg missing or timed out) stores no loudness; retry daily, add a backoff column if that churns
          or (a.track_lufs is null and a.analyzed_at < now() - interval '1 day'))
      order by w.added_at desc, f.id asc
      limit $1`,
    [limit],
  );
  let processed = 0;
  let failed = 0;
  for (const r of rows) {
    try {
      const res = await analyzeAudioFile(db, r.id);
      if (res) processed++;
      else failed++;
    } catch {
      failed++;
    }
  }
  if (processed > 0) publish('activity', { kind: 'audio-analysis', processed });
  return { processed, failed };
}

// ---------- Adaptive On-The-Fly & Cached Transcoding ----------
export type TranscodeSpec = {
  format: TranscodeFormat;
  bitrateKbps: number;
  mime: string;
  ext: string;
  ffmpegArgs: string[];
};

const PROFILE_DEFAULTS: Record<Exclude<StreamProfile, 'original'>, { format: TranscodeFormat; bitrateKbps: number }> = {
  high: { format: 'opus', bitrateKbps: 256 },
  medium: { format: 'opus', bitrateKbps: 160 },
  low: { format: 'opus', bitrateKbps: 96 },
};

export function resolveTranscodeSpec(opts: {
  profile?: StreamProfile;
  format?: string;
  bitrate?: number;
}): TranscodeSpec | null {
  const rawFmt = opts.format?.toLowerCase().trim();
  const hasExplicitFmt = rawFmt === 'opus' || rawFmt === 'aac' || rawFmt === 'mp3' || rawFmt === 'flac';
  const hasBitrate = typeof opts.bitrate === 'number' && Number.isFinite(opts.bitrate) && opts.bitrate > 0;
  if ((!opts.profile || opts.profile === 'original') && !hasExplicitFmt && !hasBitrate) return null;

  const base = opts.profile && opts.profile !== 'original' ? PROFILE_DEFAULTS[opts.profile] : { format: 'mp3' as TranscodeFormat, bitrateKbps: 192 };
  const format: TranscodeFormat = hasExplicitFmt ? (rawFmt as TranscodeFormat) : base.format;
  const bitrateKbps = hasBitrate ? Math.max(64, Math.min(320, Math.round(opts.bitrate!))) : base.bitrateKbps;

  if (format === 'opus') {
    return {
      format,
      bitrateKbps,
      mime: 'audio/ogg; codecs=opus',
      ext: 'opus',
      ffmpegArgs: ['-c:a', 'libopus', '-b:a', `${bitrateKbps}k`, '-vbr', 'on', '-f', 'ogg'],
    };
  }
  if (format === 'aac') {
    return {
      format,
      bitrateKbps,
      mime: 'audio/mp4',
      ext: 'm4a',
      ffmpegArgs: ['-c:a', 'aac', '-b:a', `${bitrateKbps}k`, '-movflags', '+faststart', '-f', 'ipod'],
    };
  }
  if (format === 'flac') {
    return {
      format,
      bitrateKbps: 0,
      mime: 'audio/flac',
      ext: 'flac',
      ffmpegArgs: ['-c:a', 'flac', '-compression_level', '5', '-f', 'flac'],
    };
  }
  return {
    format: 'mp3',
    bitrateKbps,
    mime: 'audio/mpeg',
    ext: 'mp3',
    ffmpegArgs: ['-c:a', 'libmp3lame', '-b:a', `${bitrateKbps}k`, '-f', 'mp3'],
  };
}

const transcodeLocks = new Map<string, Promise<string>>();

async function pruneTranscodeCache(dir: string) {
  try {
    const names = await readdir(dir);
    const stats = await Promise.all(
      names.filter((n) => !n.endsWith('.tmp')).map(async (n) => {
        const p = join(dir, n);
        const s = await stat(p).catch(() => null);
        return s ? { path: p, size: s.size, mtimeMs: s.mtimeMs } : null;
      }),
    );
    const files = stats.filter((x): x is NonNullable<typeof x> => Boolean(x));
    let total = files.reduce((s, f) => s + f.size, 0);
    if (total <= MAX_TRANSCODE_CACHE_BYTES) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const f of files) {
      if (total <= MAX_TRANSCODE_CACHE_BYTES * 0.8) break;
      await unlink(f.path).catch(() => undefined);
      total -= f.size;
    }
  } catch { /* best-effort */ }
}

async function getOrCreateTranscodedFile(
  fileId: string,
  sourcePath: string,
  mtimeMs: number,
  spec: TranscodeSpec,
): Promise<string> {
  const dir = join(cacheDir(), 'audio-transcode');
  await mkdir(dir, { recursive: true });
  const safeId = fileId.replace(/[^a-zA-Z0-9_-]/g, '');
  const key = `${safeId}-${Math.floor(mtimeMs)}-${spec.format}-${spec.bitrateKbps}.${spec.ext}`;
  const dest = join(dir, key);
  const existing = await stat(dest).catch(() => null);
  if (existing && existing.isFile() && existing.size > 0) return dest;

  const inflight = transcodeLocks.get(key);
  if (inflight) return inflight;

  const job = (async () => {
    const tmp = join(dir, `.${key}.${randomUUID()}.tmp`);
    try {
      await execFileP(
        resolveBin('ffmpeg'),
        ['-y', '-v', 'error', '-protocol_whitelist', 'file', '-i', sourcePath, '-vn', ...spec.ffmpegArgs, tmp],
        { timeout: 60_000 },
      );
      await rename(tmp, dest);
      void pruneTranscodeCache(dir);
      return dest;
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  })();

  const tracked = job.finally(() => {
    if (transcodeLocks.get(key) === tracked) transcodeLocks.delete(key);
  });
  transcodeLocks.set(key, tracked);
  return tracked;
}

/** Sends a file on disk with full HTTP Range (206 Partial Content) support. */
export async function sendAudioFileWithRange(
  req: FastifyRequest,
  reply: FastifyReply,
  filePath: string,
  mime: string,
  opts: { attachmentName?: string; extraHeaders?: Record<string, string>; cacheControl?: string } = {},
) {
  const st = await stat(filePath).catch(() => null);
  if (!st || !st.isFile()) return reply.code(404).send({ error: 'Audio file missing on disk' });
  const size = st.size;

  reply.header('accept-ranges', 'bytes');
  reply.header('cache-control', opts.cacheControl ?? 'private, max-age=3600');
  reply.header('content-type', mime);
  if (opts.attachmentName) {
    const safeName = opts.attachmentName.replace(/[\r\n"\\]/g, '').trim() || 'audio';
    reply.header('content-disposition', `attachment; filename="${safeName}"`);
  }
  for (const [k, v] of Object.entries(opts.extraHeaders ?? {})) reply.header(k, v);

  // A Range we don't support (multi-range, other units) is ignored and answered in full, as RFC 9110 allows.
  const m = /^bytes=(\d*)-(\d*)$/i.exec(req.headers.range?.trim() ?? '');
  if (m && (m[1] || m[2])) {
    let start: number;
    let end: number;
    if (!m[1] && m[2]) {
      const suffix = Number(m[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        reply.header('content-range', `bytes */${size}`);
        return reply.code(416).send();
      }
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
      reply.header('content-range', `bytes */${size}`);
      return reply.code(416).send();
    }
    reply.code(206);
    reply.header('content-range', `bytes ${start}-${end}/${size}`);
    reply.header('content-length', String(end - start + 1));
    return reply.send(createReadStream(filePath, { start, end }));
  }

  reply.header('content-length', String(size));
  return reply.send(createReadStream(filePath));
}

/** Streams an audio file either direct (original) or adaptively transcoded (cached Range or live offset pipe). */
/** SQL: how long a music file plays, in milliseconds, over `f`, its work `w` and its track `u`. */
export const TRACK_MS = `coalesce(f.duration_ms, case when u.metadata->>'lengthMs' ~ '^\\d{1,9}$' then (u.metadata->>'lengthMs')::int end, case when w.kind = 'track' and w.metadata->>'lengthMs' ~ '^\\d{1,9}$' then (w.metadata->>'lengthMs')::int end)::float8`;

export async function streamAudioWithProfile(
  req: FastifyRequest,
  reply: FastifyReply,
  file: { id: string; path: string },
  opts: { profile?: StreamProfile; format?: string; bitrate?: number; offsetSec?: number; attachmentName?: string; cacheControl?: string;
    /** Send the file as it is, whatever was asked for: this person may not have things converted (playback-policy.ts). */
    noConvert?: boolean;
    /** The most it may use, in kbps (playback-policy.ts `awayLimit`): a file over it is converted to fit, and one that may not be is refused. */
    maxKbps?: number | null; durationMs?: number | null },
) {
  const ext = extname(file.path).toLowerCase();
  const rawMime = AUDIO_MIME[ext];
  if (!rawMime) return reply.code(415).send({ error: 'Unsupported audio format' });

  const st = await stat(file.path).catch(() => null);
  if (!st || !st.isFile()) return reply.code(404).send({ error: 'Audio file missing on disk' });

  let spec = resolveTranscodeSpec({ profile: opts.profile, format: opts.format, bitrate: opts.bitrate });
  const fileOver = opts.maxKbps != null && !((fileKbps({ size: st.size, durationMs: opts.durationMs }) ?? Infinity) <= opts.maxKbps);
  if (fileOver) {
    if (opts.noConvert) return reply.code(403).send({ error: 'This track is over the limit on your account for playing away from home, and converting is turned off for your account.', code: 'playback-policy' });
    // The best that fits. (The lowest limit there is, 200 kbps, is above the medium one.) FLAC says nothing of its size, so it is not asked for here.
    if (!spec || spec.format === 'flac' || spec.bitrateKbps > opts.maxKbps!) spec = resolveTranscodeSpec({ profile: opts.maxKbps! >= PROFILE_DEFAULTS.high.bitrateKbps ? 'high' : 'medium' });
  }
  const offsetSec = typeof opts.offsetSec === 'number' && Number.isFinite(opts.offsetSec) && opts.offsetSec > 0
    ? Math.min(86_400, opts.offsetSec)
    : 0;

  if (opts.noConvert || (!spec && offsetSec === 0)) {
    return sendAudioFileWithRange(req, reply, file.path, rawMime, {
      attachmentName: opts.attachmentName,
      cacheControl: opts.cacheControl,
      extraHeaders: { 'x-muse-stream-mode': 'direct' },
    });
  }

  const effectiveSpec = spec ?? resolveTranscodeSpec({ format: 'mp3', bitrate: 256 })!;

  // Live transcoded seek when an explicit time offset > 0 is requested (e.g. OpenSubsonic transcodeOffset).
  if (offsetSec > 0) {
    const liveArgs = effectiveSpec.format === 'aac'
      ? ['-c:a', 'aac', '-b:a', `${effectiveSpec.bitrateKbps}k`, '-f', 'adts']
      : effectiveSpec.ffmpegArgs;
    const liveMime = effectiveSpec.format === 'aac' ? 'audio/aac' : effectiveSpec.mime;
    const proc = spawn(
      resolveBin('ffmpeg'),
      ['-v', 'error', '-ss', String(offsetSec), '-protocol_whitelist', 'file', '-i', file.path, '-vn', ...liveArgs, 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    proc.on('error', () => {
      proc.stdout.destroy();
    });
    const killProc = () => {
      if (!proc.killed) proc.kill('SIGKILL');
    };
    req.raw.on('close', killProc);
    proc.stdout.on('close', killProc);
    reply.header('content-type', liveMime);
    reply.header('cache-control', 'no-store');
    reply.header('x-muse-stream-mode', `transcode:${effectiveSpec.format}:${effectiveSpec.bitrateKbps}`);
    return reply.send(proc.stdout);
  }

  // Offset 0: transcode once to bounded disk cache, then serve with full HTTP 206 Range seeking!
  try {
    const cachedPath = await getOrCreateTranscodedFile(file.id, file.path, st.mtimeMs, effectiveSpec);
    return sendAudioFileWithRange(req, reply, cachedPath, effectiveSpec.mime, {
      attachmentName: opts.attachmentName,
      cacheControl: opts.cacheControl,
      extraHeaders: { 'x-muse-stream-mode': `transcode:${effectiveSpec.format}:${effectiveSpec.bitrateKbps}` },
    });
  } catch {
    if (fileOver) return reply.code(503).send({ error: 'Muse could not convert this track to fit the limit on your account for playing away from home.' });
    // Graceful fallback to direct stream if ffmpeg codec is unavailable on host.
    return sendAudioFileWithRange(req, reply, file.path, rawMime, {
      attachmentName: opts.attachmentName,
      cacheControl: opts.cacheControl,
      extraHeaders: { 'x-muse-stream-mode': 'direct-fallback' },
    });
  }
}

// ---------- Routes ----------
export function musicAudioRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  /** Audio analysis metadata for a track: EBU R128 loudness, album rollup, Sweet Fade cues, BPM/key, and 200-bar waveform peaks. */
  app.get<{ Params: { fileId: string }; Querystring: { analyze?: '0' | '1' } }>('/api/music/tracks/:fileId/audio-meta', {
    schema: {
      params: { type: 'object', properties: { fileId: { type: 'string', format: 'uuid' } } },
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { analyze: { enum: ['0', '1'] } },
      },
    },
  }, async (req, reply) => {
    const { rows: [fRow] } = await db.query<{
      id: string;
      path: string;
      facts: Record<string, unknown> | null;
      recording_mbid: string | null;
      album_mbid: string | null;
      artist_mbid: string | null;
      artist_name: string | null;
      album_title: string | null;
      year: number | null;
      track_number: number | null;
      disc_number: number | null;
      track_count: number | null;
    }>(
      `select f.id, f.path, f.facts,
              coalesce(u.metadata->>'recordingMbid', te.value) as recording_mbid,
              case when w.kind = 'album' then ae.value else nullif(w.metadata->>'albumMbid', '') end as album_mbid,
              coalesce(case when w.kind = 'artist' then aae.value end, pae.value, nullif(w.metadata->>'artistMbid', '')) as artist_mbid,
              case when w.kind = 'artist' then w.title else coalesce(nullif(w.metadata->>'artistName', ''), paw.title) end as artist_name,
              case when w.kind = 'album' then w.title when w.kind = 'track' then nullif(w.metadata->>'albumTitle', '') end as album_title,
              w.year,
              case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int when (u.numbering->>'track') ~ '^\\d+$' then (u.numbering->>'track')::int end as track_number,
              case when jsonb_typeof(u.numbering->'disc') = 'number' then (u.numbering->>'disc')::int when (u.numbering->>'disc') ~ '^\\d+$' then (u.numbering->>'disc')::int end as disc_number,
              case when w.kind = 'album' then (select count(*)::int from unit cu where cu.work_id = w.id and cu.kind = 'track') end as track_count
         from file f
         join work w on w.id = f.work_id
         left join unit u on u.id = f.unit_ids[1]
         left join work paw on paw.id = (case when (w.metadata->>'parentWorkId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (w.metadata->>'parentWorkId')::uuid end)
         left join external_id ae on ae.work_id = w.id and w.kind = 'album' and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
         left join external_id te on te.work_id = w.id and w.kind = 'track' and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
         left join external_id aae on aae.work_id = w.id and w.kind = 'artist' and aae.provider = 'musicbrainz' and aae.namespace = 'artist' and aae.status = 'current'
         left join external_id pae on pae.work_id = paw.id and pae.provider = 'musicbrainz' and pae.namespace = 'artist' and pae.status = 'current'
        where f.id = $1 and w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'`,
      [req.params.fileId],
    );
    if (!fRow) return reply.code(404).send({ error: 'Audio file not found' });

    let analysis = await loadAudioAnalysis(db, fRow.id);
    if (!analysis) {
      if (req.query.analyze === '1') {
        analysis = await analyzeAudioFile(db, fRow.id).catch(() => null);
      } else {
        await enqueue(db, 'analyze-audio-file', { fileId: fRow.id }, { dedupeKey: `analyze-audio-file:${fRow.id}` }).catch(() => undefined);
      }
    }

    const mi = (fRow.facts?.mediaInfo as Record<string, unknown> | undefined) ?? {};
    return {
      fileId: fRow.id,
      analyzed: Boolean(analysis),
      audioFormat: (typeof mi.musicFormat === 'string' && mi.musicFormat) || extname(fRow.path).replace(/^\./, '').toLowerCase() || null,
      bitDepth: typeof mi.audioBitDepth === 'number' ? mi.audioBitDepth : null,
      sampleRateKhz: typeof mi.audioSampleRateKhz === 'number' ? mi.audioSampleRateKhz : null,
      bitrateKbps: typeof mi.bitrateKbps === 'number' ? mi.bitrateKbps : null,
      artistMbid: fRow.artist_mbid ?? null,
      albumMbid: fRow.album_mbid ?? null,
      recordingMbid: fRow.recording_mbid ?? null,
      artistName: fRow.artist_name ?? null,
      albumTitle: fRow.album_title ?? null,
      year: fRow.year ?? null,
      trackNumber: fRow.track_number ?? null,
      discNumber: fRow.disc_number ?? null,
      trackCount: fRow.track_count ?? null,
      analysis,
    };
  });

  /** Audio analysis progress summary across the music library. */
  app.get('/api/music/audio-analysis/status', async () => {
    const streamable = streamableAudioSql('f');
    const { rows: [r] } = await db.query<{ total: number; analyzed: number }>(
      `select
         count(*)::int as total,
         count(a.file_id)::int as analyzed
       from file f
       join work w on w.id = f.work_id
       left join audio_analysis a on a.file_id = f.id
      where w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'
        and ${streamable}`,
    );
    const total = r?.total ?? 0;
    const analyzed = r?.analyzed ?? 0;
    return {
      totalFiles: total,
      analyzedFiles: analyzed,
      pendingFiles: Math.max(0, total - analyzed),
      inFlight: analyzeInFlight.size,
    };
  });

  /** Admin: trigger background (or synchronous batch `?sync=1`) audio analysis for unanalyzed music files. */
  app.post<{ Querystring: { sync?: '0' | '1'; limit?: number } }>('/api/music/audio-analysis/scan', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sync: { enum: ['0', '1'] },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can trigger audio analysis scans' });
    }
    if (req.query.sync === '1') {
      const res = await analyzePendingAudioFiles(db, req.query.limit ?? 15);
      return { ok: true, mode: 'sync', ...res };
    }
    await enqueue(db, 'analyze-audio', { limit: req.query.limit ?? 25, manual: true }, { dedupeKey: 'analyze-audio:manual' });
    return { ok: true, mode: 'queued' };
  });

  /** Save or clear a per-track lyric timing offset (±15,000 ms) for synced LRC / word-by-word ELRC playback. */
  app.put<{ Params: { fileId: string }; Body: { offsetMs: number } }>('/api/music/lyrics/offset/:fileId', {
    schema: {
      params: { type: 'object', properties: { fileId: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        required: ['offsetMs'],
        additionalProperties: false,
        properties: { offsetMs: { type: 'integer', minimum: -15_000, maximum: 15_000 } },
      },
    },
  }, async (req, reply) => {
    const { rows: [fRow] } = await db.query<{ id: string }>(
      `select f.id from file f join work w on w.id = f.work_id
        where f.id = $1 and w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'`,
      [req.params.fileId],
    );
    if (!fRow) return reply.code(404).send({ error: 'Audio file not found in library' });
    const offsetMs = Math.max(-15_000, Math.min(15_000, Math.round(req.body.offsetMs)));
    await db.query(
      `insert into music_lyric_offset (file_id, offset_ms, updated_by, updated_at)
       values ($1, $2, $3, now())
       on conflict (file_id) do update set
         offset_ms = excluded.offset_ms,
         updated_by = excluded.updated_by,
         updated_at = now()`,
      [fRow.id, offsetMs, req.user?.id ?? 'local'],
    );
    return { fileId: fRow.id, offsetMs };
  });

  /** Offline PWA bundle manifest for a playlist, album, or Liked Songs collection. */
  app.get<{
    Querystring: { kind: 'playlist' | 'album' | 'liked'; id?: string; mbid?: string; profile?: StreamProfile };
  }>('/api/music/offline/manifest', {
    schema: {
      querystring: {
        type: 'object',
        required: ['kind'],
        additionalProperties: false,
        properties: {
          kind: { enum: ['playlist', 'album', 'liked'] },
          id: { type: 'string', format: 'uuid' },
          mbid: { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' },
          profile: { enum: ['original', 'high', 'medium', 'low'] },
        },
      },
    },
  }, async (req, reply) => {
    const profile: StreamProfile = req.query.profile ?? 'high';
    const spec = resolveTranscodeSpec({ profile });
    const streamable = streamableAudioSql('f');

    type RawOfflineRow = {
      file_id: string;
      work_id: string;
      path: string;
      size: string | number | null;
      facts: Record<string, unknown> | null;
      title: string;
      artist_name: string;
      album_title: string | null;
      cover_url: string | null;
      mbid: string | null;
      album_mbid: string | null;
      duration_ms: number | null;
    };

    const resolveCover = (storedCover: string | null, albumMbid: string | null) =>
      storedCover || (albumMbid ? COVER(albumMbid) : null);

    const buildTrack = (r: RawOfflineRow) => {
      const mi = (r.facts?.mediaInfo as Record<string, unknown> | undefined) ?? {};
      const audioFormat = (typeof mi.musicFormat === 'string' && mi.musicFormat) || extname(r.path).replace(/^\./, '').toLowerCase() || null;
      const bitDepth = typeof mi.audioBitDepth === 'number' ? mi.audioBitDepth : null;
      const sampleRateKhz = typeof mi.audioSampleRateKhz === 'number' ? mi.audioSampleRateKhz : null;
      const bitrateKbps = typeof mi.bitrateKbps === 'number' ? mi.bitrateKbps : null;
      const rawSize = r.size != null ? Number(r.size) : null;
      const durSec = r.duration_ms && r.duration_ms > 0 ? r.duration_ms / 1000 : 210;
      const estBytes = spec
        ? Math.round((spec.bitrateKbps * 1000 / 8) * durSec)
        : (rawSize && Number.isFinite(rawSize) ? rawSize : Math.round(350_000 * durSec));
      const streamUrl = profile === 'original'
        ? `api/music/stream/${encodeURIComponent(r.file_id)}`
        : `api/music/stream/${encodeURIComponent(r.file_id)}?profile=${encodeURIComponent(profile)}`;
      const lyricsQs = new URLSearchParams({
        artist: r.artist_name,
        title: r.title,
        ...(r.album_title ? { album: r.album_title } : {}),
        ...(r.duration_ms ? { duration: String(Math.round(r.duration_ms / 1000)) } : {}),
        fileId: r.file_id,
      }).toString();
      return {
        key: `file:${r.file_id}`,
        fileId: r.file_id,
        workId: r.work_id,
        mbid: r.mbid,
        albumMbid: r.album_mbid,
        title: r.title,
        artist: r.artist_name,
        album: r.album_title,
        coverUrl: resolveCover(r.cover_url, r.album_mbid),
        durationMs: r.duration_ms,
        audioFormat,
        bitDepth,
        sampleRateKhz,
        bitrateKbps,
        sizeBytes: estBytes,
        streamUrl,
        audioMetaUrl: `api/music/tracks/${encodeURIComponent(r.file_id)}/audio-meta`,
        lyricsUrl: `api/music/lyrics?${lyricsQs}`,
      };
    };

    let bundleKey = '';
    let title = '';
    let subtitle = '';
    let coverUrl: string | null = null;
    let rows: RawOfflineRow[] = [];

    if (req.query.kind === 'liked') {
      const ownerKey = req.user?.id ?? 'local';
      bundleKey = 'liked';
      title = 'Liked Songs';
      subtitle = 'Your hearted tracks';
      const q = await db.query<RawOfflineRow>(
        `with ${resolvedLikedTrackFilesCte('$1')}
         select f.id as file_id, f.work_id, f.path, f.size, f.facts,
                coalesce(ml.title, u.title, w.title) as title,
                coalesce(ml.artist_name, w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                coalesce(ml.album_title, case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end) as album_title,
                coalesce(ml.cover_url, nullif(w.metadata->>'poster_path', '')) as cover_url,
                ml.mbid,
                coalesce(ml.album_mbid, e.value, nullif(w.metadata->>'albumMbid', '')) as album_mbid,
                coalesce(ml.duration_ms, (u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as duration_ms
           from music_like ml
           left join resolved_likes rf on ml.file_id is null and rf.target_id = ml.target_id
           join file f on f.id = coalesce(ml.file_id, rf.file_id)
           join work w on w.id = f.work_id
           left join unit u on u.id = coalesce(rf.unit_id, f.unit_ids[1])
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where ml.owner_key = $1 and ml.kind = 'track' and coalesce(ml.file_id, rf.file_id) is not null
            and w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'
            and ${streamable}
          order by ml.created_at desc
          limit 250`,
        [ownerKey],
      );
      rows = q.rows;
      coverUrl = rows[0] ? resolveCover(rows[0].cover_url, rows[0].album_mbid) : null;
    } else if (req.query.kind === 'playlist') {
      if (!req.query.id) return reply.code(400).send({ error: 'id is required for playlist offline manifest' });
      const { rows: [pl] } = await db.query<{ id: string; title: string; owner_id: string | null; is_shared: boolean; owner_name: string | null }>(
        `select p.id, p.title, p.owner_id, p.is_shared, u.username as owner_name
           from music_playlist p left join app_user u on u.id = p.owner_id
          where p.id = $1`,
        [req.query.id],
      );
      if (!pl) return reply.code(404).send({ error: 'Playlist not found' });
      if (req.user && !can(req.user, 'admin') && !pl.is_shared && pl.owner_id !== req.user.id) {
        const { rows: [mem] } = await db.query<{ user_id: string }>(
          `select user_id from music_playlist_member where playlist_id = $1 and user_id = $2`,
          [pl.id, req.user.id],
        );
        if (!mem) return reply.code(403).send({ error: 'Not allowed to download this private playlist' });
      }
      bundleKey = `playlist:${pl.id}`;
      title = pl.title;
      subtitle = pl.owner_name ? `Playlist by ${pl.owner_name}` : 'Playlist';
      const q = await db.query<RawOfflineRow>(
        `select f.id as file_id, f.work_id, f.path, f.size, f.facts,
                coalesce(t.title, u.title, w.title) as title,
                coalesce(t.artist_name, w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                coalesce(t.album_title, case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end) as album_title,
                coalesce(t.cover_url, nullif(w.metadata->>'poster_path', '')) as cover_url,
                t.mbid,
                coalesce(t.album_mbid, e.value, nullif(w.metadata->>'albumMbid', '')) as album_mbid,
                coalesce(t.duration_ms, (u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as duration_ms
           from music_playlist_track t
           join file f on f.id = t.file_id
           join work w on w.id = f.work_id
           left join unit u on u.id = f.unit_ids[1]
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where t.playlist_id = $1 and t.file_id is not null
            and w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'
            and ${streamable}
          order by t.position asc, t.added_at asc, t.id asc
          limit 250`,
        [pl.id],
      );
      rows = q.rows;
      coverUrl = rows[0] ? resolveCover(rows[0].cover_url, rows[0].album_mbid) : null;
    } else {
      if (!req.query.id && !req.query.mbid) return reply.code(400).send({ error: 'id or mbid is required for album offline manifest' });
      const { rows: [album] } = req.query.id
        ? await db.query<{ id: string; title: string; artist_name: string | null; cover_url: string | null; mbid: string | null }>(
            `select w.id, w.title, w.metadata->>'artistName' as artist_name,
                    nullif(w.metadata->>'poster_path', '') as cover_url,
                    e.value as mbid
               from work w
               left join lateral (
                 select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
               ) e on true
              where w.id = $1 and w.kind = 'album' and w.added_at is not null and w.status = 'active'`,
            [req.query.id],
          )
        : await db.query<{ id: string; title: string; artist_name: string | null; cover_url: string | null; mbid: string | null }>(
            `select w.id, w.title, w.metadata->>'artistName' as artist_name,
                    nullif(w.metadata->>'poster_path', '') as cover_url,
                    e.value as mbid
               from external_id e
               join work w on w.id = e.work_id
              where e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current' and lower(e.value) = lower($1)
                and w.kind = 'album' and w.added_at is not null and w.status = 'active'
              limit 1`,
            [req.query.mbid!],
          );
      if (!album) return reply.code(404).send({ error: 'Album not found in library' });
      bundleKey = `album:${album.mbid ?? album.id}`;
      title = album.title;
      subtitle = album.artist_name ?? 'Album';
      coverUrl = resolveCover(album.cover_url, album.mbid);
      const q = await db.query<RawOfflineRow>(
        `select f.id as file_id, f.work_id, f.path, f.size, f.facts,
                coalesce(u.title, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
                coalesce(w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                w.title as album_title,
                $2::text as cover_url,
                null::text as mbid,
                $3::text as album_mbid,
                (u.metadata->>'lengthMs')::int as duration_ms
           from file f
           join work w on w.id = f.work_id
           left join unit u on u.id = f.unit_ids[1]
          where f.work_id = $1 and ${streamable}
          order by
            coalesce(case when jsonb_typeof(u.numbering->'disc') = 'number' then (u.numbering->>'disc')::int end, 1) asc,
            coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 9999) asc,
            f.path asc
          limit 250`,
        [album.id, coverUrl, album.mbid],
      );
      rows = q.rows;
    }

    const tracks = rows.map(buildTrack);
    const totalBytesEstimate = tracks.reduce((sum, t) => sum + (t.sizeBytes ?? 0), 0);
    return {
      bundleKey,
      kind: req.query.kind,
      title,
      subtitle,
      coverUrl,
      profile,
      totalTracks: tracks.length,
      totalBytesEstimate,
      tracks,
    };
  });

  /** Batch scrobble endpoint for flushing offline PWA play queues once back online (idempotent via playId). */
  app.post<{
    Body: {
      plays: Array<{
        playId?: string;
        fileId: string;
        listenedMs: number;
        durationMs?: number | null;
        title?: string | null;
        artistName?: string | null;
        albumTitle?: string | null;
        playedAt?: string | null;
      }>;
    };
  }>('/api/music/scrobble-play/batch', {
    schema: {
      body: {
        type: 'object',
        required: ['plays'],
        additionalProperties: false,
        properties: {
          plays: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            items: {
              type: 'object',
              required: ['fileId', 'listenedMs'],
              additionalProperties: false,
              properties: {
                playId: { type: 'string', minLength: 8, maxLength: 80, pattern: '^[a-zA-Z0-9_-]+$' },
                fileId: { type: 'string', format: 'uuid' },
                listenedMs: { type: 'integer', minimum: 5000, maximum: 86_400_000 },
                durationMs: { type: ['integer', 'null'], minimum: 0, maximum: 86_400_000 },
                title: { type: ['string', 'null'], maxLength: 300 },
                artistName: { type: ['string', 'null'], maxLength: 300 },
                albumTitle: { type: ['string', 'null'], maxLength: 300 },
                playedAt: { type: ['string', 'null'], maxLength: 64 },
              },
            },
          },
        },
      },
    },
  }, async (req) => {
    const account = req.user ? `muse:${req.user.id}` : 'muse:local';
    const accountName = req.user?.username ?? 'Muse Player';
    const now = Date.now();
    const minTs = Date.UTC(2000, 0, 1);
    const maxTs = now + 5 * 60_000;

    const normalizedIds = [...new Set(req.body.plays.map((p) => p.fileId.toLowerCase()))];
    const { rows: fileRows } = await db.query<{
      file_id: string;
      work_id: string;
      unit_id: string | null;
      path: string;
      work_title: string;
      work_kind: string;
      artist_name: string | null;
      album_title: string | null;
      unit_title: string | null;
      length_ms: number | null;
    }>(
      `select f.id as file_id, w.id as work_id, u.id as unit_id, f.path, w.title as work_title, w.kind as work_kind,
              w.metadata->>'artistName' as artist_name, w.metadata->>'albumTitle' as album_title,
              u.title as unit_title,
              coalesce(case when (u.metadata->>'lengthMs') ~ '^\\d+$' then (u.metadata->>'lengthMs')::int end, case when (w.metadata->>'lengthMs') ~ '^\\d+$' then (w.metadata->>'lengthMs')::int end) as length_ms
         from file f
         join work w on w.id = f.work_id
         left join unit u on u.id = f.unit_ids[1]
        where f.id = any($1::uuid[]) and w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'`,
      [normalizedIds],
    );
    const byFile = new Map(fileRows.map((r) => [r.file_id.toLowerCase(), r]));

    let recorded = 0;
    let skipped = 0;
    let matchedAny = false;
    let fallbackOffset = 0;
    for (const p of req.body.plays) {
      const row = byFile.get(p.fileId.toLowerCase());
      if (!row) { skipped += 1; continue; }
      matchedAny = true;
      const title = p.title?.trim() || row.unit_title || (row.work_kind === 'track' ? row.work_title : cleanMusicTrackTitle(row.path));
      const artistName = p.artistName?.trim() || (row.work_kind === 'artist' ? row.work_title : row.artist_name) || 'Unknown Artist';
      const albumTitle = p.albumTitle?.trim() || (row.work_kind === 'album' ? row.work_title : row.album_title) || null;
      const durationMs = p.durationMs ?? row.length_ms ?? p.listenedMs;
      const parsedAt = p.playedAt ? Date.parse(p.playedAt) : NaN;
      const atDate = Number.isFinite(parsedAt) && parsedAt >= minTs && parsedAt <= maxTs
        ? new Date(parsedAt)
        : new Date(now - (fallbackOffset++) * 1000);
      const session = p.playId ? `muse:play:${p.playId}` : `muse:offline:${randomUUID()}`;
      const ins = await db.query(
        `insert into play_event (
           server_id, session, item_key, account, account_name, media_type,
           title, show_title, album_title, work_id, unit_id,
           state, position_ms, duration_ms, watched_ms, decision, player, source, at
         ) values (
           null, $1, $2, $3, $4, 'track',
           $5, $6, $7, $8, $9,
           'stopped', $10, $11, $12, 'offline cache', $13::jsonb, 'muse_player', $14
         )
         on conflict (account, session) where source = 'muse_player' do nothing`,
        [
          session, `file:${row.file_id}`, account, accountName,
          title, artistName, albumTitle, row.work_id, row.unit_id,
          p.listenedMs, durationMs, p.listenedMs,
          JSON.stringify({ title: 'Muse Offline PWA', product: 'MUSE' }),
          atDate.toISOString(),
        ],
      );
      if ((ins.rowCount ?? 0) > 0) recorded += 1;
    }

    if (matchedAny) {
      await refreshPlays(db);
      if (recorded > 0 && req.user) {
        const lbCfg = await getSetting<{ scrobble?: boolean }>(db, `listenbrainz:${req.user.id}`).catch(() => null);
        if (lbCfg?.scrobble) {
          await enqueue(db, 'listenbrainz-scrobble', {}, { dedupeKey: 'listenbrainz-scrobble', runAfter: new Date(Date.now() + 5_000) }).catch(() => undefined);
        }
      }
    }
    return { recorded, skipped };
  });
}
