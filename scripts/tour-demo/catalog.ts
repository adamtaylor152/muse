// Master catalog for the Muse 360 Tour Demo (72 Movies, 64 TV Shows, 36 Artists / 124 Albums, 24 Cast & Crew).
// 100% original fictional works + verified public-domain classics — zero commercial copyrighted media.

export type TourMovie = {
  id: number; // TMDB-style numeric ID (900001..900072)
  imdbId: string;
  title: string;
  year: number;
  releaseDate: string;
  runtime: number;
  cert: 'G' | 'PG' | 'PG-13' | 'R';
  genres: string[];
  overview: string;
  tagline: string;
  voteAverage: number; // 0..10 (TMDB)
  imdb: number;
  imdbVotes: number;
  rottenTomatoes: number;
  metacritic: number;
  popularity: number;
  directorId: number;
  castIds: number[];
  posterArt?: string; // filename in assets/artwork/ if bespoke AI art
  backdropArt?: string; // filename in assets/artwork/ if bespoke AI backdrop
  palette: [string, string, string]; // fallback cinema palette for generated poster/backdrop
  mood: 'scifi' | 'noir' | 'mystery' | 'action' | 'animated' | 'drama' | 'classic' | 'comedy' | 'fantasy' | 'horror' | 'romance' | 'doc';
  libraryState?: '4k' | '1080p' | '720p' | 'multi' | 'wanted' | 'downloading' | 'upcoming' | 'plex-only' | 'discover-only';
  addedDaysAgo?: number;
  publicDomain?: boolean;
};

export type TourShow = {
  id: number; // TMDB-style numeric ID (910001..910064)
  imdbId: string;
  tvdbId: number;
  title: string;
  year: number;
  firstAirDate: string;
  status: 'Returning Series' | 'Ended' | 'In Production';
  cert: 'TV-Y7' | 'TV-PG' | 'TV-14' | 'TV-MA';
  network: string;
  genres: string[];
  overview: string;
  tagline: string;
  voteAverage: number;
  imdb: number;
  imdbVotes: number;
  rottenTomatoes: number;
  metacritic: number;
  popularity: number;
  seasons: number;
  epsPerSeason: number;
  episodeRuntime: number;
  creatorId: number;
  castIds: number[];
  posterArt?: string;
  backdropArt?: string;
  palette: [string, string, string];
  mood: 'scifi' | 'noir' | 'mystery' | 'action' | 'animated' | 'drama' | 'comedy' | 'fantasy' | 'horror' | 'doc';
  libraryState?: '4k' | '1080p' | 'partial' | '720p' | 'wanted' | 'upcoming' | 'discover-only';
  addedDaysAgo?: number;
};

export type TourPerson = {
  id: number; // 950001..950024
  name: string;
  department: 'Acting' | 'Directing' | 'Writing';
  birthday: string;
  birthplace: string;
  biography: string;
  palette: [string, string];
};

export type TourArtist = {
  mbid: string;
  name: string;
  country: string;
  area: string;
  type: 'Person' | 'Group';
  begin: string;
  genres: string[];
  bio: string;
  rating: number;
  palette: [string, string, string];
};

export type TourAlbum = {
  mbid: string;
  releaseMbid: string;
  artistMbid: string;
  artistName: string;
  title: string;
  year: number;
  releaseDate: string;
  primaryType: 'Album' | 'EP';
  genres: string[];
  overview: string;
  coverArt?: string; // filename in assets/artwork/ if bespoke AI cover
  palette: [string, string, string];
  style: 'prism' | 'coastal' | 'monolith' | 'jazz' | 'rings' | 'botanical' | 'wave' | 'swiss' | 'minimal' | 'vinyl';
  tracks: { mbid: string; title: string; lengthMs: number }[];
  format: 'flac24' | 'flac16' | 'alac' | 'wanted' | 'discover-only';
  addedDaysAgo?: number;
};

const pad = (n: number, len = 12) => String(n).padStart(len, '0');
export const artistMbid = (n: number) => `10000000-0000-4000-8000-${pad(n)}`;
export const albumMbid = (n: number) => `20000000-0000-4000-8000-${pad(n)}`;
export const releaseMbid = (n: number) => `30000000-0000-4000-8000-${pad(n)}`;
export const trackMbid = (albumIdx: number, trackIdx: number) => `40000000-${String(albumIdx).padStart(4, '0')}-4000-8000-${pad(trackIdx)}`;

// ---------- 24 Fictional Cast & Crew ----------
export const PEOPLE: TourPerson[] = [
  { id: 950001, name: 'Elena Vance', department: 'Acting', birthday: '1987-04-14', birthplace: 'Vancouver, Canada', biography: 'Canadian-born actor celebrated for grounded sci-fi epics and taut Nordic thrillers. Known for her disciplined stillness on camera and collaborations with director Henrik Lindqvist.', palette: ['#1d3557', '#64d2ff'] },
  { id: 950002, name: 'Marcus Thorne', department: 'Acting', birthday: '1981-09-22', birthplace: 'Edinburgh, Scotland', biography: 'Scottish stage and screen performer who rose from repertory theatre to headline prestige spy dramas and maritime mysteries.', palette: ['#2b2d42', '#7d7aff'] },
  { id: 950003, name: 'Sora Takahashi', department: 'Directing', birthday: '1978-11-03', birthplace: 'Kyoto, Japan', biography: 'Acclaimed filmmaker and cinematographer known for sweeping atmospheric sci-fi worlds, practical miniature lighting, and quiet human stakes.', palette: ['#0f2027', '#56ccf2'] },
  { id: 950004, name: 'Clara Lindholm', department: 'Acting', birthday: '1989-02-19', birthplace: 'Bergen, Norway', biography: 'Norwegian actor whose subtle, magnetic performances anchored a generation of coastal crime dramas and historical mysteries.', palette: ['#1b2a41', '#90e0ef'] },
  { id: 950005, name: 'Julian Mercer', department: 'Acting', birthday: '1976-06-30', birthplace: 'Chicago, USA', biography: 'Character actor and leading man celebrated for razor-sharp dialogue in culinary dramas, courtroom thrillers, and neo-noir heist films.', palette: ['#3d1e2a', '#f4a261'] },
  { id: 950006, name: 'Nadia Okafor', department: 'Directing', birthday: '1983-08-11', birthplace: 'London, UK', biography: 'British director and showrunner praised for sleek architectural framing, kinetic action choreography, and ensemble prestige television.', palette: ['#231942', '#bf5af2'] },
  { id: 950007, name: 'Henrik Solberg', department: 'Acting', birthday: '1974-01-27', birthplace: 'Oslo, Norway', biography: 'Veteran Scandinavian performer renowned for portraying weary investigators, maritime auditors, and conflicted diplomats.', palette: ['#14213d', '#8ecae6'] },
  { id: 950008, name: 'Amara Patel', department: 'Acting', birthday: '1991-05-08', birthplace: 'Toronto, Canada', biography: 'Versatile screen actor moving effortlessly between high-concept sci-fi series, sharp romantic comedies, and voice work for animated features.', palette: ['#2f1b41', '#e0aaff'] },
  { id: 950009, name: 'Liam Gallagher-Voss', department: 'Acting', birthday: '1985-10-16', birthplace: 'Dublin, Ireland', biography: 'Irish-German actor recognized for intense physical roles in espionage thrillers, alpine heist movies, and fantasy television.', palette: ['#1d2d44', '#f77f00'] },
  { id: 950010, name: 'Mateo Alvarez', department: 'Directing', birthday: '1980-03-25', birthplace: 'Mexico City, Mexico', biography: 'Visual storyteller blending naturalistic handheld photography with lush nocturnal neon palettes across neo-noir and drama.', palette: ['#240046', '#ff4d6d'] },
  { id: 950011, name: 'Freya Holm', department: 'Acting', birthday: '1993-07-12', birthplace: 'Copenhagen, Denmark', biography: 'Breakout Danish star of period mysteries and speculative dramas, praised for expressive warmth and razor-sharp comic timing.', palette: ['#183a37', '#a8dadc'] },
  { id: 950012, name: 'Devon Brooks', department: 'Acting', birthday: '1984-12-04', birthplace: 'Atlanta, USA', biography: 'Charismatic actor and producer bringing gravitas to orbital dramas, procedural thrillers, and modern heist ensembles.', palette: ['#1e293b', '#38bdf8'] },
  { id: 950013, name: 'Mina Cho', department: 'Writing', birthday: '1986-04-29', birthplace: 'Seoul, South Korea', biography: 'Showrunner and screenwriter crafting puzzle-box sci-fi mysteries, layered family sagas, and sharp workplace comedies.', palette: ['#1f1d36', '#c77dff'] },
  { id: 950014, name: 'Arthur Pendelton', department: 'Acting', birthday: '1965-08-19', birthplace: 'Bath, UK', biography: 'Distinguished British character actor equally beloved as an eccentric horologist, veteran intelligence chief, and Michelin-starred mentor.', palette: ['#2c221e', '#e9c46a'] },
  { id: 950015, name: 'Camille Laurent', department: 'Acting', birthday: '1988-06-02', birthplace: 'Lyon, France', biography: 'French cinema favorite celebrated for sunlit contemporary dramas, culinary epics, and understated spy thrillers.', palette: ['#3b1f2b', '#f28482'] },
  { id: 950016, name: 'Kieran O’Sullivan', department: 'Directing', birthday: '1975-10-09', birthplace: 'Galway, Ireland', biography: 'Director of large-scale historical adventures and elemental survival thrillers shot on location across the North Atlantic.', palette: ['#0b2545', '#64d2ff'] },
  { id: 950017, name: 'Tessa Morales', department: 'Acting', birthday: '1994-01-15', birthplace: 'Austin, USA', biography: 'Rising lead in indie dramas, neo-noir road thrillers, and voice lead for critically acclaimed animated adventures.', palette: ['#281c2d', '#ff9f1c'] },
  { id: 950018, name: 'Owen Sterling', department: 'Acting', birthday: '1979-03-11', birthplace: 'Melbourne, Australia', biography: 'Australian performer known for rugged adventure leads, wry comedy ensembles, and taut disaster dramas.', palette: ['#1b4332', '#74c69d'] },
  { id: 950019, name: 'Hana Kimura', department: 'Acting', birthday: '1990-09-07', birthplace: 'Osaka, Japan', biography: 'Bilingual Tokyo-and-London actor bringing quiet intensity to romantic dramas, cyber-mysteries, and futuristic thrillers.', palette: ['#2b193d', '#f472b6'] },
  { id: 950020, name: 'Victor Novak', department: 'Acting', birthday: '1972-05-23', birthplace: 'Prague, Czechia', biography: 'Commanding presence in European espionage cinema, fantasy court intrigue, and cold-weather survival stories.', palette: ['#1c2541', '#5bc0be'] },
  { id: 950021, name: 'Simone Beaumont', department: 'Directing', birthday: '1982-12-18', birthplace: 'Montreal, Canada', biography: 'Animator and filmmaker crafting painterly hand-textured worlds and emotionally resonant family adventures.', palette: ['#163020', '#86efac'] },
  { id: 950022, name: 'Gideon Hart', department: 'Acting', birthday: '1983-02-06', birthplace: 'Seattle, USA', biography: 'Deadpan comedic actor and dramatic chameleon appearing across prestige comedies, tech thrillers, and late-night mysteries.', palette: ['#1f2937', '#818cf8'] },
  { id: 950023, name: 'Zara Al-Mansoor', department: 'Acting', birthday: '1992-11-21', birthplace: 'Amman, Jordan', biography: 'Critically praised actor starring in sweeping desert sci-fi, political thrillers, and intimate character studies.', palette: ['#3b2416', '#fbbf24'] },
  { id: 950024, name: 'Callum Reid', department: 'Writing', birthday: '1977-07-04', birthplace: 'Glasgow, Scotland', biography: 'Screenwriter and executive producer specializing in high-tension heist narratives and long-arc mystery television.', palette: ['#172554', '#60a5fa'] },
];

// ---------- 72 Movies (Website Originals + 4 New AI Originals + 61 Modern Fictional / Select PD Classics) ----------
const FEATURED_MOVIES: TourMovie[] = [
  {
    id: 900001, imdbId: 'tt9000001', title: 'Solaris Drift', year: 2026, releaseDate: '2026-03-14', runtime: 148, cert: 'PG-13',
    genres: ['Science Fiction', 'Adventure', 'Drama'],
    tagline: 'Beyond the outer rings, every signal remembers.',
    overview: 'Deep-space cartographer Elena Vance leads a three-person research crew past the outer Jovian drift to recover a mysterious gravitational pulse echoing from a vanished relay station.',
    voteAverage: 8.9, imdb: 8.9, imdbVotes: 284120, rottenTomatoes: 95, metacritic: 88, popularity: 995,
    directorId: 950003, castIds: [950001, 950012, 950019, 950014],
    posterArt: 'solaris-drift-poster.jpg', backdropArt: 'solaris-drift-backdrop.jpg',
    palette: ['#0c192c', '#d49a6a', '#64d2ff'], mood: 'scifi', libraryState: 'multi', addedDaysAgo: 42,
  },
  {
    id: 900002, imdbId: 'tt9000002', title: 'The Clockmaker’s Daughter', year: 2026, releaseDate: '2026-02-06', runtime: 126, cert: 'PG-13',
    genres: ['Mystery', 'Drama', 'History'],
    tagline: 'Every mechanism hides a confession.',
    overview: 'In foggy 1890s Edinburgh, an apprentice horologist discovers a coded cipher hidden inside her late father’s astronomical timepiece that links a royal observatory to a missing fortune.',
    voteAverage: 8.4, imdb: 8.3, imdbVotes: 142800, rottenTomatoes: 92, metacritic: 84, popularity: 940,
    directorId: 950006, castIds: [950011, 950014, 950002, 950015],
    posterArt: 'clockmakers-daughter-poster.jpg', backdropArt: 'clockmakers-daughter-backdrop.jpg',
    palette: ['#1a1612', '#c89b54', '#3a5a68'], mood: 'mystery', libraryState: '4k', addedDaysAgo: 68,
  },
  {
    id: 900003, imdbId: 'tt9000003', title: 'Cinder Protocol', year: 2026, releaseDate: '2026-05-22', runtime: 132, cert: 'R',
    genres: ['Action', 'Thriller', 'Crime'],
    tagline: 'Burn the ledger before the city wakes.',
    overview: 'When an intelligence archivist uncovers a rogue blackout grid wired beneath six European capitals, a disavowed field operative has twelve rain-soaked hours to dismantle the failsafe.',
    voteAverage: 8.2, imdb: 8.1, imdbVotes: 198400, rottenTomatoes: 89, metacritic: 79, popularity: 965,
    directorId: 950016, castIds: [950009, 950004, 950020, 950012],
    posterArt: 'cinder-protocol-poster.jpg', backdropArt: 'cinder-protocol-backdrop.jpg',
    palette: ['#0f1722', '#ff6b35', '#4cc9f0'], mood: 'action', libraryState: 'downloading', addedDaysAgo: 2,
  },
  {
    id: 900004, imdbId: 'tt9000004', title: 'Verdant', year: 2025, releaseDate: '2025-11-19', runtime: 108, cert: 'PG',
    genres: ['Animation', 'Adventure', 'Family', 'Fantasy'],
    tagline: 'Some guardians sleep until the forest calls.',
    overview: 'A curious lantern-keeper and an awakened mossy stone colossus cross sunken aqueducts and cloud-ringed valleys to restore a fading botanical sanctuary.',
    voteAverage: 8.7, imdb: 8.6, imdbVotes: 164900, rottenTomatoes: 97, metacritic: 91, popularity: 915,
    directorId: 950021, castIds: [950017, 950008, 950018, 950014],
    posterArt: 'verdant-poster.jpg',
    palette: ['#132a13', '#80ed99', '#ffd166'], mood: 'animated', libraryState: '4k', addedDaysAgo: 112,
  },
  {
    id: 900005, imdbId: 'tt9000005', title: 'Midnight Expressway', year: 2025, releaseDate: '2025-09-12', runtime: 114, cert: 'R',
    genres: ['Crime', 'Thriller', 'Action'],
    tagline: 'No speed limit. No turning back.',
    overview: 'A retired precision getaway driver takes one last coastal run along a neon-lit cliffside highway to clear his sister’s debt—only to realize the passenger in his back seat is the witness everyone is hunting.',
    voteAverage: 8.0, imdb: 7.9, imdbVotes: 121500, rottenTomatoes: 86, metacritic: 77, popularity: 880,
    directorId: 950010, castIds: [950005, 950017, 950009, 950022],
    posterArt: 'midnight-expressway-poster.jpg',
    palette: ['#120826', '#ff2a85', '#00f5d4'], mood: 'noir', libraryState: '1080p', addedDaysAgo: 145,
  },
  {
    id: 900006, imdbId: 'tt0063350', title: 'Night of the Living Dead', year: 1968, releaseDate: '1968-10-01', runtime: 96, cert: 'R',
    genres: ['Horror', 'Thriller'],
    tagline: 'They keep coming back in a bloodthirsty lust for human flesh.',
    overview: 'A ragtag group of Pennsylvanians barricade themselves in an old farmhouse to remain safe from a horde of flesh-eating ghouls ravaging the East Coast. Verified public-domain 4K archival restoration.',
    voteAverage: 7.9, imdb: 7.8, imdbVotes: 146000, rottenTomatoes: 96, metacritic: 89, popularity: 820,
    directorId: 950016, castIds: [950012, 950004, 950007, 950014],
    posterArt: 'night-of-the-living-dead-poster.jpg',
    palette: ['#101216', '#94a3b8', '#e2e8f0'], mood: 'classic', libraryState: '4k', addedDaysAgo: 260, publicDomain: true,
  },
  {
    id: 900007, imdbId: 'tt0056923', title: 'Charade', year: 1963, releaseDate: '1963-12-05', runtime: 113, cert: 'PG',
    genres: ['Mystery', 'Thriller', 'Romance', 'Comedy'],
    tagline: 'How do you shave a man who has nothing to hide?',
    overview: 'After Regina Lampert falls for the dashing Peter Joshua on a ski holiday, she returns to Paris to find her husband murdered and three ruthless strangers hunting a missing quarter-million dollars. Public-domain 4K restoration.',
    voteAverage: 8.1, imdb: 7.9, imdbVotes: 88200, rottenTomatoes: 94, metacritic: 83, popularity: 810,
    directorId: 950006, castIds: [950015, 950002, 950014, 950020],
    posterArt: 'charade-poster.jpg',
    palette: ['#2b1315', '#e63946', '#f4a261'], mood: 'classic', libraryState: '4k', addedDaysAgo: 215, publicDomain: true,
  },
  // 4 brand-new AI-generated hero showcase movies
  {
    id: 900008, imdbId: 'tt9000008', title: 'The Meridian Heist', year: 2026, releaseDate: '2026-07-17', runtime: 129, cert: 'PG-13',
    genres: ['Crime', 'Thriller', 'Action'],
    tagline: 'Six carriages. One mountain crossing. Zero second chances.',
    overview: 'A retired railway architect and a master art restorer assemble an unlikely crew to swap a stolen Renaissance manuscript aboard a high-speed alpine sleeper train before it crosses the Swiss border.',
    voteAverage: 8.5, imdb: 8.4, imdbVotes: 91200, rottenTomatoes: 91, metacritic: 82, popularity: 930,
    directorId: 950006, castIds: [950002, 950015, 950005, 950008],
    posterArt: 'poster-meridian-heist.jpg',
    palette: ['#0f1c2e', '#f59e0b', '#60a5fa'], mood: 'action', libraryState: 'discover-only', // requested by Sam!
  },
  {
    id: 900009, imdbId: 'tt9000009', title: 'Aether Station', year: 2026, releaseDate: '2026-04-10', runtime: 138, cert: 'PG-13',
    genres: ['Science Fiction', 'Drama'],
    tagline: 'Gravity is a habit we forgot how to break.',
    overview: 'Aboard the first centrifugal research ring orbiting a tidally locked ocean planet, an acoustic engineer begins recording impossible harmonies rising from the planet’s twilight belt.',
    voteAverage: 8.6, imdb: 8.5, imdbVotes: 112400, rottenTomatoes: 94, metacritic: 86, popularity: 905,
    directorId: 950003, castIds: [950001, 950019, 950012, 950023],
    posterArt: 'poster-aether-station.jpg',
    palette: ['#082032', '#2dd4bf', '#fbbf24'], mood: 'scifi', libraryState: '4k', addedDaysAgo: 54,
  },
  {
    id: 900010, imdbId: 'tt9000010', title: 'Saffron & Rain', year: 2025, releaseDate: '2025-10-17', runtime: 118, cert: 'PG',
    genres: ['Romance', 'Drama'],
    tagline: 'Two seasons, one lantern-lit street.',
    overview: 'An architect restoring a century-old Kyoto teahouse and a travelling food writer cross paths during autumn monsoon season, trading handwritten maps to the city’s hidden kitchens.',
    voteAverage: 8.3, imdb: 8.2, imdbVotes: 76300, rottenTomatoes: 95, metacritic: 87, popularity: 870,
    directorId: 950010, castIds: [950019, 950018, 950015, 950008],
    posterArt: 'poster-saffron-rain.jpg',
    palette: ['#1e152a', '#f59e0b', '#f472b6'], mood: 'romance', libraryState: '4k', addedDaysAgo: 86,
  },
  {
    id: 900011, imdbId: 'tt9000011', title: 'Whiteout Protocol', year: 2026, releaseDate: '2026-01-23', runtime: 124, cert: 'R',
    genres: ['Thriller', 'Action', 'Mystery'],
    tagline: 'Forty below zero and no rescue until spring.',
    overview: 'When a polar satellite relay crashes beside an Antarctic ice-core camp, the station’s glaciologist discovers one of the arriving recovery specialists is carrying forged credentials.',
    voteAverage: 8.1, imdb: 8.0, imdbVotes: 104200, rottenTomatoes: 88, metacritic: 78, popularity: 895,
    directorId: 950016, castIds: [950007, 950009, 950004, 950020],
    posterArt: 'poster-whiteout-protocol.jpg',
    palette: ['#0b192c', '#ef4444', '#38bdf8'], mood: 'action', libraryState: '4k', addedDaysAgo: 74,
  },
];

// 61 additional modern fictional films + select color public-domain classics (total 72 movies!)
const EXTRA_MOVIE_SPECS: [
  string, number, number, TourMovie['cert'], string[], TourMovie['mood'],
  [string, string, string], number, string, string, TourMovie['libraryState']?, boolean?
][] = [
  ['The Paper Harbor', 2025, 116, 'PG-13', ['Drama', 'Mystery'], 'mystery', ['#12263a', '#64d2ff', '#f4a261'], 8.1, 'Every letter carries a tide.', 'A maritime archivist in Halifax pieces together decades of unsent lighthouse logs to clear her grandfather’s name.', '1080p'],
  ['Echoes of Kestrel', 2025, 131, 'PG-13', ['Science Fiction', 'Thriller'], 'scifi', ['#0e1525', '#7d7aff', '#22d3ee'], 8.3, 'Memory is a fragile orbit.', 'After a solar flare wipes satellite archives across the northern hemisphere, an analog tape restorer uncovers a broadcast sent two days from the future.', '4k'],
  ['Neon Monsoon', 2024, 121, 'R', ['Crime', 'Thriller'], 'noir', ['#190b28', '#ec4899', '#38bdf8'], 7.9, 'The rain never washes the debt away.', 'In storm-drenched Singapore, a sound designer recording city ambience accidentally captures a high-stakes syndicate handoff.', '4k'],
  ['Crown of Salt', 2024, 142, 'R', ['Drama', 'History'], 'drama', ['#1b2028', '#d97706', '#94a3b8'], 8.4, 'Empires rise where the sea turns cold.', 'Rival shipbuilding families clash across a brutal North Sea winter as steam threatens to end the age of sail.', '4k'],
  ['Hollow Star', 2026, 134, 'PG-13', ['Science Fiction', 'Adventure'], 'scifi', ['#090d1f', '#a855f7', '#38bdf8'], 8.2, 'Light travels forever. Secrets don’t.', 'A salvage pilot hired to tow a decommissioned colony beacon discovers a dormant biosphere flourishing inside its hull.', 'wanted'],
  ['Velvet Alibi', 2024, 109, 'PG-13', ['Mystery', 'Comedy', 'Crime'], 'comedy', ['#2a1026', '#f472b6', '#fbbf24'], 7.8, 'Everyone at the gala has the same story.', 'When a priceless jazz acetate vanishes during a charity auction, an observant hotel concierge outsmarts three competing detectives.', '1080p'],
  ['Copper Sky', 2023, 127, 'PG-13', ['Adventure', 'Drama'], 'drama', ['#2c1810', '#ea580c', '#fde047'], 8.0, 'Across the red plateau, only grit survives.', 'Two estranged bush pilots reunite to ferry emergency medical supplies across an active volcanic dust storm in the Outback.', '1080p'],
  ['The Silent Cartographer', 2025, 119, 'PG', ['Drama', 'Adventure'], 'drama', ['#10252b', '#2dd4bf', '#eab308'], 8.2, 'Draw the edge of the known world.', 'A deaf mapmaker joins an expedition charting Iceland’s shifting glacial rivers and discovers an uncharted geothermal valley.', '4k'],
  ['Glass Meridian', 2024, 115, 'R', ['Thriller', 'Mystery'], 'noir', ['#111827', '#60a5fa', '#e2e8f0'], 7.7, 'Watch the reflection, not the glass.', 'An insurance investigator auditing a luxury alpine glass villa realizes every guest’s testimony contradicts the building’s security logs.', '720p'],
  ['Lanterns Over Lisbon', 2025, 106, 'PG', ['Romance', 'Comedy'], 'romance', ['#2b1421', '#fb923c', '#f472b6'], 7.9, 'Lost luggage. Found summer.', 'A cellist and a street photographer accidentally trade identical instrument cases at Lisbon airport and spend forty-eight hours chasing each other across the tram lines.', '1080p'],
  ['Iron Orchard', 2023, 122, 'R', ['Crime', 'Drama'], 'drama', ['#1e1b18', '#b45309', '#84cc16'], 7.6, 'Roots run deeper than rust.', 'Three siblings defending their family’s heritage cider farm uncover a county land-lease scheme tied to an old rail line.', '1080p'],
  ['Cloud Atlas of Paper', 2024, 98, 'G', ['Animation', 'Family', 'Fantasy'], 'animated', ['#172554', '#93c5fd', '#fcd34d'], 8.5, 'Fold a wing and chase the wind.', 'An imaginative bookbinder’s child brings origami birds to life to return a stray star before the winter solstice.', '4k'],
  ['Subzero Express', 2025, 118, 'PG-13', ['Action', 'Thriller'], 'action', ['#0c1b33', '#38bdf8', '#f87171'], 7.8, 'Keep the engines warm or nobody makes the border.', 'A trans-Siberian freight engineer must keep an emergency medical train moving through an ice-choked pass after saboteurs cut the communications line.', '4k'],
  ['The Seventh Violin', 2023, 124, 'PG', ['Drama', 'Mystery'], 'mystery', ['#231518', '#d97706', '#f8fafc'], 8.1, 'One instrument remembers every hand.', 'A conservatory luthier authenticating a 300-year-old violin uncovers hidden signatures left by musicians who sheltered it during wartime.', '1080p'],
  ['Boreal Drift', 2026, 112, 'PG-13', ['Documentary', 'Adventure'], 'doc', ['#082f49', '#34d399', '#38bdf8'], 8.6, 'Twelve months beneath the green sky.', 'Shot on large-format 65mm lenses, an intimate portrait of the scientists, bush pilots, and reindeer herders living above the Arctic Circle.', '4k'],
  ['Sable Harbor', 2024, 117, 'R', ['Crime', 'Mystery'], 'noir', ['#0f172a', '#6366f1', '#94a3b8'], 7.5, 'Low tide brings everything back.', 'A retired salvage diver investigates a sunken ferry that resurfaces after a record coastal storm.', '720p'],
  ['Amber Horizon', 2025, 136, 'PG-13', ['Science Fiction', 'Drama'], 'scifi', ['#2b150c', '#f59e0b', '#64d2ff'], 8.3, 'The sun sets once every forty days.', 'Colonists on a slow-rotating desert moon race to repair a solar mirror array before a two-week freeze blankets their valley.', '4k'],
  ['The Night Baker', 2024, 102, 'PG', ['Comedy', 'Drama'], 'comedy', ['#2c1c12', '#fbbf24', '#fb7185'], 8.0, 'Warm bread cures most midnight secrets.', 'In a sleepy Montreal neighborhood, a 3 a.m. sourdough bakery becomes the unofficial confessional for night-shift nurses, cabbies, and insomniac poets.', '1080p'],
  ['Shadow of the Viaduct', 2023, 128, 'R', ['Thriller', 'Crime'], 'noir', ['#14141f', '#818cf8', '#f43f5e'], 7.9, 'Follow the money under the stone.', 'A structural inspector discovers unauthorized vaults built inside a historic metro viaduct—and someone is willing to kill to keep them sealed.', '1080p'],
  ['Starlight Regatta', 2025, 104, 'G', ['Animation', 'Adventure', 'Family'], 'animated', ['#0f172a', '#64d2ff', '#c084fc'], 8.4, 'Sail the sky-sea by lantern light.', 'Two young siblings enter a floating airship race across bioluminescent cloud islands to save their grandfather’s shipyard.', '4k'],
  ['Red Cedar Winter', 2024, 115, 'PG-13', ['Drama', 'Thriller'], 'drama', ['#14281d', '#ef4444', '#d1d5db'], 7.8, 'Silence in the timberline.', 'A forest ranger stationed in a remote Pacific Northwest lookout tower tracks a fugitive hiding along an abandoned logging trail.', '1080p'],
  ['The Glass Orchestrator', 2025, 129, 'PG-13', ['Drama', 'Mystery'], 'mystery', ['#19142b', '#c084fc', '#38bdf8'], 8.2, 'Conducting chaos on opening night.', 'Hours before a landmark symphony hall debut, the guest conductor vanishes, leaving behind an annotated score pointing to a decades-old plagiarism scandal.', '4k'],
  ['Vesper Nine', 2026, 141, 'PG-13', ['Science Fiction', 'Action'], 'scifi', ['#0b1021', '#3b82f6', '#ec4899'], 8.1, 'Every jump costs a memory.', 'Courier pilots running quantum relays between outer asteroids uncover a corporate protocol rewriting crew logs after every transit.', 'upcoming'],
  ['The Cinnamon Road', 2023, 114, 'PG', ['Adventure', 'Comedy', 'Drama'], 'comedy', ['#381c0f', '#f97316', '#facc15'], 7.7, 'Three cousins. One vintage van. Four thousand kilometers.', 'Three bickering cousins drive their late grandmother’s spice truck from Tangier to Lisbon to deliver a promised family recipe book.', '1080p'],
  ['Obsidian Tide', 2024, 111, 'R', ['Horror', 'Mystery'], 'horror', ['#090c10', '#14b8a6', '#e11d48'], 7.6, 'Don’t answer the foghorn twice.', 'Marine biologists restoring a volcanic island lighthouse discover an ancient acoustic phenomenon echoing beneath the basalt cliffs.', '1080p'],
  ['Silver Nitrate', 2025, 123, 'PG-13', ['Mystery', 'Drama'], 'mystery', ['#1f1c1a', '#e5e7eb', '#f59e0b'], 8.3, 'The lost reel was never meant to be projected.', 'A film archivist restoring boxes of 1950s nitrate reels uncovers an unreleased thriller whose ending mirrors an unsolved Parisian heist.', '4k'],
  ['Harbor of Ghosts', 2023, 108, 'PG-13', ['Fantasy', 'Drama'], 'fantasy', ['#101e2b', '#67e8f9', '#a78bfa'], 7.8, 'Only the ferryman knows the fare.', 'Every autumn equinox, a misty Breton port welcomes ships from a century ago for a single night of unfinished farewells.', '1080p'],
  ['Velocity Zero', 2024, 119, 'PG-13', ['Action', 'Thriller'], 'action', ['#111827', '#f97316', '#38bdf8'], 7.9, 'One lap. No margin.', 'An aerodynamics engineer uncovers telemetry tampering inside a championship endurance racing team on the eve of a 24-hour race.', '4k'],
  ['The Mossy Kingdom', 2023, 94, 'G', ['Animation', 'Family'], 'animated', ['#112a1d', '#4ade80', '#fde047'], 8.2, 'Small heroes grow tall.', 'A fearless field mouse and a retired clockwork beetle journey across a botanical conservatory to rescue the autumn seed vault.', '1080p'],
  ['Quiet Thunder', 2025, 126, 'PG-13', ['Drama', 'History'], 'drama', ['#1e2229', '#60a5fa', '#fbbf24'], 8.1, 'Before the forecast, there were watchers.', 'The gripping story of the pioneering meteorologists who built the first storm-tracking radar network across the Great Plains.', '4k'],
  ['Cobalt Mirage', 2024, 116, 'R', ['Action', 'Crime'], 'noir', ['#0c1c36', '#3b82f6', '#fb7185'], 7.6, 'Trust the shadow, never the sun.', 'A diplomatic courier stranded in Marseille teams up with a sharp local mechanic to recover a stolen encryption cipher.', '1080p'],
  ['The Bookshop on Pier Seven', 2025, 105, 'PG', ['Romance', 'Drama'], 'romance', ['#1d283a', '#fbbf24', '#93c5fd'], 8.0, 'Every tide leaves a story behind.', 'A marine librarian inherits a floating secondhand bookshop and sparks an unexpected rivalry—and romance—with the harbor’s outspoken ferry captain.', '1080p'],
  ['Helios Falling', 2026, 145, 'PG-13', ['Science Fiction', 'Thriller'], 'scifi', ['#1c1108', '#fb923c', '#38bdf8'], 8.5, 'Catch the fire before it hits the sea.', 'Engineers race against orbital decay to steer a decommissioned solar power station safely past a crowded shipping corridor.', 'wanted'],
  ['The Alabaster Room', 2023, 107, 'R', ['Horror', 'Thriller'], 'horror', ['#18181b', '#e4e4e7', '#ef4444'], 7.4, 'Every door opens inward.', 'An architectural photographer hired to document a sealed modernist mansion realizes the floorplan changes slightly in every developed print.', '1080p'],
  ['Tidewater Waltz', 2024, 112, 'PG', ['Drama', 'Romance'], 'romance', ['#162433', '#7dd3fc', '#fda4af'], 7.9, 'Two summers, one coastal orchestra.', 'During a coastal chamber music festival, two rival violinists are paired to premiere a rediscovered seaside concerto.', '1080p'],
  ['Ironclad Meridian', 2025, 134, 'PG-13', ['Adventure', 'History'], 'drama', ['#1a202c', '#94a3b8', '#f59e0b'], 8.0, 'Steam, steel, and open water.', 'Engineers race to lay the first deep-sea telegraph cable across a stormy North Atlantic trench.', '4k'],
  ['The Rooftop Astronomer', 2024, 101, 'PG', ['Comedy', 'Drama', 'Family'], 'comedy', ['#111827', '#818cf8', '#fde047'], 8.3, 'Look up from the fifth floor.', 'A retired physics teacher convinces her entire apartment building to turn off their lights for one night so a neighborhood kid can see a passing comet.', '1080p'],
  ['Crimson Telegraph', 2023, 118, 'PG-13', ['Mystery', 'Thriller'], 'mystery', ['#2b1116', '#f43f5e', '#fbbf24'], 7.8, 'The message arrived before the train left.', 'In 1928 Vienna, a night telegraph operator intercepts a coded warning about a diplomatic summit and must find the sender before dawn.', '1080p'],
  ['Driftwood Symphony', 2025, 96, 'G', ['Documentary', 'Music'], 'doc', ['#152526', '#2dd4bf', '#fde68a'], 8.4, 'Instruments built from the sea.', 'A radiant documentary following coastal luthiers who craft acoustic cellos and guitars entirely from reclaimed Pacific storm timber.', '4k'],
  ['The Glass Canyon', 2024, 125, 'PG-13', ['Action', 'Adventure'], 'action', ['#291811', '#f97316', '#38bdf8'], 7.7, 'Hold the line above the drop.', 'Search-and-rescue climbers navigate a treacherous desert slot canyon during a flash-flood warning to reach a stranded geology team.', '1080p'],
  ['Nightshade Express', 2023, 113, 'R', ['Mystery', 'Crime'], 'noir', ['#121226', '#a855f7', '#fbbf24'], 7.8, 'Every passenger bought a one-way ticket.', 'A sharp-tongued railway detective investigates a poisoned botanist aboard an overnight sleeper crossing the Carpathians.', '720p'],
  ['Aurora Builders', 2025, 109, 'PG', ['Documentary', 'Science Fiction'], 'doc', ['#0a192f', '#34d399', '#818cf8'], 8.2, 'Designing cities for the dark winter.', 'Architects in Tromsø, Reykjavík, and Sapporo reimagine public transit, glass greenhouses, and warm light for sub-arctic life.', '4k'],
  ['The Brass Key', 2024, 117, 'PG', ['Fantasy', 'Adventure', 'Family'], 'fantasy', ['#231a10', '#eab308', '#60a5fa'], 8.1, 'Every lock opens a different century.', 'A young museum apprentice discovers a brass skeleton key that turns back rooms of the National Gallery to the day each painting was finished.', '4k'],
  ['Parallel Streets', 2025, 115, 'PG-13', ['Science Fiction', 'Romance'], 'scifi', ['#1a1333', '#c084fc', '#64d2ff'], 8.2, 'Same city. Two footsteps apart.', 'Two strangers commuting on opposite tram lines realize their reflections occasionally swap into a gentler alternate version of their city.', '4k'],
  ['Salt & Juniper', 2023, 108, 'PG', ['Comedy', 'Drama'], 'comedy', ['#142822', '#4ade80', '#fb923c'], 7.9, 'Open the kitchen before the tourists arrive.', 'A burnt-out London sous-chef moves to a windy Scottish island to help her uncle save his tiny seaside bistro.', '1080p'],
  ['The Obsidian Vault', 2024, 129, 'PG-13', ['Crime', 'Thriller'], 'action', ['#11131a', '#64d2ff', '#f59e0b'], 8.0, 'Break in without leaving a single fingerprint.', 'A cybersecurity auditor hired to test an impenetrable Zurich data vault realizes her client is using her audit to mask an insider heist.', '4k'],
  ['Paper Lantern Detective', 2025, 99, 'PG', ['Animation', 'Mystery', 'Family'], 'animated', ['#251324', '#fb7185', '#fde047'], 8.4, 'No clue is too tiny in Old Town.', 'A resourceful young calligraphy student and her overly dramatic cat solve whimsical neighborhood mysteries across a bustling lantern market.', '4k'],
  ['Winter in Valoria', 2024, 138, 'PG-13', ['Fantasy', 'Adventure'], 'fantasy', ['#0e1b2c', '#38bdf8', '#f59e0b'], 8.1, 'Before the ashes, there was ice.', 'A standalone feature prequel exploring the frozen northern treaty that forged the mountain realms a century before the siege.', '4k'],
  ['The Last Lighthouse Keeper', 2023, 114, 'PG', ['Drama'], 'drama', ['#0f2027', '#94a3b8', '#facc15'], 8.3, 'Keep the beam turning until morning.', 'On the final week before automation replaces a century-old Newfoundland lighthouse, its veteran keeper welcomes an apprentice journalist.', '1080p'],
  ['Kinetic Drift', 2025, 116, 'PG-13', ['Action', 'Science Fiction'], 'action', ['#0c1222', '#22d3ee', '#f43f5e'], 7.8, 'Outrun the pulse.', 'Zero-gravity courier racers compete across orbital junkyards until an illegal syndicate hijacks the championship course.', '1080p'],
  // Select verified public-domain classics (adds rich cinema heritage alongside modern originals!)
  ['His Girl Friday', 1940, 92, 'PG', ['Comedy', 'Drama', 'Romance'], 'classic', ['#241c15', '#fbbf24', '#e5e7eb'], 8.0, 'Fast talk, faster deadlines.', 'A scheming newspaper editor pulls every trick in the book to keep his ace reporter—and ex-wife—from remarrying and leaving the newsroom. Public-domain restoration.', '1080p', true],
  ['The 39 Steps', 1935, 86, 'PG', ['Thriller', 'Mystery'], 'classic', ['#151b26', '#94a3b8', '#f87171'], 7.9, 'Handcuffed to a stranger on the run across Scotland.', 'A London bystander becomes entangled in an international espionage ring and races across the Scottish Highlands to clear his name. Public-domain restoration.', '1080p', true],
  ['Metropolis', 1927, 153, 'PG', ['Science Fiction', 'Drama'], 'classic', ['#1a1714', '#eab308', '#94a3b8'], 8.3, 'The mediator between head and hands must be the heart.', 'In a towering futuristic city sharply divided between planners and subterranean workers, the city master’s son discovers a hidden world below. Public-domain restoration.', '4k', true],
  ['House on Haunted Hill', 1959, 75, 'PG', ['Horror', 'Mystery'], 'classic', ['#1a101d', '#a855f7', '#fbbf24'], 7.2, 'Spend one night. Collect ten thousand dollars.', 'An eccentric millionaire offers five strangers a fortune if they survive a locked-in night at a notorious mansion. Public-domain restoration.', '1080p', true],
  ['Carnival of Souls', 1962, 78, 'PG', ['Horror', 'Mystery'], 'classic', ['#111820', '#67e8f9', '#cbd5e1'], 7.4, 'Drawn to the abandoned pavilion by the lake.', 'After surviving a mysterious bridge accident, a young church organist finds herself pulled toward an eerie deserted lakeside carnival. Public-domain restoration.', '1080p', true],
  // Plex-only unmatched films (6 titles so Home & Settings show "6 titles on Living Room Plex aren't in your library yet"!)
  ['Northbound Signal', 2025, 118, 'PG-13', ['Thriller', 'Mystery'], 'noir', ['#102030', '#60a5fa', '#fbbf24'], 7.9, 'The train never stopped at mile forty.', 'A freight dispatcher traces an unscheduled midnight locomotive across northern Ontario.', 'plex-only'],
  ['Amber Conservatory', 2024, 106, 'PG', ['Drama', 'Romance'], 'romance', ['#231a12', '#f59e0b', '#86efac'], 8.0, 'Winter blooms behind curved glass.', 'Two botanists compete to preserve a rare orchid collection before a historic conservatory closes.', 'plex-only'],
  ['Drift Protocol', 2025, 124, 'PG-13', ['Science Fiction', 'Action'], 'scifi', ['#0d1829', '#38bdf8', '#c084fc'], 8.1, 'Gravity fails at the edge of the ring.', 'An orbital traffic controller talks a damaged shuttle home using only visual star charts.', 'plex-only'],
  ['The Porcelain Compass', 2024, 111, 'PG', ['Adventure', 'Mystery'], 'mystery', ['#1b2430', '#93c5fd', '#fcd34d'], 7.8, 'Every shard points east.', 'An antique restorer follows clues inside a broken compass across four coastal museums.', 'plex-only'],
  ['Saffron Express', 2023, 103, 'PG', ['Comedy', 'Adventure'], 'comedy', ['#2e150c', '#fb923c', '#fde047'], 7.7, 'Dinner service starts at sixty miles an hour.', 'A chaotic dining-car crew attempts to earn a prestigious culinary award aboard a scenic cross-country train.', 'plex-only'],
  ['Tidepool Chronicles', 2025, 92, 'G', ['Documentary', 'Family'], 'doc', ['#082c38', '#2dd4bf', '#38bdf8'], 8.5, 'Tiny oceans between the rocks.', 'Macro cinematography revealing the dazzling secret drama of Pacific Northwest intertidal ecosystems.', 'plex-only'],
];

export const MOVIES: TourMovie[] = [
  ...FEATURED_MOVIES,
  ...EXTRA_MOVIE_SPECS.map((s, idx): TourMovie => {
    const id = 900012 + idx;
    const [title, year, runtime, cert, genres, mood, palette, rating, tagline, overview, libraryState, pd] = s;
    const month = String(((idx * 3) % 12) + 1).padStart(2, '0');
    const day = String(((idx * 7) % 26) + 1).padStart(2, '0');
    const directors = PEOPLE.filter((p) => p.department === 'Directing' || p.department === 'Writing');
    const actors = PEOPLE.filter((p) => p.department === 'Acting');
    const castIds = [0, 1, 2, 3].map((k) => actors[(idx * 3 + k * 5) % actors.length]!.id);
    const rt = Math.min(99, Math.max(64, Math.round(rating * 10 + ((idx % 7) - 2))));
    const mc = Math.min(95, Math.max(60, Math.round(rating * 10 - 3 + ((idx % 5) - 2))));
    return {
      id,
      imdbId: `tt${id}`,
      title,
      year,
      releaseDate: `${year}-${month}-${day}`,
      runtime,
      cert,
      genres,
      overview,
      tagline,
      voteAverage: rating,
      imdb: Number((rating - 0.1 + ((idx % 3) * 0.1)).toFixed(1)),
      imdbVotes: 24000 + ((idx * 19381) % 190000),
      rottenTomatoes: rt,
      metacritic: mc,
      popularity: 790 - idx * 6,
      directorId: directors[idx % directors.length]!.id,
      castIds,
      palette,
      mood,
      libraryState: libraryState ?? (idx % 3 === 0 ? '4k' : '1080p'),
      addedDaysAgo: 10 + ((idx * 17) % 320),
      publicDomain: pd,
    };
  }),
];

// ---------- 64 TV Shows (4 Website Originals + 4 New AI Originals + 56 Modern Fictional Series) ----------
const FEATURED_SHOWS: TourShow[] = [
  {
    id: 910001, imdbId: 'tt9100001', tvdbId: 910001, title: 'Glass Harbor', year: 2025, firstAirDate: '2025-01-19',
    status: 'Returning Series', cert: 'TV-MA', network: 'Nordic Stream',
    genres: ['Mystery', 'Crime', 'Drama'],
    tagline: 'Every manifest leaves a trace in the fog.',
    overview: 'Along a rain-swept fjord port, maritime auditor Henrik Solberg uncovers a vanished cargo manifest linking a landmark waterfront glass tower to a decade-old shipping disappearance.',
    voteAverage: 9.1, imdb: 9.1, imdbVotes: 186400, rottenTomatoes: 96, metacritic: 88, popularity: 990,
    seasons: 2, epsPerSeason: 8, episodeRuntime: 54, creatorId: 950013, castIds: [950007, 950004, 950002, 950020],
    posterArt: 'glass-harbor-poster.jpg', backdropArt: 'glass-harbor-backdrop.jpg',
    palette: ['#0c1c2c', '#60a5fa', '#fbbf24'], mood: 'noir', libraryState: 'partial', addedDaysAgo: 58,
  },
  {
    id: 910002, imdbId: 'tt9100002', tvdbId: 910002, title: 'Orbital Nine', year: 2026, firstAirDate: '2026-01-12',
    status: 'Returning Series', cert: 'TV-14', network: 'Meridian TV',
    genres: ['Sci-Fi & Fantasy', 'Drama', 'Mystery'],
    tagline: 'Nine rings. Zero margin for error.',
    overview: 'Engineers, diplomats, and freight crews living aboard Earth’s ninth geostationary transit ring navigate fragile alliances when an unknown anomaly alters the station’s orbital clock.',
    voteAverage: 8.8, imdb: 8.7, imdbVotes: 134900, rottenTomatoes: 94, metacritic: 85, popularity: 960,
    seasons: 2, epsPerSeason: 8, episodeRuntime: 52, creatorId: 950003, castIds: [950001, 950012, 950008, 950023],
    posterArt: 'orbital-nine-poster.jpg',
    palette: ['#0a1324', '#64d2ff', '#a78bfa'], mood: 'scifi', libraryState: '4k', addedDaysAgo: 72,
  },
  {
    id: 910003, imdbId: 'tt9100003', tvdbId: 910003, title: 'The Last Sommelier', year: 2025, firstAirDate: '2025-04-06',
    status: 'Returning Series', cert: 'TV-14', network: 'Lumière',
    genres: ['Drama', 'Comedy'],
    tagline: 'Every bottle holds a vintage worth fighting for.',
    overview: 'After inheriting a debt-ridden Lyon cellar with an undocumented century-old vault, an uncompromising master sommelier trains a chaotic kitchen crew to rebuild a legendary dining room.',
    voteAverage: 8.6, imdb: 8.6, imdbVotes: 118200, rottenTomatoes: 95, metacritic: 87, popularity: 935,
    seasons: 2, epsPerSeason: 8, episodeRuntime: 42, creatorId: 950024, castIds: [950005, 950015, 950014, 950022],
    posterArt: 'last-sommelier-poster.jpg',
    palette: ['#261414', '#d97706', '#f43f5e'], mood: 'drama', libraryState: 'partial', addedDaysAgo: 84,
  },
  {
    id: 910004, imdbId: 'tt9100004', tvdbId: 910004, title: 'Ashes of Valoria', year: 2026, firstAirDate: '2026-02-22',
    status: 'Returning Series', cert: 'TV-MA', network: 'Crown+',
    genres: ['Sci-Fi & Fantasy', 'Action & Adventure', 'Drama'],
    tagline: 'From stone and ember, a kingdom chooses.',
    overview: 'Across the volcanic highland citadels of Valoria, a reluctant cartographer-knight and an exiled guild archivist race to prevent a succession war fueled by ancient forge-fire.',
    voteAverage: 8.7, imdb: 8.6, imdbVotes: 152000, rottenTomatoes: 91, metacritic: 82, popularity: 950,
    seasons: 1, epsPerSeason: 10, episodeRuntime: 58, creatorId: 950016, castIds: [950009, 950011, 950020, 950023],
    posterArt: 'ashes-of-valoria-poster.jpg',
    palette: ['#1d1824', '#f97316', '#60a5fa'], mood: 'fantasy', libraryState: '4k', addedDaysAgo: 38,
  },
  // 4 brand-new AI-generated showcase TV series
  {
    id: 910005, imdbId: 'tt9100005', tvdbId: 910005, title: 'Saltwater Crown', year: 2026, firstAirDate: '2026-06-14',
    status: 'Returning Series', cert: 'TV-MA', network: 'North Sea TV',
    genres: ['Crime', 'Drama'],
    tagline: 'Whoever rules the harbor owns the coast.',
    overview: 'Three generations of a coastal fishing dynasty fight to keep their harbor independent when a consortium moves in to privatize the North Atlantic shipping lanes.',
    voteAverage: 8.5, imdb: 8.4, imdbVotes: 74500, rottenTomatoes: 93, metacritic: 84, popularity: 920,
    seasons: 1, epsPerSeason: 8, episodeRuntime: 54, creatorId: 950024, castIds: [950002, 950004, 950007, 950018],
    posterArt: 'poster-saltwater-crown.jpg',
    palette: ['#0f1c26', '#64748b', '#38bdf8'], mood: 'noir', libraryState: 'discover-only', // requested by Jordan!
  },
  {
    id: 910006, imdbId: 'tt9100006', tvdbId: 910006, title: 'Signal Nine', year: 2025, firstAirDate: '2025-09-07',
    status: 'Returning Series', cert: 'TV-14', network: 'Meridian TV',
    genres: ['Sci-Fi & Fantasy', 'Mystery'],
    tagline: 'Listen closely. The desert answers back.',
    overview: 'Technicians maintaining a decommissioned deep-space radio array in New Mexico begin receiving mathematically structured responses that mirror their own private conversations.',
    voteAverage: 8.6, imdb: 8.5, imdbVotes: 92100, rottenTomatoes: 94, metacritic: 86, popularity: 910,
    seasons: 2, epsPerSeason: 8, episodeRuntime: 48, creatorId: 950013, castIds: [950008, 950012, 950019, 950022],
    posterArt: 'poster-signal-nine.jpg',
    palette: ['#0c1528', '#22d3ee', '#a855f7'], mood: 'scifi', libraryState: '4k', addedDaysAgo: 95,
  },
  {
    id: 910007, imdbId: 'tt9100007', tvdbId: 910007, title: 'Emberfall', year: 2026, firstAirDate: '2026-03-01',
    status: 'Returning Series', cert: 'TV-14', network: 'Crown+',
    genres: ['Sci-Fi & Fantasy', 'Action & Adventure'],
    tagline: 'Where the lava meets the river, legends wake.',
    overview: 'Apprentice guildsmiths stationed at a cliffside volcanic citadel uncover a centuries-old treaty binding the mountain clans to an ancient subterranean city.',
    voteAverage: 8.4, imdb: 8.3, imdbVotes: 81300, rottenTomatoes: 90, metacritic: 80, popularity: 890,
    seasons: 1, epsPerSeason: 8, episodeRuntime: 55, creatorId: 950006, castIds: [950017, 950009, 950023, 950014],
    posterArt: 'poster-emberfall.jpg',
    palette: ['#241214', '#fb923c', '#818cf8'], mood: 'fantasy', libraryState: '4k', addedDaysAgo: 46,
  },
  {
    id: 910008, imdbId: 'tt9100008', tvdbId: 910008, title: 'The Quiet Bureau', year: 2025, firstAirDate: '2025-05-11',
    status: 'Returning Series', cert: 'TV-14', network: 'Channel 7',
    genres: ['Mystery', 'Drama', 'Crime'],
    tagline: 'No badges. No press. Just the file.',
    overview: 'Inside an unmarked basement office in Whitehall, a misfit team of retired cryptographers and young analysts quietly defuse diplomatic crises before they ever hit the morning papers.',
    voteAverage: 8.8, imdb: 8.7, imdbVotes: 129400, rottenTomatoes: 97, metacritic: 90, popularity: 925,
    seasons: 2, epsPerSeason: 6, episodeRuntime: 50, creatorId: 950024, castIds: [950014, 950002, 950011, 950015],
    posterArt: 'poster-quiet-bureau.jpg',
    palette: ['#18181f', '#cbd5e1', '#f59e0b'], mood: 'mystery', libraryState: '4k', addedDaysAgo: 120,
  },
];

const EXTRA_SHOW_SPECS: [
  string, number, number, number, number, TourShow['cert'], string, string[], TourShow['mood'],
  [string, string, string], number, string, string, TourShow['libraryState']?
][] = [
  ['Harborline', 2024, 2, 8, 48, 'TV-14', 'Nordic Stream', ['Crime', 'Drama'], 'noir', ['#0f1c2e', '#38bdf8', '#94a3b8'], 8.2, 'Every ferry keeps a schedule.', 'Coast-guard investigators patrol a sprawling archipelago where small-town loyalties complicate every case.', '1080p'],
  ['The Glass Ledger', 2025, 2, 8, 50, 'TV-MA', 'Meridian TV', ['Drama', 'Crime'], 'drama', ['#141824', '#f59e0b', '#60a5fa'], 8.4, 'Follow the audit trail.', 'Forensic accountants inside a Geneva watchdog agency dismantle global shell networks one spreadsheet at a time.', '4k'],
  ['Nightshift Precinct', 2023, 3, 10, 44, 'TV-14', 'Metro One', ['Crime', 'Comedy', 'Drama'], 'comedy', ['#111827', '#818cf8', '#fbbf24'], 8.1, 'The real city starts after midnight.', 'A sharp, warmhearted ensemble following the detectives, dispatchers, and paramedics who keep a downtown precinct running from midnight to dawn.', '1080p'],
  ['Redline Telemetry', 2025, 2, 8, 46, 'TV-14', 'Apex Sports', ['Drama', 'Action & Adventure'], 'action', ['#1f1215', '#ef4444', '#38bdf8'], 8.3, 'Every millisecond has a price.', 'Inside an underdog European racing garage fighting rival factories, stubborn drivers, and brutal budgets.', '4k'],
  ['Skyward Academy', 2024, 3, 10, 24, 'TV-Y7', 'CloudKids', ['Animation', 'Sci-Fi & Fantasy', 'Family'], 'animated', ['#0c1c36', '#64d2ff', '#c084fc'], 8.5, 'Learn to fly above the storm.', 'Cadets at a floating weather-balloon academy learn navigation, friendship, and how to chart uncharted sky currents.', '1080p'],
  ['The Archivist’s Club', 2025, 1, 8, 45, 'TV-PG', 'Lumière', ['Mystery', 'Comedy'], 'mystery', ['#211a14', '#eab308', '#38bdf8'], 8.0, 'Lost objects rarely want to stay lost.', 'Four eccentric museum curators spend their weekends solving the bizarre origins of unclaimed artifacts.', '1080p'],
  ['Starlight Freight', 2024, 2, 8, 50, 'TV-14', 'Meridian TV', ['Sci-Fi & Fantasy', 'Comedy'], 'scifi', ['#0e1528', '#38bdf8', '#fb923c'], 8.2, 'Cargo on time. Questions optional.', 'A mismatched crew aboard a patched-together asteroid tugboat takes odd jobs across the outer belt.', '4k'],
  ['Cedar Creek', 2022, 4, 8, 45, 'TV-PG', 'Pacific', ['Drama', 'Family'], 'drama', ['#132a1d', '#4ade80', '#fbbf24'], 7.9, 'Home is where the pines meet the river.', 'A small British Columbia timber town reinvents itself around eco-tourism, craft cider, and multi-generational family drama.', '1080p'],
  ['Velvet Precinct', 2024, 2, 8, 52, 'TV-MA', 'Channel 7', ['Crime', 'Mystery'], 'noir', ['#220f26', '#ec4899', '#818cf8'], 8.1, 'Jazz, rain, and cold cases.', 'In 1974 Montreal, a jazz-loving detective and a sharp investigative journalist untangle a web of municipal corruption.', '4k'],
  ['Quantum Kitchen', 2025, 2, 10, 32, 'TV-PG', 'Lumière', ['Comedy'], 'comedy', ['#261510', '#f97316', '#facc15'], 8.3, 'Thirty minutes to plate perfection.', 'A chaotic, big-hearted workplace comedy set inside a beloved neighborhood ramen shop trying to survive overnight viral fame.', '1080p'],
  ['Iron Frontier', 2023, 2, 8, 56, 'TV-MA', 'Crown+', ['Drama', 'Action & Adventure'], 'drama', ['#241811', '#d97706', '#94a3b8'], 8.2, 'Steel rails across untamed country.', 'Surveyors, homesteaders, and rival rail barons collide during the building of a mountain pass railway in 1882.', '4k'],
  ['Deepwater Nine', 2025, 1, 8, 50, 'TV-14', 'Nordic Stream', ['Sci-Fi & Fantasy', 'Mystery'], 'scifi', ['#061c2b', '#22d3ee', '#3b82f6'], 8.4, 'Four miles below the surface, nobody hears the hull.', 'Oceanographers aboard a permanent abyssal habitat investigate bioluminescent structures migrating toward their thermal vent.', '4k'],
  ['Paper Crowns', 2024, 2, 8, 48, 'TV-14', 'Channel 7', ['Drama', 'Comedy'], 'drama', ['#1e1b2e', '#c084fc', '#fbbf24'], 8.0, 'Print is dead. Nobody told the newsroom.', 'A fiercely independent local newspaper fights to stay afloat while breaking stories bigger than the city itself.', '1080p'],
  ['The Botanist’s Almanac', 2025, 1, 6, 48, 'TV-PG', 'EarthView', ['Documentary'], 'doc', ['#0f291e', '#34d399', '#fde047'], 8.7, 'Six seasons of living architecture.', 'Lush 4K natural history exploring rare alpine gardens, cloud forests, and desert blooms around the globe.', '4k'],
  ['Echo Protocol', 2024, 2, 8, 49, 'TV-MA', 'Meridian TV', ['Thriller', 'Sci-Fi & Fantasy'], 'scifi', ['#0c1220', '#6366f1', '#22d3ee'], 8.1, 'Every backup leaves a shadow.', 'Cybersecurity responders trace a self-healing AI worm through critical maritime infrastructure.', '4k'],
  ['The Clockwork Detective', 2023, 3, 10, 22, 'TV-Y7', 'CloudKids', ['Animation', 'Mystery', 'Family'], 'animated', ['#1f1912', '#f59e0b', '#60a5fa'], 8.4, 'Wind the spring and find the clue.', 'A clever brass automaton and his young inventor solve whimsical steampunk mysteries across a rooftop city.', '1080p'],
  ['Frostline', 2025, 2, 8, 52, 'TV-MA', 'Nordic Stream', ['Crime', 'Thriller'], 'noir', ['#0d1b2a', '#93c5fd', '#ef4444'], 8.3, 'Tracks vanish fast in Lapland.', 'A Swedish border detective and a Finnish wildlife ranger join forces during the darkest month of polar night.', '4k'],
  ['Sunlit Terrace', 2024, 2, 10, 30, 'TV-PG', 'Lumière', ['Comedy', 'Drama'], 'comedy', ['#2a1a12', '#fb923c', '#f472b6'], 8.0, 'Good neighbors are hard to keep.', 'Four wildly different tenants share a crumbling Lisbon courtyard building and a very opinionated landlord.', '1080p'],
  ['Meridian Watch', 2023, 3, 8, 46, 'TV-14', 'Apex', ['Action & Adventure', 'Drama'], 'action', ['#0e2230', '#38bdf8', '#f59e0b'], 7.9, 'First out in force ten gales.', 'Search-and-rescue helicopter crews stationed along the rugged Irish coast answer calls nobody else can reach.', '720p'],
  ['The Alchemist’s Street', 2025, 1, 8, 54, 'TV-14', 'Crown+', ['Sci-Fi & Fantasy', 'Mystery'], 'fantasy', ['#1d1429', '#a855f7', '#fbbf24'], 8.2, 'Prague keeps its oldest doors locked.', 'In an alternate 1905 Prague, an apprentice clockmaker discovers a secret guild preserving impossible inventions.', '4k'],
  ['Blue Hour Radio', 2024, 2, 8, 36, 'TV-14', 'Metro One', ['Drama', 'Comedy'], 'drama', ['#101829', '#60a5fa', '#c084fc'], 8.1, 'Live from the 14th floor until sunrise.', 'The hosts, producers, and late-night callers of an independent community radio station fighting to keep their frequency alive.', '1080p'],
  ['Tide & Timber', 2025, 2, 6, 44, 'TV-PG', 'EarthView', ['Documentary'], 'doc', ['#152520', '#4ade80', '#93c5fd'], 8.5, 'Crafted by hand for a hundred winters.', 'Master wooden boatbuilders from Maine, Norway, and Japan restore classic sailing vessels from raw cedar.', '4k'],
  ['Vanguard Seven', 2024, 2, 8, 48, 'TV-14', 'Meridian TV', ['Sci-Fi & Fantasy', 'Action & Adventure'], 'scifi', ['#0b132b', '#38bdf8', '#f43f5e'], 7.8, 'Hold the relay at all costs.', 'Seven communications officers defend a remote lunar relay base during a solar communications blackout.', '1080p'],
  ['The Baker’s Guild', 2023, 3, 8, 42, 'TV-PG', 'Lumière', ['Comedy', 'Family'], 'comedy', ['#2d1b12', '#fbbf24', '#fb7185'], 8.2, 'Rise early. Bake bold.', 'Friendly competition series celebrating artisan sourdough, pastry, and hearth bakers across regional towns.', '1080p'],
  ['Cinder & Smoke', 2024, 1, 8, 51, 'TV-MA', 'Apex', ['Crime', 'Thriller'], 'noir', ['#1c1414', '#ef4444', '#94a3b8'], 7.9, 'Every arson leaves a signature.', 'An insurance fire investigator uncovers a pattern of staged warehouse fires stretching across three port cities.', '1080p'],
  ['Lantern Valley', 2025, 2, 10, 24, 'TV-Y7', 'CloudKids', ['Animation', 'Family', 'Sci-Fi & Fantasy'], 'animated', ['#122620', '#86efac', '#fde047'], 8.6, 'Every firefly carries a map.', 'Cozy animated adventures following forest spirits and village kids who tend the glowing lanterns of an alpine valley.', '4k'],
  ['The Diplomatic Bag', 2025, 2, 6, 54, 'TV-14', 'Channel 7', ['Thriller', 'Drama'], 'mystery', ['#18202c', '#94a3b8', '#f59e0b'], 8.3, 'Sealed in London. Opened in crisis.', 'A junior embassy attaché inherits a locked courier case containing negotiations that could topple two cabinets.', '4k'],
  ['Cobalt Ridge', 2023, 2, 8, 47, 'TV-14', 'Pacific', ['Mystery', 'Drama'], 'mystery', ['#112233', '#38bdf8', '#e2e8f0'], 7.8, 'The mine closed. The town didn’t.', 'When an old silver mine floods in a quiet mountain town, a geological surveyor finds artifacts that rewrite local history.', '720p'],
  ['Starbound Kitchen', 2025, 1, 8, 28, 'TV-PG', 'Meridian TV', ['Comedy', 'Sci-Fi & Fantasy'], 'comedy', ['#171333', '#c084fc', '#fbbf24'], 8.0, 'Good soup in zero gravity.', 'A cheerful comedy about the culinary team trying to keep morale high aboard a five-year Mars transit liner.', '1080p'],
  ['Northwind Chronicles', 2024, 2, 8, 55, 'TV-14', 'Crown+', ['Sci-Fi & Fantasy', 'Action & Adventure'], 'fantasy', ['#0d1e2e', '#67e8f9', '#fb923c'], 8.2, 'Cross the glacier before the thaw.', 'Couriers riding wind-sleds across an endless frozen sea carry treaties between isolated cliffside cities.', '4k'],
  ['The Soundsmiths', 2025, 1, 6, 45, 'TV-PG', 'EarthView', ['Documentary'], 'doc', ['#161426', '#818cf8', '#22d3ee'], 8.5, 'How cinema gets its heartbeat.', 'Inside the foley stages, modular synth labs, and orchestral scoring rooms behind modern film soundtracks.', '4k'],
  ['Amber Street', 2022, 3, 10, 32, 'TV-PG', 'Metro One', ['Comedy', 'Drama'], 'comedy', ['#291b14', '#f59e0b', '#fb7185'], 8.1, 'Four shops. One stubborn block.', 'A record store owner, a florist, a bicycle mechanic, and a librarian unite to save their historic block from redevelopment.', '1080p'],
  ['Midnight Signal', 2024, 2, 8, 50, 'TV-MA', 'Nordic Stream', ['Horror', 'Mystery'], 'horror', ['#0b0d14', '#14b8a6', '#f43f5e'], 7.7, 'Tune in at 02:14.', 'An anthology of eerie maritime and mountain folklore linked by an unexplained shortwave numbers station.', '1080p'],
  ['The Railmasters', 2025, 1, 6, 50, 'TV-PG', 'EarthView', ['Documentary'], 'doc', ['#18222e', '#60a5fa', '#fbbf24'], 8.4, 'Engineering the steepest tracks on Earth.', 'From Swiss cog railways to Norwegian fjord lines, an awe-inspiring look at the crews who keep mountain trains running in winter.', '4k'],
  ['Saffron Court', 2024, 2, 8, 52, 'TV-14', 'Crown+', ['Drama', 'History'], 'drama', ['#301812', '#f97316', '#facc15'], 8.3, 'Trade winds bring gold and intrigue.', 'Merchants, astronomers, and navigators vie for influence along a bustling sixteenth-century spice port.', '4k'],
  ['Parallel Bureau', 2026, 1, 8, 48, 'TV-14', 'Meridian TV', ['Sci-Fi & Fantasy', 'Mystery'], 'scifi', ['#13112b', '#a855f7', '#38bdf8'], 8.4, 'File the anomaly before noon.', 'Civic clerks tasked with logging minor glitches in spacetime uncover a citywide pattern no one meant to build.', 'wanted'],
  ['Silver Tide', 2023, 2, 8, 46, 'TV-14', 'North Sea TV', ['Crime', 'Drama'], 'noir', ['#0f1c26', '#94a3b8', '#64d2ff'], 7.8, 'Quiet harbor, loud secrets.', 'A newly promoted harbor inspector untangles a smuggling ring disguised as an antique restoration business.', '1080p'],
  ['Greenhouse Nine', 2025, 1, 8, 30, 'TV-PG', 'Pacific', ['Comedy', 'Drama'], 'comedy', ['#112b1f', '#4ade80', '#fde047'], 8.1, 'Growing rare plants—and patience.', 'An endearing ensemble comedy set inside a quirky municipal botanical garden preparing for its centennial gala.', '1080p'],
  ['Shadow Cartel', 2024, 2, 8, 52, 'TV-MA', 'Apex', ['Crime', 'Action & Adventure'], 'action', ['#16131c', '#f43f5e', '#60a5fa'], 7.9, 'Every border has a blind spot.', 'Customs intelligence analysts track counterfeit art rings across Mediterranean container ports.', '1080p'],
  ['Cloudship Courier', 2025, 2, 10, 24, 'TV-Y7', 'CloudKids', ['Animation', 'Action & Adventure', 'Family'], 'animated', ['#10223b', '#38bdf8', '#fbbf24'], 8.5, 'Special delivery above the clouds.', 'A fearless young airship pilot and her mechanical owl deliver mail across floating cliff villages.', '4k'],
  ['The Glass Observatory', 2024, 1, 8, 50, 'TV-14', 'Meridian TV', ['Mystery', 'Sci-Fi & Fantasy'], 'mystery', ['#0c1726', '#67e8f9', '#818cf8'], 8.2, 'What watches back from the dark sky?', 'Astronomers stationed in the Chilean Andes discover an unexplained shadow crossing a nearby star system.', '4k'],
  ['Velvet & Brass', 2023, 2, 8, 48, 'TV-14', 'Lumière', ['Drama'], 'drama', ['#261620', '#fbbf24', '#f472b6'], 8.0, 'Play it straight from the heart.', 'Follows an independent jazz club and record label in 1960s Chicago fighting to launch a new generation of musicians.', '1080p'],
  ['Summit Rescue', 2025, 2, 6, 46, 'TV-PG', 'EarthView', ['Documentary', 'Action & Adventure'], 'doc', ['#0f2438', '#ef4444', '#e2e8f0'], 8.6, 'When the ridge turns white.', 'Real-world mountain rescue teams across the Rockies and Alps demonstrate life-saving alpine operations.', '4k'],
  ['Paper Trail', 2024, 2, 8, 45, 'TV-14', 'Channel 7', ['Crime', 'Mystery'], 'mystery', ['#1b1e28', '#60a5fa', '#fbbf24'], 8.0, 'Every receipt tells the truth.', 'A sharp-eyed municipal auditor stumbles onto a decades-old cold case buried inside city property deeds.', '1080p'],
  ['Solaris Colony', 2026, 1, 8, 54, 'TV-14', 'Meridian TV', ['Sci-Fi & Fantasy', 'Drama'], 'scifi', ['#0b1628', '#f59e0b', '#64d2ff'], 8.6, 'First light on a new world.', 'Set twenty years after the events of Solaris Drift, pioneer terraformers establish the first permanent outpost on Europa’s ice shelf.', 'upcoming'],
  ['The Night Ferries', 2023, 2, 8, 48, 'TV-14', 'Nordic Stream', ['Drama', 'Mystery'], 'noir', ['#0d1924', '#38bdf8', '#cbd5e1'], 7.9, 'Crossings after dark.', 'Intertwined stories of the crew and passengers aboard an overnight Baltic ferry.', '1080p'],
  ['Copper & Clay', 2025, 1, 6, 42, 'TV-PG', 'EarthView', ['Documentary'], 'doc', ['#2a1810', '#ea580c', '#fde68a'], 8.3, 'Shaped by fire and patience.', 'Master ceramicists and bronze founders across Kyoto, Oaxaca, and Cornwall share centuries-old craft traditions.', '4k'],
  ['The Quiet Watch', 2024, 2, 8, 50, 'TV-MA', 'Channel 7', ['Thriller', 'Crime'], 'noir', ['#141821', '#818cf8', '#94a3b8'], 8.1, 'Watch the watchers.', 'Internal oversight officers investigate an off-the-books surveillance unit operating out of London’s financial district.', '4k'],
  ['Harbor Kids', 2023, 3, 10, 22, 'TV-Y7', 'CloudKids', ['Animation', 'Comedy', 'Family'], 'animated', ['#102a38', '#2dd4bf', '#fde047'], 8.3, 'Big adventures on a small dock.', 'Three curious cousins build cardboard submarines and hunt for lighthouse treasure every summer vacation.', '1080p'],
  ['Driftwood Inn', 2024, 2, 8, 42, 'TV-PG', 'Pacific', ['Comedy', 'Romance', 'Drama'], 'comedy', ['#162630', '#fb923c', '#93c5fd'], 7.9, 'Check in for the weekend, stay for the season.', 'Two burnt-out city architects impulsively buy a creaky Oregon coastal inn with zero hospitality experience.', '1080p'],
  ['Kestrel Wing', 2025, 1, 8, 48, 'TV-14', 'Apex', ['Action & Adventure', 'Drama'], 'action', ['#0e1d30', '#f59e0b', '#38bdf8'], 8.0, 'Clear skies are never guaranteed.', 'Bush pilots flying vintage floatplanes supply isolated coastal villages and scientific camps across Alaska.', '4k'],
  ['The Velvet Cipher', 2024, 1, 8, 52, 'TV-14', 'Lumière', ['Mystery', 'Thriller'], 'mystery', ['#211128', '#c084fc', '#fbbf24'], 8.2, 'Every painting holds a footnote.', 'An art-insurance specialist decodes hidden clues stitched into stolen tapestries across Europe.', '1080p'],
  ['Chronicles of Pine', 2025, 2, 8, 26, 'TV-Y7', 'CloudKids', ['Animation', 'Family'], 'animated', ['#12291c', '#4ade80', '#60a5fa'], 8.5, 'The forest wakes after dusk.', 'Gentle hand-painted animated tales of woodland animals repairing an old treehouse observatory.', '4k'],
  ['Telemetry Zero', 2025, 1, 8, 50, 'TV-MA', 'Meridian TV', ['Sci-Fi & Fantasy', 'Thriller'], 'scifi', ['#0b1020', '#22d3ee', '#ef4444'], 8.1, 'Offline is the safest place left.', 'Data-center engineers discover an undocumented sub-floor running an experimental predictive engine.', '4k'],
  ['The Clocktower Files', 2023, 2, 8, 48, 'TV-14', 'Channel 7', ['Mystery', 'Crime'], 'mystery', ['#1f1a15', '#d97706', '#94a3b8'], 8.0, 'Time never forgets a witness.', 'Oxford historians and local police collaborate to crack century-old campus mysteries.', '1080p'],
  ['Beacon Point', 2025, 1, 8, 50, 'TV-14', 'North Sea TV', ['Drama', 'Mystery'], 'noir', ['#0d1c29', '#38bdf8', '#fbbf24'], 8.2, 'Light the headland before fog rolls in.', 'A tight-knit coastal town confronts buried history when a storm uncovers an unmarked shipwreck off the headland.', 'discover-only'],
];

export const SHOWS: TourShow[] = [
  ...FEATURED_SHOWS,
  ...EXTRA_SHOW_SPECS.map((s, idx): TourShow => {
    const id = 910009 + idx;
    const [title, year, seasons, epsPerSeason, episodeRuntime, cert, network, genres, mood, palette, rating, tagline, overview, libraryState] = s;
    const month = String(((idx * 5) % 12) + 1).padStart(2, '0');
    const day = String(((idx * 9) % 26) + 1).padStart(2, '0');
    const creators = PEOPLE.filter((p) => p.department === 'Directing' || p.department === 'Writing');
    const actors = PEOPLE.filter((p) => p.department === 'Acting');
    const castIds = [0, 1, 2, 3].map((k) => actors[(idx * 5 + k * 3) % actors.length]!.id);
    const rt = Math.min(99, Math.max(70, Math.round(rating * 10 + ((idx % 5) - 1))));
    const mc = Math.min(94, Math.max(66, Math.round(rating * 10 - 2 + ((idx % 5) - 2))));
    return {
      id,
      imdbId: `tt${id}`,
      tvdbId: id,
      title,
      year,
      firstAirDate: `${year}-${month}-${day}`,
      status: year >= 2025 ? 'Returning Series' : idx % 3 === 0 ? 'Ended' : 'Returning Series',
      cert,
      network,
      genres,
      overview,
      tagline,
      voteAverage: rating,
      imdb: Number((rating - 0.1 + ((idx % 3) * 0.1)).toFixed(1)),
      imdbVotes: 18000 + ((idx * 14217) % 140000),
      rottenTomatoes: rt,
      metacritic: mc,
      popularity: 860 - idx * 6,
      seasons,
      epsPerSeason,
      episodeRuntime,
      creatorId: creators[idx % creators.length]!.id,
      castIds,
      palette,
      mood,
      libraryState: libraryState ?? (idx % 3 === 0 ? '4k' : '1080p'),
      addedDaysAgo: 12 + ((idx * 19) % 310),
    };
  }),
];

// Realistic episode title generator (deterministic, evocative, zero generic "Episode 1"!)
const EP_WORDS_A = ['Cold', 'Quiet', 'Glass', 'Amber', 'Hollow', 'Midnight', 'Northern', 'Paper', 'Velvet', 'Silver', 'Iron', 'Sunken', 'Distant', 'Broken', 'Hidden', 'Radiant', 'Fading', 'Golden', 'Drifting', 'Last'];
const EP_WORDS_B = ['Berth', 'Signal', 'Ledger', 'Crossing', 'Harbor', 'Meridian', 'Cipher', 'Tide', 'Watch', 'Current', 'Beacon', 'Passage', 'Archive', 'Horizon', 'Echo', 'Protocol', 'Threshold', 'Lantern', 'Relay', 'Shore'];
const SPECIAL_EPS: Record<number, Record<number, string[]>> = {
  910001: {
    1: ['The Vanished Manifest', 'Fog Over Pier Four', 'Saltwater Ink', 'North Channel', 'The Glass Tower', 'Dead Reckoning', 'Low Tide Witness', 'Harbor Lights'],
    2: ['Winter Dock', 'Submerged Account', 'The Icebreaker', 'Silent Buoy', 'The Cold Berth', 'Salt & Glass', 'Low Visibility', 'Harbor Line'],
  },
  910002: {
    1: ['Apogee', 'Ring Nine', 'Drift Vector', 'Telemetry Ghost', 'Solar Shadow', 'Zero Horizon', 'Docking Bay Four', 'Station Keeping'],
    2: ['Orbital Decay', 'Relay Nine', 'The Twilight Belt', 'Counterweight', 'Signal Return', 'Blind Orbit', 'Hard Vacuum', 'New Meridian'],
  },
};

export function episodeTitle(showId: number, season: number, ep: number): string {
  const custom = SPECIAL_EPS[showId]?.[season]?.[ep - 1];
  if (custom) return custom;
  const h = (showId * 31 + season * 17 + ep * 13) >>> 0;
  const a = EP_WORDS_A[h % EP_WORDS_A.length]!;
  const b = EP_WORDS_B[(h * 7 + ep) % EP_WORDS_B.length]!;
  return ep === 1 ? `The ${a} ${b}` : `${a} ${b}`;
}

// ---------- 36 Fictional Artists & 124 Lossless Music Albums ----------
const ARTIST_SPECS: [string, string, string, 'Person' | 'Group', string, string[], string, [string, string, string], [string, number, string?, TourAlbum['style']?, TourAlbum['format']?][]][] = [
  // 6 Website Featured Artists (with exact website album covers!)
  ['Velvet Meridian', 'GB', 'Bristol', 'Group', '2019', ['Ambient', 'Electronic'], 'Bristol ambient-electronic duo sculpting crystalline modular synths, tape reverb, and nocturnal bass textures.', ['#121024', '#bf5af2', '#64d2ff'], [
    ['Nocturne in Violet', 2025, 'nocturne-in-violet-album.jpg', 'prism', 'flac24'],
    ['Glass Harmonics', 2023, undefined, 'prism', 'flac24'],
    ['Subtle Refraction', 2021, undefined, 'minimal', 'flac16'],
    ['Late Night Telemetry (EP)', 2024, undefined, 'wave', 'flac24'],
  ]],
  ['Sable & the Tide', 'CA', 'Halifax', 'Group', '2018', ['Indie Folk', 'Acoustic'], 'Atlantic Canadian indie-folk quartet pairing coastal acoustic guitars with lush string harmonies.', ['#0f1c2e', '#64d2ff', '#f5e6ca'], [
    ['Harbor Lights', 2025, 'harbor-lights-album.jpg', 'coastal', 'flac24'],
    ['Salt & Cedar', 2023, undefined, 'coastal', 'flac16'],
    ['Winter Ferry Songs', 2020, undefined, 'minimal', 'flac16'],
    ['Beacon Sessions', 2024, undefined, 'vinyl', 'flac24'],
  ]],
  ['Kinetic Archive', 'DE', 'Berlin', 'Group', '2020', ['Post-Rock', 'Synthwave', 'Electronic'], 'Berlin trio blending brutalist analog synthesizers with widescreen cinematic post-rock percussion.', ['#14141c', '#38bdf8', '#f59e0b'], [
    ['Static Horizon', 2026, 'static-horizon-album.jpg', 'monolith', 'flac24'],
    ['Brutalist Echoes', 2024, undefined, 'monolith', 'flac24'],
    ['Voltage Studies', 2022, undefined, 'swiss', 'flac16'],
    ['Desert Telemetry', 2025, undefined, 'wave', 'flac24'],
  ]],
  ['Clara Voss Quartet', 'US', 'Chicago', 'Group', '2017', ['Jazz', 'Modern Jazz'], 'Chicago acoustic jazz quartet led by tenor saxophonist Clara Voss, celebrated for smoky midnight studio sessions.', ['#0c1c36', '#60a5fa', '#e2e8f0'], [
    ['Blue Hour Sessions', 2024, 'blue-hour-sessions-album.jpg', 'jazz', 'flac24'],
    ['Cobalt Standards', 2022, undefined, 'jazz', 'flac24'],
    ['Live at Northside', 2025, undefined, 'vinyl', 'flac24'],
    ['Fifth Avenue Suite', 2019, undefined, 'swiss', 'flac16'],
  ]],
  ['Solstice Engine', 'US', 'Los Angeles', 'Group', '2019', ['Neo-Soul', 'Funk', 'Instrumental'], 'Analog-tape instrumental collective fusing warm clavinet grooves, brass swells, and deep pocket rhythms.', ['#14281d', '#d97706', '#fde047'], [
    ['Golden Ratio', 2025, 'golden-ratio-album.jpg', 'rings', 'alac'],
    ['Emerald Pocket', 2023, undefined, 'rings', 'alac'],
    ['Warm Tape Vol. 1', 2021, undefined, 'vinyl', 'flac16'],
    ['Sunlit Brass', 2024, undefined, 'minimal', 'alac'],
  ]],
  ['Nori Takahashi', 'JP', 'Kyoto', 'Person', '2016', ['Classical', 'Modern Classical', 'Ambient'], 'Kyoto composer and pianist writing delicate chamber miniatures inspired by botanical gardens and seasonal rain.', ['#112119', '#86efac', '#f8fafc'], [
    ['Glass Gardens', 2026, 'glass-gardens-album.jpg', 'botanical', 'wanted'],
    ['Conservatory Rain', 2024, undefined, 'botanical', 'flac24'],
    ['Camellia Studies', 2022, undefined, 'minimal', 'flac24'],
    ['Still Water Etudes', 2020, undefined, 'swiss', 'flac16'],
  ]],
  // 8 New AI-Generated Featured Artists!
  ['Kestrel Sound', 'SE', 'Stockholm', 'Group', '2020', ['Electronic', 'Ambient', 'Synthwave'], 'Stockholm electronic producers crafting warm oscilloscope melodies and late-night analog textures.', ['#1a130c', '#f59e0b', '#fb7185'], [
    ['Amber Telemetry', 2025, 'album-amber-telemetry.jpg', 'wave', 'flac24'],
    ['Nordic Pulse', 2023, undefined, 'wave', 'flac24'],
    ['Analog Drift', 2021, undefined, 'minimal', 'flac16'],
  ]],
  ['Mara Linden', 'NO', 'Oslo', 'Person', '2018', ['Folk', 'Indie Folk'], 'Norwegian singer-songwriter recording intimate acoustic ballads in mountain cabins using vintage ribbon microphones.', ['#15241e', '#a7f3d0', '#fef3c7'], [
    ['North Star Tapes', 2025, 'album-north-star-tapes.jpg', 'coastal', 'flac24'],
    ['Pine & Mist', 2023, undefined, 'botanical', 'flac16'],
    ['Fjord Letters', 2020, undefined, 'minimal', 'flac16'],
    ['Solstice Acoustic', 2024, undefined, 'vinyl', 'flac24'],
  ]],
  ['The Alder Quintet', 'GB', 'London', 'Group', '2016', ['Jazz', 'Acoustic'], 'London modern jazz ensemble bridging classic mid-century swing with moody rain-soaked nocturnal harmonies.', ['#0d241c', '#34d399', '#f8fafc'], [
    ['Midnight at Pier 4', 2025, 'album-midnight-quintet.jpg', 'jazz', 'flac24'],
    ['Thames Nocturne', 2022, undefined, 'jazz', 'flac16'],
    ['Rain on Ivory', 2020, undefined, 'swiss', 'flac16'],
    ['Late Set in Soho', 2024, undefined, 'vinyl', 'flac24'],
  ]],
  ['Vectra', 'FR', 'Paris', 'Person', '2021', ['Electronic', 'House', 'Synth-Pop'], 'Parisian producer weaving shimmering chrome arpeggios, crisp house drums, and deep sub-bass.', ['#120e24', '#38bdf8', '#c084fc'], [
    ['Chrome Echoes', 2026, 'album-chrome-echoes.jpg', 'prism', 'flac24'],
    ['Neon Torus', 2024, undefined, 'prism', 'flac24'],
    ['Night Bus to Lyon', 2022, undefined, 'wave', 'flac16'],
  ]],
  ['Helios & Pine', 'US', 'Portland', 'Group', '2019', ['Indie Pop', 'Shoegaze'], 'Pacific Northwest dream-pop duo blending shimmering guitars, warm Mellotron pads, and twilight melodies.', ['#1f1630', '#c4b5fd', '#93c5fd'], [
    ['Paper Satellites', 2025, 'album-paper-satellites.jpg', 'minimal', 'flac24'],
    ['Lavender Fog', 2023, undefined, 'coastal', 'flac16'],
    ['Cloudburst Demos', 2021, undefined, 'swiss', 'flac16'],
    ['Starlight Radio', 2024, undefined, 'prism', 'flac24'],
  ]],
  ['Sundown Collective', 'US', 'Austin', 'Group', '2017', ['Soul', 'Funk', 'Psychedelic Soul'], 'Seven-piece Austin groove collective steeped in desert soul, analog organs, and hypnotic percussion.', ['#2a1610', '#ea580c', '#fbbf24'], [
    ['Copper Ritual', 2025, 'album-copper-ritual.jpg', 'rings', 'flac24'],
    ['Red Canyon Soul', 2023, undefined, 'rings', 'flac16'],
    ['Basalt & Gold', 2020, undefined, 'vinyl', 'flac16'],
    ['Desert Mirage Live', 2024, undefined, 'minimal', 'flac24'],
  ]],
  ['Soren Kald', 'DK', 'Copenhagen', 'Person', '2015', ['Classical', 'Minimalist', 'Piano'], 'Danish composer writing sunlit minimalist piano works inspired by Nordic architecture and geometry.', ['#1c1d22', '#e2e8f0', '#f59e0b'], [
    ['Still Geometry', 2025, 'album-still-geometry.jpg', 'monolith', 'flac24'],
    ['Travertine Studies', 2023, undefined, 'swiss', 'flac24'],
    ['Arch & Shadow', 2021, undefined, 'minimal', 'flac16'],
    ['Copenhagen Preludes', 2019, undefined, 'swiss', 'flac16'],
  ]],
  ['Low Tide Radio', 'IS', 'Reykjavík', 'Group', '2020', ['Ambient', 'Chillwave', 'Electronic'], 'Icelandic instrumental project pairing coastal field recordings with warm, slow-burning lo-fi synth chords.', ['#0a2029', '#2dd4bf', '#38bdf8'], [
    ['Coastal Drift', 2025, 'album-coastal-drift.jpg', 'coastal', 'flac24'],
    ['Black Sand Tapes', 2023, undefined, 'wave', 'flac16'],
    ['Midnight Surf', 2022, undefined, 'minimal', 'flac16'],
  ]],
  // 22 additional rich fictional artists (bringing total to 36 artists & 124 albums!)
  ['Ochre & Glass', 'GB', 'Edinburgh', 'Group', '2018', ['Post-Rock', 'Indie Rock'], 'Scottish post-rock quartet known for soaring crescendos and atmospheric violin layers.', ['#211812', '#f59e0b', '#93c5fd'], [['Viaduct Hymns', 2025, undefined, 'monolith', 'flac24'], ['Granite Sky', 2023, undefined, 'swiss', 'flac16'], ['Rain Over Forth', 2020, undefined, 'coastal', 'flac16']]],
  ['Mina Valen', 'CA', 'Montreal', 'Person', '2019', ['Indie Pop', 'Electronic'], 'Bilingual Montreal vocalist blending crisp French synth-pop with intimate acoustic hooks.', ['#261228', '#f472b6', '#64d2ff'], [['Parallèle', 2025, undefined, 'prism', 'flac24'], ['Rue Saint-Denis', 2023, undefined, 'swiss', 'flac16'], ['Minuit Clair', 2021, undefined, 'minimal', 'flac16']]],
  ['Tidewater Brass', 'US', 'New Orleans', 'Group', '2015', ['Jazz', 'Funk'], 'Energetic modern brass band fusing New Orleans second-line rhythms with contemporary jazz improvisation.', ['#24190d', '#fbbf24', '#ef4444'], [['Frenchmen After Dark', 2025, undefined, 'jazz', 'flac24'], ['Brass & Rain', 2022, undefined, 'rings', 'flac16'], ['Riverbend Live', 2024, undefined, 'vinyl', 'flac24']]],
  ['Aether Ensemble', 'CH', 'Zurich', 'Group', '2017', ['Classical', 'Soundtrack'], 'Chamber strings and modular electronics ensemble scoring modern European cinema.', ['#111a2c', '#60a5fa', '#e2e8f0'], [['Solaris Drift (Original Score)', 2026, undefined, 'prism', 'flac24'], ['Alpine Resonance', 2024, undefined, 'monolith', 'flac24'], ['Chamber Works IV', 2021, undefined, 'swiss', 'flac16']]],
  ['Cedar & Loom', 'US', 'Seattle', 'Group', '2019', ['Folk', 'Indie Rock'], 'Acoustic duo weaving fingerpicked banjo, cello, and close vocal harmonies.', ['#12261c', '#4ade80', '#fde68a'], [['Timberline Songs', 2025, undefined, 'botanical', 'flac16'], ['Rainy Pass', 2023, undefined, 'coastal', 'flac16'], ['Cabin Demos', 2021, undefined, 'minimal', 'flac16']]],
  ['Pulse Meridian', 'NL', 'Amsterdam', 'Person', '2020', ['Electronic', 'House'], 'Dutch deep-house and breakbeat producer crafting warm vinyl-mastered club tracks.', ['#14122b', '#818cf8', '#22d3ee'], [['Canal Lights', 2025, undefined, 'wave', 'flac24'], ['Night Tram 14', 2023, undefined, 'prism', 'flac16'], ['Subharmonic', 2022, undefined, 'rings', 'flac16']]],
  ['The Glassmakers', 'IE', 'Dublin', 'Group', '2016', ['Indie Rock', 'Alternative Rock'], 'Anthemic Irish four-piece praised for chiming guitars and poetic storytelling.', ['#14212e', '#38bdf8', '#fb923c'], [['Liffey Fog', 2025, undefined, 'monolith', 'flac24'], ['Paper Crowns', 2022, undefined, 'swiss', 'flac16'], ['North Pier', 2019, undefined, 'coastal', 'flac16']]],
  ['Saffron Tape Club', 'AU', 'Melbourne', 'Group', '2020', ['Soul', 'Jazz', 'Chillwave'], 'Melbourne beatmakers blending Rhodes chords, crisp jazz drums, and dusty tape saturation.', ['#2b1912', '#fb923c', '#facc15'], [['Fitzroy Afternoons', 2025, undefined, 'vinyl', 'alac'], ['Golden Tape II', 2023, undefined, 'rings', 'flac16'], ['Warm Static', 2021, undefined, 'wave', 'flac16']]],
  ['Kairo Lin', 'JP', 'Tokyo', 'Person', '2018', ['Electronic', 'Ambient', 'Soundtrack'], 'Tokyo sound designer and composer crafting luminous electronic soundscapes and nocturnal beats.', ['#0f172a', '#c084fc', '#38bdf8'], [['Shibuya Rain 03:00', 2025, undefined, 'prism', 'flac24'], ['Glass Harbor (Score)', 2025, undefined, 'coastal', 'flac24'], ['Neon Quiet', 2022, undefined, 'wave', 'flac16']]],
  ['Harbor Choir', 'NO', 'Bergen', 'Group', '2017', ['Ambient', 'Classical'], 'Vocal and string collective recording ethereal modern choral pieces inside coastal chapels.', ['#0e1c2b', '#93c5fd', '#f8fafc'], [['Fjord Vespers', 2025, undefined, 'minimal', 'flac24'], ['Winter Matins', 2022, undefined, 'botanical', 'flac16'], ['Echoes of Bergen', 2020, undefined, 'coastal', 'flac16']]],
  ['Redline Analog', 'US', 'Detroit', 'Group', '2016', ['Electronic', 'Techno', 'Synthwave'], 'Detroit hardware-only duo celebrating classic drum machines and soaring futuristic synth pads.', ['#210e16', '#f43f5e', '#38bdf8'], [['Motor City Orbit', 2025, undefined, 'monolith', 'flac24'], ['Midnight Expressway OST', 2025, undefined, 'wave', 'flac24'], ['Chrome Circuits', 2021, undefined, 'swiss', 'flac16']]],
  ['Vespera Trio', 'IT', 'Milan', 'Group', '2019', ['Jazz', 'Classical'], 'Italian piano, upright bass, and brushed-drum trio fusing film-noir lyricism with Mediterranean warmth.', ['#1f1616', '#f59e0b', '#fda4af'], [['Notturno Italiano', 2025, undefined, 'jazz', 'flac24'], ['Via Brera', 2023, undefined, 'vinyl', 'flac16'], ['Cinema Piccolo', 2021, undefined, 'swiss', 'flac16']]],
  ['Hollow Pines', 'US', 'Denver', 'Group', '2018', ['Indie Folk', 'Rock'], 'High-altitude folk-rock band writing widescreen anthems about mountain towns and long drives.', ['#18241d', '#84cc16', '#fbbf24'], [['Continental Divide', 2025, undefined, 'coastal', 'flac16'], ['High Pass Radio', 2023, undefined, 'minimal', 'flac16'], ['Timber & Snow', 2020, undefined, 'botanical', 'flac16']]],
  ['Silver Telemetry', 'SE', 'Gothenburg', 'Group', '2021', ['Shoegaze', 'Post-Rock'], 'Swedish shoegaze quartet layering dreamy walls of reverb guitar over driving motorik drums.', ['#16182c', '#818cf8', '#e2e8f0'], [['Whiteout Dreams', 2025, undefined, 'prism', 'flac24'], ['Static Bloom', 2023, undefined, 'wave', 'flac16'], ['Northern Haze', 2022, undefined, 'minimal', 'flac16']]],
  ['Orchid & Brass', 'GB', 'Manchester', 'Group', '2019', ['Neo-Soul', 'Pop'], 'Velvety soul-pop quintet fronted by powerhouse harmonies and tight horn arrangements.', ['#241326', '#ec4899', '#fbbf24'], [['Velvet Rooms', 2025, undefined, 'rings', 'alac'], ['Midnight Tea', 2023, undefined, 'vinyl', 'flac16'], ['Northern Soul Modern', 2021, undefined, 'jazz', 'flac16']]],
  ['Boreal Driftwood', 'FI', 'Helsinki', 'Person', '2017', ['Ambient', 'Electronic'], 'Finnish minimalist composing slow-moving glacier-inspired ambient drones for late-night listening.', ['#0a1d26', '#67e8f9', '#a78bfa'], [['Aurora Field', 2025, undefined, 'coastal', 'flac24'], ['Icebound Tape', 2022, undefined, 'minimal', 'flac16'], ['Polar Quiet', 2020, undefined, 'wave', 'flac16']]],
  ['The Paper Sextet', 'US', 'New York', 'Group', '2016', ['Jazz', 'Modern Jazz'], 'Brooklyn contemporary jazz sextet exploring polyrhythms, warm trumpet melodies, and adventurous arrangements.', ['#161925', '#60a5fa', '#f59e0b'], [['Brooklyn Bridges', 2025, undefined, 'jazz', 'flac24'], ['Subway Etudes', 2023, undefined, 'swiss', 'flac24'], ['East River Suite', 2020, undefined, 'vinyl', 'flac16']]],
  ['Cobalt Sun', 'ES', 'Barcelona', 'Group', '2020', ['Indie Pop', 'Funk'], 'Sun-drenched Mediterranean indie-funk band blending crisp basslines with breezy chorus hooks.', ['#132438', '#38bdf8', '#fb923c'], [['Barceloneta', 2025, undefined, 'rings', 'flac16'], ['Verano Azul', 2023, undefined, 'coastal', 'flac16'], ['Terrace Groove', 2022, undefined, 'vinyl', 'flac16']]],
  ['Nocturne Guild', 'AT', 'Vienna', 'Group', '2015', ['Classical', 'Soundtrack'], 'Viennese string octet recording lush candlelit chamber albums and historical mystery scores.', ['#1c1614', '#eab308', '#e5e7eb'], [['The Clockmaker’s Suite', 2026, undefined, 'swiss', 'flac24'], ['Danube Winter', 2023, undefined, 'minimal', 'flac24'], ['Strings in Candlelight', 2020, undefined, 'monolith', 'flac16']]],
  ['Signal Coast', 'NZ', 'Wellington', 'Group', '2019', ['Indie Rock', 'Surf Rock'], 'Windy-city indie rock trio blending jangly guitars with sunny coastal basslines.', ['#0e262c', '#2dd4bf', '#facc15'], [['Cook Strait', 2025, undefined, 'coastal', 'flac16'], ['Southern Swell', 2023, undefined, 'wave', 'flac16'], ['Harbor Echo', 2021, undefined, 'minimal', 'flac16']]],
  ['Lumen Collective', 'US', 'San Francisco', 'Group', '2021', ['Electronic', 'Chillwave'], 'Bay Area electronic collective creating upbeat focus beats, warm analog pads, and crisp percussion.', ['#151528', '#64d2ff', '#c084fc'], [['Golden Fog', 2026, undefined, 'prism', 'discover-only'], ['Bay Telemetry', 2024, undefined, 'wave', 'flac24'], ['Headlands', 2022, undefined, 'minimal', 'flac16']]],
  ['Soren & The Maps', 'DK', 'Aarhus', 'Group', '2020', ['Indie Folk', 'Pop'], 'Warm Scandinavian folk-pop quintet celebrated for singalong choruses and glockenspiel textures.', ['#19252e', '#93c5fd', '#fbbf24'], [['Cartographer’s Heart', 2026, undefined, 'botanical', 'discover-only'], ['Aarhus Autumn', 2024, undefined, 'coastal', 'flac16'], ['Bicycle Weather', 2022, undefined, 'swiss', 'flac16']]],
];

const TRACK_A = ['Prism', 'Velvet', 'Midnight', 'Northern', 'Quiet', 'Amber', 'Cobalt', 'Salt', 'Silver', 'Paper', 'Glass', 'Golden', 'Static', 'Harbor', 'Winter', 'Sunlit', 'Hollow', 'Emerald', 'Coastal', 'Distant'];
const TRACK_B = ['Overture', 'Refraction', 'Drift', 'Lantern', 'Prelude', 'Signal', 'Echoes', 'Study', 'Horizon', 'Groove', 'Rain', 'Nocturne', 'Passage', 'Glow', 'Telemetry', 'Cadence', 'Waltz', 'Beacon', 'Pulse', 'Outro'];

export const ARTISTS: TourArtist[] = [];
export const ALBUMS: TourAlbum[] = [];

let albumCounter = 0;
ARTIST_SPECS.forEach((spec, idx) => {
  const [name, country, area, type, begin, genres, bio, palette, albumSpecs] = spec;
  const aMbid = artistMbid(idx + 1);
  ARTISTS.push({
    mbid: aMbid,
    name,
    country,
    area,
    type,
    begin,
    genres,
    bio,
    rating: Number((8.1 + ((idx % 9) * 0.1)).toFixed(1)),
    palette,
  });

  for (const al of albumSpecs) {
    albumCounter += 1;
    const [title, year, coverArt, style, fmt] = al;
    const rgMbid = albumMbid(albumCounter);
    const relMbid = releaseMbid(albumCounter);
    const trackCount = 8 + (albumCounter % 4);
    const customTracks: Record<string, string[]> = {
      'Nocturne in Violet': ['Prism Overture', 'Velvet Refraction', 'Midnight Glass', 'Ultraviolet Drift', 'Chromatic Rain', 'Quiet Meridian', 'Night Lens', 'Soft Horizon'],
      'Harbor Lights': ['North Pier Lantern', 'Salt on Cedar', 'Low Tide Letters', 'Foghorn Choir', 'Keep the Beacon Lit', 'Winter Ferry', 'Harbor Bell', 'Dawn Anchor'],
      'Static Horizon': ['Monolith Signal', 'Red Canyon Relay', 'Voltage After Dusk', 'Parallel Telemetry', 'Zero Carrier', 'Brutalist Sky', 'Analog Horizon', 'Fade to Slate'],
      'Blue Hour Sessions': ['Cobalt Prelude', 'Fifth Avenue Rain', 'Brushwork in E Minor', 'Velvet Brass', 'Last Train to Northside', 'Midnight Standard', 'Warm Reed', 'Closing Bell'],
      'Golden Ratio': ['Brass & Velvet', 'Sunlit Clavinet', 'Fibonacci Groove', 'Emerald Pocket', 'Warm Tape Fade', 'Amber Bassline', 'Pocket Shuffle', 'Golden Outro'],
      'Glass Gardens': ['Conservatory Dawn', 'Rain on Botanical Glass', 'Camellia Study No. 4', 'Still Water, White Petals', 'Evening Greenhouse', 'Moss & Stone', 'Quiet Conservatory', 'Night Rain'],
    };
    const names = customTracks[title] ?? Array.from({ length: trackCount }, (_, ti) => {
      const h = (albumCounter * 19 + ti * 11) >>> 0;
      return `${TRACK_A[h % TRACK_A.length]} ${TRACK_B[(h * 3 + ti) % TRACK_B.length]}`;
    });
    const tracks = names.map((tTitle, ti) => ({
      mbid: trackMbid(albumCounter, ti + 1),
      title: tTitle,
      lengthMs: (195 + ((albumCounter * 17 + ti * 29) % 185)) * 1000,
    }));
    const month = String(((albumCounter * 3) % 12) + 1).padStart(2, '0');
    const day = String(((albumCounter * 5) % 26) + 1).padStart(2, '0');
    ALBUMS.push({
      mbid: rgMbid,
      releaseMbid: relMbid,
      artistMbid: aMbid,
      artistName: name,
      title,
      year,
      releaseDate: `${year}-${month}-${day}`,
      primaryType: title.includes('(EP)') ? 'EP' : 'Album',
      genres,
      overview: `${year} studio release by ${name}, blending ${genres.join(', ').toLowerCase()} with meticulous lossless mastering.`,
      coverArt,
      palette,
      style: style ?? 'minimal',
      tracks,
      format: fmt ?? (albumCounter % 3 === 0 ? 'flac24' : 'flac16'),
      addedDaysAgo: 8 + ((albumCounter * 13) % 290),
    });
  }
});

// Helper maps for O(1) lookups
export const MOVIE_BY_ID = new Map(MOVIES.map((m) => [m.id, m]));
export const SHOW_BY_ID = new Map(SHOWS.map((s) => [s.id, s]));
export const PERSON_BY_ID = new Map(PEOPLE.map((p) => [p.id, p]));
export const ARTIST_BY_MBID = new Map(ARTISTS.map((a) => [a.mbid, a]));
export const ALBUM_BY_MBID = new Map(ALBUMS.map((a) => [a.mbid, a]));
