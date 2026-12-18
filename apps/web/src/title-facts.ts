// The "about this title" facts from one TMDB details response: dates, ratings, studios, trailer, where to watch, links.

type Named = { id?: number; name: string };
type Video = { key: string; site: string; type: string; official?: boolean; iso_639_1?: string };
type Providers = { link?: string; flatrate?: Provider[]; free?: Provider[]; ads?: Provider[]; rent?: Provider[]; buy?: Provider[] };
export type Provider = { provider_id: number; provider_name: string; logo_path: string | null };
type Episode = { air_date: string | null; season_number: number; episode_number: number };

export type About = {
  title?: string; name?: string; original_title?: string; original_name?: string; original_language?: string; status?: string;
  release_date?: string; first_air_date?: string; last_air_date?: string; next_episode_to_air?: Episode | null;
  runtime?: number; episode_run_time?: number[]; number_of_seasons?: number; number_of_episodes?: number;
  budget?: number; revenue?: number; homepage?: string; vote_average?: number; vote_count?: number;
  production_companies?: Named[]; networks?: Named[]; production_countries?: { iso_3166_1: string; name: string }[];
  created_by?: Named[]; credits?: { crew?: (Named & { job: string })[] };
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null; wikidata_id?: string | null };
  videos?: { results: Video[] };
  release_dates?: { results: { iso_3166_1: string; release_dates: { certification: string; type: number; release_date: string }[] }[] };
  content_ratings?: { results: { iso_3166_1: string; rating: string }[] };
  'watch/providers'?: { results: Record<string, Providers> };
  /** Added by the assembled record: external IDs and scores from OMDb/IMDb/TVDB, and MuseID's credits and production details. */
  muse?: { ids?: { imdb?: string | null; tvdb?: number | null }; scores?: Ratings; credits?: MuseCredits; production?: MuseProduction };
};

type MusePerson = { name: string; tmdbId?: number; profilePath?: string | null };
type MuseCredits = { cast: (MusePerson & { character?: string })[]; crew?: (MusePerson & { job: string })[]; creators?: MusePerson[] };
type MuseProduction = {
  tagline?: string; homepage?: string; budget?: number; revenue?: number; companies?: Named[]; networks?: Named[];
  countries?: { iso: string; name: string }[]; numberOfSeasons?: number; numberOfEpisodes?: number;
};

/**
 * The title as MuseID has it: its cast, crew and production details (merged from every provider, with curated fixes)
 * laid over TMDB's own, in TMDB's shape so everything that reads the page keeps working. Fields MuseID doesn't have
 * stay as TMDB sent them. Trailers stay TMDB's: they come in the viewer's language.
 */
export function withMuse<T extends About>(d: T): T {
  const c = d.muse?.credits;
  const p = d.muse?.production;
  // Empty lists count as "MuseID doesn't know": they must not blank out what TMDB sent.
  const set = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)));
  // People only count with a TMDB person ID (their card opens their page). MuseID's cast can come from TVDB without one;
  // then TMDB's cast and crew stay.
  const person = (x: MusePerson) => ({ id: x.tmdbId, name: x.name });
  const cast = c?.cast.filter((x) => x.tmdbId).map((x) => ({ id: x.tmdbId, name: x.name, profile_path: x.profilePath ?? null, character: x.character }));
  const crew = c?.crew?.filter((x) => x.tmdbId).map((x) => ({ ...person(x), job: x.job }));
  const people = set({ cast, crew });
  return {
    ...d,
    ...(Object.keys(people).length ? { credits: { ...(d as { credits?: object }).credits, ...people } } : {}),
    ...(people.cast ? { aggregate_credits: undefined } : {}), // MuseID's cast already covers every season
    ...set({ created_by: c?.creators?.filter((x) => x.tmdbId).map(person) }),
    ...(p ? set({
      tagline: p.tagline, homepage: p.homepage, budget: p.budget, revenue: p.revenue, production_companies: p.companies, networks: p.networks,
      production_countries: p.countries?.map((x) => ({ iso_3166_1: x.iso, name: x.name })), number_of_seasons: p.numberOfSeasons, number_of_episodes: p.numberOfEpisodes,
    }) : {}),
  };
}

export type Fact = { label: string; value: string };
export type Ratings = { imdb?: number; imdbVotes?: number; rottenTomatoes?: number; metacritic?: number };

/** The viewer's country (en-CA → CA, plain "en" → US), for release dates, age ratings and streaming services. */
export function viewerRegion(lang = typeof navigator === 'undefined' ? 'en-US' : navigator.language): string {
  try {
    return new Intl.Locale(lang).maximize().region ?? 'US';
  } catch {
    return 'US';
  }
}

const dateText = (d: string) => new Date(`${d.slice(0, 10)}T12:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
const duration = (min: number) => (min >= 60 ? `${Math.floor(min / 60)} hr${min % 60 ? ` ${min % 60} min` : ''}` : `${min} min`);
const money = (n: number) => n.toLocaleString(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
export const flag = (cc: string) => (/^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : '');
const language = (code: string) => {
  try {
    return new Intl.DisplayNames(undefined, { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
};
const list = (xs: Named[] | undefined, max = 3) => xs?.slice(0, max).map((x) => x.name).join(', ') || undefined;

/** Age rating for the viewer's country, else the US one. */
export function certification(d: About, region: string): string | undefined {
  for (const cc of [region, 'US']) {
    const movie = d.release_dates?.results.find((r) => r.iso_3166_1 === cc)?.release_dates.find((x) => x.certification)?.certification;
    const tv = d.content_ratings?.results.find((r) => r.iso_3166_1 === cc && r.rating)?.rating;
    if (movie || tv) return movie || tv;
  }
  return undefined;
}

/** TMDB release types: 3 theatrical, 4 digital. The earliest, in the viewer's country or (`anywhere`) in any; later ones are re-releases. */
function releaseOf(d: About, region: string, type: number, anywhere = false): string | undefined {
  const dates = (rs: NonNullable<About['release_dates']>['results']) => rs.flatMap((r) => r.release_dates).filter((x) => x.type === type).map((x) => x.release_date).sort()[0];
  const all = d.release_dates?.results ?? [];
  return (anywhere ? undefined : dates(all.filter((r) => r.iso_3166_1 === region))) ?? dates(all);
}

export function facts(d: About, type: 'movie' | 'tv', region: string): Fact[] {
  const title = d.title ?? d.name;
  const original = d.original_title ?? d.original_name;
  const rows: [string, string | undefined][] = [
    ['Original title', original && original !== title ? original : undefined],
    ['Status', d.status],
  ];
  if (type === 'movie') {
    const cinema = releaseOf(d, region, 3) ?? d.release_date;
    const digital = releaseOf(d, region, 4, true);
    rows.push(
      ['In cinemas', cinema && dateText(cinema)],
      ['Digital release', digital && dateText(digital)],
      ['Runtime', d.runtime ? duration(d.runtime) : undefined],
    );
  } else {
    const next = d.next_episode_to_air;
    rows.push(
      ['First aired', d.first_air_date && dateText(d.first_air_date)],
      ['Next episode', next?.air_date ? `S${next.season_number} E${next.episode_number}, ${dateText(next.air_date)}` : undefined],
      ['Last aired', !next && d.last_air_date && d.status !== 'Returning Series' ? dateText(d.last_air_date) : undefined],
      ['Seasons', d.number_of_seasons ? `${d.number_of_seasons} ${d.number_of_seasons === 1 ? 'season' : 'seasons'}${d.number_of_episodes ? `, ${d.number_of_episodes} episodes` : ''}` : undefined],
      ['Episode length', d.episode_run_time?.[0] ? duration(d.episode_run_time[0]) : undefined],
    );
  }
  rows.push(
    ['Age rating', certification(d, region)],
    ['Original language', d.original_language ? language(d.original_language) : undefined],
    [d.production_countries && d.production_countries.length > 1 ? 'Countries' : 'Country', d.production_countries?.slice(0, 3).map((c) => `${flag(c.iso_3166_1)} ${c.name}`.trim()).join(', ') || undefined],
    [type === 'tv' ? (d.networks?.length === 1 ? 'Network' : 'Networks') : 'Studios', type === 'tv' ? list(d.networks) : list(d.production_companies)],
    ['Budget', d.budget ? money(d.budget) : undefined],
    ['Box office', d.revenue ? money(d.revenue) : undefined],
  );
  return rows.filter((r): r is [string, string] => Boolean(r[1])).map(([label, value]) => ({ label, value }));
}

/** Scores as shown: TMDB from the details, the rest from OMDb when a key is set. */
/** A rating, out of 100 (`n`), for its icon's colour: Rotten Tomatoes is fresh from 60, Metacritic green from 61. */
export type Score = Fact & { source: 'tmdb' | 'imdb' | 'rt' | 'metacritic'; n: number };

export function scores(d: About, r: Ratings | undefined): Score[] {
  const out: Score[] = [];
  if (d.vote_count && d.vote_average) out.push({ source: 'tmdb', label: 'TMDB', value: `${Math.round(d.vote_average * 10)}%`, n: Math.round(d.vote_average * 10) });
  if (r?.imdb) out.push({ source: 'imdb', label: 'IMDb', value: r.imdb.toFixed(1), n: Math.round(r.imdb * 10) });
  if (r?.rottenTomatoes !== undefined) out.push({ source: 'rt', label: 'Rotten Tomatoes', value: `${r.rottenTomatoes}%`, n: r.rottenTomatoes });
  if (r?.metacritic !== undefined) out.push({ source: 'metacritic', label: 'Metacritic', value: String(r.metacritic), n: r.metacritic });
  return out;
}

/** Directors and writers for a film, creators for a show; people can open their own page. */
export function crew(d: About, type: 'movie' | 'tv'): { label: string; people: Named[] }[] {
  const pick = (jobs: string[]) => {
    const seen = new Set<number | string>();
    return (d.credits?.crew ?? []).filter((c) => jobs.includes(c.job) && !seen.has(c.id ?? c.name) && seen.add(c.id ?? c.name)).slice(0, 3);
  };
  const groups = type === 'tv'
    ? [{ label: 'Created by', people: (d.created_by ?? []).slice(0, 3) }]
    : [{ label: 'Directed by', people: pick(['Director']) }, { label: 'Written by', people: pick(['Screenplay', 'Writer', 'Story', 'Novel']) }];
  return groups.filter((g) => g.people.length);
}

/** The official trailer on YouTube as an embeddable player URL, preferring one in the viewer's language. */
export function trailer(d: About, lang = 'en'): string | undefined {
  const vids = (d.videos?.results ?? []).filter((v) => v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser'));
  const rank = (v: Video) => (v.type === 'Trailer' ? 0 : 4) + (v.official ? 0 : 2) + (v.iso_639_1 === lang ? 0 : 1);
  const best = vids.sort((a, b) => rank(a) - rank(b))[0];
  return best && `https://www.youtube-nocookie.com/embed/${encodeURIComponent(best.key)}?autoplay=1&rel=0`;
}

/** Streaming services in the viewer's country (subscription, then free), plus TMDB's page listing rent and buy options. */
export function whereToWatch(d: About, region: string): { link?: string; services: Provider[] } | undefined {
  const p = d['watch/providers']?.results[region];
  if (!p) return undefined;
  const seen = new Set<number>();
  const all = [...(p.flatrate ?? []), ...(p.free ?? []), ...(p.ads ?? [])].filter((x) => !seen.has(x.provider_id) && seen.add(x.provider_id));
  // "Netflix Standard with Ads" next to "Netflix" is the same service.
  const services = all.filter((x) => !all.some((y) => y !== x && x.provider_name.startsWith(`${y.provider_name} `)));
  // TMDB gives one page per title and country that deep-links into each service (no per-service links in the API).
  const link = p.link?.startsWith('https://') ? p.link : undefined;
  return services.length || p.rent?.length || p.buy?.length ? { link, services } : undefined;
}

const safeHttpUrl = (raw?: string): string | undefined => {
  if (!raw) return undefined;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
};

export function links(d: About, type: 'movie' | 'tv', tmdbId: string): { label: string; url: string }[] {
  const ids = d.external_ids ?? {};
  const homepage = safeHttpUrl(d.homepage);
  return [
    homepage ? { label: 'Official site', url: homepage } : undefined,
    { label: 'TMDB', url: `https://www.themoviedb.org/${type}/${tmdbId}` },
    ids.imdb_id ? { label: 'IMDb', url: `https://www.imdb.com/title/${ids.imdb_id}/` } : undefined,
    ids.tvdb_id ? { label: 'TheTVDB', url: `https://www.thetvdb.com/dereferrer/${type === 'tv' ? 'series' : 'movie'}/${ids.tvdb_id}` } : undefined,
    { label: 'Trakt', url: `https://trakt.tv/search/tmdb/${tmdbId}?id_type=${type === 'tv' ? 'show' : 'movie'}` },
    type === 'movie' ? { label: 'Letterboxd', url: `https://letterboxd.com/tmdb/${tmdbId}` } : undefined,
  ].filter((l): l is { label: string; url: string } => Boolean(l));
}
