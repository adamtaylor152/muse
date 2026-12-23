import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { configureImageCdn, img } from '../src/data.ts';
import { buildDesktopMusicPayload, resolveCoverHref, type MusicPipTrackSnapshot } from '../src/music-pip-core.ts';

function sampleRadioSnap(overrides: Partial<MusicPipTrackSnapshot> = {}): MusicPipTrackSnapshot {
  return {
    key: 'radio:st-kexp',
    title: 'KEXP 90.3 FM',
    artist: 'United States · MP3 128k',
    album: 'Live Internet Radio',
    coverUrl: 'https://www.kexp.org/static/assets/img/default.png',
    playing: true,
    loading: false,
    error: null,
    currentTimeSec: 12,
    durationSec: 0,
    progress: 0,
    liked: false,
    hasPrev: false,
    hasNext: false,
    shuffle: false,
    repeat: 'off',
    volume: 0.9,
    muted: false,
    qualityLabel: 'LIVE MP3',
    queueLength: 1,
    queueIndex: 0,
    isLiveRadio: true,
    accentRgb: '100 210 255',
    ...overrides,
  };
}

describe('Live Radio artwork URL routing', () => {
  it('keeps allowlisted HTTPS art hosts on api/img and direct CDN when configured', () => {
    configureImageCdn({ enabled: false, aggregatorUrl: null });
    assert.equal(
      img('https://coverartarchive.org/release-group/abc/front-500', { w: 250 }),
      'api/img?u=https%3A%2F%2Fcoverartarchive.org%2Frelease-group%2Fabc%2Ffront-500&w=250',
    );
    assert.equal(
      img('https://plex.tv/users/123/avatar'),
      'api/img?u=https%3A%2F%2Fplex.tv%2Fusers%2F123%2Favatar',
    );

    configureImageCdn({ enabled: true, aggregatorUrl: 'https://cache.muse.test' });
    try {
      assert.equal(
        img('https://coverartarchive.org/release-group/abc/front-500', { w: 250 }),
        'https://cache.muse.test/v1/img?u=https%3A%2F%2Fcoverartarchive.org%2Frelease-group%2Fabc%2Ffront-250',
      );
    } finally {
      configureImageCdn({ enabled: false, aggregatorUrl: null });
    }
  });

  it('routes external HTTP and HTTPS radio station favicons to the SSRF-safe radio art proxy', () => {
    assert.equal(
      img('https://www.kexp.org/static/assets/img/default.png', { w: 120 }),
      'api/music/radio/art?url=https%3A%2F%2Fwww.kexp.org%2Fstatic%2Fassets%2Fimg%2Fdefault.png',
    );
    assert.equal(
      img('http://radioparadise.com/graphics/fb_logo.png', { w: 500 }),
      'api/music/radio/art?url=http%3A%2F%2Fradioparadise.com%2Fgraphics%2Ffb_logo.png',
    );
    assert.equal(
      img('https://somafm.com/favicon.ico'),
      'api/music/radio/art?url=https%3A%2F%2Fsomafm.com%2Ffavicon.ico',
    );
  });

  it('passes already-local Muse API artwork paths through without double-wrapping', () => {
    assert.equal(img('/api/music/radio/art/11111111-1111-4111-8111-111111111111'), 'api/music/radio/art/11111111-1111-4111-8111-111111111111');
    assert.equal(img('api/music/radio/art?url=https%3A%2F%2Fsomafm.com%2Flogo.png'), 'api/music/radio/art?url=https%3A%2F%2Fsomafm.com%2Flogo.png');
  });

  it('resolves live radio cover URLs through /api/music/radio/art in PiP and Desktop Mini Player payloads', () => {
    const href = resolveCoverHref('http://somafm.com/img3/groovesalad-400.jpg', 250, 'https://home.lan.muse360.tv/#/music');
    assert.equal(
      href,
      'https://home.lan.muse360.tv/api/music/radio/art?url=http%3A%2F%2Fsomafm.com%2Fimg3%2Fgroovesalad-400.jpg',
    );

    const payload = buildDesktopMusicPayload(sampleRadioSnap(), 'https://home.lan.muse360.tv/#/music');
    assert.ok(payload);
    assert.equal(
      payload.coverUrl,
      'https://home.lan.muse360.tv/api/music/radio/art?url=https%3A%2F%2Fwww.kexp.org%2Fstatic%2Fassets%2Fimg%2Fdefault.png',
    );
  });
});
