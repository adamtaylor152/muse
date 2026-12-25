// What a video file carries, in a few words: picture size and formats, sound and subtitle languages.
type Stream = { kind: 'video' | 'audio' | 'subtitle'; codec: string | null; width: number | null; height: number | null; hdr: string[] | null; channels: number | null; language: string | null; isDefault: boolean };
export type FileStreams = { fileId: string; unitIds: string[]; size: number | null; durationMs?: number | null; extra?: string | null; name?: string | null; streams: Stream[] };

const names = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(undefined, { type: 'language' }) : undefined;
const language = (code: string | null) => {
  if (!code || code === 'und') return 'Unknown language';
  try { return names?.of(code) ?? code; } catch { return code; }
};
const CODEC: Record<string, string> = {
  h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', mpeg2video: 'MPEG-2', mpeg4: 'MPEG-4', vc1: 'VC-1',
  aac: 'AAC', ac3: 'Dolby Digital', eac3: 'Dolby Digital Plus', truehd: 'Dolby TrueHD', dts: 'DTS', flac: 'FLAC', opus: 'Opus', mp3: 'MP3',
};
const HDR: Record<string, string> = { dv: 'Dolby Vision', hdr10plus: 'HDR10+', hdr10: 'HDR10', hlg: 'HLG' };
const channels = (n: number | null) => (n == null ? '' : n === 1 ? 'mono' : n === 2 ? 'stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n} channels`);
const codec = (c: string | null) => (c ? CODEC[c] ?? c.toUpperCase() : '');
/** A position in a title: 1:04 or 1:02:09. */
export const clock = (ms: number) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`;
};
const unique = (list: string[]) => [...new Set(list)];

/** The languages a file carries, each once: what an episode row says under its title. */
export function tracksText(streams: Stream[]) {
  const of = (kind: Stream['kind']) => unique(streams.filter((s) => s.kind === kind).map((s) => language(s.language)));
  const audio = of('audio'), subs = of('subtitle');
  return [audio.length ? `Audio: ${audio.join(', ')}` : '', subs.length ? `Subtitles: ${subs.join(', ')}` : ''].filter(Boolean).join('. ');
}
/** The usual name for a picture size. A wide film is 1920 across and only 800 high, and is still called 1080p. */
const lines = (v: Stream) => {
  const w = v.width ?? 0;
  return w >= 3800 ? '2160p' : w >= 2500 ? '1440p' : w >= 1900 ? '1080p' : w >= 1260 ? '720p' : v.height ? `${v.height}p` : '';
};
/** The file that stands for an episode: the largest. */
export const playedFile = (files: FileStreams[] | undefined, unitId: string) =>
  files?.filter((f) => f.unitIds.includes(unitId)).sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];

/** One file in a few words: 2160p HEVC, Dolby Vision, Dolby TrueHD 7.1. */
export function versionText(streams: Stream[]) {
  const v = streams.find((s) => s.kind === 'video');
  const a = streams.find((s) => s.kind === 'audio' && s.isDefault) ?? streams.find((s) => s.kind === 'audio');
  return [
    v && [lines(v), codec(v.codec)].filter(Boolean).join(' '),
    v?.hdr?.length ? HDR[v.hdr[0]!] ?? v.hdr[0] : '',
    a && [codec(a.codec), channels(a.channels)].filter(Boolean).join(' '),
  ].filter(Boolean).join(', ');
}

