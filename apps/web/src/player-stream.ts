// Playing a stream Muse converts while it plays (HLS, from /api/video/transcodes). hls.js is loaded only here, so a
// file that direct plays never downloads it.

export type StreamError = { status?: number; message: string };

/**
 * Plays `url` in `video`, starting at `startSec`. `onError` is told of errors playback cannot get past; `onSpeed` of
 * the connection's measured speed (kbps) after each piece, where the browser lets it be measured. Resolves to a
 * function that lets go of the stream. `wanted` is asked once hls.js has arrived: a stream nobody wants any more
 * (the viewer picked something else meanwhile) never touches the video.
 */
export async function playHls(video: HTMLVideoElement, url: string, startSec: number, wanted: () => boolean, onError: (e: StreamError) => void, onSpeed?: (kbps: number) => void): Promise<() => void> {
  const { default: Hls } = await import('hls.js');
  if (!wanted()) return () => {};
  if (!Hls.isSupported()) {
    // No Media Source Extensions (an older iPhone): the browser plays HLS itself, and reports its own errors.
    const seek = () => { if (startSec > 0) video.currentTime = startSec; };
    video.addEventListener('loadedmetadata', seek, { once: true });
    video.src = url;
    return () => { video.removeEventListener('loadedmetadata', seek); video.removeAttribute('src'); video.load(); };
  }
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
    onError({ status: data.response?.code, message: data.error?.message || data.details });
  });
  // The first pieces include the wait for the converter to start, so the speed is believed from the third on.
  let pieces = 0;
  if (onSpeed) hls.on(Hls.Events.FRAG_LOADED, () => { if (++pieces >= 3 && Number.isFinite(hls.bandwidthEstimate)) onSpeed(Math.round(hls.bandwidthEstimate / 1000)); });
  hls.loadSource(url);
  hls.attachMedia(video);
  return () => hls.destroy();
}
