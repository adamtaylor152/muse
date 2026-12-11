// Complete offline stand-in server for the Muse 360 Tour Demo (port 4185).
// Serves:
//   - /v1/*                 Fake Muse Aggregator (TMDB, assembled title details, ratings, lists, popular, music, artwork, /v1/img)
//   - /plex/*               Fake Plex Media Server (6 unmatched films, live "Playing Now" session for Solaris Drift, collections, ratings)
//   - /plextv/*             Fake plex.tv (household friends, Plex Home profiles, AND photorealistic user profile avatars)
//   - /sab/api              Fake SABnzbd download client
//   - /qbt/api/v2/*         Fake qBittorrent download client
//   - /newznab/api          Fake Usenet indexer (Movies, TV, and Lossless Music)
//   - /torznab/api          Fake Torrent indexer (Movies, TV, and Lossless Music)
//
// 100% copyright-safe: every title, actor, artist, album, list, and search result comes strictly from catalog.ts.
// Usage: node scripts/tour-demo/fakes.ts   (port 4185; state in .tour-demo/fakes.json)

import { createHash } from 'node:crypto';
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import {
  ALBUMS, ARTISTS, MOVIES, PEOPLE, SHOWS, episodeTitle,
  type TourAlbum, type TourArtist, type TourMovie, type TourPerson, type TourShow,
} from './catalog.ts';

const HERE = import.meta.dirname;
const ROOT = resolve(HERE, '../../.tour-demo');
// Same media root as seed.ts, so download paths shown in the app are camera-safe.
const DOWNLOADS = join(resolve(process.env.TOUR_MEDIA_ROOT ?? '/Users/Shared/Media'), 'downloads');
const STATE = join(ROOT, 'fakes.json');
const ARTWORK_DIR = join(HERE, 'assets', 'artwork');
const GENERATED_DIR = join(HERE, 'assets', 'generated');
const AVATARS_DIR = join(HERE, 'assets', 'avatars');
const PORT = Number(process.env.TOUR_FAKES_PORT ?? 4185);
const GB = 1024 ** 3;

const AGG_HEADERS = { 'content-type': 'application/json', 'x-muse-aggregator': '1' };
const aggJson = (res: ServerResponse, v: unknown, code = 200) => res.writeHead(code, AGG_HEADERS).end(JSON.stringify(v));
const json = (res: ServerResponse, v: unknown, code = 200) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(v));

// ---------- Lookup maps ----------
const movieById = new Map(MOVIES.map((m) => [m.id, m]));
const showById = new Map(SHOWS.map((s) => [s.id, s]));
const personById = new Map(PEOPLE.map((p) => [p.id, p]));
const artistByMbid = new Map(ARTISTS.map((a) => [a.mbid.toLowerCase(), a]));
const albumByMbid = new Map(ALBUMS.map((a) => [a.mbid.toLowerCase(), a]));
const albumByRelease = new Map(ALBUMS.map((a) => [a.releaseMbid.toLowerCase(), a]));
const albumsByArtist = new Map<string, TourAlbum[]>();
for (const a of ALBUMS) {
  const k = a.artistMbid.toLowerCase();
  const list = albumsByArtist.get(k) ?? [];
  list.push(a);
  albumsByArtist.set(k, list);
}
const trackByMbid = new Map<string, { album: TourAlbum; track: TourAlbum['tracks'][number]; index: number }>();
for (const a of ALBUMS) {
  a.tracks.forEach((t, i) => trackByMbid.set(t.mbid.toLowerCase(), { album: a, track: t, index: i + 1 }));
}

// ---------- TMDB Genre IDs ----------
const MOVIE_GENRES: { id: number; name: string }[] = [
  { id: 28, name: 'Action' }, { id: 12, name: 'Adventure' }, { id: 16, name: 'Animation' },
  { id: 35, name: 'Comedy' }, { id: 80, name: 'Crime' }, { id: 99, name: 'Documentary' },
  { id: 18, name: 'Drama' }, { id: 10751, name: 'Family' }, { id: 14, name: 'Fantasy' },
  { id: 36, name: 'History' }, { id: 27, name: 'Horror' }, { id: 10402, name: 'Music' },
  { id: 9648, name: 'Mystery' }, { id: 10749, name: 'Romance' }, { id: 878, name: 'Science Fiction' },
  { id: 53, name: 'Thriller' }, { id: 10752, name: 'War' }, { id: 37, name: 'Western' },
];
const TV_GENRES: { id: number; name: string }[] = [
  { id: 10759, name: 'Action & Adventure' }, { id: 16, name: 'Animation' }, { id: 35, name: 'Comedy' },
  { id: 80, name: 'Crime' }, { id: 99, name: 'Documentary' }, { id: 18, name: 'Drama' },
  { id: 10751, name: 'Family' }, { id: 10762, name: 'Kids' }, { id: 9648, name: 'Mystery' },
  { id: 10765, name: 'Sci-Fi & Fantasy' }, { id: 53, name: 'Thriller' }, { id: 36, name: 'History' },
];

const MOVIE_GENRE_ID = new Map(MOVIE_GENRES.map((g) => [g.name.toLowerCase(), g.id]));
const TV_GENRE_ID = new Map(TV_GENRES.map((g) => [g.name.toLowerCase(), g.id]));
const movieGenreIds = (names: string[]) => names.map((n) => MOVIE_GENRE_ID.get(n.toLowerCase()) ?? 18);
const tvGenreIds = (names: string[]) => names.map((n) => {
  const low = n.toLowerCase();
  if (low === 'science fiction' || low === 'sci-fi' || low === 'fantasy') return 10765;
  if (low === 'action' || low === 'adventure') return 10759;
  return TV_GENRE_ID.get(low) ?? 18;
});

// ---------- Image Path Helpers ----------
const moviePosterPath = (id: number) => `/tour_movie_${id}.jpg`;
const tvPosterPath = (id: number) => `/tour_tv_${id}.jpg`;
const bgPath = (id: number) => `/tour_bg_${id}.jpg`;
const personPath = (id: number) => `/tour_person_${id}.jpg`;
const caaCover = (mbid: string) => `https://coverartarchive.org/release-group/${mbid}/front-500`;
const artistCover = (artistMbid: string) => {
  const first = albumsByArtist.get(artistMbid.toLowerCase())?.[0];
  return first ? caaCover(first.mbid) : null;
};

function resolveImageFile(u: string): string | null {
  try {
    const parsed = new URL(u);
    if (parsed.hostname === 'plex.tv') {
      const m = /^\/users\/tour-([a-z0-9-]+)\/avatar/i.exec(parsed.pathname);
      if (m) {
        const f = join(AVATARS_DIR, `avatar-${m[1]!.toLowerCase()}.jpg`);
        if (existsSync(f)) return f;
      }
      return null;
    }
    if (parsed.hostname === 'coverartarchive.org') {
      const rg = /\/release-group\/([0-9a-f-]{36})/i.exec(parsed.pathname);
      const rel = /\/release\/([0-9a-f-]{36})/i.exec(parsed.pathname);
      const alb = rg ? albumByMbid.get(rg[1]!.toLowerCase()) : rel ? albumByRelease.get(rel[1]!.toLowerCase()) : undefined;
      if (!alb) return null;
      if (alb.coverArt && existsSync(join(ARTWORK_DIR, alb.coverArt))) return join(ARTWORK_DIR, alb.coverArt);
      const canonical = join(ARTWORK_DIR, `album-${alb.mbid}.jpg`);
      if (existsSync(canonical)) return canonical;
      const gen = join(GENERATED_DIR, `album-${alb.mbid}.jpg`);
      return existsSync(gen) ? gen : null;
    }
    if (parsed.hostname === 'image.tmdb.org') {
      const file = parsed.pathname.split('/').pop() ?? '';
      let m = /^tour_movie_(\d+)\.jpg$/i.exec(file);
      if (m) {
        const mv = movieById.get(Number(m[1]));
        if (mv?.posterArt && existsSync(join(ARTWORK_DIR, mv.posterArt))) return join(ARTWORK_DIR, mv.posterArt);
        const canonical = join(ARTWORK_DIR, `movie-${m[1]}.jpg`);
        if (existsSync(canonical)) return canonical;
        const gen = join(GENERATED_DIR, `movie-${m[1]}.jpg`);
        return existsSync(gen) ? gen : null;
      }
      m = /^tour_tv_(\d+)\.jpg$/i.exec(file);
      if (m) {
        const sh = showById.get(Number(m[1]));
        if (sh?.posterArt && existsSync(join(ARTWORK_DIR, sh.posterArt))) return join(ARTWORK_DIR, sh.posterArt);
        const canonical = join(ARTWORK_DIR, `tv-${m[1]}.jpg`);
        if (existsSync(canonical)) return canonical;
        const gen = join(GENERATED_DIR, `tv-${m[1]}.jpg`);
        return existsSync(gen) ? gen : null;
      }
      m = /^tour_bg_(\d+)\.jpg$/i.exec(file);
      if (m) {
        const id = Number(m[1]);
        const item = movieById.get(id) ?? showById.get(id);
        if (item?.backdropArt && existsSync(join(ARTWORK_DIR, item.backdropArt))) return join(ARTWORK_DIR, item.backdropArt);
        const canonical = join(ARTWORK_DIR, `bg-${id}.jpg`);
        if (existsSync(canonical)) return canonical;
        const gen = join(GENERATED_DIR, `bg-${id}.jpg`);
        return existsSync(gen) ? gen : null;
      }
      m = /^tour_person_(\d+)\.jpg$/i.exec(file);
      if (m) {
        const canonical = join(ARTWORK_DIR, `person-${m[1]}.jpg`);
        if (existsSync(canonical)) return canonical;
        const gen = join(GENERATED_DIR, `person-${m[1]}.jpg`);
        return existsSync(gen) ? gen : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

// ---------- TMDB / Title Serializers ----------
const CHARACTER_ROLES = ['Lead Investigator', 'Commander', 'Archivist', 'Chief Engineer', 'Envoy', 'Sommelier', 'Navigator', 'Curator', 'Agent', 'Detective'];

function movieCard(m: TourMovie) {
  return {
    id: m.id,
    media_type: 'movie' as const,
    title: m.title,
    original_title: m.title,
    overview: m.overview,
    poster_path: moviePosterPath(m.id),
    backdrop_path: bgPath(m.id),
    release_date: m.releaseDate,
    vote_average: m.voteAverage,
    vote_count: Math.round(m.imdbVotes * 0.08),
    popularity: m.popularity,
    genre_ids: movieGenreIds(m.genres),
    adult: false,
    original_language: 'en',
  };
}

function showCard(s: TourShow) {
  return {
    id: s.id,
    media_type: 'tv' as const,
    name: s.title,
    original_name: s.title,
    overview: s.overview,
    poster_path: tvPosterPath(s.id),
    backdrop_path: bgPath(s.id),
    first_air_date: s.firstAirDate,
    vote_average: s.voteAverage,
    vote_count: Math.round(s.imdbVotes * 0.08),
    popularity: s.popularity,
    genre_ids: tvGenreIds(s.genres),
    original_language: 'en',
    origin_country: ['US'],
  };
}

function personCard(p: TourPerson) {
  const known = [
    ...MOVIES.filter((m) => m.directorId === p.id || m.castIds.includes(p.id)).slice(0, 2).map(movieCard),
    ...SHOWS.filter((s) => s.creatorId === p.id || s.castIds.includes(p.id)).slice(0, 2).map(showCard),
  ].slice(0, 3);
  return {
    id: p.id,
    media_type: 'person' as const,
    name: p.name,
    known_for_department: p.department,
    profile_path: personPath(p.id),
    popularity: 85,
    known_for: known,
  };
}

function relatedMovies(m: TourMovie) {
  const g0 = m.genres[0];
  return MOVIES
    .filter((x) => x.id !== m.id)
    .sort((a, b) => Number(b.genres.includes(g0 ?? '')) - Number(a.genres.includes(g0 ?? '')) || b.popularity - a.popularity)
    .slice(0, 12)
    .map(movieCard);
}

function relatedShows(s: TourShow) {
  const g0 = s.genres[0];
  return SHOWS
    .filter((x) => x.id !== s.id)
    .sort((a, b) => Number(b.genres.includes(g0 ?? '')) - Number(a.genres.includes(g0 ?? '')) || b.popularity - a.popularity)
    .slice(0, 12)
    .map(showCard);
}

function movieDetail(m: TourMovie, assembled = false) {
  const director = personById.get(m.directorId);
  const cast = m.castIds.map((pid, i) => {
    const p = personById.get(pid);
    return p ? {
      id: p.id, name: p.name, character: CHARACTER_ROLES[(m.id + i) % CHARACTER_ROLES.length],
      profile_path: personPath(p.id), known_for_department: p.department, order: i,
    } : null;
  }).filter(Boolean);
  const crew = director ? [{
    id: director.id, name: director.name, job: 'Director', department: 'Directing', profile_path: personPath(director.id),
  }] : [];
  const rec = relatedMovies(m);
  const base = {
    ...movieCard(m),
    tagline: m.tagline,
    runtime: m.runtime,
    status: m.libraryState === 'upcoming' ? 'Post Production' : 'Released',
    genres: m.genres.map((name) => ({ id: MOVIE_GENRE_ID.get(name.toLowerCase()) ?? 18, name })),
    spoken_languages: [{ iso_639_1: 'en', english_name: 'English', name: 'English' }],
    production_countries: [{ iso_3166_1: 'US', name: 'United States of America' }],
    production_companies: [{ id: 101, name: m.publicDomain ? 'Archival Film Restoration' : 'Meridian Pictures' }],
    imdb_id: m.imdbId,
    external_ids: { imdb_id: m.imdbId, wikidata_id: null },
    credits: { cast, crew },
    release_dates: {
      results: [{ iso_3166_1: 'US', release_dates: [{ certification: m.cert, release_date: `${m.releaseDate}T00:00:00.000Z`, type: 3 }] }],
    },
    recommendations: { page: 1, results: rec.slice(0, 8), total_pages: 1, total_results: 8 },
    similar: { page: 1, results: rec.slice(4, 12), total_pages: 1, total_results: 8 },
    videos: { results: [] },
    images: { backdrops: [{ file_path: bgPath(m.id), width: 1280, height: 720 }], posters: [{ file_path: moviePosterPath(m.id), width: 600, height: 900 }], logos: [] },
    'watch/providers': { results: {} },
    keywords: { keywords: m.genres.map((name, i) => ({ id: 500 + i, name: name.toLowerCase() })) },
  };
  if (!assembled) return base;
  return {
    ...base,
    muse: {
      ids: { tmdb: m.id, imdb: m.imdbId, tvdb: null, tvmaze: null, wikidata: null },
      scores: { imdb: m.imdb, imdbVotes: m.imdbVotes, rottenTomatoes: m.rottenTomatoes, metacritic: m.metacritic },
      scoreSources: { imdb: 'imdb', imdbVotes: 'imdb', rottenTomatoes: 'omdb', metacritic: 'omdb' },
      match: [{ source: 'tmdb', id: m.id, how: 'id' }, { source: 'imdb', id: m.imdbId, how: 'id' }, { source: 'omdb', id: m.imdbId, how: 'id' }],
      partial: false,
      redirectedFrom: null,
      deletedUpstream: false,
      assembledAt: new Date().toISOString(),
    },
  };
}

function seasonAirDate(s: TourShow, season: number, ep: number): string {
  // Keep latest episodes of Glass Harbor (910001) and The Last Sommelier (910003) airing around "now" for a vibrant Calendar!
  if ((s.id === 910001 || s.id === 910003) && season === s.seasons) {
    const today = new Date();
    // Episodes 1..(n-2) aired recently; last 2 episodes air +3 days and +10 days from today!
    const offsetDays = (ep - (s.epsPerSeason - 1)) * 7 + (s.id === 910001 ? 2 : 5);
    const d = new Date(today.getTime() + offsetDays * 86_400_000);
    return d.toISOString().slice(0, 10);
  }
  const base = new Date(`${s.firstAirDate}T00:00:00Z`).getTime();
  const ms = base + (season - 1) * 365 * 86_400_000 + (ep - 1) * 7 * 86_400_000;
  return new Date(Math.min(ms, Date.now() - 14 * 86_400_000)).toISOString().slice(0, 10);
}

function showSeasonDetail(s: TourShow, seasonNum: number) {
  const episodes = Array.from({ length: s.epsPerSeason }, (_, i) => {
    const ep = i + 1;
    const airDate = seasonAirDate(s, seasonNum, ep);
    return {
      id: s.id * 1000 + seasonNum * 100 + ep,
      episode_number: ep,
      season_number: seasonNum,
      name: episodeTitle(s.id, seasonNum, ep),
      overview: `Season ${seasonNum}, Episode ${ep} of ${s.title}. ${s.tagline}`,
      air_date: airDate,
      runtime: s.episodeRuntime,
      still_path: bgPath(s.id),
      vote_average: Number(Math.min(9.6, s.voteAverage + ((ep % 3) - 1) * 0.2).toFixed(1)),
      vote_count: 140 + ep * 19,
    };
  });
  return {
    id: s.id * 100 + seasonNum,
    season_number: seasonNum,
    name: `Season ${seasonNum}`,
    overview: s.overview,
    air_date: episodes[0]?.air_date ?? s.firstAirDate,
    poster_path: tvPosterPath(s.id),
    episodes,
  };
}

function showDetail(s: TourShow, assembled = false) {
  const creator = personById.get(s.creatorId);
  const cast = s.castIds.map((pid, i) => {
    const p = personById.get(pid);
    return p ? {
      id: p.id, name: p.name,
      roles: [{ character: CHARACTER_ROLES[(s.id + i) % CHARACTER_ROLES.length], episode_count: s.seasons * s.epsPerSeason }],
      character: CHARACTER_ROLES[(s.id + i) % CHARACTER_ROLES.length],
      profile_path: personPath(p.id), known_for_department: p.department, order: i,
      total_episode_count: s.seasons * s.epsPerSeason,
    } : null;
  }).filter(Boolean);
  const rec = relatedShows(s);
  const seasons = Array.from({ length: s.seasons }, (_, i) => ({
    id: s.id * 100 + (i + 1),
    season_number: i + 1,
    name: `Season ${i + 1}`,
    episode_count: s.epsPerSeason,
    air_date: seasonAirDate(s, i + 1, 1),
    poster_path: tvPosterPath(s.id),
    overview: s.overview,
  }));
  const base = {
    ...showCard(s),
    tagline: s.tagline,
    status: s.status,
    in_production: s.status !== 'Ended',
    number_of_seasons: s.seasons,
    number_of_episodes: s.seasons * s.epsPerSeason,
    episode_run_time: [s.episodeRuntime],
    networks: [{ id: 201, name: s.network }],
    created_by: creator ? [{ id: creator.id, name: creator.name, profile_path: personPath(creator.id) }] : [],
    genres: s.genres.map((name) => ({ id: tvGenreIds([name])[0] ?? 18, name })),
    spoken_languages: [{ iso_639_1: 'en', english_name: 'English', name: 'English' }],
    seasons,
    external_ids: { imdb_id: s.imdbId, tvdb_id: s.tvdbId, wikidata_id: null },
    aggregate_credits: { cast, crew: creator ? [{ id: creator.id, name: creator.name, jobs: [{ job: 'Creator', episode_count: s.seasons * s.epsPerSeason }], department: 'Directing', profile_path: personPath(creator.id) }] : [] },
    credits: { cast, crew: creator ? [{ id: creator.id, name: creator.name, job: 'Creator', department: 'Directing', profile_path: personPath(creator.id) }] : [] },
    content_ratings: { results: [{ iso_3166_1: 'US', rating: s.cert }] },
    recommendations: { page: 1, results: rec.slice(0, 8), total_pages: 1, total_results: 8 },
    similar: { page: 1, results: rec.slice(4, 12), total_pages: 1, total_results: 8 },
    videos: { results: [] },
    images: { backdrops: [{ file_path: bgPath(s.id), width: 1280, height: 720 }], posters: [{ file_path: tvPosterPath(s.id), width: 600, height: 900 }], logos: [] },
    'watch/providers': { results: {} },
    keywords: { results: s.genres.map((name, i) => ({ id: 600 + i, name: name.toLowerCase() })) },
  };
  if (!assembled) return base;
  return {
    ...base,
    muse: {
      ids: { tmdb: s.id, imdb: s.imdbId, tvdb: s.tvdbId, tvmaze: null, wikidata: null },
      scores: { imdb: s.imdb, imdbVotes: s.imdbVotes, rottenTomatoes: s.rottenTomatoes, metacritic: s.metacritic },
      scoreSources: { imdb: 'imdb', imdbVotes: 'imdb', rottenTomatoes: 'omdb', metacritic: 'omdb' },
      tvdb: { id: s.tvdbId, name: s.title, status: s.status, network: s.network, score: s.voteAverage },
      match: [{ source: 'tmdb', id: s.id, how: 'id' }, { source: 'tvdb', id: s.tvdbId, how: 'id' }, { source: 'imdb', id: s.imdbId, how: 'id' }],
      partial: false,
      redirectedFrom: null,
      deletedUpstream: false,
      assembledAt: new Date().toISOString(),
    },
  };
}

function personDetail(p: TourPerson) {
  const movieCast = MOVIES.filter((m) => m.castIds.includes(p.id)).map((m, i) => ({ ...movieCard(m), character: CHARACTER_ROLES[(m.id + i) % CHARACTER_ROLES.length] }));
  const tvCast = SHOWS.filter((s) => s.castIds.includes(p.id)).map((s, i) => ({ ...showCard(s), character: CHARACTER_ROLES[(s.id + i) % CHARACTER_ROLES.length], episode_count: s.seasons * s.epsPerSeason }));
  const movieCrew = MOVIES.filter((m) => m.directorId === p.id).map((m) => ({ ...movieCard(m), job: 'Director', department: 'Directing' }));
  const tvCrew = SHOWS.filter((s) => s.creatorId === p.id).map((s) => ({ ...showCard(s), job: 'Creator', department: 'Directing' }));
  return {
    id: p.id,
    name: p.name,
    biography: p.biography,
    birthday: p.birthday,
    deathday: null,
    place_of_birth: p.birthplace,
    known_for_department: p.department,
    profile_path: personPath(p.id),
    popularity: 88,
    combined_credits: { cast: [...movieCast, ...tvCast], crew: [...movieCrew, ...tvCrew] },
    movie_credits: { cast: movieCast, crew: movieCrew },
    tv_credits: { cast: tvCast, crew: tvCrew },
    external_ids: { imdb_id: `nm${p.id}` },
  };
}

// ---------- Curated Lists (Movies & TV + Music Charts) ----------
const BUILT_AT = new Date().toISOString();
const CURATED_LISTS = [
  {
    id: 'muse-top-movies',
    source: 'muse',
    title: 'Muse Top 50 Movies',
    description: 'Critically acclaimed sci-fi, neo-noir, prestige drama, and restored archival cinema curated for 4K home theaters.',
    owner: 'Muse Editorial',
    items: [...MOVIES].sort((a, b) => b.imdb - a.imdb || b.popularity - a.popularity).slice(0, 50).map(movieCard),
  },
  {
    id: 'muse-acclaimed-tv',
    source: 'muse',
    title: 'Critically Acclaimed Series',
    description: 'Binge-worthy drama, Nordic mystery, orbital sci-fi, and limited series with 90%+ critic scores.',
    owner: 'Muse Editorial',
    items: [...SHOWS].sort((a, b) => b.imdb - a.imdb || b.popularity - a.popularity).slice(0, 40).map(showCard),
  },
  {
    id: 'muse-scifi-essentials',
    source: 'muse',
    title: 'Sci-Fi & Cyberpunk Essentials',
    description: 'Deep-space expeditions, memory architecture, and atmospheric cyberpunk worlds.',
    owner: 'Muse Editorial',
    items: [
      ...MOVIES.filter((m) => m.genres.includes('Science Fiction') || m.mood === 'scifi').map(movieCard),
      ...SHOWS.filter((s) => s.genres.includes('Science Fiction') || s.mood === 'scifi').map(showCard),
    ],
  },
  {
    id: 'muse-nordic-noir',
    source: 'muse',
    title: 'Nordic Noir & Coastal Mysteries',
    description: 'Rain-soaked harbors, maritime secrets, and slow-burn investigative thrillers.',
    owner: 'Muse Editorial',
    items: [
      ...SHOWS.filter((s) => s.mood === 'mystery' || s.mood === 'noir' || s.genres.includes('Mystery')).map(showCard),
      ...MOVIES.filter((m) => m.mood === 'mystery' || m.mood === 'noir' || m.genres.includes('Mystery')).map(movieCard),
    ],
  },
  {
    id: 'muse-archival-classics',
    source: 'muse',
    title: '4K Archival & Public Domain Classics',
    description: 'Verified public-domain cinema restored in high-bitrate archival editions.',
    owner: 'Muse Editorial',
    items: MOVIES.filter((m) => m.publicDomain || m.mood === 'classic').map(movieCard),
  },
  {
    id: 'muse-family-picks',
    source: 'muse',
    title: 'Family & Animated Night',
    description: 'Hand-painted animation, heartwarming adventures, and all-ages favorites for the living room.',
    owner: 'Muse Editorial',
    items: [
      ...MOVIES.filter((m) => m.cert === 'G' || m.cert === 'PG' || m.genres.includes('Animation')).map(movieCard),
      ...SHOWS.filter((s) => s.cert === 'TV-Y7' || s.cert === 'TV-PG' || s.genres.includes('Animation')).map(showCard),
    ],
  },
].map((l) => ({ ...l, count: l.items.length, builtAt: BUILT_AT, url: null }));

const MUSIC_LISTS = [
  {
    id: 'music-trending-albums',
    source: 'listenbrainz' as const,
    title: 'Trending albums this week',
    description: 'Most listened lossless albums across the Tour Demo catalog this week.',
    items: ALBUMS.slice(0, 30).map((a, i) => ({
      rank: i + 1, kind: 'album' as const, mbid: a.mbid, title: a.title, artistName: a.artistName,
      artistMbid: a.artistMbid, year: a.year, releaseDate: a.releaseDate, primaryType: a.primaryType,
      coverUrl: caaCover(a.mbid), listenCount: 48000 - i * 1100,
    })),
  },
  {
    id: 'music-fresh-releases',
    source: 'listenbrainz' as const,
    title: 'Fresh & upcoming albums',
    description: 'New 2025–2026 studio releases available in 24-bit FLAC and ALAC.',
    items: ALBUMS.filter((a) => a.year >= 2025).slice(0, 30).map((a, i) => ({
      rank: i + 1, kind: 'album' as const, mbid: a.mbid, title: a.title, artistName: a.artistName,
      artistMbid: a.artistMbid, year: a.year, releaseDate: a.releaseDate, primaryType: a.primaryType,
      coverUrl: caaCover(a.mbid), listenCount: 22000 - i * 450,
    })),
  },
  {
    id: 'music-trending-artists',
    source: 'listenbrainz' as const,
    title: 'Trending artists this week',
    description: 'Most played artists in lossless hi-res across the household.',
    items: ARTISTS.slice(0, 24).map((a, i) => ({
      rank: i + 1, kind: 'artist' as const, mbid: a.mbid, title: a.name,
      coverUrl: artistCover(a.mbid), listenCount: 95000 - i * 2800,
    })),
  },
  {
    id: 'music-top-albums-month',
    source: 'listenbrainz' as const,
    title: 'Top albums this month',
    description: 'Essential studio albums spanning ambient, modern jazz, indie folk, and post-rock.',
    items: [...ALBUMS].reverse().slice(0, 30).map((a, i) => ({
      rank: i + 1, kind: 'album' as const, mbid: a.mbid, title: a.title, artistName: a.artistName,
      artistMbid: a.artistMbid, year: a.year, releaseDate: a.releaseDate, primaryType: a.primaryType,
      coverUrl: caaCover(a.mbid), listenCount: 82000 - i * 1900,
    })),
  },
  {
    id: 'music-top-albums-all',
    source: 'listenbrainz' as const,
    title: 'All-time most listened albums',
    description: 'Reference-grade audiophile recordings across every genre.',
    items: ALBUMS.filter((a) => a.format === 'flac24' || a.format === 'alac').slice(0, 35).map((a, i) => ({
      rank: i + 1, kind: 'album' as const, mbid: a.mbid, title: a.title, artistName: a.artistName,
      artistMbid: a.artistMbid, year: a.year, releaseDate: a.releaseDate, primaryType: a.primaryType,
      coverUrl: caaCover(a.mbid), listenCount: 240000 - i * 4200,
    })),
  },
].map((l) => ({ ...l, count: l.items.length, builtAt: BUILT_AT, url: null, owner: null }));

// ---------- Pagination helper ----------
function paginate<T>(items: T[], pageParam: string | null, perPage = 20) {
  const page = Math.max(1, Number(pageParam ?? 1) || 1);
  const start = (page - 1) * perPage;
  return {
    page,
    results: items.slice(start, start + perPage),
    total_pages: Math.max(1, Math.ceil(items.length / perPage)),
    total_results: items.length,
  };
}

// ---------- TMDB Router (/v1/tmdb/*) ----------
function handleTmdb(subpath: string, qs: URLSearchParams, res: ServerResponse) {
  const clean = subpath.replace(/^\/+/, '');
  const page = qs.get('page');

  if (clean === 'genre/movie/list') return aggJson(res, { genres: MOVIE_GENRES });
  if (clean === 'genre/tv/list') return aggJson(res, { genres: TV_GENRES });

  // Trending
  if (clean.startsWith('trending/all/')) {
    const mixed = [];
    const max = Math.max(MOVIES.length, SHOWS.length);
    for (let i = 0; i < max; i++) {
      if (MOVIES[i]) mixed.push(movieCard(MOVIES[i]!));
      if (SHOWS[i]) mixed.push(showCard(SHOWS[i]!));
    }
    return aggJson(res, paginate(mixed, page));
  }
  if (clean.startsWith('trending/movie/')) return aggJson(res, paginate([...MOVIES].sort((a, b) => b.popularity - a.popularity).map(movieCard), page));
  if (clean.startsWith('trending/tv/')) return aggJson(res, paginate([...SHOWS].sort((a, b) => b.popularity - a.popularity).map(showCard), page));
  if (clean.startsWith('trending/person/')) return aggJson(res, paginate(PEOPLE.map(personCard), page));

  // Movie lists
  if (clean === 'movie/popular') return aggJson(res, paginate([...MOVIES].sort((a, b) => b.popularity - a.popularity).map(movieCard), page));
  if (clean === 'movie/top_rated') return aggJson(res, paginate([...MOVIES].sort((a, b) => b.voteAverage - a.voteAverage).map(movieCard), page));
  if (clean === 'movie/now_playing') return aggJson(res, paginate(MOVIES.filter((m) => m.year >= 2025).map(movieCard), page));
  if (clean === 'movie/upcoming') {
    const upcoming = MOVIES.filter((m) => m.libraryState === 'upcoming' || m.year >= 2026);
    return aggJson(res, paginate((upcoming.length ? upcoming : MOVIES.slice(0, 12)).map(movieCard), page));
  }

  // TV lists
  if (clean === 'tv/popular') return aggJson(res, paginate([...SHOWS].sort((a, b) => b.popularity - a.popularity).map(showCard), page));
  if (clean === 'tv/top_rated') return aggJson(res, paginate([...SHOWS].sort((a, b) => b.voteAverage - a.voteAverage).map(showCard), page));
  if (clean === 'tv/on_the_air' || clean === 'tv/airing_today') return aggJson(res, paginate(SHOWS.filter((s) => s.status === 'Returning Series').map(showCard), page));

  // Discover
  if (clean === 'discover/movie') {
    let list = [...MOVIES];
    const genreQ = qs.get('with_genres');
    if (genreQ) {
      const want = genreQ.split(/[,|]/).map(Number).filter(Boolean);
      list = list.filter((m) => want.some((gid) => movieGenreIds(m.genres).includes(gid)));
    }
    const certLte = qs.get('certification.lte');
    if (certLte) {
      const order = ['G', 'PG', 'PG-13', 'R'];
      const maxI = order.indexOf(certLte);
      if (maxI >= 0) list = list.filter((m) => order.indexOf(m.cert) <= maxI);
    }
    const minVote = Number(qs.get('vote_average.gte') ?? 0);
    if (minVote > 0) list = list.filter((m) => m.voteAverage >= minVote);
    const year = Number(qs.get('primary_release_year') ?? 0);
    if (year > 0) list = list.filter((m) => m.year === year);
    const sortBy = qs.get('sort_by') ?? 'popularity.desc';
    if (sortBy.startsWith('vote_average')) list.sort((a, b) => b.voteAverage - a.voteAverage);
    else if (sortBy.startsWith('primary_release_date')) list.sort((a, b) => b.releaseDate.localeCompare(a.releaseDate));
    else list.sort((a, b) => b.popularity - a.popularity);
    return aggJson(res, paginate(list.map(movieCard), page));
  }

  if (clean === 'discover/tv') {
    let list = [...SHOWS];
    const genreQ = qs.get('with_genres');
    if (genreQ) {
      const want = genreQ.split(/[,|]/).map(Number).filter(Boolean);
      list = list.filter((s) => want.some((gid) => tvGenreIds(s.genres).includes(gid)));
    }
    const certLte = qs.get('certification.lte');
    if (certLte) {
      const order = ['TV-Y7', 'TV-PG', 'TV-14', 'TV-MA'];
      const maxI = order.indexOf(certLte);
      if (maxI >= 0) list = list.filter((s) => order.indexOf(s.cert) <= maxI);
    }
    const minVote = Number(qs.get('vote_average.gte') ?? 0);
    if (minVote > 0) list = list.filter((s) => s.voteAverage >= minVote);
    const sortBy = qs.get('sort_by') ?? 'popularity.desc';
    if (sortBy.startsWith('vote_average')) list.sort((a, b) => b.voteAverage - a.voteAverage);
    else if (sortBy.startsWith('first_air_date')) list.sort((a, b) => b.firstAirDate.localeCompare(a.firstAirDate));
    else list.sort((a, b) => b.popularity - a.popularity);
    return aggJson(res, paginate(list.map(showCard), page));
  }

  // Search
  if (clean.startsWith('search/')) {
    const q = (qs.get('query') ?? '').trim().toLowerCase();
    const matchStr = (s: string) => s.toLowerCase().includes(q);
    if (clean === 'search/movie') {
      const list = q ? MOVIES.filter((m) => matchStr(m.title) || matchStr(m.overview) || m.genres.some(matchStr)) : [];
      return aggJson(res, paginate(list.map(movieCard), page));
    }
    if (clean === 'search/tv') {
      const list = q ? SHOWS.filter((s) => matchStr(s.title) || matchStr(s.overview) || s.genres.some(matchStr)) : [];
      return aggJson(res, paginate(list.map(showCard), page));
    }
    if (clean === 'search/person') {
      const list = q ? PEOPLE.filter((p) => matchStr(p.name)) : [];
      return aggJson(res, paginate(list.map(personCard), page));
    }
    // search/multi
    const hits = q ? [
      ...MOVIES.filter((m) => matchStr(m.title) || m.genres.some(matchStr)).map(movieCard),
      ...SHOWS.filter((s) => matchStr(s.title) || s.genres.some(matchStr)).map(showCard),
      ...PEOPLE.filter((p) => matchStr(p.name)).map(personCard),
    ] : [];
    return aggJson(res, paginate(hits, page));
  }

  // Season detail: tv/:id/season/:num
  let m = /^tv\/(\d+)\/season\/(\d+)$/.exec(clean);
  if (m) {
    const sh = showById.get(Number(m[1]));
    if (!sh) return aggJson(res, { status_message: 'Not found' }, 404);
    return aggJson(res, showSeasonDetail(sh, Number(m[2])));
  }

  // Movie detail: movie/:id
  m = /^movie\/(\d+)$/.exec(clean);
  if (m) {
    const mv = movieById.get(Number(m[1]));
    if (!mv) return aggJson(res, { status_message: 'Not found' }, 404);
    return aggJson(res, movieDetail(mv, false));
  }

  // Movie recommendations / similar
  m = /^movie\/(\d+)\/(recommendations|similar)$/.exec(clean);
  if (m) {
    const mv = movieById.get(Number(m[1]));
    return aggJson(res, paginate(mv ? relatedMovies(mv) : [], page));
  }

  // TV detail: tv/:id
  m = /^tv\/(\d+)$/.exec(clean);
  if (m) {
    const sh = showById.get(Number(m[1]));
    if (!sh) return aggJson(res, { status_message: 'Not found' }, 404);
    return aggJson(res, showDetail(sh, false));
  }

  // TV recommendations / similar
  m = /^tv\/(\d+)\/(recommendations|similar)$/.exec(clean);
  if (m) {
    const sh = showById.get(Number(m[1]));
    return aggJson(res, paginate(sh ? relatedShows(sh) : [], page));
  }

  // Person detail: person/:id
  m = /^person\/(\d+)$/.exec(clean);
  if (m) {
    const p = personById.get(Number(m[1]));
    if (!p) return aggJson(res, { status_message: 'Not found' }, 404);
    return aggJson(res, personDetail(p));
  }

  // Find by IMDb ID: find/:externalId
  m = /^find\/(tt\d+)$/.exec(clean);
  if (m) {
    const mv = MOVIES.find((x) => x.imdbId === m![1]);
    const sh = SHOWS.find((x) => x.imdbId === m![1]);
    return aggJson(res, { movie_results: mv ? [movieCard(mv)] : [], tv_results: sh ? [showCard(sh)] : [] });
  }

  return aggJson(res, { page: 1, results: [], total_pages: 1, total_results: 0 });
}

// ---------- Music Aggregator + MusicBrainz v2 Router (/v1/music/*) ----------
function similarArtistsFor(a: TourArtist) {
  const g0 = a.genres[0];
  return ARTISTS
    .filter((x) => x.mbid !== a.mbid)
    .sort((x, y) => Number(y.genres.includes(g0 ?? '')) - Number(x.genres.includes(g0 ?? '')))
    .slice(0, 8)
    .map((x) => ({ mbid: x.mbid, title: x.name, coverUrl: artistCover(x.mbid) }));
}

function handleMusic(subpath: string, method: string, body: string, qs: URLSearchParams, res: ServerResponse) {
  const clean = subpath.replace(/^\/+/, '');

  if (clean === 'discover') {
    return aggJson(res, {
      trendingAlbums: ALBUMS.slice(0, 24).map((a, i) => ({
        mbid: a.mbid, title: a.title, artistName: a.artistName, artistMbid: a.artistMbid,
        coverUrl: caaCover(a.mbid), listenCount: 44000 - i * 1200,
      })),
      trendingArtists: ARTISTS.slice(0, 18).map((a, i) => ({
        mbid: a.mbid, title: a.name, coverUrl: artistCover(a.mbid), listenCount: 92000 - i * 3100,
      })),
      freshReleases: ALBUMS.filter((a) => a.year >= 2025).slice(0, 20).map((a) => ({
        mbid: a.mbid, title: a.title, artistName: a.artistName, artistMbid: a.artistMbid,
        releaseDate: a.releaseDate, year: a.year, primaryType: a.primaryType, coverUrl: caaCover(a.mbid),
      })),
    });
  }

  if (clean === 'lists') {
    return aggJson(res, { lists: MUSIC_LISTS });
  }
  let m = /^lists\/([a-z0-9-]+)$/i.exec(clean);
  if (m) {
    const found = MUSIC_LISTS.find((l) => l.id === m![1]);
    return found ? aggJson(res, found) : aggJson(res, { error: 'Not found' }, 404);
  }

  if (clean === 'artist-art' && method === 'POST') {
    const { mbids = [] } = body ? JSON.parse(body) as { mbids?: string[] } : {};
    const art: Record<string, string | null> = {};
    for (const id of mbids) art[id.toLowerCase()] = artistCover(id);
    return aggJson(res, { art });
  }

  if (clean === 'batch' && method === 'POST') {
    const { items = [] } = body ? JSON.parse(body) as { items?: { kind: string; mbid: string }[] } : {};
    const out: Record<string, unknown> = {};
    for (const it of items) {
      const k = `${it.kind}:${it.mbid.toLowerCase()}`;
      if (it.kind === 'album') {
        const a = albumByMbid.get(it.mbid.toLowerCase());
        if (a) out[k] = { title: a.title, artistName: a.artistName, coverUrl: caaCover(a.mbid) };
      } else if (it.kind === 'artist') {
        const a = artistByMbid.get(it.mbid.toLowerCase());
        if (a) out[k] = { name: a.name, image: artistCover(a.mbid) };
      }
    }
    return aggJson(res, { items: out });
  }

  m = /^genre\/(.+)$/.exec(clean);
  if (m) {
    const g = decodeURIComponent(m[1]!).toLowerCase();
    const matchGenre = (gs: string[]) => gs.some((x) => x.toLowerCase().includes(g) || g.includes(x.toLowerCase()));
    const matchedArtists = ARTISTS.filter((a) => matchGenre(a.genres));
    const matchedAlbums = ALBUMS.filter((a) => matchGenre(a.genres));
    return aggJson(res, {
      genre: decodeURIComponent(m[1]!),
      artists: (matchedArtists.length ? matchedArtists : ARTISTS.slice(0, 8)).map((a) => ({ mbid: a.mbid, title: a.name, year: Number(a.begin), coverUrl: artistCover(a.mbid) })),
      albums: (matchedAlbums.length ? matchedAlbums : ALBUMS.slice(0, 16)).map((a) => ({ mbid: a.mbid, title: a.title, artistName: a.artistName, artistMbid: a.artistMbid, year: a.year, primaryType: a.primaryType, coverUrl: caaCover(a.mbid) })),
    });
  }

  m = /^decades\/(\d{4})s?$/i.exec(clean);
  if (m) {
    const startYear = Number(m[1]);
    const endYear = startYear + 9;
    const matched = ALBUMS.filter((a) => a.year >= startYear && a.year <= endYear);
    return aggJson(res, {
      decade: `${startYear}s`, startYear, endYear,
      albums: (matched.length ? matched : ALBUMS.slice(0, 16)).map((a) => ({
        mbid: a.mbid, title: a.title, artistName: a.artistName, artistMbid: a.artistMbid,
        year: a.year, primaryType: a.primaryType, coverUrl: caaCover(a.mbid),
      })),
    });
  }

  if (clean === 'artist/events') {
    const mbid = (qs.get('mbid') ?? '').toLowerCase();
    return aggJson(res, { artistMbid: mbid, upcomingCount: 0, upcoming: [], past: [] });
  }

  // Assembled artist record
  m = /^artist\/([0-9a-f-]{36})$/i.exec(clean);
  if (m) {
    const a = artistByMbid.get(m[1]!.toLowerCase());
    if (!a) return aggJson(res, { error: 'Not found' }, 404);
    const rgs = albumsByArtist.get(a.mbid.toLowerCase()) ?? [];
    const topTracks = rgs.flatMap((alb) => alb.tracks.slice(0, 3).map((t, idx) => ({
      mbid: t.mbid, title: t.title, artistName: a.name, artistMbid: a.mbid,
      albumTitle: alb.title, albumMbid: alb.mbid, lengthMs: t.lengthMs,
      listenCount: 28000 - idx * 3400, coverUrl: caaCover(alb.mbid),
    }))).slice(0, 10);
    return aggJson(res, {
      mbid: a.mbid, name: a.name, sortName: a.name, type: a.type, country: a.country, area: a.area,
      disambiguation: '', begin: a.begin, end: null, genres: a.genres, rating: a.rating, ratingVotes: 420,
      overview: a.bio, image: artistCover(a.mbid), backdrop: artistCover(a.mbid), relations: [],
      releaseGroups: rgs.map((g) => ({ mbid: g.mbid, title: g.title, primaryType: g.primaryType, secondaryTypes: [], firstReleaseDate: g.releaseDate })),
      topTracks,
      similar: similarArtistsFor(a),
    });
  }

  // Assembled album record
  m = /^album\/([0-9a-f-]{36})$/i.exec(clean);
  if (m) {
    const alb = albumByMbid.get(m[1]!.toLowerCase());
    if (!alb) return aggJson(res, { error: 'Not found' }, 404);
    const art = artistByMbid.get(alb.artistMbid.toLowerCase());
    return aggJson(res, {
      mbid: alb.mbid, title: alb.title, artistName: alb.artistName, artistMbid: alb.artistMbid,
      primaryType: alb.primaryType, secondaryTypes: [], firstReleaseDate: alb.releaseDate,
      disambiguation: '', genres: alb.genres, rating: art?.rating ?? 8.8, ratingVotes: 310,
      overview: alb.overview, coverUrl: caaCover(alb.mbid), relations: [],
      edition: { mbid: alb.releaseMbid, title: alb.title, date: alb.releaseDate, country: art?.country ?? 'US', format: 'Digital Media' },
      tracks: alb.tracks.map((t, i) => ({ disc: 1, number: String(i + 1), position: i + 1, title: t.title, lengthMs: t.lengthMs, recordingMbid: t.mbid })),
      similar: art ? similarArtistsFor(art) : [],
    });
  }

  // Assembled track record
  m = /^track\/([0-9a-f-]{36})$/i.exec(clean);
  if (m) {
    const hit = trackByMbid.get(m[1]!.toLowerCase());
    if (!hit) return aggJson(res, { error: 'Not found' }, 404);
    return aggJson(res, {
      mbid: hit.track.mbid, title: hit.track.title, lengthMs: hit.track.lengthMs,
      artistName: hit.album.artistName, artistMbid: hit.album.artistMbid,
      albumTitle: hit.album.title, albumMbid: hit.album.mbid,
      coverUrl: caaCover(hit.album.mbid), genres: hit.album.genres,
    });
  }

  // MusicBrainz v2 emulation (/v1/music/mb/... or /v1/music/mb/2/...) so search, addArtist, addAlbum, syncAlbumTracks work 100% offline!
  if (clean.startsWith('mb/')) {
    const mbPath = clean.replace(/^mb\/(?:2\/)?/, '');
    const rawQ = (qs.get('query') ?? '').toLowerCase();
    // Clean MusicBrainz Lucene query syntax (e.g. 'artist:"velvet"' or 'tag:"ambient"')
    const q = rawQ.replace(/\b(?:artist|releasegroup|recording|tag|arid|rgid):/g, '').replace(/["()]/g, '').trim();

    if (mbPath === 'artist') {
      const list = q ? ARTISTS.filter((a) => a.name.toLowerCase().includes(q) || a.genres.some((g) => g.toLowerCase().includes(q))) : ARTISTS.slice(0, 20);
      return aggJson(res, {
        artists: list.map((a) => ({
          id: a.mbid, name: a.name, 'sort-name': a.name, type: a.type, country: a.country,
          area: { name: a.area }, 'life-span': { begin: a.begin, end: null, ended: false },
          genres: a.genres.map((name) => ({ name, count: 10 })), tags: a.genres.map((name) => ({ name, count: 10 })),
          rating: { value: a.rating / 2, 'votes-count': 250 }, score: 100,
        })),
      });
    }
    m = /^artist\/([0-9a-f-]{36})$/i.exec(mbPath);
    if (m) {
      const a = artistByMbid.get(m[1]!.toLowerCase());
      if (!a) return aggJson(res, { error: 'Not found' }, 404);
      return aggJson(res, {
        id: a.mbid, name: a.name, 'sort-name': a.name, type: a.type, country: a.country,
        area: { name: a.area }, 'life-span': { begin: a.begin, end: null, ended: false },
        genres: a.genres.map((name) => ({ name, count: 10 })), tags: a.genres.map((name) => ({ name, count: 10 })),
        rating: { value: a.rating / 2, 'votes-count': 250 }, relations: [],
      });
    }
    if (mbPath === 'release-group') {
      const artistId = qs.get('artist')?.toLowerCase();
      let list = artistId ? (albumsByArtist.get(artistId) ?? []) : ALBUMS;
      if (q && !artistId) list = list.filter((a) => a.title.toLowerCase().includes(q) || a.artistName.toLowerCase().includes(q) || a.genres.some((g) => g.toLowerCase().includes(q)));
      return aggJson(res, {
        'release-group-count': list.length,
        'release-groups': list.map((a) => ({
          id: a.mbid, title: a.title, 'primary-type': a.primaryType, 'secondary-types': [],
          'first-release-date': a.releaseDate, disambiguation: '',
          'artist-credit': [{ name: a.artistName, artist: { id: a.artistMbid, name: a.artistName } }],
          genres: a.genres.map((name) => ({ name, count: 8 })),
        })),
      });
    }
    m = /^release-group\/([0-9a-f-]{36})$/i.exec(mbPath);
    if (m) {
      const a = albumByMbid.get(m[1]!.toLowerCase());
      if (!a) return aggJson(res, { error: 'Not found' }, 404);
      return aggJson(res, {
        id: a.mbid, title: a.title, 'primary-type': a.primaryType, 'secondary-types': [],
        'first-release-date': a.releaseDate, disambiguation: '',
        'artist-credit': [{ name: a.artistName, artist: { id: a.artistMbid, name: a.artistName } }],
        genres: a.genres.map((name) => ({ name, count: 8 })), relations: [],
        releases: [{ id: a.releaseMbid, title: a.title, status: 'Official', date: a.releaseDate, country: 'US' }],
      });
    }
    if (mbPath === 'release') {
      const rgId = qs.get('release-group')?.toLowerCase();
      const a = rgId ? albumByMbid.get(rgId) : undefined;
      return aggJson(res, {
        'release-count': a ? 1 : 0,
        releases: a ? [{
          id: a.releaseMbid, title: a.title, status: 'Official', date: a.releaseDate, country: 'US',
          media: [{
            position: 1, format: 'Digital Media', 'track-count': a.tracks.length,
            tracks: a.tracks.map((t, i) => ({
              id: t.mbid, number: String(i + 1), position: i + 1, title: t.title, length: t.lengthMs,
              recording: { id: t.mbid, title: t.title, length: t.lengthMs },
            })),
          }],
        }] : [],
      });
    }
    m = /^release\/([0-9a-f-]{36})$/i.exec(mbPath);
    if (m) {
      const a = albumByRelease.get(m[1]!.toLowerCase());
      if (!a) return aggJson(res, { error: 'Not found' }, 404);
      return aggJson(res, {
        id: a.releaseMbid, title: a.title, status: 'Official', date: a.releaseDate, country: 'US',
        media: [{
          position: 1, format: 'Digital Media', 'track-count': a.tracks.length,
          tracks: a.tracks.map((t, i) => ({
            id: t.mbid, number: String(i + 1), position: i + 1, title: t.title, length: t.lengthMs,
            recording: { id: t.mbid, title: t.title, length: t.lengthMs },
          })),
        }],
      });
    }
    if (mbPath === 'recording') {
      const hits: unknown[] = [];
      for (const a of ALBUMS) {
        for (const t of a.tracks) {
          if (!q || t.title.toLowerCase().includes(q) || a.artistName.toLowerCase().includes(q)) {
            hits.push({
              id: t.mbid, title: t.title, length: t.lengthMs,
              'artist-credit': [{ name: a.artistName, artist: { id: a.artistMbid, name: a.artistName } }],
              releases: [{ id: a.releaseMbid, title: a.title, date: a.releaseDate, 'release-group': { id: a.mbid, 'primary-type': a.primaryType } }],
            });
            if (hits.length >= 25) break;
          }
        }
        if (hits.length >= 25) break;
      }
      return aggJson(res, { recordings: hits });
    }
    return aggJson(res, {});
  }

  // ListenBrainz / Labs / LRCLIB / Wiki / Preview graceful offline responses
  if (clean.startsWith('lb/')) return aggJson(res, { payload: { release_groups: [], artists: [], releases: [] } });
  if (clean.startsWith('lb-labs/')) return aggJson(res, []);
  if (clean.startsWith('lrclib/')) return aggJson(res, { plainLyrics: null, syncedLyrics: null }, 404);
  if (clean.startsWith('preview')) return aggJson(res, { resultCount: 0, results: [] });
  return aggJson(res, {});
}

// ---------- Indexer Releases (Newznab & Torznab — Movies, TV, Music) ----------
type Variant = { tags: string; group: string; gb: [number, number]; movieOnly?: boolean; tvOnly?: boolean; musicOnly?: boolean; cat?: number };
const VARIANTS: Variant[] = [
  { tags: '2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.7.1.Atmos', group: 'MERIDIAN', gb: [55, 75], movieOnly: true },
  { tags: '2160p.BluRay.x265.10bit.HDR10.DTS-HD.MA.5.1', group: 'KESTREL', gb: [18, 28] },
  { tags: '2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265', group: 'LUMEN', gb: [12, 20] },
  { tags: '1080p.BluRay.REMUX.AVC.DTS-HD.MA.5.1', group: 'MERIDIAN', gb: [24, 34], movieOnly: true },
  { tags: '1080p.BluRay.x264.DTS-HD.MA.5.1', group: 'NORTHWIND', gb: [10, 15] },
  { tags: '1080p.WEB-DL.DDP5.1.Atmos.H.264', group: 'QUILL', gb: [5, 8] },
  { tags: '1080p.WEBRip.x265.10bit.AAC5.1', group: 'PIXELFOX', gb: [1.8, 3.2] },
  { tags: '720p.BluRay.x264.DTS', group: 'NORTHWIND', gb: [4, 6.5] },
  { tags: '720p.WEB-DL.DD5.1.H.264', group: 'QUILL', gb: [1.6, 2.8] },
  { tags: 'FLAC.24bit-96kHz.WEB', group: 'HIRES', gb: [0.85, 1.4], musicOnly: true, cat: 3040 },
  { tags: 'FLAC.16bit-44.1kHz.CD', group: 'LOSSLESS', gb: [0.35, 0.55], musicOnly: true, cat: 3040 },
  { tags: 'ALAC.24bit-48kHz.WEB', group: 'STUDIO', gb: [0.65, 1.0], musicOnly: true, cat: 3040 },
];

function rng(seed: string) {
  let h = createHash('sha1').update(seed).digest().readUInt32LE(0) || 1;
  return () => ((h = (h ^ (h << 13)) >>> 0, h = (h ^ (h >>> 17)) >>> 0, h = (h ^ (h << 5)) >>> 0) / 0xffffffff);
}
const dotted = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '').replace(/[^A-Za-z0-9]+/g, '.').replace(/^\.|\.$/g, '');
const pad = (n: number) => String(n).padStart(2, '0');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

type Item = { title: string; size: number; date: Date; cat: number; seeders: number; peers: number; grabs: number; free: boolean };

function releases(q: string, season?: number, ep?: number, kind?: 'movie' | 'tv' | 'music'): Item[] {
  if (!q.trim()) return [];
  const music = kind === 'music';
  const tv = !music && (kind === 'tv' || season !== undefined || /\bS\d{1,2}(E\d{1,3})?\b/i.test(q));
  const r = rng(`${q}|${season}|${ep}|${kind}`);
  const name = dotted(q);
  const suffix = season === undefined ? '' : ep === undefined ? `.S${pad(season)}` : `.S${pad(season)}E${pad(ep)}`;
  const pool = music
    ? VARIANTS.filter((v) => v.musicOnly)
    : VARIANTS.filter((v) => !v.musicOnly && !(tv ? v.movieOnly : v.tvOnly));
  return pool.map((v) => {
    const pack = season !== undefined && ep === undefined;
    const size = (v.gb[0] + r() * (v.gb[1] - v.gb[0])) * GB * (music ? 1 : pack ? 8 : tv ? 0.35 : 1);
    const seeders = Math.round(80 + r() ** 2 * 820);
    return {
      title: `${name}${suffix}.${v.tags}-${v.group}`,
      size: Math.round(size),
      date: new Date(Date.now() - r() * (tv ? 90 : 400) * 86_400_000),
      cat: v.cat ?? (tv ? (v.tags.startsWith('2160p') ? 5045 : 5040) : (v.tags.startsWith('2160p') ? 2045 : 2040)),
      seeders, peers: seeders + Math.round(r() * 45), grabs: Math.round(120 + r() * 3500), free: r() > 0.7,
    };
  });
}

function caps() {
  return `<?xml version="1.0" encoding="UTF-8"?><caps><server title="Tour Demo Indexer"/><limits max="100" default="100"/>
<searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/><movie-search available="yes" supportedParams="q"/><music-search available="yes" supportedParams="q,artist,album"/></searching>
<categories><category id="2000" name="Movies"><subcat id="2040" name="HD"/><subcat id="2045" name="UHD"/></category>
<category id="3000" name="Audio"><subcat id="3040" name="Lossless"/></category>
<category id="5000" name="TV"><subcat id="5040" name="HD"/><subcat id="5045" name="UHD"/></category></categories></caps>`;
}

function feed(items: Item[], torrent: boolean) {
  const ns = torrent ? 'torznab' : 'newznab';
  const body = items.map((i) => {
    const hash = createHash('sha1').update(i.title).digest('hex');
    const url = torrent ? `magnet:?xt=urn:btih:${hash}&amp;dn=${encodeURIComponent(i.title)}` : `http://127.0.0.1:${PORT}/nzb/${Buffer.from(i.title).toString('base64url')}.nzb`;
    const attrs: [string, string | number][] = [['category', i.cat], ['size', i.size], ...(torrent
      ? [['seeders', i.seeders], ['peers', i.peers], ['infohash', hash], ['downloadvolumefactor', i.free ? 0 : 1], ['uploadvolumefactor', 1]] as [string, number | string][]
      : [['grabs', i.grabs]] as [string, number][])];
    return `<item><title>${esc(i.title)}</title><guid isPermaLink="false">${hash}</guid><link>${url}</link><pubDate>${i.date.toUTCString()}</pubDate>
<enclosure url="${url}" length="${i.size}" type="${torrent ? 'application/x-bittorrent' : 'application/x-nzb'}"/>${attrs.map(([k, v]) => `<${ns}:attr name="${k}" value="${v}"/>`).join('')}</item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:${ns}="http://${ns}.com/schemas/2015/feed"><channel><title>Tour Demo</title>${body}</channel></rss>`;
}

// ---------- Downloads (SABnzbd & qBittorrent) ----------
type Download = { id: string; client: 'sab' | 'qbt'; name: string; size: number; start: number; ms: number; stall?: boolean; stuckAt?: number; removed?: boolean };
mkdirSync(DOWNLOADS, { recursive: true });
// Marks the media root as the tour demo's own, so seed.ts may wipe it on a reseed.
writeFileSync(join(DOWNLOADS, '..', '.muse-tour-demo'), 'Created by scripts/tour-demo; wiped on every reseed.\n');
const state: { downloads: Download[] } = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { downloads: [] };
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 1));

function sizeFromName(name: string) {
  const music = /FLAC|ALAC/i.test(name);
  const tv = /S\d{2}E\d{2}/i.test(name);
  const v = VARIANTS.find((x) => name.includes(x.tags)) ?? (music ? VARIANTS[9]! : VARIANTS[5]!);
  return Math.round(((v.gb[0] + v.gb[1]) / 2) * GB * (music ? 1 : tv ? 0.35 : /\.S\d{2}\./.test(name) ? 3 : 1));
}

function addDownload(client: Download['client'], id: string, name: string) {
  const r = rng(name);
  state.downloads.push({ id, client, name, size: sizeFromName(name), start: Date.now(), ms: (6 + r() * 14) * 60_000, stall: false });
  save();
}

const progress = (d: Download) => (d.stall ? (d.stuckAt ?? 0.18) : Math.min(1, (Date.now() - d.start) / d.ms));

/** Seed hook: replace every download with the tour's queue (progress 0–1, length in minutes, stall freezes it). */
function loadTourDownloads(items: { id: string; client: Download['client']; name: string; size: number; progress: number; minutes: number; stall?: boolean }[]) {
  state.downloads = items.map((i) => {
    const ms = i.minutes * 60_000;
    return { id: i.id, client: i.client, name: i.name, size: i.size, ms, start: Date.now() - i.progress * ms, stall: !!i.stall, stuckAt: i.progress };
  });
  save();
}

function finish(d: Download) {
  const dir = join(DOWNLOADS, d.name);
  const ext = /FLAC|ALAC/i.test(d.name) ? 'flac' : 'mkv';
  const file = join(dir, `${d.name}.${ext}`);
  if (existsSync(file)) return;
  mkdirSync(dir, { recursive: true });
  const fd = openSync(file, 'w');
  ftruncateSync(fd, d.size);
  closeSync(fd);
}

const live = (client: Download['client']) => state.downloads.filter((d) => d.client === client && !d.removed).map((d) => {
  const p = progress(d);
  if (p >= 1) finish(d);
  return { d, p };
});

function sab(qs: URLSearchParams) {
  const mode = qs.get('mode');
  if (mode === 'version') return { version: '4.4.0' };
  if (mode === 'addurl') {
    const url = qs.get('name') ?? '';
    const name = Buffer.from(url.split('/nzb/')[1]?.replace(/\.nzb$/, '') ?? '', 'base64url').toString() || qs.get('nzbname') || 'Unknown';
    const id = `SABnzbd_nzo_${createHash('sha1').update(name + Date.now()).digest('hex').slice(0, 10)}`;
    addDownload('sab', id, name);
    return { status: true, nzo_ids: [id] };
  }
  if (qs.get('name') === 'delete') {
    for (const d of state.downloads) if (d.id === qs.get('value')) d.removed = true;
    save();
    return { status: true, nzo_ids: [qs.get('value')] };
  }
  const items = live('sab');
  if (mode === 'queue') {
    return {
      queue: {
        slots: items.filter(({ p }) => p < 1).map(({ d, p }) => {
          const left = Math.round((d.ms * (1 - p)) / 1000);
          return {
            nzo_id: d.id, filename: d.name, cat: 'muse',
            mb: String(d.size / 1024 ** 2), mbleft: String((d.size * (1 - p)) / 1024 ** 2),
            percentage: String(Math.floor(p * 100)), status: 'Downloading',
            timeleft: `${Math.floor(left / 3600)}:${pad(Math.floor(left / 60) % 60)}:${pad(left % 60)}`,
          };
        }),
      },
    };
  }
  if (mode === 'history') {
    return {
      history: {
        slots: items.filter(({ p }) => p >= 1).map(({ d }) => ({
          nzo_id: d.id, name: d.name, category: 'muse', bytes: d.size, status: 'Completed', storage: join(DOWNLOADS, d.name),
        })),
      },
    };
  }
  return { status: false, error: `Unknown mode ${mode}` };
}

async function qbt(path: string, req: IncomingMessage, body: Buffer, res: ServerResponse) {
  if (path === 'auth/login') return res.writeHead(200, { 'set-cookie': 'SID=tour; path=/' }).end('Ok.');
  if (path === 'app/version') return res.end('v5.0.2');
  if (path === 'torrents/add') {
    const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
    for (const magnet of String(form.get('urls') ?? '').split('\n').filter(Boolean)) {
      const hash = /btih:([a-f0-9]{40})/i.exec(magnet)?.[1]?.toLowerCase();
      const name = new URLSearchParams(magnet.split('?')[1]).get('dn') ?? hash ?? 'Unknown';
      if (hash) addDownload('qbt', hash, name);
    }
    return res.end('Ok.');
  }
  if (path === 'torrents/delete') {
    const hashes = new URLSearchParams(body.toString()).get('hashes')?.split('|') ?? [];
    for (const d of state.downloads) if (hashes.includes(d.id)) d.removed = true;
    save();
    return res.end('');
  }
  if (path.startsWith('torrents/info')) {
    return json(res, live('qbt').map(({ d, p }) => ({
      hash: d.id, name: d.name, size: d.size, completed: Math.round(d.size * p), progress: p, category: 'muse', save_path: DOWNLOADS,
      ratio: p >= 1 ? 0.65 : 0, eta: p >= 1 ? 8640000 : d.stall ? 8640000 : Math.round((d.ms * (1 - p)) / 1000),
      state: p >= 1 ? 'uploading' : d.stall ? 'stalledDL' : 'downloading',
    })));
  }
  res.writeHead(404).end();
}

// ---------- Plex + plex.tv (6 Household Users + Real Photorealistic Avatars!) ----------
const PLEX_STARTED = Date.now() - 46 * 60_000;
let plexStoppedAt = 0;
const plexCollections = new Map<string, string[]>();
const plexRatings = new Map<string, number>();

const FRIENDS = [
  [9002, 'maya', 'Maya Lin'],
  [9003, 'sam', 'Sam Patel'],
  [9004, 'jordan', 'Jordan Brooks'],
  [9005, 'riley', 'Riley Chen'],
  [9006, 'noah', 'Noah Brooks'],
] as const;

const PLEX_LIBS = [
  ['101', '1', 'Movies', 'movie'],
  ['102', '2', 'TV Shows', 'show'],
  ['103', '3', 'Lossless Music', 'artist'],
  ['104', '4', 'Family & Kids', 'movie'],
] as const;

let plexShares = [
  { id: '1', userID: 9002, ids: ['101', '102', '103', '104'] },
  { id: '2', userID: 9003, ids: ['101', '102', '103'] },
  { id: '3', userID: 9004, ids: ['101', '102', '103', '104'] },
  { id: '4', userID: 9005, ids: ['101', '102'] },
  { id: '5', userID: 9006, ids: ['104', '102'] },
] as { id: string; userID: number; email?: string; ids: string[] }[];

const HOME = [
  [9001, 'owner', '1234', ''],
  [9010, 'Kids', '', 'little_kid'],
  [9011, 'Noah', '2222', 'teen'],
] as const;

const PLEX_ONLY_MOVIES = MOVIES.filter((m) => m.libraryState === 'plex-only');

function plexTv(path: string, method: string, body: string, res: ServerResponse, token = '', qs = new URLSearchParams()) {
  // Serve photorealistic household avatars directly when Muse fetches https://plex.tv/users/tour-<name>/avatar!
  const avMatch = /^\/users\/tour-([a-z0-9-]+)\/avatar/i.exec(path);
  if (avMatch) {
    const file = join(AVATARS_DIR, `avatar-${avMatch[1]!.toLowerCase()}.jpg`);
    if (existsSync(file)) {
      const buf = readFileSync(file);
      return res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' }).end(buf);
    }
    return res.writeHead(404).end();
  }

  const xml = (inner: string) => res.writeHead(200, { 'content-type': 'application/xml' }).end(`<?xml version="1.0" encoding="UTF-8"?><MediaContainer>${inner}</MediaContainer>`);
  const friend = (id: number) => FRIENDS.find(([f]) => f === id);
  const profile = HOME.find(([id]) => token === `tour-home-${id}` && id !== 9001);
  if (path === '/api/v2/user') {
    return json(res, profile
      ? { id: profile[0], uuid: `home${profile[0]}`, username: '', title: profile[1], thumb: `https://plex.tv/users/tour-${profile[1].toLowerCase()}/avatar` }
      : { id: 9001, uuid: 'tour-owner', username: 'owner', thumb: 'https://plex.tv/users/tour-owner/avatar' });
  }
  if (path === '/api/v2/resources') {
    return json(res, [{
      name: 'Living Room Plex', provides: 'server', clientIdentifier: 'tour-plex', owned: true, accessToken: 'tour-plex',
      connections: [{ uri: `http://127.0.0.1:${PORT}/plex`, protocol: 'http', local: true, relay: false }],
    }]);
  }
  if (path === '/api/v2/friends') {
    return json(res, FRIENDS.map(([id, username]) => ({
      id, uuid: `u${id}`, username, email: `${username}@household.local`,
      thumb: `https://plex.tv/users/tour-${username}/avatar`,
    })));
  }
  if (path === '/api/home/users') {
    return xml(HOME.map(([id, name, pin, limit]) => `<User id="${id}" uuid="home${id}" title="${name}" username="${id === 9001 ? name : ''}" email="${id === 9001 ? 'owner@household.local' : ''}" thumb="https://plex.tv/users/tour-${name === 'Kids' ? 'noah' : name.toLowerCase()}/avatar" admin="${id === 9001 ? 1 : 0}" restricted="${limit ? 1 : 0}" restrictionProfile="${limit}" protected="${pin ? 1 : 0}"/>`).join(''));
  }
  const sw = /^\/api\/home\/users\/(\d+)\/switch$/.exec(path);
  const to = sw && method === 'POST' ? HOME.find(([id]) => String(id) === sw[1]) : undefined;
  if (to) {
    return to[2] && qs.get('pin') !== to[2]
      ? res.writeHead(401).end('<Response code="1041" status="Invalid PIN"/>')
      : xml(`<user id="${to[0]}" authenticationToken="${to[0] === 9001 ? 'tour-owner' : `tour-home-${to[0]}`}"/>`);
  }
  if (path === '/api/servers/tour-plex') {
    return xml(`<Server name="Living Room Plex" machineIdentifier="tour-plex">${PLEX_LIBS.map(([id, key, title, type]) => `<Section id="${id}" key="${key}" title="${title}" type="${type}"/>`).join('')}</Server>`);
  }
  if (path === '/api/servers/tour-plex/shared_servers' && method === 'GET') {
    return xml(plexShares.map((s) => {
      const f = friend(s.userID);
      return `<SharedServer id="${s.id}" userID="${s.userID}" username="${f?.[1] ?? ''}" email="${f ? `${f[1]}@household.local` : ''}" invitedEmail="${s.email ?? ''}" acceptedAt="${f ? 1700000000 : 0}">${
        PLEX_LIBS.map(([id, key, title]) => `<Section id="${id}" key="${key}" title="${title}" shared="${s.ids.includes(id) ? 1 : 0}"/>`).join('')
      }</SharedServer>`;
    }).join(''));
  }
  const b = body ? JSON.parse(body) : {};
  if (path === '/api/servers/tour-plex/shared_servers' && method === 'POST') {
    plexShares.push({ id: String(Date.now()), userID: b.shared_server.invited_id ?? 0, email: b.shared_server.invited_email, ids: b.shared_server.library_section_ids.map(String) });
    return xml('');
  }
  const id = /^\/api\/servers\/tour-plex\/shared_servers\/(\w+)$/.exec(path)?.[1];
  if (id && method === 'PUT') { plexShares.find((s) => s.id === id)!.ids = b.shared_server.library_section_ids.map(String); return xml(''); }
  if (id && method === 'DELETE') { plexShares = plexShares.filter((s) => s.id !== id); return xml(''); }
  res.writeHead(404).end();
}

// ---------- Main HTTP Server ----------
createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const bodyBuf = Buffer.concat(chunks);
  const bodyStr = bodyBuf.toString();
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const qs = url.searchParams;

  try {
    // Health check
    if (url.pathname === '/health') return json(res, { ok: true, mode: 'tour-demo', movies: MOVIES.length, shows: SHOWS.length, albums: ALBUMS.length });
    if (url.pathname === '/tour/downloads' && req.method === 'POST') { loadTourDownloads(JSON.parse(bodyStr)); return json(res, { ok: true, downloads: state.downloads.length }); }

    // ---------- Fake Muse Aggregator (/v1/*) ----------
    if (url.pathname === '/v1/register' && req.method === 'POST') {
      return aggJson(res, { token: 'tour-demo-aggregator-token' });
    }
    if (url.pathname === '/v1/img') {
      const target = qs.get('u') ?? '';
      const file = resolveImageFile(target);
      if (file && existsSync(file)) {
        const buf = readFileSync(file);
        return res.writeHead(200, { 'content-type': 'image/jpeg', 'x-muse-aggregator': '1', 'cache-control': 'public, max-age=86400' }).end(buf);
      }
      return res.writeHead(404, { 'x-muse-aggregator': '1' }).end();
    }
    if (url.pathname.startsWith('/v1/tmdb/')) {
      return handleTmdb(url.pathname.slice('/v1/tmdb/'.length), qs, res);
    }
    let m = /^\/v1\/title\/(movie|tv)\/(\d+)$/.exec(url.pathname);
    if (m) {
      const id = Number(m[2]);
      if (m[1] === 'movie') {
        const mv = movieById.get(id);
        return mv ? aggJson(res, movieDetail(mv, true)) : aggJson(res, { error: 'Not found' }, 404);
      }
      const sh = showById.get(id);
      return sh ? aggJson(res, showDetail(sh, true)) : aggJson(res, { error: 'Not found' }, 404);
    }
    if (url.pathname === '/v1/titles/batch' && req.method === 'POST') {
      const { items = [] } = bodyStr ? JSON.parse(bodyStr) as { items?: { kind: 'movie' | 'tv'; id: number }[] } : {};
      const out: Record<string, unknown> = {};
      for (const it of items) {
        if (it.kind === 'movie') {
          const mv = movieById.get(it.id);
          if (mv) out[`movie:${it.id}`] = movieDetail(mv, true);
        } else {
          const sh = showById.get(it.id);
          if (sh) out[`tv:${it.id}`] = showDetail(sh, true);
        }
      }
      return aggJson(res, { items: out });
    }
    m = /^\/v1\/artwork\/(movie|tv|artist)\/(.+)$/.exec(url.pathname);
    if (m) {
      if (m[1] === 'artist') {
        const cover = artistCover(m[2]!);
        return aggJson(res, { logo: null, clearArt: null, banner: null, thumb: cover, backdrop: cover, discArt: null, posters: cover ? [cover] : [] });
      }
      const id = Number(m[2]);
      const p = m[1] === 'movie' ? moviePosterPath(id) : tvPosterPath(id);
      return aggJson(res, {
        logo: null, clearArt: null, banner: null,
        thumb: `https://image.tmdb.org/t/p/w780${bgPath(id)}`,
        backdrop: `https://image.tmdb.org/t/p/w1280${bgPath(id)}`,
        discArt: null,
        posters: [`https://image.tmdb.org/t/p/w500${p}`],
      });
    }
    m = /^\/v1\/releases\/dates\/(\d+)$/.exec(url.pathname);
    if (m) {
      const mv = movieById.get(Number(m[1]));
      if (!mv) return aggJson(res, { error: 'Not found' }, 404);
      const released = mv.libraryState !== 'upcoming';
      return aggJson(res, {
        tmdbId: mv.id, region: 'US', premiere: mv.releaseDate, theatrical: mv.releaseDate,
        digital: mv.releaseDate, physical: mv.releaseDate, tv: null,
        bestAvailableDate: mv.releaseDate, releasedDigitally: released, certification: mv.cert, streamingProviders: [],
      });
    }
    if (url.pathname === '/v1/lists') {
      return aggJson(res, { lists: CURATED_LISTS });
    }
    if (url.pathname === '/v1/lists/search') {
      const q = (qs.get('q') ?? '').toLowerCase();
      return aggJson(res, { lists: CURATED_LISTS.filter((l) => l.title.toLowerCase().includes(q) || l.description.toLowerCase().includes(q)) });
    }
    m = /^\/v1\/lists\/([a-z0-9-]+)$/i.exec(url.pathname);
    if (m) {
      const found = CURATED_LISTS.find((l) => l.id === m![1]);
      return found ? aggJson(res, found) : aggJson(res, { error: 'No such list' }, 404);
    }
    if (url.pathname === '/v1/popular') {
      const kind = qs.get('kind') ?? 'movie';
      if (kind === 'movie') return aggJson(res, { titles: [...MOVIES].sort((a, b) => b.popularity - a.popularity).slice(0, 20).map(movieCard) });
      if (kind === 'tv') return aggJson(res, { titles: [...SHOWS].sort((a, b) => b.popularity - a.popularity).slice(0, 20).map(showCard) });
      if (kind === 'album') {
        return aggJson(res, {
          items: ALBUMS.slice(0, 20).map((a, i) => ({
            kind: 'album', mbid: a.mbid, title: a.title, artistName: a.artistName, coverUrl: caaCover(a.mbid), installs: 4200 - i * 130,
          })),
        });
      }
      return aggJson(res, {
        items: ARTISTS.slice(0, 20).map((a, i) => ({
          kind: 'artist', mbid: a.mbid, title: a.name, coverUrl: artistCover(a.mbid), installs: 6800 - i * 210,
        })),
      });
    }
    if (url.pathname.startsWith('/v1/music/')) {
      return handleMusic(url.pathname.slice('/v1/music/'.length), req.method ?? 'GET', bodyStr, qs, res);
    }
    if (url.pathname === '/v1/quality-packs') return aggJson(res, { packs: [] });
    if (url.pathname.startsWith('/v1/')) return aggJson(res, {});

    // ---------- Indexers (Newznab & Torznab) ----------
    if (/^\/(newznab|torznab)\/api$/.test(url.pathname)) {
      const torrent = url.pathname.startsWith('/torznab');
      const t = qs.get('t');
      if (t === 'caps') return res.writeHead(200, { 'content-type': 'application/xml' }).end(caps());
      const n = (k: string) => (qs.get(k) ? Number(qs.get(k)) : undefined);
      const q = [qs.get('artist'), qs.get('album'), qs.get('q')].filter(Boolean).join(' ');
      const kind = t === 'music' ? 'music' : t === 'movie' ? 'movie' : t === 'tvsearch' ? 'tv' : undefined;
      return res.writeHead(200, { 'content-type': 'application/xml' }).end(feed(releases(q, n('season'), n('ep'), kind), torrent));
    }
    if (url.pathname.startsWith('/nzb/')) return res.writeHead(200, { 'content-type': 'application/x-nzb' }).end('<?xml version="1.0"?><nzb/>');
    if (url.pathname === '/sab/api') return json(res, sab(qs));
    if (url.pathname.startsWith('/qbt/api/v2/')) return await qbt(url.pathname.slice('/qbt/api/v2/'.length), req, bodyBuf, res);

    // ---------- Fake Plex Media Server ----------
    if (url.pathname === '/plex/library/sections') {
      return json(res, { MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie', updatedAt: 1, Location: [{ path: '/plex/movies' }] }] } });
    }
    if (url.pathname === '/plex/library/sections/1/all') {
      const list = Number(req.headers['x-plex-container-start'] ?? qs.get('X-Plex-Container-Start') ?? 0) || qs.get('unwatched') === '0'
        ? []
        : PLEX_ONLY_MOVIES.map((mv) => {
            const key = `m${mv.id}`;
            const item: Record<string, unknown> = {
              ratingKey: key, type: 'movie', title: mv.title, year: mv.year, duration: mv.runtime * 60_000,
              Guid: [{ id: `tmdb://${mv.id}` }],
              Media: [{ Part: [{ file: `/plex/movies/${mv.title} (${mv.year})/${mv.title} (${mv.year}).mkv` }] }],
            };
            if (plexRatings.has(key)) item.userRating = plexRatings.get(key);
            return item;
          });
      return json(res, { MediaContainer: { totalSize: PLEX_ONLY_MOVIES.length, size: list.length, Metadata: list } });
    }
    // Live "Playing Now" session: Sam is watching Solaris Drift (900001) on Living Room Apple TV 4K!
    if (url.pathname === '/plex/status/sessions') {
      const on = Date.now() - plexStoppedAt > 5 * 60_000;
      const duration = 148 * 60_000;
      return json(res, {
        MediaContainer: {
          size: on ? 1 : 0,
          Metadata: on ? [{
            sessionKey: '1', ratingKey: 'm900001', type: 'movie', title: 'Solaris Drift', year: 2025,
            duration, viewOffset: (Date.now() - PLEX_STARTED) % duration,
            Session: { id: 'tour-stream-1' },
            User: { id: '9003', title: 'sam' },
            Player: { state: 'playing', title: 'Living Room Apple TV', product: 'Plex for Apple TV', platform: 'tvOS', local: true },
          }] : [],
        },
      });
    }
    if (url.pathname === '/plex/status/sessions/terminate') { plexStoppedAt = Date.now(); return res.writeHead(200).end(); }
    if (url.pathname === '/plex/:/rate') {
      const r = Number(qs.get('rating'));
      if (r < 0) plexRatings.delete(qs.get('key')!); else plexRatings.set(qs.get('key')!, r);
      return res.writeHead(200).end();
    }
    if (url.pathname === '/plex/library/collections' && req.method === 'POST') {
      const key = `coll${plexCollections.size + 1}`;
      plexCollections.set(key, url.searchParams.get('uri')!.split('/library/metadata/')[1]!.split(','));
      return json(res, { MediaContainer: { Metadata: [{ ratingKey: key }] } });
    }
    const coll = url.pathname.match(/^\/plex\/library\/collections\/(\w+)\/children$/);
    if (coll) return plexCollections.has(coll[1]!) ? json(res, { MediaContainer: { Metadata: plexCollections.get(coll[1]!)!.map((ratingKey) => ({ ratingKey })) } }) : res.writeHead(404).end();
    if (url.pathname.startsWith('/plex/')) return json(res, { MediaContainer: url.pathname === '/plex/identity' ? { machineIdentifier: 'tour-plex', version: '1.41.0' } : { size: 0 } });
    if (url.pathname.startsWith('/plextv/')) return plexTv(url.pathname.slice('/plextv'.length), req.method ?? 'GET', bodyStr, res, String(req.headers['x-plex-token'] ?? ''), qs);

    res.writeHead(404).end();
  } catch (e) {
    res.writeHead(500).end((e as Error).message);
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Muse 360 Tour Demo fakes & offline aggregator on http://127.0.0.1:${PORT}`));
