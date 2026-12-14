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
import type { ImportPlan, PlanWork } from './types.ts';

type RadarrMovie = {
  id: number;
  title: string;
  year?: number;
  tmdbId?: number;
  imdbId?: string;
  monitored: boolean;
  path?: string;
  rootFolderPath?: string;
  qualityProfileId?: number;
  added?: string;
  tags?: number[];
  hasFile?: boolean;
  movieFile?: ArrFile;
  overview?: string;
  images?: ArrImage[];
  certification?: string;
  ratings?: ArrRatings;
  genres?: string[];
};
type RadarrCollection = {
  title: string;
  tmdbId: number;
  monitored: boolean;
  rootFolderPath?: string;
  qualityProfileId?: number;
  movies?: { tmdbId: number; imdbId?: string }[];
};
type RadarrExclusion = { tmdbId: number; movieTitle?: string; movieYear?: number };

function mapMovieWork(m: RadarrMovie, files: ArrFile[], tagLabels: Map<number, string>): PlanWork {
  const art = extractArrArtwork(m.images);
  const meta = extractArrRatings(m);
  return {
    kind: 'movie',
    title: m.title,
    year: m.year || undefined,
    monitored: m.monitored,
    path: m.path,
    rootFolder: m.rootFolderPath,
    qualityProfileSourceId: m.qualityProfileId,
    aliases: [...alias('tmdb', 'movie', m.tmdbId), ...alias('imdb', 'movie', m.imdbId)],
    files: files.map((f) => mapFile(f, m.path)),
    tags: labels(m.tags, tagLabels),
    addedAt: m.added,
    ...art,
    ...meta,
    ...(m.overview ? { overview: m.overview } : {}),
  };
}

/** Fast connection check & lightweight library summary for Radarr (no per-movie file queries). */
export async function probeRadarr(opts: ArrOptions): Promise<ArrProbeResult> {
  const api = arrClient(opts, 'v3');
  const [{ plan, status }, movies] = await Promise.all([
    readCommon(api, 'radarr', opts.url),
    api.get<RadarrMovie[]>('movie', { timeoutMs: 90_000 }),
  ]);
  const files = movies.filter((m) => Boolean(m.movieFile || m.hasFile)).length;
  return buildArrProbe('radarr', plan, status, {
    movies: movies.length,
    files,
  });
}

/** Streams a Radarr instance in bounded batches with deterministic checkpointing and pause/cancel support. */
export async function streamRadarr(opts: ArrOptions, cb: StreamCallbacks): Promise<StreamResult> {
  const api = arrClient(opts, 'v3');
  const { plan, tagLabels } = await readCommon(api, 'radarr', opts.url);
  const [movies, collections, exclusions] = await Promise.all([
    api.get<RadarrMovie[]>('movie', { timeoutMs: 90_000 }),
    api.optional<RadarrCollection[]>('collection', []),
    api.all<RadarrExclusion>('exclusions'),
  ]);
  plan.collections = collections.map((c) => ({
    title: c.title,
    monitored: c.monitored,
    aliases: alias('tmdb', 'collection', c.tmdbId),
    rootFolder: c.rootFolderPath,
    qualityProfileSourceId: c.qualityProfileId,
    movies: (c.movies ?? []).map((m) => [...alias('tmdb', 'movie', m.tmdbId), ...alias('imdb', 'movie', m.imdbId)]),
  }));
  plan.exclusions = exclusions.map((x) => alias('tmdb', 'movie', x.tmdbId)).filter((a) => a.length);

  const sorted = [...movies].sort((a, b) => a.id - b.id);
  const totalFilesEstimate = sorted.filter((m) => Boolean(m.movieFile || m.hasFile)).length;
  const batchSize = Math.max(1, cb.batchSize ?? 50);
  const startIndex =
    cb.afterSourceId !== undefined
      ? sorted.findIndex((m) => m.id > cb.afterSourceId!)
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
    const works = await mapLimit(slice, 4, async (m, signal): Promise<PlanWork> => {
      let files: ArrFile[] = [];
      if (m.movieFile) {
        files = [m.movieFile];
      } else if (m.hasFile) {
        const res = await api.getOrNull<ArrFile[]>(`moviefile?movieId=${m.id}`, { timeoutMs: 60_000, signal });
        if (res === null) {
          batchWarnings.push(`Skipped movie file for "${m.title}" (Radarr ID ${m.id}): Radarr returned HTTP 404 (the movie may have been removed during import).`);
        } else {
          files = res;
        }
      }
      return mapMovieWork(m, files, tagLabels);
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

/** Reads a Radarr v4+ instance through API v3: movies with their files, collections and exclusions. */
export async function readRadarr(opts: ArrOptions): Promise<ImportPlan> {
  const api = arrClient(opts, 'v3');
  const { plan, tagLabels } = await readCommon(api, 'radarr', opts.url);
  const [movies, collections, exclusions] = await Promise.all([
    api.get<RadarrMovie[]>('movie', { timeoutMs: 90_000 }),
    api.optional<RadarrCollection[]>('collection', []),
    api.all<RadarrExclusion>('exclusions'),
  ]);

  plan.works = await mapLimit(movies, 4, async (m, signal): Promise<PlanWork> => {
    // The movie list embeds its file; ask the moviefile endpoint only when it does not.
    let files: ArrFile[] = [];
    if (m.movieFile) {
      files = [m.movieFile];
    } else if (m.hasFile) {
      const res = await api.getOrNull<ArrFile[]>(`moviefile?movieId=${m.id}`, { timeoutMs: 60_000, signal });
      if (res === null) {
        plan.warnings.push(`Skipped movie file for "${m.title}" (Radarr ID ${m.id}): Radarr returned HTTP 404 (the movie may have been removed during import).`);
      } else {
        files = res;
      }
    }
    return mapMovieWork(m, files, tagLabels);
  });
  plan.collections = collections.map((c) => ({
    title: c.title,
    monitored: c.monitored,
    aliases: alias('tmdb', 'collection', c.tmdbId),
    rootFolder: c.rootFolderPath,
    qualityProfileSourceId: c.qualityProfileId,
    movies: (c.movies ?? []).map((m) => [...alias('tmdb', 'movie', m.tmdbId), ...alias('imdb', 'movie', m.imdbId)]),
  }));
  plan.exclusions = exclusions.map((x) => alias('tmdb', 'movie', x.tmdbId)).filter((a) => a.length);
  return plan;
}
