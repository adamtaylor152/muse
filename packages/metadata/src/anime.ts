// Anime id mapping from manami-project/anime-offline-database (ODbL: attribute and share alike),
// plus helpers that turn TVDB episode lists into first-class orderings for unit.numbering.

export type AnimeIds = {
  title: string;
  type: string | null;
  episodes: number | null;
  year: number | null;
  anidb: number | null;
  anilist: number | null;
  mal: number | null;
  kitsu: number | null;
};

export type AnimeIndex = {
  entries: AnimeIds[];
  byAnidb: Map<number, AnimeIds>;
  byAnilist: Map<number, AnimeIds>;
  byMal: Map<number, AnimeIds>;
  byKitsu: Map<number, AnimeIds>;
};

type RawDb = { data: { sources: string[]; title: string; type?: string; episodes?: number; animeSeason?: { year?: number | null } }[] };

const SOURCES: [RegExp, 'anidb' | 'anilist' | 'mal' | 'kitsu'][] = [
  [/^https?:\/\/(?:www\.)?anidb\.net\/(?:anime\/|a)(\d+)/, 'anidb'],
  [/^https?:\/\/(?:www\.)?anilist\.co\/anime\/(\d+)/, 'anilist'],
  [/^https?:\/\/(?:www\.)?myanimelist\.net\/anime\/(\d+)/, 'mal'],
  [/^https?:\/\/(?:www\.)?kitsu\.(?:io|app)\/anime\/(\d+)/, 'kitsu'],
];

/** Builds lookup maps from the database JSON (string or parsed). Entries without any of the four ids are skipped. */
export function parseAnimeOfflineDatabase(json: string | RawDb): AnimeIndex {
  const db = (typeof json === 'string' ? JSON.parse(json) : json) as RawDb;
  const index: AnimeIndex = { entries: [], byAnidb: new Map(), byAnilist: new Map(), byMal: new Map(), byKitsu: new Map() };
  const maps = { anidb: index.byAnidb, anilist: index.byAnilist, mal: index.byMal, kitsu: index.byKitsu };
  for (const raw of db.data ?? []) {
    const entry: AnimeIds = {
      title: raw.title,
      type: raw.type ?? null,
      episodes: raw.episodes ?? null,
      year: raw.animeSeason?.year ?? null,
      anidb: null,
      anilist: null,
      mal: null,
      kitsu: null,
    };
    for (const url of raw.sources ?? []) {
      for (const [re, key] of SOURCES) {
        const m = re.exec(url);
        if (m?.[1] && entry[key] === null) entry[key] = Number(m[1]);
      }
    }
    if (entry.anidb === null && entry.anilist === null && entry.mal === null && entry.kitsu === null) continue;
    index.entries.push(entry);
    for (const key of ['anidb', 'anilist', 'mal', 'kitsu'] as const) {
      const id = entry[key];
      if (id !== null && !maps[key].has(id)) maps[key].set(id, entry);
    }
  }
  return index;
}

export function animeIds(index: AnimeIndex, by: { anidb: number } | { anilist: number } | { mal: number } | { kitsu: number }): AnimeIds | undefined {
  if ('anidb' in by) return index.byAnidb.get(by.anidb);
  if ('anilist' in by) return index.byAnilist.get(by.anilist);
  if ('mal' in by) return index.byMal.get(by.mal);
  return index.byKitsu.get(by.kitsu);
}

/** Shape of unit.numbering (see apps/server/migrations/0001_init.sql). */
export type SeasonEpisode = { season: number; episode: number };
export type UnitNumbering = { aired: SeasonEpisode; dvd?: SeasonEpisode; absolute?: number };
export type Ordering = 'aired' | 'dvd' | 'absolute';

/** A TVDB v4 episode record (default/aired ordering), optionally carrying DVD numbers. */
export type TvdbEpisodeLike = {
  id?: number;
  seasonNumber: number;
  number: number;
  absoluteNumber?: number | null;
  dvdSeason?: number | null;
  dvdNumber?: number | null;
};

const positive = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/**
 * Builds numbering for each aired-order episode. DVD numbers come from the episode itself or,
 * when given, from the same episodes fetched in TVDB's "dvd" season type (matched by episode id).
 * An absolute number of 0 or null means "none" in TVDB and is omitted.
 */
export function episodeOrderings(aired: TvdbEpisodeLike[], dvdOrder: TvdbEpisodeLike[] = []): { tvdbId: number | undefined; numbering: UnitNumbering }[] {
  const dvdById = new Map<number, SeasonEpisode>();
  for (const e of dvdOrder) if (e.id !== undefined) dvdById.set(e.id, { season: e.seasonNumber, episode: e.number });
  return aired.map((e) => {
    const numbering: UnitNumbering = { aired: { season: e.seasonNumber, episode: e.number } };
    const dvd =
      (e.id !== undefined ? dvdById.get(e.id) : undefined) ??
      (typeof e.dvdSeason === 'number' && positive(e.dvdNumber) ? { season: e.dvdSeason, episode: e.dvdNumber } : undefined);
    if (dvd) numbering.dvd = dvd;
    if (positive(e.absoluteNumber)) numbering.absolute = e.absoluteNumber;
    return { tvdbId: e.id, numbering };
  });
}

/** Finds the unit at a position in one ordering: findByOrdering(units, 'absolute', 42) or findByOrdering(units, 'dvd', {season: 1, episode: 3}). */
export function findByOrdering<U extends { numbering: Partial<UnitNumbering> }>(
  units: U[],
  ordering: Ordering,
  numbers: number | SeasonEpisode,
): U | undefined {
  if (ordering === 'absolute') {
    const n = typeof numbers === 'number' ? numbers : numbers.episode;
    return units.find((u) => u.numbering.absolute === n);
  }
  if (typeof numbers === 'number') throw new Error(`The ${ordering} ordering needs a season and episode`);
  return units.find((u) => {
    const se = u.numbering[ordering];
    return se !== undefined && se.season === numbers.season && se.episode === numbers.episode;
  });
}
