import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';

const url = process.env.DATABASE_URL;

test('schema migrates idempotently and models aliases, redirects and quarantine', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const schema = `test_${process.pid}_${Date.now()}`;
  try {
    await client.query(`create schema ${schema}`);
    await client.query(`set search_path to ${schema}, public`);

    const applied = await migrate(client);
    assert.deepEqual(applied, ['0001_init.sql', '0002_library.sql', '0003_core.sql', '0004_target_order.sql', '0005_integration_options.sql', '0006_large_libraries.sql', '0007_api_cache.sql', '0008_invites.sql', '0009_media_items.sql', '0010_plays.sql', '0011_library_snapshot.sql', '0012_identity.sql', '0013_credits.sql', '0014_watchlist.sql', '0015_genres.sql', '0016_lists.sql', '0017_trakt_history.sql', '0018_plex_collections.sql', '0019_ratings.sql', '0020_plex_ratings_in.sql', '0021_title_certification.sql', '0022_plex_features.sql', '0023_plex_suite.sql', '0024_next_suite.sql', '0025_v1_experience.sql', '0026_arr_ops_and_parity.sql', '0027_arr_power_suite.sql', '0028_library_import_sessions.sql', '0029_music_parity.sql', '0029_work_file_stats.sql', '0030_ecosystem_ops_suite.sql', '0030_music_tracks.sql', '0031_music_power_suite.sql', '0032_media_ops_power_suite.sql', '0033_power_intelligence_suite.sql', '0034_in_app_scrobble.sql', '0035_autonomy_ops_suite.sql', '0036_music_social_playlists.sql', '0037_plex_share_expiry_recipient.sql', '0038_music_automation_depth.sql', '0039_music_studio_core.sql', '0040_audio_analysis.sql', '0041_lyrics_offset.sql', '0042_music_connect_players.sql', '0043_music_radio.sql', '0044_mobile_launchpad.sql', '0045_sonic_intelligence.sql', '0046_music_alexa.sql', '0047_calendar_token.sql', '0048_import_queue.sql', '0049_spotify_import.sql', '0050_spotify_attribution.sql', '0051_tracked_downloads.sql', '0052_indexers_and_blocklist_v2.sql', '0053_code_review_indexes_and_hygiene.sql', '0054_muse_id.sql', '0055_work_hydrate_backoff.sql', '0056_library_entity.sql', '0057_file_streams.sql', '0058_playback_session.sql', '0059_watch_state.sql', '0060_library_access.sql', '0061_profiles.sql', '0062_playback_policy.sql', '0063_devices.sql', '0064_native_followups.sql', '0065_parental.sql', '0066_playback_preferences.sql', '0067_collections.sql', '0068_device_sign_in.sql', '0069_migration_sources.sql', '0070_decision_reasons.sql', '0071_file_markers.sql', '0072_title_playback_choice.sql', '0073_paired_devices.sql', '0074_file_extra.sql', '0075_work_custom_details.sql', '0076_download_grant.sql', '0077_no_video_playback.sql']);
    assert.deepEqual(await migrate(client), [], 'second run applies nothing');

    // Every migration after 0030 must have a strictly unique 4-digit numeric prefix.
    const post30Prefixes = applied
      .map((name) => Number(name.slice(0, 4)))
      .filter((n) => n > 30);
    assert.equal(new Set(post30Prefixes).size, post30Prefixes.length, 'migration prefixes > 0030 must be unique');

    const { rows: [work] } = await client.query(
      `insert into work (kind, title, year) values ('series', 'Night Harbor', 2024) returning id`,
    );
    // A TVDB merge: the work keeps the old ID as a redirect alias plus the new current ID.
    await client.query(
      `insert into external_id (provider, namespace, value, work_id, status, redirect_to) values
         ('tvdb', 'series', '1001', $1, 'redirected', '2002'),
         ('tvdb', 'series', '2002', $1, 'current', null),
         ('imdb', 'series', 'tt0000001', $1, 'current', null)`,
      [work.id],
    );
    const { rows } = await client.query(
      `select w.title from external_id e join work w on w.id = e.work_id where e.provider = 'tvdb' and e.value = '1001'`,
    );
    assert.equal(rows[0]?.title, 'Night Harbor', 'old upstream ID still resolves');

    await assert.rejects(
      client.query(`insert into external_id (provider, namespace, value, work_id, status) values ('tvdb', 'series', '3003', $1, 'redirected')`, [work.id]),
      /check/, 'a redirect must say where it points',
    );
    await assert.rejects(
      client.query(`insert into external_id (provider, namespace, value) values ('tvdb', 'series', '4004')`),
      /check/, 'an alias must belong to exactly one work or unit',
    );

    await client.query(
      `insert into pending_change (provider, namespace, value, kind, apply_after) values ('tvdb', 'series', '2002', 'deleted', now() + interval '7 days')`,
    );
    const due = await client.query(`select count(*)::int as n from pending_change where apply_after <= now() and applied_at is null`);
    assert.equal(due.rows[0].n, 0, 'deletes stay quarantined until apply_after');

    // 0053: deleting a canonical work cascades merged stubs cleanly without violating the status='merged' check constraint.
    const { rows: [canonical] } = await client.query(`insert into work (kind, title, year) values ('movie', 'Canonical Film', 2024) returning id`);
    await client.query(`insert into work (kind, title, year, status, merged_into) values ('movie', 'Merged Stub', 2024, 'merged', $1)`, [canonical.id]);
    await client.query(`delete from work where id = $1`, [canonical.id]);
    const remainingStubs = await client.query(`select count(*)::int as n from work where title = 'Merged Stub'`);
    assert.equal(remainingStubs.rows[0].n, 0, 'merged redirect stubs cascade on canonical work deletion');

    // 0053: tracked_download CHECK constraints enforce valid enum values.
    const { rows: [dc] } = await client.query(
      `insert into download_client (name, implementation, settings) values ('qbt', 'qbittorrent', '{}'::jsonb) returning id`,
    );
    await assert.rejects(
      client.query(
        `insert into tracked_download (client_id, client_item_id, protocol, origin, title, state, status)
         values ($1, 'item-1', 'ftp', 'muse', 'Bad Protocol', 'downloading', 'ok')`,
        [dc.id],
      ),
      /tracked_download_protocol_chk/,
    );
    await assert.rejects(
      client.query(
        `insert into tracked_download (client_id, client_item_id, protocol, origin, title, state, status)
         values ($1, 'item-2', 'torrent', 'muse', 'Bad State', 'bogus_state', 'ok')`,
        [dc.id],
      ),
      /tracked_download_state_chk/,
    );

    // 0053: file deletion tombstone trigger ignores video files and records audio files.
    const { rows: [videoFile] } = await client.query(
      `insert into file (work_id, path, size) values ($1, '/media/tv/Night Harbor/S01E01.mkv', 1000) returning id`,
      [work.id],
    );
    const { rows: [album] } = await client.query(`insert into work (kind, title, year) values ('album', 'Test Album', 2024) returning id`);
    const { rows: [audioFile] } = await client.query(
      `insert into file (work_id, path, size) values ($1, '/media/music/Artist/Album/01.flac', 500) returning id`,
      [album.id],
    );
    await client.query(`delete from file where id in ($1, $2)`, [videoFile.id, audioFile.id]);
    const tombs = await client.query(`select entity_type, entity_id from music_sync_tombstone where entity_type = 'track'`);
    assert.deepEqual(tombs.rows.map((r: { entity_id: string }) => r.entity_id), [audioFile.id], 'only audio files emit track tombstones');
  } finally {
    await client.query(`drop schema if exists ${schema} cascade`);
    await client.end();
  }
});
