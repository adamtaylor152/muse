// Pre-Import Decision Gatekeeper (MUSE-90):
// Validates video/audio files BEFORE placing them into the library:
// - Excludes Sample/Extras/Featurettes/Trailers/Proof subdirectories
// - Detects sample & 0-duration/corrupt clips safely (without false-positiving real titles containing "Sample")
// - Probes files with ffprobe BEFORE placement and checks Quality Target upgrade vs downgrade rules
import { basename, extname } from 'node:path';
import { stat } from 'node:fs/promises';
import type pg from 'pg';
import { parse } from '@muse/parser';
import { evaluate, isUpgrade, type Candidate, type CurrentFile, type QualityTarget } from '@muse/quality';
import { mergeMediaInfo, probeFile, type MediaInfo } from './mediainfo.ts';

const EXCLUDED_VIDEO_DIRS = new Set([
  'sample', 'samples', 'extras', 'extra', 'featurettes', 'featurette',
  'trailers', 'trailer', 'proof', 'proofs', 'behind the scenes',
  'deleted scenes', 'interviews', 'shorts', 'scenes', 'other',
  'subs', 'subtitles', 'sub', 'subpack', 'specials_extras',
]);

const SAMPLE_NAME_RE = /(^|[ ._-])sample([ ._-]|$)/i;
const SAMPLE_SIZE_THRESHOLD_BYTES = 300 * 1024 * 1024; // 300 MiB
const MIN_REAL_VIDEO_DURATION_SEC = 120; // 2 minutes

export type PreImportBlockCode = 'sample' | 'corrupt' | 'downgrade' | 'quality_rejected';

export type EnrichedImportFacts = ReturnType<typeof parse> & {
  file?: string;
  version?: string;
  manual?: boolean;
  canonicalMapped?: boolean;
  mediaInfo?: MediaInfo;
};

export type PreImportDecision =
  | {
    allowed: true;
    probed: MediaInfo | null;
    enrichedFacts: EnrichedImportFacts;
  }
  | {
    allowed: false;
    code: PreImportBlockCode;
    reason: string;
    existingQuality?: string;
    incomingQuality?: string;
    probed: MediaInfo | null;
  };

/** Returns true when a subdirectory inside a video download holds extras/samples/subtitles rather than main video files. */
export function isExcludedVideoSubdir(dirName: string): boolean {
  const norm = dirName.trim().toLowerCase().replace(/[_-]+/g, ' ');
  return EXCLUDED_VIDEO_DIRS.has(norm);
}

/**
 * Determines whether a video file is a sample or corrupt clip without false-positiving real movies/episodes
 * whose title legitimately contains the word "Sample" (e.g. "The.Sample.2024.mkv" or "Blood.Sample.mkv").
 */
export function classifySampleOrCorrupt(opts: {
  filePath: string;
  sizeBytes: number;
  durationSec?: number | null;
  expectedRuntimeMin?: number | null;
}): { code: 'sample' | 'corrupt'; reason: string } | null {
  const { filePath, sizeBytes, durationSec, expectedRuntimeMin } = opts;
  const stem = basename(filePath, extname(filePath));

  if (durationSec !== undefined && durationSec !== null) {
    if (durationSec <= 0) {
      return { code: 'corrupt', reason: `Probed video duration is ${durationSec}s (file appears empty or corrupt).` };
    }
    if (durationSec < MIN_REAL_VIDEO_DURATION_SEC) {
      const expectedSec = expectedRuntimeMin && expectedRuntimeMin > 0 ? expectedRuntimeMin * 60 : null;
      if (!expectedSec || expectedSec >= 300 || durationSec < expectedSec * 0.2) {
        return { code: 'sample', reason: `Clip duration is only ${Math.round(durationSec)}s — rejected as a sample.` };
      }
    }
    if (SAMPLE_NAME_RE.test(stem) && durationSec < 300) {
      return { code: 'sample', reason: `Filename matches sample pattern and duration is ${Math.round(durationSec)}s.` };
    }
    // Duration >= 5 minutes proves it's a real feature/episode even if the title contains "Sample".
    return null;
  }

  // Fallback when ffprobe is unavailable: require BOTH sample name AND < 300 MiB to avoid false positives.
  if (SAMPLE_NAME_RE.test(stem) && sizeBytes < SAMPLE_SIZE_THRESHOLD_BYTES) {
    return { code: 'sample', reason: `Filename matches sample pattern and size is ${Math.round(sizeBytes / (1024 * 1024))} MiB.` };
  }
  return null;
}

const RES_RANK: Record<string, number> = { '480p': 1, '576p': 2, '720p': 3, '1080p': 4, '2160p': 5 };

function compareSortKeys(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function formatQualitySummary(facts: { resolution?: string; source?: string; hdr?: string[]; videoCodec?: string }): string {
  const parts = [facts.resolution, facts.source, ...(facts.hdr ?? []).slice(0, 1)].filter(Boolean);
  return parts.length ? parts.join(' ') : 'Unknown quality';
}

/**
 * Runs pre-import validation BEFORE placing a file into the library:
 * 1. Probes file with ffprobe (when available) so mislabeled releases are judged by real media properties.
 * 2. Rejects samples and 0-duration/corrupt files.
 * 3. Compares against existing library file(s) for the same movie or episode unit(s) to block silent downgrades.
 */
export async function evaluatePreImportQuality(
  db: pg.Pool,
  opts: {
    workId: string;
    workKind: string;
    runtimeMin?: number | null;
    originalLanguage?: string | null;
    filePath: string;
    releaseTitle: string;
    facts: EnrichedImportFacts;
    unitIds?: string[];
    version?: string | null;
    target: QualityTarget;
    propersMode?: 'preferAndUpgrade' | 'doNotUpgrade' | 'doNotPrefer';
    force?: boolean;
  },
): Promise<PreImportDecision> {
  const { workId, workKind, runtimeMin, originalLanguage, filePath, releaseTitle, facts, unitIds = [], version = null, target, propersMode = 'preferAndUpgrade', force = false } = opts;
  const isVideo = workKind === 'movie' || workKind === 'series';

  const [fileStat, probed] = await Promise.all([
    stat(filePath).catch(() => null),
    probeFile(filePath).catch(() => null),
  ]);
  const sizeBytes = fileStat?.size ?? 0;

  // Merge probed MediaInfo into parsed facts so mislabeled files (e.g. 720p claiming 2160p) use real resolution/HDR.
  const enrichedFacts = mergeMediaInfo(facts, probed) as EnrichedImportFacts;
  if (isVideo && probed?.resolution) {
    enrichedFacts.resolution = probed.resolution as ReturnType<typeof parse>['resolution'];
  }
  if (isVideo && probed?.hdr?.length) {
    enrichedFacts.hdr = probed.hdr as ReturnType<typeof parse>['hdr'];
  }

  if (isVideo && !force) {
    const sampleCheck = classifySampleOrCorrupt({
      filePath,
      sizeBytes,
      durationSec: probed?.durationSec,
      expectedRuntimeMin: runtimeMin,
    });
    if (sampleCheck) {
      return { allowed: false, code: sampleCheck.code, reason: sampleCheck.reason, probed };
    }
  }

  if (!isVideo || force) {
    return { allowed: true, probed, enrichedFacts };
  }

  // Check existing library files that would be replaced by this import.
  const existingRows = workKind === 'movie'
    ? (await db.query<{ id: string; release_title: string | null; path: string; size: number; facts: Partial<ReturnType<typeof parse>> | null }>(
      `select id, release_title, path, size, facts from file
       where work_id = $1 and extra is null and coalesce(facts->>'version', '') = coalesce($2::text, '')`,
      [workId, version],
    )).rows
    : unitIds.length > 0
      ? (await db.query<{ id: string; release_title: string | null; path: string; size: number; facts: Partial<ReturnType<typeof parse>> | null }>(
        `select id, release_title, path, size, facts from file
         where work_id = $1 and unit_ids && $2::uuid[] and coalesce(facts->>'version', '') = coalesce($3::text, '')`,
        [workId, unitIds, version],
      )).rows
      : [];

  if (!existingRows.length) {
    return { allowed: true, probed, enrichedFacts };
  }

  // Strip search-time-only rules (indexer flags, indexer allowlists, release delay) when judging already-downloaded files on disk.
  const importTarget: QualityTarget = {
    ...target,
    indexerFlags: undefined,
    indexers: undefined,
    delay: undefined,
  };
  const episodeCount = workKind === 'series' ? Math.max(1, unitIds.length) : 1;
  const ctx = {
    runtimeMinutes: runtimeMin ? runtimeMin * episodeCount : undefined,
    episodes: workKind === 'series' ? episodeCount : undefined,
    originalLanguage: originalLanguage ?? undefined,
    propers: propersMode,
  };
  const incomingCandidate: Candidate = { release: enrichedFacts, title: releaseTitle, sizeBytes };
  const incomingEval = evaluate(incomingCandidate, importTarget, ctx);

  for (const existing of existingRows) {
    const fallback = parse(existing.release_title ?? basename(existing.path));
    const raw = existing.facts && typeof existing.facts === 'object' ? existing.facts : {};
    // Guard against `{}` or partial `file.facts` JSONB missing required arrays (audioCodecs/languages/hdr/editions).
    const existingParsed: ReturnType<typeof parse> = {
      ...fallback,
      ...raw,
      hdr: Array.isArray(raw.hdr) ? raw.hdr : fallback.hdr,
      audioCodecs: Array.isArray(raw.audioCodecs) ? raw.audioCodecs : fallback.audioCodecs,
      languages: Array.isArray(raw.languages) ? raw.languages : fallback.languages,
    };
    const existingFile: CurrentFile = {
      release: existingParsed,
      title: existing.release_title ?? basename(existing.path),
      sizeBytes: Number(existing.size) || undefined,
    };
    const existingEval = evaluate({ release: existingParsed, title: existingFile.title, sizeBytes: existingFile.sizeBytes }, importTarget, ctx);

    const existingRank = existingParsed.resolution ? (RES_RANK[existingParsed.resolution] ?? 0) : 0;
    const incomingRank = enrichedFacts.resolution ? (RES_RANK[enrichedFacts.resolution] ?? 0) : 0;

    const upgrade = isUpgrade(existingFile, incomingCandidate, importTarget, ctx);
    const existingLabel = formatQualitySummary(existingParsed);
    const incomingLabel = formatQualitySummary(enrichedFacts);

    // Block whenever incoming is not a valid upgrade and is worse in resolution or sortKey,
    // or whenever an existing file already satisfies higher resolution than a target-rejected incoming file.
    if (!upgrade && (incomingRank < existingRank || compareSortKeys(incomingEval.sortKey, existingEval.sortKey) < 0 || !incomingEval.accepted)) {
      return {
        allowed: false,
        code: 'downgrade',
        reason: `Downgrade blocked: library already has ${existingLabel} (incoming file is ${incomingLabel}). Use Manual Import to override.`,
        existingQuality: existingLabel,
        incomingQuality: incomingLabel,
        probed,
      };
    }
  }

  return { allowed: true, probed, enrichedFacts };
}
