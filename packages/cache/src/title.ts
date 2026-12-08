// One title, assembled from every provider we have: TMDB is the base record; TVDB, TVmaze, Wikidata and OMDb fill its
// gaps and add scores. A provider's record is only used once it is shown to be the same title: it points back at our
// TMDB or IMDb ID, or failing that its title and year agree. Anything else is left out and noted in `muse.match`.
import type pg from 'pg';
import { cachedJson, parseOmdb, type Omdb } from './index.ts';

type Kind = 'movie' | 'tv';
type Tmdb = { get<T>(path: string, params?: Record<string, string>): Promise<T> };
type Tvdb = { series(id: number): Promise<Record<string, unknown>>; movie(id: number): Promise<Record<string, unknown>> };
type Tvmaze = { lookup(by: { imdb: string }): Promise<{ id: number; name: string; premiered: string | null; externals: { thetvdb: number | null; imdb: string | null } }> };
type Wikidata = { idsFor(by: { wikidataId: string }): Promise<{ imdbId: string | null; tmdbMovieId: number | null; tmdbTvId: number | null; tvdbId: number | null }[]> };

export type Sources = { tmdb: Tmdb; tvdb?: Tvdb; tvmaze?: Tvmaze; wikidata?: Wikidata; omdbKey?: string; fetch?: typeof fetch };

/** How each provider's record was tied to this title. `id`: it names our TMDB/IMDb ID. `title`: title and year agree. */
export type Match = { source: string; id?: string | number; how: 'id' | 'title' | 'mismatch' | 'unavailable' };

type TmdbTitle = {
  id: number; title?: string; name?: string; original_title?: string; original_name?: string;
  release_date?: string; first_air_date?: string; overview?: string; runtime?: number | null; episode_run_time?: number[];
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null; wikidata_id?: string | null };
};
type TvdbTitle = {
  id: number; name?: string; year?: string; overview?: string; averageRuntime?: number | null; runtime?: number | null;
  status?: { name?: string }; originalNetwork?: { name?: string }; score?: number; image?: string;
  remoteIds?: { id: string; sourceName: string }[]; aliases?: { name: string }[];
};

/** Lower case, accents, punctuation and a leading article dropped: "The Office (US)" and "Office US" compare equal. */
export const normTitle = (s: string) =>
  s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^(the|a|an) /, '');

const yearOf = (s: string | null | undefined) => (s && /^\d{4}/.test(s) ? Number(s.slice(0, 4)) : undefined);

/** Same title: any spelling in common, and years (when both known) at most one apart, for festival vs. wide releases. */
export function sameTitle(a: { titles: (string | undefined)[]; year?: number }, b: { titles: (string | undefined)[]; year?: number }) {
  const names = new Set(a.titles.filter(Boolean).map((t) => normTitle(t!)));
  const named = b.titles.some((t) => t && names.has(normTitle(t)));
  return named && (a.year === undefined || b.year === undefined || Math.abs(a.year - b.year) <= 1);
}

const DETAILS = { movie: 'credits,release_dates', tv: 'aggregate_credits,content_ratings' };

/**
 * The assembled record: the TMDB details (with credits, related titles, IDs, trailers, age ratings and streaming
 * services appended) plus a `muse` block with every ID, the scores and TVDB's facts. Gaps in TMDB are filled, never
 * overwritten. Each provider answer is cached on its own, so assembling again is cheap.
 */
export async function assembleTitle(db: pg.Pool, kind: Kind, id: number, query: Record<string, string>, src: Sources) {
  const params = { ...query, append_to_response: `${DETAILS[kind]},recommendations,similar,external_ids,videos,watch/providers` };
  const path = `/${kind}/${id}`;
  const t = await cachedJson(db, path, params, () => src.tmdb.get<TmdbTitle>(path, params)); // a 404 here is the answer
  const ext = (t.external_ids ??= {});
  const me = { titles: [t.title, t.name, t.original_title, t.original_name], year: yearOf(t.release_date ?? t.first_air_date) };
  const match: Match[] = [{ source: 'tmdb', id, how: 'id' }];
  let partial = false;
  const ask = async <T>(source: string, run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run();
    } catch (err) {
      if ((err as { status?: number }).status !== 404) partial = true; // down or rate-limited: try again soon, not in a month
      match.push({ source, how: 'unavailable' });
      return undefined;
    }
  };

  // IDs TMDB doesn't have: TVmaze knows TVDB IDs for shows, Wikidata links everything. Only taken when they point back at us.
  if (kind === 'tv' && !ext.tvdb_id && ext.imdb_id && src.tvmaze) {
    const imdb = ext.imdb_id;
    const m = await ask('tvmaze', () => cachedJson(db, `/lookup/imdb/${imdb}`, {}, () => src.tvmaze!.lookup({ imdb }), 'tvmaze'));
    if (m?.externals.thetvdb && sameTitle(me, { titles: [m.name], year: yearOf(m.premiered) })) {
      ext.tvdb_id = m.externals.thetvdb;
      match.push({ source: 'tvmaze', id: m.id, how: 'id' });
    } else if (m) match.push({ source: 'tvmaze', id: m.id, how: 'mismatch' });
  }
  if ((!ext.imdb_id || (kind === 'tv' && !ext.tvdb_id)) && ext.wikidata_id && src.wikidata) {
    const qid = ext.wikidata_id;
    const [w] = (await ask('wikidata', () => cachedJson(db, `/${qid}`, {}, () => src.wikidata!.idsFor({ wikidataId: qid }), 'wikidata'))) ?? [];
    if (w && (kind === 'movie' ? w.tmdbMovieId : w.tmdbTvId) === id) {
      ext.imdb_id ||= w.imdbId;
      if (kind === 'tv') ext.tvdb_id ||= w.tvdbId;
      match.push({ source: 'wikidata', id: qid, how: 'id' });
    } else if (w) match.push({ source: 'wikidata', id: qid, how: 'mismatch' });
  }

  // TVDB: shows by the TVDB ID; films by the TVDB ID Wikidata gave, if any.
  let tvdb: TvdbTitle | undefined;
  const tvdbId = ext.tvdb_id;
  if (tvdbId && src.tvdb) {
    const r = await ask('tvdb', () => cachedJson(db, `/${kind === 'tv' ? 'series' : 'movies'}/${tvdbId}`, {}, () => (kind === 'tv' ? src.tvdb!.series(tvdbId) : src.tvdb!.movie(tvdbId)), 'tvdb') as Promise<TvdbTitle>);
    if (r) {
      const back = (name: string) => r.remoteIds?.find((x) => x.sourceName === name)?.id;
      const how = back('TheMovieDB.com') === String(id) || (ext.imdb_id && back('IMDB') === ext.imdb_id) ? 'id'
        : sameTitle(me, { titles: [r.name, ...(r.aliases ?? []).map((a) => a.name)], year: yearOf(r.year) }) ? 'title' : 'mismatch';
      match.push({ source: 'tvdb', id: tvdbId, how });
      if (how !== 'mismatch') {
        tvdb = r;
        ext.imdb_id ||= back('IMDB') ?? null;
      }
    }
  }

  // OMDb by IMDb ID; its title and year guard against TMDB linking the wrong IMDb page.
  let scores = {};
  let omdbRuntime: number | undefined;
  const imdb = ext.imdb_id;
  if (imdb && src.omdbKey) {
    const key = src.omdbKey;
    const o = await ask('omdb', () => cachedJson(db, `/${imdb}`, {}, () => rawOmdb(imdb, key, src.fetch ?? fetch), 'omdb-raw'));
    if (o?.Response === 'True') {
      const ok = sameTitle(me, { titles: [o.Title], year: yearOf(o.Year) });
      match.push({ source: 'omdb', id: imdb, how: ok ? 'id' : 'mismatch' });
      if (ok) {
        scores = parseOmdb(o);
        omdbRuntime = Number.parseInt(o.Runtime ?? '', 10) || undefined; // "142 min"; "N/A" gives nothing
      }
    }
  }

  // Gaps filled, TMDB kept where it has an answer.
  if (!t.overview && tvdb?.overview) t.overview = tvdb.overview;
  if (kind === 'movie' && !t.runtime) t.runtime = omdbRuntime ?? tvdb?.runtime ?? t.runtime;
  if (kind === 'tv' && !t.episode_run_time?.length && tvdb?.averageRuntime) t.episode_run_time = [tvdb.averageRuntime];

  const muse = {
    ids: { tmdb: id, imdb: ext.imdb_id ?? null, tvdb: ext.tvdb_id ?? null, wikidata: ext.wikidata_id ?? null },
    scores,
    tvdb: tvdb && { id: tvdb.id, name: tvdb.name, status: tvdb.status?.name, network: tvdb.originalNetwork?.name, score: tvdb.score, image: tvdb.image },
    match,
    partial,
    assembledAt: new Date().toISOString(),
  };
  return { ...t, muse };
}

async function rawOmdb(imdbId: string, key: string, f: typeof fetch): Promise<Omdb & { Title?: string; Year?: string; Runtime?: string }> {
  const res = await f(`https://www.omdbapi.com/?i=${imdbId}&apikey=${encodeURIComponent(key)}`);
  if (!res.ok) throw Object.assign(new Error('OMDb request failed'), { status: res.status });
  return res.json();
}
