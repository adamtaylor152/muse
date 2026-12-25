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
// deno-lint-ignore no-explicit-any -- the file is read here as another app would read it, with no types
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
  assert.deepEqual([mine.format, mine.version, mine.shared], ['household-media-export', 1, { playlists: [], likes: [] }]);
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
