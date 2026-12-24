import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clampLyricsScale,
  computeSleepFadeMultiplier,
  dedupeQueueKeepingCurrent,
  filterQueueIndices,
  formatLyricQuoteText,
  formatSleepRemaining,
  formatTrackContext,
  normalizePlaybackRate,
  pushPlayHistory,
  resolveAbLoopSeek,
  SLEEP_FADE_WINDOW_SEC,
  splitArtistCredits,
} from '../src/music-player-helpers.ts';

describe('Muse Music Player power helpers', () => {
  it('splits multi-artist credits while preserving comma-in-name artists and non-spaced ampersands', () => {
    const feat = splitArtistCredits('Daft Punk feat. Pharrell Williams');
    assert.deepEqual(feat.map((s) => s.name), ['Daft Punk', 'Pharrell Williams']);
    assert.equal(feat[0]!.isPrimary, true);
    assert.equal(feat[1]!.isPrimary, false);
    assert.match(feat[1]!.prefix, /feat\./i);

    const tyler = splitArtistCredits('Tyler, The Creator & Kali Uchis');
    assert.deepEqual(tyler.map((s) => s.name), ['Tyler, The Creator', 'Kali Uchis']);

    const collab = splitArtistCredits('Fred again.. × Baby Keem ft. SZA');
    assert.deepEqual(collab.map((s) => s.name), ['Fred again..', 'Baby Keem', 'SZA']);

    const intact = splitArtistCredits('R&B Collective');
    assert.deepEqual(intact.map((s) => s.name), ['R&B Collective']);

    assert.deepEqual(splitArtistCredits(''), []);
  });

  it('computes sleep timer 10-second fade-out multiplier and formats remaining time', () => {
    const now = 1_000_000;
    assert.equal(computeSleepFadeMultiplier({ mode: 'off', endsAtMs: null, remainingSec: 0 }, now), 1);
    assert.equal(computeSleepFadeMultiplier({ mode: 'end_of_track', endsAtMs: null, remainingSec: 0 }, now), 1);
    assert.equal(
      computeSleepFadeMultiplier({ mode: 'countdown', endsAtMs: now + 30_000, remainingSec: 30 }, now),
      1,
    );
    assert.equal(
      computeSleepFadeMultiplier(
        { mode: 'countdown', endsAtMs: now + (SLEEP_FADE_WINDOW_SEC * 500), remainingSec: SLEEP_FADE_WINDOW_SEC / 2 },
        now,
      ),
      0.5,
    );
    assert.equal(
      computeSleepFadeMultiplier({ mode: 'countdown', endsAtMs: now - 500, remainingSec: 0 }, now),
      0,
    );
    assert.equal(formatSleepRemaining({ mode: 'countdown', endsAtMs: now + 65_000, remainingSec: 65 }), '1:05');
    assert.equal(formatSleepRemaining({ mode: 'end_of_track', endsAtMs: null, remainingSec: 0 }), 'Track end');
    assert.equal(formatSleepRemaining({ mode: 'end_of_queue', endsAtMs: null, remainingSec: 0 }), 'Queue end');
  });

  it('clamps A-B loop playback back to A once currentTimeSec reaches B', () => {
    assert.equal(resolveAbLoopSeek({ aSec: null, bSec: 20 }, 25), null);
    assert.equal(resolveAbLoopSeek({ aSec: 10, bSec: null }, 25), null);
    assert.equal(resolveAbLoopSeek({ aSec: 10, bSec: 10.1 }, 12), null);
    assert.equal(resolveAbLoopSeek({ aSec: 10, bSec: 20 }, 15), null);
    assert.equal(resolveAbLoopSeek({ aSec: 10, bSec: 20 }, 20.1), 10);
  });

  it('normalizes playback rates to supported presets', () => {
    assert.equal(normalizePlaybackRate(1.25), 1.25);
    assert.equal(normalizePlaybackRate('2'), 2);
    assert.equal(normalizePlaybackRate(0.75), 0.75);
    assert.equal(normalizePlaybackRate(99), 1);
    assert.equal(normalizePlaybackRate('bad'), 1);
  });

  it('dedupes and caps Recently Played history', () => {
    const h1 = pushPlayHistory([], { key: 'a', playedAt: 1 }, 3);
    const h2 = pushPlayHistory(h1, { key: 'b', playedAt: 2 }, 3);
    const h3 = pushPlayHistory(h2, { key: 'a', playedAt: 3 }, 3);
    assert.deepEqual(h3.map((x) => x.key), ['a', 'b']);
    const h4 = pushPlayHistory(h3, { key: 'c', playedAt: 4 }, 3);
    const h5 = pushPlayHistory(h4, { key: 'd', playedAt: 5 }, 3);
    assert.deepEqual(h5.map((x) => x.key), ['d', 'c', 'a']);
  });

  it('formats disc/track/year context cleanly', () => {
    assert.equal(formatTrackContext({ trackNumber: 4, trackCount: 10, discNumber: 1, year: 2007 }), 'Track 4 of 10 · 2007');
    assert.equal(formatTrackContext({ trackNumber: 2, trackCount: 12, discNumber: 2, year: 1995 }), 'Disc 2 · Track 2 of 12 · 1995');
    assert.equal(formatTrackContext({ year: 2024 }), '2024');
    assert.equal(formatTrackContext({}), null);
  });

  it('dedupes play queues while preserving the currently playing track index', () => {
    const q = [{ key: 'a' }, { key: 'b' }, { key: 'a' }, { key: 'c' }, { key: 'b' }];
    const res = dedupeQueueKeepingCurrent(q, 2);
    assert.deepEqual(res.queue.map((x) => x.key), ['b', 'a', 'c']);
    assert.equal(res.currentIndex, 1);
    assert.equal(res.removedCount, 2);
  });

  it('filters queue indices by title, artist, or album case-insensitively', () => {
    const q = [
      { title: 'Nude', artist: 'Radiohead', album: 'In Rainbows' },
      { title: 'Midnight City', artist: 'M83', album: 'Hurry Up' },
      { title: 'Weird Fishes', artist: 'Radiohead', album: 'In Rainbows' },
    ];
    assert.deepEqual(filterQueueIndices(q, ''), [0, 1, 2]);
    assert.deepEqual(filterQueueIndices(q, 'radiohead'), [0, 2]);
    assert.deepEqual(filterQueueIndices(q, 'hurry'), [1]);
    assert.deepEqual(filterQueueIndices(q, 'nomatch'), []);
  });

  it('clamps lyrics font scale and formats lyric quote text', () => {
    assert.equal(clampLyricsScale(0.5), 0.85);
    assert.equal(clampLyricsScale(2.5), 1.45);
    assert.equal(clampLyricsScale(1.15), 1.15);
    assert.equal(clampLyricsScale('bad'), 1);
    assert.equal(
      formatLyricQuoteText(['Line one', '  Line two  '], 'Nude', 'Radiohead'),
      '“Line one\nLine two”\n— Nude · Radiohead',
    );
  });
});
