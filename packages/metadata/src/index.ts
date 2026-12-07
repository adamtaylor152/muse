export { HttpError, type Fetch } from './http.ts';
export { Tvdb, tvdbChangeEvents, type TvdbEntityUpdate } from './tvdb.ts';
export { Tmdb, detectRedirect, exportDeletionCandidates } from './tmdb.ts';
export { Tvmaze } from './tvmaze.ts';

/** Normalised upstream change, consumed by the feed's quarantine (pending_change). */
export type ChangeEvent =
  | { kind: 'updated'; provider: string; namespace: string; value: string; at: number }
  | { kind: 'deleted'; provider: string; namespace: string; value: string; at: number }
  | { kind: 'redirected'; provider: string; namespace: string; value: string; redirectTo: string; at: number };
