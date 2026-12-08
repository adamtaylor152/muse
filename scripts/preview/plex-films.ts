// Films on the preview's stand-in Plex that aren't in MUSE's library: rating key, title, year, TMDB ID.
// The fakes serve them as Plex's Movies library; the seed lists them as unmatched and plays them.
export const PLEX_FILMS: [string, string, number, number][] = [
  ['o0', 'Arrival', 2016, 329865], ['o1', 'Paddington 2', 2017, 346648], ['o2', 'The Grand Budapest Hotel', 2014, 120467], ['o3', 'Spirited Away', 2001, 129],
  ['o4', 'Mad Max: Fury Road', 2015, 76341], ['o5', 'Knives Out', 2019, 546554], ['o6', 'Everything Everywhere All at Once', 2022, 545611], ['o7', 'Interstellar', 2014, 157336],
];
export const filmFile = (title: string, year: number) => `/plex/movies/${title} (${year})/${title}.mkv`;
