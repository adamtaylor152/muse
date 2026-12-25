// Libraries group root folders of one kind; existing installs get one per kind without user action.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { coreHandlers } from '../src/worker.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
let dir: string;

before(async () => {
  if (!url) return;
  // Root folders that predate libraries: the migration must file each under a library of its kind.
  ({ db, drop } = await testDb('libraries', {
    migration: '0056',
    seed: async (c) => {
      await c.query(`insert into root_folder (path, kind) values ('/media/movies', 'movie'), ('/media/more-movies', 'movie'), ('/media/tv', 'series')`);
    },
  }));
  app = buildApp({ db });
  dir = await mkdtemp(join(tmpdir(), 'muse-libraries-'));
});
after(async () => {
  if (!url) return;
  await app.close();
  await drop();
  await rm(dir, { recursive: true, force: true });
});

type Lib = { id: string; name: string; kind: string; isDefault: boolean; options: Record<string, unknown>; works: number; folders?: { id: string; path: string }[] };
const list = async (headers?: Record<string, string>) => (await app.inject({ url: '/api/libraries', headers })).json() as Lib[];

test('existing root folders are backfilled into one library per kind', { skip }, async () => {
  const libs = await list();
  assert.deepEqual(libs.map((l) => [l.kind, l.name, l.isDefault, l.folders!.map((f) => f.path)]), [
    ['movie', 'Movies', true, ['/media/more-movies', '/media/movies']],
    ['series', 'TV shows', true, ['/media/tv']],
  ]);
  assert.equal((await db.query(`select count(*)::int as n from root_folder where library_id is null`)).rows[0].n, 0);
});

test('a folder added without a library joins the default one, creating it on first use', { skip }, async () => {
  // Legacy writers (importers, scanners) insert path and kind only.
  await db.query(`insert into root_folder (path, kind) values ('/media/music', 'music'), ('/media/movies-3', 'movie')`);
  const libs = await list();
  assert.deepEqual(libs.map((l) => [l.name, l.folders!.length]), [['Movies', 3], ['Music', 1], ['TV shows', 1]]);
  // Changing a folder's kind moves it to that kind's default library instead of leaving a mismatch.
  await db.query(`update root_folder set kind = 'series' where path = '/media/movies-3'`);
  assert.deepEqual((await list()).map((l) => [l.name, l.folders!.length]), [['Movies', 2], ['Music', 1], ['TV shows', 2]]);
  await db.query(`delete from root_folder where path in ('/media/music', '/media/movies-3')`);
});

test('the default library is explicit: it is recreated, never inherited by another library', { skip }, async () => {
  // "Music" is taken by a library of another kind, and the music default from the test above is deleted.
  await db.query(`delete from library where kind = 'music'`);
  const squatter = (await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'Music', kind: 'movie' } })).json() as Lib;
  const other = (await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'Live sets', kind: 'music' } })).json() as Lib;
  assert.equal(other.isDefault, false);
  await db.query(`insert into root_folder (path, kind) values ('/media/albums', 'music')`);
  const music = (await list()).filter((l) => l.kind === 'music');
  const fallback = music.find((l) => l.isDefault)!;
  assert.match(fallback.name, /^Music \([0-9a-f]{8}\)$/, 'a new default, named around the taken label');
  assert.deepEqual(fallback.folders!.map((f) => f.path), ['/media/albums']);
  assert.deepEqual(music.find((l) => l.id === other.id)!.folders, [], 'the older library did not become the default');
  await db.query(`delete from root_folder where path = '/media/albums'`);
  await db.query(`delete from library where id = any ($1::uuid[])`, [[squatter.id, other.id, fallback.id]]);
});

test('create, rename, set options, move folders between libraries, delete', { skip }, async () => {
  const bad = await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: '  ', kind: 'movie' } });
  assert.equal(bad.statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'Films', kind: 'book' } })).statusCode, 400);

  const made = await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: ' Family films ', kind: 'movie', options: { showOnHome: false } } });
  assert.equal(made.statusCode, 201);
  const lib = made.json() as Lib;
  assert.deepEqual([lib.name, lib.kind, lib.options, lib.folders, lib.works], ['Family films', 'movie', { showOnHome: false }, [], 0]);
  assert.equal((await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'family FILMS', kind: 'series' } })).statusCode, 409, 'names are unique, ignoring case');

  const patched = await app.inject({ method: 'PATCH', url: `/api/libraries/${lib.id}`, payload: { name: 'Kids', options: { showOnHome: true, language: 'en' } } });
  assert.deepEqual([patched.json().name, patched.json().options], ['Kids', { showOnHome: true, language: 'en' }]);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/libraries/${lib.id}`, payload: { name: 'movies' } })).statusCode, 409);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/libraries/${lib.id}`, payload: { kind: 'series' } })).statusCode, 400, 'kind is fixed');
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/libraries/${lib.id}`, payload: { options: [] } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/libraries/${crypto.randomUUID()}`, payload: { name: 'x' } })).statusCode, 404);

  // A new root folder can name its library; the kinds must agree.
  const tv = (await list()).find((l) => l.kind === 'series')!;
  const wrong = await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: dir, kind: 'movie', libraryId: tv.id } });
  assert.equal(wrong.statusCode, 400);
  const added = await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: dir, kind: 'movie', libraryId: lib.id } });
  assert.equal(added.statusCode, 201);
  assert.equal(added.json().libraryId, lib.id);
  const folderId = added.json().id as string;
  // Re-adding the same folder without a library keeps it where it is.
  assert.equal((await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: dir, kind: 'movie' } })).json().libraryId, lib.id);
  // Re-adding it as another kind moves it to that kind's default library.
  assert.equal((await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: dir, kind: 'series' } })).json().libraryId, tv.id);
  assert.equal((await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: dir, kind: 'movie', libraryId: lib.id } })).json().libraryId, lib.id);
  assert.equal((await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: dir, kind: 'movie', libraryId: crypto.randomUUID() } })).statusCode, 404);
  // Naming the library it is already in, with another kind, is still a mismatch: nothing changes.
  assert.equal((await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: dir, kind: 'series', libraryId: lib.id } })).statusCode, 400);
  assert.deepEqual((await db.query(`select kind, library_id from root_folder where id = $1`, [folderId])).rows[0], { kind: 'movie', library_id: lib.id });
  assert.equal((await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'Big', kind: 'movie', options: { blob: 'x'.repeat(20_000) } } })).statusCode, 400);
  const roots = (await app.inject({ url: '/api/root-folders' })).json() as { id: string; libraryId: string }[];
  assert.equal(roots.find((r) => r.id === folderId)!.libraryId, lib.id);

  // Works are counted through the library's folders.
  // Works in the library are counted through its folders; one no longer in the library is not.
  await db.query(`insert into work (kind, title, root_folder_id, added_at) values ('movie', 'Big Buck Bunny', $1, now()), ('movie', 'Sintel', $1, null)`, [folderId]);
  const got = (await app.inject({ url: `/api/libraries/${lib.id}` })).json() as Lib;
  assert.deepEqual([got.works, got.folders], [1, [{ id: folderId, path: got.folders![0]!.path }]]);

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/libraries/${lib.id}` })).statusCode, 409, 'a library with folders stays');
  // Remapping a folder onto one in another library would move its titles there unasked: refused.
  const sub = join(dir, 'more');
  await mkdir(sub);
  const other = (await app.inject({ method: 'POST', url: '/api/root-folders', payload: { path: sub, kind: 'movie' } })).json();
  assert.notEqual(other.libraryId, lib.id);
  assert.equal((await app.inject({ method: 'POST', url: `/api/root-folders/${other.id}/remap`, payload: { path: dir } })).statusCode, 409);
  assert.equal((await db.query(`select count(*)::int as n from root_folder where id = $1`, [other.id])).rows[0].n, 1);
  const movies = (await list()).find((l) => l.name === 'Movies')!;
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/root-folders/${folderId}`, payload: { libraryId: tv.id } })).statusCode, 400);
  const moved = await app.inject({ method: 'PATCH', url: `/api/root-folders/${folderId}`, payload: { libraryId: movies.id } });
  assert.equal(moved.json().libraryId, movies.id);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/root-folders/${crypto.randomUUID()}`, payload: { libraryId: movies.id } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/root-folders/${folderId}`, payload: { libraryId: crypto.randomUUID() } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/libraries/${lib.id}` })).statusCode, 204);
  assert.equal((await app.inject({ url: `/api/libraries/${lib.id}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/libraries/${lib.id}` })).statusCode, 404);
});

test('members can list libraries but see no options or disk paths and cannot change them', { skip }, async () => {
  await db.query(`insert into app_user (username, password_hash, roles) values ('viewer', $1, '{request}')`, [await hashPassword('a password')]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'viewer', password: 'a password' } });
  const headers = { cookie: String(login.headers['set-cookie']).split(';')[0]! };
  const libs = await list(headers);
  assert.ok(libs.length >= 2);
  assert.ok(libs.every((l) => !Object.hasOwn(l, 'folders') && !Object.hasOwn(l, 'options')));
  const folder = (await db.query<{ id: string }>(`select id from root_folder limit 1`)).rows[0]!.id;
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/libraries/${libs[0]!.id}`, headers, payload: { name: 'Mine' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/root-folders/${folder}`, headers, payload: { libraryId: libs[0]!.id } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/libraries', headers, payload: { name: 'Mine', kind: 'movie' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/libraries/${libs[0]!.id}`, headers })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/libraries' })).statusCode, 401);
});

test('two libraries of one kind behave as each is set: on Home, in search, and when they are scanned', { skip }, async () => {
  await db.query(`delete from app_user`); // as before the first account: every route is open
  const app = buildApp({ db });
  let rearmed = 0;
  (app as unknown as { watchRoots: () => void }).watchRoots = () => { rearmed++; };
  const dir = await mkdtemp(join(tmpdir(), 'muse-lib-'));
  const make = async (name: string, title: string, options: object) => {
    const lib = (await app.inject({ method: 'POST', url: '/api/libraries', payload: { name, kind: 'movie' } })).json() as Lib;
    await mkdir(join(dir, name));
    const { rows: [root] } = await db.query(`insert into root_folder (path, kind, library_id) values ($1, 'movie', $2) returning id`, [join(dir, name), lib.id]);
    // With a file, as the client API lists only what can be played.
    await db.query(`with w as (insert into work (kind, title, year, added_at, root_folder_id) values ('movie', $1, 2010, now(), $2) returning id) insert into file (work_id, path, size) select id, $3, 1 from w`, [title, root.id, `/elsewhere/${title}.mkv`]);
    assert.equal((await app.inject({ method: 'PATCH', url: `/api/libraries/${lib.id}`, payload: { options } })).statusCode, 200);
    return lib;
  };
  const open = await make('Opt open', 'Optlib Lantern', {});
  await make('Opt quiet', 'Optlib Harbour', { showOnHome: false, showInSearch: false, scan: 'manual' });
  await make('Opt unsearched', 'Optlib Meadow', { showInSearch: false, scan: 'periodic' });
  assert.equal(rearmed, 3, 'the folder watcher follows a change of options');
  const titles = async (q: string) => { const r = (await app.inject({ url: q })).json(); return (r.items ?? r).map((e: { title: string }) => e.title).filter((t: string) => t.startsWith('Optlib')).sort(); };

  for (const [url, want] of [
    ['/api/library/search?q=optlib', ['Optlib Harbour', 'Optlib Lantern', 'Optlib Meadow']], ['/api/library/search?q=optlib&shown=search', ['Optlib Lantern']],
    ['/api/library/search?limit=50&shown=home', ['Optlib Lantern', 'Optlib Meadow']], ['/api/library/page?type=movie&q=optlib', ['Optlib Harbour', 'Optlib Lantern', 'Optlib Meadow']],
    ['/api/library/page?type=movie&q=optlib&shown=home', ['Optlib Lantern', 'Optlib Meadow']], ['/api/v1/playback/search?q=optlib', ['Optlib Lantern']],
  ] as const) assert.deepEqual(await titles(url), want, url);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/libraries/${open.id}`, payload: { options: { scan: 'sometimes' } } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/libraries/${open.id}`, payload: { options: { showOnHome: null } } })).statusCode, 400, 'null is not "off"');
  const home = (await app.inject({ url: '/api/v1/playback/home?limit=50' })).json().rows.find((r: { id: string }) => r.id === 'recent-movies').items.map((c: { title: string }) => c.title);
  assert.deepEqual([home.includes('Optlib Meadow'), home.includes('Optlib Harbour')], [true, false]);

  // An album usually has no folder of its own: it goes by its artist's library.
  const music = (await app.inject({ method: 'POST', url: '/api/libraries', payload: { name: 'Opt music', kind: 'music', options: { showInSearch: false } } })).json() as Lib;
  await mkdir(join(dir, 'Opt music'));
  const { rows: [shelf] } = await db.query(`insert into root_folder (path, kind, library_id) values ($2, 'music', $1) returning id`, [music.id, join(dir, 'Opt music')]);
  await db.query(`with a as (insert into work (kind, title, added_at, root_folder_id) values ('artist', 'Optlib Quartet', now(), $1) returning id)
    insert into work (kind, title, added_at, metadata) select 'album', 'Optlib Sessions', now(), jsonb_build_object('parentWorkId', id) from a`, [shelf.id]);
  assert.deepEqual(await titles('/api/library/page?type=music&kind=album&q=optlib'), ['Optlib Sessions']);
  assert.deepEqual(await titles('/api/library/page?type=music&kind=album&q=optlib&shown=search'), []);

  // The regular scan leaves the library set to be scanned by hand alone.
  for (const [lib, film] of [['Opt open', 'Wing It (2023)'], ['Opt quiet', 'Caminandes (2013)']] as const) {
    await mkdir(join(dir, lib, film));
    await writeFile(join(dir, lib, film, `${film}.mkv`), 'x');
  }
  await db.query(`delete from root_folder where path not like $1 and not exists (select 1 from work w where w.root_folder_id = root_folder.id)`, [`${dir}%`]);
  await coreHandlers(db, undefined)['scan-all']!({}, {} as never);
  const { rows } = await db.query(`select path from file where path like $1`, [`${dir}%`]);
  assert.deepEqual(rows.map((r) => r.path), [join(dir, 'Opt open', 'Wing It (2023)', 'Wing It (2023).mkv')]);
  // Asked for by hand, it reads every folder.
  await coreHandlers(db, undefined)['scan-all']!({ manual: true }, {} as never);
  assert.equal((await db.query(`select 1 from file where path like $1`, [`${dir}%`])).rowCount, 2);
  await rm(dir, { recursive: true, force: true });
  await app.close();
});
