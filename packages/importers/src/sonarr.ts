import {
  alias,
  arrClient,
  buildArrProbe,
  extractArrArtwork,
  extractArrRatings,
  labels,
  mapFile,
  mapLimit,
  readCommon,
  type ArrFile,
  type ArrImage,
  type ArrOptions,
  type ArrProbeResult,
  type ArrRatings,
  type StreamCallbacks,
  type StreamResult,
} from './arr.ts';
import type { ImportPlan, PlanUnit, PlanWork } from './types.ts';

type SonarrSeries = {
  id: number;
  title: string;
  year?: number;
  tvdbId?: number;
  tvMazeId?: number;
  imdbId?: string;
  tmdbId?: number;
  monitored: boolean;
  path?: string;
  rootFolderPath?: string;
  qualityProfileId?: number;
  added?: string;
  tags?: number[];
  seasons?: { seasonNumber: number; monitored: boolean; statistics?: { episodeFileCount?: number; episodeCount?: number } }[];
  statistics?: { seasonCount?: number; episodeFileCount?: number; episodeCount?: number; totalEpisodeCount?: number; sizeOnDisk?: number };
  overview?: string;
  images?: ArrImage[];
  certification?: string;
  ratings?: ArrRatings;
  genres?: string[];
};
type SonarrEpisode = { seasonNumber: number; episodeNumber: number; monitored: boolean; hasFile?: boolean };
type SonarrExclusion = { tvdbId: number; title?: string };

function seriesFileCount(s: SonarrSeries): number {
  if (typeof s.statistics?.episodeFileCount === 'number') return s.statistics.episodeFileCount;
  return (s.seasons ?? []).reduce((sum, season) => sum + (season.statistics?.episodeFileCount ?? 0), 0);
}

/** True when Sonarr explicitly reports zero episode files on disk, avoiding redundant per-series file calls. */
function hasKnownZeroFiles(s: SonarrSeries): boolean {
  if (typeof s.statistics?.episodeFileCount === 'number') return s.statistics.episodeFileCount === 0;
  if (s.seasons?.length && s.seasons.every((season) => typeof season.statistics?.episodeFileCount === 'number')) {
    return s.seasons.every((season) => season.statistics!.episodeFileCount === 0);
  }
  return false;
}

function seriesEpisodeCount(s: SonarrSeries): number {
  if (typeof s.statistics?.totalEpisodeCount === 'number') return s.statistics.totalEpisodeCount;
  if (typeof s.statistics?.episodeCount === 'number') return s.statistics.episodeCount;
  return (s.seasons ?? []).reduce((sum, season) => sum + (season.statistics?.episodeCount ?? 0), 0);
}

function mapSeriesWork(
  s: SonarrSeries,
  files: ArrFile[],
  episodes: SonarrEpisode[],
  tagLabels: Map<number, string>,
): PlanWork {
  const units: PlanUnit[] = (s.seasons ?? []).map((season) => ({
    season: season.seasonNumber,
    monitored: season.monitored,
    hasFile: (season.statistics?.episodeFileCount ?? 0) > 0,
  }));
  for (const e of episodes) units.push({ season: e.seasonNumber, episode: e.episodeNumber, monitored: e.monitored, hasFile: e.hasFile });
  const art = extractArrArtwork(s.images);
  const meta = extractArrRatings(s);
  return {
    kind: 'series',
    title: s.title,
    year: s.year || undefined,
    monitored: s.monitored,
    path: s.path,
    rootFolder: s.rootFolderPath,
    qualityProfileSourceId: s.qualityProfileId,
    aliases: [
      ...alias('tvdb', 'series', s.tvdbId),
      ...alias('tvmaze', 'series', s.tvMazeId),
      ...alias('imdb', 'series', s.imdbId),
      ...alias('tmdb', 'tv', s.tmdbId),
    ],
    units,
    files: files.map((f) => mapFile(f, s.path)),
    tags: labels(s.tags, tagLabels),
    addedAt: s.added,
    ...art,
    ...meta,
    ...(s.overview ? { overview: s.overview } : {}),
  };
}

/**
 * Fast connection check & lightweight library summary for Sonarr.
 * Never queries per-series episode files, so even 300k+ episode libraries probe in ~1–2 seconds.
 */
export async function probeSonarr(opts: ArrOptions): Promise<ArrProbeResult> {
  const api = arrClient(opts, 'v3');
  const [{ plan, status }, series] = await Promise.all([
    readCommon(api, 'sonarr', opts.url),
    api.get<SonarrSeries[]>('series', { timeoutMs: 90_000 }),
  ]);
  let seasons = 0;
  let episodes = 0;
  let episodeFiles = 0;
  for (const s of series) {
    seasons += s.seasons?.length ?? s.statistics?.seasonCount ?? 0;
    episodes += seriesEpisodeCount(s);
    episodeFiles += seriesFileCount(s);
  }
  return buildArrProbe('sonarr', plan, status, {
    series: series.length,
    seasons,
    ...(episodes > 0 ? { episodes } : {}),
    files: episodeFiles,
  });
}

/**
 * Streams a Sonarr instance in bounded batches so massive 300k+ episode libraries import
 * incrementally without holding hundreds of thousands of episode files in RAM or JSONB.
 */
export async function streamSonarr(
  opts: ArrOptions & { includeEpisodes?: boolean },
  cb: StreamCallbacks,
): Promise<StreamResult> {
  const api = arrClient(opts, 'v3');
  const { plan, tagLabels } = await readCommon(api, 'sonarr', opts.url);
  const [series, exclusions] = await Promise.all([
    api.get<SonarrSeries[]>('series', { timeoutMs: 90_000 }),
    api.all<SonarrExclusion>('importlistexclusion'),
  ]);
  plan.exclusions = exclusions.map((x) => alias('tvdb', 'series', x.tvdbId)).filter((a) => a.length);

  // Deterministic ordering by source ID + afterSourceId cursor ensures deletes/adds between pauses never skip shows.
  const sorted = [...series].sort((a, b) => a.id - b.id);
  const totalFilesEstimate = sorted.reduce((sum, s) => sum + seriesFileCount(s), 0);
  const batchSize = Math.max(1, cb.batchSize ?? 15);
  const startIndex =
    cb.afterSourceId !== undefined
      ? sorted.findIndex((s) => s.id > cb.afterSourceId!)
      : Math.max(0, Math.min(cb.startIndex ?? 0, sorted.length));
  const effectiveStart = startIndex < 0 ? sorted.length : startIndex;
  let lastSourceId = cb.afterSourceId;

  await cb.onSettings?.({
    plan,
    totalItems: sorted.length,
    totalFilesEstimate,
    exclusions: plan.exclusions,
  });

  for (let i = effectiveStart; i < sorted.length; i += batchSize) {
    const stop = (await cb.shouldStop?.()) ?? false;
    if (stop) return { stopped: stop, processedItems: i, totalItems: sorted.length, lastSourceId, plan };

    const slice = sorted.slice(i, i + batchSize);
    const batchWarnings: string[] = [];
    const works = await mapLimit(slice, 4, async (s, signal): Promise<PlanWork> => {
      const [filesRes, episodesRes] = await Promise.all([
        hasKnownZeroFiles(s)
          ? Promise.resolve<ArrFile[]>([])
          : api.getOrNull<ArrFile[]>(`episodefile?seriesId=${s.id}`, { timeoutMs: 60_000, signal }),
        opts.includeEpisodes
          ? api.getOrNull<SonarrEpisode[]>(`episode?seriesId=${s.id}`, { timeoutMs: 60_000, signal })
          : Promise.resolve<SonarrEpisode[]>([]),
      ]);
      if (filesRes === null) {
        batchWarnings.push(`Skipped episode files for "${s.title}" (Sonarr ID ${s.id}): Sonarr returned HTTP 404 (the show may have been removed during import).`);
      }
      if (episodesRes === null) {
        batchWarnings.push(`Skipped episode list for "${s.title}" (Sonarr ID ${s.id}): Sonarr returned HTTP 404.`);
      }
      return mapSeriesWork(s, filesRes ?? [], episodesRes ?? [], tagLabels);
    });
    if (batchWarnings.length) plan.warnings.push(...batchWarnings);

    const processedItems = i + slice.length;
    lastSourceId = slice[slice.length - 1]?.id ?? lastSourceId;
    await cb.onBatch({
      works,
      processedItems,
      totalItems: sorted.length,
      lastSourceId,
      lastTitle: slice[slice.length - 1]?.title,
      ...(batchWarnings.length ? { warnings: batchWarnings } : {}),
    });
  }

  return { stopped: false, processedItems: sorted.length, totalItems: sorted.length, lastSourceId, plan };
}

/** Reads a Sonarr v3/v4 instance through API v3. Episodes are fetched per series only when `includeEpisodes` is set. */
export async function readSonarr(opts: ArrOptions & { includeEpisodes?: boolean }): Promise<ImportPlan> {
  const api = arrClient(opts, 'v3');
  const { plan, tagLabels } = await readCommon(api, 'sonarr', opts.url);
  const [series, exclusions] = await Promise.all([api.get<SonarrSeries[]>('series', { timeoutMs: 90_000 }), api.all<SonarrExclusion>('importlistexclusion')]);

  plan.works = await mapLimit(series, 4, async (s, signal): Promise<PlanWork> => {
    const [filesRes, episodesRes] = await Promise.all([
      hasKnownZeroFiles(s)
        ? Promise.resolve<ArrFile[]>([])
        : api.getOrNull<ArrFile[]>(`episodefile?seriesId=${s.id}`, { timeoutMs: 60_000, signal }),
      opts.includeEpisodes
        ? api.getOrNull<SonarrEpisode[]>(`episode?seriesId=${s.id}`, { timeoutMs: 60_000, signal })
        : Promise.resolve<SonarrEpisode[]>([]),
    ]);
    if (filesRes === null) {
      plan.warnings.push(`Skipped episode files for "${s.title}" (Sonarr ID ${s.id}): Sonarr returned HTTP 404 (the show may have been removed during import).`);
    }
    if (episodesRes === null) {
      plan.warnings.push(`Skipped episode list for "${s.title}" (Sonarr ID ${s.id}): Sonarr returned HTTP 404.`);
    }
    return mapSeriesWork(s, filesRes ?? [], episodesRes ?? [], tagLabels);
  });
  plan.exclusions = exclusions.map((x) => alias('tvdb', 'series', x.tvdbId)).filter((a) => a.length);
  return plan;
}
