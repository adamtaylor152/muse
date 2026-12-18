import assert from 'node:assert/strict';
import { test } from 'node:test';
import { certification, crew, facts, flag, links, scores, trailer, viewerRegion, whereToWatch, withMuse, type About } from '../src/title-facts.ts';

const movie: About = {
  title: 'Fight Club', original_title: 'Fight Club', original_language: 'en', status: 'Released', release_date: '1999-10-15', runtime: 139,
  budget: 63_000_000, revenue: 100_853_753, vote_average: 8.4, vote_count: 30000,
  production_countries: [{ iso_3166_1: 'US', name: 'United States of America' }], production_companies: [{ name: 'Fox 2000' }, { name: 'Regency' }],
  credits: { crew: [{ id: 7467, name: 'David Fincher', job: 'Director' }, { id: 1, name: 'Jim Uhls', job: 'Screenplay' }, { id: 1, name: 'Jim Uhls', job: 'Writer' }] },
  external_ids: { imdb_id: 'tt0137523' },
  release_dates: { results: [
    { iso_3166_1: 'US', release_dates: [{ certification: 'R', type: 3, release_date: '1999-10-15T00:00:00Z' }, { certification: '', type: 4, release_date: '2000-06-06T00:00:00Z' }] },
    { iso_3166_1: 'CA', release_dates: [{ certification: '18A', type: 3, release_date: '1999-10-15T00:00:00Z' }, { certification: '', type: 4, release_date: '2026-05-12T00:00:00Z' }] },
  ] },
  videos: { results: [
    { key: 'teaser', site: 'YouTube', type: 'Teaser', official: true, iso_639_1: 'en' },
    { key: 'fan', site: 'YouTube', type: 'Trailer', official: false, iso_639_1: 'en' },
    { key: 'real', site: 'YouTube', type: 'Trailer', official: true, iso_639_1: 'en' },
    { key: 'vimeo', site: 'Vimeo', type: 'Trailer', official: true, iso_639_1: 'en' },
  ] },
  'watch/providers': { results: { CA: {
    link: 'https://www.themoviedb.org/movie/550/watch?locale=CA',
    flatrate: [{ provider_id: 8, provider_name: 'Netflix', logo_path: '/n.png' }, { provider_id: 1796, provider_name: 'Netflix Standard with Ads', logo_path: '/a.png' }],
    free: [{ provider_id: 300, provider_name: 'Pluto TV', logo_path: '/p.png' }, { provider_id: 8, provider_name: 'Netflix', logo_path: '/n.png' }],
  } } },
};
const value = (fs: { label: string; value: string }[], label: string) => fs.find((f) => f.label === label)?.value;

test('the viewer’s country comes from their language setting, US when it can’t be told', () => {
  assert.equal(viewerRegion('en-CA'), 'CA');
  assert.equal(viewerRegion('fr'), 'FR');
  assert.equal(viewerRegion('en'), 'US');
  assert.equal(viewerRegion('!!'), 'US');
  assert.equal(flag('BR'), '🇧🇷');
});

test('movie facts: local age rating and cinema date, the first digital release (not a re-release), money, no repeated original title', () => {
  const f = facts(movie, 'movie', 'CA');
  assert.equal(value(f, 'Original title'), undefined);
  assert.equal(value(f, 'Age rating'), '18A');
  assert.match(value(f, 'In cinemas')!, /1999/);
  assert.match(value(f, 'Digital release')!, /2000/);
  assert.equal(value(f, 'Runtime'), '2 hr 19 min');
  assert.equal(value(f, 'Original language'), 'English');
  assert.match(value(f, 'Budget')!, /63,000,000/);
  assert.equal(value(f, 'Studios'), 'Fox 2000, Regency');
  assert.equal(certification(movie, 'JP'), 'R', 'falls back to the US rating');
});

test('TV facts: next episode while airing, last aired once ended, network and country with a flag', () => {
  const show: About = {
    name: 'Cara & Coroa', original_name: 'Cara & Coroa', status: 'Ended', first_air_date: '1995-07-24', last_air_date: '1996-03-30',
    number_of_seasons: 1, number_of_episodes: 209, episode_run_time: [45], networks: [{ name: 'TV Globo' }],
    production_countries: [{ iso_3166_1: 'BR', name: 'Brazil' }], original_language: 'pt', content_ratings: { results: [{ iso_3166_1: 'BR', rating: '12' }] },
  };
  const f = facts({ ...show, name: 'Heads and Tails' }, 'tv', 'BR');
  assert.equal(value(f, 'Original title'), 'Cara & Coroa');
  assert.match(value(f, 'Last aired')!, /1996/);
  assert.equal(value(f, 'Seasons'), '1 season, 209 episodes');
  assert.equal(value(f, 'Network'), 'TV Globo');
  assert.equal(value(f, 'Country'), '🇧🇷 Brazil');
  assert.equal(value(f, 'Age rating'), '12');
  const airing = facts({ ...show, status: 'Returning Series', next_episode_to_air: { air_date: '2027-01-05', season_number: 2, episode_number: 3 } }, 'tv', 'BR');
  assert.match(value(airing, 'Next episode')!, /^S2 E3, .*2027/);
  assert.equal(value(airing, 'Last aired'), undefined);
});

test('scores, crew, trailer, streaming services and links', () => {
  assert.deepEqual(scores(movie, undefined), [{ source: 'tmdb', label: 'TMDB', value: '84%', n: 84 }]);
  assert.deepEqual(scores(movie, { imdb: 8.8, rottenTomatoes: 79, metacritic: 67 }).map((s) => `${s.label} ${s.value}`), ['TMDB 84%', 'IMDb 8.8', 'Rotten Tomatoes 79%', 'Metacritic 67']);
  assert.deepEqual(crew(movie, 'movie').map((g) => `${g.label}: ${g.people.map((p) => p.name).join(', ')}`), ['Directed by: David Fincher', 'Written by: Jim Uhls']);
  assert.deepEqual(crew({ created_by: [{ id: 66633, name: 'Vince Gilligan' }] }, 'tv')[0]!.people[0]!.name, 'Vince Gilligan');
  assert.equal(trailer(movie), 'https://www.youtube-nocookie.com/embed/real?autoplay=1&rel=0', 'official trailer beats a fan upload and a teaser');
  assert.deepEqual(whereToWatch(movie, 'CA')!.services.map((p) => p.provider_name), ['Netflix', 'Pluto TV'], 'ad tiers and repeats folded');
  assert.equal(whereToWatch(movie, 'CA')!.link, 'https://www.themoviedb.org/movie/550/watch?locale=CA');
  assert.equal(whereToWatch({ 'watch/providers': { results: { CA: { link: 'javascript:alert(1)', rent: [{ provider_id: 2, provider_name: 'Apple TV', logo_path: null }] } } } }, 'CA')!.link, undefined, 'only https links are followed');
  assert.equal(whereToWatch(movie, 'GB'), undefined);
  assert.deepEqual(links(movie, 'movie', '550').map((l) => l.label), ['TMDB', 'IMDb', 'Trakt', 'Letterboxd']);
});

test('MuseID’s credits and production details win over TMDB’s; what MuseID lacks stays as TMDB sent it', () => {
  const show = withMuse({
    name: 'Show', status: 'Ended', budget: 5, homepage: 'https://tmdb.example', production_companies: [{ name: 'TMDB Studio' }],
    created_by: [{ id: 1, name: 'Old Creator' }], videos: { results: [{ key: 'k', site: 'YouTube', type: 'Trailer', iso_639_1: 'fr' }] },
    aggregate_credits: { cast: [{ id: 9, name: 'Uncurated', profile_path: null }] },
    muse: {
      credits: {
        cast: [{ name: 'Lead', tmdbId: 10, profilePath: '/l.jpg', character: 'Hero / Villain' }, { name: 'No ID' }],
        crew: [{ name: 'Dana', tmdbId: 11, job: 'Director' }], creators: [{ name: 'Casey', tmdbId: 12 }],
      },
      production: { budget: 7, companies: [{ id: 3, name: 'Studio One' }], countries: [{ iso: 'GB', name: 'United Kingdom' }], numberOfSeasons: 2 },
    },
  } as About & { aggregate_credits?: unknown });
  assert.deepEqual((show as { credits?: { cast?: unknown[] } }).credits?.cast, [{ id: 10, name: 'Lead', profile_path: '/l.jpg', character: 'Hero / Villain' }], 'people without an ID can’t open a page');
  assert.equal(show.aggregate_credits, undefined);
  assert.deepEqual(show.created_by, [{ id: 12, name: 'Casey' }]);
  assert.equal(show.budget, 7);
  assert.equal(show.homepage, 'https://tmdb.example', 'MuseID had none: TMDB’s stays');
  assert.deepEqual(show.production_countries, [{ iso_3166_1: 'GB', name: 'United Kingdom' }]);
  assert.equal(show.videos?.results[0]?.key, 'k', 'trailers stay TMDB’s, in the viewer’s language');
  assert.deepEqual(crew(show, 'tv'), [{ label: 'Created by', people: [{ id: 12, name: 'Casey' }] }]);
  const plain: About = { title: 'No MuseID' };
  assert.deepEqual(withMuse(plain), plain);
});

test('MuseID people without TMDB IDs (cast from TVDB) and empty lists leave TMDB’s cast, crew and studios in place', () => {
  const tmdbCast = [{ id: 9, name: 'Shun Oguri', profile_path: null, character: 'Genji' }];
  const tmdbCrew = [{ id: 7, name: 'Takashi Miike', job: 'Director' }];
  const film = withMuse({
    title: 'Crows Zero II', production_companies: [{ name: 'Toho' }],
    credits: { cast: tmdbCast, crew: tmdbCrew },
    muse: { credits: { cast: [{ name: 'Shun Oguri', profilePath: 'https://artworks.thetvdb.com/p.jpg', character: 'Genji Takaya' }], crew: [], creators: [] }, production: { companies: [], budget: 5 } },
  } as About & { credits: { cast: unknown[]; crew: unknown[] } });
  assert.deepEqual(film.credits, { cast: tmdbCast, crew: tmdbCrew });
  assert.deepEqual(crew(film, 'movie'), [{ label: 'Directed by', people: [{ id: 7, name: 'Takashi Miike', job: 'Director' }] }]);
  assert.deepEqual(film.production_companies, [{ name: 'Toho' }]);
  assert.equal(film.budget, 5);
});
