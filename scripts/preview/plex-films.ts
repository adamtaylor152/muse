// Films on the preview's stand-in Plex that aren't in MUSE's library: rating key, title, year, TMDB ID.
// The fakes serve them as Plex's Movies library; the seed lists them as unmatched and plays them.
export const PLEX_FILMS: [string, string, number, number][] = [
  ['o0', 'Agent 327: Operation Barbershop', 2017, 457784], ['o1', 'Coffee Run', 2020, 717986], ['o2', 'Caminandes: Llamigos', 2016, 406956], ['o3', 'Caminandes: Gran Dillama', 2013, 253774],
  ['o4', 'Caminandes: Llama Drama', 2013, 253777], ['o5', 'Glass Half', 2015, 420577], ['o6', 'The Daily Dweebs', 2017, 498482], ['o7', 'Monkaa', 2014, 303438],
];
export const filmFile = (title: string, year: number) => `/plex/movies/${title} (${year})/${title}.mkv`;
