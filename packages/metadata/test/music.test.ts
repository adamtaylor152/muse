import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcoustId, detectMbRedirect, HttpError, MusicBrainz, type Fetch } from '../src/index.ts';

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
  const starts: number[] = []; // when each request starts, as the throttle spaces them: not after the delay, whose timer can run late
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
  const gaps = starts.slice(1).map((at, i) => at - starts[i]!);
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
