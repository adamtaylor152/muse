// Sample data for the Phase 0 shell. Fictional titles; replaced by the API in Phase 1.

export type Kind = 'movie' | 'series' | 'album';
export type Status = 'available' | 'wanted' | 'requested' | 'problem';

export type Work = { id: string; kind: Kind; title: string; year: number; status: Status; detail: string; by?: string };

export const STATUS_LABEL: Record<Status, string> = {
  available: 'In library',
  wanted: 'Wanted',
  requested: 'Requested',
  problem: 'Needs attention',
};

export const works: Work[] = [
  { id: 'w1', kind: 'series', title: 'Night Harbor', year: 2024, status: 'wanted', detail: 'Season 2 airing' },
  { id: 'w2', kind: 'movie', title: 'Iron Meridian', year: 2019, status: 'available', detail: '2160p Dolby Vision remux' },
  { id: 'w3', kind: 'series', title: 'Ocean Depths', year: 2021, status: 'available', detail: '4 seasons, all episodes' },
  { id: 'w4', kind: 'movie', title: 'Glass Tower', year: 2022, status: 'requested', detail: 'Asked for by Sam', by: 'Sam' },
  { id: 'w5', kind: 'series', title: 'Starlight Academy', year: 2023, status: 'available', detail: 'Anime, absolute order' },
  { id: 'w6', kind: 'movie', title: 'Quiet Field', year: 2021, status: 'wanted', detail: 'Not out on disc yet' },
  { id: 'w7', kind: 'album', title: 'Paper Lanterns', year: 2018, status: 'available', detail: 'FLAC, 11 tracks' },
  { id: 'w8', kind: 'series', title: 'The Last Frontier', year: 2016, status: 'problem', detail: 'Removed from TheTVDB' },
  { id: 'w9', kind: 'movie', title: 'Blade Hunter', year: 1982, status: 'available', detail: 'Final Cut, 2160p HDR' },
  { id: 'w10', kind: 'album', title: 'Low Tide Choir', year: 2023, status: 'wanted', detail: 'Release date 12 Dec' },
  { id: 'w11', kind: 'movie', title: '2001 A Space Odyssey', year: 1968, status: 'available', detail: 'Remastered, 1080p' },
  { id: 'w12', kind: 'series', title: 'Dark Matter Show', year: 2025, status: 'requested', detail: 'Asked for by Priya', by: 'Priya' },
  { id: 'w13', kind: 'movie', title: '1917', year: 2019, status: 'available', detail: '1080p BluRay' },
  { id: 'w14', kind: 'album', title: 'Northern Static', year: 2020, status: 'available', detail: 'ALAC, 9 tracks' },
  { id: 'w15', kind: 'series', title: 'Late Show', year: 2019, status: 'available', detail: 'Daily, keeps last 14' },
];

export const nextUp = {
  workId: 'w1',
  heading: 'Season 2, episode 6 airs tonight at 9:00 PM',
  body: 'MUSE starts searching as soon as it is out and grabs the first 1080p WEB-DL from a trusted group.',
};

// Day offset from today (0 = today).
export const upcoming = [
  { day: 0, title: 'Night Harbor', what: 'S2 E6', time: '9:00 PM' },
  { day: 0, title: 'Late Show', what: 'Tonight’s episode', time: '11:35 PM' },
  { day: 1, title: 'Late Show', what: 'Tomorrow’s episode', time: '11:35 PM' },
  { day: 2, title: 'Dark Matter Show', what: 'S1 E1 premiere', time: '8:00 PM' },
  { day: 3, title: 'Quiet Field', what: 'Digital release', time: 'All day' },
  { day: 5, title: 'Low Tide Choir', what: 'Album release', time: 'All day' },
];

export const downloads = [
  { title: 'Glass Tower (2022)', detail: '2160p WEB-DL, Dolby Vision, from a trusted group', progress: 0.62, eta: '14 min left', stalled: false },
  { title: 'Ocean Depths S04 E09', detail: '1080p WEB-DL, replacing a 720p copy', progress: 0.91, eta: '2 min left', stalled: false },
  { title: 'Paper Lanterns', detail: 'FLAC, 24-bit', progress: 0.18, eta: 'Stalled for 40 min. Trying another release.', stalled: true },
];

export const attention = [
  {
    title: 'The Last Frontier',
    problem: 'Removed from TheTVDB',
    detail: 'Your 62 files are untouched. Two listings look like the same show.',
    actions: ['Review matches', 'Keep as is'],
  },
  {
    title: 'Pirate King',
    problem: 'Merged on TMDB',
    detail: 'Two TMDB listings were combined. MUSE moved your files and request history to the surviving one.',
    actions: ['Undo', 'Dismiss'],
  },
  {
    title: 'Ocean Depths S02 E04',
    problem: 'Import failed',
    detail: 'The downloaded file says S02E05, but it was grabbed for episode 4.',
    actions: ['Match by hand', 'Search again'],
  },
  {
    title: 'Nyaa',
    problem: 'Indexer not responding',
    detail: 'No answer for 3 hours. Other indexers are covering searches.',
    actions: ['Test connection', 'Pause indexer'],
  },
];
