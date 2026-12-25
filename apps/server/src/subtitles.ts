// Full Bazarr-grade Subtitle Studio:
// pulls multi-provider subtitles (OpenSubtitles, Subdl, Podnapisi, AnimeTosho) from MUSE's Aggregator API first
// (zero local API key required) with direct OpenSubtitles fallback, plus HI/ad cleaning, ±ms timing shift,
// embedded MKV/MP4 SRT extraction, and ffsubsync/alass audio timing alignment.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, copyFile, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Aggregator } from '@muse/cache';
import type { Fetch } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { assertPlainMedia, resolveBin, type ManagedTool } from './bins.ts';
import { getSetting, logActivity, setSetting } from './jobs.ts';
import { entryById } from './library.ts';
import type { MetadataKeys } from './routes-acquire.ts';
import { refreshMediaServers } from './routes-mediaserver.ts';
import { unsealRecord } from './secrets.ts';
import { scopeFor } from './access.ts';

const execFileP = promisify(execFile);
const OPENSUBTITLES = 'https://api.opensubtitles.com/api/v1';
const SUB_EXT = /\.(srt|ass|ssa|vtt|sub)$/i;
const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'tx3g']);

const ISO2_TO_3: Record<string, string> = {
  en: 'eng', es: 'spa', fr: 'fra', de: 'deu', ja: 'jpn', it: 'ita', pt: 'por',
  ko: 'kor', zh: 'zho', ru: 'rus', nl: 'nld', sv: 'swe', pl: 'pol', ar: 'ara',
  tr: 'tur', da: 'dan', fi: 'fin', no: 'nor', nb: 'nob', cs: 'ces', hu: 'hun',
  el: 'ell', he: 'heb', hi: 'hin', id: 'ind', ro: 'ron', th: 'tha', uk: 'ukr', vi: 'vie',
};
const ISO3_BIB_TO_TERM: Record<string, string> = {
  fre: 'fra', ger: 'deu', chi: 'zho', dut: 'nld', cze: 'ces', gre: 'ell', rum: 'ron',
};

function canonicalLang(code: string | undefined): string {
  const clean = (code ?? '').trim().toLowerCase().split(/[-_]/)[0] ?? '';
  if (!clean) return '';
  if (clean.length === 2) return ISO2_TO_3[clean] ?? clean;
  return ISO3_BIB_TO_TERM[clean] ?? clean;
}

export type SubtitlePolicy = {
  enabled: boolean;
  languages: string[];
  fix4kBurnIn: boolean;
  hearingImpaired: boolean;
  autoClean: boolean;
};

export const DEFAULT_SUBTITLE_POLICY: SubtitlePolicy = {
  enabled: false,
  languages: ['en'],
  fix4kBurnIn: true,
  hearingImpaired: false,
  autoClean: false,
};

export type SubtitleCandidate = {
  id: string;
  provider: 'opensubtitles' | 'subdl' | 'podnapisi' | 'animetosho';
  fileId?: number;
  release: string;
  language: string;
  format: 'srt' | 'ass' | 'vtt';
  hearingImpaired: boolean;
  forced?: boolean;
  downloadCount: number;
  ratings: number;
  fromTrusted: boolean;
  score?: number;
};

export async function openSubtitlesKey(db: pg.Pool): Promise<string | undefined> {
  const keys = unsealRecord(await getSetting<MetadataKeys & { opensubtitles?: string }>(db, 'metadataKeys'));
  return keys.opensubtitles || process.env.OPENSUBTITLES_API_KEY || undefined;
}

export async function getSubtitlePolicy(db: pg.Pool): Promise<SubtitlePolicy> {
  const raw = (await getSetting<Partial<SubtitlePolicy>>(db, 'subtitles.policy')) ?? {};
  const langs = Array.isArray(raw.languages)
    ? [...new Set(raw.languages.map((l) => String(l).trim().toLowerCase()).filter((l) => /^[a-z]{2,3}$/.test(l)))]
    : DEFAULT_SUBTITLE_POLICY.languages;
  return {
    enabled: Boolean(raw.enabled),
    languages: langs.length ? langs : DEFAULT_SUBTITLE_POLICY.languages,
    fix4kBurnIn: raw.fix4kBurnIn ?? DEFAULT_SUBTITLE_POLICY.fix4kBurnIn,
    hearingImpaired: Boolean(raw.hearingImpaired),
    autoClean: Boolean(raw.autoClean),
  };
}

export function subtitlePathFor(videoPath: string, language: string, format: 'srt' | 'ass' | 'vtt' = 'srt'): string {
  const ext = extname(videoPath);
  const stem = ext ? videoPath.slice(0, -ext.length) : videoPath;
  return `${stem}.${language.toLowerCase()}.${format}`;
}

async function writeAtomicText(destPath: string, content: string): Promise<void> {
  const tmp = join(dirname(destPath), `.sub-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, destPath);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

async function writeSubtitleSafely(
  destPath: string,
  content: string,
  force: boolean,
): Promise<{ ok: true; backupPath?: string } | { ok: false; exists: true }> {
  if (!force) {
    try {
      await writeFile(destPath, content, { encoding: 'utf8', flag: 'wx' });
      return { ok: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return { ok: false, exists: true };
      throw err;
    }
  }
  let backupPath: string | undefined;
  const bak = `${destPath}.bak`;
  try {
    await copyFile(destPath, bak);
    backupPath = bak;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await writeAtomicText(destPath, content);
  return { ok: true, backupPath };
}

// ---------- Subtitle Cleaning & Timestamp Shifting Utilities ----------

const AD_CUE_RE = /(opensubtitles\.org|subscene\.com|addic7ed\.com|podnapisi\.net|subdl\.com|sync(?:ed)?\s*(?:&|and)\s*correct(?:ed)?\s*by|subtitles?\s*by\b|downloaded\s+from\s+\S+|^\s*[\w.-]+\s+subtitles\s*$|advertise your product|support us and become vip)/i;

/** Strips hearing-impaired sound/speaker cues (`[music playing]`, `(sighs)`, `♪ ... ♪`) and watermark/ad cues from an SRT. */
export function cleanSubtitleContent(raw: string): { content: string; removedCues: number; cleanedLines: number } {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^\uFEFF/, '');
  const blocks = normalized.split(/\n{2,}/);
  const kept: string[] = [];
  let removedCues = 0;
  let cleanedLines = 0;
  let seq = 1;

  for (const block of blocks) {
    const lines = block.split('\n');
    const tsIdx = lines.findIndex((l) => l.includes('-->'));
    if (tsIdx < 0) continue;
    const timing = lines[tsIdx]!;
    const textLines = lines.slice(tsIdx + 1);
    const joined = textLines.join(' ');
    if (AD_CUE_RE.test(joined)) {
      removedCues++;
      continue;
    }

    const outLines: string[] = [];
    for (const line of textLines) {
      let next = line
        // Strip bracketed / parenthesized HI annotations like [music playing], (sighs)
        .replace(/\[[^\]]*\]/g, '')
        .replace(/\([^)]*\)/g, '')
        // Strip music-note-only cues
        .replace(/^[\s♪♫#*]+$/g, '')
        // Strip ALL-CAPS speaker prefixes like "PAUL: " or "- CHANI: "
        .replace(/^(\s*-?\s*)[A-Z][A-Z0-9 .'-]{1,22}:\s+/, '$1')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (next === '-' || next === '♪' || next === '♫') next = '';
      if (next !== line.trim()) cleanedLines++;
      if (next) outLines.push(next);
    }

    if (!outLines.length) {
      removedCues++;
      continue;
    }
    kept.push(`${seq++}\n${timing}\n${outLines.join('\n')}`);
  }

  return { content: kept.length ? `${kept.join('\n\n')}\n` : '', removedCues, cleanedLines };
}

const formatSrtTs = (ms: number, sep: ',' | '.', omitHoursWhenZero = false): string => {
  const clamped = Math.max(0, Math.round(ms));
  const h = Math.floor(clamped / 3_600_000);
  const m = Math.floor((clamped % 3_600_000) / 60_000);
  const s = Math.floor((clamped % 60_000) / 1000);
  const rem = clamped % 1000;
  if (omitHoursWhenZero && h === 0) {
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(rem).padStart(3, '0')}`;
  }
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(rem).padStart(3, '0')}`;
};

/** Shifts all SRT/VTT cue timestamps by `offsetMs` (positive delays, negative advances, clamped at 00:00:00). */
export function shiftSubtitleContent(raw: string, offsetMs: number): { content: string; shiftedCues: number } {
  let shiftedCues = 0;
  const content = raw.replace(
    /(?:(\d{2}):)?(\d{2}):(\d{2})([,.])(\d{3})\s*-->\s*(?:(\d{2}):)?(\d{2}):(\d{2})([,.])(\d{3})/g,
    (_, h1: string | undefined, m1: string, s1: string, sep1: ',' | '.', ms1: string, h2: string | undefined, m2: string, s2: string, sep2: ',' | '.', ms2: string) => {
      shiftedCues++;
      const t1 = Number(h1 ?? 0) * 3_600_000 + Number(m1) * 60_000 + Number(s1) * 1000 + Number(ms1) + offsetMs;
      const t2 = Number(h2 ?? 0) * 3_600_000 + Number(m2) * 60_000 + Number(s2) * 1000 + Number(ms2) + offsetMs;
      return `${formatSrtTs(t1, sep1, !h1)} --> ${formatSrtTs(t2, sep2, !h2)}`;
    },
  );
  return { content, shiftedCues };
}

// ---------- Search & Download (Aggregator-first, direct OpenSubtitles fallback) ----------

export async function searchOpenSubtitles(
  db: pg.Pool,
  workId: string,
  language: string,
  fetchImpl: Fetch = fetch,
  opts: { season?: number; episode?: number; agg?: Aggregator; providers?: string } = {},
): Promise<{ ok: true; source: 'aggregator' | 'direct'; providersQueried?: string[]; results: SubtitleCandidate[] } | { ok: false; status: number; error: string }> {
  const { rows: [w] } = await db.query<{ title: string; year: number | null; kind: string; imdb: string | null; tmdb: string | null; anidb: string | null }>(
    `select w.title, w.year, w.kind,
       (select value from external_id where work_id = w.id and provider = 'imdb' and status = 'current' limit 1) as imdb,
       (select value from external_id where work_id = w.id and provider = 'tmdb' and status = 'current' limit 1) as tmdb,
       (select value from external_id where work_id = w.id and provider = 'anidb' and status = 'current' limit 1) as anidb
     from work w where w.id = $1`,
    [workId],
  );
  if (!w) return { ok: false, status: 404, error: 'Title not found' };

  // 1. Try MUSE Aggregator API first (zero local API keys, multi-provider + shared Postgres cache).
  if (opts.agg) {
    const aggParams: Record<string, string> = {
      language: language.toLowerCase(),
      query: w.title,
      ...(w.imdb ? { imdb: w.imdb } : {}),
      ...(w.tmdb ? { tmdb: w.tmdb } : {}),
      ...(w.anidb ? { anidb: w.anidb, anime: '1' } : {}),
      ...(opts.season !== undefined ? { season: String(opts.season) } : {}),
      ...(opts.episode !== undefined ? { episode: String(opts.episode) } : {}),
      ...(opts.providers ? { providers: opts.providers } : {}),
    };
    const aggRes = await opts.agg.subtitlesSearch<{
      language: string;
      providersQueried: string[];
      results: SubtitleCandidate[];
    }>(aggParams);
    if (aggRes && Array.isArray(aggRes.results)) {
      return { ok: true, source: 'aggregator', providersQueried: aggRes.providersQueried ?? [], results: aggRes.results };
    }
  }

  // 2. Fallback to direct OpenSubtitles API when a local key is configured.
  const apiKey = await openSubtitlesKey(db);
  if (!apiKey) {
    return { ok: false, status: 400, error: 'Set OPENSUBTITLES_API_KEY (or connect the MUSE Aggregator) to search subtitles.' };
  }

  const qs = new URLSearchParams({ languages: language });
  if (w.imdb) {
    if (opts.season !== undefined) qs.set('parent_imdb_id', w.imdb.replace(/^tt/i, ''));
    else qs.set('imdb_id', w.imdb.replace(/^tt/i, ''));
  } else if (w.tmdb) {
    if (opts.season !== undefined) qs.set('parent_tmdb_id', w.tmdb);
    else qs.set('tmdb_id', w.tmdb);
  } else {
    qs.set('query', w.title);
  }
  if (opts.season !== undefined) qs.set('season_number', String(opts.season));
  if (opts.episode !== undefined) qs.set('episode_number', String(opts.episode));

  const res = await fetchImpl(`${OPENSUBTITLES}/subtitles?${qs}`, {
    headers: { 'Api-Key': apiKey, 'User-Agent': 'Muse360 v1.0', accept: 'application/json' },
  });
  if (!res.ok) return { ok: false, status: 502, error: `OpenSubtitles returned HTTP ${res.status}` };
  const body = (await res.json()) as {
    data?: {
      attributes?: {
        language?: string;
        release?: string;
        hearing_impaired?: boolean;
        download_count?: number;
        ratings?: number;
        from_trusted?: boolean;
        files?: { file_id?: number }[];
      };
    }[];
  };
  const results: SubtitleCandidate[] = (body.data ?? [])
    .map((d) => d.attributes)
    .filter((a): a is NonNullable<typeof a> => Boolean(a?.files?.[0]?.file_id))
    .slice(0, 15)
    .map((a) => {
      const fid = Number(a.files![0]!.file_id);
      return {
        id: `opensubtitles:${fid}`,
        provider: 'opensubtitles' as const,
        fileId: fid,
        release: String(a.release ?? w.title),
        language: String(a.language ?? language),
        format: 'srt' as const,
        hearingImpaired: Boolean(a.hearing_impaired),
        downloadCount: Number(a.download_count ?? 0),
        ratings: Number(a.ratings ?? 0),
        fromTrusted: Boolean(a.from_trusted),
      };
    });
  return { ok: true, source: 'direct', providersQueried: ['opensubtitles'], results };
}

export async function downloadSubtitleCandidate(
  db: pg.Pool,
  workId: string,
  videoPath: string,
  candidateId: string,
  language: string,
  fetchImpl: Fetch = fetch,
  opts: { agg?: Aggregator; format?: 'srt' | 'ass' | 'vtt'; force?: boolean } = {},
): Promise<{ ok: true; path: string; provider: string; cached?: boolean; backupPath?: string } | { ok: false; status: number; error: string; exists?: true; path?: string }> {
  const policy = await getSubtitlePolicy(db);
  const preferredFmt = opts.format ?? 'srt';
  const force = Boolean(opts.force);

  // 1. Try MUSE Aggregator download first (serves cached subtitle payload across all installs).
  if (opts.agg) {
    const dl = await opts.agg.subtitlesDownload(candidateId, preferredFmt);
    if (dl?.content) {
      const finalContent = policy.autoClean && dl.format === 'srt' ? cleanSubtitleContent(dl.content).content : dl.content;
      const outPath = subtitlePathFor(videoPath, language, dl.format);
      const written = await writeSubtitleSafely(outPath, finalContent, force);
      if (!written.ok) {
        return { ok: false, status: 409, exists: true, path: outPath, error: 'Subtitle file already exists. Confirm to replace it.' };
      }
      await refreshMediaServers(db, [dirname(outPath)], fetchImpl).catch(() => {});
      await logActivity(db, {
        kind: 'subtitle-downloaded',
        workId,
        message: `Saved ${language.toUpperCase()} ${dl.format.toUpperCase()} subtitle from ${dl.provider} next to ${basename(videoPath)}`,
      });
      return { ok: true, path: outPath, provider: dl.provider, cached: dl.cached, ...(written.backupPath ? { backupPath: written.backupPath } : {}) };
    }
  }

  // 2. Fallback to direct OpenSubtitles when candidate is an OpenSubtitles numeric ID and local key is configured.
  const osMatch = /^opensubtitles:(\d+)$/.exec(candidateId);
  if (osMatch) {
    return downloadOpenSubtitle(db, workId, videoPath, Number(osMatch[1]), language, fetchImpl, preferredFmt === 'vtt' ? 'vtt' : 'srt', { force });
  }
  return { ok: false, status: 502, error: 'Could not download subtitle from the MUSE Aggregator' };
}

export async function downloadOpenSubtitle(
  db: pg.Pool,
  workId: string,
  videoPath: string,
  fileId: number,
  language: string,
  fetchImpl: Fetch = fetch,
  format: 'srt' | 'vtt' = 'srt',
  opts: { force?: boolean } = {},
): Promise<{ ok: true; path: string; provider: 'opensubtitles'; backupPath?: string } | { ok: false; status: number; error: string; exists?: true; path?: string }> {
  const apiKey = await openSubtitlesKey(db);
  if (!apiKey) return { ok: false, status: 400, error: 'OpenSubtitles API key not configured.' };

  const force = Boolean(opts.force);
  const outPath = subtitlePathFor(videoPath, language, format);
  if (!force) {
    const alreadyThere = await access(outPath).then(() => true, () => false);
    if (alreadyThere) {
      return { ok: false, status: 409, exists: true, path: outPath, error: 'Subtitle file already exists. Confirm to replace it.' };
    }
  }

  const dlRes = await fetchImpl(`${OPENSUBTITLES}/download`, {
    method: 'POST',
    headers: { 'Api-Key': apiKey, 'User-Agent': 'Muse360 v1.0', 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ file_id: fileId, sub_format: format === 'vtt' ? 'webvtt' : 'srt' }),
  });
  if (!dlRes.ok) return { ok: false, status: 502, error: `OpenSubtitles download failed (HTTP ${dlRes.status})` };
  const { link } = (await dlRes.json()) as { link?: string };
  if (!link) return { ok: false, status: 502, error: 'OpenSubtitles returned no download link' };

  const srtRes = await fetchImpl(link, { headers: { 'User-Agent': 'Muse360 v1.0' } });
  if (!srtRes.ok) return { ok: false, status: 502, error: `Couldn’t fetch subtitle file (HTTP ${srtRes.status})` };
  const rawText = await srtRes.text();
  const policy = await getSubtitlePolicy(db);
  const subText = policy.autoClean && format === 'srt' ? cleanSubtitleContent(rawText).content : rawText;

  const written = await writeSubtitleSafely(outPath, subText, force);
  if (!written.ok) {
    return { ok: false, status: 409, exists: true, path: outPath, error: 'Subtitle file already exists. Confirm to replace it.' };
  }
  await refreshMediaServers(db, [dirname(outPath)], fetchImpl).catch(() => {});
  await logActivity(db, {
    kind: 'subtitle-downloaded',
    workId,
    message: `Saved ${language.toUpperCase()} ${format.toUpperCase()} subtitle next to ${basename(videoPath)}`,
  });
  return { ok: true, path: outPath, provider: 'opensubtitles', ...(written.backupPath ? { backupPath: written.backupPath } : {}) };
}

function pickBestCandidate(candidates: SubtitleCandidate[], preferHi: boolean): SubtitleCandidate | undefined {
  if (!candidates.length) return undefined;
  return [...candidates].sort((a, b) => {
    const hiScore = (c: SubtitleCandidate) => (preferHi ? (c.hearingImpaired ? 1 : 0) : (c.hearingImpaired ? 0 : 1));
    if (hiScore(b) !== hiScore(a)) return hiScore(b) - hiScore(a);
    if ((b.score ?? 0) !== (a.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0);
    if (Number(b.fromTrusted) !== Number(a.fromTrusted)) return Number(b.fromTrusted) - Number(a.fromTrusted);
    if (b.ratings !== a.ratings) return b.ratings - a.ratings;
    return b.downloadCount - a.downloadCount;
  })[0];
}

/**
 * Background / post-import subtitle scanner: checks library video files for missing preferred-language SRT sidecars
 * and downloads the highest-scoring clean subtitle from the Aggregator API (or direct OpenSubtitles fallback).
 */
export async function fetchMissingSubtitles(
  db: pg.Pool,
  fetchImpl: Fetch = fetch,
  opts: { workId?: string; force?: boolean; limit?: number; agg?: Aggregator } = {},
): Promise<{ scanned: number; downloaded: number; skipped: number; errors: number }> {
  const policy = await getSubtitlePolicy(db);
  if (!policy.enabled && !opts.force) return { scanned: 0, downloaded: 0, skipped: 0, errors: 0 };
  if (!opts.agg && !(await openSubtitlesKey(db))) return { scanned: 0, downloaded: 0, skipped: 0, errors: 0 };

  const limit = Math.max(1, Math.min(100, opts.limit ?? 20));
  const { rows: files } = await db.query<{
    id: string;
    workId: string;
    path: string;
    kind: string;
    season: number | null;
    episode: number | null;
  }>(
    `select f.id, f.work_id as "workId", f.path, w.kind,
       (u.numbering->'aired'->>'season')::int as season,
       (u.numbering->'aired'->>'episode')::int as episode
     from file f
     join work w on w.id = f.work_id
     left join unit u on u.id = f.unit_ids[1]
     where w.kind in ('movie', 'series') and ($1::uuid is null or f.work_id = $1)
     order by f.imported_at desc
     limit $2`,
    [opts.workId ?? null, limit],
  );

  let scanned = 0;
  let downloaded = 0;
  let skipped = 0;
  let errors = 0;

  for (const file of files) {
    scanned++;
    try {
      await access(file.path);
    } catch {
      skipped++;
      continue;
    }
    for (const lang of policy.languages) {
      const existingChecks = await Promise.all(
        (['srt', 'ass', 'vtt'] as const).map((ext) => access(subtitlePathFor(file.path, lang, ext)).then(() => true, () => false)),
      );
      if (existingChecks.some(Boolean)) {
        skipped++;
        continue;
      }
      const search = await searchOpenSubtitles(
        db,
        file.workId,
        lang,
        fetchImpl,
        {
          agg: opts.agg,
          ...(file.kind === 'series' && file.season !== null && file.episode !== null ? { season: file.season, episode: file.episode } : {}),
        },
      ).catch(() => ({ ok: false as const, status: 502, error: 'search failed' }));
      if (!search.ok) {
        errors++;
        continue;
      }
      const best = pickBestCandidate(search.results, policy.hearingImpaired);
      if (!best) {
        skipped++;
        continue;
      }
      const dl = await downloadSubtitleCandidate(db, file.workId, file.path, best.id, lang, fetchImpl, { agg: opts.agg, format: 'srt' })
        .catch(() => ({ ok: false as const, status: 502, error: 'download failed' }));
      if (dl.ok) downloaded++;
      else errors++;
    }
  }

  return { scanned, downloaded, skipped, errors };
}

export type SubtitleToolRunner = (bin: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;
const defaultToolRunner: SubtitleToolRunner = (bin, args, timeoutMs) => {
  const resolved = bin === 'ffmpeg' || bin === 'ffprobe' ? resolveBin(bin as ManagedTool) : bin;
  return execFileP(resolved, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
};

async function assertSidecarOwnedByWork(db: pg.Pool, workId: string, rawPath: string): Promise<string> {
  const target = resolve(rawPath);
  if (!SUB_EXT.test(target)) {
    throw Object.assign(new Error('Only subtitle sidecar files (.srt, .ass, .vtt, .sub) are allowed here'), { statusCode: 400 });
  }
  const { rows: files } = await db.query<{ path: string }>(`select path from file where work_id = $1`, [workId]);
  const allowedDirs = new Set(files.map((x) => resolve(dirname(x.path))));
  if (!allowedDirs.has(resolve(dirname(target)))) {
    throw Object.assign(new Error('Subtitle file does not belong to this title’s folder'), { statusCode: 400 });
  }
  return target;
}

export function subtitleRoutes(
  app: FastifyInstance,
  { db, fetch: f, agg, runner = defaultToolRunner }: { db: pg.Pool; fetch?: Fetch; agg?: Aggregator; runner?: SubtitleToolRunner },
) {
  const isConfigured = async () => Boolean(agg || (await openSubtitlesKey(db)));

  app.get('/api/settings/subtitles', async () => {
    const [policy, localKey, aggProviders] = await Promise.all([
      getSubtitlePolicy(db),
      openSubtitlesKey(db),
      agg?.subtitlesProviders().catch(() => undefined),
    ]);
    return {
      ...policy,
      configured: Boolean(agg || localKey),
      source: agg ? 'aggregator' : localKey ? 'direct' : 'none',
      providers: aggProviders?.providers ?? (localKey ? [{ name: 'opensubtitles', configured: true, available: true, cooldownRemainingSec: 0 }] : []),
    };
  });

  app.put<{ Body: Partial<SubtitlePolicy> }>('/api/settings/subtitles', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          languages: { type: 'array', maxItems: 10, items: { type: 'string', pattern: '^[a-z]{2,3}$' } },
          fix4kBurnIn: { type: 'boolean' },
          hearingImpaired: { type: 'boolean' },
          autoClean: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can change subtitle settings' });
    const next = { ...(await getSubtitlePolicy(db)), ...req.body };
    if (!next.languages.length) next.languages = ['en'];
    await setSetting(db, 'subtitles.policy', next);
    return { ...next, configured: await isConfigured(), source: agg ? 'aggregator' : (await openSubtitlesKey(db)) ? 'direct' : 'none' };
  });

  app.post<{ Body?: { workId?: string; limit?: number } }>('/api/subtitles/sync', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workId: { type: 'string', format: 'uuid' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run subtitle sync' });
    if (!(await isConfigured())) {
      return reply.code(400).send({ error: 'Set OPENSUBTITLES_API_KEY (or connect the MUSE Aggregator) first.' });
    }
    return fetchMissingSubtitles(db, f, { workId: req.body?.workId, limit: req.body?.limit, force: true, agg });
  });

  // ---------- Interactive Subtitle Studio per Work ----------
  const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

  app.get<{ Params: { id: string } }>('/api/works/:id/subtitles', { schema: { params: uuidParam } }, async (req, reply) => {
    const visible = await entryById(db, req.params.id, scopeFor(req.user));
    if (!visible) return reply.code(404).send({ error: 'Title not found' });
    const [policy, configured, { rows: files }] = await Promise.all([
      getSubtitlePolicy(db),
      isConfigured(),
      db.query<{
        id: string; path: string; facts: { mediaInfo?: { subtitleLanguages?: string[]; embeddedSubCodecs?: string[]; hasImageSubtitles?: boolean; hasTextSubtitles?: boolean } };
        season: number | null; episode: number | null;
      }>(
        `select f.id, f.path, f.facts,
                (u.numbering->'aired'->>'season')::int as season,
                (u.numbering->'aired'->>'episode')::int as episode
         from file f left join unit u on u.id = f.unit_ids[1]
         where f.work_id = $1 order by f.path`,
        [req.params.id],
      ),
    ]);

    const dirCache = new Map<string, Promise<string[]>>();
    const readDirOnce = (dir: string) => {
      let p = dirCache.get(dir);
      if (!p) { p = readdir(dir).catch(() => []); dirCache.set(dir, p); }
      return p;
    };

    const isAdmin = !req.user || can(req.user, 'admin');
    const items = await Promise.all(files.map(async (file) => {
      const dir = dirname(file.path);
      const stem = basename(file.path, extname(file.path));
      const entries = await readDirOnce(dir);
      const sidecars: { path?: string; name: string; language: string; format: string; size: number }[] = [];
      for (const name of entries) {
        if (!SUB_EXT.test(name) || !name.startsWith(`${stem}.`)) continue;
        const full = join(dir, name);
        const s = await stat(full).catch(() => null);
        if (!s?.isFile()) continue;
        const rest = name.slice(stem.length).replace(/\.[^.]+$/, '');
        const langMatch = rest.match(/\.([a-z]{2,3})(?:\.|$)/i);
        sidecars.push({
          ...(isAdmin ? { path: full } : {}),
          name,
          language: (langMatch?.[1] ?? 'und').toLowerCase(),
          format: extname(name).slice(1).toLowerCase(),
          size: s.size,
        });
      }
      const mi = file.facts?.mediaInfo;
      return {
        fileId: file.id,
        ...(isAdmin ? { path: file.path } : {}),
        name: basename(file.path),
        season: file.season,
        episode: file.episode,
        embeddedLanguages: mi?.subtitleLanguages ?? [],
        embeddedCodecs: mi?.embeddedSubCodecs ?? [],
        hasImageSubtitles: Boolean(mi?.hasImageSubtitles),
        hasTextSubtitles: Boolean(mi?.hasTextSubtitles),
        sidecars,
      };
    }));

    return { configured, source: agg ? 'aggregator' : 'direct', languages: policy.languages, files: items };
  });

  app.get<{ Params: { id: string }; Querystring: { language?: string; season?: string; episode?: string; providers?: string } }>('/api/works/:id/subtitles/search', {
    schema: {
      params: uuidParam,
      querystring: {
        type: 'object',
        properties: {
          language: { type: 'string', pattern: '^[a-z]{2,3}$' },
          season: { type: 'string', pattern: '^\\d+$' },
          episode: { type: 'string', pattern: '^\\d+$' },
          providers: { type: 'string', maxLength: 120 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can search subtitles' });
    const lang = req.query.language ?? 'en';
    const opts = {
      agg,
      providers: req.query.providers,
      ...(req.query.season && req.query.episode ? { season: Number(req.query.season), episode: Number(req.query.episode) } : {}),
    };
    const res = await searchOpenSubtitles(db, req.params.id, lang, f, opts);
    if (!res.ok) return reply.code(res.status).send({ error: res.error });
    return { language: lang, source: res.source, providersQueried: res.providersQueried ?? [], results: res.results };
  });

  /** Backwards-compatible POST search route (used by Plex stream inspector). */
  app.post<{ Params: { id: string }; Body?: { language?: string } }>('/api/works/:id/subtitles/search', {
    schema: { params: uuidParam, body: { type: 'object', additionalProperties: false, properties: { language: { type: 'string', pattern: '^[a-z]{2,3}$' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can search subtitles' });
    const res = await searchOpenSubtitles(db, req.params.id, req.body?.language ?? 'en', f, { agg });
    if (!res.ok) return reply.code(res.status).send({ error: res.error });
    return { source: res.source, providersQueried: res.providersQueried ?? [], results: res.results };
  });

  /** Download a subtitle candidate (supports both aggregator candidateId and legacy numeric OpenSubtitles fileId). */
  app.post<{
    Params: { id: string };
    Body: { candidateId?: string; fileId?: number; targetFileId: string; language?: string; format?: 'srt' | 'ass' | 'vtt'; force?: boolean };
  }>('/api/works/:id/subtitles/download', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['targetFileId'],
        additionalProperties: false,
        properties: {
          candidateId: { type: 'string', minLength: 3, maxLength: 600 },
          fileId: { type: 'integer', minimum: 1 },
          targetFileId: { type: 'string', format: 'uuid' },
          language: { type: 'string', pattern: '^[a-z]{2,3}$' },
          format: { enum: ['srt', 'ass', 'vtt'] },
          force: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can save subtitle files' });
    const candidateId = req.body.candidateId ?? (req.body.fileId ? `opensubtitles:${req.body.fileId}` : '');
    if (!candidateId) return reply.code(400).send({ error: 'Provide candidateId or fileId' });
    const { rows: [file] } = await db.query<{ path: string }>(`select path from file where id = $1 and work_id = $2`, [req.body.targetFileId, req.params.id]);
    if (!file) return reply.code(404).send({ error: 'Video file not found for this title' });
    const dl = await downloadSubtitleCandidate(db, req.params.id, file.path, candidateId, req.body.language ?? 'en', f, { agg, format: req.body.format, force: req.body.force });
    if (!dl.ok) return reply.code(dl.status).send({ error: dl.error, ...(dl.exists ? { exists: true, path: dl.path } : {}) });
    return dl;
  });

  /** Shift timing of a sidecar SRT/VTT by offsetMs (e.g. -500 or +1200 ms). */
  app.post<{ Params: { id: string }; Body: { path: string; offsetMs: number } }>('/api/works/:id/subtitles/shift', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['path', 'offsetMs'],
        additionalProperties: false,
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 2000 },
          offsetMs: { type: 'integer', minimum: -600_000, maximum: 600_000 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can edit subtitles' });
    const target = await assertSidecarOwnedByWork(db, req.params.id, req.body.path);
    const raw = await readFile(target, 'utf8').catch(() => { throw Object.assign(new Error('Subtitle file not found'), { statusCode: 404 }); });
    const { content, shiftedCues } = shiftSubtitleContent(raw, req.body.offsetMs);
    await writeAtomicText(target, content);
    await logActivity(db, { kind: 'subtitle', workId: req.params.id, message: `Shifted ${basename(target)} by ${req.body.offsetMs > 0 ? '+' : ''}${req.body.offsetMs}ms (${shiftedCues} cues)` });
    return { path: target, offsetMs: req.body.offsetMs, shiftedCues };
  });

  /** Strip hearing-impaired sound/speaker cues and watermark/ad lines from a sidecar SRT. */
  app.post<{ Params: { id: string }; Body: { path: string } }>('/api/works/:id/subtitles/clean', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', minLength: 1, maxLength: 2000 } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can clean subtitles' });
    const target = await assertSidecarOwnedByWork(db, req.params.id, req.body.path);
    if (extname(target).toLowerCase() !== '.srt') {
      return reply.code(400).send({ error: 'Only .srt subtitle sidecars can be cleaned for HI/ad cues' });
    }
    const raw = await readFile(target, 'utf8').catch(() => { throw Object.assign(new Error('Subtitle file not found'), { statusCode: 404 }); });
    const cleaned = cleanSubtitleContent(raw);
    await writeAtomicText(target, cleaned.content);
    await logActivity(db, { kind: 'subtitle', workId: req.params.id, message: `Cleaned HI/ads from ${basename(target)} (${cleaned.removedCues} cues removed, ${cleaned.cleanedLines} lines cleaned)` });
    return { path: target, removedCues: cleaned.removedCues, cleanedLines: cleaned.cleanedLines };
  });

  /** Extract an embedded text subtitle track from a library MKV/MP4 into a clean sidecar .srt using ffmpeg. */
  app.post<{ Params: { id: string }; Body: { targetFileId: string; language?: string; streamIndex?: number } }>('/api/works/:id/subtitles/extract', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['targetFileId'],
        additionalProperties: false,
        properties: {
          targetFileId: { type: 'string', format: 'uuid' },
          language: { type: 'string', pattern: '^[a-z]{2,3}$' },
          streamIndex: { type: 'integer', minimum: 0, maximum: 50 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can extract subtitles' });
    const { rows: [file] } = await db.query<{ path: string }>(`select path from file where id = $1 and work_id = $2`, [req.body.targetFileId, req.params.id]);
    if (!file) return reply.code(404).send({ error: 'Video file not found for this title' });
    const lang = (req.body.language ?? 'en').toLowerCase();
    let streamIdx = req.body.streamIndex;
    if (streamIdx === undefined) {
      let probed: { streams?: { codec_name?: string; tags?: { language?: string } }[] };
      try {
        const { stdout } = await runner('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-select_streams', 's', '-protocol_whitelist', 'file', file.path], 15_000);
        probed = JSON.parse(stdout || '{}') as { streams?: { codec_name?: string; tags?: { language?: string } }[] };
      } catch (err) {
        return reply.code(502).send({ error: `Could not inspect embedded subtitle tracks with ffprobe: ${(err as Error).message}` });
      }
      const streams = probed.streams ?? [];
      const wanted = canonicalLang(lang);
      const matched = streams.findIndex((s) => TEXT_SUB_CODECS.has((s.codec_name ?? '').toLowerCase()) && canonicalLang(s.tags?.language) === wanted);
      if (matched < 0) {
        return reply.code(404).send({ error: `No embedded ${lang.toUpperCase()} text subtitle track found in ${basename(file.path)}` });
      }
      streamIdx = matched;
    }
    const outPath = subtitlePathFor(file.path, lang, 'srt');
    const tmpPath = join(dirname(outPath), `.sub-ext-${randomUUID()}.srt`);
    try {
      await runner('ffmpeg', ['-y', '-v', 'error', '-protocol_whitelist', 'file', '-i', file.path, '-map', `0:s:${streamIdx}`, '-c:s', 'srt', tmpPath], 60_000);
      await rename(tmpPath, outPath);
      await refreshMediaServers(db, [dirname(outPath)], f).catch(() => {});
      await logActivity(db, { kind: 'subtitle', workId: req.params.id, message: `Extracted embedded ${lang.toUpperCase()} SRT (track #${streamIdx}) from ${basename(file.path)}` });
      return { ok: true, path: outPath, language: lang, streamIndex: streamIdx };
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      return reply.code(502).send({ error: `Could not extract embedded text subtitle (ffmpeg required, text sub track #${streamIdx}): ${(err as Error).message}` });
    }
  });

  /** Auto-sync a sidecar subtitle to the video's audio track using ffsubsync or alass when installed. */
  app.post<{ Params: { id: string }; Body: { targetFileId: string; path: string } }>('/api/works/:id/subtitles/sync-audio', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['targetFileId', 'path'],
        additionalProperties: false,
        properties: { targetFileId: { type: 'string', format: 'uuid' }, path: { type: 'string', minLength: 1, maxLength: 2000 } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can sync subtitles' });
    const target = await assertSidecarOwnedByWork(db, req.params.id, req.body.path);
    const { rows: [file] } = await db.query<{ path: string }>(`select path from file where id = $1 and work_id = $2`, [req.body.targetFileId, req.params.id]);
    if (!file) return reply.code(404).send({ error: 'Video file not found for this title' });

    // ffsubsync and alass open the film with an ffmpeg of their own.
    if (!(await assertPlainMedia(file.path).then(() => true, () => false))) return reply.code(422).send({ error: 'This video file could not be read' });

    const tmpPath = join(dirname(target), `.sub-sync-${randomUUID()}${extname(target)}`);
    const tools: [string, string[]][] = [
      ['ffsubsync', [file.path, '-i', target, '-o', tmpPath]],
      ['alass', [file.path, target, tmpPath]],
    ];
    let lastErr = '';
    for (const [bin, args] of tools) {
      try {
        await runner(bin, args, 120_000);
        await rename(tmpPath, target);
        await logActivity(db, { kind: 'subtitle', workId: req.params.id, message: `Auto-synced ${basename(target)} against audio using ${bin}` });
        return { ok: true, tool: bin, path: target };
      } catch (err) {
        await unlink(tmpPath).catch(() => undefined);
        lastErr = (err as Error).message;
      }
    }
    return reply.code(501).send({ error: `Audio auto-sync requires ffsubsync or alass on PATH (${lastErr || 'neither binary found'}). Use manual ±ms shift instead.` });
  });

  app.delete<{ Params: { id: string }; Body: { path: string } }>('/api/works/:id/subtitles', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['path'],
        additionalProperties: false,
        properties: { path: { type: 'string', minLength: 1, maxLength: 2000 } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can remove subtitles' });
    const target = await assertSidecarOwnedByWork(db, req.params.id, req.body.path);
    await unlink(target).catch(() => { throw Object.assign(new Error('Subtitle file not found'), { statusCode: 404 }); });
    await logActivity(db, { kind: 'subtitle', workId: req.params.id, message: `Removed subtitle ${basename(target)}` });
    return reply.code(204).send();
  });
}
