// A person's TMDB credits, turned into the title lists their page shows.
import { fromTmdb, type TmdbResult } from './data.ts';

export type Credit = TmdbResult & { character?: string; job?: string; genre_ids?: number[]; vote_count?: number; popularity?: number };
export type Person = {
  id: number; name: string; biography: string; birthday: string | null; deathday: string | null; place_of_birth: string | null;
  profile_path: string | null; known_for_department?: string;
  combined_credits?: { cast: Credit[]; crew: Credit[] };
};

const TALK_AND_NEWS = new Set([10767, 10763]); // TMDB genres: appearances, not roles
const AS_SELF = /^(self|himself|herself|themselves)\b/i;
/** One entry per title (a person can have several roles or jobs on one), roles first, talk shows and news left out. */
export function personTitles(p: Person) {
  const all = [...(p.combined_credits?.cast ?? []), ...(p.combined_credits?.crew ?? [])]
    .filter((c) => (c.media_type === 'movie' || c.media_type === 'tv') && !c.genre_ids?.some((g) => TALK_AND_NEWS.has(g)) && !AS_SELF.test(c.character ?? ''));
  const byId = new Map<string, { credit: Credit; roles: string[] }>();
  for (const c of all) {
    const key = `${c.media_type}-${c.id}`;
    const role = c.character || c.job;
    const seen = byId.get(key);
    if (seen) { if (role && !seen.roles.includes(role)) seen.roles.push(role); } else byId.set(key, { credit: c, roles: role ? [role] : [] });
  }
  const titles = [...byId.values()].map(({ credit, roles }) => ({ item: fromTmdb(credit, credit.media_type as 'movie' | 'tv'), credit, roles }));
  const knownFor = [...titles].sort((a, b) => (b.credit.vote_count ?? 0) - (a.credit.vote_count ?? 0)).slice(0, 20);
  const newest = [...titles].sort((a, b) => (b.credit.release_date || b.credit.first_air_date || '9999').localeCompare(a.credit.release_date || a.credit.first_air_date || '9999'));
  return { knownFor, newest };
}
