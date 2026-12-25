// The playback decision: can this client play this file as it is (direct play), or does something have to be changed
// first? One capability profile format for every Muse client (web, mobile, TV); the server compares it with the file's
// stream rows. Pure: no database, no ffmpeg.
import { isImageSubtitle } from './mediainfo.ts';
import type { FileStream } from './streams.ts';

/** What a client can play. Codec and container names are ffmpeg's (h264, hevc, av1, aac, eac3, mkv, mp4, …). */
export type CapabilityProfile = {
  /** Containers the client can open, by file extension: mp4, mkv, webm, mov, … */
  containers: string[];
  /** `hdr`: the HDR formats it can show, as Muse names them: hdr10, hdr10plus, hlg, dv. No `maxBitDepth` means 8-bit. */
  video: { codec: string; maxWidth?: number; maxHeight?: number; maxBitDepth?: number; hdr?: string[] }[];
  audio: { codec: string; maxChannels?: number }[];
  /** True when the client can switch between a file's audio tracks itself. Without it only the first track plays. */
  audioTrackSwitching?: boolean;
  /**
   * For a client that was told a file would play and then could not play it. `file`: not as it stands, so it needs a new
   * container. `streams`: not in a new container either, so its picture and sound are re-encoded.
   */
  refused?: 'file' | 'streams';
};

/**
 * Why a file cannot direct play. `needs` says what would fix it, so the transcoder can pick the cheapest path:
 * `remux` (new container, streams copied), `audio` (re-encode sound only) or `video` (re-encode the picture).
 */
export type DecisionReason = {
  code: 'unreadable' | 'container' | 'video-codec' | 'video-resolution' | 'video-bit-depth' | 'hdr' | 'audio-codec' | 'audio-channels' | 'audio-track' | 'video-copy' | 'audio-copy' | 'client' | 'bitrate-limit' | 'quality' | 'subtitle-burn' | 'dolby-vision' | 'refused';
  needs: 'remux' | 'audio' | 'video';
  streamIndex?: number;
  message: string;
};

/** What converting does to each stream: copied as it is, or re-encoded (the picture to H.264, the sound to stereo AAC). */
export type Conversion = {
  video: 'copy' | 'h264';
  /** Null when the file has no sound. */
  audio: 'copy' | 'aac' | null;
  /** For a re-encoded picture: its height and the most it may use, in kbps. */
  height: number | null;
  videoKbps: number | null;
  /** The file's picture is HDR: when it is re-encoded it is tone-mapped to SDR. Nothing happens to a copied one. */
  tonemap: boolean;
  /** The image subtitle track drawn into the picture (which is then always re-encoded), or null. */
  burnSubtitleStreamIndex: number | null;
};

export type PlaybackDecision = {
  /**
   * How the file reaches this client. `direct play`: as it is. `remux`: a new container, every stream copied.
   * `transcode audio`: the picture copied, the sound re-encoded. `transcode`: the picture re-encoded.
   */
  decision: 'direct play' | 'remux' | 'transcode audio' | 'transcode';
  /** Why it cannot direct play. Empty for direct play. */
  reasons: DecisionReason[];
  /** The cheapest change that would make it playable: null for direct play. */
  needs: 'remux' | 'audio' | 'video' | null;
  /** What converting the file for this client does. Null for a file with no picture Muse can read, and for a client that cannot play what Muse converts to. */
  convert: Conversion | null;
  container: string;
  videoStreamIndex: number | null;
  videoHeight: number | null;
  /** This client plays H.264, which is what Muse re-encodes a picture to, and the picture can be re-encoded. Without it a picture can only be sent as it is. */
  canEncode: boolean;
  /** The picture is Dolby Vision with no HDR10 or HLG layer (profile 5). Muse cannot re-encode it with the right colours, so it never does. */
  dolbyVisionOnly: boolean;
  audioStreamIndex: number | null;
  /** Each audio track, and whether this client could play it as the file stands. */
  audio: { index: number; codec: string | null; language: string | null; title: string | null; channels: number | null; isDefault: boolean; playable: boolean; selectable: boolean }[];
  /** Each subtitle track. Text tracks are served as WebVTT; image tracks (PGS, VobSub) need the picture re-encoded. */
  subtitles: { index: number; codec: string | null; language: string | null; title: string | null; isDefault: boolean; isForced: boolean; isHearingImpaired: boolean; isText: boolean; isImage: boolean }[];
};

const NAMES: Record<string, string> = {
  h264: 'H.264', hevc: 'HEVC (H.265)', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg2video: 'MPEG-2', mpeg4: 'MPEG-4', vc1: 'VC-1',
  aac: 'AAC', ac3: 'Dolby Digital', eac3: 'Dolby Digital Plus', truehd: 'Dolby TrueHD', dts: 'DTS', flac: 'FLAC', opus: 'Opus', mp3: 'MP3', vorbis: 'Vorbis',
  mkv: 'MKV', mp4: 'MP4', webm: 'WebM', mov: 'QuickTime', avi: 'AVI', ts: 'MPEG-TS',
};
const name = (c: string | null) => (c ? NAMES[c] ?? c.toUpperCase() : 'an unknown format');
const HDR_NAMES: Record<string, string> = { hdr10: 'HDR10', hdr10plus: 'HDR10+', hlg: 'HLG', dv: 'Dolby Vision' };

/**
 * Can a client that shows these HDR formats show this stream? HDR10+ plays as HDR10 on a client without it. Dolby
 * Vision without a Dolby Vision client plays through its base layer when it has one (HDR10 or HLG next to it); a
 * stream that is Dolby Vision only (profile 5) does not.
 */
export function hdrPlayable(streamHdr: string[], clientHdr: string[] = []): boolean {
  const has = (h: string) => clientHdr.includes(h);
  const base = streamHdr.filter((h) => h !== 'dv');
  const baseOk = base.every((h) => has(h) || (h === 'hdr10plus' && has('hdr10')));
  if (!streamHdr.includes('dv') || has('dv')) return baseOk;
  return base.length > 0 && baseOk;
}

/** The same container under its other extensions. */
export function containerOf(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return ({ m4v: 'mp4', mk3d: 'mkv', m2ts: 'ts', mts: 'ts', qt: 'mov' } as Record<string, string>)[ext] ?? ext;
}

const RANK = { remux: 1, audio: 2, video: 3 } as const;

/** Codecs that can be copied into the stream Muse converts to (fragmented MP4) as they are. */
const COPY_VIDEO = ['h264', 'hevc', 'av1'];
const COPY_AUDIO = ['aac', 'ac3', 'eac3'];
export const AUDIO_KBPS = 192;
/** The picture height that suits a bitrate. */
export const heightFor = (kbps: number) => (kbps >= 8000 ? 1080 : kbps >= 4000 ? 720 : kbps >= 2000 ? 480 : 360);

// ponytail: a re-encoded picture is H.264 at 1080p or less, sound that cannot be copied becomes stereo AAC. HEVC out and 5.1 AAC when a client asks.
const encodeAt = (sourceHeight: number | null, maxKbps: number | null) => {
  const height = Math.min(sourceHeight ?? 1080, heightFor(maxKbps ?? 12_000));
  return { video: 'h264' as const, height: height - (height % 2), videoKbps: Math.max(300, (maxKbps ?? 12_000) - AUDIO_KBPS) };
};
/** What a conversion is called: by the most it does. */
export const conversionKind = (c: Conversion): Exclude<PlaybackDecision['decision'], 'direct play'> => (c.video === 'h264' ? 'transcode' : c.audio === 'aac' ? 'transcode audio' : 'remux');
/** May a client that cannot play converted streams play the file as it is? Yes when only the person's chosen quality asks for converting. */
export const playsAsItIs = (d: Pick<PlaybackDecision, 'reasons'>) => d.reasons.every((r) => r.code === 'quality');

/**
 * Holds a decision to a bitrate: a file above `maxKbps` (or of unknown bitrate) has its picture re-encoded to fit,
 * for the reason given. A decision that already re-encodes is re-encoded smaller.
 */
export function capBitrate<D extends PlaybackDecision>(d: D, maxKbps: number, fileKbps: number | null, reason: Pick<DecisionReason, 'code' | 'message'>): D {
  const smaller = d.convert && { ...d.convert, ...encodeAt(d.videoHeight, maxKbps) };
  // Under the limit as it stands: nothing changes, except that a picture re-encoded for another reason is kept under it too.
  if (fileKbps != null && fileKbps <= maxKbps) return d.convert?.video === 'h264' ? { ...d, convert: smaller } : d;
  const reasons = [...d.reasons, { ...reason, needs: 'video' as const }];
  // Fitting it means re-encoding the picture, which a client without H.264 cannot be sent: nothing to offer, and why.
  if (!d.canEncode && d.videoStreamIndex !== null) {
    if (d.dolbyVisionOnly) { if (!reasons.some((r) => r.code === 'dolby-vision')) reasons.push({ code: 'dolby-vision', needs: 'video', message: DV_ONLY }); }
    else if (!reasons.some((r) => r.code === 'client')) reasons.push({ code: 'client', needs: 'video', message: cannotPlayConverted('H.264 video') });
    return { ...d, decision: 'transcode', needs: 'video', reasons, convert: null };
  }
  return { ...d, decision: 'transcode', needs: 'video', reasons, convert: smaller };
}
const DV_ONLY = 'The picture is Dolby Vision without an HDR10 layer (profile 5). Muse cannot convert its colours correctly, so it is not converted.';
const cannotPlayConverted = (what: string) => `Muse would convert this to ${what}, which this browser cannot play either.`;

const mbps = (kbps: number) => `${(kbps / 1000).toFixed(kbps < 10_000 ? 1 : 0)} Mbps`;
/** The same for a quality the viewer chose themselves. */
export const capToQuality = <D extends PlaybackDecision>(d: D, maxKbps: number, fileKbps: number | null): D => !d.convert || !d.canEncode ? d : capBitrate(d, maxKbps, fileKbps, {
  code: 'quality',
  message: fileKbps == null ? `Muse has not measured this file yet, so it is converted to the ${mbps(maxKbps)} chosen for this device.`
    : `This plays at about ${mbps(fileKbps)}, more than the ${mbps(maxKbps)} chosen for this device.`,
});

/**
 * Decides for one file. `audioStreamIndex` is the track the viewer asked for; without it, the track the client would
 * play on its own (the default one if it can switch tracks, else the first). With no stream rows the file could not be read, and the honest answer is that Muse does not know.
 * `canCopyVideo: false` says the file has no keyframe index to cut a copied picture by, so converting re-encodes it.
 * `burnSubtitleStreamIndex` is an image subtitle track the viewer chose: it is drawn into the picture, which is then
 * re-encoded. (A text track is ignored here: clients show those themselves.)
 */
export function decidePlayback(file: { path: string }, streams: FileStream[], profile: CapabilityProfile, opts: { audioStreamIndex?: number | null; canCopyVideo?: boolean; burnSubtitleStreamIndex?: number | null } = {}): PlaybackDecision {
  const container = containerOf(file.path);
  const reasons: DecisionReason[] = [];
  const video = streams.find((s) => s.kind === 'video') ?? null;
  const audios = streams.filter((s) => s.kind === 'audio');
  const firstAudio = audios[0] ?? null;
  // A client that cannot switch tracks plays the first one, whatever the file marks as default.
  const audio = audios.find((s) => s.idx === opts.audioStreamIndex) ?? (profile.audioTrackSwitching ? audios.find((s) => s.isDefault) : undefined) ?? firstAudio;

  const burn = streams.find((s) => s.kind === 'subtitle' && s.idx === opts.burnSubtitleStreamIndex && isImageSubtitle(s.codec)) ?? null;
  // Dolby Vision with nothing under it (profile 5): the colours cannot be worked out without Dolby's own processing.
  // Where the profile was not read, a picture marked as Dolby Vision and nothing else is taken to be one.
  const dolbyVisionOnly = Boolean(video) && (video!.dvProfile === 5 || (video!.dvProfile == null && video!.hdr.includes('dv') && video!.hdr.every((h) => h === 'dv')));
  const audioOk = (s: FileStream) => {
    const can = profile.audio.find((a) => a.codec === s.codec);
    return Boolean(can) && !(can!.maxChannels && s.channels && s.channels > can!.maxChannels);
  };

  if (!streams.length) {
    reasons.push({ code: 'unreadable', needs: 'video', message: 'Muse has not been able to read what is inside this file yet.' });
  } else {
    if (!profile.containers.includes(container)) {
      reasons.push({ code: 'container', needs: 'remux', message: `This browser cannot open ${name(container)} files.` });
    }
    if (profile.refused === 'file') reasons.push({ code: 'refused', needs: 'remux', message: 'This browser could not play the file as it is, so Muse repackages it.' });
    if (profile.refused === 'streams') {
      const message = 'This browser could not play what is inside the file, so Muse converts it.';
      for (const [s, needs] of [[audio, 'audio'], [video, 'video']] as const) if (s) reasons.push({ code: 'refused', needs, streamIndex: s.idx, message });
    }
    if (video) {
      const can = profile.video.filter((v) => v.codec === video.codec);
      const fits = (v: CapabilityProfile['video'][number]) =>
        !(v.maxWidth && video.width && video.width > v.maxWidth) && !(v.maxHeight && video.height && video.height > v.maxHeight);
      const deep = (v: CapabilityProfile['video'][number]) => !(video.bitDepth && video.bitDepth > (v.maxBitDepth ?? 8));
      const hdrOk = (v: CapabilityProfile['video'][number]) => hdrPlayable(video.hdr, v.hdr);
      const reason = (code: DecisionReason['code'], message: string) => reasons.push({ code, needs: 'video', streamIndex: video.idx, message });
      if (!can.length) reason('video-codec', `The picture is ${name(video.codec)}, which this browser cannot play.`);
      else if (!can.some(fits)) reason('video-resolution', `The picture is ${video.width}×${video.height}, more than this browser can play in ${name(video.codec)}.`);
      else if (!can.some((v) => fits(v) && deep(v))) reason('video-bit-depth', `The picture is ${video.bitDepth}-bit ${name(video.codec)}, which this browser cannot play.`);
      else if (!can.some((v) => fits(v) && deep(v) && hdrOk(v))) reason('hdr', `The picture is ${video.hdr.map((h) => HDR_NAMES[h] ?? h).join(' and ')}, which this browser or screen cannot show.`);
    }
    if (video && burn) {
      reasons.push({ code: 'subtitle-burn', needs: 'video', streamIndex: burn.idx, message: `These subtitles are pictures (${{ hdmv_pgs_subtitle: 'PGS', dvd_subtitle: 'VobSub', dvb_subtitle: 'DVB' }[burn.codec ?? ''] ?? 'from a disc'}), so Muse draws them into the picture.` });
    }
    if (audio) {
      const can = profile.audio.find((a) => a.codec === audio.codec);
      if (!can) reasons.push({ code: 'audio-codec', needs: 'audio', streamIndex: audio.idx, message: `The sound is ${name(audio.codec)}, which this browser cannot play.` });
      else if (!audioOk(audio)) reasons.push({ code: 'audio-channels', needs: 'audio', streamIndex: audio.idx, message: `The sound has ${audio.channels} channels, more than this browser can play in ${name(audio.codec)}.` });
      else if (audio !== firstAudio && !profile.audioTrackSwitching) {
        reasons.push({ code: 'audio-track', needs: 'remux', streamIndex: audio.idx, message: 'This browser can only play a file’s first audio track.' });
      }
    }
  }

  // What converting does: copy what this client can play and the stream can carry, re-encode the rest.
  const playable = (kind: 'video' | 'audio') => !reasons.some((r) => r.needs === kind);
  const copyVideo = video && playable('video') && opts.canCopyVideo !== false && COPY_VIDEO.includes(video.codec ?? '');
  const copyAudio = audio && playable('audio') && COPY_AUDIO.includes(audio.codec ?? '') && audioOk(audio);
  const plan: Conversion | null = video
    ? { ...(copyVideo ? { video: 'copy', height: null, videoKbps: null } : encodeAt(video.height, null)), audio: audio ? (copyAudio ? 'copy' : 'aac') : null, tonemap: video.hdr.length > 0, burnSubtitleStreamIndex: burn?.idx ?? null }
    : null;
  // ponytail: Muse converts to H.264 and AAC only, so a client that plays neither (a browser without licensed codecs)
  // gets no converted stream. VP9 and Opus output when such clients matter.
  const h264 = profile.video.some((v) => v.codec === 'h264');
  const canEncode = h264 && !dolbyVisionOnly;
  // Only for a file that has to be converted: one that plays as it is stays direct play, with nothing to convert it to.
  if (reasons.length && plan?.video === 'h264' && dolbyVisionOnly) reasons.push({ code: 'dolby-vision', needs: 'video', streamIndex: video!.idx, message: DV_ONLY });
  const lacks = [
    plan?.video === 'h264' && !h264 && !dolbyVisionOnly && 'H.264 video',
    plan?.audio === 'aac' && !profile.audio.some((a) => a.codec === 'aac') && 'AAC sound',
  ].filter(Boolean);
  const convert = lacks.length || (plan?.video === 'h264' && dolbyVisionOnly) ? null : plan;
  // A file that has to be converted anyway, with a stream this client plays but the converted stream cannot carry as it
  // is: say so, so the reasons account for everything the decision does.
  if (reasons.length && video && playable('video') && !copyVideo) {
    reasons.push({
      code: 'video-copy', needs: 'video', streamIndex: video.idx,
      message: opts.canCopyVideo === false && COPY_VIDEO.includes(video.codec ?? '')
        ? 'Muse has not indexed this file’s picture yet, so it is converted rather than repackaged.'
        : `The picture is ${name(video.codec)}, which Muse converts for streaming rather than repackaging.`,
    });
  }
  if (reasons.length && audio && playable('audio') && !copyAudio) {
    reasons.push({ code: 'audio-copy', needs: 'audio', streamIndex: audio.idx, message: `The sound is ${name(audio.codec)}, which Muse converts for streaming rather than repackaging.` });
  }
  if (reasons.length && lacks.length) {
    reasons.push({ code: 'client', needs: plan!.video === 'h264' ? 'video' : 'audio', message: cannotPlayConverted(lacks.join(' and ')) });
  }
  const needs = reasons.reduce<PlaybackDecision['needs']>((worst, r) => (!worst || RANK[r.needs] > RANK[worst] ? r.needs : worst), null);
  return {
    decision: !reasons.length ? 'direct play' : plan ? conversionKind(plan) : 'transcode',
    reasons,
    needs,
    convert,
    container,
    videoStreamIndex: video?.idx ?? null,
    videoHeight: video?.height ?? null,
    canEncode,
    dolbyVisionOnly,
    audioStreamIndex: audio?.idx ?? null,
    audio: audios.map((s) => ({
      index: s.idx, codec: s.codec, language: s.language, title: s.title, channels: s.channels, isDefault: s.isDefault,
      playable: audioOk(s), selectable: audioOk(s) && (s === firstAudio || Boolean(profile.audioTrackSwitching)),
    })),
    subtitles: streams.filter((s) => s.kind === 'subtitle').map((s) => ({
      index: s.idx, codec: s.codec, language: s.language, title: s.title, isDefault: s.isDefault, isForced: s.isForced,
      isHearingImpaired: s.isHearingImpaired, isText: s.isText === true, isImage: isImageSubtitle(s.codec),
    })),
  };
}
