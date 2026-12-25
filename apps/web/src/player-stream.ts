// Playing a stream Muse converts while it plays (HLS, from /api/video/transcodes). hls.js is loaded only here, so a
// file that direct plays never downloads it.

import { airplay } from './player-cast.ts';

/**
 * Whether this is Safari, which plays an HLS stream given to a <video> as its source. Known by AirPlay, which only
 * Safari has: Chromium has begun to say it plays HLS too, and cannot be told from its brand list on a plain http address.
 */
export const playsHlsItself = () => airplay.offered() && document.createElement('video').canPlayType('application/vnd.apple.mpegurl') !== '';

/** How long a stream the browser plays itself may go with nothing arriving. The server holds a request for a piece not made yet for up to 60 seconds, so this is longer. */
const STALLED_MS = 70_000;

/** `media`: it arrived, and the browser could not play it. */
export type StreamError = { status?: number; media?: boolean; message: string };

/**
 * Plays `url` in `video`, starting at `startSec`. `onError` is told of errors playback cannot get past; `onSpeed` of
 * the connection's measured speed (kbps) after each piece, where the browser lets it be measured. Resolves to a
 * function that lets go of the stream. `wanted` is asked once hls.js has arrived: a stream nobody wants any more
 * (the viewer picked something else meanwhile) never touches the video.
 */
export async function playHls(video: HTMLVideoElement, url: string, startSec: number, wanted: () => boolean, onError: (e: StreamError) => void, onSpeed?: (kbps: number) => void): Promise<() => void> {
  // Safari plays HLS itself, on a Mac as on an iPhone, and reports its own errors: hls.js is not fetched there at all.
  const itself = () => {
    const seek = () => { if (startSec > 0 && Math.abs(video.currentTime - startSec) > 1) video.currentTime = startSec; };
    video.addEventListener('loadedmetadata', seek, { once: true });
    video.src = startSec > 0 ? `${url}#t=${startSec}` : url; // so it asks for the piece it starts at, not the first one
    // Safari asks again for a piece that fails for as long as it likes and reports nothing. A stream that is meant to
    // be playing, has nothing to play and has had nothing arrive for this long is reported as hls.js would report it.
    let mark = '', since = Date.now(), had = false;
    const watch = setInterval(() => {
      const b = video.buffered;
      had ||= b.length > 0;
      const now = `${video.currentTime} ${b.length ? b.end(b.length - 1) : 0}`;
      if (now !== mark || video.paused || video.ended || video.readyState >= 3) { mark = now; since = Date.now(); return; }
      if (Date.now() - since < STALLED_MS) return;
      since = Date.now();
      // Nothing ever loaded, yet Muse has the beginning of it to give (which it has once a piece is made): Safari was
      // sent it and cannot play it.
      const there = had ? Promise.resolve(false) : fetch(new URL('init.mp4', url)).then((r) => r.ok, () => false);
      void there.then((media) => onError(media ? { media, message: 'The browser could not play the stream.' } : { message: 'The stream stopped arriving.' }));
    }, 1000);
    return () => { clearInterval(watch); video.removeEventListener('loadedmetadata', seek); video.removeAttribute('src'); video.load(); };
  };
  if (playsHlsItself()) return itself();
  const { default: Hls } = await import('hls.js');
  if (!wanted()) return () => {};
  if (!Hls.isSupported()) return itself();
  // A piece that is not made yet is made on request, and the request waits for it: give it longer than a file would need.
  const patient = { maxTimeToFirstByteMs: 65_000, maxLoadTimeMs: 120_000, timeoutRetry: { maxNumRetry: 1, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 2, retryDelayMs: 1000, maxRetryDelayMs: 4000 } };
  const hls = new Hls({ startPosition: startSec, maxBufferLength: 30, backBufferLength: 30, fragLoadPolicy: { default: patient } });
  let recovered = false;
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal) return;
    // A decoding hiccup is worth one fresh start of the decoder before giving up.
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) {
      recovered = true;
      const playing = !video.paused;
      hls.recoverMediaError();
      if (playing) void video.play().catch(() => undefined);
      return;
    }
    onError({ status: data.response?.code, media: data.type === Hls.ErrorTypes.MEDIA_ERROR, message: data.error?.message || data.details });
  });
  // The first pieces include the wait for the converter to start, so the speed is believed from the third on.
  let pieces = 0;
  if (onSpeed) hls.on(Hls.Events.FRAG_LOADED, () => { if (++pieces >= 3 && Number.isFinite(hls.bandwidthEstimate)) onSpeed(Math.round(hls.bandwidthEstimate / 1000)); });
  hls.loadSource(url);
  hls.attachMedia(video);
  return () => hls.destroy();
}
