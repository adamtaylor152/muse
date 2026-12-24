// Playing on another screen from the web player. AirPlay is Safari's own: the page only asks for its device list.
// Chromecast needs Google's Cast sender, a script Google hosts and does not publish for bundling; it is loaded when
// the person opens the cast menu and not before (docs/INTEGRATIONS.md).
import type { CapabilityProfile } from './player-profile.ts';

/** What the server gives a cast device to fetch: POST /api/video/cast. */
export type CastLink = { url: string; contentType: string; expiresAt: string };

/** What an Apple TV or a Chromecast plays whatever its model: H.264 up to 1080p with stereo AAC, in MP4 or HLS. */
export const RECEIVER_PROFILE: CapabilityProfile = {
  containers: ['mp4'],
  video: [{ codec: 'h264', maxWidth: 1920, maxHeight: 1080, maxBitDepth: 8 }],
  audio: [{ codec: 'aac', maxChannels: 2 }, { codec: 'mp3', maxChannels: 2 }],
};

type AirPlayVideo = HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void; webkitCurrentPlaybackTargetIsWireless?: boolean };
export const airplay = {
  /** Safari, on a Mac, an iPhone or an iPad. */
  offered: () => 'WebKitPlaybackTargetAvailabilityEvent' in window,
  /** Safari's own list of Apple TVs and speakers. It only opens from a click. */
  pick: (v: HTMLVideoElement | null) => { try { (v as AirPlayVideo | null)?.webkitShowPlaybackTargetPicker?.(); } catch { /* not from a click: the button in the menu is */ } },
  wireless: (v: HTMLVideoElement) => Boolean((v as AirPlayVideo).webkitCurrentPlaybackTargetIsWireless),
  CHANGED: 'webkitcurrentplaybacktargetiswirelesschanged',
};

export const CAST_SCRIPT = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
/** Chrome and the browsers built on it carry the Cast sender. It works only on a page opened over HTTPS or on localhost. */
export const chromecastOffered = () => 'chrome' in window && !airplay.offered();

let loading: Promise<boolean> | undefined;
/** Loads Google's Cast sender once. False when it did not load or this browser cannot cast. */
export function loadCastSender(): Promise<boolean> {
  return (loading ??= new Promise<boolean>((done) => {
    (window as unknown as { __onGCastApiAvailable?: (ok: boolean) => void }).__onGCastApiAvailable = (ok) => done(ok);
    const s = document.createElement('script');
    s.src = CAST_SCRIPT;
    s.onerror = () => { loading = undefined; done(false); };
    document.head.append(s);
  }));
}

/** The film as it plays on the cast device: where it is, and the few things the player's own controls do to it. */
export type Remote = { device: string; time: () => number; paused: () => boolean; toggle: () => void; seek: (sec: number) => void; stop: () => void };

/**
 * Chromecast: asks Chrome which device (its own list, so call this from a click), plays the link there from
 * `startSec`, and says when the place changes and when it ends. Rejects with 'cancel' when the list is closed.
 * ponytail: Google's default media receiver, so no subtitles and no queue on the device; a receiver of Muse's own
 * (MUSE-186) needs an app registered with Google.
 */
export async function castTo(link: () => Promise<CastLink>, startSec: number, title: string, on: { change: () => void; ended: () => void }): Promise<Remote> {
  /* eslint-disable @typescript-eslint/no-explicit-any -- Google's sender has no types here */
  const { cast, chrome } = window as any;
  const context = cast.framework.CastContext.getInstance();
  context.setOptions({ receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID, autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED });
  const refused = await context.requestSession();
  if (refused) throw refused;
  const session = context.getCurrentSession();
  try {
    const { url, contentType } = await link();
    const media = new chrome.cast.media.MediaInfo(url, contentType);
    media.metadata = new chrome.cast.media.GenericMediaMetadata();
    media.metadata.title = title;
    if (contentType.includes('mpegurl')) {
      // Muse's converted streams are fragmented MP4, picture and sound together.
      media.hlsSegmentFormat = chrome.cast.media.HlsSegmentFormat.FMP4;
      media.hlsVideoSegmentFormat = chrome.cast.media.HlsVideoSegmentFormat.FMP4;
    }
    const request = new chrome.cast.media.LoadRequest(media);
    request.currentTime = startSec;
    request.autoplay = true;
    const failed = await session.loadMedia(request);
    if (failed) throw new Error('The Chromecast could not play this.');
  } catch (e) {
    context.endCurrentSession(true);
    throw e;
  }
  const player = new cast.framework.RemotePlayer();
  const controller = new cast.framework.RemotePlayerController(player);
  const event = cast.framework.RemotePlayerEventType;
  controller.addEventListener(event.CURRENT_TIME_CHANGED, on.change);
  controller.addEventListener(event.IS_PAUSED_CHANGED, on.change);
  controller.addEventListener(event.IS_CONNECTED_CHANGED, () => { if (!player.isConnected) on.ended(); });
  // The device has nothing playing any more: the film ended, or it could not go on. Either way the cast is over.
  controller.addEventListener(event.PLAYER_STATE_CHANGED, () => { if (player.playerState === 'IDLE') context.endCurrentSession(true); });
  return {
    device: String(session.getCastDevice()?.friendlyName ?? 'Chromecast'),
    time: () => Number(player.currentTime) || 0,
    paused: () => Boolean(player.isPaused),
    toggle: () => controller.playOrPause(),
    seek: (sec) => { player.currentTime = sec; controller.seek(); },
    stop: () => context.endCurrentSession(true),
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */
}
