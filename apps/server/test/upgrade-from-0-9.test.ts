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
import { isSealed, openFields, seal, sealFields, sealRecord, unseal, unsealRecord } from '../src/secrets.ts';
import { emptyDb, skip, url } from './db.ts';

// The migrations in the v0.9.0 tag (v0.10.0 has the same ones), and below them a hash of their names and text as
// released. Kept here, not read from git: CI checks out no history.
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
// How to work AT_0_9_SHA256 out again: sha256 over, for each name above in that order, the name, a zero byte, the text
// of `git show v0.9.0:apps/server/migrations/<name>` with CRLF turned to LF, and a zero byte. The name is in the hash
// so that text moved from one file to another is noticed.
const AT_0_9_SHA256 = '6ce505a06548b1be023264d588a7fbf9119463ad293be0017bc54edfead6944a';

// 0.9 tables this file leaves empty, each with the reason. Everything else that 0.9 had must hold rows before the upgrade.
const EMPTY_AT_0_9: Record<string, string> = {};

const migrations = resolveServerAsset('migrations');
const ADMIN_PASSWORD = 'a password from 0.9';
const CHILD_PASSWORD = 'third password';
const ADMIN_COOKIE = 'admin-browser-signed-in-on-0.9';
const MEMBER_COOKIE = 'member-browser-signed-in-on-0.9';
const EXPIRED_COOKIE = 'member-browser-long-expired';
const API_KEY = 'an api key made on 0.9';
const CALENDAR_KEY = 'a calendar link made on 0.9';
// App tokens by device: the member's phone, their watch whose token ran out, a phone they signed out, and one with no person behind it.
const APP_TOKEN = 'app-token-phone';
const APP_TOKEN_RUN_OUT = 'app-token-watch';
const APP_TOKEN_REVOKED = 'app-token-signed-out';
const APP_TOKEN_NOBODY = 'app-token-nobody';
const LONG = 'a'.repeat(900);
// Secrets as 0.9 stored them (sealed with the server's key), by where they are and what they say in plain.
const SECRET = {
  plexToken: 'plex-server-token-0.9', indexerKey: 'indexer-key-0.9', downloaderPassword: 'downloader-password-0.9', chatHook: 'http://chat.example.test/hook/abc',
  tmdbKey: 'tmdb-key-0.9', personToken: 'plex-person-token-0.9', hookSecret: 'hook-secret-0.9', oldManagerKey: 'old-manager-key-0.9',
};

// Every table, view and materialized view, row by row: each named column as Postgres writes it in JSON (so a big
// number is compared digit for digit, not after a trip through a JavaScript number).
type Snapshot = Map<string, { columns: string[]; rows: string[] }>;
async function snapshot(c: pg.PoolClient, columnsOf?: Snapshot): Promise<Snapshot> {
  const { rows: relations } = await c.query<{ name: string; columns: string[] }>(
    `select r.relname::text as name, array_agg(a.attname::text order by a.attnum) as columns
     from pg_class r join pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped
     where r.relnamespace = current_schema()::regnamespace and r.relkind in ('r', 'v', 'm') group by 1 order by 1`);
  const out: Snapshot = new Map();
  for (const { name, columns: now } of relations) {
    const columns = columnsOf ? columnsOf.get(name)?.columns : now;
    if (!columns) continue; // newer than 0.9
    const { rows } = await c.query<{ row: string }>(
      `select (select string_agg(k || '=' || coalesce((s.j -> k)::text, '(column is gone)'), ' | ' order by n) from unnest($1::text[]) with ordinality as u (k, n)) as row
       from (select to_jsonb(t) as j from "${name}" t) s`, [columns]);
    out.set(name, { columns, rows: rows.map((r) => r.row).sort() });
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
    [await hashPassword(ADMIN_PASSWORD), hashToken(API_KEY)]);
  const member = await one(
    `insert into app_user (username, email, password_hash, roles, quota, calendar_token_hash)
     values ('robin', 'house@example.test', $1, '{request,create_issues}', '{"movie":{"limit":3,"days":7}}', $2) returning id`,
    [await hashPassword('another password'), hashToken(CALENDAR_KEY)]);
  const linked = await one(
    `insert into app_user (username, email, plex_id, avatar, plex_ratings_in) values ('robin-plex', 'house@example.test', '4410', 'https://example.test/a.png', true) returning id`);
  const child = await one(`insert into app_user (username, password_hash, rating_cap) values ('sam', $1, 'PG') returning id`, [await hashPassword(CHILD_PASSWORD)]);
  await c.query(`insert into app_user (username, oidc_sub, roles) values ($1, 'oidc|77', '{}')`, [LONG.slice(0, 300)]);
  // 0.9 keeps a linked account in identity as well (0012's trigger made the row): its token sealed, as sign-in left it.
  await c.query(`update identity set username = 'robin-plex', email = 'house@example.test', token = $2, token_kind = 'jwt' where user_id = $1 and provider = 'plex'`, [linked, seal(SECRET.personToken)]);
  await c.query(`insert into plex_share_expiry (user_id, expires_at, note, target_email) values ($1, now() + interval '30 days', 'for the summer', 'house@example.test')`, [linked]);

  // Browsers signed in on 0.9 (one long expired), and invitations: one used, one still open.
  await c.query(
    `insert into session (token, user_id, expires_at) values
       ($1, $3, now() + interval '20 days'), ($2, $4, now() + interval '20 days'), ($5, $4, now() - interval '40 days')`,
    [hashToken(ADMIN_COOKIE), hashToken(MEMBER_COOKIE), admin, member, hashToken(EXPIRED_COOKIE)]);
  await c.query(
    `insert into invite (token_hash, email, note, roles, created_by, expires_at, used_by, used_at, plex_libraries, access_days) values
       ('hash-used', 'house@example.test', 'for Robin', '{request}', $1, now() - interval '90 days', $2, now() - interval '100 days', '{1,2}', 30),
       ('hash-open', null, null, '{request,create_issues}', $1, now() + interval '5 days', null, null, '{}', null)`, [admin, member]);

  // The library: two film folders (0056 puts both in one library), a show folder, a music folder.
  const target = await one(`insert into quality_target (name, config, is_default) values ('Standard', '{"maxHeight":1080}', true) returning id`);
  await c.query(`insert into quality_pack_sync (target_id, pack_id, pack_version) values ($1, 'standard-pack', '3')`, [target]);
  const folder = (path: string, kind: string) => one(`insert into root_folder (path, kind) values ($1, $2) returning id`, [path, kind]);
  const films = await folder('/media/films', 'movie');
  const films4k = await folder('/media/films in 4K', 'movie');
  const shows = await folder('/media/shows', 'series');
  const music = await folder('/media/music', 'music');
  const work = (kind: string, title: string, year: number, root: string | null, path: string | null, certification?: string) => one(
    `insert into work (kind, title, year, root_folder_id, path, added_at, monitored, target_id, genres, tags, metadata, muse_id)
     values ($1, $2, $3, $4, $5, case when $4::uuid is null then null else now() - interval '30 days' end, true, $6, '{Drama}', '{family}', $7, $8) returning id`,
    [kind, title, year, root, path, target, JSON.stringify({ overview: `${title}, an invented title.`, certification }), `muse-${title.toLowerCase().replaceAll(' ', '-')}`]);
  // Ratings: one film rated PG in its saved TMDB record, one rated R, one with no rating, and a show for small children.
  const film = await work('movie', 'Paper Lanterns', 2019, films, '/media/films/Paper Lanterns (2019)');
  const film4k = await work('movie', 'The Long Tide', 2022, films4k, '/media/films in 4K/The Long Tide (2022)', 'R');
  const unrated = await work('movie', 'Nobody Rated This', 1988, films, '/media/films/Nobody Rated This (1988)');
  const wanted = await work('movie', 'Unsorted Reel', 2001, null, null); // asked for, never added to a folder
  const show = await work('series', 'Quiet Orchard', 2020, shows, '/media/shows/Quiet Orchard', 'TV-G');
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
  await file(unrated, [], '/media/films/Nobody Rated This (1988)/Nobody Rated This (1988).mkv', 9_007_199_254_740_993, '2024-05-02T10:00:00Z'); // a size no JavaScript number holds
  await file(show, [ep1], '/media/shows/Quiet Orchard/Season 1/Quiet Orchard - S01E01.mkv', 1_200_000_000, null); // brought in from another app: no mtime
  await file(show, [ep1, ep2], '/media/shows/Quiet Orchard/Season 1/Quiet Orchard - S01E01-E02.mkv', 2_400_000_000, '2024-03-01T10:00:00Z');
  const track = await file(artist, [], '/media/music/The Glass Hours/First Light/01 - Morning.flac', 31_000_000, '2023-01-01T10:00:00Z');
  await c.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '900001', $1)`,
    [JSON.stringify({ title: 'Paper Lanterns', genres: [{ id: 18, name: 'Drama' }], release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG' }] }] } })]);
  await c.query(
    `insert into external_id (provider, namespace, value, work_id, status, redirect_to) values
       ('tmdb', 'movie', '900001', $1, 'current', null), ('tvdb', 'series', '900002', $2, 'redirected', '900003'), ('tvdb', 'series', '900003', $2, 'current', null)`, [film, show]);
  await c.query(`insert into external_id (provider, namespace, value, unit_id) values ('tvdb', 'episode', '900010', $1)`, [ep1]);
  await c.query(
    `insert into pending_change (provider, namespace, value, kind, redirect_to, apply_after) values
       ('tvdb', 'series', '900003', 'deleted', null, now() + interval '7 days'), ('tvdb', 'series', '900002', 'redirected', '900003', now() - interval '1 day')`);
  await c.query(`insert into api_cache (key, body) values ('tmdb:/movie/900001', '{"title":"Paper Lanterns"}')`);
  await c.query(`insert into feed_cursor (source, cursor) values ('tmdb-changes', '2024-06-01')`);
  await c.query(`insert into library_snapshot (day, titles, by_kind, episodes, files, bytes, by_resolution) values ('2024-06-01', 6, '{"movie":4,"series":1,"artist":1}', 2, 6, 9007199328371740993, '{"1080p":6}')`);
  await c.query(`insert into library_import_session (id, path, kind, phase, state) values (gen_random_uuid(), '/media/films', 'movie', 'done', '{"matched":3}')`);
  await c.query(`insert into scene_mapping (work_id, source, scene_season, scene_episode_start, scene_episode_end, canonical_season, canonical_episode_start, note) values ($1, 'manual', 1, 1, 2, 1, 1, 'aired as one')`, [show]);
  await c.query(`insert into work_missing_episode (work_id, earliest_air_date) values ($1, '2020-03-02') on conflict (work_id) do nothing`, [show]); // 0029's triggers keep this one
  await c.query(`insert into work_hunt_state (work_id, last_kind, last_result, hunt_count) values ($1, 'missing', 'nothing found', 4)`, [wanted]);
  await c.query(`insert into work_hydrate_backoff (work_id, fail_count, retry_after) values ($1, 3, now() + interval '1 day')`, [wanted]);
  await c.query(`insert into retention_item (work_id, status, expires_at, reason) values ($1, 'queued', now() + interval '10 days', 'nobody watched it in a year')`, [film4k]);
  await c.query(`insert into companion_4k_state (work_id, companion_target_id, reason) values ($1, $2, 'asked for in 4K')`, [film, target]);
  await c.query(`insert into movie_collection_monitor (tmdb_collection_id, name, target_id, root_folder_id) values (900100, 'The Lantern Films', $1, $2)`, [target, films]);
  await c.query(`insert into hunter_run (finished_at, mode, searched_missing, searched_upgrades, items) values (now(), 'missing', 3, 0, '[{"title":"Unsorted Reel"}]')`);
  await c.query(`insert into attention (kind, tone, work_id, title, detail, dedupe_key) values ('import-blocked', 'problem', $1, 'A download could not be imported', 'No matching title', 'import:item-2')`, [film4k]);

  // Plex and Jellyfin beside it, what they hold, and what was played: live, from Plex's history, and in Muse's own player.
  const plex = await one(`insert into media_server (kind, name, settings) values ('plex', 'Den', $1) returning id`, [sealFields({ url: 'http://plex.example.test:32400', token: SECRET.plexToken })]);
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
    [plex, film, show, ep1, track, `muse:${member}`, artist]);
  await c.query(`insert into trakt_history_sent (user_id, server_id, play_id, found) values ($1, $2, 'h-9', true)`, [member, plex]);
  await c.query(`insert into listenbrainz_scrobble (user_id, play_key) values ($1, 'm-1')`, [member]);
  await c.query(`insert into poster_overlay_backup (work_id, server_id, item_key, original_poster_url, applied_badges) values ($1, $2, '101', 'http://plex.example.test/poster/101', '{4k,hdr}')`, [film, plex]);

  // Requests, votes, ratings, watchlists, lists and rule-based collections.
  const asked = await one(`insert into request (work_id, user_id, status, note) values ($1, $2, 'pending', $3) returning id`, [wanted, member, LONG]);
  await c.query(`insert into request (work_id, user_id, status, seasons, episodes, is_4k, decided_by, decided_at) values ($1, $2, 'approved', '{1}', '{"1":[1,2]}', true, $3, now() - interval '9 days')`, [show, child, admin]);
  await c.query(`insert into request (work_id, user_id, status) values ($1, null, 'available')`, [film]); // from an account since removed
  await c.query(`insert into request_vote (request_id, user_id) values ($1, $2), ($1, $3)`, [asked, child, admin]);
  await c.query(`insert into request_rule (name, priority, media_type, genres, user_ids, target_id, root_folder_id, auto_approve) values ('Family films need no asking', 5, 'movie', '{Family}', $1, $2, $3, true)`, [[child], target, films]);
  await c.query(`insert into release_alert_sent (work_id, user_id, milestone) values ($1, $2, 'digital')`, [wanted, member]);
  await c.query(`insert into user_rating (user_id, work_id, rating) values ($1, $3, 9), ($2, $3, null)`, [member, child, film]);
  await c.query(
    `insert into watchlist_item (user_id, type, tmdb_id, title, year, source, plex_key, removed_at) values
       ($1, 'movie', 900001, 'Paper Lanterns', 2019, 'muse', null, null), ($1, 'tv', 900020, 'A Show Not Here Yet', null, 'plex', 'pk-1', now())`, [member]);
  const list = await one(`insert into list_subscription (user_id, list_id, title, mode, options) values ($1, 'list-55', 'Winter films', 'shelf', '{"limit":20}') returning id`, [admin]);
  await c.query(`insert into list_subscription_item (subscription_id, type, tmdb_id, acted) values ($1, 'movie', 900001, 'owned')`, [list]);
  await c.query(`insert into list_exclusion (type, tmdb_id, title, reason) values ('movie', 900050, 'A Film Nobody Wants', 'not for this house')`);
  await c.query(`insert into plex_collection (subscription_id, server_id, section_key, rating_key) values ($1, $2, '1', '5001')`, [list, plex]);
  await c.query(`insert into smart_collection (name, description, media_type, rules, season_start, season_end, pin_to_home) values ('Snow days', $1, 'movie', '{"genres":["Drama"]}', '12-01', '02-28', true)`, [LONG]);
  await c.query(`insert into movie_night_session (title, created_by, participant_ids, candidates, votes, winner_work_id) values ('Friday', $1, $2, '[{"title":"Paper Lanterns"}]', '{}', $3)`, [admin, [admin, member], film]);
  await c.query(`insert into newsletter_log (recipient_count, item_count, subject, status) values (3, 2, 'New this week', 'sent')`);

  // Music: playlists, likes, what is playing, lists followed, an import from a streaming service, speakers and radio.
  const playlist = await one(`insert into music_playlist (owner_id, title, share_token) values ($1, 'Morning songs', 'share-1') returning id`, [member]);
  await c.query(`insert into music_playlist (owner_id, title) values (null, 'Left by someone removed')`);
  await c.query(`insert into music_playlist_track (playlist_id, position, work_id, file_id, title, artist_name, album_title, duration_ms, added_by) values ($1, 1, $2, $3, 'Morning', 'The Glass Hours', 'First Light', 240000, $4)`, [playlist, artist, track, member]);
  await c.query(`insert into music_playlist_member (playlist_id, user_id, role) values ($1, $2, 'viewer')`, [playlist, child]);
  await c.query(`insert into music_like (owner_key, user_id, kind, target_id, rating, title, artist_name, file_id, work_id) values ($1, $2, 'track', $3, 5, 'Morning', 'The Glass Hours', $4, $5)`, [member, member, track, track, artist]);
  await c.query(`insert into music_listening_state (user_id, title, artist_name, album_title, file_id, progress_sec, duration_sec, is_playing) values ($1, 'Morning', 'The Glass Hours', 'First Light', $2, 12.5, 240, false)`, [member, track]);
  await c.query(`insert into music_lyric_offset (file_id, offset_ms, updated_by) values ($1, -250, 'robin')`, [track]);
  await c.query(`insert into audio_analysis (file_id, track_lufs, track_gain_db, bpm, musical_key, duration_sec, waveform_peaks, sonic_embedding, sonic_provider) values ($1, -14.2, 0.2, 96.5, 'Am', 240, '{1,5,9,5,1}', '{0.125,0.25}', 'local')`, [track]);
  const followed = await one(`insert into music_list_subscription (user_id, list_id, title, mode) values ($1, 'music-list-9', 'Quiet mornings', 'add') returning id`, [admin]);
  await c.query(`insert into music_list_subscription_item (subscription_id, kind, mbid, acted) values ($1, 'album', 'mbid-album-1', 'added')`, [followed]);
  await c.query(`insert into music_list_playlist (subscription_id, server_id, playlist_key, title) values ($1, $2, 'pl-77', 'Quiet mornings')`, [followed, plex]);
  await c.query(`insert into music_list_exclusion (kind, mbid, title, reason) values ('artist', 'mbid-artist-9', 'A Band Nobody Wants', 'not for this house')`);
  await c.query(`insert into music_watchlist_item (user_id, kind, mbid, title, artist_name, year, source) values ($1, 'album', 'mbid-album-2', 'Second Light', 'The Glass Hours', 2018, 'muse')`, [member]);
  await c.query(`insert into music_spotify_import (owner_key, user_id, source, status, payload, stats, unmatched) values ($1, $2, 'file', 'done', '{"playlists":1}', '{"matched":10}', '[{"title":"A Song Not Found"}]')`, [member, member]);
  await c.query(`insert into music_radar_seen (mbid) values ('mbid-album-3')`);
  await c.query(`insert into music_concert_alert (event_key, artist_mbid, artist_name, event_name, event_date, city) values ('event-1', 'mbid-artist-1', 'The Glass Hours', 'Spring evenings', '2025-04-01', 'Harbour Town')`);
  await c.query(`insert into music_radio_station (user_id, name, stream_url, tags, bitrate) values ($1, 'Example Radio', 'http://radio.example.test/stream', '{jazz}', 128)`, [member]);
  await c.query(`insert into music_player_config (kind, protocol, name, host, port) values ('static', 'airplay', 'Kitchen speaker', '192.168.1.40', 7000)`);
  await c.query(`insert into music_jam_session (code, host_user_id, host_name, title, queue, participants) values ('JAM123', $1, 'robin', 'Kitchen', '[{"title":"Morning"}]', '[{"name":"sam"}]')`, [member]);
  await c.query(`insert into music_alexa_session (device_id, queue, loop_mode, offset_ms) values ('speaker-kitchen', '[{"title":"Morning"}]', 'all', 9007199254740993)`);
  await c.query(`insert into music_alexa_activity (device_id, request_type, intent_name, slots, speech) values ('speaker-kitchen', 'IntentRequest', 'PlayIntent', '{"query":"morning"}', 'Playing Morning')`);
  await c.query(`insert into music_sync_tombstone (entity_type, entity_id, owner_key) values ('playlist', 'a-playlist-deleted-on-0.9', $1)`, [member]);

  // Phones and tablets signed in to the app, one per platform 0.9 knew, and a pairing code that was used.
  const devices: [platform: string, token: string, user: string | null, revoked: boolean, runOut: boolean][] = [
    ['ios', APP_TOKEN, member, false, false], ['ipados', 'app-token-tablet', member, false, false], ['watchos', APP_TOKEN_RUN_OUT, member, false, true],
    ['android', APP_TOKEN_REVOKED, member, true, false], ['wearos', APP_TOKEN_NOBODY, null, false, false],
  ];
  for (const [i, [platform, token, user, revoked, runOut]] of devices.entries()) {
    await c.query(
      `insert into mobile_device (user_id, owner_key, client_device_id, device_name, platform, app_version, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at, revoked_at)
       values ($1, $2, $3, $4, $5, '0.9.0', $6, $7, now() + $8 * interval '1 hour', now() + interval '30 days', $9)`,
      [user, user ?? 'local', `device-${i}`, i === 0 ? LONG : `Robin's ${platform}`, platform, hashToken(token), hashToken(`refresh ${token}`), runOut ? -1 : 1, revoked ? new Date() : null]);
  }
  await c.query(
    `insert into mobile_pairing_code (code_hash, user_id, server_name, lan_url, expires_at, redeemed_at, redeemed_device_id)
     select $2, $1, 'Home', 'http://192.168.1.10:8787', now() - interval '1 day', now() - interval '2 days', id from mobile_device where client_device_id = 'device-0'`, [member, hashToken('PAIR-0009')]);

  // Settings and the rest of what an admin sets up: downloads, indexers, notifications, hooks, an import from another app.
  await c.query(`insert into setting (key, value) values ('test.upgrade.text', '"kept"'), ('test.upgrade.object', $1), ('test.upgrade.null', 'null'), ('metadataKeys', $2)`,
    [JSON.stringify({ nested: { list: [1, 2, 3], long: LONG, big: 9007199254740993n.toString() } }), sealRecord({ tmdb: SECRET.tmdbKey })]);
  const client = await one(`insert into download_client (name, implementation, settings, category) values ('Example downloader', 'qbittorrent', $1, 'muse') returning id`,
    [sealFields({ url: 'http://downloads.example.test', username: 'muse', password: SECRET.downloaderPassword })]);
  await c.query(`insert into download_client_state (client_id, reachable, version, free_space_bytes, active_count) values ($1, true, '5.0', 4000000000000, 1)`, [client]);
  const indexer = await one(`insert into indexer (name, implementation, settings, priority, failures) values ('Example indexer', 'torznab', $1, 10, 2) returning id`,
    [sealFields({ url: 'http://indexer.example.test', apiKey: SECRET.indexerKey })]);
  await c.query(`insert into indexer_health (indexer_id, requests_today, grabs_today, last_error, avg_latency_ms) values ($1, 12, 1, 'timed out once', 340)`, [indexer]);
  const grab = await one(`insert into grab (work_id, release, verdict, client_id, client_item_id, status) values ($1, '{"title":"The Long Tide 2022 2160p","size":61000000000}', 'accept', $2, 'item-1', 'imported') returning id`, [film4k, client]);
  await c.query(
    `insert into tracked_download (client_id, client_item_id, protocol, origin, grab_id, work_id, title, state, size_bytes, downloaded_bytes, progress, output_path) values
       ($1, 'item-1', 'usenet', 'muse', $2, $3, 'The Long Tide 2022 2160p', 'imported', 61000000000, 61000000000, 1, '/downloads/The Long Tide 2022 2160p'),
       ($1, 'item-2', 'torrent', 'external', null, null, 'Something Added By Hand', 'import_blocked', 700000000, 700000000, 1, '/downloads/Something Added By Hand')`, [client, grab, film4k]);
  await c.query(`insert into pending_release (work_id, want_label, release, verdict, reason, grab_after) values ($1, 'Unsorted Reel (2001)', '{"title":"Unsorted Reel 2001 1080p"}', 'accept', 'waiting for a better copy', now() + interval '6 hours')`, [wanted]);
  await c.query(`insert into blocklist (work_id, title, guid, reason, indexer_id, indexer_name, protocol, size_bytes, normalized_title) values ($1, 'Paper Lanterns 2019 720p', 'guid-1', 'Would not play', $2, 'Example indexer', 'usenet', 4000000000, 'paper lanterns 2019 720p')`, [film, indexer]);
  await c.query(`insert into import_queue (position, app, label, source_config, status, phase, progress, finished_at) values (1, 'radarr', 'The old film manager', $1, 'completed', 'done', '{"titles":3}', now() - interval '150 days')`,
    [sealFields({ url: 'http://films.example.test', apiKey: SECRET.oldManagerKey })]);
  await c.query(`insert into job (kind, payload, status, attempts, error, dedupe_key, finished_at) values ('refresh-plays', '{}', 'done', 1, null, null, now()), ('hydrate-work', $1, 'failed', 5, 'the metadata source did not answer', 'hydrate:1', now())`, [JSON.stringify({ workId: wanted })]);
  await c.query(`insert into media_optimize_job (work_id, file_id, file_path, action, status, before_bytes, after_bytes, completed_at) values ($1, $2, '/media/films/Paper Lanterns (2019)/Paper Lanterns (2019).mkv', 'remux-mkv', 'completed', 9100000000, 9000000000, now())`, [film, filmFile]);
  await c.query(`insert into notification_channel (name, kind, config, event_types, user_id) values ('House chat', 'webhook', $2, '{request.created}', $1)`, [admin, sealFields({ webhookUrl: SECRET.chatHook })]);
  const hook = await one(`insert into automation_hook (name, kind, events, config) values ('Tell the hallway display', 'webhook', '{import.completed}', $1) returning id`, [sealFields({ url: 'http://display.example.test/hook', secret: SECRET.hookSecret })]);
  await c.query(`insert into automation_hook_run (hook_id, event_type, work_id, status, status_code, duration_ms, output) values ($1, 'import.completed', $2, 'ok', 200, 120, 'ok')`, [hook, film]);
  const issue = await one(`insert into issue (work_id, unit_id, file_id, user_id, kind, message) values ($1, null, $2, $3, 'audio', 'No sound after the first hour') returning id`, [film, filmFile, member]);
  await c.query(`insert into issue_comment (issue_id, user_id, message) values ($1, $2, 'Replaced the file, try again')`, [issue, admin]);
  await c.query(`insert into activity (kind, work_id, message, data) values ('import', $1, 'Imported Paper Lanterns', '{"size":9000000000}'), ('note', null, 'Nothing to do with a title', '{}')`, [film]);
  return { admin, member, child, films, films4k, shows, music, film, show, plex, filmFile };
}

let db: pg.Pool;
let drop: () => Promise<void>;
let c: pg.PoolClient;
let app: FastifyInstance | undefined;
let dir: string;
let ids: Awaited<ReturnType<typeof seed>>;
let at09: Snapshot;
let after09: Snapshot;
let ran: string[];
// The whole upgrade happens here, so each test below stands alone.
before(async () => {
  if (!url) return;
  ({ db, drop } = await emptyDb('upgrade_from_0_9'));
  c = await db.connect();
  // 0.9's runner (unchanged since) over 0.9's migrations: its own folder, so the runner sees nothing newer.
  dir = await mkdtemp(join(tmpdir(), 'muse-0.9-migrations-'));
  for (const name of AT_0_9) await copyFile(join(migrations, name), join(dir, name));
  assert.deepEqual(await migrate(c, dir), AT_0_9);
  ids = await seed(c);
  await c.query(`refresh materialized view play_history`); // as 0.9's refresh-plays job leaves it
  at09 = await snapshot(c);
  ran = await migrate(c);
  after09 = await snapshot(c, at09);
});
after(async () => {
  if (!url) return;
  await app?.close();
  c.release();
  await drop();
  await rm(dir, { recursive: true, force: true });
});
const server = () => (app ??= buildApp({ db }));
const get = (path: string, headers: Record<string, string> = {}) => server().inject({ method: 'GET', url: path, headers });
const signIn = async (username: string, password: string) => {
  const res = await server().inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  assert.equal(res.statusCode, 200, res.body);
  return { cookie: String(res.headers['set-cookie']).split(';')[0]! };
};
const titlesSeen = async (headers: Record<string, string>) => {
  const res = await get('/api/library', headers);
  assert.equal(res.statusCode, 200, res.body);
  return (res.json() as { title: string }[]).map((e) => e.title).sort();
};

test('the migrations released in 0.9 are still the text that was released', async () => {
  const hash = createHash('sha256');
  for (const name of AT_0_9) hash.update(`${name}\0${(await readFile(join(migrations, name), 'utf8')).replaceAll('\r\n', '\n')}\0`);
  assert.equal(hash.digest('hex'), AT_0_9_SHA256, 'a released migration was edited: installs that ran it will never see the change. Add a new migration');
});

test('a 0.9 database with data in every table upgrades, and every row is still there unchanged', { skip }, async () => {
  assert.equal(at09.size, 92, 'the tables and views 0.9 had: the materialized view and the runner\'s own table included');
  for (const [name, { rows }] of at09) {
    if (name in EMPTY_AT_0_9) assert.equal(rows.length, 0, `${name} is listed as left empty`);
    else assert.ok(rows.length > 0, `${name} has rows before the upgrade`);
  }
  for (const name of Object.keys(EMPTY_AT_0_9)) assert.ok(at09.has(name), `${name} is a 0.9 table`);

  const onDisk = (await readdir(migrations)).filter((f) => f.endsWith('.sql')).sort();
  assert.deepEqual(onDisk.filter((f) => f <= AT_0_9.at(-1)!), AT_0_9, 'nothing was added among the released migrations');
  assert.deepEqual(ran, onDisk.filter((f) => f > AT_0_9.at(-1)!), 'the upgrade runs every migration after 0055, in order, and nothing else');
  assert.ok(ran.includes('0056_library_entity.sql') && ran.includes('0073_paired_devices.sql'));

  for (const [name, was] of at09) {
    const is = after09.get(name);
    assert.ok(is, `${name} is still there`);
    if (name === 'schema_migration') { // the runner's own record: 0.9's lines untouched, the newer ones added
      assert.deepEqual(is.rows.filter((r) => was.rows.includes(r)), was.rows);
      assert.equal(is.rows.length, was.rows.length + ran.length);
    } else {
      assert.deepEqual(is.rows, was.rows, `${name}: the rows and values 0.9 had`);
    }
  }
});

test('what the newer migrations move or fill in is where they say', { skip }, async () => {
  // 0056: every folder is in the default library of its kind; folders of one kind share a library.
  const { rows: folders } = await c.query<{ id: string; library: string; kind: string; isDefault: boolean }>(
    `select f.id, l.name as library, l.kind, l.is_default as "isDefault" from root_folder f join library l on l.id = f.library_id and l.kind = f.kind`);
  assert.deepEqual(Object.fromEntries(folders.map((f) => [f.id, `${f.library} (${f.kind}${f.isDefault ? ', default' : ''})`])), {
    [ids.films]: 'Movies (movie, default)', [ids.films4k]: 'Movies (movie, default)', [ids.shows]: 'TV shows (series, default)', [ids.music]: 'Music (music, default)',
  });
  assert.equal((await c.query(`select 1 from library`)).rowCount, 3, 'one library per kind in use, no more');

  // 0057, 0071: files are waiting for the sweep that reads their tracks, chapters and keyframes.
  const { rows: [files] } = await c.query(
    `select count(*)::int as n, count(*) filter (where streams_probed_at is null and keyframes_indexed_at is null and chapters_read_at is null and markers_detected_at is null
       and duration_ms is null and stream_probe_failures = 0 and markers_fixed = '{}')::int as waiting from file`);
  assert.deepEqual(files, { n: 6, waiting: 6 });

  // 0060 to 0065: accounts keep everything they could see and do, and nobody became a profile of anybody.
  const { rows: [people] } = await c.query(
    `select count(*)::int as n, count(*) filter (where library_access = 'all' and parent_id is null and pin_hash is null and pin_failures = 0 and playback = '{}' and parental = '{}'
       and links_reset_at is null)::int as "asBefore" from app_user`);
  assert.deepEqual(people, { n: 5, asBefore: 5 });
  const { rows: [invites] } = await c.query(`select count(*)::int as n, count(*) filter (where library_ids is null and playback = '{}')::int as open from invite`);
  assert.deepEqual(invites, { n: 2, open: 2 }, 'invitations made on 0.9 give every library');

  // 0063: each browser signed in on 0.9 became a device of its own.
  const { rows: [sessions] } = await c.query(
    `select count(*)::int as n, count(distinct id)::int as ids, count(*) filter (where name is null and user_agent is null)::int as unnamed from session where token = any ($1)`,
    [[ADMIN_COOKIE, MEMBER_COOKIE, EXPIRED_COOKIE].map(hashToken)]);
  assert.deepEqual(sessions, { n: 3, ids: 3, unnamed: 3 });

  // 0073: no device from 0.9 is tied to another, and the code that was used is tied to none.
  const { rows: [devices] } = await c.query(`select count(*)::int as n, count(*) filter (where paired_by is null)::int as untied from mobile_device`);
  assert.deepEqual(devices, { n: 5, untied: 5 });
  assert.deepEqual((await c.query(`select made_by_device, redeemed_device_id is not null as used from mobile_pairing_code`)).rows, [{ made_by_device: null, used: true }]);

  // 0059, 0064: Muse's own watch state starts empty with its cursor at the start, so the first refresh folds the plays 0.9 recorded.
  assert.deepEqual((await c.query(`select last_event_id::int as at from watch_state_cursor`)).rows, [{ at: 0 }]);
  assert.equal((await c.query(`select 1 from watch_state`)).rowCount, 0);
  assert.equal((await c.query(`select 1 from play_event where work_id is not null`)).rowCount, 4, 'the plays it will fold');

  // The new rules hold on rows 0.9 wrote. Tried and then undone, so the other tests see the database as the upgrade left it.
  await c.query('begin');
  try {
    // 0064: matching an item queues its plays to be read again.
    await c.query(`update media_item set work_id = $2, match = 'manual' where server_id = $1 and key = '102'`, [ids.plex, ids.film]);
    assert.deepEqual((await c.query(`select item_key, folds from watch_state_refold`)).rows, [{ item_key: '102', folds: 0 }]);
    // 0068: a 0.9 phone can be joined by a TV. 0057/0071: a file replaced on disk goes back to the sweep.
    await c.query(`update mobile_device set platform = 'tvos' where client_device_id = 'device-1'`);
    await c.query(`update file set streams_probed_at = now(), duration_ms = 1 where id = $1`, [ids.filmFile]);
    await c.query(`update file set size = size + 1 where id = $1`, [ids.filmFile]);
    assert.deepEqual((await c.query(`select streams_probed_at, duration_ms from file where id = $1`, [ids.filmFile])).rows, [{ streams_probed_at: null, duration_ms: null }]);
    // 0056: a folder added the way 0.9 added one (path and kind only) lands in the same default library.
    await c.query(`insert into root_folder (path, kind) values ('/media/more shows', 'series')`);
    assert.equal((await c.query(`select 1 from library`)).rowCount, 3);
    // 0073: signing out a 0.9 device takes nothing else with it.
    await c.query(`update mobile_device set revoked_at = now() where client_device_id = 'device-0'`);
    assert.equal((await c.query(`select 1 from mobile_device where revoked_at is null`)).rowCount, 3);
    assert.equal((await c.query(`select 1 from mobile_pairing_code`)).rowCount, 1);
  } finally {
    await c.query('rollback');
  }
});

test('running the migrations again changes nothing', { skip }, async () => {
  const before = await snapshot(c);
  assert.deepEqual(await migrate(c), []);
  assert.deepEqual(await snapshot(c), before);
});

test('secrets sealed on 0.9 are still sealed, and open with the same key', { skip }, async () => {
  const stored = async (sql: string) => (await db.query<{ v: string }>(sql)).rows[0]!.v;
  for (const [plain, sql] of [
    [SECRET.plexToken, `select settings->>'token' as v from media_server where kind = 'plex'`],
    [SECRET.indexerKey, `select settings->>'apiKey' as v from indexer`],
    [SECRET.downloaderPassword, `select settings->>'password' as v from download_client`],
    [SECRET.chatHook, `select config->>'webhookUrl' as v from notification_channel`],
    [SECRET.hookSecret, `select config->>'secret' as v from automation_hook`],
    [SECRET.oldManagerKey, `select source_config->>'apiKey' as v from import_queue`],
    [SECRET.personToken, `select token as v from identity where provider = 'plex'`],
  ] as const) {
    const value = await stored(sql);
    assert.ok(isSealed(value) && !value.includes(plain), `kept sealed: ${sql}`);
    assert.equal(unseal(value), plain, sql);
  }
  const { rows: [keys] } = await db.query(`select value from setting where key = 'metadataKeys'`);
  assert.ok(isSealed(keys.value.tmdb));
  assert.deepEqual(unsealRecord(keys.value), { tmdb: SECRET.tmdbKey });
  // And the way the server reads them: every sealed field of a settings object, opened in one go.
  const { rows: [plex] } = await db.query(`select settings from media_server where kind = 'plex'`);
  assert.deepEqual(openFields(plex.settings), { url: 'http://plex.example.test:32400', token: SECRET.plexToken });
});

test('the server starts on the upgraded database and the admin from 0.9 can sign in and list the library', { skip }, async () => {
  const health = await get('/api/health');
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().ok, true);
  assert.equal(health.json().db, true);
  assert.equal((await get('/api/libraries')).statusCode, 401, 'nobody is signed in without a credential');

  const wrong = await server().inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'morgan', password: 'not the password' } });
  assert.equal(wrong.statusCode, 401);
  const admin = await signIn('morgan', ADMIN_PASSWORD);
  assert.match(admin.cookie, /^muse_session=.+/);

  const libraries = await get('/api/libraries', admin);
  assert.equal(libraries.statusCode, 200, libraries.body);
  assert.deepEqual(
    (libraries.json() as { name: string; kind: string; folders: { path: string }[] }[]).map((l) => `${l.name} (${l.kind}): ${l.folders.map((f) => f.path).sort().join(', ')}`).sort(),
    ['Movies (movie): /media/films, /media/films in 4K', 'Music (music): /media/music', 'TV shows (series): /media/shows']);
  // Everything in a folder, and not the title that was only asked for or the merged duplicate.
  assert.deepEqual(await titlesSeen(admin), ['Nobody Rated This', 'Paper Lanterns', 'Quiet Orchard', 'The Glass Hours', 'The Long Tide']);
});

test('a rating limit set on 0.9 still hides what it hid, and only from the person it was set on', { skip }, async () => {
  assert.deepEqual(await titlesSeen({ cookie: `muse_session=${MEMBER_COOKIE}` }), ['Nobody Rated This', 'Paper Lanterns', 'Quiet Orchard', 'The Glass Hours', 'The Long Tide']);
  // The child, held to PG: the PG film and the show for small children; not the R film, nor the one with no rating.
  assert.deepEqual(await titlesSeen(await signIn('sam', CHILD_PASSWORD)), ['Paper Lanterns', 'Quiet Orchard', 'The Glass Hours']);
});

test('every kind of credential handed out on 0.9 still works, and the ones that were ended still do not', { skip }, async () => {
  const who = async (headers: Record<string, string>) => {
    const res = await get('/api/me', headers);
    assert.equal(res.statusCode, 200, res.body);
    return `${res.json().username} (${res.json().roles.join(', ')})`;
  };
  // Browsers signed in before the upgrade, the admin's API key, and the member's phone.
  assert.equal(await who({ cookie: `muse_session=${ADMIN_COOKIE}` }), 'morgan (admin)');
  assert.equal(await who({ cookie: `muse_session=${MEMBER_COOKIE}` }), 'robin (request, create_issues)');
  assert.equal(await who({ 'x-api-key': API_KEY }), 'morgan (admin)');
  assert.equal(await who({ authorization: `Bearer ${APP_TOKEN}` }), 'robin (request, create_issues)');
  // The calendar link a calendar app has been reading since 0.9.
  const calendar = await get(`/api/calendar.ics?key=${CALENDAR_KEY}`);
  assert.equal(calendar.statusCode, 200, calendar.body);
  assert.match(calendar.body, /^BEGIN:VCALENDAR/);
  assert.equal((await get('/api/calendar.ics?key=not-the-key')).statusCode, 401);

  // Ended before the upgrade, ended after it.
  const ended: Record<string, Record<string, string>> = {
    'an expired browser session': { cookie: `muse_session=${EXPIRED_COOKIE}` },
    'an app token that ran out': { authorization: `Bearer ${APP_TOKEN_RUN_OUT}` },
    'the token of a device that was signed out': { authorization: `Bearer ${APP_TOKEN_REVOKED}` },
    'the token of a device with no person behind it': { authorization: `Bearer ${APP_TOKEN_NOBODY}` },
    'a key nobody was given': { 'x-api-key': 'not a key' },
  };
  for (const [what, headers] of Object.entries(ended)) {
    assert.equal((await get('/api/libraries', headers)).statusCode, 401, what);
  }
});
