import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcoustId, detectMbRedirect, HttpError, ListenBrainz, lookupTrackPreview, MusicBrainz, type Fetch } from '../src/index.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function stub(route: (url: URL, init: RequestInit) => Response) {
  const calls: { url: URL; init: RequestInit; at: number }[] = [];
  const f: Fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init, at: Date.now() });
    return route(url, init);
  };
  return { fetch: f, calls };
}

const UA = 'MUSE-test/0.0 ( test@example.invalid )';
const RADIOHEAD = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';

test('MusicBrainz requires a user agent and sends it with fmt=json', async () => {
  assert.throws(() => new MusicBrainz({ userAgent: '' }));
  const s = stub(() => json({ artists: [{ id: RADIOHEAD, name: 'Radiohead', 'sort-name': 'Radiohead', type: 'Group', country: 'GB', score: 100, 'life-span': { begin: '1991' } }] }));
  const mb = new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 0 });
  const artists = await mb.searchArtists('radiohead');
  assert.deepEqual(artists[0], {
    mbid: RADIOHEAD,
    name: 'Radiohead',
    sortName: 'Radiohead',
    type: 'Group',
    country: 'GB',
    disambiguation: '',
    begin: '1991',
    end: null,
    score: 100,
  });
  const call = s.calls[0]!;
  assert.equal(call.url.pathname, '/ws/2/artist');
  assert.equal(call.url.searchParams.get('query'), 'radiohead');
  assert.equal(call.url.searchParams.get('fmt'), 'json');
  assert.equal((call.init.headers as Record<string, string>)['user-agent'], UA);
});

test('MusicBrainz serialises requests at least minIntervalMs apart, even when fired concurrently', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const s = stub(() => json({ id: RADIOHEAD, name: 'Radiohead' }));
  const starts: number[] = []; // when each request starts: what the throttle spaces out (the 5ms below jitters on slow runners)
  const slow: Fetch = async (input, init) => {
    starts.push(Date.now());
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return s.fetch(input, init);
  };
  const mb = new MusicBrainz({ userAgent: UA, fetch: slow, minIntervalMs: 40 });
  const t0 = Date.now();
  await Promise.all([mb.artist(RADIOHEAD), mb.artist(RADIOHEAD), mb.artist(RADIOHEAD)]);
  assert.equal(maxInFlight, 1);
  assert.equal(s.calls.length, 3);
  const gaps = starts.slice(1).map((t, i) => t - starts[i]!);
  for (const gap of gaps) assert.ok(gap >= 35, `gap ${gap}ms should be about 40ms or more`);
  assert.ok(Date.now() - t0 >= 75);
});

test('MusicBrainz throttle survives a failed request', async () => {
  let n = 0;
  const s = stub(() => (n++ === 0 ? json({ error: 'Not Found' }, 404) : json({ id: RADIOHEAD, name: 'Radiohead' })));
  const mb = new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 1 });
  const [a, b] = await Promise.allSettled([mb.artist(RADIOHEAD), mb.artist(RADIOHEAD)]);
  assert.equal(a.status, 'rejected');
  assert.ok(a.status === 'rejected' && a.reason instanceof HttpError && a.reason.status === 404);
  assert.equal(b.status, 'fulfilled');
});

test('MusicBrainz artist with release groups', async () => {
  const s = stub((url) => {
    assert.equal(url.searchParams.get('inc'), 'release-groups');
    return json({
      id: RADIOHEAD,
      name: 'Radiohead',
      'release-groups': [{ id: 'rg1', title: 'OK Computer', 'primary-type': 'Album', 'secondary-types': [], 'first-release-date': '1997-05-21' }],
    });
  });
  const artist = await new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 0 }).artist(RADIOHEAD, { inc: ['release-groups'] });
  assert.equal(artist.albums?.[0]?.title, 'OK Computer');
  assert.equal(artist.albums?.[0]?.firstReleaseDate, '1997-05-21');
});

test('MusicBrainz releaseGroups follows browse pages and passes the type filter', async () => {
  const total = 130;
  const s = stub((url) => {
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    assert.equal(url.searchParams.get('artist'), RADIOHEAD);
    assert.equal(url.searchParams.get('type'), 'album|ep');
    const n = Math.min(limit, total - offset);
    return json({
      'release-group-count': total,
      'release-groups': Array.from({ length: n }, (_, i) => ({ id: `rg${offset + i}`, title: `T${offset + i}`, 'primary-type': 'Album' })),
    });
  });
  const groups = await new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 0 }).releaseGroups(RADIOHEAD, { types: ['album', 'ep'] });
  assert.equal(groups.length, total);
  assert.equal(s.calls.length, 2);
  assert.deepEqual(groups[129], { mbid: 'rg129', title: 'T129', primaryType: 'Album', secondaryTypes: [], firstReleaseDate: null, disambiguation: '', artistCredit: null });
});

test('MusicBrainz releaseGroup and recording join artist credits', async () => {
  const s = stub((url) =>
    url.pathname.includes('/release-group/')
      ? json({ id: 'rg1', title: 'Collab', 'artist-credit': [{ name: 'A', joinphrase: ' & ' }, { name: 'B' }] })
      : json({ id: 'rec1', title: 'Song', length: 201000, 'artist-credit': [{ name: 'A' }] }),
  );
  const mb = new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 0 });
  assert.equal((await mb.releaseGroup('rg1')).artistCredit, 'A & B');
  assert.deepEqual(await mb.recording('rec1'), { mbid: 'rec1', title: 'Song', lengthMs: 201000, artistCredit: 'A', disambiguation: '' });
  assert.equal(s.calls[0]!.url.searchParams.get('inc'), 'artist-credits');
});

test('MusicBrainz releases returns editions with media and tracks', async () => {
  const s = stub((url) => {
    assert.equal(url.searchParams.get('release-group'), 'rg1');
    assert.equal(url.searchParams.get('inc'), 'recordings+media');
    return json({
      'release-count': 1,
      releases: [
        {
          id: 'rel1',
          title: 'OK Computer',
          status: 'Official',
          date: '1997-06-16',
          country: 'GB',
          barcode: '',
          media: [
            {
              position: 2,
              format: 'CD',
              'track-count': 1,
              tracks: [{ id: 't1', title: 'Airbag', number: '1', position: 1, length: 284000, recording: { id: 'rec1' } }],
            },
          ],
        },
      ],
    });
  });
  const [ed] = await new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 0 }).releases('rg1');
  assert.equal(ed?.barcode, null);
  assert.deepEqual(ed?.media[0]?.tracks[0], { mbid: 't1', recordingMbid: 'rec1', title: 'Airbag', number: '1', position: 1, disc: 2, lengthMs: 284000 });
});

test('detectMbRedirect reports a merged MBID as a redirect event', async () => {
  const merged = '11111111-1111-1111-1111-111111111111';
  const s = stub(() => json({ id: RADIOHEAD, name: 'Radiohead' }));
  const artist = await new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 0 }).artist(merged);
  assert.deepEqual(detectMbRedirect(merged, artist, { at: 100 }), {
    kind: 'redirected',
    provider: 'musicbrainz',
    namespace: 'artist',
    value: merged,
    redirectTo: RADIOHEAD,
    at: 100,
  });
  assert.equal(detectMbRedirect(RADIOHEAD.toUpperCase(), artist), undefined);
  assert.equal(detectMbRedirect('rg-old', { id: 'rg-new' }, { namespace: 'release-group' })?.namespace, 'release-group');
});

test('AcoustID lookup posts the fingerprint and normalises matches best first', async () => {
  assert.throws(() => new AcoustId({ clientKey: '' }));
  const s = stub((url, init) => {
    assert.equal(url.pathname, '/v2/lookup');
    assert.equal(url.search, '');
    assert.equal(init.method, 'POST');
    const body = new URLSearchParams(String(init.body));
    assert.equal(body.get('client'), 'secret-key');
    assert.equal(body.get('meta'), 'recordings releasegroups');
    assert.equal(body.get('duration'), '284');
    assert.equal(body.get('fingerprint'), 'AQADtE');
    return json({
      status: 'ok',
      results: [
        { id: 'low', score: 0.4 },
        {
          id: 'aid1',
          score: 0.97,
          recordings: [
            {
              id: 'rec1',
              title: 'Airbag',
              duration: 284,
              artists: [{ id: RADIOHEAD, name: 'Radiohead' }],
              releasegroups: [{ id: 'rg1', title: 'OK Computer', type: 'Album' }],
            },
          ],
        },
      ],
    });
  });
  const matches = await new AcoustId({ clientKey: 'secret-key', fetch: s.fetch }).lookup('AQADtE', 283.6);
  assert.deepEqual(
    matches.map((m) => m.acoustId),
    ['aid1', 'low'],
  );
  assert.deepEqual(matches[0]?.recordings[0], {
    mbid: 'rec1',
    title: 'Airbag',
    durationSec: 284,
    artists: [{ mbid: RADIOHEAD, name: 'Radiohead' }],
    releaseGroups: [{ mbid: 'rg1', title: 'OK Computer', type: 'Album' }],
  });
  assert.deepEqual(matches[1]?.recordings, []);
});

test('AcoustID error status throws without leaking the client key', async () => {
  const s = stub(() => json({ status: 'error', error: { code: 4, message: 'invalid API key' } }));
  await assert.rejects(new AcoustId({ clientKey: 'secret-key', fetch: s.fetch }).lookup('x', 10), (err: Error) => {
    assert.match(err.message, /invalid API key/);
    assert.doesNotMatch(err.message, /secret-key/);
    return true;
  });
});

test('MusicBrainz parses genres, ratings, relations, tag searches, series, and collections', async () => {
  const s = stub((url) => {
    if (url.pathname === `/ws/2/artist/${RADIOHEAD}`) {
      return json({
        id: RADIOHEAD,
        name: 'Radiohead',
        area: { name: 'Oxfordshire' },
        genres: [{ name: 'alternative rock', count: 12 }, { name: 'art rock', count: 9 }],
        rating: { value: 4.6, 'votes-count': 310 },
        relations: [{ type: 'official homepage', url: { resource: 'https://radiohead.com' } }],
      });
    }
    if (url.pathname === '/ws/2/series/s1') {
      return json({
        id: 's1',
        name: 'Essential Albums',
        type: 'Release group',
        relations: [
          { type: 'part of', 'ordering-key': 2, 'release-group': { id: 'rg2', title: 'Kid A', 'primary-type': 'Album', 'first-release-date': '2000-10-02' } },
          { type: 'part of', 'ordering-key': 1, 'release-group': { id: 'rg1', title: 'OK Computer', 'primary-type': 'Album', 'first-release-date': '1997-05-21' } },
        ],
      });
    }
    if (url.pathname === '/ws/2/collection/c1') return json({ id: 'c1', name: 'My Vinyl', 'entity-type': 'release_group', editor: 'alex' });
    if (url.pathname === '/ws/2/release-group' && url.searchParams.get('collection') === 'c1') {
      return json({ 'release-groups': [{ id: 'rg1', title: 'OK Computer', 'primary-type': 'Album' }] });
    }
    if (url.pathname === '/ws/2/release-group') {
      return json({ 'release-groups': [{ id: 'rg1', title: 'Loveless', 'primary-type': 'Album' }] });
    }
    return json({}, 404);
  });
  const mb = new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 0 });
  const a = await mb.artist(RADIOHEAD, { inc: ['genres', 'ratings', 'url-rels'] });
  assert.deepEqual(a.genres, ['alternative rock', 'art rock']);
  assert.equal(a.area, 'Oxfordshire');
  assert.deepEqual(a.rating, { value: 4.6, votesCount: 310 });
  assert.deepEqual(a.relations, [{ type: 'official homepage', url: 'https://radiohead.com' }]);

  const series = await mb.series('s1');
  assert.deepEqual(series.items?.map((i) => i.title), ['OK Computer', 'Kid A'], 'series ordered by ordering-key');

  const col = await mb.collection('c1');
  assert.equal(col.owner, 'alex');
  assert.equal(col.items[0]?.title, 'OK Computer');

  const tagged = await mb.searchAlbumsByTag('shoegaze');
  assert.equal(tagged[0]?.title, 'Loveless');
});

test('ListenBrainz client reads sitewide charts, fresh releases, similar artists, and playlists', async () => {
  const dummyRg = '88888888-8888-4888-8888-888888888888';
  const simArtist = '99999999-9999-4999-8999-999999999999';
  const s = stub((url) => {
    if (url.pathname.endsWith('/stats/sitewide/release-groups')) {
      return json({ payload: { release_groups: [{ release_group_mbid: 'rg-1', release_group_name: 'In Rainbows', artist_name: 'Radiohead', artist_mbids: [RADIOHEAD], listen_count: 5000, caa_id: 123, caa_release_mbid: 'rel-1' }] } });
    }
    if (url.pathname.endsWith('/stats/sitewide/artists')) {
      return json({ payload: { artists: [{ artist_mbid: RADIOHEAD, artist_name: 'Radiohead', listen_count: 9000 }] } });
    }
    if (url.pathname.endsWith('/explore/fresh-releases/')) {
      return json({ payload: { releases: [{ release_group_mbid: 'rg-new', release_name: 'New Wave', artist_credit_name: 'Neon Band', artist_mbids: ['a-new'], release_date: '2026-12-15', release_group_primary_type: 'Album' }] } });
    }
    if (url.pathname === '/similar-artists/json') {
      return json([{ artist_mbid: simArtist, name: 'Portishead', score: 92 }, { artist_mbid: RADIOHEAD, name: 'Radiohead', score: 100 }]);
    }
    if (url.pathname.endsWith('/playlist/pl-1')) {
      return json({
        playlist: {
          identifier: 'https://listenbrainz.org/playlist/11111111-2222-3333-4444-555555555555',
          title: 'Weekly Exploration',
          annotation: '<p>Fresh tracks</p>',
          creator: 'listenbrainz',
          track: [{
            title: 'Track One',
            creator: 'Portishead',
            album: 'Dummy',
            identifier: ['https://musicbrainz.org/recording/rec-1'],
            extension: { 'https://musicbrainz.org/doc/jspf#track': { additional_metadata: { release_group_mbid: dummyRg, artists: [{ artist_mbid: simArtist, artist_credit_name: 'Portishead' }] } } },
          }],
        },
      });
    }
    return json({}, 404);
  });
  const lb = new ListenBrainz({ fetch: s.fetch });
  assert.equal((await lb.sitewideReleaseGroups('week', 10))[0]?.title, 'In Rainbows');
  assert.equal((await lb.sitewideArtists('week', 10))[0]?.name, 'Radiohead');
  assert.equal((await lb.freshReleases())[0]?.releaseGroupMbid, 'rg-new');
  const sims = await lb.similarArtists(RADIOHEAD);
  assert.deepEqual(sims.map((x) => x.name), ['Portishead'], 'excludes seed artist itself');
  const pl = await lb.playlist('pl-1');
  assert.equal(pl.description, 'Fresh tracks');
  assert.equal(pl.tracks[0]?.releaseGroupMbid, dummyRg);
});

test('MusicBrainz releaseGroups, releases, and collection paginate completely by default while honoring explicit maxPages', async () => {
  const s = stub((url) => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 100);
    if (url.pathname === '/ws/2/release-group' && url.searchParams.get('artist') === RADIOHEAD) {
      const total = 1050; // > 10 pages of 100
      const n = Math.max(0, Math.min(limit, total - offset));
      return json({
        'release-group-count': total,
        'release-groups': Array.from({ length: n }, (_, i) => ({ id: `rg-${offset + i}`, title: `Album ${offset + i}`, 'primary-type': 'Album' })),
      });
    }
    if (url.pathname === '/ws/2/release' && url.searchParams.get('release-group') === 'rg-big') {
      const total = 130; // > 4 pages of 25
      const n = Math.max(0, Math.min(limit, total - offset));
      return json({
        'release-count': total,
        releases: Array.from({ length: n }, (_, i) => ({ id: `rel-${offset + i}`, title: `Ed ${offset + i}`, status: 'Official', media: [] })),
      });
    }
    if (url.pathname === '/ws/2/collection/c-rg') return json({ id: 'c-rg', name: 'Big Albums', 'entity-type': 'release_group', editor: 'alex' });
    if (url.pathname === '/ws/2/release-group' && url.searchParams.get('collection') === 'c-rg') {
      const total = 150;
      const n = Math.max(0, Math.min(limit, total - offset));
      return json({
        'release-group-count': total,
        'release-groups': Array.from({ length: n }, (_, i) => ({ id: `crg-${offset + i}`, title: `Col Album ${offset + i}`, 'primary-type': 'Album' })),
      });
    }
    if (url.pathname === '/ws/2/collection/c-art') return json({ id: 'c-art', name: 'Big Artists', 'entity-type': 'artist', editor: 'alex' });
    if (url.pathname === '/ws/2/artist' && url.searchParams.get('collection') === 'c-art') {
      const total = 125;
      const n = Math.max(0, Math.min(limit, total - offset));
      return json({
        'artist-count': total,
        artists: Array.from({ length: n }, (_, i) => ({ id: `cart-${offset + i}`, name: `Artist ${offset + i}` })),
      });
    }
    return json({}, 404);
  });

  const mb = new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 0 });
  const allGroups = await mb.releaseGroups(RADIOHEAD);
  assert.equal(allGroups.length, 1050, 'default releaseGroups retrieves full discography beyond 10 pages');
  const boundedGroups = await mb.releaseGroups(RADIOHEAD, { maxPages: 2 });
  assert.equal(boundedGroups.length, 200, 'explicit maxPages still caps discovery calls');

  const allEditions = await mb.releases('rg-big');
  assert.equal(allEditions.length, 130, 'default releases retrieves all editions beyond 4 pages');
  const boundedEditions = await mb.releases('rg-big', { maxPages: 1 });
  assert.equal(boundedEditions.length, 25, 'explicit maxPages still caps discovery calls');

  const colRg = await mb.collection('c-rg');
  assert.equal(colRg.items.length, 150);
  assert.equal(colRg.items[0]!.position, 1);
  assert.equal(colRg.items[149]!.position, 150);

  const colArt = await mb.collection('c-art');
  assert.equal(colArt.items.length, 125);
  assert.equal(colArt.items[124]!.position, 125);
});

test('lookupTrackPreview requires title match and validates artist when supplied', async () => {
  const s = stub((url) => {
    const term = url.searchParams.get('term') ?? '';
    if (term.includes('OK Computer')) {
      return json({
        results: [
          { trackName: 'Paranoid Android', artistName: 'Radiohead', previewUrl: 'https://audio-ssl.itunes.apple.com/pa.m4a' },
          { trackName: 'Karma Police', artistName: 'Radiohead', previewUrl: 'https://audio-ssl.itunes.apple.com/kp.m4a' },
        ],
      });
    }
    if (term.includes('Wrong Artist')) {
      return json({
        results: [
          { trackName: 'Night Drive', artistName: 'Different Band', previewUrl: 'https://audio-ssl.itunes.apple.com/nd.m4a' },
        ],
      });
    }
    return json({
      results: [
        { trackName: 'Paranoid Android (Remastered)', artistName: 'Radiohead', previewUrl: 'https://audio-ssl.itunes.apple.com/pa.m4a' },
      ],
    });
  });

  assert.equal(await lookupTrackPreview('Radiohead', 'OK Computer', s.fetch), null, 'unrelated track title must not be returned');
  assert.equal(await lookupTrackPreview('Wrong Artist', 'Night Drive', s.fetch), null, 'wrong artist must not match when artist is supplied');
  const ok = await lookupTrackPreview('Radiohead', 'Paranoid Android', s.fetch);
  assert.equal(ok?.previewUrl, 'https://audio-ssl.itunes.apple.com/pa.m4a');
});

test('MusicBrainz lookupByIsrc and lookupByBarcode resolve recordings and albums cleanly', async () => {
  const s = stub((url) => {
    if (url.pathname === '/ws/2/isrc/USUM71703861') {
      return json({
        isrc: 'USUM71703861',
        recordings: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            title: 'Midnight City',
            length: 243000,
            'artist-credit': [{ name: 'M83', artist: { id: '22222222-2222-4222-8222-222222222222', name: 'M83' } }],
            releases: [
              { id: 'rel1', title: 'Hurry Up, We’re Dreaming', date: '2011-10-18', 'release-group': { id: '33333333-3333-4333-8333-333333333333', 'primary-type': 'Album' } },
            ],
          },
        ],
      });
    }
    if (url.pathname === '/ws/2/isrc/GBAYE0000000') {
      return json({ error: 'Not Found' }, 404);
    }
    if (url.pathname === '/ws/2/release' && url.searchParams.get('query') === 'barcode:0724385522925') {
      return json({
        releases: [
          {
            id: 'rel-okc',
            title: 'OK Computer',
            date: '1997-05-21',
            'artist-credit': [{ name: 'Radiohead', artist: { id: RADIOHEAD, name: 'Radiohead' } }],
            'release-group': { id: '44444444-4444-4444-8444-444444444444', title: 'OK Computer', 'primary-type': 'Album' },
          },
          {
            id: 'rel-okc-dup',
            title: 'OK Computer',
            date: '1997-06-16',
            'release-group': { id: '44444444-4444-4444-8444-444444444444', title: 'OK Computer', 'primary-type': 'Album' },
          },
        ],
      });
    }
    return json({}, 404);
  });

  const mb = new MusicBrainz({ userAgent: UA, fetch: s.fetch, minIntervalMs: 0 });
  const byIsrc = await mb.lookupByIsrc('us-um7-17-03861');
  assert.equal(byIsrc.length, 1);
  assert.equal(byIsrc[0]!.mbid, '11111111-1111-4111-8111-111111111111');
  assert.equal(byIsrc[0]!.releases?.[0]?.releaseGroupMbid, '33333333-3333-4333-8333-333333333333');

  assert.deepEqual(await mb.lookupByIsrc('GBAYE0000000'), []);
  assert.deepEqual(await mb.lookupByIsrc('not-an-isrc'), []);

  const byUpc = await mb.lookupByBarcode('0724385522925');
  assert.equal(byUpc.length, 1);
  assert.equal(byUpc[0]!.mbid, '44444444-4444-4444-8444-444444444444');
  assert.equal(byUpc[0]!.artistCredit, 'Radiohead');
  assert.deepEqual(await mb.lookupByBarcode('123'), []);
});
