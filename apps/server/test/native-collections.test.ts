import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import type { Aggregator } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { mergeWorks } from '../src/changes.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('native_collections')); });
after(async () => { if (url) await drop(); });

const HIDDEN = 'Quillfeather Vault Cut';

test('collections and playlists: order, artwork from members, and nothing hidden shows to a restricted person', { skip }, async () => {
  // A stand-in aggregator: one list of four titles (TMDB ids 101 to 104), two of them rated under 7.
  const lists = { json: async (path: string) => {
    if (path !== '/v1/lists/muse-test-list') throw Object.assign(new Error('no such list'), { statusCode: 404 });
    return { id: 'muse-test-list', source: 'muse', title: 'Test list', description: '', count: 4, builtAt: '', items: [
      { id: 103, media_type: 'movie', title: 'c', vote_average: 9 }, { id: 101, media_type: 'movie', title: 'a', vote_average: 8 },
      { id: 102, media_type: 'movie', title: 'b', vote_average: 3 }, { id: 104, media_type: 'movie', title: 'd', vote_average: 8 }] };
  } };
  // Everything else the app asks of the aggregator at start-up does nothing here.
  const aggregator = new Proxy(lists, { get: (t, k) => (k === 'json' ? t.json : () => undefined) }) as unknown as Aggregator;
  const app = buildApp({ db, aggregator });
  const pw = await hashPassword('a password');
  const user = async (name: string, roles: string) =>
    (await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, $3) returning id`, [name, pw, roles])).rows[0].id as string;
  await user('admin', '{admin}');
  const guestId = await user('guest', '{request}');
  const kidId = await user('kid', '{request}');
  const taggedId = await user('tagged', '{request}');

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
  assert.equal((await call('PATCH', `/api/users/${taggedId}`, admin, { parental: { blockedTags: ['vault'] } })).statusCode, 200);
  await db.query(`update work set tags = tags || '{vault}' where id = $1`, [hidden]);
  const tagged = await as('tagged');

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
  for (const [who, headers, expected] of [['guest', guest, [a, b, show]], ['kid', kid, [a]], ['tagged', tagged, [a, b, show]]] as const) {
    const list = await call('GET', '/api/collections', headers);
    assert.equal(list.statusCode, 200, who);
    assert.ok(!list.body.includes(HIDDEN) && !list.body.includes('vault-secret'), `${who}: list`);
    const row = (list.json() as { id: string; count: number; posters: string[] }[]).find((c) => c.id === col.id)!;
    assert.equal(row.count, expected.length, `${who}: the count in the list`);
    assert.deepEqual(row.posters, who === 'kid' ? ['/alder.jpg'] : ['/alder.jpg', '/birch.jpg'], `${who}: the posters in the list`);
    assert.equal((await call('GET', `/api/works/${hidden}/collections`, headers)).statusCode, 404, `${who}: a hidden title's collections`);
    assert.equal((await call('POST', '/api/playlists', headers, { name: 'Sneaky', items: [{ workId: hidden }] })).statusCode, 404, `${who}: a hidden title cannot go on a playlist`);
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

  // A title taken out of the library stays in its collections' rows, but shows nowhere: the collection it shared with a
  // hidden title must not come back through the title's own page.
  const gone = await title('Elm', filmsFolder, '/elm.jpg', { certification: 'PG' });
  assert.equal((await call('POST', `/api/collections/${vaultOnly.id}/items`, admin, { workId: gone })).statusCode, 204);
  assert.deepEqual(((await call('GET', `/api/works/${gone}/collections`, guest)).json() as { name: string }[]).map((c) => c.name), ['Vault picks']);
  await db.query(`update work set added_at = null where id = $1`, [gone]);
  assert.deepEqual((await call('GET', `/api/works/${gone}/collections`, guest)).json(), []);
  assert.equal((await call('GET', `/api/collections/${vaultOnly.id}`, guest)).statusCode, 404);
  assert.equal((await call('POST', `/api/collections/${vaultOnly.id}/items`, admin, { workId: gone })).statusCode, 404, 'not in the library: cannot be added');
  // Missing things say which is missing.
  assert.match((await call('DELETE', `/api/collections/${gone}/items/${a}`, admin)).body, /Collection not found/);
  assert.match((await call('DELETE', `/api/collections/${vaultOnly.id}/items/${a}`, admin)).body, /Title not found/);

  // ----- a collection made by rules shows beside it, through the same check -----
  const rules = (await call('POST', '/api/smart-collections', admin, { name: 'Kept', mediaType: 'movie', rules: { tags: ['keep'] }, sortBy: 'title' })).json() as { id: string };
  const kept = async (headers: { cookie: string }) => (await call('GET', `/api/collections/${rules.id}`, headers)).json() as { source: string; items: { id: string }[] };
  assert.equal((await kept(admin)).source, 'rules');
  assert.deepEqual((await kept(admin)).items.map((i) => i.id), [a, b, hidden]);
  assert.deepEqual((await kept(guest)).items.map((i) => i.id), [a, b]);
  assert.deepEqual((await kept(kid)).items.map((i) => i.id), [a]);
  assert.ok(!(await call('GET', '/api/collections', guest)).body.includes(HIDDEN));
  // Rules that match only hidden titles: the collection is not there for someone who sees none of them.
  const vaultRules = (await call('POST', '/api/smart-collections', admin, { name: 'Vault by rule', mediaType: 'movie', rules: { tags: ['vault'] } })).json() as { id: string };
  assert.equal((await call('GET', `/api/collections/${vaultRules.id}`, admin)).statusCode, 200);
  for (const headers of [guest, kid, tagged]) {
    assert.equal((await call('GET', `/api/collections/${vaultRules.id}`, headers)).statusCode, 404);
    assert.ok(!(await call('GET', '/api/collections', headers)).body.includes('Vault by rule'));
  }

  // ----- a subscribed list kept as a collection: the list's order, through the subscription's filters and the same check -----
  for (const [id, tmdb] of [[a, '101'], [b, '102'], [hidden, '103']] as const) {
    await db.query(`insert into external_id (work_id, provider, namespace, value) values ($1, 'tmdb', 'movie', $2)`, [id, tmdb]);
  }
  const adminId = (await db.query(`select id from app_user where username = 'admin'`)).rows[0].id as string;
  const sub = (await db.query(`insert into list_subscription (user_id, list_id, title, mode, options) values ($1, 'muse-test-list', 'Critics picks', 'shelf', $2) returning id`,
    [adminId, { plexCollection: true, minRating: 7 }])).rows[0].id as string;
  const picks = async (headers: { cookie: string }) => (await call('GET', `/api/collections/${sub}`, headers)).json() as { source: string; items: { id: string }[] };
  assert.equal((await picks(admin)).source, 'list');
  assert.deepEqual((await picks(admin)).items.map((i) => i.id), [hidden, a], 'list order; the low-rated title and the one not in the library are left out');
  assert.deepEqual((await picks(guest)).items.map((i) => i.id), [a]);
  assert.ok(!(await call('GET', `/api/collections/${sub}`, tagged)).body.includes(HIDDEN));
  assert.equal((await call('PATCH', `/api/collections/${sub}`, admin, { name: 'Renamed' })).statusCode, 404, 'a list collection is not edited here');
  await db.query(`insert into list_subscription (user_id, list_id, title, mode, options) values ($1, 'muse-shelf-only', 'Not a collection', 'shelf', '{}')`, [adminId]);
  assert.ok(!(await call('GET', '/api/collections', admin)).body.includes('Not a collection'));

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
  // An item the owner can no longer see stays where it is through a reorder, and is back when access returns.
  await db.query(`update work set tags = '{vault}' where id = $1`, [b]);
  const taggedList = (await call('POST', '/api/playlists', tagged, { name: 'Mine', items: [{ workId: a }, { workId: show }] })).json() as { id: string; items: { itemId: string }[] };
  await db.query(`update work set tags = '{vault}' where id = $1`, [a]);
  const seen = ((await call('GET', `/api/playlists/${taggedList.id}`, tagged)).json() as { items: { itemId: string; id: string }[] }).items;
  assert.deepEqual(seen.map((i) => i.id), [show]);
  assert.equal((await call('PUT', `/api/playlists/${taggedList.id}/items`, tagged, { itemIds: [taggedList.items[0]!.itemId, seen[0]!.itemId] })).statusCode, 204);
  assert.equal((await call('PUT', `/api/playlists/${taggedList.id}/items`, tagged, { itemIds: [] })).statusCode, 204, 'drops only what they can see');
  await db.query(`update work set tags = '{keep}' where id = any ($1)`, [[a, b]]);
  assert.deepEqual(((await call('GET', `/api/playlists/${taggedList.id}`, tagged)).json() as { items: { id: string }[] }).items.map((i) => i.id), [a]);
  // Another person's item ids do nothing in someone's own playlist.
  assert.equal((await call('PUT', `/api/playlists/${pl.id}/items`, guest, { itemIds: [taggedList.items[0]!.itemId, ...(await items(guest)).map((i) => i.itemId)] })).statusCode, 204);
  assert.deepEqual((await items(guest)).map((i) => i.id), [b, a]);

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
  // A duplicate folded into another title takes its place in collections and playlists.
  const dupe = await title('Alder (duplicate)', filmsFolder, '/alder-2.jpg');
  assert.equal((await call('POST', `/api/collections/${col.id}/items`, admin, { workId: dupe })).statusCode, 204);
  assert.equal((await call('POST', `/api/playlists/${pl.id}/items`, guest, { workId: dupe })).statusCode, 204);
  await db.query(`delete from collection_item where collection_id = $1 and work_id = $2`, [col.id, a]);
  await mergeWorks(db, dupe, a, 'test');
  assert.ok((await order(admin)).includes(a), 'the collection holds the surviving title');
  assert.deepEqual((await items(guest)).map((i) => i.id), [b, a, a]);
  assert.equal((await call('DELETE', `/api/playlists/${pl.id}`, guest)).statusCode, 204);
});
