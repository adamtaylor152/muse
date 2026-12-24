import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('native_collections')); });
after(async () => { if (url) await drop(); });

const HIDDEN = 'Quillfeather Vault Cut';

test('collections and playlists: order, artwork from members, and nothing hidden shows to a restricted person', { skip }, async () => {
  const app = buildApp({ db });
  const pw = await hashPassword('a password');
  const user = async (name: string, roles: string) =>
    (await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, $3) returning id`, [name, pw, roles])).rows[0].id as string;
  await user('admin', '{admin}');
  const guestId = await user('guest', '{request}');
  const kidId = await user('kid', '{request}');

  const library = async (name: string) => (await db.query(`insert into library (name, kind) values ($1, 'movie') returning id`, [name])).rows[0].id as string;
  const folder = async (path: string, libraryId: string) =>
    (await db.query(`insert into root_folder (path, kind, library_id) values ($1, 'movie', $2) returning id`, [path, libraryId])).rows[0].id as string;
  const films = await library('Films');
  const filmsFolder = await folder('/films', films);
  const vaultFolder = await folder('/vault', await library('Vault'));
  const title = async (name: string, rootFolderId: string, poster: string, extra = {}) => {
    const id = (await db.query(`insert into work (kind, title, root_folder_id, added_at, metadata, tags) values ('movie', $1, $2, now(), $3, '{keep}') returning id`,
      [name, rootFolderId, { poster_path: poster, ...extra }])).rows[0].id as string;
    await db.query(`insert into file (work_id, path, size) values ($1, $2, 1)`, [id, `/x/${name}.mkv`]);
    return id;
  };
  const a = await title('Alder', filmsFolder, '/alder.jpg', { certification: 'PG' });
  const b = await title('Birch', filmsFolder, '/birch.jpg', { certification: 'R' });
  const hidden = await title(HIDDEN, vaultFolder, '/vault-secret.jpg', { certification: 'R' }); // outside the guest's libraries and over the kid's rating limit
  const show = (await db.query(`insert into work (kind, title, root_folder_id, added_at) values ('series', 'Cedar Row', $1, now()) returning id`, [filmsFolder])).rows[0].id as string;
  const ep = (await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Pilot', '{"aired":{"season":1,"episode":1}}') returning id`, [show])).rows[0].id as string;

  const as = async (who: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const admin = await as('admin');
  const call = (method: string, path: string, headers: { cookie: string }, payload?: object) => app.inject({ method: method as 'GET', url: path, headers, payload });
  assert.equal((await call('PATCH', `/api/users/${guestId}`, admin, { libraryAccess: 'selected', libraryIds: [films] })).statusCode, 200);
  assert.equal((await call('PATCH', `/api/users/${kidId}`, admin, { ratingCap: 'PG' })).statusCode, 200);
  const guest = await as('guest');
  const kid = await as('kid');

  // ----- a collection made by hand: the order given, posters from its members -----
  const made = await call('POST', '/api/collections', admin, { name: 'Trees', workIds: [hidden, b, a] });
  assert.equal(made.statusCode, 201);
  const col = made.json() as { id: string; count: number; posters: string[]; items: { id: string }[] };
  assert.deepEqual(col.items.map((i) => i.id), [hidden, b, a]);
  assert.deepEqual(col.posters, ['/vault-secret.jpg', '/birch.jpg', '/alder.jpg']);
  assert.equal((await call('PUT', `/api/collections/${col.id}/items`, admin, { workIds: [a, hidden, b] })).statusCode, 204);
  assert.equal((await call('POST', `/api/collections/${col.id}/items`, admin, { workId: show })).statusCode, 204);
  const order = async (headers: { cookie: string }) => ((await call('GET', `/api/collections/${col.id}`, headers)).json() as { items: { id: string }[] }).items.map((i) => i.id);
  assert.deepEqual(await order(admin), [a, hidden, b, show]);
  assert.equal((await call('PATCH', `/api/collections/${col.id}`, admin, { sort: 'title' })).statusCode, 204);
  assert.deepEqual(await order(admin), [a, b, show, hidden]);
  assert.equal((await call('PATCH', `/api/collections/${col.id}`, admin, { sort: 'manual' })).statusCode, 204);

  // ----- limited to the Films library: the Vault title is not in the list, the count, the posters or the detail -----
  for (const [who, headers, expected] of [['guest', guest, [a, b, show]], ['kid', kid, [a]]] as const) {
    const list = await call('GET', '/api/collections', headers);
    assert.equal(list.statusCode, 200, who);
    assert.ok(!list.body.includes(HIDDEN) && !list.body.includes('vault-secret'), `${who}: list`);
    const one = await call('GET', `/api/collections/${col.id}`, headers);
    assert.ok(!one.body.includes(HIDDEN) && !one.body.includes('vault-secret'), `${who}: detail`);
    const body = one.json() as { count: number; posters: string[]; items: { id: string }[]; editable: boolean };
    assert.deepEqual(body.items.map((i) => i.id), expected, who);
    assert.equal(body.count, expected.length, who);
    assert.equal(body.editable, false);
  }
  // Only an admin changes a collection.
  assert.equal((await call('POST', '/api/collections', guest, { name: 'Mine' })).statusCode, 403);
  assert.equal((await call('PUT', `/api/collections/${col.id}/items`, guest, { workIds: [] })).statusCode, 403);
  assert.equal((await call('DELETE', `/api/collections/${col.id}`, kid)).statusCode, 403);
  // A title's collections: refused for a title they may not see.
  assert.equal((await call('GET', `/api/works/${hidden}/collections`, guest)).statusCode, 404);
  assert.deepEqual(((await call('GET', `/api/works/${a}/collections`, guest)).json() as { id: string }[]).map((c) => c.id), [col.id]);

  // A collection with nothing the person may see is not there for them at all (its name could give a title away).
  const vaultOnly = (await call('POST', '/api/collections', admin, { name: 'Vault picks', workIds: [hidden] })).json() as { id: string };
  assert.equal((await call('GET', `/api/collections/${vaultOnly.id}`, guest)).statusCode, 404);
  assert.ok(!(await call('GET', '/api/collections', guest)).body.includes('Vault picks'));

  // ----- a collection made by rules shows beside it, through the same check -----
  const rules = (await call('POST', '/api/smart-collections', admin, { name: 'Kept', mediaType: 'movie', rules: { tags: ['keep'] }, sortBy: 'title' })).json() as { id: string };
  const kept = async (headers: { cookie: string }) => (await call('GET', `/api/collections/${rules.id}`, headers)).json() as { source: string; items: { id: string }[] };
  assert.equal((await kept(admin)).source, 'rules');
  assert.deepEqual((await kept(admin)).items.map((i) => i.id), [a, b, hidden]);
  assert.deepEqual((await kept(guest)).items.map((i) => i.id), [a, b]);
  assert.deepEqual((await kept(kid)).items.map((i) => i.id), [a]);
  assert.ok(!(await call('GET', '/api/collections', guest)).body.includes(HIDDEN));

  // ----- playlists: each person's own -----
  assert.equal((await call('POST', '/api/playlists', guest, { name: 'Sneaky', items: [{ workId: hidden }] })).statusCode, 404, 'a hidden title cannot be added');
  const pl = (await call('POST', '/api/playlists', guest, { name: 'Tonight', items: [{ workId: a }, { workId: show, unitId: ep }] })).json() as { id: string; items: { itemId: string; unit: { episode: number } | null }[] };
  assert.equal(pl.items.length, 2);
  assert.equal(pl.items[1]!.unit!.episode, 1);
  assert.equal((await call('POST', `/api/playlists/${pl.id}/items`, guest, { workId: hidden })).statusCode, 404);
  assert.equal((await call('POST', `/api/playlists/${pl.id}/items`, guest, { workId: a, unitId: ep })).statusCode, 404, 'an episode of another title');
  assert.equal((await call('POST', `/api/playlists/${pl.id}/items`, guest, { workId: b })).statusCode, 204);
  const items = async (headers: { cookie: string }) => ((await call('GET', `/api/playlists/${pl.id}`, headers)).json() as { items: { itemId: string; id: string }[] }).items;
  const [first, second, third] = await items(guest);
  assert.equal((await call('PUT', `/api/playlists/${pl.id}/items`, guest, { itemIds: [third!.itemId, first!.itemId] })).statusCode, 204);
  assert.deepEqual((await items(guest)).map((i) => i.id), [b, a], `reordered, and ${second!.itemId} dropped`);
  // Someone else's playlist is not found, for an admin too.
  for (const other of [kid, admin]) {
    assert.equal((await call('GET', `/api/playlists/${pl.id}`, other)).statusCode, 404);
    assert.equal((await call('DELETE', `/api/playlists/${pl.id}`, other)).statusCode, 404);
    assert.deepEqual((await call('GET', '/api/playlists', other)).json(), []);
  }
  // A title that later goes out of reach drops out of the playlist as its owner sees it, and comes back with access.
  await db.query(`update root_folder set library_id = (select id from library where name = 'Vault') where id = $1`, [filmsFolder]);
  assert.deepEqual(await items(guest), []);
  await db.query(`update root_folder set library_id = $2 where id = $1`, [filmsFolder, films]);
  assert.equal((await items(guest)).length, 2);
  assert.equal((await call('DELETE', `/api/playlists/${pl.id}`, guest)).statusCode, 204);
});
