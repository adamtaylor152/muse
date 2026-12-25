import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword, hashToken } from '../src/auth.ts';
import { refreshPlays } from '../src/plays.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('export'));
  app = buildApp({ db });
});
after(async () => { if (url) { await app.close(); await drop(); } });

const one = async (sql: string, args: unknown[] = []) => (await db.query<{ id: string }>(sql, args)).rows[0]!.id;
const work = (kind: string, title: string, year: number, metadata = {}) =>
  one(`insert into work (kind, title, year, added_at, metadata) values ($1, $2, $3, now(), $4) returning id`, [kind, title, year, JSON.stringify(metadata)]);
// The file is read here as another app would read it, with no types.
type Json = any;

test('an export holds a household’s own history, playlists and accounts, and nothing secret or anybody else’s', { skip }, async () => {
  const key = (k: string) => ({ 'x-api-key': k });
  const pw = await hashPassword('SECRET-password');
  const person = (name: string, more: Record<string, unknown> = {}) => {
    const row = { username: name, email: `${name}@example.test`, password_hash: pw, api_key: hashToken(`key-${name}`), roles: '{request}', plex_id: `SECRET-plex-${name}`, ...more };
    return one(`insert into app_user (${Object.keys(row).join(', ')}) values (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')}) returning id`, Object.values(row));
  };
  const boss = await person('boss', { roles: '{admin}' });
  const ann = await person('ann');
  const kid = await person('kid', { email: null, password_hash: null, plex_id: null, parent_id: ann, pin_hash: await hashPassword('SECRET-pin'), rating_cap: 'PG' });
  const bob = await person('bob');

  const film = await work('movie', 'Tears of Steel', 2012, { certification: 'R' });
  const bunny = await work('movie', 'Big Buck Bunny', 2008, { certification: 'G' });
  const show = await work('series', 'Paper Boats', 2020, { certification: 'G' });
  const episode = await one(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', 'Harbour', '{"aired":{"season":1,"episode":2}}') returning id`, [show]);
  for (const [ns, value, w, u] of [['movie', '133701', film, null], ['movie', '10378', bunny, null], ['series', '77', show, null], ['episode', '7702', null, episode]]) {
    await db.query(`insert into external_id (provider, namespace, value, work_id, unit_id, status) values ('tmdb', $1, $2, $3, $4, 'current')`, [ns, value, w, u]);
  }

  let n = 0;
  const play = (who: string, type: string, title: string, w: string | null, u: string | null = null, showTitle: string | null = null, album: string | null = null) => db.query(
    `insert into play_event (session, item_key, account, media_type, title, show_title, album_title, work_id, unit_id, season, episode, state, position_ms, duration_ms, source, at)
     values ($1, $1, 'muse:' || $2, $3, $4, $5, $6, $7, $8, $9, $10, 'stopped', 600000, 600000, 'live', now() - interval '1 day' + $11 * interval '1 hour')`,
    [`p${++n}`, who, type, title, showTitle, album, w, u, u ? 1 : null, u ? 2 : null, n]);
  await play(ann, 'movie', 'Tears of Steel', film);
  await play(ann, 'episode', 'Harbour', show, episode, 'Paper Boats');
  await play(ann, 'track', 'Night Drive', null, null, 'Echo Bay', 'Neon Coast');
  await play(kid, 'movie', 'Big Buck Bunny', bunny);
  await play(kid, 'movie', 'Tears of Steel', film); // before the limit was set
  await play(kid, 'movie', 'Nobody Knows This One', null);
  await play(bob, 'movie', 'Big Buck Bunny', bunny);
  await refreshPlays(db);

  for (const [who, w, u, watched, pos] of [[ann, film, null, true, 0], [ann, show, episode, false, 5000], [bob, bunny, null, true, 0]]) {
    await db.query(`insert into watch_state (user_id, work_id, unit_id, watched, watched_at, position_ms, duration_ms) values ($1, $2, $3, $4::boolean, case when $4::boolean then now() end, $5, 600000)`, [who, w, u, watched, pos]);
  }
  await db.query(`insert into user_rating (user_id, work_id, rating) values ($1, $2, 9), ($1, $3, null)`, [ann, film, bunny]); // null: a rating that was cleared
  await db.query(`insert into watchlist_item (user_id, type, tmdb_id, title, year, source) values ($1, 'tv', 500, 'Later', 2024, 'muse'), ($2, 'movie', 501, 'Too Old For Kid', 2024, 'muse')`, [ann, kid]);
  await db.query(`insert into watchlist_item (user_id, type, tmdb_id, title, source, removed_at) values ($1, 'movie', 502, 'Taken Off', 'muse', now())`, [ann]);
  const playlist = async (owner: string | null, name: string, items: [string, string | null][]) => {
    const id = await one(`insert into video_playlist (owner_id, name) values ($1, $2) returning id`, [owner, name]);
    for (const [i, [w, u]] of items.entries()) await db.query(`insert into video_playlist_item (playlist_id, work_id, unit_id, position) values ($1, $2, $3, $4)`, [id, w, u, items.length - i]);
  };
  await playlist(ann, 'Weekend', [[show, episode], [film, null]]); // stored back to front: position decides
  await playlist(kid, 'Kid picks', [[film, null], [bunny, null]]);
  await playlist(null, 'From before accounts', [[bunny, null]]);
  const mix = await one(`insert into music_playlist (owner_id, title, share_token) values ($1, 'Drive', 'SECRET-share') returning id`, [ann]);
  await db.query(`insert into music_playlist_track (playlist_id, position, title, artist_name, album_title, mbid, duration_ms) values ($1, 1, 'Night Drive', 'Echo Bay', 'Neon Coast', 'mb-1', 230000)`, [mix]);
  await db.query(`insert into music_like (owner_key, user_id, kind, target_id, title, artist_name, rating, album_mbid) values ($1::text, $1::uuid, 'album', 'x', 'Neon Coast', 'Echo Bay', 4, 'mb-2')`, [ann]);

  const get = async (path: string, who: string) => {
    const res = await app.inject({ url: path, headers: key(`key-${who}`) });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers['content-disposition']), /^attachment; filename="media-export-\d{4}-\d\d-\d\d\.json"$/);
    assert.doesNotMatch(res.body, /SECRET|scrypt|key-|undefined/, 'no password, PIN, key, token or linked account');
    for (const id of [boss, ann, kid, bob, film, bunny, show, episode]) assert.ok(!res.body.includes(id), 'ids of this server mean nothing elsewhere');
    return res.json() as Json;
  };

  // ----- the account holder: themselves and the profile under them -----
  const mine = await get('/api/me/export', 'ann');
  assert.deepEqual([mine.format, mine.version, mine.shared], ['household-media-export', 1, { history: [], playlists: [], likes: [] }]);
  assert.deepEqual(mine.people.map((p: Json) => [p.name, p.email, p.profileOf, p.admin, p.ratingLimit]), [['ann', 'ann@example.test', null, false, null], ['kid', null, 'ann', false, 'PG']]);
  const [a, k] = mine.people;
  const steel = { type: 'movie', title: 'Tears of Steel', year: 2012, ids: { tmdb: '133701' } };
  const harbour = { type: 'episode', show: { title: 'Paper Boats', year: 2020, ids: { tmdb: '77' } }, season: 1, episode: 2, title: 'Harbour', ids: { tmdb: '7702' } };
  assert.deepEqual(a.history.map((h: Json) => h.item), [steel, harbour, { type: 'track', title: 'Night Drive', artist: 'Echo Bay', album: 'Neon Coast', ids: {} }]);
  assert.equal(a.history[0].durationMs, 600000);
  assert.deepEqual(a.watched.map((w: Json) => [w.item, w.watched, w.positionMs]).sort((x: Json, y: Json) => x[2] - y[2]), [[steel, true, 0], [harbour, false, 5000]]);
  assert.deepEqual(a.ratings.map((r: Json) => [r.item, r.rating]), [[steel, 9]]);
  assert.deepEqual(a.watchlist.map((w: Json) => w.item), [{ type: 'show', title: 'Later', year: 2024, ids: { tmdb: '500' } }]);
  assert.deepEqual(a.playlists.map((p: Json) => [p.kind, p.name, p.items]), [
    ['video', 'Weekend', [steel, harbour]],
    ['music', 'Drive', [{ type: 'track', title: 'Night Drive', artist: 'Echo Bay', album: 'Neon Coast', durationMs: 230000, ids: { musicbrainz: 'mb-1' } }]],
  ]);
  assert.deepEqual(a.likes.map((l: Json) => [l.item, l.rating]), [[{ type: 'album', title: 'Neon Coast', artist: 'Echo Bay', album: null, ids: { musicbrainz: 'mb-2' } }, 4]]);
  assert.equal(k.history.length, 3, 'the holder has no limits, so all of the profile’s history is there');
  assert.ok(!JSON.stringify(mine).includes('bob'), 'nobody from another account');

  // ----- a profile with a limit: only itself, and no title above the limit anywhere in the file -----
  await db.query(`update app_user set api_key = $2 where id = $1`, [kid, hashToken('key-kid')]);
  const kids = await get('/api/me/export', 'kid');
  assert.deepEqual(kids.people.map((p: Json) => p.name), ['kid']);
  assert.deepEqual(kids.people[0].history.map((h: Json) => h.item.title), ['Big Buck Bunny']);
  assert.deepEqual(kids.people[0].playlists.map((p: Json) => p.items.map((i: Json) => i.title)), [['Big Buck Bunny']]);
  assert.doesNotMatch(JSON.stringify(kids), /Tears of Steel|Nobody Knows|Too Old/);

  // ----- everyone: admins only -----
  assert.equal((await app.inject({ url: '/api/export', headers: key('key-ann') })).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/me/export' })).statusCode, 401);
  const all = await get('/api/export', 'boss');
  assert.deepEqual(all.people.map((p: Json) => p.name), ['boss', 'ann', 'bob', 'kid']);
  assert.deepEqual(all.shared.playlists.map((p: Json) => p.name), ['From before accounts']);
});

test('library, tag and music limits hold everywhere in the file, and odd plays keep what is known of them', { skip }, async () => {
  const library = async (name: string, kind: string) => {
    const id = await one(`insert into library (name, kind) values ($1, $2) returning id`, [name, kind]);
    return { id, folder: await one(`insert into root_folder (path, kind, library_id) values ($1, $2, $3) returning id`, [`/${name}`, kind === 'music' ? 'music' : 'movie', id]) };
  };
  const den = await library('Den', 'movie'), vault = await library('Vault', 'movie'), records = await library('Records', 'music');
  const put = (id: string, folder: string) => db.query(`update work set root_folder_id = $2 where id = $1`, [id, folder]);
  const seen = await work('movie', 'Seen', 2001), hidden = await work('movie', 'Hidden', 2002), tagged = await work('movie', 'Tagged', 2003), album = await work('album', 'Neon Coast', 2020), show = await work('series', 'Paper Kites', 2019);
  for (const id of [seen, tagged, show]) await put(id, den.folder);
  await put(hidden, vault.folder);
  await put(album, records.folder);
  await db.query(`update work set tags = '{late}' where id = $1`, [tagged]);
  const song = await one(`insert into unit (work_id, kind, title) values ($1, 'track', 'Night Drive') returning id`, [album]);
  await db.query(`insert into external_id (provider, namespace, value, unit_id, status) values ('musicbrainz', 'track', 'on-this-release', $1, 'current'), ('musicbrainz', 'recording', 'the-recording', $1, 'current')`, [song]);
  // Merged: the plays and ratings keep pointing at the title that went away, and its ids moved to the one that stayed.
  const gone = await work('movie', 'Seen (duplicate)', 2001);
  await db.query(`update work set status = 'merged', merged_into = $2 where id = $1`, [gone, seen]);
  await db.query(`insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'movie', '901', $1, 'current')`, [seen]);

  let n = 0;
  const person = async (name: string, limits: { libraries?: string[]; parental?: object }) => {
    const id = await one(`insert into app_user (username, roles, api_key, library_access, parental) values ($1, '{request}', $2, $3, $4) returning id`,
      [name, hashToken(`key-${name}`), limits.libraries ? 'selected' : 'all', JSON.stringify(limits.parental ?? {})]);
    for (const l of limits.libraries ?? []) await db.query(`insert into user_library (user_id, library_id) values ($1, $2)`, [id, l]);
    const list = await one(`insert into video_playlist (owner_id, name) values ($1, 'Mine') returning id`, [id]);
    const tunes = await one(`insert into music_playlist (owner_id, title) values ($1, 'Tunes') returning id`, [id]);
    await db.query(`insert into music_playlist_track (playlist_id, position, title, artist_name) values ($1, 1, 'Night Drive', 'Echo Bay')`, [tunes]);
    await db.query(`insert into music_like (owner_key, user_id, kind, target_id, title) values ($1::text, $1::uuid, 'artist', 'x', 'Echo Bay')`, [id]);
    for (const [i, w] of [seen, hidden, tagged].entries()) {
      await db.query(`insert into video_playlist_item (playlist_id, work_id, position) values ($1, $2, $3)`, [list, w, i]);
      await db.query(`insert into watch_state (user_id, work_id, watched) values ($1, $2, true)`, [id, w]);
      await db.query(`insert into user_rating (user_id, work_id, rating) values ($1, $2, 5)`, [id, w]);
      await play(`muse:${id}`, 'movie', 'x', w);
    }
    await db.query(`insert into user_rating (user_id, work_id, rating) values ($1, $2, 7)`, [id, gone]);
    await play(`muse:${id}`, 'movie', 'x', gone);
    await play(`muse:${id}`, 'episode', 'Special', show, null, 'Paper Kites');
    await play(`muse:${id}`, 'track', 'Night Drive', album, song, 'Echo Bay');
  };
  const play = (account: string, type: string, title: string, w: string | null, u: string | null = null, showTitle: string | null = null) => db.query(
    `insert into play_event (session, item_key, account, media_type, title, show_title, work_id, unit_id, season, episode, state, position_ms, duration_ms, source, at)
     values ($1, $1, $2, $3, $4, $5, $6, $7, case when $3 = 'episode' then 0 end, case when $3 = 'episode' then 7 end, 'stopped', 1000, 1000, 'live', now() - interval '1 day' + $8 * interval '1 minute')`,
    [`q${++n}`, account, type, title, showTitle, w, u, n]);
  await person('free', {});
  await person('denOnly', { libraries: [den.id] });
  await person('denAndMusic', { libraries: [den.id, records.id] });
  await person('nothing', { libraries: [] });
  await person('early', { parental: { blockedTags: ['late'] } });
  await person('onlyLate', { parental: { allowedTags: ['late'] } });
  await play('muse:local', 'movie', 'Before Accounts', null);
  await refreshPlays(db);

  const file = async (who: string) => {
    const res = await app.inject({ url: '/api/me/export', headers: { 'x-api-key': `key-${who}` } });
    assert.equal(res.statusCode, 200, `${who}: ${res.body}`);
    return res.json().people[0] as Json;
  };
  const special = { type: 'episode', show: { title: 'Paper Kites', year: 2019, ids: {} }, season: 0, episode: 7, title: 'Special', ids: {} };
  const track = { type: 'track', title: 'Night Drive', artist: 'Echo Bay', album: null, ids: { musicbrainz: 'the-recording' } };
  for (const [who, films, music, episode] of [
    ['free', ['Seen', 'Hidden', 'Tagged'], true, true],
    ['denOnly', ['Seen', 'Tagged'], false, true],
    ['denAndMusic', ['Seen', 'Tagged'], true, true],
    ['nothing', [], false, false],
    ['early', ['Seen', 'Hidden'], true, true],
    ['onlyLate', ['Tagged'], false, false],
  ] as const) {
    const f = await file(who);
    const names = (list: Json[]) => list.map((x) => x.item?.title ?? x.title);
    const twice = films.some((t) => t === 'Seen') ? ['Seen'] : []; // the merged one, under the name that stayed
    assert.deepEqual(names(f.watched).sort(), [...films].sort(), `${who}: watched`);
    assert.deepEqual(names(f.ratings).sort(), [...films, ...twice].sort(), `${who}: ratings`);
    assert.deepEqual(names(f.playlists.find((p: Json) => p.kind === 'video').items), films, `${who}: playlist`);
    assert.deepEqual(f.history.map((h: Json) => h.item).filter((i: Json) => i.type !== 'movie'), [...(episode ? [special] : []), ...(music ? [track] : [])], `${who}: episode and track plays`);
    assert.deepEqual(names(f.history.filter((h: Json) => h.item.type === 'movie')), [...films, ...twice], `${who}: film plays`);
    assert.equal(f.playlists.length + f.likes.length, music ? 3 : 1, `${who}: music playlists and likes`);
    for (const x of [...f.history, ...f.ratings]) if (x.item.title === 'Seen') assert.deepEqual(x.item.ids, { tmdb: '901' }, `${who}: ids of the title that stayed`);
  }
  const all = (await app.inject({ url: '/api/export', headers: { 'x-api-key': 'key-boss' } })).json() as Json;
  assert.deepEqual(all.shared.history.map((h: Json) => h.item.title), ['Before Accounts']);
});
