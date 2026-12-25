// Direct-Play Media Optimizer (Tdarr / Unmanic-lite):
// audits library files for transcode traps (legacy containers, lossless-only audio without AAC/AC3 compat track,
// image-only PGS/VobSub subs, unwanted foreign streams) and applies zero-reencode ffmpeg stream-copy fixes atomically.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, lstat, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { resolveBin, type ManagedTool } from './bins.ts';
import { getSetting, logActivity, setSetting } from './jobs.ts';
import { mergeMediaInfo, probeFile, type MediaInfo } from './mediainfo.ts';
import { refreshMediaServers } from './routes-mediaserver.ts';

const execFileP = promisify(execFile);

export type OptimizerAction = 'remux-mkv' | 'remux-mp4-faststart' | 'add-compat-audio' | 'strip-streams' | 'integrity-check';

export type OptimizerPolicy = {
  enabled: boolean;
  autoOptimizeOnImport: boolean;
  remuxLegacyContainers: boolean;
  addCompatAudio: 'off' | 'aac' | 'ac3';
  faststartMp4: boolean;
  keepAudioLanguages: string[];
  keepSubtitleLanguages: string[];
};

export const DEFAULT_OPTIMIZER_POLICY: OptimizerPolicy = {
  enabled: false,
  autoOptimizeOnImport: false,
  remuxLegacyContainers: true,
  addCompatAudio: 'aac',
  faststartMp4: true,
  keepAudioLanguages: [],
  keepSubtitleLanguages: [],
};

export type OptimizerRunner = (bin: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: OptimizerRunner = async (bin, args, timeoutMs) => {
  const resolved = bin === 'ffmpeg' || bin === 'ffprobe' ? resolveBin(bin as ManagedTool) : bin;
  return execFileP(resolved, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
};

const LEGACY_CONTAINERS = new Set(['.avi', '.wmv', '.ts', '.m2ts', '.flv', '.mov']);
const LOSSLESS_ONLY_AUDIO = new Set(['TrueHD', 'DTS-HD MA', 'DTS-HD', 'DTS', 'FLAC', 'PCM']);
const COMPAT_AUDIO = new Set(['AAC', 'AC3', 'EAC3', 'MP3', 'Opus']);

const ISO2_TO_3: Record<string, string> = {
  en: 'eng', es: 'spa', fr: 'fra', de: 'deu', ja: 'jpn', it: 'ita', pt: 'por',
  ko: 'kor', zh: 'zho', ru: 'rus', nl: 'nld', sv: 'swe', pl: 'pol', ar: 'ara',
  tr: 'tur', da: 'dan', fi: 'fin', no: 'nor', nb: 'nob', cs: 'ces', hu: 'hun',
  el: 'ell', he: 'heb', hi: 'hin', id: 'ind', ro: 'ron', th: 'tha', uk: 'ukr', vi: 'vie',
};
const ISO3_BIB_TO_TERM: Record<string, string> = {
  fre: 'fra', ger: 'deu', chi: 'zho', dut: 'nld', cze: 'ces', gre: 'ell', rum: 'ron',
};
const ISO3_TERM_TO_BIB: Record<string, string> = Object.fromEntries(
  Object.entries(ISO3_BIB_TO_TERM).map(([bib, term]) => [term, bib]),
);

function canonicalLang(code: string): string {
  const clean = code.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  if (clean.length === 2) return ISO2_TO_3[clean] ?? clean;
  return ISO3_BIB_TO_TERM[clean] ?? clean;
}

/** Expand a configured language code into all ISO 639-2 container tags ffmpeg may encounter (terminology + bibliographic). */
function ffmpegLangTags(code: string): string[] {
  const canon = canonicalLang(code);
  const tags = new Set<string>([canon]);
  if (ISO3_TERM_TO_BIB[canon]) tags.add(ISO3_TERM_TO_BIB[canon]!);
  return [...tags];
}

export async function getOptimizerPolicy(db: pg.Pool): Promise<OptimizerPolicy> {
  const raw = (await getSetting<Partial<OptimizerPolicy>>(db, 'media.optimizer')) ?? {};
  const cleanLangs = (arr: unknown) =>
    Array.isArray(arr) ? [...new Set(arr.map((x) => String(x).trim().toLowerCase()).filter((x) => /^[a-z]{2,3}$/.test(x)))] : [];
  const addCompatAudio = raw.addCompatAudio === 'off' || raw.addCompatAudio === 'ac3' || raw.addCompatAudio === 'aac'
    ? raw.addCompatAudio
    : DEFAULT_OPTIMIZER_POLICY.addCompatAudio;
  return {
    enabled: Boolean(raw.enabled),
    autoOptimizeOnImport: Boolean(raw.autoOptimizeOnImport),
    remuxLegacyContainers: raw.remuxLegacyContainers ?? DEFAULT_OPTIMIZER_POLICY.remuxLegacyContainers,
    addCompatAudio,
    faststartMp4: raw.faststartMp4 ?? DEFAULT_OPTIMIZER_POLICY.faststartMp4,
    keepAudioLanguages: cleanLangs(raw.keepAudioLanguages),
    keepSubtitleLanguages: cleanLangs(raw.keepSubtitleLanguages),
  };
}

export async function setOptimizerPolicy(db: pg.Pool, patch: Partial<OptimizerPolicy>): Promise<OptimizerPolicy> {
  const next = { ...(await getOptimizerPolicy(db)), ...patch };
  await setSetting(db, 'media.optimizer', next);
  return next;
}

export type DirectPlayIssue = {
  fileId: string;
  workId: string;
  title: string;
  kind: string;
  path: string;
  size: number;
  issues: {
    code: 'legacy-container' | 'lossless-audio-only' | 'image-subs-only' | 'unwanted-sub-languages' | 'mp4-faststart';
    severity: 'warning' | 'info';
    label: string;
    recommendedAction?: OptimizerAction;
  }[];
};

/** Audits library video files using container extension + ffprobe MediaInfo to pinpoint Direct Play transcode traps. */
export async function auditDirectPlayHealth(db: pg.Pool, limit = 150): Promise<{
  totalScanned: number;
  issueFiles: number;
  summary: { legacyContainers: number; losslessAudioOnly: number; imageSubsOnly: number; unwantedLanguages: number };
  items: DirectPlayIssue[];
}> {
  const policy = await getOptimizerPolicy(db);
  const { rows } = await db.query<{
    id: string;
    workId: string;
    title: string;
    kind: string;
    path: string;
    size: string;
    facts: { mediaInfo?: MediaInfo; optimizedFaststart?: boolean; compatAudioAdded?: boolean };
  }>(
    `select f.id, f.work_id as "workId", w.title, w.kind, f.path, f.size, f.facts
     from file f join work w on w.id = f.work_id
     where w.kind in ('movie', 'series') and w.added_at is not null and w.status = 'active'
     order by f.size desc`,
  );

  const summary = { legacyContainers: 0, losslessAudioOnly: 0, imageSubsOnly: 0, unwantedLanguages: 0 };
  const items: DirectPlayIssue[] = [];
  let issueFiles = 0;

  for (const r of rows) {
    const ext = extname(r.path).toLowerCase();
    const mi = r.facts?.mediaInfo;
    const issues: DirectPlayIssue['issues'] = [];

    if (LEGACY_CONTAINERS.has(ext)) {
      summary.legacyContainers++;
      issues.push({
        code: 'legacy-container',
        severity: 'warning',
        label: `Legacy ${ext.slice(1).toUpperCase()} container often triggers remux/transcode`,
        recommendedAction: 'remux-mkv',
      });
    }

    const codecs = mi?.audioCodecs ?? [];
    if (
      codecs.length > 0
      && codecs.some((c) => LOSSLESS_ONLY_AUDIO.has(c))
      && !codecs.some((c) => COMPAT_AUDIO.has(c))
      && !r.facts?.compatAudioAdded
    ) {
      summary.losslessAudioOnly++;
      issues.push({
        code: 'lossless-audio-only',
        severity: 'warning',
        label: `${codecs.join(' / ')} without an AAC/AC3 compatibility track`,
        ...(policy.addCompatAudio !== 'off' ? { recommendedAction: 'add-compat-audio' as const } : {}),
      });
    }

    if (mi?.hasImageSubtitles && !mi?.hasTextSubtitles) {
      summary.imageSubsOnly++;
      issues.push({
        code: 'image-subs-only',
        severity: 'info',
        label: 'PGS/VobSub image subtitles only (burn-in transcode risk on 4K/HDR)',
      });
    }

    if (policy.keepSubtitleLanguages.length && mi?.subtitleLanguages?.length) {
      const keep = new Set(policy.keepSubtitleLanguages.map(canonicalLang));
      const extras = mi.subtitleLanguages.filter((l) => !keep.has(canonicalLang(l)));
      if (extras.length > 0) {
        summary.unwantedLanguages++;
        issues.push({
          code: 'unwanted-sub-languages',
          severity: 'info',
          label: `Contains ${extras.length} non-preferred subtitle language(s): ${extras.slice(0, 4).join(', ').toUpperCase()}`,
          recommendedAction: 'strip-streams',
        });
      }
    }

    if (ext === '.mp4' && policy.faststartMp4 && !r.facts?.optimizedFaststart && !issues.length) {
      issues.push({
        code: 'mp4-faststart',
        severity: 'info',
        label: 'MP4 can be faststart-remuxed for instant seek & streaming start',
        recommendedAction: 'remux-mp4-faststart',
      });
    }

    if (issues.length) {
      issueFiles++;
      if (items.length < limit) {
        items.push({ fileId: r.id, workId: r.workId, title: r.title, kind: r.kind, path: r.path, size: Number(r.size), issues });
      }
    }
  }

  return { totalScanned: rows.length, issueFiles, summary, items };
}

/** Runs a quick decode/container integrity verification using ffmpeg + ffprobe without modifying the file. */
export async function checkFileIntegrity(
  db: pg.Pool,
  fileId: string,
  runner: OptimizerRunner = defaultRunner,
): Promise<{ ok: boolean; fileId: string; path: string; detail: string; error?: string }> {
  const { rows: [f] } = await db.query<{ id: string; work_id: string; path: string; size: string }>(
    `select id, work_id, path, size from file where id = $1`,
    [fileId],
  );
  if (!f) throw Object.assign(new Error('File not found'), { statusCode: 404 });

  const st = await stat(f.path).catch(() => null);
  if (!st || !st.isFile() || st.size === 0) {
    const errMsg = !st ? 'File is missing on disk' : 'File is empty (0 bytes)';
    await db.query(
      `insert into media_optimize_job (work_id, file_id, file_path, action, status, before_bytes, error, completed_at)
       values ($1, $2, $3, 'integrity-check', 'failed', $4, $5, now())`,
      [f.work_id, f.id, f.path, Number(f.size), errMsg],
    );
    return { ok: false, fileId: f.id, path: f.path, detail: errMsg, error: errMsg };
  }

  try {
    const { stderr } = await runner('ffmpeg', ['-v', 'error', '-protocol_whitelist', 'file', '-i', f.path, '-t', '5', '-f', 'null', '-'], 30_000);
    const warnings = stderr.trim();
    const ok = warnings.length === 0;
    const detail = ok ? 'Container header and initial stream decode passed cleanly.' : warnings.slice(0, 500);
    await db.query(
      `insert into media_optimize_job (work_id, file_id, file_path, action, status, before_bytes, after_bytes, detail, error, completed_at)
       values ($1, $2, $3, 'integrity-check', $4, $5, $5, $6, $7, now())`,
      [f.work_id, f.id, f.path, ok ? 'completed' : 'failed', st.size, ok ? detail : null, ok ? null : detail],
    );
    return { ok, fileId: f.id, path: f.path, detail, ...(ok ? {} : { error: detail }) };
  } catch (err) {
    const msg = (err as Error).message || 'ffmpeg integrity check failed';
    await db.query(
      `insert into media_optimize_job (work_id, file_id, file_path, action, status, before_bytes, error, completed_at)
       values ($1, $2, $3, 'integrity-check', 'failed', $4, $5, now())`,
      [f.work_id, f.id, f.path, st.size, msg.slice(0, 500)],
    );
    return { ok: false, fileId: f.id, path: f.path, detail: msg, error: msg };
  }
}

/**
 * Executes a zero-reencode Direct-Play optimization (stream-copy remux, +faststart, compat AAC/AC3 track, or stream language strip)
 * using an atomic temp file + rename so the source file is never harmed if ffmpeg fails.
 */
export async function optimizeMediaFile(
  db: pg.Pool,
  fileId: string,
  action: Exclude<OptimizerAction, 'integrity-check'>,
  opts: { runner?: OptimizerRunner; fetch?: typeof fetch } = {},
): Promise<{ jobId: string; fileId: string; path: string; beforeBytes: number; afterBytes: number; detail: string }> {
  const runner = opts.runner ?? defaultRunner;
  const policy = await getOptimizerPolicy(db);
  const { rows: [f] } = await db.query<{ id: string; work_id: string; path: string; size: string; facts: Record<string, unknown> }>(
    `select id, work_id, path, size, facts from file where id = $1`,
    [fileId],
  );
  if (!f) throw Object.assign(new Error('File not found'), { statusCode: 404 });

  const st = await stat(f.path).catch(() => null);
  if (!st || !st.isFile()) throw Object.assign(new Error('Media file is missing on disk'), { statusCode: 404 });
  const beforeBytes = st.size;

  const dir = dirname(f.path);
  const oldExt = extname(f.path);
  const stem = basename(f.path, oldExt);
  const targetExt = action === 'remux-mkv' ? '.mkv' : action === 'remux-mp4-faststart' ? '.mp4' : oldExt || '.mkv';
  const finalPath = join(dir, `${stem}${targetExt}`);
  const tmpPath = join(dir, `.muse-opt-${randomUUID()}${targetExt}`);

  if (action === 'add-compat-audio' && policy.addCompatAudio === 'off') {
    throw Object.assign(new Error('Compatibility audio generation is disabled in optimizer settings (addCompatAudio is "off")'), { statusCode: 400 });
  }

  // Prevent clobbering another library file or an existing file on disk when changing container extension.
  if (finalPath !== f.path) {
    const { rows: dup } = await db.query(`select 1 from file where path = $1 and id <> $2`, [finalPath, f.id]);
    if (dup.length > 0) {
      throw Object.assign(new Error(`Target file already tracked in library: ${basename(finalPath)}`), { statusCode: 409 });
    }
    const existing = await lstat(finalPath).then(() => true, (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? false : (() => { throw e; })()));
    if (existing) {
      throw Object.assign(new Error(`Target file already exists on disk: ${basename(finalPath)}`), { statusCode: 409 });
    }
  }

  const args: string[] = ['-y', '-v', 'error', '-protocol_whitelist', 'file', '-i', f.path];
  let detail = '';

  if (action === 'remux-mkv') {
    args.push('-map', '0', '-c', 'copy', tmpPath);
    detail = `Remuxed ${oldExt || 'file'} to MKV via lossless stream copy`;
  } else if (action === 'remux-mp4-faststart') {
    args.push('-map', '0', '-c', 'copy', '-movflags', '+faststart', tmpPath);
    detail = 'Remuxed MP4 with +faststart moov atom at front';
  } else if (action === 'add-compat-audio') {
    const codec = policy.addCompatAudio === 'ac3' ? 'ac3' : 'aac';
    const bitrate = codec === 'ac3' ? '384k' : '192k';
    const channels = codec === 'ac3' ? '6' : '2';
    // Determine existing audio stream count so we target the appended output track by numeric index (ffmpeg has no `:last` specifier).
    let audioCount = ((f.facts?.mediaInfo as MediaInfo | undefined)?.audioCodecs?.length) || 1;
    try {
      const { stdout } = await runner('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 'a', '-protocol_whitelist', 'file', f.path], 15_000);
      const parsed = JSON.parse(stdout || '{}') as { streams?: unknown[] };
      if (Array.isArray(parsed.streams) && parsed.streams.length > 0) audioCount = parsed.streams.length;
    } catch {
      // Fall back to MediaInfo audio count / 1 when ffprobe is unavailable in tests.
    }
    const newIdx = Math.max(1, audioCount);
    // Keep all original video, audio, and subtitle streams untouched; append a Direct-Play compatible audio track from a:0.
    args.push(
      '-map', '0:v?',
      '-map', '0:a?',
      '-map', '0:a:0',
      '-map', '0:s?',
      '-c', 'copy',
      `-c:a:${newIdx}`, codec,
      `-b:a:${newIdx}`, bitrate,
      `-ac:a:${newIdx}`, channels,
      `-metadata:s:a:${newIdx}`, `title=Compatibility ${codec.toUpperCase()}`,
      tmpPath,
    );
    detail = `Added ${codec.toUpperCase()} compatibility audio track alongside original lossless audio`;
  } else {
    // strip-streams: keep video + preferred audio/subtitle languages (falling back to all streams of that type if no policy set)
    args.push('-map', '0:v?');
    if (policy.keepAudioLanguages.length) {
      const tags = new Set(policy.keepAudioLanguages.flatMap(ffmpegLangTags));
      for (const tag of tags) args.push('-map', `0:a:m:language:${tag}?`);
      args.push('-map', '0:a:0?');
    } else {
      args.push('-map', '0:a?');
    }
    if (policy.keepSubtitleLanguages.length) {
      const tags = new Set(policy.keepSubtitleLanguages.flatMap(ffmpegLangTags));
      for (const tag of tags) args.push('-map', `0:s:m:language:${tag}?`);
    } else {
      args.push('-map', '0:s?');
    }
    args.push('-c', 'copy', tmpPath);
    detail = 'Stripped non-preferred language streams via lossless stream copy';
  }

  const { rows: [job] } = await db.query<{ id: string }>(
    `insert into media_optimize_job (work_id, file_id, file_path, action, status, before_bytes, detail)
     values ($1, $2, $3, $4, 'running', $5, $6) returning id`,
    [f.work_id, f.id, f.path, action, beforeBytes, detail],
  );

  let backupPath: string | null = null;
  let installedNew = false;
  let outSize = 0;

  try {
    await runner('ffmpeg', args, 10 * 60_000);
    const outStat = await stat(tmpPath).catch(() => null);
    if (!outStat || !outStat.isFile() || outStat.size < 16) {
      throw new Error('Optimizer produced an empty or missing output file');
    }
    outSize = outStat.size;

    if (finalPath === f.path) {
      // Keep a recoverable backup of the original until DB persistence commits.
      backupPath = join(dir, `.muse-opt-bak-${randomUUID()}${oldExt}`);
      await rename(f.path, backupPath);
      await rename(tmpPath, finalPath);
      installedNew = true;
    } else {
      // Atomic no-clobber install; original f.path remains untouched on disk until DB commits.
      await link(tmpPath, finalPath);
      await unlink(tmpPath).catch(() => undefined);
      installedNew = true;
    }

    // Refresh ffprobe facts best-effort and mark optimizer flags.
    const probed = await probeFile(finalPath).catch(() => null);
    const nextFacts: Record<string, unknown> = {
      ...mergeMediaInfo(f.facts ?? {}, probed),
      ...(action === 'remux-mp4-faststart' ? { optimizedFaststart: true } : {}),
      ...(action === 'add-compat-audio' ? { compatAudioAdded: true } : {}),
    };
    await db.query(`update file set path = $2, size = $3, facts = $4 where id = $1`, [f.id, finalPath, outSize, JSON.stringify(nextFacts)]);
    await db.query(
      `update media_optimize_job set status = 'completed', file_path = $2, after_bytes = $3, completed_at = now() where id = $1`,
      [job!.id, finalPath, outSize],
    );
  } catch (err) {
    // Roll back filesystem state so DB and disk stay consistent.
    if (installedNew) {
      if (backupPath) {
        await unlink(finalPath).catch(() => undefined);
        await rename(backupPath, f.path).catch(() => undefined);
      } else if (finalPath !== f.path) {
        await unlink(finalPath).catch(() => undefined);
      }
    } else if (backupPath) {
      await rename(backupPath, f.path).catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    const msg = (err as Error).message || 'Optimization failed';
    const statusCode = (err as NodeJS.ErrnoException).code === 'EEXIST' ? 409 : ((err as { statusCode?: number }).statusCode ?? 500);
    await db.query(
      `update media_optimize_job set status = 'failed', error = $2, completed_at = now() where id = $1`,
      [job!.id, msg.slice(0, 500)],
    ).catch(() => undefined);
    throw Object.assign(new Error(msg), { statusCode });
  }

  // DB committed: now safe to remove the superseded original / backup file and notify side effects.
  if (backupPath) await unlink(backupPath).catch(() => undefined);
  else if (finalPath !== f.path) await unlink(f.path).catch(() => undefined);
  await logActivity(db, { kind: 'optimized', workId: f.work_id, message: `${detail} (${basename(finalPath)})` }).catch(() => undefined);
  await refreshMediaServers(db, [dir], opts.fetch).catch(() => undefined);
  return { jobId: job!.id, fileId: f.id, path: finalPath, beforeBytes, afterBytes: outSize, detail };
}

export function optimizerRoutes(
  app: FastifyInstance,
  { db, fetch: f, runner }: { db: pg.Pool; fetch?: typeof fetch; runner?: OptimizerRunner },
) {
  app.get('/api/settings/optimizer', async () => getOptimizerPolicy(db));

  app.put<{ Body: Partial<OptimizerPolicy> }>('/api/settings/optimizer', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          autoOptimizeOnImport: { type: 'boolean' },
          remuxLegacyContainers: { type: 'boolean' },
          addCompatAudio: { enum: ['off', 'aac', 'ac3'] },
          faststartMp4: { type: 'boolean' },
          keepAudioLanguages: { type: 'array', maxItems: 10, items: { type: 'string', pattern: '^[a-zA-Z]{2,3}$' } },
          keepSubtitleLanguages: { type: 'array', maxItems: 10, items: { type: 'string', pattern: '^[a-zA-Z]{2,3}$' } },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can update optimizer settings' });
    return setOptimizerPolicy(db, req.body);
  });

  app.get<{ Querystring: { limit?: number } }>('/api/optimizer/audit', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 500 } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can audit Direct Play health' });
    return auditDirectPlayHealth(db, req.query.limit ?? 150);
  });

  app.get('/api/optimizer/jobs', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view optimizer jobs' });
    const { rows } = await db.query(
      `select j.id, j.work_id as "workId", w.title, j.file_id as "fileId", j.file_path as "filePath", j.action, j.status,
              j.before_bytes::bigint as "beforeBytes", j.after_bytes::bigint as "afterBytes", j.detail, j.error,
              j.created_at as "createdAt", j.completed_at as "completedAt"
       from media_optimize_job j left join work w on w.id = j.work_id
       order by j.created_at desc limit 50`,
    );
    return {
      jobs: rows.map((r) => ({
        ...r,
        beforeBytes: r.beforeBytes != null ? Number(r.beforeBytes) : null,
        afterBytes: r.afterBytes != null ? Number(r.afterBytes) : null,
      })),
    };
  });

  app.post<{ Body: { fileId: string; action: Exclude<OptimizerAction, 'integrity-check'> } }>('/api/optimizer/run', {
    schema: {
      body: {
        type: 'object',
        required: ['fileId', 'action'],
        additionalProperties: false,
        properties: {
          fileId: { type: 'string', format: 'uuid' },
          action: { enum: ['remux-mkv', 'remux-mp4-faststart', 'add-compat-audio', 'strip-streams'] },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run media optimization' });
    return optimizeMediaFile(db, req.body.fileId, req.body.action, { runner, fetch: f });
  });

  app.post<{ Params: { fileId: string } }>('/api/optimizer/integrity/:fileId', {
    schema: { params: { type: 'object', properties: { fileId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run integrity checks' });
    return checkFileIntegrity(db, req.params.fileId, runner);
  });
}
