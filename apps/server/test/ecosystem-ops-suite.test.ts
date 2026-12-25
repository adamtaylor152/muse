import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DelugeClient, RTorrentClient } from '@muse/acquire';
import { Tmdb } from '@muse/metadata';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { stableArrId } from '../src/compat-arr.ts';
import { clearLogs, compareSemver, recordLog, redactText } from '../src/diagnostics.ts';
import { migrate } from '../src/migrate.ts';
import { badgesForWork, buildOverlayFiltergraph, DEFAULT_OVERLAY_CONFIG } from '../src/overlays.ts';

const dbUrl = process.env.DATABASE_URL;

async function freshPool() {
  const schema = `eco_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const admin = new pg.Client({ connectionString: dbUrl });
  let created = false;
  await admin.connect();
  try {
    await admin.query(`create schema ${schema}`);
    created = true;
    await admin.query(`set search_path to ${schema}, public`);
    await migrate(admin);
  } catch (err) {
    if (created) {
      await admin.query(`drop schema if exists ${schema} cascade`).catch(() => undefined);
    }
    throw err;
  } finally {
    await admin.end().catch(() => undefined);
  }
  const db = new pg.Pool({ connectionString: dbUrl, options: `-c search_path=${schema},public` });
  return {
    db,
    cleanup: async () => {
      await db.end();
      const c = new pg.Client({ connectionString: dbUrl });
      await c.connect();
      try {
        await c.query(`drop schema if exists ${schema} cascade`);
      } finally {
        await c.end().catch(() => undefined);
      }
    },
  };
}

function fakeTmdb() {
  const f = (async (input: string | URL) => {
    const u = new URL(String(input));
    const p = u.pathname;
    if (p.endsWith('/movie/550')) {
      return new Response(JSON.stringify({
        id: 550,
        title: 'Fight Club',
        release_date: '1999-10-15',
        overview: 'An insomniac office worker.',
        poster_path: '/fc.jpg',
        vote_average: 8.4,
        external_ids: { imdb_id: 'tt0137523' },
        release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'R' }] }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p.endsWith('/movie/603')) {
      return new Response(JSON.stringify({
        id: 603,
        title: 'The Matrix',
        release_date: '1999-03-31',
        overview: 'A computer hacker learns.',
        poster_path: '/matrix.jpg',
        vote_average: 8.7,
        external_ids: { imdb_id: 'tt0133093' },
        release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'R' }] }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p.endsWith('/find/81189')) {
      return new Response(JSON.stringify({ tv_results: [{ id: 1396 }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p.endsWith('/find/999503')) {
      return new Response(JSON.stringify({ status_message: 'Service unavailable' }), { status: 503, headers: { 'content-type': 'application/json' } });
    }
    if (p.endsWith('/tv/1396')) {
      return new Response(JSON.stringify({
        id: 1396,
        name: 'Breaking Bad',
        first_air_date: '2008-01-20',
        overview: 'Chemistry teacher.',
        poster_path: '/bb.jpg',
        vote_average: 8.9,
        seasons: [{ season_number: 1, episode_count: 1 }],
        external_ids: { tvdb_id: 81189, imdb_id: 'tt0903747' },
        content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-MA' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p.endsWith('/tv/1396/season/1')) {
      return new Response(JSON.stringify({
        season_number: 1,
        episodes: [{ episode_number: 1, name: 'Pilot', air_date: '2008-01-20', runtime: 58 }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ status_message: 'Not found' }), { status: 404 });
  }) as typeof fetch;
  return new Tmdb({ apiKey: 'test-key', fetch: f });
}

test('pure helpers: overlay badge resolution, filtergraph, log redaction, and semver comparison', () => {
  const badges = badgesForWork(
    { resolution: '2160p', hdr: ['DV', 'HDR10'], atmos: true, voteAverage: 8.64, leavingSoon: true },
    { ...DEFAULT_OVERLAY_CONFIG, enabled: true },
  );
  assert.deepEqual(badges.map((b) => b.label), ['4K', 'DV', 'ATMOS', '8.6', 'LEAVING SOON']);

  const vf = buildOverlayFiltergraph(badges, { ...DEFAULT_OVERLAY_CONFIG, enabled: true, corner: 'top-right' });
  assert.match(vf, /drawbox=x=iw-/);
  assert.match(vf, /drawtext=text='4K':x=w-/);
  assert.match(vf, /drawtext=text='LEAVING SOON':x=\(w-text_w\)\/2/);

  const scrubbed = redactText('Failed https://alice:s3cr3t@qbit.local/api?apikey=deadbeef123 Authorization: Bearer abcdef123456789');
  assert.ok(!scrubbed.includes('s3cr3t'));
  assert.ok(!scrubbed.includes('deadbeef123'));
  assert.ok(!scrubbed.includes('abcdef123456789'));
  // A signed stream address, an OpenSubsonic call and tokens printed from a JSON body never reach a log line.
  const lines = redactText([
    'GET /api/v1/video/signed/5b2f0c1e-0000-4000-8000-000000000001?u=7c1d&e=1790000000&s=SIGNATUREVALUE failed',
    'GET /rest/stream.view?u=amy&t=TOKENHASH&s=SALTVALUE&id=tr-1 502',
    'refresh said {"accessToken":"ACCESSVALUE","refreshToken":"REFRESHVALUE"} and callback?code=OIDCCODE&state=x',
  ].join('\n'));
  for (const secret of ['SIGNATUREVALUE', 'TOKENHASH', 'SALTVALUE', 'ACCESSVALUE', 'REFRESHVALUE', 'OIDCCODE']) assert.ok(!lines.includes(secret), secret);
  assert.ok(lines.includes('/api/v1/video/signed/5b2f0c1e-0000-4000-8000-000000000001?[REDACTED]') && lines.includes('/rest/stream.view?[REDACTED]'), 'what was asked for stays readable');

  const more = redactText([
    `body {"password":"it's-PWVALUE","api_key":"KEYVALUE","clientSecret":"CLIENTVALUE"}`,
    'connect postgres://muse:DBVALUE@db:5432/muse failed',
    'Authorization: MediaBrowser Client="x", Token="EMBYVALUE"',
    'Set-Cookie: muse_session=COOKIEVALUE; Path=/',
    'https://media.example/x?sig=SIGVALUE&access_token=ATVALUE&refresh_token=RTVALUE',
  ].join('\n'));
  for (const secret of ['PWVALUE', 'KEYVALUE', 'CLIENTVALUE', 'DBVALUE', 'EMBYVALUE', 'COOKIEVALUE', 'SIGVALUE', 'ATVALUE', 'RTVALUE']) assert.ok(!more.includes(secret), secret);
  // A secret with no quotes round it, and a signed address carried inside another address, percent-encoded.
  const bare = redactText([
    'indexer said token=BARETOKEN and api_key=BAREKEY, apikey: BARECOLON; X-Plex-Token=PLEXVALUE',
    'GET /cast?url=http%3A%2F%2Fmuse.local%2Fapi%2Fvideo%2Ffiles%2F1%2Fstream%3Fst%3DSTVALUE%26sig%3DENCSIG%26token%3DENCTOKEN%26n%3D2 and %253Fkey%253DTWICEVALUE%2526x%253D1',
  ].join('\n'));
  for (const secret of ['BARETOKEN', 'BAREKEY', 'BARECOLON', 'PLEXVALUE', 'STVALUE', 'ENCSIG', 'ENCTOKEN', 'TWICEVALUE']) assert.ok(!bare.includes(secret), secret);
  assert.ok(bare.includes('%26n%3D2') && bare.includes('stream%3Fst%3D[REDACTED]') && bare.includes('indexer said token=[REDACTED] and'), 'the rest stays readable');
  // Quoted after an equals sign, as a number or a header in JSON, and the one-letter parameters of a signed address inside another.
  const rest = redactText([
    `MediaBrowser Token="QUOTEDTOKEN", apikey='QUOTEDKEY' {"token": 1234567890, "x-api-key":"HEADERKEY"} end`,
    '{"cookie":"muse_session=JSONCOOKIE"}',
    'GET /cast?url=http%3A%2F%2Fmuse.local%2Fapi%2Fv1%2Fvideo%2Fsigned%2Fabc%3Fu%3DVIEWERID%26e%3D1790000000%26s%3DENCODEDSIG&n=2',
  ].join('\n'));
  for (const secret of ['QUOTEDTOKEN', 'QUOTEDKEY', '1234567890', 'HEADERKEY', 'JSONCOOKIE', 'VIEWERID', 'ENCODEDSIG']) assert.ok(!rest.includes(secret), secret);
  assert.ok(rest.includes('&n=2') && rest.includes(' end'), 'the rest stays readable');
  // A long line costs no more than a short one: it is cut before the patterns run.
  const started = Date.now();
  assert.ok(redactText('/api/video/signed/x '.repeat(20_000)).length <= 1201);
  assert.ok(Date.now() - started < 1000, 'bounded however long the input');

  assert.ok(compareSemver('0.1.0', '0.2.0') > 0);
  assert.ok(compareSemver('0.2.0', 'v0.2.0') === 0);
  assert.ok(compareSemver('1.0.0', '0.9.9') < 0);
});

test('ecosystem & ops suite: compat *arr v3, poster overlays, seeding/cross-seed, diagnostics/logs/updates, and request voting/quotas', { skip: !dbUrl && 'DATABASE_URL not set' }, async () => {
  const { db, cleanup } = await freshPool();
  clearLogs();

  // Mock external HTTP calls: Plex, qBittorrent, Torznab cross-seed indexer, and GitHub releases.
  const plexUploadedPosters: { ratingKey: string; body: Uint8Array }[] = [];
  const qbRemoved: { hash: string; deleteFiles: string }[] = [];
  const qbAdded: { url: string; paused: string; savepath: string }[] = [];
  const originalPosterBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const badgedPosterBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6]);
  let githubCalls = 0;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

    // GitHub releases API
    if (url.includes('api.github.com/repos/adamtaylor152/muse/releases/latest')) {
      githubCalls++;
      return new Response(JSON.stringify({
        tag_name: 'v9.9.9',
        name: 'Muse 360 v9.9.9',
        html_url: 'https://github.com/adamtaylor152/muse/releases/tag/v9.9.9',
        published_at: '2026-12-09T00:00:00Z',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    // Plex server
    if (url.startsWith('http://plex.test:32400')) {
      if (url.includes('/library/metadata/101/posters') && init?.method === 'POST') {
        const buf = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer());
        plexUploadedPosters.push({ ratingKey: '101', body: buf });
        return new Response('', { status: 200 });
      }
      if (url.includes('/thumb/1')) {
        return new Response(originalPosterBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      if (url.includes('/library/metadata/101')) {
        return new Response(JSON.stringify({
          MediaContainer: {
            Metadata: [{ ratingKey: '101', type: 'movie', title: 'The Matrix', thumb: '/library/metadata/101/thumb/1', Media: [] }],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ MediaContainer: {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    // qBittorrent mock
    if (url.startsWith('http://qbit.test:8080')) {
      if (url.includes('/auth/login')) {
        return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=test-sid; Path=/' } });
      }
      if (url.includes('/app/version')) {
        return new Response('v4.6.5', { status: 200 });
      }
      if (url.includes('/torrents/info')) {
        return new Response(JSON.stringify([
          { hash: 'aaaa1111', name: 'The.Matrix.1999.2160p.REMUX', size: 50_000_000_000, completed: 50_000_000_000, progress: 1, eta: 8640000, state: 'uploading', ratio: 2.5, seeding_time: 1200, save_path: '/downloads/complete', category: 'muse' },
          { hash: 'bbbb2222', name: 'Still.Seeding.Movie.2024', size: 10_000_000_000, completed: 10_000_000_000, progress: 1, eta: 8640000, state: 'uploading', ratio: 0.4, seeding_time: 600, save_path: '/downloads/complete', category: 'muse' },
          { hash: 'cccc3333', name: 'Orphaned.Random.Archive', size: 4_000_000_000, completed: 4_000_000_000, progress: 1, eta: 8640000, state: 'stalledUP', ratio: 0.1, seeding_time: 3600, save_path: '/downloads/other', category: 'other' },
          { hash: 'dddd4444', name: 'Dead.Tracker.Release', size: 2_000_000_000, completed: 2_000_000_000, progress: 1, eta: 8640000, state: 'stalledUP', ratio: 0.0, seeding_time: 7200, save_path: '/downloads/complete', category: 'muse' },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/torrents/trackers')) {
        if (url.includes('hash=dddd4444')) {
          return new Response(JSON.stringify([{ url: 'https://tracker.private/announce', status: 4, msg: 'Unregistered torrent' }]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify([{ url: 'https://tracker.private/announce', status: 2, msg: '' }]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/torrents/delete')) {
        const body = new URLSearchParams(String(init?.body ?? ''));
        qbRemoved.push({ hash: body.get('hashes') ?? '', deleteFiles: body.get('deleteFiles') ?? '' });
        return new Response('', { status: 200 });
      }
      if (url.includes('/torrents/add')) {
        const fd = init?.body as FormData;
        qbAdded.push({ url: String(fd.get('urls') ?? ''), paused: String(fd.get('paused') ?? ''), savepath: String(fd.get('savepath') ?? '') });
        return new Response('Ok.', { status: 200 });
      }
    }

    // Torznab cross-seed indexer mock
    if (url.startsWith('http://tracker-b.test/api')) {
      if (url.includes('t=caps')) {
        return new Response(
          `<caps><searching><search available="yes" supportedParams="q"/><movie-search available="yes" supportedParams="q,imdbid"/></searching><categories><category id="2000" name="Movies"/></categories></caps>`,
          { status: 200, headers: { 'content-type': 'application/xml' } },
        );
      }
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
         <rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
           <channel>
             <item>
               <title>The.Matrix.1999.2160p.UHD.BluRay.REMUX.DV.Atmos-GROUP</title>
               <guid>cs-exact-1</guid>
               <enclosure url="magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567" length="50000000000" type="application/x-bittorrent"/>
               <torznab:attr name="size" value="50000000000"/>
               <torznab:attr name="seeders" value="42"/>
             </item>
             <item>
               <title>The.Matrix.1999.1080p.WEB-DL</title>
               <guid>cs-wrong-size</guid>
               <enclosure url="magnet:?xt=urn:btih:fedcba9876543210fedcba9876543210fedcba98" length="5000000000" type="application/x-bittorrent"/>
               <torznab:attr name="size" value="5000000000"/>
               <torznab:attr name="seeders" value="10"/>
             </item>
           </channel>
         </rss>`,
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }

    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({
    db,
    tmdb: fakeTmdb(),
    fetch: mockFetch,
    overlayRenderer: async () => badgedPosterBytes,
  });

  try {
    // Setup admin + household members (alice with quota, bob, kid with PG cap)
    const setupRes = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'password123' } });
    assert.equal(setupRes.statusCode, 201);
    const adminCookie = setupRes.headers['set-cookie'] as string;

    const apiKeyRes = await app.inject({ method: 'POST', url: '/api/me/api-key', headers: { cookie: adminCookie } });
    const adminApiKey = apiKeyRes.json().apiKey as string;

    const mkUser = async (username: string, roles: string[], extra: Record<string, unknown> = {}) => {
      const r = await app.inject({
        method: 'POST',
        url: '/api/users',
        headers: { cookie: adminCookie },
        payload: { username, password: 'password123', roles, ...extra },
      });
      assert.equal(r.statusCode, 201, r.body);
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: 'password123' } });
      assert.equal(login.statusCode, 200);
      return { id: r.json().id as string, cookie: login.headers['set-cookie'] as string };
    };

    const alice = await mkUser('alice', ['request'], { quota: { movie: { limit: 2, days: 7 } } });
    const bob = await mkUser('bob', ['request']);
    const kid = await mkUser('kid', ['request'], { ratingCap: 'PG' });

    // ---------- 1. Sonarr / Radarr v3 Compatibility Bridge ----------
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/compat/radarr/api/v3/system/status', headers: { cookie: alice.cookie } })).statusCode,
      403,
      'non-admin blocked from *arr compat API',
    );

    // ?apikey= query param authentication (nzb360 / LunaSea / Homepage style)
    const radarrStatus = await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/system/status?apikey=${encodeURIComponent(adminApiKey)}` });
    assert.equal(radarrStatus.statusCode, 200);
    assert.equal(radarrStatus.json().appName, 'Radarr');
    assert.equal(radarrStatus.json().instanceName, 'Muse 360');

    // Add movie via Radarr v3 bridge
    const addMovie = await app.inject({
      method: 'POST',
      url: '/api/compat/radarr/api/v3/movie',
      headers: { 'x-api-key': adminApiKey },
      payload: { tmdbId: 603, addOptions: { searchForMovie: true } },
    });
    assert.equal(addMovie.statusCode, 201, addMovie.body);
    assert.equal(addMovie.json().title, 'The Matrix');
    assert.equal(addMovie.json().tmdbId, 603);
    const matrixWorkId = addMovie.json().museId as string;

    // List movies via Radarr v3 bridge
    const moviesList = await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/movie?apikey=${encodeURIComponent(adminApiKey)}` });
    assert.equal(moviesList.statusCode, 200);
    assert.equal(moviesList.json().length, 1);

    // Add series via Sonarr v3 bridge using tvdbId lookup
    const addSeries = await app.inject({
      method: 'POST',
      url: '/api/compat/sonarr/api/v3/series',
      headers: { 'x-api-key': adminApiKey },
      payload: { tvdbId: 81189 },
    });
    assert.equal(addSeries.statusCode, 201, addSeries.body);
    assert.equal(addSeries.json().title, 'Breaking Bad');

    // Sonarr command + Radarr missing + health + queue + release/push
    const cmdRes = await app.inject({
      method: 'POST',
      url: '/api/compat/sonarr/api/v3/command',
      headers: { 'x-api-key': adminApiKey },
      payload: { name: 'RssSync' },
    });
    assert.equal(cmdRes.statusCode, 201);
    assert.equal(cmdRes.json().status, 'queued');

    const missingRes = await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/wanted/missing?apikey=${encodeURIComponent(adminApiKey)}` });
    assert.equal(missingRes.statusCode, 200);
    assert.equal(missingRes.json().totalRecords, 1);

    // Sonarr rootfolder queries 'series' kind (not 'tv') and invalid rootFolderPath is rejected before adding
    await db.query(`insert into root_folder (path, kind) values ('/media/tv', 'series')`);
    const sonarrRoots = await app.inject({ method: 'GET', url: `/api/compat/sonarr/api/v3/rootfolder?apikey=${encodeURIComponent(adminApiKey)}` });
    assert.equal(sonarrRoots.statusCode, 200);
    assert.equal(sonarrRoots.json().length, 1);
    assert.equal(sonarrRoots.json()[0].path, '/media/tv');

    const badRoot = await app.inject({
      method: 'POST',
      url: '/api/compat/radarr/api/v3/movie',
      headers: { 'x-api-key': adminApiKey },
      payload: { tmdbId: 603, rootFolderPath: '/media/tv' },
    });
    assert.equal(badRoot.statusCode, 400);

    const pushRes = await app.inject({
      method: 'POST',
      url: '/api/compat/radarr/api/v3/release/push',
      headers: { 'x-api-key': adminApiKey },
      payload: { title: 'Unknown.Movie.2099.1080p.WEB-DL', downloadUrl: 'magnet:?xt=urn:btih:1111111111111111111111111111111111111111', protocol: 'torrent', size: 2_000_000_000 },
    });
    assert.equal(pushRes.statusCode, 200);
    assert.ok(Array.isArray(pushRes.json()), 'native /release/push returns an array for autobrr');
    assert.equal(pushRes.json()[0].rejected, true);

    // ---------- 2. Kometa-Grade Visual Poster Overlays ----------
    // Attach a 4K DV Atmos file + Plex media_item + Leaving Soon queue row to The Matrix
    await db.query(
      `insert into file (work_id, path, size, release_title, facts)
       values ($1, '/media/movies/The Matrix (1999)/The.Matrix.1999.2160p.mkv', 50000000000, 'The.Matrix.1999.2160p.UHD.BluRay.REMUX.DV.Atmos-GROUP', $2::jsonb)`,
      [matrixWorkId, JSON.stringify({ resolution: '2160p', hdr: ['DV'], atmos: true })],
    );
    await db.query(
      `insert into retention_item (work_id, status, expires_at, reason) values ($1, 'queued', now() + interval '7 days', 'Unwatched')`,
      [matrixWorkId],
    );
    const { rows: [plexSrv] } = await db.query<{ id: string }>(
      `insert into media_server (kind, name, settings) values ('plex', 'Test Plex', $1::jsonb) returning id`,
      [JSON.stringify({ url: 'http://plex.test:32400', token: 'SUPER_SECRET_PLEX_TOKEN_999' })],
    );
    await db.query(
      `insert into media_item (server_id, key, type, title, work_id, section_key) values ($1, '101', 'movie', 'The Matrix', $2, '1')`,
      [plexSrv!.id, matrixWorkId],
    );

    const cfgPut = await app.inject({
      method: 'PUT',
      url: '/api/overlays/config',
      headers: { cookie: adminCookie },
      payload: { enabled: true, corner: 'top-right', style: 'pill' },
    });
    assert.equal(cfgPut.statusCode, 200);
    assert.equal(cfgPut.json().config.corner, 'top-right');

    const prevRes = await app.inject({ method: 'GET', url: '/api/overlays/preview', headers: { cookie: adminCookie } });
    assert.equal(prevRes.statusCode, 200);
    const matrixPrev = prevRes.json().items.find((i: { workId: string }) => i.workId === matrixWorkId);
    assert.deepEqual(matrixPrev.badges.map((b: { label: string }) => b.label), ['4K', 'DV', 'ATMOS', '8.7', 'LEAVING SOON']);

    const apply1 = await app.inject({ method: 'POST', url: '/api/overlays/apply', headers: { cookie: adminCookie }, payload: {} });
    assert.equal(apply1.statusCode, 200, apply1.body);
    assert.equal(apply1.json().applied, 1);
    assert.equal(plexUploadedPosters.length, 1);
    assert.deepEqual([...plexUploadedPosters[0]!.body], [...badgedPosterBytes]);

    // Second apply is idempotent
    const apply2 = await app.inject({ method: 'POST', url: '/api/overlays/apply', headers: { cookie: adminCookie }, payload: {} });
    assert.equal(apply2.json().applied, 0);
    assert.equal(apply2.json().skipped, 1);

    // Restore uploads original bytes back and clears backup
    const restoreRes = await app.inject({ method: 'POST', url: '/api/overlays/restore', headers: { cookie: adminCookie }, payload: {} });
    assert.equal(restoreRes.statusCode, 200);
    assert.equal(restoreRes.json().restored, 1);
    assert.equal(plexUploadedPosters.length, 2);
    assert.deepEqual([...plexUploadedPosters[1]!.body], [...originalPosterBytes]);

    // ---------- 3. Seeding, Ratio & Cross-Seed Manager ----------
    const { rows: [qbClient] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled, category)
       values ('qBittorrent', 'qbittorrent', $1::jsonb, true, 'muse') returning id`,
      [JSON.stringify({ url: 'http://qbit.test:8080', username: 'admin', password: 'SUPER_SECRET_QBIT_PASSWORD_777' })],
    );
    await db.query(
      `insert into indexer (name, implementation, settings, options, enabled)
       values
         ('TrackerA', 'torznab', $1::jsonb, $2::jsonb, true),
         ('TrackerB', 'torznab', $3::jsonb, $4::jsonb, true)`,
      [
        JSON.stringify({ url: 'http://tracker-a.test/api', apiKey: 'SUPER_SECRET_INDEXER_KEY_111' }),
        JSON.stringify({ seedRatioLimit: 2.0, seedTimeMinutes: 1440 }),
        JSON.stringify({ url: 'http://tracker-b.test/api', apiKey: 'SUPER_SECRET_INDEXER_KEY_222' }),
        JSON.stringify({ enableInteractiveSearch: true }),
      ],
    );
    // Insert two imported grabs: aaaa1111 (ratio 2.5 >= 2.0 -> remove!) and bbbb2222 (ratio 0.4 < 2.0 -> keep!)
    await db.query(
      `insert into grab (work_id, client_id, client_item_id, status, release)
       values
         ($1, $2, 'aaaa1111', 'imported', $3::jsonb),
         ($1, $2, 'bbbb2222', 'imported', $4::jsonb)`,
      [
        matrixWorkId,
        qbClient!.id,
        JSON.stringify({ guid: 'g1', title: 'The.Matrix.1999.2160p.REMUX', downloadUrl: 'http://a', protocol: 'torrent', categories: [2000], indexer: 'TrackerA' }),
        JSON.stringify({ guid: 'g2', title: 'Still.Seeding.Movie.2024', downloadUrl: 'http://b', protocol: 'torrent', categories: [2000], indexer: 'TrackerA' }),
      ],
    );

    const auditRes = await app.inject({ method: 'GET', url: '/api/seeding/audit', headers: { cookie: adminCookie } });
    assert.equal(auditRes.statusCode, 200, auditRes.body);
    assert.equal(auditRes.json().summary.total, 4);
    assert.equal(auditRes.json().summary.orphaned, 1);
    assert.equal(auditRes.json().summary.trackerErrors, 1);
    assert.equal(auditRes.json().summary.reclaimableBytes, 6_000_000_000);

    const enforceRes = await app.inject({ method: 'POST', url: '/api/seeding/enforce', headers: { cookie: adminCookie } });
    assert.equal(enforceRes.statusCode, 200);
    assert.equal(enforceRes.json().checked, 2);
    assert.equal(enforceRes.json().removed, 1);
    assert.equal(enforceRes.json().skipped, 1);
    assert.equal(qbRemoved.length, 1);
    assert.equal(qbRemoved[0]!.hash, 'aaaa1111');
    assert.equal(qbRemoved[0]!.deleteFiles, 'true');

    // Manual torrent delete
    const delTor = await app.inject({
      method: 'DELETE',
      url: `/api/seeding/torrents/${qbClient!.id}/cccc3333?deleteData=false`,
      headers: { cookie: adminCookie },
    });
    assert.equal(delTor.statusCode, 200);
    assert.equal(qbRemoved.at(-1)!.hash, 'cccc3333');
    assert.equal(qbRemoved.at(-1)!.deleteFiles, 'false');

    // Cross-seed search matches exact 50GB torrent on TrackerB and ignores 5GB torrent
    const csSearch = await app.inject({
      method: 'POST',
      url: '/api/seeding/cross-seed/search',
      headers: { cookie: adminCookie },
      payload: { workId: matrixWorkId },
    });
    assert.equal(csSearch.statusCode, 200, csSearch.body);
    assert.equal(csSearch.json().matches.length, 1);
    assert.equal(csSearch.json().matches[0].matchKind, 'exact-size');
    assert.equal(csSearch.json().matches[0].release.indexer, 'TrackerB');

    const csAdd = await app.inject({
      method: 'POST',
      url: '/api/seeding/cross-seed/add',
      headers: { cookie: adminCookie },
      payload: {
        workId: matrixWorkId,
        downloadUrl: csSearch.json().matches[0].release.downloadUrl,
        title: csSearch.json().matches[0].release.title,
      },
    });
    assert.equal(csAdd.statusCode, 201);
    assert.equal(csAdd.json().paused, true);
    assert.equal(qbAdded.length, 1);
    assert.equal(qbAdded[0]!.paused, 'true');
    assert.equal(qbAdded[0]!.savepath, '/downloads/complete');

    // ---------- 4. Live Log Viewer, Redacted Support Diagnostics & Release Update Checker ----------
    recordLog('warn', 'test-suite', 'Connection failed to https://admin:topsecret@host/api?apikey=MY_SECRET_KEY_888');
    const logsRes = await app.inject({ method: 'GET', url: '/api/system/logs?level=warn&q=Connection', headers: { cookie: adminCookie } });
    assert.equal(logsRes.statusCode, 200);
    assert.equal(logsRes.json().entries.length, 1);
    assert.ok(!logsRes.json().entries[0].message.includes('topsecret'));
    assert.ok(!logsRes.json().entries[0].message.includes('MY_SECRET_KEY_888'));

    const diagRes = await app.inject({ method: 'GET', url: '/api/system/diagnostics', headers: { cookie: adminCookie } });
    assert.equal(diagRes.statusCode, 200);
    assert.match(String(diagRes.headers['content-disposition']), /muse-diagnostics\.json/);
    const diagRaw = diagRes.body;
    assert.ok(!diagRaw.includes('SUPER_SECRET_PLEX_TOKEN_999'), 'Plex token stripped from diagnostics');
    assert.ok(!diagRaw.includes('SUPER_SECRET_QBIT_PASSWORD_777'), 'qBit password stripped from diagnostics');
    assert.ok(!diagRaw.includes('SUPER_SECRET_INDEXER_KEY_111'), 'indexer key stripped from diagnostics');
    assert.ok(!diagRaw.includes('SUPER_SECRET_INDEXER_KEY_222'), 'indexer key 2 stripped from diagnostics');
    assert.ok(diagRes.json().database.migrationsApplied >= 30);

    const upd1 = await app.inject({ method: 'GET', url: '/api/system/update?fresh=1', headers: { cookie: adminCookie } });
    assert.equal(upd1.statusCode, 200);
    assert.equal(upd1.json().latestVersion, '9.9.9');
    assert.equal(upd1.json().updateAvailable, true);
    assert.equal(githubCalls, 1);
    // Second call uses 24h cache
    const upd2 = await app.inject({ method: 'GET', url: '/api/system/update', headers: { cookie: adminCookie } });
    assert.equal(upd2.statusCode, 200);
    assert.equal(githubCalls, 1);

    // ---------- 5. Household Request Upvoting ("+1" Auto-Approve) & Quota Meter ----------
    const setVotes = await app.inject({
      method: 'PUT',
      url: '/api/settings/requests',
      headers: { cookie: adminCookie },
      payload: { autoApproveVotes: 2 },
    });
    assert.equal(setVotes.statusCode, 200);
    assert.equal(setVotes.json().autoApproveVotes, 2);

    // Alice requests Fight Club (R) -> pending with 1 automatic vote from Alice
    const reqCreate = await app.inject({
      method: 'POST',
      url: '/api/requests',
      headers: { cookie: alice.cookie },
      payload: { type: 'movie', tmdbId: 550 },
    });
    assert.equal(reqCreate.statusCode, 201, reqCreate.body);
    const reqId = reqCreate.json().id as string;

    // Alice's quota meter now shows 1 of 2 movies left + autoApproveVotes = 2
    const quotaRes = await app.inject({ method: 'GET', url: '/api/me/quota', headers: { cookie: alice.cookie } });
    assert.equal(quotaRes.statusCode, 200);
    assert.equal(quotaRes.json().movie.left, 1);
    assert.equal(quotaRes.json().movie.limit, 2);
    assert.equal(quotaRes.json().autoApproveVotes, 2);

    // Kid (PG cap) cannot see or upvote R-rated request
    const kidReqs = await app.inject({ method: 'GET', url: '/api/requests?status=pending', headers: { cookie: kid.cookie } });
    assert.equal(kidReqs.json().length, 0);
    const kidVote = await app.inject({ method: 'POST', url: `/api/requests/${reqId}/vote`, headers: { cookie: kid.cookie } });
    assert.equal(kidVote.statusCode, 403);

    // Bob sees Alice's pending request with 1 vote, upvotes it -> hits 2 votes -> auto-approved!
    const bobReqs = await app.inject({ method: 'GET', url: '/api/requests?status=pending', headers: { cookie: bob.cookie } });
    assert.equal(bobReqs.statusCode, 200);
    assert.equal(bobReqs.json().length, 1);
    assert.equal(bobReqs.json()[0].voteCount, 1);
    assert.equal(bobReqs.json()[0].votedByMe, false);

    const bobVote = await app.inject({ method: 'POST', url: `/api/requests/${reqId}/vote`, headers: { cookie: bob.cookie } });
    assert.equal(bobVote.statusCode, 200, bobVote.body);
    assert.equal(bobVote.json().voted, true);
    assert.equal(bobVote.json().voteCount, 2);
    assert.equal(bobVote.json().autoApproved, true);

    // Request is now approved and Fight Club is in the library!
    const { rows: [approvedRow] } = await db.query<{ status: string }>(`select status from request where id = $1`, [reqId]);
    assert.equal(approvedRow!.status, 'approved');
    const { rows: [fcWork] } = await db.query<{ added_at: string | null }>(`select added_at from work where title = 'Fight Club'`);
    assert.ok(fcWork?.added_at, 'Fight Club was added to library automatically on reaching 2 votes');
  } finally {
    await app.close();
    await cleanup();
  }
});

test('Deluge and rTorrent populate seedingSeconds from client metadata', async () => {
  const deluge = new DelugeClient({
    url: 'http://deluge.test:8112',
    password: 'pw',
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      const { method, id } = JSON.parse(String(init?.body ?? '{}'));
      const ok = (result: unknown, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify({ id, result, error: null }), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
      if (method === 'auth.login') return ok(true, { 'set-cookie': '_session_id=s1; Path=/json' });
      if (method === 'web.connected') return ok(true);
      if (method === 'web.update_ui') {
        return ok({
          torrents: {
            abc123: { name: 'Seed.Movie', total_size: 1000, total_done: 1000, progress: 100, eta: 0, state: 'Seeding', ratio: 1.2, seeding_time: 7200 },
          },
        });
      }
      return ok(null);
    }) as typeof fetch,
  });
  const dItems = await deluge.list();
  assert.equal(dItems[0]?.seedingSeconds, 7200);

  const finishedTs = Math.floor(Date.now() / 1000) - 3600;
  const rtorrent = new RTorrentClient({
    url: 'http://rt.test:8000',
    fetch: (async () => {
      const vals = ['EF56', 'Seed.Show', 1000, 1000, 0, 1, 1, 1, '/dl/tv', 'tv', 1500, '', 0, 0, finishedTs];
      const rowXml = `<value><array><data>${vals.map((v) => (typeof v === 'number' ? `<value><i8>${v}</i8></value>` : `<value><string>${v}</string></value>`)).join('')}</data></array></value>`;
      return new Response(`<methodResponse><params><param><value><array><data>${rowXml}</data></array></value></param></params></methodResponse>`, {
        status: 200,
        headers: { 'content-type': 'text/xml' },
      });
    }) as typeof fetch,
  });
  const rItems = await rtorrent.list();
  assert.ok((rItems[0]?.seedingSeconds ?? 0) >= 3590 && (rItems[0]?.seedingSeconds ?? 0) <= 3610);
});

test('Batch C regressions: compat-arr validation/routing, overlays rank/fingerprint/restore, seeding renames/cross-seed, and request voting safety', { skip: !dbUrl && 'DATABASE_URL not set' }, async () => {
  const { db, cleanup } = await freshPool();
  const originalPosterBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const badgedPosterBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 7, 7, 7]);
  const plexUploads: Uint8Array[] = [];
  const qb2Added: { url: string; savepath: string }[] = [];
  const qbRemoved: string[] = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('http://plex.test:32400')) {
      if (url.includes('/library/metadata/202/posters') && init?.method === 'POST') {
        const buf = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer());
        plexUploads.push(buf);
        return new Response('', { status: 200 });
      }
      if (url.includes('/thumb/1')) return new Response(originalPosterBytes, { status: 200 });
      if (url.includes('/library/metadata/202')) {
        return new Response(JSON.stringify({ MediaContainer: { Metadata: [{ ratingKey: '202', type: 'movie', title: 'The Matrix', thumb: '/library/metadata/202/thumb/1', Media: [] }] } }), { status: 200 });
      }
      return new Response(JSON.stringify({ MediaContainer: {} }), { status: 200 });
    }
    if (url.startsWith('http://qbit1.test:8080')) {
      if (url.includes('/auth/login')) return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=q1; Path=/' } });
      if (url.includes('/torrents/info')) {
        return new Response(JSON.stringify([
          { hash: 'ren11111', name: 'Renamed.Tracker.Release', size: 5_000_000_000, completed: 5_000_000_000, progress: 1, eta: 8640000, state: 'uploading', ratio: 2.2, seeding_time: 1200, save_path: '/dl/1', category: 'muse' },
        ]), { status: 200 });
      }
      if (url.includes('/torrents/delete')) {
        const body = new URLSearchParams(String(init?.body ?? ''));
        qbRemoved.push(body.get('hashes') ?? '');
        return new Response('', { status: 200 });
      }
      if (url.includes('/torrents/add')) return new Response('Ok.', { status: 200 });
    }
    if (url.startsWith('http://qbit2.test:8080')) {
      if (url.includes('/auth/login')) return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=q2; Path=/' } });
      if (url.includes('/torrents/info')) {
        return new Response(JSON.stringify([
          { hash: 'own22222', name: 'Owned.By.Client2', size: 8_000_000_000, completed: 8_000_000_000, progress: 1, eta: 8640000, state: 'uploading', ratio: 0.2, seeding_time: 300, save_path: '/dl/client2', category: 'muse' },
        ]), { status: 200 });
      }
      if (url.includes('/torrents/add')) {
        const fd = init?.body as FormData;
        qb2Added.push({ url: String(fd.get('urls') ?? ''), savepath: String(fd.get('savepath') ?? '') });
        return new Response('Ok.', { status: 200 });
      }
    }
    if (url.startsWith('http://deluge-nodur.test:8112')) {
      const { method, id } = JSON.parse(String(init?.body ?? '{}'));
      const ok = (result: unknown, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify({ id, result, error: null }), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
      if (method === 'auth.login') return ok(true, { 'set-cookie': '_session_id=nd1; Path=/json' });
      if (method === 'web.connected') return ok(true);
      if (method === 'web.update_ui') {
        return ok({ torrents: { nodur111: { name: 'NoDuration.Seed', total_size: 1000, total_done: 1000, progress: 100, eta: 0, state: 'Seeding', ratio: 0.1 } } });
      }
      return ok(null);
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({ db, tmdb: fakeTmdb(), fetch: mockFetch, overlayRenderer: async () => badgedPosterBytes });
  try {
    const setupRes = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'password123' } });
    const adminCookie = setupRes.headers['set-cookie'] as string;
    const adminApiKey = (await app.inject({ method: 'POST', url: '/api/me/api-key', headers: { cookie: adminCookie } })).json().apiKey as string;

    const mkUser = async (username: string, roles: string[], extra: Record<string, unknown> = {}) => {
      const r = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: adminCookie }, payload: { username, password: 'password123', roles, ...extra } });
      assert.equal(r.statusCode, 201, r.body);
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: 'password123' } });
      return { id: r.json().id as string, cookie: login.headers['set-cookie'] as string };
    };
    const alice = await mkUser('alice', ['request']);
    const bob = await mkUser('bob', ['request']);
    const kid = await mkUser('kid', ['request'], { ratingCap: 'PG' });

    // --- compat-arr: qualityProfileId default reporting (52.26) & selection (52.5) ---
    await db.query(
      `insert into quality_target (name, is_default, config) values ('Balanced 1080p', true, '{}'::jsonb)`,
    );
    const profilesRes = await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/qualityprofile?apikey=${encodeURIComponent(adminApiKey)}` });
    assert.equal(profilesRes.statusCode, 200);
    const profiles = profilesRes.json() as { id: number; museId: string; name: string }[];
    assert.ok(profiles.length >= 1);
    const defaultProfile = profiles[0]!;

    const { rows: [altTarget] } = await db.query<{ id: string }>(
      `insert into quality_target (name, is_default, config) values ('Ultra 4K', false, '{}'::jsonb) returning id`,
    );
    const altProfileId = stableArrId(altTarget!.id);

    // Unknown qualityProfileId rejected before adding (52.5)
    const badProfile = await app.inject({
      method: 'POST',
      url: '/api/compat/radarr/api/v3/movie',
      headers: { 'x-api-key': adminApiKey },
      payload: { tmdbId: 550, qualityProfileId: 999999 },
    });
    assert.equal(badProfile.statusCode, 400);

    // Selected qualityProfileId applied on add (52.5)
    const addWithProfile = await app.inject({
      method: 'POST',
      url: '/api/compat/radarr/api/v3/movie',
      headers: { 'x-api-key': adminApiKey },
      payload: { tmdbId: 550, qualityProfileId: altProfileId },
    });
    assert.equal(addWithProfile.statusCode, 201, addWithProfile.body);
    assert.equal(addWithProfile.json().qualityProfileId, altProfileId);

    // Movie with no explicit target_id reports effective default profile ID (52.26)
    const addDefault = await app.inject({
      method: 'POST',
      url: '/api/compat/radarr/api/v3/movie',
      headers: { 'x-api-key': adminApiKey },
      payload: { tmdbId: 603 },
    });
    assert.equal(addDefault.statusCode, 201);
    assert.equal(addDefault.json().qualityProfileId, defaultProfile.id);
    const matrixId = addDefault.json().museId as string;

    // Calendar validation rejects arrays and malformed dates (52.20)
    assert.equal((await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/calendar?start=2025-01-01&start=2025-01-02&apikey=${encodeURIComponent(adminApiKey)}` })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/calendar?start=2025-02-30&apikey=${encodeURIComponent(adminApiKey)}` })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/calendar?start=2025-01-01T00:00:00Z&end=2025-02-01&apikey=${encodeURIComponent(adminApiKey)}` })).statusCode, 200);

    // Pagination rejects floats and non-integers (52.25)
    assert.equal((await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/queue?pageSize=2.5&apikey=${encodeURIComponent(adminApiKey)}` })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/wanted/missing?page=0&apikey=${encodeURIComponent(adminApiKey)}` })).statusCode, 400);
    assert.equal((await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/queue?page=999999&pageSize=200&apikey=${encodeURIComponent(adminApiKey)}` })).statusCode, 400);

    // Unsupported command rejected without queuing search-missing (52.22)
    const unsupportedCmd = await app.inject({
      method: 'POST',
      url: '/api/compat/sonarr/api/v3/command',
      headers: { 'x-api-key': adminApiKey },
      payload: { name: 'SeasonSearch' },
    });
    assert.equal(unsupportedCmd.statusCode, 400);

    // RssSync enqueues with { manual: true } (52.23)
    const rssCmd = await app.inject({
      method: 'POST',
      url: '/api/compat/radarr/api/v3/command',
      headers: { 'x-api-key': adminApiKey },
      payload: { name: 'RssSync' },
    });
    assert.equal(rssCmd.statusCode, 201);
    const { rows: [rssJob] } = await db.query<{ payload: { manual?: boolean } }>(`select payload from job where dedupe_key = 'compat:rss-sync' limit 1`);
    assert.equal(rssJob?.payload?.manual, true);

    // Ambiguous colliding bridge ID rejected with 409 on MoviesSearch (52.21)
    const idA = '00000000-0000-4000-8000-000000000394';
    const idB = '00000000-0000-4000-8000-00000000226b';
    assert.equal(stableArrId(idA), stableArrId(idB));
    await db.query(`insert into work (id, kind, title, added_at, status) values ($1, 'movie', 'Collide A', now(), 'active'), ($2, 'movie', 'Collide B', now(), 'active')`, [idA, idB]);
    const ambigCmd = await app.inject({
      method: 'POST',
      url: '/api/compat/radarr/api/v3/command',
      headers: { 'x-api-key': adminApiKey },
      payload: { name: 'MoviesSearch', movieIds: [stableArrId(idA)] },
    });
    assert.equal(ambigCmd.statusCode, 409);

    // Orphaned episodes excluded from Sonarr /wanted/missing (52.24)
    const addSeries = await app.inject({
      method: 'POST',
      url: '/api/compat/sonarr/api/v3/series',
      headers: { 'x-api-key': adminApiKey },
      payload: { tvdbId: 81189 },
    });
    assert.equal(addSeries.statusCode, 201);
    const bbId = addSeries.json().museId as string;
    await db.query(
      `insert into unit (work_id, kind, title, status, monitored, air_date, numbering)
       values
         ($1, 'episode', 'Active Ep', 'active', true, '2020-01-01', '{"aired":{"season":1,"episode":1}}'::jsonb),
         ($1, 'episode', 'Orphan Ep', 'orphaned', true, '2020-01-02', '{"aired":{"season":1,"episode":2}}'::jsonb)`,
      [bbId],
    );
    const sonarrMissing = await app.inject({ method: 'GET', url: `/api/compat/sonarr/api/v3/wanted/missing?apikey=${encodeURIComponent(adminApiKey)}` });
    assert.equal(sonarrMissing.statusCode, 200);
    assert.equal(sonarrMissing.json().totalRecords, 1);
    assert.equal(sonarrMissing.json().records[0].title, 'Active Ep');

    // TVDB lookup upstream 503 propagates as 502 (not 400) (52.27)
    const tvdbErr = await app.inject({
      method: 'POST',
      url: '/api/compat/sonarr/api/v3/series',
      headers: { 'x-api-key': adminApiKey },
      payload: { tvdbId: 999503 },
    });
    assert.equal(tvdbErr.statusCode, 502);

    // Malformed /release/push body (JSON null or missing required fields) rejected with 400 (52.28)
    const nullPush = await app.inject({
      method: 'POST',
      url: '/api/compat/radarr/api/v3/release/push',
      headers: { 'x-api-key': adminApiKey, 'content-type': 'application/json' },
      payload: 'null',
    });
    assert.equal(nullPush.statusCode, 400);

    // /queue reports unknown sizeleft as null when no live snapshot exists (52.29)
    await db.query(
      `insert into grab (work_id, status, release) values ($1, 'downloading', '{"title":"Matrix.DL","protocol":"torrent","sizeBytes":1000000}'::jsonb)`,
      [matrixId],
    );
    const qRes = await app.inject({ method: 'GET', url: `/api/compat/radarr/api/v3/queue?apikey=${encodeURIComponent(adminApiKey)}` });
    assert.equal(qRes.statusCode, 200);
    assert.equal(qRes.json().records[0].sizeleft, null);

    // --- overlays: quality rank (52.37), appearance fingerprint (52.38), restore when final badge disappears (52.39) ---
    await db.query(
      `insert into file (work_id, path, size, facts)
       values
         ($1, '/media/movies/matrix-2160.mkv', 50000000000, '{"resolution":"2160p"}'::jsonb),
         ($1, '/media/movies/matrix-720.mkv', 2000000000, '{"resolution":"720p"}'::jsonb)`,
      [matrixId],
    );
    const { rows: [plexSrv] } = await db.query<{ id: string }>(
      `insert into media_server (kind, name, settings) values ('plex', 'Plex2', '{"url":"http://plex.test:32400","token":"tok"}'::jsonb) returning id`,
    );
    await db.query(`insert into media_item (server_id, key, type, title, work_id, section_key) values ($1, '202', 'movie', 'The Matrix', $2, '1')`, [plexSrv!.id, matrixId]);

    await app.inject({
      method: 'PUT',
      url: '/api/overlays/config',
      headers: { cookie: adminCookie },
      payload: { enabled: true, show4k: true, showHdr: false, showAtmos: false, showRating: false, showLeavingSoon: false, corner: 'top-left', style: 'pill' },
    });
    const prev = await app.inject({ method: 'GET', url: '/api/overlays/preview', headers: { cookie: adminCookie } });
    const prevMatrix = prev.json().items.find((i: { workId: string }) => i.workId === matrixId);
    assert.deepEqual(prevMatrix.badges.map((b: { label: string }) => b.label), ['4K'], '2160p wins over 720p (52.37)');

    const ovApply1 = await app.inject({ method: 'POST', url: '/api/overlays/apply', headers: { cookie: adminCookie }, payload: { workIds: [matrixId] } });
    assert.equal(ovApply1.json().applied, 1);
    assert.equal(plexUploads.length, 1);

    // Changing corner triggers re-apply (52.38)
    await app.inject({ method: 'PUT', url: '/api/overlays/config', headers: { cookie: adminCookie }, payload: { corner: 'bottom-right' } });
    const ovApply2 = await app.inject({ method: 'POST', url: '/api/overlays/apply', headers: { cookie: adminCookie }, payload: { workIds: [matrixId] } });
    assert.equal(ovApply2.json().applied, 1, 'corner change invalidates overlay fingerprint');
    assert.equal(plexUploads.length, 2);

    // Turning off final badge restores original poster on next apply (52.39)
    await app.inject({ method: 'PUT', url: '/api/overlays/config', headers: { cookie: adminCookie }, payload: { show4k: false } });
    const ovApply3 = await app.inject({ method: 'POST', url: '/api/overlays/apply', headers: { cookie: adminCookie }, payload: { workIds: [matrixId] } });
    assert.equal(ovApply3.json().restored, 1);
    assert.equal(plexUploads.length, 3);
    assert.deepEqual([...plexUploads[2]!], [...originalPosterBytes]);

    // --- seeding: indexer rename resilience (52.40), unknown seedingSeconds error (52.41), cross-seed client & mapping (52.14) ---
    const { rows: [qb1] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled, category, created_at)
       values ('qBit1', 'qbittorrent', '{"url":"http://qbit1.test:8080","username":"a","password":"b"}'::jsonb, true, 'muse', now() - interval '2 minutes') returning id`,
    );
    const { rows: [qb2] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled, category, created_at)
       values ('qBit2', 'qbittorrent', '{"url":"http://qbit2.test:8080","username":"a","password":"b"}'::jsonb, true, 'muse', now() - interval '1 minute') returning id`,
    );
    const { rows: [delNoDur] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled, category, created_at)
       values ('DelugeNoDur', 'deluge', '{"url":"http://deluge-nodur.test:8112","password":"pw"}'::jsonb, true, 'muse', now()) returning id`,
    );
    const { rows: [ixRenamed] } = await db.query<{ id: string }>(
      `insert into indexer (name, implementation, settings, options, enabled)
       values ('TrackerRenamed', 'torznab', '{"url":"http://x","apiKey":"k"}'::jsonb, '{"seedRatioLimit":2.0}'::jsonb, true) returning id`,
    );
    const { rows: [ixTimeOnly] } = await db.query<{ id: string }>(
      `insert into indexer (name, implementation, settings, options, enabled)
       values ('TimeOnlyTracker', 'torznab', '{"url":"http://y","apiKey":"k"}'::jsonb, '{"seedRatioLimit":0,"seedTimeMinutes":60}'::jsonb, true) returning id`,
    );
    await db.query(
      `insert into grab (work_id, client_id, client_item_id, status, release, grabbed_at)
       values
         ($1, $2, 'ren11111', 'imported', $5::jsonb, now() - interval '10 minutes'),
         ($1, $3, 'own22222', 'imported', $6::jsonb, now()),
         ($1, $4, 'nodur111', 'imported', $7::jsonb, now() - interval '5 minutes')`,
      [
        matrixId,
        qb1!.id,
        qb2!.id,
        delNoDur!.id,
        JSON.stringify({ guid: 'r1', title: 'Renamed.Tracker.Release', downloadUrl: 'http://a', protocol: 'torrent', categories: [2000], indexer: 'OldTrackerName', indexerId: ixRenamed!.id }),
        JSON.stringify({ guid: 'r2', title: 'Owned.By.Client2', downloadUrl: 'http://b', protocol: 'torrent', categories: [2000], indexer: 'Other' }),
        JSON.stringify({ guid: 'r3', title: 'NoDuration.Seed', downloadUrl: 'http://c', protocol: 'torrent', categories: [2000], indexer: 'TimeOnlyTracker', indexerId: ixTimeOnly!.id }),
      ],
    );

    const enf = await app.inject({ method: 'POST', url: '/api/seeding/enforce', headers: { cookie: adminCookie } });
    assert.equal(enf.statusCode, 200);
    assert.ok(qbRemoved.includes('ren11111'), 'seed goal matched via indexerId after indexer rename (52.40)');
    assert.equal(enf.json().errors.length, 0, 'missing seeding duration should not be a fatal enforcement error');
    assert.ok(enf.json().warnings.some((w: string) => w.includes('did not report') && w.includes('seeding duration')), 'unknown seedingSeconds reported clearly as a warning instead of silent zero (52.41)');

    // Cross-seed prefers client owning work's most recent grab (qBit2, not qBit1) (52.14)
    const csClient2 = await app.inject({
      method: 'POST',
      url: '/api/seeding/cross-seed/add',
      headers: { cookie: adminCookie },
      payload: { workId: matrixId, downloadUrl: 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222', title: 'Matrix CrossSeed' },
    });
    assert.equal(csClient2.statusCode, 201, csClient2.body);
    assert.equal(csClient2.json().clientName, 'qBit2');
    assert.equal(csClient2.json().savePath, '/dl/client2');
    assert.equal(qb2Added[0]?.savepath, '/dl/client2');

    // --- routes-people: music request visibility under cap (52.43), concurrent vote toggles (52.42), close-before-vote (52.48), autoApproveVotes=1 (52.45), TMDB-unavailable guard (52.46), mine/pagination (52.47) ---
    await app.inject({ method: 'PUT', url: '/api/settings/requests', headers: { cookie: adminCookie }, payload: { autoApproveVotes: 0 } });
    const kidMusic = await app.inject({
      method: 'POST',
      url: '/api/requests/music',
      headers: { cookie: kid.cookie },
      payload: { type: 'album', mbid: '11111111-1111-4111-8111-111111111111', title: 'Discovery', artistName: 'Daft Punk' },
    });
    assert.equal(kidMusic.statusCode, 201, kidMusic.body);
    const kidMusicReqId = kidMusic.json().id as string;

    const kidOwn = await app.inject({ method: 'GET', url: '/api/requests?mine=true', headers: { cookie: kid.cookie } });
    assert.equal(kidOwn.statusCode, 200);
    assert.equal(kidOwn.json().length, 1, 'kid sees own music request under PG cap (52.43)');
    assert.equal(kidOwn.json()[0].id, kidMusicReqId);

    // Kid can withdraw initial vote on own music request (52.43)
    const kidWithdraw = await app.inject({ method: 'POST', url: `/api/requests/${kidMusicReqId}/vote`, headers: { cookie: kid.cookie } });
    assert.equal(kidWithdraw.statusCode, 200, kidWithdraw.body);
    assert.equal(kidWithdraw.json().voted, false);
    assert.equal(kidWithdraw.json().voteCount, 0);

    // Concurrent vote toggles by same user behave like two sequential toggles -> final state: 0 votes (52.42)
    const [t1, t2] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/requests/${kidMusicReqId}/vote`, headers: { cookie: bob.cookie } }),
      app.inject({ method: 'POST', url: `/api/requests/${kidMusicReqId}/vote`, headers: { cookie: bob.cookie } }),
    ]);
    assert.equal(t1.statusCode, 200);
    assert.equal(t2.statusCode, 200);
    assert.deepEqual([t1.json().voted, t2.json().voted].sort(), [false, true]);
    const { rows: [voteAfter] } = await db.query<{ n: number }>(`select count(*)::int as n from request_vote where request_id = $1 and user_id = $2`, [kidMusicReqId, bob.id]);
    assert.equal(voteAfter!.n, 0);

    // Declined request rejects subsequent vote without writing vote (52.48)
    const dec = await app.inject({ method: 'POST', url: `/api/requests/${kidMusicReqId}/decline`, headers: { cookie: adminCookie }, payload: {} });
    assert.equal(dec.statusCode, 200);
    const voteAfterDecline = await app.inject({ method: 'POST', url: `/api/requests/${kidMusicReqId}/vote`, headers: { cookie: alice.cookie } });
    assert.equal(voteAfterDecline.statusCode, 409);

    // autoApproveVotes = 1 evaluates immediately on requester's initial vote (52.45)
    await app.inject({ method: 'PUT', url: '/api/settings/requests', headers: { cookie: adminCookie }, payload: { autoApproveVotes: 1 } });
    const reqAuto1 = await app.inject({
      method: 'POST',
      url: '/api/requests',
      headers: { cookie: alice.cookie },
      payload: { type: 'movie', tmdbId: 550 },
    });
    assert.equal(reqAuto1.statusCode, 201, reqAuto1.body);
    assert.equal(reqAuto1.json().status, 'approved');

    // Pagination & mine=true work cleanly on GET /api/requests (52.47)
    const mineAlice = await app.inject({ method: 'GET', url: '/api/requests?mine=true&limit=1&offset=0', headers: { cookie: alice.cookie } });
    assert.equal(mineAlice.statusCode, 200);
    assert.equal(mineAlice.json().length, 1);

    // TMDB-unavailable app refuses approval & auto-approval, leaving request pending (52.46)
    await app.inject({ method: 'PUT', url: '/api/settings/requests', headers: { cookie: adminCookie }, payload: { autoApproveVotes: 2 } });
    const reqPending = await app.inject({
      method: 'POST',
      url: '/api/requests',
      headers: { cookie: alice.cookie },
      payload: { type: 'movie', tmdbId: 603 },
    });
    assert.equal(reqPending.statusCode, 201);
    const pendingId = reqPending.json().id as string;

    const appNoTmdb = buildApp({ db, fetch: mockFetch });
    try {
      const noTmdbVote = await appNoTmdb.inject({ method: 'POST', url: `/api/requests/${pendingId}/vote`, headers: { cookie: bob.cookie } });
      assert.equal(noTmdbVote.statusCode, 503);
      assert.equal(noTmdbVote.json().autoApproved, false);
      const { rows: [stillPending] } = await db.query<{ status: string }>(`select status from request where id = $1`, [pendingId]);
      assert.equal(stillPending!.status, 'pending');
    } finally {
      await appNoTmdb.close();
    }
  } finally {
    await app.close();
    await cleanup();
  }
});
