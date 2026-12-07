// Minimal music format facts from release names ("[FLAC 24bit 96kHz]", "MP3 V0", "320kbps").
// The video parser does not know bit depth or MP3 bitrates, so this fills that gap.

export type MusicFormat =
  | 'flac-24bit' | 'flac' | 'alac' | 'wav'
  | 'mp3-320' | 'mp3-v0' | 'mp3-256' | 'mp3-v2' | 'mp3-192' | 'mp3-128' | 'mp3'
  | 'aac' | 'opus' | 'ogg';

export type MusicFacts = {
  /** Most specific first, e.g. ['flac-24bit', 'flac'] or ['mp3-320', 'mp3']. */
  formats: MusicFormat[];
  lossless: boolean;
  bitDepth?: number;
  sampleRateKhz?: number;
  bitrateKbps?: number;
};

const tok = (src: string) => new RegExp(`(?<![a-z0-9])(?:${src})(?![a-z0-9])`, 'i');

export function parseMusic(name: string): MusicFacts {
  const has = (src: string) => tok(src).test(name);
  const formats: MusicFormat[] = [];
  const out: MusicFacts = { formats, lossless: false };

  const depth = name.match(tok('(16|24)[ -]?bit')) ?? name.match(tok('(16|24)[ -/](?:44\\.1|48|88\\.2|96|176\\.4|192)(?:khz)?'));
  if (depth) out.bitDepth = Number(depth[1]);
  else if (has('hi-?res')) out.bitDepth = 24;
  const rate = name.match(tok('(44\\.1|48|88\\.2|96|176\\.4|192)[ ]?khz')) ?? name.match(tok('(?:16|24)[ -/](44\\.1|48|88\\.2|96|176\\.4|192)'));
  if (rate) out.sampleRateKhz = Number(rate[1]);

  if (has('flac')) {
    if (out.bitDepth === 24) formats.push('flac-24bit');
    formats.push('flac');
  }
  if (has('alac')) formats.push('alac');
  if (has('wav')) formats.push('wav');
  out.lossless = formats.length > 0;

  const kbps = name.match(tok('(320|256|192|128)[ ]?(?:kbps|kbit|k)'));
  const mp3 = has('mp3');
  if (mp3 || kbps || has('v0|v2')) {
    const bare = mp3 ? name.match(tok('(320|256|192|128)')) : null;
    const bitrate = kbps?.[1] ?? bare?.[1];
    if (has('v0')) formats.push('mp3-v0');
    else if (has('v2')) formats.push('mp3-v2');
    else if (bitrate && (mp3 || !has('aac|m4a|opus|ogg|vorbis'))) formats.push(`mp3-${bitrate}` as MusicFormat);
    if (bitrate) out.bitrateKbps = Number(bitrate);
    if (mp3 || formats.some((f) => f.startsWith('mp3-'))) formats.push('mp3');
  }
  if (has('aac') || (has('m4a') && !formats.includes('alac'))) formats.push('aac');
  if (has('opus')) formats.push('opus');
  if (has('ogg|vorbis')) formats.push('ogg');
  return out;
}
