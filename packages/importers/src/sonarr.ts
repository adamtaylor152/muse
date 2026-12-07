import { alias, arrClient, labels, mapFile, mapLimit, readCommon, type ArrFile, type ArrOptions } from './arr.ts';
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
  seasons?: { seasonNumber: number; monitored: boolean; statistics?: { episodeFileCount?: number } }[];
};
type SonarrEpisode = { seasonNumber: number; episodeNumber: number; monitored: boolean; hasFile?: boolean };
type SonarrExclusion = { tvdbId: number; title?: string };

/** Reads a Sonarr v3/v4 instance through API v3. Episodes are fetched per series only when `includeEpisodes` is set. */
export async function readSonarr(opts: ArrOptions & { includeEpisodes?: boolean }): Promise<ImportPlan> {
  const api = arrClient(opts, 'v3');
  const { plan, tagLabels } = await readCommon(api, 'sonarr', opts.url);
  const [series, exclusions] = await Promise.all([api.get<SonarrSeries[]>('series'), api.all<SonarrExclusion>('importlistexclusion')]);

  plan.works = await mapLimit(series, 4, async (s): Promise<PlanWork> => {
    const [files, episodes] = await Promise.all([
      api.get<ArrFile[]>(`episodefile?seriesId=${s.id}`),
      opts.includeEpisodes ? api.get<SonarrEpisode[]>(`episode?seriesId=${s.id}`) : Promise.resolve([]),
    ]);
    const units: PlanUnit[] = (s.seasons ?? []).map((season) => ({
      season: season.seasonNumber,
      monitored: season.monitored,
      hasFile: (season.statistics?.episodeFileCount ?? 0) > 0,
    }));
    for (const e of episodes) units.push({ season: e.seasonNumber, episode: e.episodeNumber, monitored: e.monitored, hasFile: e.hasFile });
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
    };
  });
  plan.exclusions = exclusions.map((x) => alias('tvdb', 'series', x.tvdbId)).filter((a) => a.length);
  return plan;
}
