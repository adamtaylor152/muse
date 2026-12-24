// Starting points users pick before adjusting chips. Plain data, safe to copy and edit.
import type { QualityTarget } from './target.ts';

const NO_LOW_QUALITY_SOURCES = { telesync: 'never', cam: 'never' } as const;

export const PRESETS = {
  best4kHdr: {
    name: 'Best 4K HDR',
    kind: 'video',
    resolutions: { '2160p': 'prefer', '1080p': 'prefer', '720p': 'never', '576p': 'never', '480p': 'never' },
    sources: { webdl: 'prefer', bluray: 'prefer', webrip: 'prefer', web: 'prefer', remux: 'avoid', hdtv: 'never', dvd: 'never', ...NO_LOW_QUALITY_SOURCES },
    hdr: { dv: 'prefer', hdr10plus: 'prefer', hdr10: 'prefer', hdr: 'prefer', hlg: 'prefer', sdr: 'avoid' },
    videoCodecs: { h265: 'prefer', av1: 'prefer', xvid: 'never' },
    audio: { atmos: 'prefer', truehd: 'prefer', 'dts-x': 'prefer', 'dts-hd-ma': 'prefer', ddp: 'prefer' },
    languages: { original: 'prefer' },
    sizeMbPerHour: { min: 1500, max: 20000 },
    upgrade: { until: { resolution: '2160p', hdr: 'dv' }, stopAfterDays: 90 },
    delay: { minutes: 120 },
    criteriaOrder: ['resolution', 'hdr', 'source', 'audio', 'releaseGroup', 'videoCodec', 'language', 'streamingService', 'edition', 'customRules', 'indexer', 'size'],
  },
  balanced1080p: {
    name: '1080p Balanced',
    kind: 'video',
    resolutions: { '1080p': 'prefer', '720p': 'prefer', '2160p': 'never', '576p': 'never', '480p': 'never' },
    sources: { webdl: 'prefer', bluray: 'prefer', webrip: 'prefer', web: 'prefer', hdtv: 'prefer', dvd: 'avoid', remux: 'never', ...NO_LOW_QUALITY_SOURCES },
    videoCodecs: { h264: 'prefer', h265: 'prefer' },
    languages: { original: 'prefer' },
    sizeMbPerHour: { min: 300, max: 4000 },
    upgrade: { until: { resolution: '1080p', source: 'webdl' }, stopAfterDays: 30 },
    criteriaOrder: ['resolution', 'source', 'language', 'releaseGroup', 'videoCodec', 'audio', 'hdr', 'streamingService', 'edition', 'customRules', 'indexer', 'size'],
  },
  smallFast: {
    name: 'Small & Fast',
    kind: 'video',
    resolutions: { '720p': 'prefer', '1080p': 'prefer', '480p': 'prefer', '576p': 'prefer', '2160p': 'never' },
    sources: { webrip: 'prefer', webdl: 'prefer', web: 'prefer', hdtv: 'prefer', remux: 'never', ...NO_LOW_QUALITY_SOURCES },
    videoCodecs: { h265: 'prefer', av1: 'prefer', h264: 'prefer' },
    languages: { original: 'prefer' },
    sizeMbPerHour: { max: 1500, prefer: 'smaller' },
    upgrade: { until: { resolution: '720p' }, stopAfterDays: 7 },
    criteriaOrder: ['resolution', 'videoCodec', 'size', 'source', 'language', 'releaseGroup', 'audio', 'hdr', 'streamingService', 'edition', 'customRules', 'indexer'],
  },
  archiveRemux: {
    name: 'Archive (Remux)',
    kind: 'video',
    resolutions: { '2160p': 'prefer', '1080p': 'prefer', '720p': 'never', '576p': 'never', '480p': 'never' },
    sources: { remux: 'must' },
    hdr: { dv: 'prefer', hdr10plus: 'prefer', hdr10: 'prefer', hdr: 'prefer' },
    audio: { atmos: 'prefer', truehd: 'prefer', 'dts-x': 'prefer', 'dts-hd-ma': 'prefer', pcm: 'prefer', flac: 'prefer' },
    languages: { original: 'prefer' },
    sizeMbPerHour: { min: 8000, prefer: 'larger' },
    upgrade: { until: { resolution: '2160p', source: 'remux' } },
    criteriaOrder: ['resolution', 'source', 'hdr', 'audio', 'edition', 'releaseGroup', 'language', 'videoCodec', 'streamingService', 'customRules', 'indexer', 'size'],
  },
  anime: {
    name: 'Anime',
    kind: 'video',
    resolutions: { '1080p': 'prefer', '2160p': 'prefer', '720p': 'prefer', '576p': 'never', '480p': 'never' },
    sources: { bluray: 'prefer', webdl: 'prefer', webrip: 'prefer', web: 'prefer', hdtv: 'avoid', ...NO_LOW_QUALITY_SOURCES },
    videoCodecs: { h265: 'prefer', h264: 'prefer', av1: 'prefer' },
    languages: { dual: 'prefer', original: 'prefer' },
    sizeMbPerHour: { max: 8000 },
    upgrade: { until: { resolution: '1080p', source: 'bluray' } },
    criteriaOrder: ['resolution', 'source', 'releaseGroup', 'language', 'videoCodec', 'audio', 'hdr', 'streamingService', 'edition', 'customRules', 'indexer', 'size'],
  },
  losslessMusic: {
    name: 'Lossless Music',
    kind: 'music',
    audio: { 'flac-24bit': 'must', flac: 'must', alac: 'must', wav: 'must' },
    sizeMbPerHour: { min: 150 },
    upgrade: { until: { audio: 'flac' }, stopAfterDays: 30 },
    criteriaOrder: ['audio', 'releaseGroup', 'customRules', 'indexer', 'size'],
  },
  portableMusic: {
    name: 'Portable Music',
    kind: 'music',
    audio: {
      'mp3-v0': 'prefer', 'mp3-320': 'prefer', aac: 'prefer', opus: 'prefer', 'mp3-256': 'prefer', mp3: 'prefer',
      'mp3-192': 'avoid', 'mp3-128': 'never', 'flac-24bit': 'never', flac: 'never', alac: 'never', wav: 'never',
    },
    sizeMbPerHour: { max: 250 },
    upgrade: { until: { audio: 'mp3-320' }, stopAfterDays: 14 },
    criteriaOrder: ['audio', 'releaseGroup', 'customRules', 'indexer', 'size'],
  },
} satisfies Record<string, QualityTarget>;

export type PresetId = keyof typeof PRESETS;

/** A fresh, editable copy of a preset. */
export function preset(id: PresetId): QualityTarget {
  return structuredClone(PRESETS[id]) as QualityTarget;
}
