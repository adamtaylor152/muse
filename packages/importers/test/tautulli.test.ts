import assert from 'node:assert/strict';
import test from 'node:test';
import { readTautulli } from '../src/index.ts';

test('readTautulli parses movies, episodes and tracks with exact paused-adjusted duration, players, transcodes and GUIDs', () => {
  const plan = readTautulli({
    rows: {
      users: [
        { user_id: 101, username: 'alex', friendly_name: 'Alex', email: 'alex@example.com', thumb: 'https://plex.tv/u/101' },
      ],
      session_history: [
        { id: 1, reference_id: 1, started: 1_700_000_000, stopped: 1_700_007_200, paused_counter: 600, view_offset: 6600, user_id: 101, user: 'alex', rating_key: 50, media_type: 'movie', player: 'Apple TV', product: 'Plex for Apple TV', platform: 'tvOS', ip_address: '10.0.0.5', bandwidth: 24000, location: 'lan', relayed: 0 },
        { id: 2, reference_id: 2, started: 1_700_010_000, stopped: 1_700_013_000, paused_counter: 0, view_offset: 2900, user_id: 0, user: 'Local', rating_key: 60, media_type: 'episode', player: 'Chrome', product: 'Plex Web', platform: 'Chrome', location: 'wan' },
        { id: 3, reference_id: 3, started: 1_700_020_000, stopped: 1_700_020_240, paused_counter: 0, view_offset: 240, user_id: 101, user: 'alex', rating_key: 70, media_type: 'track', player: 'iPhone', product: 'Plexamp', platform: 'iOS', location: 'wan' },
        { id: 4, reference_id: 4, started: 1_700_030_000, stopped: 1_700_030_060, paused_counter: 0, user_id: 101, rating_key: 80, media_type: 'clip' },
      ],
      session_history_metadata: [
        { id: 1, title: 'Dune', year: 2021, duration: 9_300_000, guid: 'com.plexapp.agents.imdb://tt1160419?lang=en' },
        { id: 2, title: 'Pilot', grandparent_title: 'Severance', parent_media_index: 1, media_index: 1, year: 2022, duration: 3_000_000, guid: 'com.plexapp.agents.thetvdb://371980/1/1' },
        { id: 3, title: 'Weird Fishes', parent_title: 'In Rainbows', grandparent_title: 'Radiohead', media_index: 4, year: 2007, duration: 318_000, guid: 'plex://track/xyz' },
      ],
      session_history_media_info: [
        { id: 1, transcode_decision: 'transcode', video_decision: 'transcode', audio_decision: 'copy', video_codec: 'hevc', video_full_resolution: '4K', transcode_video_codec: 'h264', transcode_hw_decoding: 1 },
        { id: 2, transcode_decision: 'direct play', video_decision: 'direct play', audio_decision: 'direct play' },
        { id: 3, transcode_decision: 'direct play', audio_decision: 'direct play', audio_codec: 'flac' },
      ],
    },
  });

  assert.equal(plan.counts.plays, 3);
  assert.equal(plan.counts.movies, 1);
  assert.equal(plan.counts.episodes, 1);
  assert.equal(plan.counts.tracks, 1);
  assert.equal(plan.counts.users, 2);
  assert.equal(plan.warnings.length, 1);

  const [movie, ep, track] = plan.plays;
  assert.equal(movie!.watchedMs, 6_600_000);
  assert.equal(movie!.decision, 'transcode');
  assert.equal(movie!.stream.transcodeHw, true);
  assert.equal(movie!.player.local, true);
  assert.deepEqual(movie!.aliases, [{ provider: 'imdb', namespace: 'movie', value: 'tt1160419' }]);

  assert.equal(ep!.showTitle, 'Severance');
  assert.equal(ep!.season, 1);
  assert.equal(ep!.episode, 1);
  assert.deepEqual(ep!.aliases, [{ provider: 'tvdb', namespace: 'series', value: '371980' }]);

  assert.equal(track!.mediaType, 'track');
  assert.equal(track!.showTitle, 'Radiohead');
  assert.equal(track!.albumTitle, 'In Rainbows');
  assert.equal(track!.player.product, 'Plexamp');
});

test('readTautulli handles millisecond view_offset without duration and clamps runaway watched/duration values within INT4', () => {
  const plan = readTautulli({
    rows: {
      session_history: [
        // Exact production crash case: view_offset = 2804465 (ms) with missing meta.duration -> must NOT multiply by 1000 into 2804465000!
        { id: 10, reference_id: 10, started: 1_700_000_000, stopped: 1_700_002_805, paused_counter: 0, view_offset: 2_804_465, user_id: 1, user: 'owner', rating_key: 100, media_type: 'episode' },
        // Corrupted/abandoned session spanning 45 days (stopped - started = 3,888,000s -> 3.888B ms > INT4 max)
        { id: 11, reference_id: 11, started: 1_700_000_000, stopped: 1_703_888_000, paused_counter: 0, view_offset: 3_600, user_id: 1, user: 'owner', rating_key: 101, media_type: 'movie' },
      ],
      session_history_metadata: [
        { id: 10, title: 'Missing Duration Ep', grandparent_title: 'Test Show', parent_media_index: 1, media_index: 2 },
        { id: 11, title: 'Runaway Movie', duration: 9_999_999_999 },
      ],
    },
  });

  assert.equal(plan.plays.length, 2);
  const [ep, movie] = plan.plays;
  assert.equal(ep!.positionMs, 2_804_465, 'ms view_offset without duration must stay in ms, not overflow INT4');
  assert.equal(ep!.watchedMs, 2_805_000);
  assert.ok(movie!.watchedMs <= 2_147_483_647, 'runaway watchedMs must fit in Postgres INT4');
  assert.ok((movie!.durationMs ?? 0) <= 2_147_483_647, 'corrupted durationMs must fit in Postgres INT4');
});
