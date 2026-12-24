import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { savePlexToken, userJellyfinToken } from '../src/identity.ts';
import { syncMediaServers } from '../src/routes-mediaserver.ts';
import { clearServerTokenCache } from '../src/watched.ts';
import { syncPlexWatchlist } from '../src/watchlist.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('ms_phase1')); });
after(async () => { if (url) await drop(); });

test('Phase 1: Jellyfin/Emby syncs episodes, durations, section keys, and MusicBrainz ProviderIds; Emby native webhooks work', { skip }, async () => {
  const jfFetch = (async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.pathname === '/Library/VirtualFolders') {
      return Response.json([
        { ItemId: 'lib-tv', Name: 'TV Shows', CollectionType: 'tvshows', Locations: ['/media/tv'] },
        { ItemId: 'lib-music', Name: 'Music', CollectionType: 'music', Locations: ['/media/music'] },
      ]);
    }
    if (u.pathname === '/Items') {
      const types = u.searchParams.get('IncludeItemTypes') ?? '';
      assert.ok(types.includes('Episode'), 'Jellyfin/Emby sync must request Episode items');
      return Response.json({
        TotalRecordCount: 6,
        Items: [
          {
            Id: 'sh-1', Type: 'Series', Name: 'Severance', ProductionYear: 2022,
            Path: '/media/tv/Severance', ProviderIds: { Tvdb: '371980' },
          },
          {
            Id: 'ep-1', Type: 'Episode', Name: 'Good News About Hell', SeriesId: 'sh-1', SeriesName: 'Severance',
            ParentIndexNumber: 1, IndexNumber: 1, RunTimeTicks: 34_200_000_000,
            DateCreated: '2026-05-12T18:23:41.5234123Z',
            Path: '/media/tv/Severance/Season 01/S01E01.mkv',
          },
          {
            Id: 'ar-1', Type: 'MusicArtist', Name: 'Radiohead (Alt Spelling)',
            Path: '/media/music/Radiohead',
            ProviderIds: { MusicBrainzArtist: 'a74b1b7f-71a5-4011-9441-d0b5e4122711' },
          },
          {
            Id: 'al-1', Type: 'MusicAlbum', Name: 'In Rainbows [Remaster]', ParentId: 'ar-1', AlbumArtist: 'Radiohead',
            Path: '/media/music/Radiohead/In Rainbows',
            ProviderIds: { MusicBrainzReleaseGroup: 'b1392450-e666-3926-a536-22c65f834433' },
          },
          {
            Id: 'tr-1', Type: 'Audio', Name: '15 Step', AlbumId: 'al-1', Album: 'In Rainbows',
            ParentIndexNumber: 1, IndexNumber: 1, RunTimeTicks: 2_370_000_000,
            Path: '/media/music/Radiohead/In Rainbows/01 - 15 Step.flac',
            ProviderIds: { MusicBrainzTrack: 'd3333333-e666-3926-a536-22c65f834433' },
          },
        ],
      });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const srv = (await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('emby', 'Emby Home', '{"url":"http://emby:8096","apiKey":"k"}') returning id`,
  )).rows[0]!;
  const show = (await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('series', 'Severance', 2022, now()) returning id`)).rows[0]!;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tvdb', 'series', '371980', $1)`, [show.id]);
  const epUnit = (await db.query<{ id: string }>(
    `insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Good News About Hell', '{"aired":{"season":1,"episode":1}}') returning id`,
    [show.id],
  )).rows[0]!;
  const artist = (await db.query<{ id: string }>(`insert into work (kind, title, added_at) values ('artist', 'Radiohead', now()) returning id`)).rows[0]!;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'artist', 'a74b1b7f-71a5-4011-9441-d0b5e4122711', $1)`, [artist.id]);
  const album = (await db.query<{ id: string }>(`insert into work (kind, title, added_at) values ('album', 'In Rainbows', now()) returning id`)).rows[0]!;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'release_group', 'b1392450-e666-3926-a536-22c65f834433', $1)`, [album.id]);
  const trackUnit = (await db.query<{ id: string }>(
    `insert into unit (work_id, kind, title, numbering) values ($1, 'track', '15 Step', '{"disc":1,"track":1}') returning id`,
    [album.id],
  )).rows[0]!;

  await syncMediaServers(db, { fetch: jfFetch });

  const { rows: epRow } = await db.query(`select type, section_key, work_id, unit_id, duration_ms, match from media_item where server_id = $1 and key = 'ep-1'`, [srv.id]);
  assert.deepEqual(epRow[0], {
    type: 'episode',
    section_key: 'lib-tv',
    work_id: show.id,
    unit_id: epUnit.id,
    duration_ms: 3_420_000,
    match: 'matched',
  });

  const { rows: musicRows } = await db.query(`select key, section_key, work_id, unit_id, match from media_item where server_id = $1 and key in ('ar-1', 'al-1', 'tr-1') order by key`, [srv.id]);
  assert.deepEqual(musicRows, [
    { key: 'al-1', section_key: 'lib-music', work_id: album.id, unit_id: null, match: 'matched' },
    { key: 'ar-1', section_key: 'lib-music', work_id: artist.id, unit_id: null, match: 'matched' },
    { key: 'tr-1', section_key: 'lib-music', work_id: album.id, unit_id: trackUnit.id, match: 'matched' },
  ]);

  // Native Emby webhooks route through parseEmbyWebhook
  const app = buildApp({ db, fetch: jfFetch });
  const { path } = (await app.inject({ method: 'GET', url: '/api/webhooks/url' })).json();
  const movie = (await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'The Matrix', 1999, now()) returning id`)).rows[0]!;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '603', $1)`, [movie.id]);

  const resNew = await app.inject({ method: 'POST', url: path, payload: { Event: 'library.new', Item: { Id: 'm-9', Type: 'Movie', Name: 'The Matrix' } } });
  assert.equal(resNew.statusCode, 204);
  const { rows: jobs } = await db.query<{ kind: string; payload: { serverId?: string } }>(`select kind, payload from job where kind = 'media-sync-quick'`);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.payload.serverId, srv.id, 'Emby library.new must target its serverId so quick sync does not skip non-Plex');

  // Targeted quick sync actually runs for Emby and cleans up removed items across all sections
  const emptyJfFetch = (async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.pathname === '/Library/VirtualFolders') return new Response('', { status: 403 });
    if (u.pathname === '/Items') return Response.json({ TotalRecordCount: 0, Items: [] });
    return new Response('', { status: 404 });
  }) as typeof fetch;
  await syncMediaServers(db, { quick: true, serverId: srv.id, fetch: emptyJfFetch });
  const { rows: [remaining] } = await db.query<{ n: number }>(`select count(*)::int as n from media_item where server_id = $1`, [srv.id]);
  assert.equal(remaining!.n, 0, 'full server cleanup purges stale items even when libraries() fails');

  // Malformed JSON webhook returns 400 cleanly instead of 500
  const badRes = await app.inject({ method: 'POST', url: path, headers: { 'content-type': 'application/json' }, payload: 'null' });
  assert.equal(badRes.statusCode, 400);

  const resPlayed = await app.inject({
    method: 'POST',
    url: path,
    payload: { Event: 'item.markplayed', User: { Id: 'u1', Name: 'Alex' }, Item: { Id: 'm-9', Type: 'Movie', Name: 'The Matrix', ProviderIds: { Tmdb: '603' } } },
  });
  assert.equal(resPlayed.statusCode, 204);
  const { rows: [w] } = await db.query<{ vc: string }>(`select metadata->'watch'->>'viewCount' as vc from work where id = $1`, [movie.id]);
  assert.equal(w?.vc, '1');
  await app.close();
});

test('Phase 1: Jellyfin sign-in supports first-run admin, username collision suffixing, ratingCap, and sealed token', { skip }, async () => {
  let activeUser = { Id: 'jf-admin', Name: 'alice', Policy: { IsAdministrator: true } };
  let activeToken = 'jf-tok-1';
  const jfAuthFetch = (async (input: string | URL) => {
    const u = new URL(String(input));
    if (u.pathname === '/Users/AuthenticateByName') {
      return Response.json({ AccessToken: activeToken, User: activeUser });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  await db.query(`delete from app_user`);
  const app = buildApp({ db, fetch: jfAuthFetch });

  // First-run non-admin Jellyfin user is rejected (403) so a restricted user cannot seize admin
  activeUser = { Id: 'jf-kid-0', Name: 'kid0', Policy: { IsAdministrator: false, MaxParentalRating: 0 } as any };
  const blocked = await app.inject({ method: 'POST', url: '/api/auth/jellyfin', payload: { username: 'kid0', password: 'pw' } });
  assert.equal(blocked.statusCode, 403);

  // First admin user via Jellyfin/Emby becomes admin
  activeUser = { Id: 'jf-admin', Name: 'alice', Policy: { IsAdministrator: true } };
  const first = await app.inject({ method: 'POST', url: '/api/auth/jellyfin', payload: { username: 'alice', password: 'pw' } });
  assert.equal(first.statusCode, 200);
  const { rows: [u1] } = await db.query<{ id: string; username: string; roles: string[] }>(`select id, username, roles from app_user where jellyfin_id = 'jf-admin'`);
  assert.equal(u1?.username, 'alice');
  assert.deepEqual(u1?.roles, ['admin']);
  assert.equal(await userJellyfinToken(db, u1!.id), 'jf-tok-1');

  // Second user with colliding username 'alice' gets suffixed 'alice2' and MaxParentalRating: 0 maps to 'G' (not unrestricted)
  activeUser = { Id: 'jf-kid', Name: 'alice', Policy: { IsAdministrator: false, MaxParentalRating: 0 } as any };
  activeToken = 'jf-tok-2';
  const second = await app.inject({ method: 'POST', url: '/api/auth/jellyfin', payload: { username: 'alice', password: 'pw' } });
  assert.equal(second.statusCode, 200);
  const { rows: [u2] } = await db.query<{ id: string; username: string; roles: string[]; rating_cap: string | null }>(
    `select id, username, roles, rating_cap from app_user where jellyfin_id = 'jf-kid'`,
  );
  assert.equal(u2?.username, 'alice2');
  assert.deepEqual(u2?.roles, ['request', 'create_issues']);
  assert.equal(u2?.rating_cap, 'G');
  assert.equal(await userJellyfinToken(db, u2!.id), 'jf-tok-2');

  // TV-14 (8) maps to PG-13 (never R)
  activeUser = { Id: 'jf-teen', Name: 'teen', Policy: { IsAdministrator: false, MaxParentalRating: 8 } as any };
  activeToken = 'jf-tok-3';
  const third = await app.inject({ method: 'POST', url: '/api/auth/jellyfin', payload: { username: 'teen', password: 'pw' } });
  assert.equal(third.statusCode, 200);
  const { rows: [u3] } = await db.query<{ rating_cap: string | null }>(`select rating_cap from app_user where jellyfin_id = 'jf-teen'`);
  assert.equal(u3?.rating_cap, 'PG-13');

  // What an account made by signing in starts with is the admin's to choose. Until they do: every library, no rules.
  const admin = { cookie: String(first.headers['set-cookie']).split(';')[0]! };
  const teenCookie = { cookie: String(third.headers['set-cookie']).split(';')[0]! };
  const access = async (jellyfinId: string) => (await db.query<{ access: string; playback: Record<string, unknown>; libs: string[] }>(
    `select library_access as access, playback, array(select library_id::text from user_library where user_id = u.id) as libs from app_user u where jellyfin_id = $1`, [jellyfinId])).rows[0]!;
  assert.deepEqual(await access('jf-teen'), { access: 'all', playback: {}, libs: [] });
  const { rows: [lib] } = await db.query<{ id: string }>(`insert into library (name, kind) values ('Guests', 'movie') returning id`);
  const put = (headers: Record<string, string>, payload: unknown) => app.inject({ method: 'PUT', url: '/api/settings/sign-in-defaults', headers, payload: payload as object });
  assert.equal((await put(teenCookie, { libraryIds: [], playback: {} })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/settings/sign-in-defaults', headers: teenCookie })).statusCode, 403);
  assert.equal((await put(admin, { libraryIds: ['00000000-0000-4000-8000-000000000000'], playback: {} })).statusCode, 400, 'a library that does not exist');
  assert.equal((await put(admin, { libraryIds: [`urn:uuid:${lib!.id}`], playback: {} })).statusCode, 400, 'only a plain id');
  assert.equal((await put(admin, { libraryIds: null, playback: { maxStreams: 99 } })).statusCode, 400, 'a rule out of range');
  // The whole choice is sent every time: one half left out, or misspelled, would otherwise open every library.
  assert.equal((await put(admin, { playback: { remote: false } })).statusCode, 400);
  assert.equal((await put(admin, { libraryids: [lib!.id], playback: {} })).statusCode, 400);
  // An id in capitals is the same library, and a rule sent as null is no rule.
  assert.deepEqual((await put(admin, { libraryIds: [lib!.id.toUpperCase()], playback: { remote: false, download: null } })).json(), { libraryIds: [lib!.id], playback: { remote: false } });
  assert.deepEqual((await app.inject({ url: '/api/settings/sign-in-defaults', headers: admin })).json(), { libraryIds: [lib!.id], playback: { remote: false } });
  activeUser = { Id: 'jf-guest', Name: 'guest', Policy: { IsAdministrator: false } };
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/jellyfin', payload: { username: 'guest', password: 'pw' } })).statusCode, 200);
  assert.deepEqual(await access('jf-guest'), { access: 'selected', playback: { remote: false }, libs: [lib!.id] });
  // Someone Jellyfin limits to chosen folders gets fewer than the default, never more: none, until the admin chooses.
  activeUser = { Id: 'jf-limited', Name: 'limited', Policy: { IsAdministrator: false, EnableAllFolders: false } as any };
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/jellyfin', payload: { username: 'limited', password: 'pw' } })).statusCode, 200);
  assert.deepEqual(await access('jf-limited'), { access: 'selected', playback: { remote: false }, libs: [] });
  // People already here keep what they had, and a library removed since is skipped (fewer, never more).
  assert.deepEqual(await access('jf-teen'), { access: 'all', playback: {}, libs: [] });
  await db.query(`delete from library where id = $1`, [lib!.id]);
  activeUser = { Id: 'jf-later', Name: 'later', Policy: { IsAdministrator: false } };
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/jellyfin', payload: { username: 'later', password: 'pw' } })).statusCode, 200);
  assert.deepEqual(await access('jf-later'), { access: 'selected', playback: { remote: false }, libs: [] });
  assert.deepEqual((await app.inject({ url: '/api/settings/sign-in-defaults', headers: admin })).json(), { libraryIds: [], playback: { remote: false } }, 'what is read can be sent back');
  // No libraries at all is a choice too, and not the same as every library.
  assert.deepEqual((await put(admin, { libraryIds: [], playback: {} })).json(), { libraryIds: [], playback: {} });
  activeUser = { Id: 'jf-none', Name: 'none', Policy: { IsAdministrator: false } };
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/jellyfin', payload: { username: 'none', password: 'pw' } })).statusCode, 200);
  assert.deepEqual(await access('jf-none'), { access: 'selected', playback: {}, libs: [] });
  // Every library again.
  assert.deepEqual((await put(admin, { libraryIds: null, playback: {} })).json(), { libraryIds: null, playback: {} });
  await app.close();
});

test('Phase 1: Plex whole-show mark sends 1 show scrobble, serverToken caches resources, and watchlist honors ETag 304', { skip }, async () => {
  clearServerTokenCache();
  let resourceHits = 0;
  let watchlistHits = 0;
  const scrobbles: string[] = [];

  const plexFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const h = new Headers(init?.headers);
    if (u.host === 'plex.tv' && u.pathname === '/api/v2/resources') {
      resourceHits++;
      return Response.json([{ name: 'Plex', provides: 'server', clientIdentifier: 'M-CACHE', owned: true, accessToken: 'srv-tok', connections: [{ uri: 'http://pms-cache:32400', protocol: 'http', local: true, relay: false }] }]);
    }
    if (u.host === 'pms-cache:32400' && u.pathname === '/:/scrobble') {
      scrobbles.push(u.searchParams.get('key') ?? '');
      return new Response(null, { status: 200 });
    }
    if (u.host === 'discover.provider.plex.tv') {
      watchlistHits++;
      if (h.get('if-none-match') === '"etag-1"') return new Response(null, { status: 304, headers: { etag: '"etag-1"' } });
      return new Response(
        JSON.stringify({ MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: 'rk-dune', type: 'movie', title: 'Dune', year: 2021, Guid: [{ id: 'tmdb://438631' }] }] } }),
        { status: 200, headers: { 'content-type': 'application/json', etag: '"etag-1"' } },
      );
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({ db, fetch: plexFetch });
  const pw = await hashPassword('password123');
  const user = (await db.query<{ id: string }>(
    `insert into app_user (username, password_hash, roles, plex_id) values ('plexer', $1, '{request}', '701') returning id`,
    [pw],
  )).rows[0]!;
  await savePlexToken(db, user.id, 'user-plex-tok');
  const srv = (await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('plex', 'Plex', '{"url":"http://pms-cache:32400","token":"owner","machineId":"M-CACHE"}') returning id`,
  )).rows[0]!;
  const show = (await db.query<{ id: string }>(`insert into work (kind, title, added_at) values ('series', 'Big Show', now()) returning id`)).rows[0]!;
  await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, 'show-99', '2', 'show', 'Big Show', $2, 'matched')`, [srv.id, show.id]);
  for (let i = 1; i <= 3; i++) {
    const ep = (await db.query<{ id: string }>(`insert into unit (work_id, kind, numbering) values ($1, 'episode', $2) returning id`, [show.id, { aired: { season: 1, episode: i } }])).rows[0]!;
    await db.query(
      `insert into media_item (server_id, key, section_key, type, parent_key, title, season, episode, work_id, unit_id, match) values ($1, $2, '2', 'episode', 'show-99', $3, 1, $4, $5, $6, 'matched')`,
      [srv.id, `ep-99-${i}`, `Ep ${i}`, i, show.id, ep.id],
    );
  }

  const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'plexer', password: 'password123' } })).headers['set-cookie']).split(';')[0]!;
  // Whole-show mark sends 1 scrobble call for 'show-99' instead of 3 episode calls
  const r1 = await app.inject({ method: 'PUT', url: `/api/works/${show.id}/watched`, headers: { cookie }, payload: { watched: true } });
  assert.equal(r1.statusCode, 200);
  assert.deepEqual(scrobbles, ['show-99']);
  assert.equal(resourceHits, 1);

  // Second mark reuses cached plexResources
  const r2 = await app.inject({ method: 'PUT', url: `/api/works/${show.id}/watched`, headers: { cookie }, payload: { watched: true } });
  assert.equal(r2.statusCode, 200);
  assert.equal(resourceHits, 1, 'serverToken should hit 5-minute cache');

  // Watchlist sync stores ETag and uses 304 on second sync when no local pending edits exist
  await syncPlexWatchlist(db, user.id, 'user-plex-tok', undefined, plexFetch);
  await syncPlexWatchlist(db, user.id, 'user-plex-tok', undefined, plexFetch);
  assert.equal(watchlistHits, 2);
  const { rows: wl } = await db.query(`select title, plex_key from watchlist_item where user_id = $1`, [user.id]);
  assert.deepEqual(wl, [{ title: 'Dune', plex_key: 'rk-dune' }]);

  await app.close();
});
