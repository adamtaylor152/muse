// Upgrading from 0.9: a database left by a 0.9 install, with a household's data in it, is brought to the current
// schema by the real runner. Nothing that was there may be lost or changed, what the newer migrations move must be
// where they say, and the server must start on the result with the same people able to sign in.
// A migration that renames, drops or rewrites a column that existed at 0.9 fails here on purpose: say in this file
// where the data went, and check it arrived.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword, hashToken } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { resolveServerAsset } from '../src/paths.ts';
import { emptyDb, skip, url } from './db.ts';

// The migrations in the v0.9.0 tag (v0.10.0 has the same ones), and a hash of their text as it was released.
// Kept here, not read from git: CI checks out no history.
const AT_0_9 = [
  '0001_init.sql', '0002_library.sql', '0003_core.sql', '0004_target_order.sql', '0005_integration_options.sql',
  '0006_large_libraries.sql', '0007_api_cache.sql', '0008_invites.sql', '0009_media_items.sql', '0010_plays.sql',
  '0011_library_snapshot.sql', '0012_identity.sql', '0013_credits.sql', '0014_watchlist.sql', '0015_genres.sql',
  '0016_lists.sql', '0017_trakt_history.sql', '0018_plex_collections.sql', '0019_ratings.sql', '0020_plex_ratings_in.sql',
  '0021_title_certification.sql', '0022_plex_features.sql', '0023_plex_suite.sql', '0024_next_suite.sql',
  '0025_v1_experience.sql', '0026_arr_ops_and_parity.sql', '0027_arr_power_suite.sql', '0028_library_import_sessions.sql',
  '0029_music_parity.sql', '0029_work_file_stats.sql', '0030_ecosystem_ops_suite.sql', '0030_music_tracks.sql',
  '0031_music_power_suite.sql', '0032_media_ops_power_suite.sql', '0033_power_intelligence_suite.sql',
  '0034_in_app_scrobble.sql', '0035_autonomy_ops_suite.sql', '0036_music_social_playlists.sql',
  '0037_plex_share_expiry_recipient.sql', '0038_music_automation_depth.sql', '0039_music_studio_core.sql',
  '0040_audio_analysis.sql', '0041_lyrics_offset.sql', '0042_music_connect_players.sql', '0043_music_radio.sql',
  '0044_mobile_launchpad.sql', '0045_sonic_intelligence.sql', '0046_music_alexa.sql', '0047_calendar_token.sql',
  '0048_import_queue.sql', '0049_spotify_import.sql', '0050_spotify_attribution.sql', '0051_tracked_downloads.sql',
  '0052_indexers_and_blocklist_v2.sql', '0053_code_review_indexes_and_hygiene.sql', '0054_muse_id.sql',
  '0055_work_hydrate_backoff.sql',
];
const AT_0_9_SHA256 = 'da784aeae9d31ef23d9a6d20a4d9db47100dfe5032a86e55b4c08278d0705a69';

const migrations = resolveServerAsset('migrations');
const ADMIN_PASSWORD = 'a password from 0.9';
const ADMIN_COOKIE = 'admin-browser-signed-in-on-0.9';
const MEMBER_COOKIE = 'member-browser-signed-in-on-0.9';
const LONG = 'a'.repeat(900);

// Every table and view, row by row, as text: the columns named, in that order.
type Snapshot = Map<string, { columns: string[]; rows: string[] }>;
async function snapshot(c: pg.PoolClient, columnsOf?: Snapshot): Promise<Snapshot> {
  const { rows: cols } = await c.query<{ table: string; columns: string[] }>(
    `select table_name as table, array_agg(column_name::text order by ordinal_position) as columns
     from information_schema.columns where table_schema = current_schema() group by 1 order by 1`);
  const out: Snapshot = new Map();
  for (const { table, columns: now } of cols) {
    const columns = columnsOf ? columnsOf.get(table)?.columns : now;
    if (!columns) continue; // a table newer than 0.9
    const { rows } = await c.query<{ j: Record<string, unknown> }>(`select to_jsonb(t) as j from "${table}" t`);
    out.set(table, { columns, rows: rows.map(({ j }) => JSON.stringify(columns.map((k) => (k in j ? j[k] : '(column is gone)')))).sort() });
  }
  return out;
}

async function seed(c: pg.PoolClient) {
  const one = async (sql: string, args: unknown[] = []) => (await c.query(sql, args)).rows[0].id as string;
  // People: an admin with a password and an API key, a member, the same person's linked Plex account under the same
  // email (emails were never unique), a child held to a rating, and someone who only ever signed in through OIDC.
  const admin = await one(
    `insert into app_user (username, email, password_hash, roles, api_key, onboarded_at, share_activity)
     values ('morgan', 'morgan@example.test', $1, '{admin}', $2, now() - interval '200 days', true) returning id`,
    [await hashPassword(ADMIN_PASSWORD), hashToken('an api key made on 0.9')]);
  const member = await one(
    `insert into app_user (username, email, password_hash, roles, quota, calendar_token_hash)
     values ('robin', 'house@example.test', $1, '{request,create_issues}', '{"movie":{"limit":3,"days":7}}', $2) returning id`,
    [await hashPassword('another password'), hashToken('a calendar link')]);
  const linked = await one(
    `insert into app_user (username, email, plex_id, avatar, plex_ratings_in) values ('robin-plex', 'house@example.test', '4410', 'https://example.test/a.png', true) returning id`);
  const child = await one(`insert into app_user (username, password_hash, rating_cap) values ('sam', $1, 'PG') returning id`, [await hashPassword('third password')]);
  await c.query(`insert into app_user (username, oidc_sub, roles) values ($1, 'oidc|77', '{}')`, [LONG.slice(0, 300)]);
  // 0.9 keeps a linked account in identity as well (0012's trigger made the row): its token as sign-in left it.
  await c.query(`update identity set username = 'robin-plex', email = 'house@example.test', token = 'sealed-token', token_kind = 'jwt' where user_id = $1 and provider = 'plex'`, [linked]);

  // Browsers signed in on 0.9 (one long expired), and invitations: one used, one still open.
  await c.query(
    `insert into session (token, user_id, expires_at) values
       ($1, $3, now() + interval '20 days'), ($2, $4, now() + interval '20 days'), ($5, $4, now() - interval '40 days')`,
    [hashToken(ADMIN_COOKIE), hashToken(MEMBER_COOKIE), admin, member, hashToken('expired')]);
  await c.query(
    `insert into invite (token_hash, email, note, roles, created_by, expires_at, used_by, used_at, plex_libraries, access_days) values
       ('hash-used', 'house@example.test', 'for Robin', '{request}', $1, now() - interval '90 days', $2, now() - interval '100 days', '{1,2}', 30),
       ('hash-open', null, null, '{request,create_issues}', $1, now() + interval '5 days', null, null, '{}', null)`, [admin, member]);

  // The library: two film folders (0056 puts both in one library), a show folder, a music folder.
  const target = await one(`insert into quality_target (name, config, is_default) values ('Standard', '{"maxHeight":1080}', true) returning id`);
  const folder = (path: string, kind: string) => one(`insert into root_folder (path, kind) values ($1, $2) returning id`, [path, kind]);
  const films = await folder('/media/films', 'movie');
  const films4k = await folder('/media/films in 4K', 'movie');
  const shows = await folder('/media/shows', 'series');
  const music = await folder('/media/music', 'music');
  const work = (kind: string, title: string, year: number, root: string | null, path: string | null) => one(
    `insert into work (kind, title, year, root_folder_id, path, added_at, monitored, target_id, genres, tags, metadata, muse_id)
     values ($1, $2, $3, $4, $5, case when $4::uuid is null then null else now() - interval '30 days' end, true, $6, '{Drama}', '{family}', $7, $8) returning id`,
    [kind, title, year, root, path, target, JSON.stringify({ overview: `${title}, an invented title.` }), `muse-${title.toLowerCase().replaceAll(' ', '-')}`]);
  const film = await work('movie', 'Paper Lanterns', 2019, films, '/media/films/Paper Lanterns (2019)');
  const film4k = await work('movie', 'The Long Tide', 2022, films4k, '/media/films in 4K/The Long Tide (2022)');
  const wanted = await work('movie', 'Unsorted Reel', 2001, null, null); // asked for, never added to a folder
  const show = await work('series', 'Quiet Orchard', 2020, shows, '/media/shows/Quiet Orchard');
  const artist = await work('artist', 'The Glass Hours', 2015, music, '/media/music/The Glass Hours');
  await c.query(`insert into work (kind, title, year, status, merged_into) values ('movie', 'Paper Lanterns (duplicate)', 2019, 'merged', $1)`, [film]);
  const season = await one(`insert into unit (work_id, kind, title, numbering) values ($1, 'season', 'Season 1', '{"season":1}') returning id`, [show]);
  const episode = (n: number) => one(
    `insert into unit (work_id, parent_id, kind, title, air_date, numbering, monitored) values ($1, $2, 'episode', $3, $4, $5, $6) returning id`,
    [show, season, `Part ${n}`, `2020-03-0${n}`, JSON.stringify({ season: 1, episode: n }), n === 1]);
  const ep1 = await episode(1);
  const ep2 = await episode(2);
  const file = (workId: string, units: string[], path: string, size: number, mtime: string | null) => one(
    `insert into file (work_id, unit_ids, path, size, mtime, release_title, facts) values ($1, $2, $3, $4, $5, $6, '{"resolution":"1080p","videoCodec":"hevc"}') returning id`,
    [workId, units, path, size, mtime, path.split('/').at(-1)]);
  const filmFile = await file(film, [], '/media/films/Paper Lanterns (2019)/Paper Lanterns (2019).mkv', 9_000_000_000, '2024-02-01T10:00:00Z');
  await file(film4k, [], `/media/films in 4K/The Long Tide (2022)/${LONG}.mkv`, 61_000_000_000, '2024-05-01T10:00:00Z');
  await file(show, [ep1], '/media/shows/Quiet Orchard/Season 1/Quiet Orchard - S01E01.mkv', 1_200_000_000, null); // brought in from another app: no mtime
  await file(show, [ep1, ep2], '/media/shows/Quiet Orchard/Season 1/Quiet Orchard - S01E01-E02.mkv', 2_400_000_000, '2024-03-01T10:00:00Z');
  await file(artist, [], '/media/music/The Glass Hours/First Light/01 - Morning.flac', 31_000_000, '2023-01-01T10:00:00Z');
  await c.query(
    `insert into external_id (provider, namespace, value, work_id, status, redirect_to) values
       ('tmdb', 'movie', '900001', $1, 'current', null), ('tvdb', 'series', '900002', $2, 'redirected', '900003'), ('tvdb', 'series', '900003', $2, 'current', null)`, [film, show]);
  await c.query(`insert into external_id (provider, namespace, value, unit_id) values ('tvdb', 'episode', '900010', $1)`, [ep1]);

  // Plex and Jellyfin beside it, what they hold, and what was played: live, from Plex's history, and in Muse's own player.
  const plex = await one(`insert into media_server (kind, name, settings) values ('plex', 'Den', '{"url":"http://plex.example.test:32400"}') returning id`);
  const jellyfin = await one(`insert into media_server (kind, name) values ('jellyfin', 'Attic') returning id`);
  await c.query(
    `insert into media_item (server_id, key, section_key, type, parent_key, title, year, season, episode, duration_ms, guids, files, work_id, unit_id, match, parent_title) values
       ($1, '101', '1', 'movie', null, 'Paper Lanterns', 2019, null, null, 6000000, '["tmdb://900001"]', '{/media/films/Paper Lanterns (2019)/Paper Lanterns (2019).mkv}', $3, null, 'matched', null),
       ($1, '205', '2', 'episode', '200', 'Part 1', 2020, 1, 1, 2700000, '[]', '{}', $4, $5, 'manual', 'Quiet Orchard'),
       ($1, '102', '1', 'movie', null, 'A Film Nobody Matched', null, null, null, null, '[]', '{}', null, null, 'unmatched', null),
       ($2, '101', 'a', 'movie', null, 'Paper Lanterns', 2019, null, null, 6000000, '[]', '{}', $3, null, 'matched', null)`, [plex, jellyfin, film, show, ep1]);
  await c.query(
    `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id, state, position_ms, duration_ms, decision, player, source, at, watched_ms) values
       ($1, 's-1', '101', '4410', 'robin-plex', 'movie', 'Paper Lanterns', null, null, null, $2, null, 'playing', 60000, 6000000, 'direct play', '{"title":"Living room"}', 'live', now() - interval '3 days', null),
       ($1, 's-1', '101', '4410', 'robin-plex', 'movie', 'Paper Lanterns', null, null, null, $2, null, 'stopped', 5900000, 6000000, 'direct play', '{"title":"Living room"}', 'live', now() - interval '3 days' + interval '100 minutes', 5840000),
       ($1, 'h-9', '205', '4410', 'robin-plex', 'episode', 'Part 1', 'Quiet Orchard', 1, 1, $3, $4, 'stopped', 2700000, 2700000, null, '{}', 'plex_history', now() - interval '60 days', null),
       ($1, 'h-10', '999', '7', null, 'movie', 'Gone From The Server', null, null, null, null, null, 'stopped', 100, null, 'transcode', '{}', 'plex_history', now() - interval '61 days', null),
       (null, 'm-1', $5, $6, 'robin', 'track', 'Morning', null, null, null, $7, null, 'stopped', 200000, 240000, null, '{}', 'muse_player', now() - interval '1 day', 200000)`,
    [plex, film, show, ep1, filmFile, `muse:${member}`, artist]);

  // Requests, votes, ratings, watchlists, lists and rule-based collections.
  const asked = await one(`insert into request (work_id, user_id, status, note) values ($1, $2, 'pending', $3) returning id`, [wanted, member, LONG]);
  await c.query(`insert into request (work_id, user_id, status, seasons, episodes, is_4k, decided_by, decided_at) values ($1, $2, 'approved', '{1}', '{"1":[1,2]}', true, $3, now() - interval '9 days')`, [show, child, admin]);
  await c.query(`insert into request (work_id, user_id, status) values ($1, null, 'available')`, [film]); // from an account since removed
  await c.query(`insert into request_vote (request_id, user_id) values ($1, $2), ($1, $3)`, [asked, child, admin]);
  await c.query(`insert into user_rating (user_id, work_id, rating) values ($1, $3, 9), ($2, $3, null)`, [member, child, film]);
  await c.query(
    `insert into watchlist_item (user_id, type, tmdb_id, title, year, source, plex_key, removed_at) values
       ($1, 'movie', 900001, 'Paper Lanterns', 2019, 'muse', null, null), ($1, 'tv', 900020, 'A Show Not Here Yet', null, 'plex', 'pk-1', now())`, [member]);
  const list = await one(`insert into list_subscription (user_id, list_id, title, mode, options) values ($1, 'list-55', 'Winter films', 'shelf', '{"limit":20}') returning id`, [admin]);
  await c.query(`insert into list_subscription_item (subscription_id, type, tmdb_id, acted) values ($1, 'movie', 900001, 'owned')`, [list]);
  await c.query(`insert into plex_collection (subscription_id, server_id, section_key, rating_key) values ($1, $2, '1', '5001')`, [list, plex]);
  await c.query(`insert into smart_collection (name, description, media_type, rules, season_start, season_end, pin_to_home) values ('Snow days', $1, 'movie', '{"genres":["Drama"]}', '12-01', '02-28', true)`, [LONG]);
  await c.query(`insert into music_playlist (owner_id, title, share_token) values ($1, 'Morning songs', 'share-1'), (null, 'Left by someone removed', null)`, [member]);

  // Phones and tablets signed in to the app, one per platform 0.9 knew, and a pairing code that was used.
  for (const [i, platform] of ['ios', 'ipados', 'watchos', 'android', 'wearos'].entries()) {
    await c.query(
      `insert into mobile_device (user_id, owner_key, client_device_id, device_name, platform, app_version, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at, revoked_at)
       values ($1, $2, $3, $4, $5, '0.9.0', $6, $7, now() + interval '1 hour', now() + interval '30 days', $8)`,
      [i === 4 ? null : member, i === 4 ? 'local' : member, `device-${i}`, i === 0 ? LONG : `Robin's ${platform}`, platform, `access-${i}`, `refresh-${i}`, i === 3 ? new Date() : null]);
  }
  await c.query(
    `insert into mobile_pairing_code (code_hash, user_id, server_name, lan_url, expires_at, redeemed_at, redeemed_device_id)
     select 'code-hash', $1, 'Home', 'http://192.168.1.10:8787', now() - interval '1 day', now() - interval '2 days', id from mobile_device where client_device_id = 'device-0'`, [member]);

  // Settings and the rest of what an admin sets up.
  await c.query(`insert into setting (key, value) values ('test.upgrade.text', '"kept"'), ('test.upgrade.object', $1), ('test.upgrade.null', 'null')`, [JSON.stringify({ nested: { list: [1, 2, 3], long: LONG } })]);
  await c.query(`insert into download_client (name, implementation, settings, category) values ('Example downloader', 'qbittorrent', '{"url":"http://downloads.example.test"}', 'muse')`);
  await c.query(`insert into indexer (name, implementation, settings, priority, failures) values ('Example indexer', 'torznab', '{"url":"http://indexer.example.test"}', 10, 2)`);
  await c.query(`insert into notification_channel (name, kind, config, event_types, user_id) values ('House chat', 'webhook', '{"url":"http://chat.example.test"}', '{request.created}', $1)`, [admin]);
  await c.query(`insert into issue (work_id, unit_id, file_id, user_id, kind, message) values ($1, null, $2, $3, 'audio', 'No sound after the first hour')`, [film, filmFile, member]);
  await c.query(`insert into activity (kind, work_id, message, data) values ('import', $1, 'Imported Paper Lanterns', '{"size":9000000000}'), ('note', null, 'Nothing to do with a title', '{}')`, [film]);
  return { admin, member, child, films, films4k, shows, music, film, show, ep2, plex, filmFile };
}

let db: pg.Pool;
let drop: () => Promise<void>;
let c: pg.PoolClient;
let app: FastifyInstance | undefined;
let dir: string;
let ids: Awaited<ReturnType<typeof seed>>;
let at09: Snapshot;
before(async () => {
  if (!url) return;
  ({ db, drop } = await emptyDb('upgrade_from_0_9'));
  c = await db.connect();
  // 0.9's runner (unchanged since) over 0.9's migrations: its own folder, so the runner sees nothing newer.
  dir = await mkdtemp(join(tmpdir(), 'muse-0.9-migrations-'));
  for (const name of AT_0_9) await copyFile(join(migrations, name), join(dir, name));
  assert.deepEqual(await migrate(c, dir), AT_0_9);
  ids = await seed(c);
  at09 = await snapshot(c);
});
after(async () => {
  if (!url) return;
  await app?.close();
  c.release();
  await drop();
  await rm(dir, { recursive: true, force: true });
});

test('the migrations released in 0.9 are still the text that was released', async () => {
  const hash = createHash('sha256');
  for (const name of AT_0_9) hash.update(await readFile(join(migrations, name)));
  assert.equal(hash.digest('hex'), AT_0_9_SHA256, 'a released migration was edited: installs that ran it will never see the change. Add a new migration');
});

test('a 0.9 database with data in it upgrades, and every row is still there unchanged', { skip }, async () => {
  const filled = [...at09].filter(([, t]) => t.rows.length).map(([name]) => name);
  for (const table of ['app_user', 'session', 'invite', 'identity', 'root_folder', 'work', 'unit', 'file', 'external_id', 'media_server', 'media_item',
    'play_event', 'play', 'play_session', 'request', 'request_vote', 'user_rating', 'watchlist_item', 'list_subscription', 'plex_collection',
    'smart_collection', 'music_playlist', 'mobile_device', 'mobile_pairing_code', 'setting', 'quality_target', 'download_client', 'indexer', 'issue', 'activity']) {
    assert.ok(filled.includes(table), `${table} has rows before the upgrade`);
  }

  const newer = (await readdir(migrations)).filter((f) => f.endsWith('.sql') && !AT_0_9.includes(f)).sort();
  assert.ok(newer.length >= 17 && newer.every((f) => f > AT_0_9.at(-1)!), 'everything newer sorts after what 0.9 ran');
  assert.deepEqual(await migrate(c), newer, 'the upgrade runs exactly the migrations 0.9 did not have');

  const now = await snapshot(c, at09);
  for (const [table, was] of at09) {
    const is = now.get(table);
    assert.ok(is, `${table} is still there`);
    if (table === 'schema_migration') { // the runner's own record: 0.9's lines untouched, the newer ones added
      assert.deepEqual(is.rows.filter((r) => was.rows.includes(r)), was.rows);
      assert.equal(is.rows.length, was.rows.length + newer.length);
    } else {
      assert.deepEqual(is.rows, was.rows, `${table}: the rows and values 0.9 had`);
    }
  }
});

test('what the newer migrations move or fill in is where they say', { skip }, async () => {
  // 0056: every folder is in the default library of its kind; folders of one kind share a library.
  const { rows: folders } = await db.query<{ id: string; library: string; kind: string; isDefault: boolean }>(
    `select f.id, l.name as library, l.kind, l.is_default as "isDefault" from root_folder f join library l on l.id = f.library_id and l.kind = f.kind`);
  assert.deepEqual(Object.fromEntries(folders.map((f) => [f.id, `${f.library} (${f.kind}${f.isDefault ? ', default' : ''})`])), {
    [ids.films]: 'Movies (movie, default)', [ids.films4k]: 'Movies (movie, default)', [ids.shows]: 'TV shows (series, default)', [ids.music]: 'Music (music, default)',
  });
  assert.equal((await db.query(`select 1 from library`)).rowCount, 3, 'one library per kind in use, no more');

  // 0057, 0071: files are waiting for the sweep that reads their tracks, chapters and keyframes.
  const { rows: [files] } = await db.query(
    `select count(*)::int as n, count(*) filter (where streams_probed_at is null and keyframes_indexed_at is null and chapters_read_at is null and markers_detected_at is null
       and duration_ms is null and stream_probe_failures = 0 and markers_fixed = '{}')::int as waiting from file`);
  assert.deepEqual(files, { n: 5, waiting: 5 });

  // 0060 to 0065: accounts keep everything they could see and do, and nobody became a profile of anybody.
  const { rows: [people] } = await db.query(
    `select count(*)::int as n, count(*) filter (where library_access = 'all' and parent_id is null and pin_hash is null and pin_failures = 0 and playback = '{}' and parental = '{}'
       and links_reset_at is null)::int as "asBefore" from app_user`);
  assert.deepEqual(people, { n: 5, asBefore: 5 });
  assert.equal((await db.query(`select rating_cap from app_user where id = $1`, [ids.child])).rows[0].rating_cap, 'PG', 'a plain rating limit is still a US rating');
  const { rows: [invites] } = await db.query(`select count(*)::int as n, count(*) filter (where library_ids is null and playback = '{}')::int as open from invite`);
  assert.deepEqual(invites, { n: 2, open: 2 }, 'invitations made on 0.9 give every library');

  // 0063: each browser signed in on 0.9 became a device of its own.
  const { rows: [sessions] } = await db.query(`select count(*)::int as n, count(distinct id)::int as ids, count(*) filter (where name is null and user_agent is null)::int as unnamed from session`);
  assert.deepEqual(sessions, { n: 3, ids: 3, unnamed: 3 });

  // 0059, 0064: Muse's own watch state starts empty with its cursor at the start, so the first refresh folds the plays 0.9 recorded.
  assert.deepEqual((await db.query(`select last_event_id::int as at from watch_state_cursor`)).rows, [{ at: 0 }]);
  assert.equal((await db.query(`select 1 from watch_state`)).rowCount, 0);
  assert.equal((await db.query(`select 1 from play_event where work_id is not null`)).rowCount, 4, 'the plays it will fold');

  // The new rules hold on rows 0.9 wrote. 0064: matching an item queues its plays to be read again.
  await db.query(`update media_item set work_id = $2, match = 'manual' where server_id = $1 and key = '102'`, [ids.plex, ids.film]);
  assert.deepEqual((await db.query(`select item_key, folds from watch_state_refold`)).rows, [{ item_key: '102', folds: 0 }]);
  // 0068: a 0.9 phone can be joined by a TV. 0057/0071: a file replaced on disk goes back to the sweep.
  await db.query(`update mobile_device set platform = 'tvos' where client_device_id = 'device-1'`);
  await db.query(`update file set streams_probed_at = now(), duration_ms = 1 where id = $1`, [ids.filmFile]);
  await db.query(`update file set size = size + 1 where id = $1`, [ids.filmFile]);
  assert.deepEqual((await db.query(`select streams_probed_at, duration_ms from file where id = $1`, [ids.filmFile])).rows, [{ streams_probed_at: null, duration_ms: null }]);
  // 0056: a folder added the way 0.9 added one (path and kind only) lands in the same default library.
  await db.query(`insert into root_folder (path, kind) values ('/media/more shows', 'series')`);
  assert.equal((await db.query(`select 1 from library`)).rowCount, 3);
});

test('running the migrations again changes nothing', { skip }, async () => {
  const before = await snapshot(c);
  assert.deepEqual(await migrate(c), []);
  assert.deepEqual(await snapshot(c), before);
});

test('the server starts on the upgraded database and the people from 0.9 are still signed in, can sign in, and see the library', { skip }, async () => {
  app = buildApp({ db });
  const get = (path: string, cookie?: string) => app!.inject({ method: 'GET', url: path, headers: cookie ? { cookie } : {} });
  const health = await get('/api/health');
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().ok, true);
  assert.equal(health.json().db, true);

  // A browser signed in before the upgrade is still signed in, as the same person.
  const me = await get('/api/me', `muse_session=${ADMIN_COOKIE}`);
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().username, 'morgan');
  assert.ok(me.json().roles.includes('admin'));
  assert.equal((await get('/api/me', `muse_session=${MEMBER_COOKIE}`)).json().username, 'robin');
  assert.equal((await get('/api/libraries')).statusCode, 401, 'and nobody else is');

  // The admin's 0.9 password signs in.
  const wrong = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'morgan', password: 'not the password' } });
  assert.equal(wrong.statusCode, 401);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'morgan', password: ADMIN_PASSWORD } });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  assert.match(cookie, /^muse_session=.+/);

  const libraries = await get('/api/libraries', cookie);
  assert.equal(libraries.statusCode, 200, libraries.body);
  assert.deepEqual(
    (libraries.json() as { name: string; kind: string; folders: { path: string }[] }[]).map((l) => `${l.name} (${l.kind}): ${l.folders.map((f) => f.path).sort().join(', ')}`).sort(),
    ['Movies (movie): /media/films, /media/films in 4K', 'Music (music): /media/music', 'TV shows (series): /media/more shows, /media/shows']);

  const library = await get('/api/library', cookie);
  assert.equal(library.statusCode, 200, library.body);
  const titles = (library.json() as { title: string }[]).map((e) => e.title);
  for (const title of ['Paper Lanterns', 'The Long Tide', 'Quiet Orchard']) assert.ok(titles.includes(title), `${title} is in the library`);
  assert.ok(!titles.includes('Unsorted Reel'), 'a title that was only asked for is not');
  // The member, on the browser they were already using, and the child held to PG.
  assert.equal((await get('/api/library', `muse_session=${MEMBER_COOKIE}`)).statusCode, 200);
  const child = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'sam', password: 'third password' } });
  assert.equal(child.statusCode, 200, child.body);
  assert.equal((await get('/api/library', String(child.headers['set-cookie']).split(';')[0]!)).statusCode, 200);
});
