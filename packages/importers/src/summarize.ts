import { maskedFields } from './arr.ts';
import type { ImportPlan } from './types.ts';

export type PlanSummary = {
  source: ImportPlan['source'];
  counts: Record<string, number>;
  /** Indexers and download clients that still have hidden secrets. */
  maskedSecrets: number;
  warnings: string[];
};

/** Counts for the dry-run preview. Zero counts are dropped so the UI shows only what this source holds. */
export function summarize(plan: ImportPlan): PlanSummary {
  const kinds = { movie: 'movies', series: 'series', artist: 'artists', album: 'albums' } as const;
  const counts: Record<string, number> = {};
  const add = (key: string, n: number) => {
    if (n) counts[key] = (counts[key] ?? 0) + n;
  };
  for (const w of plan.works) {
    add(kinds[w.kind], 1);
    add('seasons', w.units?.filter((u) => u.episode === undefined).length ?? 0);
    add('episodes', w.units?.filter((u) => u.episode !== undefined).length ?? 0);
    add('files', w.files?.length ?? 0);
  }
  add('rootFolders', plan.rootFolders.length);
  add('indexers', plan.indexers.length);
  add('downloadClients', plan.downloadClients.length);
  add('qualityProfiles', plan.qualityProfiles.length);
  add('customFormats', plan.customFormats.length);
  add('metadataProfiles', plan.metadataProfiles?.length ?? 0);
  add('collections', plan.collections?.length ?? 0);
  add('tags', plan.tags.length);
  add('exclusions', plan.exclusions.length);
  add('users', plan.users.length);
  add('requests', plan.requests.length);
  add('issues', plan.issues.length);
  add('watchlist', plan.watchlist?.length ?? 0);
  const maskedSecrets = [...plan.indexers, ...plan.downloadClients].filter((p) => maskedFields(p).length).length;
  return { source: plan.source, counts, maskedSecrets, warnings: plan.warnings };
}
