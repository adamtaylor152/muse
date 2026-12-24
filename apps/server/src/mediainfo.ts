// Optional ffprobe media inspection: extracts real video/audio/subtitle facts from media files on disk,
// falling back gracefully to filename parsing whenever ffprobe is unavailable or disabled.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AudioCodec, Hdr, Release, Resolution, VideoCodec } from '@muse/parser';
import { resolveBin } from './bins.ts';

const execFileAsync = promisify(execFile);

export type MediaInfo = {
  width?: number;
  height?: number;
  resolution?: Resolution;
  videoCodec?: VideoCodec;
  hdr?: Hdr[];
  audioCodecs?: AudioCodec[];
  audioChannels?: string;
  atmos?: boolean;
  bitrateKbps?: number;
  durationSec?: number;
  subtitleLanguages?: string[];
  textSubtitleLanguages?: string[];
  embeddedSubCodecs?: string[];
  hasImageSubtitles?: boolean;
  hasTextSubtitles?: boolean;
  audioBitDepth?: number;
  audioSampleRateKhz?: number;
  musicFormat?: string;
  probedAt: string;
};

export type FfprobeStream = {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  profile?: string;
  level?: number;
  pix_fmt?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  disposition?: Record<string, number>;
  width?: number;
  height?: number;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string;
  bits_per_raw_sample?: string;
  bits_per_sample?: number;
  bit_rate?: string;
  color_transfer?: string;
  color_primaries?: string;
  side_data_list?: { side_data_type?: string; dv_profile?: number }[];
  tags?: Record<string, string>;
};

export type FfprobeOutput = {
  streams?: FfprobeStream[];
  format?: { duration?: string; bit_rate?: string; size?: string; format_name?: string };
  chapters?: { start_time?: string; end_time?: string; tags?: { title?: string } }[];
};

export type ProbeRunner = (filePath: string) => Promise<FfprobeOutput | null>;

let cachedAvailable: boolean | null = null;

/** Checks once whether `ffprobe` is installed on PATH or bundled (or disabled via MUSE_FFPROBE=off). */
export async function ffprobeAvailable(): Promise<boolean> {
  if (process.env.MUSE_FFPROBE === 'off') return false;
  if (cachedAvailable !== null) return cachedAvailable;
  try {
    await execFileAsync(resolveBin('ffprobe'), ['-version'], { timeout: 3000 });
    cachedAvailable = true;
  } catch {
    cachedAvailable = false;
  }
  return cachedAvailable;
}

export function resetFfprobeCache() {
  cachedAvailable = null;
}

const defaultRunner: ProbeRunner = async (filePath) => {
  if (!(await ffprobeAvailable())) return null;
  try {
    const { stdout } = await execFileAsync(
      resolveBin('ffprobe'),
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', '-protocol_whitelist', 'file', filePath],
      { timeout: 8000, maxBuffer: 2 * 1024 * 1024 },
    );
    return JSON.parse(stdout) as FfprobeOutput;
  } catch {
    return null;
  }
};

function resolutionFromDims(width?: number, height?: number): Resolution | undefined {
  const w = width ?? 0;
  const h = height ?? 0;
  if (w >= 3400 || h >= 1900) return '2160p';
  if (w >= 1800 || h >= 960) return '1080p';
  if (w >= 1150 || h >= 640) return '720p';
  if (h >= 520) return '576p';
  if (w > 0 || h > 0) return '480p';
  return undefined;
}

function mapVideoCodec(name?: string): VideoCodec | undefined {
  const n = (name ?? '').toLowerCase();
  if (n === 'hevc' || n === 'h265') return 'h265';
  if (n === 'h264' || n === 'avc') return 'h264';
  if (n === 'av1') return 'av1';
  if (n === 'vc1') return 'vc1';
  if (n === 'mpeg2video') return 'mpeg2';
  if (n === 'mpeg4' || n === 'xvid') return 'xvid';
  return undefined;
}

function mapAudioCodec(s: FfprobeStream): { codec?: AudioCodec; atmos?: boolean; musicFormat?: string } {
  const n = (s.codec_name ?? '').toLowerCase();
  const prof = (s.profile ?? '').toLowerCase();
  const atmos = prof.includes('atmos') || prof.includes('joc');
  if (n === 'truehd') return { codec: 'truehd', atmos };
  if (n === 'dts') {
    if (prof.includes('dts:x') || prof.includes('dts-x')) return { codec: 'dts-x', atmos: true };
    if (prof.includes('ma')) return { codec: 'dts-hd-ma' };
    if (prof.includes('hra') || prof.includes('hd')) return { codec: 'dts-hd' };
    return { codec: 'dts' };
  }
  if (n === 'eac3') return { codec: 'ddp', atmos };
  if (n === 'ac3') return { codec: 'dd' };
  if (n === 'aac') return { codec: 'aac', musicFormat: 'aac' };
  if (n === 'flac') {
    const depth = Number(s.bits_per_raw_sample || s.bits_per_sample || 0);
    return { codec: 'flac', musicFormat: depth >= 24 ? 'flac-24bit' : 'flac' };
  }
  if (n === 'alac') return { codec: 'flac', musicFormat: 'alac' };
  if (n === 'opus') return { codec: 'opus', musicFormat: 'opus' };
  if (n === 'vorbis') return { musicFormat: 'ogg' };
  if (n === 'mp3') {
    const kbps = Math.round(Number(s.bit_rate ?? 0) / 1000);
    const fmt = kbps >= 300 ? 'mp3-320' : kbps >= 240 ? 'mp3-256' : kbps >= 180 ? 'mp3-192' : kbps > 0 ? 'mp3-128' : 'mp3';
    return { codec: 'mp3', musicFormat: fmt };
  }
  if (n.startsWith('pcm_')) return { codec: 'pcm', musicFormat: 'wav' };
  return {};
}

function formatChannels(channels?: number, layout?: string): string | undefined {
  if (layout) {
    const m = layout.match(/(\d\.\d)/);
    if (m) return m[1];
  }
  if (!channels) return undefined;
  if (channels >= 8) return '7.1';
  if (channels >= 6) return '5.1';
  if (channels === 2) return '2.0';
  if (channels === 1) return '1.0';
  return `${channels}ch`;
}

const IMAGE_SUB_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub', 'pgssub', 'vobsub']);
const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'utf8']);
const SDR_TRANSFERS = new Set([
  'bt709', 'smpte170m', 'smpte240m', 'bt470m', 'bt470bg',
  'gamma22', 'gamma28', 'iec61966-2-1', 'iec61966-2-4', 'bt1361e', 'bt2020-10', 'bt2020-12', 'linear',
]);

/** HDR formats of a video stream; [] when it is known to be SDR, undefined when the file does not say. */
export function videoHdr(video: FfprobeStream): Hdr[] | undefined {
  const transfer = (video.color_transfer ?? '').toLowerCase();
  const hdr: Hdr[] = [];
  const sideTypes = (video.side_data_list ?? []).map((sd) => (sd.side_data_type ?? '').toLowerCase());
  if (sideTypes.some((t) => t.includes('dovi') || t.includes('dolby vision'))) hdr.push('dv');
  if (sideTypes.some((t) => t.includes('hdr10+') || t.includes('dynamic hdr plus'))) hdr.push('hdr10plus');
  if (transfer === 'smpte2084' && !hdr.includes('hdr10plus')) hdr.push('hdr10');
  if (transfer === 'arib-std-b67') hdr.push('hlg');
  if (hdr.length) return [...new Set(hdr)];
  return transfer && SDR_TRANSFERS.has(transfer) ? [] : undefined;
}

/**
 * Cover art and thumbnails travel as video streams; they are not something to play. A still-image codec only counts
 * as a picture next to real video: a camera clip whose only video stream is MJPEG is a film.
 */
export function isPictureStream(s: FfprobeStream, all: FfprobeStream[]): boolean {
  if (s.codec_type !== 'video') return false;
  if (s.disposition?.attached_pic) return true;
  const still = (x: FfprobeStream) => x.codec_name === 'mjpeg' || x.codec_name === 'png';
  return still(s) && all.some((x) => x.codec_type === 'video' && !x.disposition?.attached_pic && !still(x));
}
export const isTextSubtitle = (codec?: string) => TEXT_SUB_CODECS.has((codec ?? '').toLowerCase());
/** Subtitles that are pictures (PGS, VobSub, DVB): a player cannot lay them over the video as text, so they are drawn into it. */
export const isImageSubtitle = (codec?: string | null) => IMAGE_SUB_CODECS.has((codec ?? '').toLowerCase());
export const isAtmos = (s: FfprobeStream) => /atmos|joc/i.test(s.profile ?? '');

/** Converts raw ffprobe JSON into structured MediaInfo facts. */
export function parseFfprobeOutput(data: FfprobeOutput): MediaInfo {
  const streams = data.streams ?? [];
  const info: MediaInfo = { probedAt: new Date().toISOString() };

  const video = streams.find((s) => s.codec_type === 'video' && (s.codec_name ?? '') !== 'mjpeg' && (s.codec_name ?? '') !== 'png');
  if (video) {
    if (video.width) info.width = video.width;
    if (video.height) info.height = video.height;
    info.resolution = resolutionFromDims(video.width, video.height);
    info.videoCodec = mapVideoCodec(video.codec_name);

    const hdr = videoHdr(video);
    if (hdr) info.hdr = hdr;
  }

  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  if (audioStreams.length) {
    const codecs = new Set<AudioCodec>();
    let atmos = false;
    let bestChannels: string | undefined;
    let maxCh = 0;
    for (const a of audioStreams) {
      const mapped = mapAudioCodec(a);
      if (mapped.codec) codecs.add(mapped.codec);
      if (mapped.atmos) atmos = true;
      if (!info.musicFormat && mapped.musicFormat) info.musicFormat = mapped.musicFormat;
      if ((a.channels ?? 0) > maxCh) {
        maxCh = a.channels ?? 0;
        bestChannels = formatChannels(a.channels, a.channel_layout);
      }
      const depth = Number(a.bits_per_raw_sample || a.bits_per_sample || 0);
      if (depth > 0 && (!info.audioBitDepth || depth > info.audioBitDepth)) info.audioBitDepth = depth;
      const rate = Number(a.sample_rate || 0);
      if (rate > 0 && (!info.audioSampleRateKhz || rate / 1000 > info.audioSampleRateKhz)) {
        info.audioSampleRateKhz = Math.round((rate / 100) ) / 10;
      }
    }
    if (codecs.size) info.audioCodecs = [...codecs];
    if (bestChannels) info.audioChannels = bestChannels;
    if (atmos) info.atmos = true;
  }

  const subStreams = streams.filter((s) => s.codec_type === 'subtitle');
  if (subStreams.length) {
    const langs = new Set<string>();
    const textLangs = new Set<string>();
    const codecs = new Set<string>();
    let hasImage = false;
    let hasText = false;
    for (const s of subStreams) {
      const lang = (s.tags?.language ?? s.tags?.LANGUAGE ?? '').trim().toLowerCase();
      if (lang && lang !== 'und') langs.add(lang);
      const c = (s.codec_name ?? '').toLowerCase();
      if (c) {
        codecs.add(c);
        if (IMAGE_SUB_CODECS.has(c)) hasImage = true;
        if (TEXT_SUB_CODECS.has(c)) {
          hasText = true;
          if (lang && lang !== 'und') textLangs.add(lang);
        }
      }
    }
    if (langs.size) info.subtitleLanguages = [...langs];
    if (textLangs.size) info.textSubtitleLanguages = [...textLangs];
    if (codecs.size) info.embeddedSubCodecs = [...codecs];
    if (hasImage) info.hasImageSubtitles = true;
    if (hasText) info.hasTextSubtitles = true;
  }

  const dur = Number(data.format?.duration ?? 0);
  if (Number.isFinite(dur) && dur > 0) info.durationSec = Math.round(dur);
  const br = Number(data.format?.bit_rate ?? 0);
  if (Number.isFinite(br) && br > 0) info.bitrateKbps = Math.round(br / 1000);

  return info;
}

/** Runs ffprobe on a file and returns parsed MediaInfo, or null if unavailable/unreadable. */
export async function probeFile(filePath: string, runner: ProbeRunner = defaultRunner): Promise<MediaInfo | null> {
  const raw = await probeRaw(filePath, runner);
  return raw && parseFfprobeOutput(raw);
}

/** Runs ffprobe on a file and returns its raw output (for callers that also need every stream), or null. */
export async function probeRaw(filePath: string, runner: ProbeRunner = defaultRunner): Promise<FfprobeOutput | null> {
  const raw = await runner(filePath);
  if (!raw?.streams?.length && !raw?.format) return null;
  return raw;
}

/** Returns only the probed media fields suitable for atomic JSONB merges (`facts || patch`). */
export function mediaInfoPatch(info: MediaInfo): Partial<Release> & { mediaInfo: MediaInfo } {
  return {
    ...(info.resolution ? { resolution: info.resolution } : {}),
    ...(info.videoCodec ? { videoCodec: info.videoCodec } : {}),
    ...(info.hdr !== undefined ? { hdr: info.hdr } : {}),
    ...(info.audioCodecs?.length ? { audioCodecs: info.audioCodecs } : {}),
    ...(info.atmos ? { atmos: true } : {}),
    mediaInfo: info,
  };
}

/** Merges real ffprobe MediaInfo onto filename-parsed facts without losing release-name provenance (source, group, etc.). */
export function mergeMediaInfo<T extends Partial<Release> & Record<string, unknown>>(facts: T, info: MediaInfo | null): T & Partial<Release> & { mediaInfo?: MediaInfo } {
  if (!info) return facts;
  return {
    ...facts,
    ...mediaInfoPatch(info),
  };
}
