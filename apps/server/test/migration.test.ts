import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('migration'));
  dir = await mkdtemp(join(tmpdir(), 'muse-migration-'));
});
after(async () => { if (url) { await drop(); await rm(dir, { recursive: true, force: true }); } });

// Every request the stand-in servers were sent: the migration must only ever read them.
const sent: { method: string; url: string }[] = [];
const servers = (films: string) => (async (input: string | URL | Request, init: RequestInit = {}) => {
  const u = new URL(String(input));
  sent.push({ method: (init.method ?? 'GET').toUpperCase(), url: u.pathname + u.search });
  const items = (list: object[]) => Response.json({ Items: list, TotalRecordCount: list.length });
  if (u.host === 'jf.test') {
    if (u.pathname === '/Library/VirtualFolders') return Response.json([
      { ItemId: 'lib-films', Name: 'Family films', CollectionType: 'movies', Locations: ['/srv/films', '/srv/elsewhere'] },
      { ItemId: 'lib-photos', Name: 'Holiday photos', CollectionType: 'homevideos', Locations: ['/srv/photos'] },
      { ItemId: 'lib-kids', Name: 'Kids', CollectionType: 'tvshows', Locations: ['/srv/films'] },
    ]);
    if (u.pathname === '/Users') return Response.json([{ Id: 'jf-sam', Name: 'sam', Policy: { IsAdministrator: true } }, { Id: 'jf-new', Name: 'Robin' }]);
    if (u.pathname === '/Items' && u.searchParams.get('IncludeItemTypes') === 'BoxSet') return items([{ Id: 'box-1', Name: 'Tree films', ChildCount: 3 }, { Id: 'box-2', Name: 'Leaving Soon', ChildCount: 1 }, { Id: 'box-3', Name: 'Not here', ChildCount: 1 }]);
    if (u.pathname === '/Items' && u.searchParams.get('Ids')) return items([{ Id: u.searchParams.get('Ids') }]);
    if (u.pathname === '/Items' && u.searchParams.get('ParentId') === 'box-1') return items([{ Id: 'k-birch' }, { Id: 'k-unmatched' }, { Id: 'k-alder' }]);
    if (u.pathname === '/Items' && u.searchParams.get('ParentId') === 'box-2') return items([{ Id: 'k-alder' }]);
    if (u.pathname === '/Items' && u.searchParams.get('ParentId') === 'box-3') return items([{ Id: 'k-nowhere' }]);
    if (u.pathname === '/Users/jf-sam/Items') return items([{ Id: 'pl-1', Name: 'Road trip', Type: 'Playlist' }, { Id: 'pl-2', Name: 'Songs', Type: 'Playlist' }]);
    if (u.pathname.startsWith('/Users/') && u.pathname.endsWith('/Items')) return items([]);
    if (u.pathname === '/Playlists/pl-1/Items') return items([{ Id: 'k-ep', PlaylistItemId: 'a' }, { Id: 'k-alder', PlaylistItemId: 'b' }, { Id: 'k-ep', PlaylistItemId: 'c' }]);
    if (u.pathname === '/Playlists/pl-2/Items') return items([{ Id: 'k-track', PlaylistItemId: 'd' }]);
  }
  if (u.host === 'plex.test') {
    const mc = (o: object) => Response.json({ MediaContainer: o });
    if (u.pathname === '/library/sections') return mc({ Directory: [{ key: '1', title: 'Movies', type: 'movie', Location: [{ path: films }] }] });
    if (u.pathname === '/library/sections/1/collections') return mc({ Metadata: [{ ratingKey: '900', title: 'Tree films', subtype: 'movie', childCount: 2 }] });
    if (u.pathname === '/library/collections/900/children') return mc({ Metadata: [{ ratingKey: 'p-alder' }, { ratingKey: 'p-cedar' }] });
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

test('moving in from Jellyfin and Plex: a dry run first, safe to run twice, and the other server is only read', { skip }, async () => {
  const films = join(dir, 'films');
  await (await import('node:fs/promises')).mkdir(films);
  const app = buildApp({ db, fetch: servers(films) });
  const pw = await hashPassword('a password');
  const user = async (name: string, roles: string, jellyfinId: string | null = null) =>
    (await db.query(`insert into app_user (username, password_hash, roles, jellyfin_id) values ($1, $2, $3, $4) returning id`, [name, pw, roles, jellyfinId])).rows[0].id as string;
  await user('admin', '{admin}');
  const samId = await user('sam', '{admin}'); // the owner: an admin on Jellyfin too, under the same name, not linked yet (only admins are linked by name)
  const as = async (who: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const admin = await as('admin');
  const call = (method: string, path: string, headers: { cookie: string }, payload?: object) => app.inject({ method: method as 'GET', url: path, headers, payload });

  const server = async (kind: string, name: string, settings: object) => (await db.query(`insert into media_server (kind, name, settings) values ($1, $2, $3) returning id`, [kind, name, settings])).rows[0].id as string;
  // Jellyfin sees the films under /srv/films; Muse sees the same folder somewhere else (a folder mapping says so).
  const jf = await server('jellyfin', 'Den', { url: 'http://jf.test', apiKey: 'k', folders: [{ from: films, to: '/srv/films' }] });
  const plex = await server('plex', 'Attic', { url: 'http://plex.test', token: 't', machineId: 'm' });

  // What Muse has already matched on each server: two films, a show with an episode, and a music track.
  const work = async (kind: string, title: string) => (await db.query(`insert into work (kind, title, added_at) values ($1, $2, now()) returning id`, [kind, title])).rows[0].id as string;
  const [alder, birch, cedar, show] = [await work('movie', 'Alder'), await work('movie', 'Birch'), await work('movie', 'Cedar'), await work('series', 'Row')];
  const ep = (await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Pilot', '{"aired":{"season":1,"episode":1}}') returning id`, [show])).rows[0].id as string;
  const seen = (serverId: string, key: string, type: string, workId: string | null, unitId: string | null = null) =>
    db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, unit_id, match) values ($1, $2, '1', $3, $2, $4, $5, $6)`, [serverId, key, type, workId, unitId, workId ? 'matched' : 'unmatched']);
  await seen(jf, 'k-alder', 'movie', alder); await seen(jf, 'k-birch', 'movie', birch); await seen(jf, 'k-unmatched', 'movie', null);
  await seen(jf, 'k-ep', 'episode', show, ep); await seen(jf, 'k-track', 'track', null);
  await seen(plex, 'p-alder', 'movie', alder); await seen(plex, 'p-cedar', 'movie', cedar);

  const counts = async () => (await db.query(
    `select (select count(*) from library)::int as libraries, (select count(*) from root_folder)::int as folders, (select count(*) from app_user)::int as people,
            (select count(*) from collection)::int as collections, (select count(*) from collection_item)::int as "collectionItems",
            (select count(*) from video_playlist)::int as playlists, (select count(*) from video_playlist_item)::int as "playlistItems",
            (select count(*) from job)::int as jobs, (select count(*) from setting)::int as settings, (select count(*) from activity)::int as activity,
            (select md5(string_agg(settings::text, '' order by id)) from media_server) as servers`)).rows[0];
  type Report = { ran: boolean; parts: { key: string; changes: number; error?: string; lines: { action: string; text: string }[] }[] };
  const part = (r: Report, key: string) => r.parts.find((p) => p.key === key)!;
  const texts = (r: Report, key: string, action: string) => part(r, key).lines.filter((l) => l.action === action).map((l) => l.text);

  // ----- only an admin, and only a server Muse can move in from -----
  await user('guest', '{request}');
  const sam = await as('guest');
  assert.equal((await call('GET', `/api/migration/${jf}/plan`, sam)).statusCode, 403);
  assert.equal((await call('POST', `/api/migration/${jf}/run`, sam, {})).statusCode, 403);
  assert.equal((await call('GET', '/api/migration/sources', sam)).statusCode, 403);
  assert.deepEqual(((await call('GET', '/api/migration/sources', admin)).json() as { name: string; lastRun: string | null }[]).map((s) => [s.name, s.lastRun]), [['Den', null], ['Attic', null]]);
  assert.equal((await call('GET', `/api/migration/${samId}/plan`, admin)).statusCode, 404);

  // ----- the dry run says what would change, and changes nothing -----
  await db.query(`insert into library (name, kind) values ('Kids', 'movie')`); // the server's Kids library holds shows
  const before = await counts();
  const plan = (await call('GET', `/api/migration/${jf}/plan`, admin)).json() as Report;
  assert.equal(plan.ran, false);
  assert.deepEqual(plan.parts.map((p) => [p.key, p.error]), [['libraries', undefined], ['people', undefined], ['watched', undefined], ['collections', undefined], ['playlists', undefined]]);
  assert.deepEqual(await counts(), before, 'a dry run writes nothing');
  assert.equal((await db.query(`select jellyfin_id from app_user where id = $1`, [samId])).rows[0].jellyfin_id, null);

  assert.equal(texts(plan, 'libraries', 'add').length, 1);
  assert.match(texts(plan, 'libraries', 'add')[0]!, new RegExp(`${films.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is added, in a new library for films named Family films`));
  assert.match(texts(plan, 'libraries', 'skip').join('\n'), /cannot read \/srv\/elsewhere/);
  assert.match(texts(plan, 'libraries', 'skip').join('\n'), /Holiday photos: Muse 360 has no library of this kind/);
  assert.match(texts(plan, 'libraries', 'skip').join('\n'), /Kids: Muse 360 already has a library with this name that holds films/);
  assert.deepEqual(texts(plan, 'people', 'add').map((t) => t.split(':')[0]), ['Robin']);
  assert.deepEqual(texts(plan, 'people', 'update').map((t) => t.split(':')[0]), ['sam']);
  assert.deepEqual(texts(plan, 'collections', 'add'), ['Tree films: a new collection with 2 of its 3 titles.']);
  assert.match(texts(plan, 'collections', 'keep')[0]!, /^Leaving Soon: Muse 360 keeps this one/);
  assert.match(texts(plan, 'collections', 'skip')[0]!, /^Not here: none of its 1 title is in Muse 360/);
  assert.deepEqual(texts(plan, 'playlists', 'add'), [], 'sam is not linked until the run adds people');

  // ----- the run does it -----
  const ran = (await call('POST', `/api/migration/${jf}/run`, admin, {})).json() as Report;
  assert.equal(ran.ran, true);
  assert.deepEqual(ran.parts.map((p) => p.error), [undefined, undefined, undefined, undefined, undefined]);
  const after1 = await counts();
  // Three jobs: the new folder's scan, the history import and the watched sync. One setting: when it last ran.
  assert.deepEqual(after1, { ...before, libraries: before.libraries + 1, folders: before.folders + 1, people: before.people + 1, collections: 1, collectionItems: 2, playlists: 1, playlistItems: 3,
    jobs: before.jobs + 3, settings: before.settings + 1, activity: before.activity + 1 });
  const { rows: [folder] } = await db.query(`select r.path, l.name, l.kind from root_folder r join library l on l.id = r.library_id`);
  assert.deepEqual(folder, { path: films, name: 'Family films', kind: 'movie' });
  assert.equal((await db.query(`select jellyfin_id from app_user where id = $1`, [samId])).rows[0].jellyfin_id, 'jf-sam');
  assert.equal((await db.query(`select 1 from app_user where username = 'Robin' and jellyfin_id = 'jf-new'`)).rowCount, 1);
  // The collection holds what Muse has matched, in the server's order; the playlist is sam's own, with the episode twice.
  const cols = (await call('GET', '/api/collections', admin)).json() as { id: string; name: string }[];
  assert.deepEqual(cols.map((c) => c.name), ['Tree films']);
  const colItems = async () => ((await call('GET', `/api/collections/${cols[0]!.id}`, admin)).json() as { items: { id: string }[] }).items.map((i) => i.id);
  assert.deepEqual(await colItems(), [birch, alder]);
  assert.deepEqual(texts(ran, 'playlists', 'add'), ['sam: Road trip, a new playlist with 3 of its 3 items.']);
  assert.match(texts(ran, 'playlists', 'skip')[0]!, /^sam: Songs has no film, show or episode/);
  const samNow = await as('sam');
  const [pl] = (await call('GET', '/api/playlists', samNow)).json() as { id: string; name: string }[];
  assert.equal(pl!.name, 'Road trip');
  assert.deepEqual(((await call('GET', `/api/playlists/${pl!.id}`, samNow)).json() as { items: { id: string; unit: { id: string } | null }[] }).items.map((i) => [i.id, i.unit?.id ?? null]), [[show, ep], [alder, null], [show, ep]]);
  assert.deepEqual((await call('GET', '/api/playlists', admin)).json(), [], 'nobody else gets it');
  assert.ok((await call('GET', '/api/migration/sources', admin)).json()[0].lastRun);

  // ----- running it again changes nothing, and says so -----
  const again = (await call('POST', `/api/migration/${jf}/run`, admin, {})).json() as Report;
  // The watched jobs are found again by their keys, so nothing is queued twice; the run itself is one more line of activity.
  assert.deepEqual(await counts(), { ...after1, activity: after1.activity + 1 }, 'a second run adds nothing');
  for (const key of ['libraries', 'people', 'collections', 'playlists']) assert.equal(part(again, key).changes, 0, key);
  assert.match(texts(again, 'collections', 'keep').join('\n'), /Tree films: brought in before \(2 titles now\)\. It is left as it is/);
  assert.match(texts(again, 'playlists', 'keep').join('\n'), /sam: Road trip is already in Muse 360 \(3 items\)/);

  // What was changed in Muse since stays: a title taken out is not put back, even when the server's collection grows.
  assert.equal((await call('PUT', `/api/collections/${cols[0]!.id}/items`, admin, { workIds: [alder] })).statusCode, 204);
  await db.query(`update media_item set work_id = $1, match = 'matched' where server_id = $2 and key = 'k-unmatched'`, [cedar, jf]);
  const third = (await call('POST', `/api/migration/${jf}/run`, admin, { parts: ['collections'] })).json() as Report;
  assert.deepEqual(third.parts.map((p) => p.key), ['collections'], 'only the parts asked for');
  assert.equal(part(third, 'collections').changes, 0);
  assert.deepEqual(await colItems(), [alder]);
  // The same for a playlist its owner emptied.
  await db.query(`delete from video_playlist_item where playlist_id = $1`, [pl!.id]);
  await call('POST', `/api/migration/${jf}/run`, admin, { parts: ['playlists'] });
  assert.equal(((await call('GET', `/api/playlists/${pl!.id}`, samNow)).json() as { items: unknown[] }).items.length, 0);

  // One run per server at a time: while another holds it, a run is refused and nothing is written.
  const held = await db.connect();
  try {
    await held.query(`select pg_advisory_lock(hashtext($1))`, [`migration:${jf}`]);
    const busy = await counts();
    assert.equal((await call('POST', `/api/migration/${jf}/run`, admin, {})).statusCode, 409);
    assert.deepEqual(await counts(), busy);
    await held.query(`select pg_advisory_unlock(hashtext($1))`, [`migration:${jf}`]);
  } finally {
    held.release();
  }

  // ----- Plex: a collection of the same name is the same collection and gets what it is missing, once -----
  const plexPlan = (await call('GET', `/api/migration/${plex}/plan`, admin)).json() as Report;
  assert.match(texts(plexPlan, 'libraries', 'keep')[0]!, /^Movies: .* is already a Muse 360 folder, in the library Family films/);
  assert.match(texts(plexPlan, 'people', 'skip')[0]!, /^Sign in to Plex/);
  assert.deepEqual(texts(plexPlan, 'collections', 'update'), ['Tree films: already in Muse 360; 1 title is added to it.']);
  assert.match(texts(plexPlan, 'playlists', 'skip')[0]!, /does not read playlists from Plex yet/);
  const beforePlex = await counts();
  const plexParts = { parts: ['libraries', 'people', 'collections', 'playlists'] };
  assert.equal((await call('POST', `/api/migration/${plex}/run`, admin, plexParts)).statusCode, 200);
  assert.deepEqual(await counts(), { ...beforePlex, collectionItems: beforePlex.collectionItems + 1, activity: beforePlex.activity + 1 });
  assert.deepEqual(await colItems(), [alder, cedar]);
  // From then on it is left as it is, as for the first server.
  assert.equal((await call('PUT', `/api/collections/${cols[0]!.id}/items`, admin, { workIds: [cedar] })).statusCode, 204);
  const plexAgain = (await call('POST', `/api/migration/${plex}/run`, admin, plexParts)).json() as Report;
  assert.match(texts(plexAgain, 'collections', 'keep')[0]!, /^Tree films: brought in before \(1 title now\)/);
  assert.deepEqual(await colItems(), [cedar]);

  // ----- neither server was ever written to -----
  assert.ok(sent.length > 20);
  assert.deepEqual(sent.filter((s) => s.method !== 'GET'), []);
});
