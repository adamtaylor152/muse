import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { dropCollections, syncCollections } from '../src/collections.ts';
import { applyOverlays, restoreOverlays, setOverlayConfig } from '../src/overlays.ts';
import { importServerHistory } from '../src/plays.ts';
import { syncMediaServerWatched } from '../src/watched.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('ms_phase2')); });
after(async () => { if (url) await drop(); });

test('Phase 2: Jellyfin/Emby two-way watched sync, day-one history import, BoxSet list collections, overlays, and artwork/metadata curation', { skip }, async () => {
  const playedMarks: string[] = [];
  const boxsetItems = new Map<string, string[]>();
  const uploadedPosters: string[] = [];
  const remoteDownloads: string[] = [];
  let updatedMeta: Record<string, any> | undefined;
  let jfWatched = new Set<string>(['jf-m1']);

  const jfFetch = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const method = init?.method ?? 'GET';
    const playedMatch = /^\/Users\/([^/]+)\/PlayedItems\/([^/]+)$/.exec(u.pathname);
    if (playedMatch) {
      playedMarks.push(`${method} ${playedMatch[1]} ${playedMatch[2]}`);
      return Response.json({ Played: method === 'POST' });
    }
    if (u.pathname === '/Users') {
      return Response.json([{ Id: 'jf-u1', Name: 'sam', Policy: { IsAdministrator: true } }]);
    }
    if (u.pathname === '/Users/jf-u1/Items') {
      const items = [...jfWatched].map((id) => ({
        Id: id,
        Type: id === 'jf-m1' ? 'Movie' : 'Episode',
        Name: id === 'jf-m1' ? 'Dune' : 'Pilot',
        SeriesName: id === 'jf-m1' ? undefined : 'Severance',
        ParentIndexNumber: id === 'jf-m1' ? undefined : 1,
        IndexNumber: id === 'jf-m1' ? undefined : 1,
        UserData: { Played: true, PlayCount: 1, LastPlayedDate: '2026-10-01T12:00:00Z' },
      }));
      return Response.json({ TotalRecordCount: items.length, Items: items });
    }
    if (u.pathname === '/Collections' && method === 'POST') {
      const ids = (u.searchParams.get('Ids') ?? '').split(',').filter(Boolean);
      boxsetItems.set('box-sub-1', ids);
      return Response.json({ Id: 'box-sub-1' });
    }
    if (u.pathname === '/Collections/box-sub-1/Items') {
      const ids = (u.searchParams.get('Ids') ?? '').split(',').filter(Boolean);
      const cur = new Set(boxsetItems.get('box-sub-1') ?? []);
      if (method === 'POST') for (const id of ids) cur.add(id);
      if (method === 'DELETE') for (const id of ids) cur.delete(id);
      boxsetItems.set('box-sub-1', [...cur]);
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Items/box-sub-1' && method === 'DELETE') {
      boxsetItems.delete('box-sub-1');
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Items' && u.searchParams.get('Ids') === 'box-sub-1') {
      return Response.json({ Items: boxsetItems.has('box-sub-1') ? [{ Id: 'box-sub-1', Type: 'BoxSet' }] : [] });
    }
    if (u.pathname === '/Items' && u.searchParams.get('ParentId') === 'box-sub-1') {
      assert.equal(u.searchParams.get('Recursive'), 'false', 'BoxSet children must be queried with Recursive=false');
      return Response.json({ Items: (boxsetItems.get('box-sub-1') ?? []).map((id) => ({ Id: id })) });
    }
    if (u.pathname === '/Items' && u.searchParams.get('Ids') === 'jf-m1') {
      return Response.json({
        Items: [{
          Id: 'jf-m1', Type: 'Movie', Name: 'Dune', SortName: 'Dune', Overview: 'Old summary', Path: '/movies/Dune.mkv',
          MediaSources: [{ Id: 's1', Container: 'mkv', MediaStreams: [{ Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160, VideoRangeType: 'DOVI' }] }],
        }],
      });
    }
    if (u.pathname === '/Items/jf-m1/Images/Primary' && method === 'GET') {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    if (u.pathname === '/Items/jf-m1/Images/Primary' && method === 'POST') {
      uploadedPosters.push(`${new Headers(init?.headers).get('content-type')}:${String(init?.body ?? '')}`);
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Items/jf-m1/RemoteImages' && method === 'GET') {
      return Response.json({ Images: [{ Url: 'https://img.example/jf-poster.jpg', ProviderName: 'TMDB' }] });
    }
    if (u.pathname.endsWith('/RemoteImages/Download') && method === 'POST') {
      remoteDownloads.push(`${u.pathname}?${u.searchParams.toString()}`);
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Users/jf-u1/Items/jf-m1' && method === 'GET') {
      return Response.json({ Id: 'jf-m1', Name: 'Dune', SortName: 'Dune', Overview: 'Old', LockedFields: [] });
    }
    if (u.pathname === '/Items/jf-m1' && method === 'POST') {
      updatedMeta = JSON.parse(String(init?.body ?? '{}'));
      return new Response(null, { status: 204 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const app = buildApp({ db, fetch: jfFetch });
  const pw = await hashPassword('password123');
  const user = (await db.query<{ id: string }>(
    `insert into app_user (username, password_hash, roles, jellyfin_id) values ('sam', $1, '{admin}', 'jf-u1') returning id`,
    [pw],
  )).rows[0]!;
  const srv = (await db.query<{ id: string }>(
    `insert into media_server (kind, name, settings) values ('jellyfin', 'Jelly Home', '{"url":"http://jf:8096","apiKey":"k"}') returning id`,
  )).rows[0]!;
  const film = (await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Dune', 2021, now()) returning id`)).rows[0]!;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '438631', $1)`, [film.id]);
  await db.query(`insert into file (work_id, path, size, facts) values ($1, '/movies/Dune.mkv', 50000000000, '{"resolution":"2160p","hdr":["DV"]}')`, [film.id]);
  await db.query(`insert into media_item (server_id, key, section_key, type, title, duration_ms, work_id, match) values ($1, 'jf-m1', 'lib-1', 'movie', 'Dune', 9300000, $2, 'matched')`, [srv.id, film.id]);

  // 1. Two-way watched mark on Jellyfin
  const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'sam', password: 'password123' } })).headers['set-cookie']).split(';')[0]!;
  const markRes = await app.inject({ method: 'PUT', url: `/api/works/${film.id}/watched`, headers: { cookie }, payload: { watched: true } });
  assert.equal(markRes.statusCode, 200);
  assert.equal(markRes.json().onJellyfin, true);
  assert.deepEqual(playedMarks, ['POST jf-u1 jf-m1']);

  // Unmark clears on Jellyfin
  const unmarkRes = await app.inject({ method: 'PUT', url: `/api/works/${film.id}/watched`, headers: { cookie }, payload: { watched: false } });
  assert.equal(unmarkRes.statusCode, 200);
  assert.deepEqual(playedMarks, ['POST jf-u1 jf-m1', 'DELETE jf-u1 jf-m1']);

  // Sync reads IsPlayed=true from Jellyfin into MUSE, then removes manual mark when unwatched on Jellyfin
  await syncMediaServerWatched(db, jfFetch);
  assert.equal((await db.query<{ n: number }>(`select count(*)::int as n from play_event where session = 'manual:' || $1 || ':jf-m1'`, [user.id])).rows[0]!.n, 1);
  jfWatched = new Set();
  await syncMediaServerWatched(db, jfFetch);
  assert.equal((await db.query<{ n: number }>(`select count(*)::int as n from play_event where session = 'manual:' || $1 || ':jf-m1'`, [user.id])).rows[0]!.n, 0);

  // 2. Day-one Jellyfin history import supersedes existing manual: mark (no double-counting)
  jfWatched = new Set(['jf-m1']);
  await syncMediaServerWatched(db, jfFetch);
  const imported = await importServerHistory(db, srv.id, jfFetch);
  assert.equal(imported, 1);
  assert.equal(await importServerHistory(db, srv.id, jfFetch), 0, 'idempotent re-import');
  assert.equal((await db.query<{ n: number }>(`select count(*)::int as n from play_event where server_id = $1 and item_key = 'jf-m1'`, [srv.id])).rows[0]!.n, 1, 'superseded manual mark removed');

  // 3. Subscribed list collections sync to Jellyfin BoxSet (including recreate when BoxSet deleted in Jellyfin -> 200 empty)
  const sub = (await db.query<{ id: string }>(
    `insert into list_subscription (user_id, list_id, title, mode, options) values ($1, 'trakt:top', 'Top Sci-Fi', 'shelf', '{"plexCollection":true}') returning id`,
    [user.id],
  )).rows[0]!;
  const err = await syncCollections(db, jfFetch, { id: sub.id, title: 'Top Sci-Fi' }, [{ media_type: 'movie', id: 438631, rank: 1, title: 'Dune' }]);
  assert.equal(err, undefined);
  assert.deepEqual(boxsetItems.get('box-sub-1'), ['jf-m1']);
  boxsetItems.delete('box-sub-1'); // deleted manually in Jellyfin (GET /Items?Ids= returns empty)
  assert.equal(await syncCollections(db, jfFetch, { id: sub.id, title: 'Top Sci-Fi' }, [{ media_type: 'movie', id: 438631, rank: 1, title: 'Dune' }]), undefined);
  assert.deepEqual(boxsetItems.get('box-sub-1'), ['jf-m1'], 'recreated after Jellyfin deletion');
  await dropCollections(db, jfFetch, sub.id);
  assert.equal(boxsetItems.has('box-sub-1'), false);

  // 4. Poster overlays apply + backup + restore on Jellyfin (preserving PNG Content-Type on restore)
  await setOverlayConfig(db, { enabled: true, show4k: true, showHdr: true });
  const fakeRenderer = async (_input: Uint8Array) => new Uint8Array([42, 43, 44]);
  const ovRes = await applyOverlays(db, { workIds: [film.id], fetch: jfFetch, runner: fakeRenderer });
  assert.equal(ovRes.applied, 1);
  assert.equal(uploadedPosters[0], `image/jpeg:${Buffer.from([42, 43, 44]).toString('base64')}`);
  const restRes = await restoreOverlays(db, { workIds: [film.id], fetch: jfFetch });
  assert.equal(restRes.restored, 1);
  assert.equal(uploadedPosters[1], `image/png:${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64')}`);

  // 5. Artwork & metadata curation routes on Jellyfin
  const artGet = await app.inject({ method: 'GET', url: `/api/works/${film.id}/plex-artwork`, headers: { cookie } });
  assert.equal(artGet.statusCode, 200);
  assert.equal(artGet.json().servers[0].serverKind, 'jellyfin');
  const artPost = await app.inject({
    method: 'POST', url: `/api/works/${film.id}/plex-artwork`, headers: { cookie },
    payload: { serverId: srv.id, key: 'jf-m1', kind: 'poster', url: 'https://img.example/new.jpg' },
  });
  assert.equal(artPost.statusCode, 200);
  assert.ok(remoteDownloads.some((d) => d.includes('/Items/jf-m1/RemoteImages/Download') && d.includes('type=Primary')));

  const metaPatch = await app.inject({
    method: 'PATCH', url: `/api/works/${film.id}/plex-metadata`, headers: { cookie },
    payload: { serverId: srv.id, key: 'jf-m1', titleSort: 'Dune 2021', summary: 'Desert planet' },
  });
  assert.equal(metaPatch.statusCode, 200);
  assert.equal(updatedMeta?.ForcedSortName, 'Dune 2021');
  assert.equal(updatedMeta?.Overview, 'Desert planet');

  await app.close();
});
