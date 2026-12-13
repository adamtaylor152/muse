// One title, assembled from every provider we have: TMDB is the base record; TVDB, TVmaze, Wikidata, IMDb and OMDb fill its
// gaps and add scores. A provider's record is only used once it is shown to be the same title: it points back at our
// TMDB or IMDb ID, or failing that its title and year agree. Anything else is left out and noted in `muse.match`.
import type pg from 'pg';
import { cachedJson, parseOmdb, type Omdb } from './index.ts';

type Kind = 'movie' | 'tv';
type Tmdb = { get<T>(path: string, params?: Record<string, string>): Promise<T> };
type Tvdb = { full(kind: 'series' | 'movies', id: number): Promise<Record<string, unknown>>; remoteId(id: string): Promise<{ movie?: { id: number } }[]> };
type TvmazeShow = { id: number; name: string; premiered: string | null; externals: { thetvdb: number | null; imdb: string | null } };
type Tvmaze = { lookup(by: { thetvdb: number } | { imdb: string }): Promise<TvmazeShow>; full(id: number): Promise<TvmazeShow> };
type Wikidata = { idsFor(by: { wikidataId: string }): Promise<{ imdbId: string | null; tmdbMovieId: number | null; tmdbTvId: number | null; tvdbId: number | null }[]> };

/** Where an ID stands now, per the change feed: merged into another (`current` with a new value) or deleted upstream. */
export type Resolve = (provider: string, namespace: string, value: string) => Promise<{ value: string; status: 'current' | 'deleted' }>;

/** One title from IMDb's own datasets (the aggregator imports them daily). */
export type ImdbTitle = {
  id: string; type: string; title: string; originalTitle: string; adult: boolean; startYear?: number; endYear?: number;
  runtime?: number; genres: string[]; rating?: number; votes?: number; akas: string[];
};

export type Sources = {
  tmdb: Tmdb; tvdb?: Tvdb; tvmaze?: Tvmaze; wikidata?: Wikidata; omdbKey?: string; fetch?: typeof fetch; resolve?: Resolve;
  /** IMDb's record for an IMDb ID, from our imported copy of its datasets; undefined when it has none. */
  imdb?: (id: string) => Promise<ImdbTitle | undefined>;
};

/** How each provider's record was tied to this title. `id`: it names our TMDB/IMDb ID. `title`: title and year agree. */
export type Match = { source: string; id?: string | number; how: 'id' | 'title' | 'mismatch' | 'unavailable' | 'redirected' };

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
 * The assembled record: the TMDB details (with credits, related titles, IDs, trailers, age ratings, streaming services,
 * images, keywords, other titles and translations appended) plus a `muse` block with every ID, the scores and TVDB's
 * facts. Gaps in TMDB are filled, never overwritten. Every provider's full answer is kept on its own (api_cache), matched
 * or not, so we hold a complete copy and assembling again asks nobody.
 */
export async function assembleTitle(db: pg.Pool, kind: Kind, requested: number, query: Record<string, string>, src: Sources) {
  // A merged ID is followed to the surviving title; a deleted one still gets our last copy, flagged, never nothing.
  const known = await src.resolve?.('tmdb', kind, String(requested)).catch(() => undefined);
  const asked = known?.status === 'current' && /^\d+$/.test(known.value) ? Number(known.value) : requested;
  // We keep a full copy of what every provider has on the title, so each one is asked for its fullest record.
  const params = {
    include_image_language: 'en,null',
    ...query,
    append_to_response: `${DETAILS[kind]},recommendations,similar,external_ids,videos,watch/providers,images,keywords,alternative_titles,translations`,
  };
  const path = `/${kind}/${asked}`;
  const t = await cachedJson(db, path, params, () => src.tmdb.get<TmdbTitle>(path, params)); // no copy and a 404: the answer
  const id = t.id || asked; // TMDB also serves the surviving record under a merged ID, quietly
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

  // TVmaze (shows) and Wikidata, side by side. Both can supply IDs TMDB lacks; only taken when they are the same title.
  const tvdbOrImdb = ext.tvdb_id ? { thetvdb: ext.tvdb_id } : ext.imdb_id ? { imdb: ext.imdb_id } : undefined;
  const qid = ext.wikidata_id;
  const [maze, [wiki] = []] = await Promise.all([
    kind === 'tv' && tvdbOrImdb && src.tvmaze
      ? ask('tvmaze', async () => {
          const found = await cachedJson(db, `/lookup/${Object.entries(tvdbOrImdb)[0]!.join('/')}`, {}, () => src.tvmaze!.lookup(tvdbOrImdb), 'tvmaze');
          return cachedJson(db, `/shows/${found.id}`, {}, () => src.tvmaze!.full(found.id), 'tvmaze');
        })
      : undefined,
    qid && src.wikidata ? ask('wikidata', () => cachedJson(db, `/${qid}`, {}, () => src.wikidata!.idsFor({ wikidataId: qid }), 'wikidata')).then((r) => r ?? []) : [],
  ]);
  let tvmazeId: number | null = null;
  if (maze) {
    const ok = sameTitle(me, { titles: [maze.name], year: yearOf(maze.premiered) });
    match.push({ source: 'tvmaze', id: maze.id, how: ok ? 'id' : 'mismatch' });
    if (ok) {
      tvmazeId = maze.id;
      ext.tvdb_id ||= maze.externals.thetvdb;
      ext.imdb_id ||= maze.externals.imdb;
    }
  }
  if (wiki) {
    const ok = (kind === 'movie' ? wiki.tmdbMovieId : wiki.tmdbTvId) === id;
    match.push({ source: 'wikidata', id: qid!, how: ok ? 'id' : 'mismatch' });
    if (ok) {
      ext.imdb_id ||= wiki.imdbId;
      if (kind === 'tv') ext.tvdb_id ||= wiki.tvdbId;
    }
  }

  // TVDB: shows by the TVDB ID; films (which TMDB doesn't link) found by their IMDb ID. Either way checked below.
  if (kind === 'movie' && !ext.tvdb_id && ext.imdb_id && src.tvdb) {
    const imdb = ext.imdb_id;
    const hits = await ask('tvdb', () => cachedJson(db, `/search/remoteid/${imdb}`, {}, () => src.tvdb!.remoteId(imdb), 'tvdb'));
    ext.tvdb_id = hits?.find((h) => h.movie)?.movie?.id ?? null;
  }
  let tvdb: TvdbTitle | undefined;
  if (ext.tvdb_id && src.resolve) {
    const was = ext.tvdb_id;
    const now = await src.resolve('tvdb', kind === 'tv' ? 'series' : 'movie', String(was)).catch(() => undefined);
    if (now?.status === 'current' && now.value !== String(was) && /^\d+$/.test(now.value)) {
      ext.tvdb_id = Number(now.value); // TMDB still points at a record TVDB merged away
      match.push({ source: 'tvdb', id: was, how: 'redirected' });
    }
  }
  const tvdbId = ext.tvdb_id;
  if (tvdbId && src.tvdb) {
    const tvdbKind = kind === 'tv' ? 'series' : 'movies';
    const r = await ask('tvdb', () => cachedJson(db, `/${tvdbKind}/${tvdbId}/full`, {}, () => src.tvdb!.full(tvdbKind, tvdbId), 'tvdb') as Promise<TvdbTitle>);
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
  let scores: Record<string, number> = {};
  let omdbRuntime: number | undefined;
  const imdb = ext.imdb_id;
  if (imdb && src.omdbKey) {
    const key = src.omdbKey;
    const o = await ask('omdb', () => cachedJson(db, `/${imdb}`, {}, () => rawOmdb(imdb, key, src.fetch ?? fetch), 'omdb-full'));
    if (o?.Response === 'True') {
      const ok = sameTitle(me, { titles: [o.Title], year: yearOf(o.Year) });
      match.push({ source: 'omdb', id: imdb, how: ok ? 'id' : 'mismatch' });
      if (ok) {
        scores = parseOmdb(o);
        omdbRuntime = Number.parseInt(o.Runtime ?? '', 10) || undefined; // "142 min"; "N/A" gives nothing
      }
    }
  }

  // IMDb's datasets, checked the same way. IMDb is where OMDb gets its IMDb rating, so the two are one score: IMDb's own
  // (fresher, from today's file) wins, and OMDb still supplies Rotten Tomatoes and Metacritic. Both full copies are kept.
  let imdbRec: ImdbTitle | undefined;
  if (imdb && src.imdb) {
    const r = await ask('imdb', () => src.imdb!(imdb));
    if (r) {
      const ok = sameTitle(me, { titles: [r.title, r.originalTitle, ...r.akas], year: r.startYear });
      match.push({ source: 'imdb', id: imdb, how: ok ? 'id' : 'mismatch' });
      if (ok) imdbRec = r;
    }
  }
  const scoreSources: Record<string, string> = Object.fromEntries(Object.keys(scores).map((k) => [k, 'omdb']));
  if (imdbRec?.rating !== undefined) {
    scores = { ...scores, imdb: imdbRec.rating, ...(imdbRec.votes !== undefined && { imdbVotes: imdbRec.votes }) };
    scoreSources.imdb = 'imdb';
    if (imdbRec.votes !== undefined) scoreSources.imdbVotes = 'imdb';
  }

  // Gaps filled, TMDB kept where it has an answer.
  if (!t.overview && tvdb?.overview) t.overview = tvdb.overview;
  if (kind === 'movie' && !t.runtime) t.runtime = imdbRec?.runtime ?? omdbRuntime ?? tvdb?.runtime ?? t.runtime;
  if (kind === 'tv' && !t.episode_run_time?.length && tvdb?.averageRuntime) t.episode_run_time = [tvdb.averageRuntime];

  const muse = {
    ids: { tmdb: id, imdb: ext.imdb_id ?? null, tvdb: ext.tvdb_id ?? null, tvmaze: tvmazeId, wikidata: ext.wikidata_id ?? null },
    scores,
    /** Which provider each score came from. */
    scoreSources,
    imdb: imdbRec && (({ akas: _, ...rest }) => rest)(imdbRec),
    tvdb: tvdb && { id: tvdb.id, name: tvdb.name, status: tvdb.status?.name, network: tvdb.originalNetwork?.name, score: tvdb.score, image: tvdb.image },
    match,
    partial,
    /** The ID asked for when it was merged into this one. */
    redirectedFrom: id !== requested ? requested : null,
    /** The provider removed this title; this is our last copy. */
    deletedUpstream: known?.status === 'deleted',
    assembledAt: new Date().toISOString(),
  };
  return { ...t, muse };
}

async function rawOmdb(imdbId: string, key: string, f: typeof fetch): Promise<Omdb & { Title?: string; Year?: string; Runtime?: string }> {
  const res = await f(`https://www.omdbapi.com/?i=${imdbId}&plot=full&apikey=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw Object.assign(new Error('OMDb request failed'), { status: res.status });
  return res.json();
}
