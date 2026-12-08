import assert from 'node:assert/strict';
import { test } from 'node:test';
import { animeIds, episodeOrderings, findByOrdering, parseAnimeOfflineDatabase, parseWikidataIds, Wikidata, wikidataIdsQuery, type Fetch } from '../src/index.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const UA = 'MUSE-test/0.0 ( test@example.invalid )';

function stub(route: (url: URL, init: RequestInit) => Response) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const f: Fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return route(url, init);
  };
  return { fetch: f, calls };
}

const lit = (value: string) => ({ type: 'literal', value });
const uri = (qid: string) => ({ type: 'uri', value: `http://www.wikidata.org/entity/${qid}` });

test('wikidataIdsQuery anchors on the given id and rejects anything that could inject', () => {
  assert.match(wikidataIdsQuery({ imdbId: 'tt0137523' }), /\?item wdt:P345 "tt0137523" \./);
  assert.match(wikidataIdsQuery({ tmdbMovieId: 550 }), /wdt:P4947 "550"/);
  assert.match(wikidataIdsQuery({ tvdbId: 121361 }), /wdt:P4835 "121361"/);
  assert.match(wikidataIdsQuery({ wikidataId: 'Q190050' }), /VALUES \?item \{ wd:Q190050 \}/);
  for (const p of ['P345', 'P4947', 'P4983', 'P4835', 'P434', 'P436', 'P5646']) assert.ok(wikidataIdsQuery({ tvdbId: 1 }).includes(`wdt:${p} `));
  assert.throws(() => wikidataIdsQuery({ imdbId: 'tt1" . ?x ?y ?z' }));
  assert.throws(() => wikidataIdsQuery({ wikidataId: 'Q1 }' }));
  assert.throws(() => wikidataIdsQuery({ tmdbMovieId: 1.5 }));
});

test('parseWikidataIds folds multi-valued rows per item, earliest year wins', () => {
  const ids = parseWikidataIds({
    results: {
      bindings: [
        { item: uri('Q190050'), itemLabel: lit('Fight Club'), imdb: lit('tt0137523'), tmdbMovie: lit('550'), published: lit('1999-10-15T00:00:00Z') },
        { item: uri('Q190050'), itemLabel: lit('Fight Club'), imdb: lit('tt0137523'), tmdbMovie: lit('550'), published: lit('1999-09-10T00:00:00Z') },
        { item: uri('Q190050'), itemLabel: lit('Fight Club'), published: lit('+1998-01-01T00:00:00Z') },
        { item: uri('Q999'), itemLabel: lit('Q999'), tvdb: lit('81189'), tmdbTv: lit('1396'), anidb: lit('42'), mbArtist: lit('a'), mbReleaseGroup: lit('rg'), started: lit('2008-01-20T00:00:00Z') },
      ],
    },
  });
  assert.equal(ids.length, 2);
  assert.deepEqual(ids[0], {
    wikidataId: 'Q190050',
    label: 'Fight Club',
    year: 1998,
    imdbId: 'tt0137523',
    tmdbMovieId: 550,
    tmdbTvId: null,
    tvdbId: null,
    musicBrainzArtistId: null,
    musicBrainzReleaseGroupId: null,
    anidbId: null,
  });
  assert.equal(ids[1]?.label, null, 'bare QID label means no English label');
  assert.equal(ids[1]?.year, 2008);
  assert.equal(ids[1]?.tvdbId, 81189);
  assert.equal(ids[1]?.tmdbTvId, 1396);
  assert.equal(ids[1]?.anidbId, 42);
  assert.equal(ids[1]?.musicBrainzReleaseGroupId, 'rg');
});

test('Wikidata.idsFor calls the SPARQL endpoint with a user agent', async () => {
  assert.throws(() => new Wikidata({ userAgent: '' }));
  const s = stub(() => json({ results: { bindings: [{ item: uri('Q190050'), itemLabel: lit('Fight Club'), tmdbMovie: lit('550') }] } }));
  const [hit] = await new Wikidata({ userAgent: UA, fetch: s.fetch }).idsFor({ imdbId: 'tt0137523' });
  assert.equal(hit?.tmdbMovieId, 550);
  const call = s.calls[0]!;
  assert.equal(call.url.host, 'query.wikidata.org');
  assert.equal(call.url.searchParams.get('format'), 'json');
  assert.match(call.url.searchParams.get('query') ?? '', /tt0137523/);
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers['user-agent'], UA);
  assert.equal(headers.accept, 'application/sparql-results+json');
});

test('Wikidata.entity detects redirects and deletions', async () => {
  const s = stub((url) => {
    const id = url.searchParams.get('ids');
    if (id === 'Q1') return json({ entities: { Q1: { id: 'Q1', labels: { en: { value: 'Universe' } }, descriptions: { en: { value: 'all of space' } } } } });
    if (id === 'Q2') return json({ entities: { Q2: { id: 'Q3', redirects: { from: 'Q2', to: 'Q3' }, labels: { en: { value: 'Merged' } } } } });
    return json({ entities: { [id!]: { id: id!, missing: '' } } });
  });
  const wd = new Wikidata({ userAgent: UA, fetch: s.fetch });
  assert.deepEqual(await wd.entity('Q1'), { id: 'Q1', label: 'Universe', description: 'all of space', redirect: undefined });
  const merged = await wd.entity('Q2', { at: 5 });
  assert.equal(merged?.id, 'Q3');
  assert.deepEqual(merged?.redirect, { kind: 'redirected', provider: 'wikidata', namespace: 'item', value: 'Q2', redirectTo: 'Q3', at: 5 });
  assert.equal(await wd.entity('Q4'), undefined);
  await assert.rejects(wd.entity('nope'));
  assert.equal(s.calls[0]!.url.searchParams.get('action'), 'wbgetentities');
});

const AOD = {
  license: { name: 'ODbL' },
  data: [
    {
      sources: [
        'https://anidb.net/anime/4563',
        'https://anilist.co/anime/1535',
        'https://kitsu.app/anime/1376',
        'https://myanimelist.net/anime/1535',
        'https://anime-planet.com/anime/death-note',
      ],
      title: 'Death Note',
      type: 'TV',
      episodes: 37,
      animeSeason: { season: 'FALL', year: 2006 },
    },
    { sources: ['https://kitsu.io/anime/7', 'https://anilist.co/anime/9'], title: 'Old Kitsu Domain', type: 'MOVIE', episodes: 1, animeSeason: { year: null } },
    { sources: ['https://notify.moe/anime/xyz'], title: 'No Mapped Ids' },
  ],
};

test('parseAnimeOfflineDatabase maps AniDB/AniList/MAL/Kitsu ids from source URLs', () => {
  const index = parseAnimeOfflineDatabase(JSON.stringify(AOD));
  assert.equal(index.entries.length, 2);
  const dn = animeIds(index, { mal: 1535 });
  assert.deepEqual(dn, { title: 'Death Note', type: 'TV', episodes: 37, year: 2006, anidb: 4563, anilist: 1535, mal: 1535, kitsu: 1376 });
  assert.equal(animeIds(index, { anidb: 4563 }), dn);
  assert.equal(animeIds(index, { anilist: 1535 }), dn);
  assert.equal(animeIds(index, { kitsu: 7 })?.anilist, 9);
  assert.equal(animeIds(index, { anidb: 1 }), undefined);
  assert.equal(parseAnimeOfflineDatabase(AOD).byKitsu.size, 2);
});

const tvdbEpisodes = [
  { id: 101, seasonNumber: 1, number: 1, absoluteNumber: 1 },
  { id: 102, seasonNumber: 1, number: 2, absoluteNumber: 2, dvdSeason: 1, dvdNumber: 3 },
  { id: 103, seasonNumber: 2, number: 1, absoluteNumber: 3 },
  { id: 900, seasonNumber: 0, number: 1, absoluteNumber: 0 },
];

test('episodeOrderings builds unit.numbering with aired, dvd and absolute', () => {
  const dvdOrder = [
    { id: 101, seasonNumber: 1, number: 2 },
    { id: 103, seasonNumber: 1, number: 1 },
  ];
  const units = episodeOrderings(tvdbEpisodes, dvdOrder);
  assert.deepEqual(units, [
    { tvdbId: 101, numbering: { aired: { season: 1, episode: 1 }, dvd: { season: 1, episode: 2 }, absolute: 1 } },
    { tvdbId: 102, numbering: { aired: { season: 1, episode: 2 }, dvd: { season: 1, episode: 3 }, absolute: 2 } },
    { tvdbId: 103, numbering: { aired: { season: 2, episode: 1 }, dvd: { season: 1, episode: 1 }, absolute: 3 } },
    { tvdbId: 900, numbering: { aired: { season: 0, episode: 1 } } },
  ]);
  assert.deepEqual(episodeOrderings([{ seasonNumber: 3, number: 4, absoluteNumber: null }]), [{ tvdbId: undefined, numbering: { aired: { season: 3, episode: 4 } } }]);
});

test('findByOrdering locates a unit in any ordering', () => {
  const units = episodeOrderings(tvdbEpisodes, [{ id: 103, seasonNumber: 1, number: 1 }]);
  assert.equal(findByOrdering(units, 'absolute', 3)?.tvdbId, 103);
  assert.equal(findByOrdering(units, 'aired', { season: 1, episode: 2 })?.tvdbId, 102);
  assert.equal(findByOrdering(units, 'dvd', { season: 1, episode: 1 })?.tvdbId, 103);
  assert.equal(findByOrdering(units, 'dvd', { season: 9, episode: 9 }), undefined);
  assert.equal(findByOrdering(units, 'absolute', 99), undefined);
  assert.throws(() => findByOrdering(units, 'aired', 3));
});

test('Wikidata merges: pages through recent redirects and resolves where each now points', async () => {
  const seen: URLSearchParams[] = [];
  const fetch: Fetch = async (input) => {
    const q = new URL(String(input)).searchParams;
    seen.push(q);
    if (q.get('list') === 'recentchanges') {
      return Response.json(q.get('rccontinue')
        ? { query: { recentchanges: [{ title: 'Q3', timestamp: '2026-12-08T00:20:00Z' }, { title: 'Property:P1', timestamp: '2026-12-08T00:21:00Z' }] } }
        : { continue: { rccontinue: 'page2' }, query: { recentchanges: [{ title: 'Q1', timestamp: '2026-12-08T00:10:00Z' }, { title: 'Q2', timestamp: '2026-12-08T00:15:00Z' }] } });
    }
    // Q2 was merged and later un-merged (no longer a redirect), so only Q1 and Q3 come back.
    return Response.json({ query: { redirects: [{ from: 'Q1', to: 'Q100' }, { from: 'Q3', to: 'Q300' }] } });
  };
  const wd = new Wikidata({ userAgent: 'MUSE-tests/0.0', fetch });
  const { events, latest } = await wd.merges('2026-12-08T00:00:00Z');
  assert.deepEqual(events.map((e) => e.kind === 'redirected' && [e.value, e.redirectTo]), [['Q1', 'Q100'], ['Q3', 'Q300']]);
  assert.equal(latest, '2026-12-08T00:21:00Z');
  assert.equal(seen[0]!.get('rcstart'), '2026-12-08T00:00:00Z');
  assert.equal(seen.at(-1)!.get('titles'), 'Q1|Q2|Q3', 'non-item pages are ignored');
});

test('withdrawn Wikidata IDs pair the duplicate with its current ID, skipping ambiguous ones', async () => {
  const b = (o: string, n: string) => ({ old: { type: 'literal', value: o }, new: { type: 'literal', value: n } });
  const s = stub(() => json({ results: { bindings: [b('1', '2'), b('3', '4'), b('3', '5'), b('6', '6')] } }));
  assert.deepEqual(await new Wikidata({ userAgent: UA, fetch: s.fetch }).withdrawnIds('P4835'), [{ from: '1', to: '2' }]);
  assert.match(s.calls[0]!.url.searchParams.get('query')!, /P2241 wd:Q21441764/);
});
