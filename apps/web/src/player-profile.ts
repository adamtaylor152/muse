// What this browser can play, in the capability profile every Muse client sends with a playback decision request.
// Asked of the browser itself (canPlayType), never guessed from its name, with one exception noted below.

export type CapabilityProfile = {
  containers: string[];
  video: { codec: string; maxWidth?: number; maxHeight?: number; maxBitDepth?: number; hdr?: string[] }[];
  audio: { codec: string; maxChannels?: number }[];
  audioTrackSwitching?: boolean;
};

let cached: CapabilityProfile | undefined;

export function browserProfile(): CapabilityProfile {
  if (cached) return cached;
  const v = document.createElement('video');
  const can = (type: string) => v.canPlayType(type) !== '';
  // First type that plays wins: [codec name, 8-bit type, 10-bit type].
  const video: CapabilityProfile['video'] = [];
  const add = (codec: string, sdr: string, deep?: string, dolbyVision?: string) => {
    if (!can(sdr)) return;
    const ten = deep ? can(deep) : false;
    // A browser that decodes 10-bit HDR10 or HLG shows it, tone-mapped when the screen is not an HDR one.
    video.push({ codec, maxBitDepth: ten ? 10 : 8, ...(ten ? { hdr: ['hdr10', 'hlg', ...(dolbyVision && can(dolbyVision) ? ['dv'] : [])] } : {}) });
  };
  add('h264', 'video/mp4; codecs="avc1.640028"', 'video/mp4; codecs="avc1.6E0028"');
  add('hevc', 'video/mp4; codecs="hvc1.1.6.L120.90"', 'video/mp4; codecs="hvc1.2.4.L120.90"', 'video/mp4; codecs="dvh1.05.06"');
  add('av1', 'video/mp4; codecs="av01.0.08M.08"', 'video/mp4; codecs="av01.0.08M.10"');
  add('vp9', 'video/webm; codecs="vp09.00.40.08"', 'video/webm; codecs="vp09.02.40.10"');
  add('vp8', 'video/webm; codecs="vp8"');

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

  cached = { containers, video, audio, audioTrackSwitching: 'audioTracks' in v };
  return cached;
}
