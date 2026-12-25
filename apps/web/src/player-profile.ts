// What this browser can play, in the capability profile every Muse client sends with a playback decision request.
// Asked of the browser itself (canPlayType), never guessed from its name, with one exception noted below.

export type CapabilityProfile = {
  containers: string[];
  video: { codec: string; maxWidth?: number; maxHeight?: number; maxBitDepth?: number; hdr?: string[] }[];
  audio: { codec: string; maxChannels?: number }[];
  audioTrackSwitching?: boolean;
  /** Asking again about a file that was said to play and did not: repackage it ('file'), then convert it ('streams'). */
  refused?: 'file' | 'streams';
};

let cached: Promise<CapabilityProfile> | undefined;
export const browserProfile = () => (cached ??= readProfile());

async function readProfile(): Promise<CapabilityProfile> {
  const v = document.createElement('video');
  const can = (type: string) => v.canPlayType(type) !== '';
  /** HDR, by its transfer curve ('pq' is HDR10's). A browser that cannot be asked, or does not know the question, is taken at its word on 10-bit. */
  const shows = async (contentType: string, transferFunction: 'pq' | 'hlg') => {
    try {
      const video = { contentType, width: 1920, height: 1080, bitrate: 10_000_000, framerate: 24, transferFunction };
      return (await navigator.mediaCapabilities.decodingInfo({ type: 'file', video })).supported;
    } catch { return true; }
  };
  const video: CapabilityProfile['video'] = [];
  // For each codec: an 8-bit picture at 1080p, the same at 4K (by codec level), then 10-bit at both, and Dolby Vision.
  const add = async (codec: string, sdr: string, sdr4k: string, deep?: string, deep4k?: string, dolbyVision?: string, curves = { pq: deep, hlg: deep }) => {
    if (!can(sdr)) return;
    const size = (type: string) => (can(type) ? {} : { maxWidth: 1920, maxHeight: 1088 });
    video.push({ codec, maxBitDepth: 8, ...size(sdr4k) });
    if (!deep || !deep4k || !can(deep)) return;
    // A browser that decodes 10-bit HDR10 or HLG shows it, tone-mapped when the screen is not an HDR one.
    const [pq, hlg] = await Promise.all([shows(curves.pq!, 'pq'), shows(curves.hlg!, 'hlg')]);
    video.push({ codec, maxBitDepth: 10, ...size(deep4k), hdr: [...(pq ? ['hdr10'] : []), ...(hlg ? ['hlg'] : []), ...(dolbyVision && can(dolbyVision) ? ['dv'] : [])] });
  };
  await add('h264', 'video/mp4; codecs="avc1.640028"', 'video/mp4; codecs="avc1.640033"', 'video/mp4; codecs="avc1.6E0028"', 'video/mp4; codecs="avc1.6E0033"');
  await add('hevc', 'video/mp4; codecs="hvc1.1.6.L120.90"', 'video/mp4; codecs="hvc1.1.6.L150.90"', 'video/mp4; codecs="hvc1.2.4.L120.90"', 'video/mp4; codecs="hvc1.2.4.L150.90"', 'video/mp4; codecs="dvh1.05.06"');
  await add('av1', 'video/mp4; codecs="av01.0.08M.08"', 'video/mp4; codecs="av01.0.12M.08"', 'video/mp4; codecs="av01.0.08M.10"', 'video/mp4; codecs="av01.0.12M.10"');
  // (VP9's short name says ordinary colour, which contradicts the question about HDR: the long one names the curve.)
  await add('vp9', 'video/webm; codecs="vp09.00.40.08"', 'video/webm; codecs="vp09.00.50.08"', 'video/webm; codecs="vp09.02.40.10"', 'video/webm; codecs="vp09.02.50.10"', undefined,
    { pq: 'video/webm; codecs="vp09.02.40.10.01.09.16.09.00"', hlg: 'video/webm; codecs="vp09.02.40.10.01.09.18.09.00"' });
  await add('vp8', 'video/webm; codecs="vp8"', 'video/webm; codecs="vp8"');

  // No channel limit: a browser that decodes a codec decodes its 5.1 and mixes it down for the speakers there are.
  const audio: CapabilityProfile['audio'] = [];
  const sound = (codec: string, ...types: string[]) => { if (types.some(can)) audio.push({ codec }); };
  sound('aac', 'audio/mp4; codecs="mp4a.40.2"');
  sound('mp3', 'audio/mpeg');
  sound('opus', 'audio/webm; codecs="opus"', 'audio/mp4; codecs="opus"');
  sound('vorbis', 'audio/webm; codecs="vorbis"');
  sound('flac', 'audio/flac', 'audio/mp4; codecs="flac"');
  sound('ac3', 'audio/mp4; codecs="ac-3"');
  sound('eac3', 'audio/mp4; codecs="ec-3"');

  const containers: string[] = [];
  if (can('video/mp4')) containers.push('mp4', 'mov');
  if (can('video/webm')) containers.push('webm');
  // Chromium opens Matroska files but answers "no" when asked, so it is the one thing taken from the browser's name.
  // (From the old name string: the newer brand list is missing on a plain http address, which is how many reach Muse at home.)
  const chromium = /\bChrom(e|ium)\//.test(navigator.userAgent);
  if (can('video/x-matroska') || chromium) containers.push('mkv');

  return { containers, video, audio, audioTrackSwitching: 'audioTracks' in v };
}
