import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDesktopMusicPayload,
  formatPipClock,
  getBrowserAutoPipStatus,
  isAnyBrowserPipSupported,
  isDocumentPipSupported,
  isVideoPipSupported,
  normalizeAccentRgb,
  PIP_STYLES,
  shouldAutoCloseBrowserPipOnVisible,
  shouldAutoEnterBrowserPip,
  shouldRegisterEnterPipHandler,
  type MusicPipTrackSnapshot,
} from '../src/music-pip-core.ts';

function sampleSnap(overrides: Partial<MusicPipTrackSnapshot> = {}): MusicPipTrackSnapshot {
  return {
    key: 'track-1',
    title: 'Midnight City',
    artist: 'M83',
    album: "Hurry Up, We're Dreaming",
    coverUrl: 'https://coverartarchive.org/release-group/abc/front-500',
    playing: true,
    loading: false,
    error: null,
    currentTimeSec: 65.4,
    durationSec: 243,
    progress: 0.269,
    liked: true,
    hasPrev: true,
    hasNext: true,
    shuffle: false,
    repeat: 'all',
    volume: 0.85,
    muted: false,
    qualityLabel: 'FLAC 24-bit',
    queueLength: 12,
    queueIndex: 2,
    isLiveRadio: false,
    accentRgb: '100 210 255',
    ...overrides,
  };
}

describe('Muse Music Picture-in-Picture & Desktop Mini Player helpers', () => {
  it('detects Document PiP and Video PiP browser capabilities safely', () => {
    assert.equal(isDocumentPipSupported(undefined), false);
    assert.equal(isDocumentPipSupported({}), false);
    assert.equal(isDocumentPipSupported({ documentPictureInPicture: { requestWindow: async () => ({}) } }), true);

    assert.equal(isVideoPipSupported(undefined), false);
    assert.equal(isVideoPipSupported({ pictureInPictureEnabled: false }), false);
    assert.equal(isVideoPipSupported({ pictureInPictureEnabled: true }), true);

    assert.equal(isAnyBrowserPipSupported({}, { pictureInPictureEnabled: false }), false);
    assert.equal(isAnyBrowserPipSupported({}, { pictureInPictureEnabled: true }), true);
    assert.equal(
      isAnyBrowserPipSupported({ documentPictureInPicture: { requestWindow: async () => ({}) } }, { pictureInPictureEnabled: false }),
      true,
    );
  });

  it('decides Chrome Auto-PiP entry rules cleanly for desktop, autoPip, useraction, and dismissal', () => {
    assert.equal(
      shouldAutoEnterBrowserPip({
        isDesktop: true,
        autoPip: true,
        hasTrack: true,
        playing: true,
        reason: 'contentoccluded',
        dismissedWhileHidden: false,
      }),
      false,
      'Desktop app uses native mini player rather than browser PiP',
    );

    assert.equal(
      shouldAutoEnterBrowserPip({
        isDesktop: false,
        autoPip: true,
        hasTrack: true,
        playing: true,
        reason: 'contentoccluded',
        dismissedWhileHidden: false,
      }),
      true,
      'Auto-enters PiP when playing in browser and tab is occluded',
    );

    assert.equal(
      shouldAutoEnterBrowserPip({
        isDesktop: false,
        autoPip: false,
        hasTrack: true,
        playing: true,
        reason: 'contentoccluded',
        dismissedWhileHidden: false,
      }),
      false,
      'Respects autoPip=false for automatic tab switches',
    );

    assert.equal(
      shouldAutoEnterBrowserPip({
        isDesktop: false,
        autoPip: false,
        hasTrack: true,
        playing: false,
        reason: 'useraction',
        dismissedWhileHidden: true,
      }),
      true,
      'Allows explicit browser PiP useraction even when paused or autoPip=false',
    );

    assert.equal(
      shouldAutoEnterBrowserPip({
        isDesktop: false,
        autoPip: true,
        hasTrack: true,
        playing: true,
        reason: 'contentoccluded',
        dismissedWhileHidden: true,
      }),
      false,
      'Does not immediately re-open after user dismissed PiP while tab stayed hidden',
    );

    assert.equal(
      shouldAutoEnterBrowserPip({
        isDesktop: false,
        autoPip: true,
        hasTrack: true,
        playing: false,
        reason: 'contentoccluded',
        dismissedWhileHidden: false,
      }),
      false,
      'Does not auto-open when playback is paused',
    );
  });

  it('auto-closes browser PiP on return to tab only when opened automatically', () => {
    assert.equal(shouldAutoCloseBrowserPipOnVisible({ openSource: 'auto', visibilityState: 'visible' }), true);
    assert.equal(shouldAutoCloseBrowserPipOnVisible({ openSource: 'auto', visibilityState: 'hidden' }), false);
    assert.equal(shouldAutoCloseBrowserPipOnVisible({ openSource: 'manual', visibilityState: 'visible' }), false);
    assert.equal(shouldAutoCloseBrowserPipOnVisible({ openSource: null, visibilityState: 'visible' }), false);
  });

  it('formats track clocks and builds clamped desktop sync payloads', () => {
    assert.equal(formatPipClock(0), '0:00');
    assert.equal(formatPipClock(-5), '0:00');
    assert.equal(formatPipClock(65.9), '1:05');
    assert.equal(formatPipClock(3605), '60:05');

    assert.equal(buildDesktopMusicPayload(null), null);

    const payload = buildDesktopMusicPayload(
      sampleSnap({ progress: 1.5, volume: -0.2, currentTimeSec: 300, durationSec: 243 }),
      'http://127.0.0.1:4000/#/music',
    );
    assert.ok(payload);
    assert.equal(payload.active, true);
    assert.equal(payload.progress, 1);
    assert.equal(payload.volume, 0);
    assert.equal(payload.currentTimeSec, 243);
    assert.equal(payload.queuePosition, '3 / 12');
    assert.match(payload.coverUrl ?? '', /^http:\/\/127\.0\.0\.1:4000\/api\/img\?/);

    const single = buildDesktopMusicPayload(sampleSnap({ queueLength: 1, queueIndex: 0, coverUrl: null }));
    assert.ok(single);
    assert.equal(single.queuePosition, null);
    assert.equal(single.coverUrl, null);
  });

  it('registers Chrome enterpictureinpicture eagerly when Auto-PiP is enabled and unregisters when disabled or on desktop', () => {
    assert.equal(
      shouldRegisterEnterPipHandler({ isDesktop: false, browserSupported: true, autoPip: true }),
      true,
      'Eagerly registers before playback so Chrome exposes Automatic picture-in-picture in Site Settings',
    );
    assert.equal(
      shouldRegisterEnterPipHandler({ isDesktop: false, browserSupported: true, autoPip: false }),
      false,
      'Unregisters when user disables Auto-PiP',
    );
    assert.equal(
      shouldRegisterEnterPipHandler({ isDesktop: true, browserSupported: true, autoPip: true }),
      false,
      'Never registers browser Auto-PiP on Desktop app',
    );
    assert.equal(
      shouldRegisterEnterPipHandler({ isDesktop: false, browserSupported: false, autoPip: true }),
      false,
      'Skips registration when browser lacks PiP APIs',
    );
  });

  it('reports accurate Chrome Auto-PiP eligibility across HTTPS, HTTP, Desktop, disabled, and unsupported contexts', () => {
    const desktop = getBrowserAutoPipStatus({ isDesktop: true, browserSupported: true, autoPip: true, protocol: 'https:' });
    assert.equal(desktop.code, 'desktop');
    assert.equal(desktop.eligible, false);

    const disabled = getBrowserAutoPipStatus({ isDesktop: false, browserSupported: true, autoPip: false, protocol: 'https:' });
    assert.equal(disabled.code, 'disabled');
    assert.equal(disabled.eligible, false);

    const unsupportedBrowser = getBrowserAutoPipStatus({ isDesktop: false, browserSupported: false, autoPip: true, protocol: 'https:' });
    assert.equal(unsupportedBrowser.code, 'unsupported');
    assert.equal(unsupportedBrowser.eligible, false);
    assert.doesNotMatch(unsupportedBrowser.hint, /PiP button|press P/i);

    const unsupportedAction = getBrowserAutoPipStatus({
      isDesktop: false,
      browserSupported: true,
      autoPip: true,
      protocol: 'https:',
      enterPipActionSupported: false,
    });
    assert.equal(unsupportedAction.code, 'unsupported');
    assert.equal(unsupportedAction.eligible, false);
    assert.match(unsupportedAction.hint, /PiP button|press P/i);

    const httpLan = getBrowserAutoPipStatus({ isDesktop: false, browserSupported: true, autoPip: true, protocol: 'http:' });
    assert.equal(httpLan.code, 'requires-https');
    assert.equal(httpLan.eligible, false);
    assert.match(httpLan.hint, /HTTPS/i);

    const httpsReady = getBrowserAutoPipStatus({
      isDesktop: false,
      browserSupported: true,
      autoPip: true,
      protocol: 'https:',
      enterPipActionSupported: true,
    });
    assert.equal(httpsReady.code, 'ready');
    assert.equal(httpsReady.eligible, true);
    assert.match(httpsReady.hint, /Site settings/i);

    const fileReady = getBrowserAutoPipStatus({ isDesktop: false, browserSupported: true, autoPip: true, protocol: 'file:' });
    assert.equal(fileReady.code, 'ready');
    assert.equal(fileReady.eligible, true);
  });

  it('normalizes both space-separated and comma-separated accent RGB channels and uses valid CSS Color 4 alpha syntax', () => {
    assert.equal(normalizeAccentRgb('180 90 240'), '180 90 240');
    assert.equal(normalizeAccentRgb('100, 210, 255'), '100 210 255');
    assert.equal(normalizeAccentRgb('300 500 10'), '255 255 10');
    assert.equal(normalizeAccentRgb('invalid'), '100 210 255');
    assert.match(PIP_STYLES, /--pip-accent:\s*100 210 255;/);
    assert.match(PIP_STYLES, /rgb\(var\(--pip-accent\) \/ 0\.34\)/);
    assert.doesNotMatch(PIP_STYLES, /rgba\(var\(--pip-accent\)/);
    assert.match(PIP_STYLES, /@media \(min-height: 290px\)/);
    assert.match(PIP_STYLES, /:focus-visible/);
    assert.match(PIP_STYLES, /\.pip-link/);
  });

  it('propagates artistMbid, albumMbid, and mbid into Desktop Mini Player payload for deep-link navigation', () => {
    const payload = buildDesktopMusicPayload(
      {
        key: 'file:abc',
        title: 'Nude',
        artist: 'Radiohead',
        album: 'In Rainbows',
        coverUrl: 'https://coverartarchive.org/release-group/rg-1/front-500',
        playing: true,
        loading: false,
        currentTimeSec: 45,
        durationSec: 255,
        progress: 45 / 255,
        liked: true,
        hasPrev: true,
        hasNext: true,
        shuffle: false,
        repeat: 'off',
        volume: 0.8,
        muted: false,
        qualityLabel: 'FLAC 24/96',
        queueLength: 10,
        queueIndex: 2,
        accentRgb: '100 210 255',
        artistMbid: 'a74b1b7f-71a5-4011-9441-d0b5e4122711',
        albumMbid: '6e335887-60ba-38f0-95af-fae7774336bf',
        mbid: '11111111-1111-1111-1111-111111111111',
      },
      'https://muse.example/',
    );
    assert.ok(payload);
    assert.equal(payload.artistMbid, 'a74b1b7f-71a5-4011-9441-d0b5e4122711');
    assert.equal(payload.albumMbid, '6e335887-60ba-38f0-95af-fae7774336bf');
    assert.equal(payload.mbid, '11111111-1111-1111-1111-111111111111');
  });
});
