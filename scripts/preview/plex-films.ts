// Films on the preview's stand-in Plex that aren't in MUSE's library: rating key, title, year, TMDB ID, minutes.
// All are Blender open movies, which are a few minutes long.
// The fakes serve them as Plex's Movies library; the seed lists them as unmatched and plays them.
export const PLEX_FILMS: [string, string, number, number, number][] = [
  ['o0', 'Spring', 2019, 593048, 8], ['o1', 'Coffee Run', 2020, 717986, 3], ['o2', 'Caminandes: Llamigos', 2016, 406956, 3], ['o3', 'Caminandes: Gran Dillama', 2013, 253774, 3],
  ['o4', 'Caminandes: Llama Drama', 2013, 253777, 2], ['o5', 'Glass Half', 2015, 420577, 3], ['o6', 'The Daily Dweebs', 2017, 498482, 1], ['o7', 'Monkaa', 2014, 303438, 5],
];
export const filmFile = (title: string, year: number) => `/plex/movies/${title} (${year})/${title}.mkv`;
