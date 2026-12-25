// Music Library Tag, Embedded Cover Art & ReplayGain Surgery Studio.
// Audits local audio files via ffprobe and applies lossless stream-copy fixes via ffmpeg (`-c copy`)
// using atomic temp-file replacement so audio bitstreams are never re-encoded.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, rename, unlink } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { resolveBin } from './bins.ts';

const execFileP = promisify(execFile);

const SUPPORTED_EXTS = new Set(['.flac', '.mp3', '.m4a', '.ogg', '.opus']);
const COVER_EMBED_EXTS = new Set(['.flac', '.mp3', '.m4a']);

export type ProbedAudioTags = {
  title: string | null;
  artist: string | null;
  albumArtist: string | null;
  album: string | null;
  track: string | null;
  date: string | null;
  replayGainTrackGain: string | null;
  replayGainTrackPeak: string | null;
  hasEmbeddedCover: boolean;
};

export type SurgeryCandidateRow = {
  fileId: string;
  workId: string;
  path: string;
  workPath: string | null;
  albumTitle: string;
  artistName: string | null;
  year: number | null;
  trackTitle: string | null;
  trackNumber: number | null;
  trackGainDb: number | null;
  trackPeakDb: number | null;
};

export type SurgeryIssueItem = {
  fileId: string;
  workId: string;
  path: string;
  albumTitle: string;
  artistName: string | null;
  trackTitle: string;
  trackNumber: number | null;
  issues: ('tag-mismatch' | 'missing-embedded-cover' | 'missing-replaygain')[];
  currentTags: {
    artist: string | null;
    album: string | null;
    title: string | null;
    hasEmbeddedCover: boolean;
    hasReplayGain: boolean;
  };
  canEmbedCover: boolean;
  canWriteReplayGain: boolean;
  trackGainDb: number | null;
};

export type SurgeryAction = 'normalize-tags' | 'embed-cover' | 'write-replaygain';

const norm = (s: string | null | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** Formats ReplayGain track gain (dB) and linear peak from EBU R128 analysis values. */
export function formatReplayGainTags(trackGainDb: number, trackPeakDb: number | null): { gain: string; peak: string | null } {
  const clamped = Math.max(-18, Math.min(12, trackGainDb));
  const sign = clamped >= 0 ? '+' : '';
  const gain = `${sign}${clamped.toFixed(2)} dB`;
  const peak = trackPeakDb !== null && Number.isFinite(trackPeakDb)
    ? Math.max(0.000001, Math.min(2, 10 ** (trackPeakDb / 20))).toFixed(6)
    : null;
  return { gain, peak };
}

/** Parses ffprobe JSON output into normalized audio tag fields and embedded artwork state. */
export function parseFfprobeAudioTags(raw: {
  format?: { tags?: Record<string, unknown> };
  streams?: { codec_type?: string; codec_name?: string; disposition?: { attached_pic?: number }; tags?: Record<string, unknown> }[];
}): ProbedAudioTags {
  const merged: Record<string, string> = {};
  const collect = (tags?: Record<string, unknown>) => {
    if (!tags || typeof tags !== 'object') return;
    for (const [k, v] of Object.entries(tags)) {
      if (typeof v === 'string' && v.trim()) merged[k.toLowerCase()] = v.trim();
    }
  };
  collect(raw.format?.tags);
  for (const s of raw.streams ?? []) {
    if (s.codec_type === 'audio') collect(s.tags);
  }
  const hasEmbeddedCover = (raw.streams ?? []).some(
    (s) =>
      s.disposition?.attached_pic === 1
      || (s.codec_type === 'video' && ['mjpeg', 'png', 'webp', 'bmp'].includes((s.codec_name ?? '').toLowerCase())),
  );
  return {
    title: merged.title ?? null,
    artist: merged.artist ?? null,
    albumArtist: merged.album_artist ?? merged.albumartist ?? merged['album artist'] ?? null,
    album: merged.album ?? null,
    track: merged.track ?? merged.tracknumber ?? null,
    date: merged.date ?? merged.year ?? null,
    replayGainTrackGain: merged.replaygain_track_gain ?? null,
    replayGainTrackPeak: merged.replaygain_track_peak ?? null,
    hasEmbeddedCover,
  };
}

/** Classifies surgery issues for one library track against canonical DB metadata & EBU R128 analysis. */
export function classifySurgeryIssues(
  row: SurgeryCandidateRow,
  probed: ProbedAudioTags,
  opts: { folderCoverPath?: string | null } = {},
): SurgeryIssueItem | null {
  const issues: SurgeryIssueItem['issues'] = [];
  const expectedArtist = row.artistName?.trim() || null;
  const expectedAlbum = row.albumTitle.trim();
  const expectedTitle = row.trackTitle?.trim() || probed.title || '';

  const artistMismatch = Boolean(expectedArtist && norm(probed.artist) !== norm(expectedArtist) && norm(probed.albumArtist) !== norm(expectedArtist));
  const albumMismatch = Boolean(expectedAlbum && norm(probed.album) !== norm(expectedAlbum));
  const titleMismatch = Boolean(row.trackTitle && norm(probed.title) !== norm(row.trackTitle));
  if (artistMismatch || albumMismatch || titleMismatch) {
    issues.push('tag-mismatch');
  }

  const ext = extname(row.path).toLowerCase();
  const canEmbedCover = Boolean(opts.folderCoverPath && COVER_EMBED_EXTS.has(ext));
  if (!probed.hasEmbeddedCover && canEmbedCover) {
    issues.push('missing-embedded-cover');
  }

  const hasReplayGain = Boolean(probed.replayGainTrackGain);
  const canWriteReplayGain = row.trackGainDb !== null && Number.isFinite(row.trackGainDb);
  if (!hasReplayGain && canWriteReplayGain) {
    issues.push('missing-replaygain');
  }

  if (issues.length === 0) return null;
  return {
    fileId: row.fileId,
    workId: row.workId,
    path: row.path,
    albumTitle: row.albumTitle,
    artistName: row.artistName,
    trackTitle: expectedTitle || row.albumTitle,
    trackNumber: row.trackNumber,
    issues,
    currentTags: {
      artist: probed.artist,
      album: probed.album,
      title: probed.title,
      hasEmbeddedCover: probed.hasEmbeddedCover,
      hasReplayGain,
    },
    canEmbedCover,
    canWriteReplayGain,
    trackGainDb: row.trackGainDb,
  };
}

/** Builds lossless `ffmpeg -c copy` arguments for the requested surgery action. */
export function buildFfmpegSurgeryArgs(
  action: SurgeryAction,
  row: SurgeryCandidateRow,
  outputPath: string,
  opts: { coverPath?: string | null } = {},
): string[] {
  const ext = extname(row.path).toLowerCase();
  if (action === 'embed-cover') {
    if (!opts.coverPath) throw new Error('No folder cover.jpg found for this album');
    if (!COVER_EMBED_EXTS.has(ext)) throw new Error(`Embedding cover art is not supported for ${ext || 'this'} container`);
    const args = ['-y', '-v', 'error', '-protocol_whitelist', 'file', '-i', row.path, '-protocol_whitelist', 'file', '-i', opts.coverPath, '-map', '0:a', '-map', '1:v:0', '-c', 'copy', '-disposition:v:0', 'attached_pic'];
    if (ext === '.mp3') args.push('-id3v2_version', '3');
    args.push('-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)', outputPath);
    return args;
  }

  const args = ['-y', '-v', 'error', '-protocol_whitelist', 'file', '-i', row.path, '-map', '0', '-c', 'copy'];
  if (ext === '.mp3') args.push('-id3v2_version', '3');

  if (action === 'normalize-tags') {
    if (row.trackTitle) args.push('-metadata', `title=${row.trackTitle}`);
    if (row.artistName) {
      args.push('-metadata', `artist=${row.artistName}`);
      args.push('-metadata', `album_artist=${row.artistName}`);
    }
    if (row.albumTitle) args.push('-metadata', `album=${row.albumTitle}`);
    if (row.trackNumber) args.push('-metadata', `track=${row.trackNumber}`);
    if (row.year) args.push('-metadata', `date=${row.year}`);
  } else if (action === 'write-replaygain') {
    if (row.trackGainDb === null || !Number.isFinite(row.trackGainDb)) {
      throw new Error('Track has not been analyzed for EBU R128 loudness yet');
    }
    const rg = formatReplayGainTags(row.trackGainDb, row.trackPeakDb);
    args.push('-metadata', `REPLAYGAIN_TRACK_GAIN=${rg.gain}`);
    if (rg.peak) args.push('-metadata', `REPLAYGAIN_TRACK_PEAK=${rg.peak}`);
  }

  args.push(outputPath);
  return args;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function findFolderCover(filePath: string, workPath: string | null): Promise<string | null> {
  const dirs = [...new Set([dirname(filePath), ...(workPath ? [workPath] : [])])];
  for (const dir of dirs) {
    for (const name of ['cover.jpg', 'folder.jpg', 'cover.png', 'folder.png']) {
      const candidate = join(dir, name);
      if (await fileExists(candidate)) return candidate;
    }
  }
  return null;
}

async function probeAudioTags(ffprobeBin: string, filePath: string): Promise<ProbedAudioTags | null> {
  try {
    const { stdout } = await execFileP(
      ffprobeBin,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', '-protocol_whitelist', 'file', filePath],
      { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
    );
    return parseFfprobeAudioTags(JSON.parse(stdout) as Parameters<typeof parseFfprobeAudioTags>[0]);
  } catch {
    return null;
  }
}

export function musicSurgeryRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  /** Admin: audit local music files for tag drift, missing embedded cover art, and missing ReplayGain tags. */
  app.get<{ Querystring: { limit?: number } }>('/api/music/surgery/audit', {
    schema: {
      querystring: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can audit music tags' });
    const limit = req.query.limit ?? 80;
    const ffprobeBin = await resolveBin('ffprobe');
    const ffmpegBin = await resolveBin('ffmpeg');

    if (!ffprobeBin) {
      return {
        ffmpegAvailable: Boolean(ffmpegBin),
        ffprobeAvailable: false,
        auditedFiles: 0,
        summary: { tagMismatch: 0, missingEmbeddedCover: 0, missingReplayGain: 0 },
        items: [] as SurgeryIssueItem[],
      };
    }

    const { rows } = await db.query<SurgeryCandidateRow>(
      `select f.id as "fileId", w.id as "workId", f.path, w.path as "workPath",
              w.title as "albumTitle", w.metadata->>'artistName' as "artistName", w.year,
              u.title as "trackTitle", case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end as "trackNumber",
              a.track_gain_db as "trackGainDb", a.track_peak_db as "trackPeakDb"
         from file f
         join work w on w.id = f.work_id
         left join unit u on u.id = f.unit_ids[1]
         left join audio_analysis a on a.file_id = f.id
        where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
        order by w.title, case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end nulls last
        limit $1`,
      [limit],
    );

    const eligible = rows.filter((r) => SUPPORTED_EXTS.has(extname(r.path).toLowerCase()));
    const coverCache = new Map<string, string | null>();
    const items: SurgeryIssueItem[] = [];
    let auditedFiles = 0;

    // Probe in bounded batches of 6 to stay gentle on NAS disks.
    for (let i = 0; i < eligible.length; i += 6) {
      const slice = eligible.slice(i, i + 6);
      const batch = await Promise.all(
        slice.map(async (row) => {
          const probed = await probeAudioTags(ffprobeBin, row.path);
          if (!probed) return null;
          auditedFiles++;
          const dirKey = `${dirname(row.path)}|${row.workPath ?? ''}`;
          let coverPath = coverCache.get(dirKey);
          if (coverPath === undefined) {
            coverPath = await findFolderCover(row.path, row.workPath);
            coverCache.set(dirKey, coverPath);
          }
          return classifySurgeryIssues(row, probed, { folderCoverPath: coverPath });
        }),
      );
      for (const item of batch) {
        if (item) items.push(item);
      }
    }

    const summary = {
      tagMismatch: items.filter((i) => i.issues.includes('tag-mismatch')).length,
      missingEmbeddedCover: items.filter((i) => i.issues.includes('missing-embedded-cover')).length,
      missingReplayGain: items.filter((i) => i.issues.includes('missing-replaygain')).length,
    };

    return {
      ffmpegAvailable: Boolean(ffmpegBin),
      ffprobeAvailable: true,
      auditedFiles,
      summary,
      items,
    };
  });

  /** Admin: apply lossless ffmpeg stream-copy fixes (normalize tags, embed cover.jpg, or write ReplayGain tags). */
  app.post<{ Body: { action: SurgeryAction; fileIds: string[] } }>('/api/music/surgery/fix', {
    schema: {
      body: {
        type: 'object',
        required: ['action', 'fileIds'],
        additionalProperties: false,
        properties: {
          action: { enum: ['normalize-tags', 'embed-cover', 'write-replaygain'] },
          fileIds: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', format: 'uuid' } },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can modify music files' });
    const ffmpegBin = await resolveBin('ffmpeg');
    if (!ffmpegBin) return reply.code(400).send({ error: 'ffmpeg is required for lossless tag and artwork surgery' });

    const { action, fileIds } = req.body;
    const { rows } = await db.query<SurgeryCandidateRow>(
      `select f.id as "fileId", w.id as "workId", f.path, w.path as "workPath",
              w.title as "albumTitle", w.metadata->>'artistName' as "artistName", w.year,
              u.title as "trackTitle", case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end as "trackNumber",
              a.track_gain_db as "trackGainDb", a.track_peak_db as "trackPeakDb"
         from file f
         join work w on w.id = f.work_id
         left join unit u on u.id = f.unit_ids[1]
         left join audio_analysis a on a.file_id = f.id
        where f.id = any ($1::uuid[]) and w.kind in ('album', 'track') and w.status = 'active'`,
      [fileIds],
    );

    let fixed = 0;
    const failures: { fileId: string; error: string }[] = [];

    for (const row of rows) {
      const ext = extname(row.path).toLowerCase();
      if (!SUPPORTED_EXTS.has(ext)) {
        failures.push({ fileId: row.fileId, error: `Unsupported container ${ext || 'unknown'}` });
        continue;
      }
      const tmpPath = join(dirname(row.path), `.muse-surgery-${randomBytes(6).toString('hex')}${ext}`);
      try {
        const coverPath = action === 'embed-cover' ? await findFolderCover(row.path, row.workPath) : null;
        const args = buildFfmpegSurgeryArgs(action, row, tmpPath, { coverPath });
        await execFileP(ffmpegBin, args, { timeout: 30_000 });
        await rename(tmpPath, row.path);
        fixed++;
      } catch (err) {
        await unlink(tmpPath).catch(() => undefined);
        failures.push({ fileId: row.fileId, error: (err as Error).message });
      }
    }

    return { ok: true, action, requested: fileIds.length, fixed, failed: failures.length, failures };
  });
}
