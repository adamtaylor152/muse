import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildFfmpegSurgeryArgs,
  classifySurgeryIssues,
  formatReplayGainTags,
  parseFfprobeAudioTags,
  type SurgeryCandidateRow,
} from '../src/music-surgery.ts';

test('parseFfprobeAudioTags extracts merged tags and detects attached_pic cover streams', () => {
  const probed = parseFfprobeAudioTags({
    format: { tags: { TITLE: 'Time', ARTIST: 'Pink Floyd', ALBUM: 'The Dark Side of the Moon', REPLAYGAIN_TRACK_GAIN: '-3.10 dB' } },
    streams: [
      { codec_type: 'audio', tags: { album_artist: 'Pink Floyd', track: '4' } },
      { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
    ],
  });
  assert.equal(probed.title, 'Time');
  assert.equal(probed.artist, 'Pink Floyd');
  assert.equal(probed.albumArtist, 'Pink Floyd');
  assert.equal(probed.track, '4');
  assert.equal(probed.replayGainTrackGain, '-3.10 dB');
  assert.equal(probed.hasEmbeddedCover, true);
});

test('classifySurgeryIssues flags tag mismatch, missing embedded cover, and missing ReplayGain accurately', () => {
  const row: SurgeryCandidateRow = {
    fileId: '11111111-1111-1111-1111-111111111111',
    workId: '22222222-2222-2222-2222-222222222222',
    path: '/music/Pink Floyd/Dark Side/04 Time.flac',
    workPath: '/music/Pink Floyd/Dark Side',
    albumTitle: 'The Dark Side of the Moon',
    artistName: 'Pink Floyd',
    year: 1973,
    trackTitle: 'Time',
    trackNumber: 4,
    trackGainDb: -4.25,
    trackPeakDb: -0.5,
  };

  const dirty = parseFfprobeAudioTags({
    format: { tags: { artist: 'Unknown Artist', album: 'DSOTM', title: 'Track 04' } },
    streams: [{ codec_type: 'audio' }],
  });
  const item = classifySurgeryIssues(row, dirty, { folderCoverPath: '/music/Pink Floyd/Dark Side/cover.jpg' });
  assert.ok(item);
  assert.deepEqual(item.issues, ['tag-mismatch', 'missing-embedded-cover', 'missing-replaygain']);
  assert.equal(item.canEmbedCover, true);
  assert.equal(item.canWriteReplayGain, true);

  const clean = parseFfprobeAudioTags({
    format: {
      tags: {
        artist: 'Pink Floyd',
        album: 'The Dark Side of the Moon',
        title: 'Time',
        REPLAYGAIN_TRACK_GAIN: '-4.25 dB',
      },
    },
    streams: [{ codec_type: 'audio' }, { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } }],
  });
  assert.equal(classifySurgeryIssues(row, clean, { folderCoverPath: '/music/Pink Floyd/Dark Side/cover.jpg' }), null);
});

test('formatReplayGainTags and buildFfmpegSurgeryArgs produce lossless -c copy invocations', () => {
  const rg = formatReplayGainTags(-4.2, -1.0);
  assert.equal(rg.gain, '-4.20 dB');
  assert.ok(rg.peak && Number(rg.peak) > 0.88 && Number(rg.peak) < 0.90);

  const row: SurgeryCandidateRow = {
    fileId: '11111111-1111-1111-1111-111111111111',
    workId: '22222222-2222-2222-2222-222222222222',
    path: '/music/a.flac',
    workPath: '/music',
    albumTitle: 'Album X',
    artistName: 'Artist Y',
    year: 2024,
    trackTitle: 'Song Z',
    trackNumber: 2,
    trackGainDb: -4.2,
    trackPeakDb: -1.0,
  };

  const tagArgs = buildFfmpegSurgeryArgs('normalize-tags', row, '/music/.tmp.flac');
  assert.ok(tagArgs.includes('-c') && tagArgs.includes('copy'));
  assert.ok(tagArgs.includes('artist=Artist Y'));
  assert.ok(tagArgs.includes('album=Album X'));

  const coverArgs = buildFfmpegSurgeryArgs('embed-cover', row, '/music/.tmp.flac', { coverPath: '/music/cover.jpg' });
  assert.ok(coverArgs.includes('attached_pic'));
  assert.ok(coverArgs.includes('/music/cover.jpg'));

  const rgArgs = buildFfmpegSurgeryArgs('write-replaygain', row, '/music/.tmp.flac');
  assert.ok(rgArgs.includes('REPLAYGAIN_TRACK_GAIN=-4.20 dB'));
});
