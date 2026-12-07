import { alias, arrClient, labels, mapFile, mapLimit, readCommon, type ArrFile, type ArrOptions } from './arr.ts';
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

/** Reads a Radarr v4+ instance through API v3: movies with their files, collections and exclusions. */
export async function readRadarr(opts: ArrOptions): Promise<ImportPlan> {
  const api = arrClient(opts, 'v3');
  const { plan, tagLabels } = await readCommon(api, 'radarr', opts.url);
  const [movies, collections, exclusions] = await Promise.all([
    api.get<RadarrMovie[]>('movie'),
    api.optional<RadarrCollection[]>('collection', []),
    api.all<RadarrExclusion>('exclusions'),
  ]);

  plan.works = await mapLimit(movies, 4, async (m): Promise<PlanWork> => {
    // The movie list embeds its file; ask the moviefile endpoint only when it does not.
    const files = m.movieFile ? [m.movieFile] : m.hasFile ? await api.get<ArrFile[]>(`moviefile?movieId=${m.id}`) : [];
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
    };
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
