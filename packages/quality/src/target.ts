// The Quality Target: one plain-language concept replacing quality profiles,
// custom formats, scores, cutoffs, delay profiles and release profiles.
import type { AudioCodec, Hdr, Release, Resolution, Source, VideoCodec } from '@muse/parser';
import type { MusicFormat } from './music.ts';

export type Rule = 'must' | 'prefer' | 'avoid' | 'never';
/** Key order is preference order: earlier Must/Prefer keys rank higher. */
export type Rules<K extends string = string> = Partial<Record<K, Rule>>;

export type HdrKey = Hdr | 'dvNoHdr' | 'sdr';
export type AudioKey = AudioCodec | MusicFormat | 'atmos';
export type IndexerFlag = 'freeleech' | 'halfleech' | 'doubleupload' | 'internal' | 'scene' | 'golden' | 'approved';

export type CriterionKey =
  | 'resolution' | 'source' | 'hdr' | 'videoCodec' | 'audio' | 'language'
  | 'streamingService' | 'edition' | 'releaseGroup' | 'indexer' | 'customRules' | 'size';

export const DEFAULT_ORDER: CriterionKey[] = [
  'resolution', 'source', 'hdr', 'audio', 'videoCodec', 'language',
  'releaseGroup', 'streamingService', 'edition', 'customRules', 'indexer', 'size',
];

export type DelayProtocol = 'usenet' | 'torrent' | 'soulseek';
export type ReleaseProtocol = DelayProtocol;

/** Protocols that support quality delays (usenet/torrent via publishedAt; Soulseek via persisted first-seen timestamp). */
export const DELAY_SUPPORTED_PROTOCOLS: readonly DelayProtocol[] = ['usenet', 'torrent', 'soulseek'];

/** "Keep upgrading until 1080p WEB-DL from a trusted group." Every field given must be reached. */
export type UpgradeUntil = {
  resolution?: Resolution;
  source?: Source;
  hdr?: HdrKey;
  audio?: AudioKey;
  trustedGroup?: boolean;
};

export type CustomRule = { pattern: string; rule: Rule; label?: string };

export type QualityTarget = {
  name: string;
  kind?: 'video' | 'music';
  resolutions?: Rules<Resolution>;
  sources?: Rules<Source>;
  hdr?: Rules<HdrKey>;
  videoCodecs?: Rules<VideoCodec>;
  audio?: Rules<AudioKey>;
  /** Lower-case language names as the parser emits them, plus 'original', 'multi', 'dual'. */
  languages?: Rules<string>;
  /** Service codes as the parser emits them: AMZN, NF, DSNP, ... */
  streamingServices?: Rules<string>;
  editions?: Rules<string>;
  groups?: { trusted?: string[]; blocked?: string[] };
  indexers?: { allow?: string[]; prefer?: string[]; avoid?: string[] };
  indexerFlags?: Rules<IndexerFlag>;
  /** Size budget in MB per hour of runtime; `prefer` breaks ties inside the budget. */
  sizeMbPerHour?: { min?: number; max?: number; prefer?: 'smaller' | 'larger' };
  /** The size you'd like, in MB: an episode (a pack counts per episode) or a movie. The closest release ranks higher on size. */
  sizeAround?: { episodeMb?: number; movieMb?: number };
  /** stopAfterDays: 0 turns upgrades off. */
  upgrade?: { until?: UpgradeUntil; stopAfterDays?: number };
  /**
   * Wait this long after a release appears for something better (only this protocol, if set).
   * Release delays use `ageMinutes` from publication time or a persisted first-seen timestamp for
   * timestamp-less protocols like Soulseek.
   */
  delay?: { minutes: number; protocol?: DelayProtocol };
  /** Ranking priority, most important first. Criteria left out still enforce Must/Never. */
  criteriaOrder: CriterionKey[];
  /** Advanced escape hatch, matched against the raw release name. */
  customRules?: CustomRule[];
};

export type Candidate = {
  release: Release;
  /** Raw release or file name. */
  title: string;
  sizeBytes?: number;
  indexer?: string;
  protocol?: ReleaseProtocol;
  /** Minutes since the release was published (or first seen for timestamp-less protocols like Soulseek). */
  ageMinutes?: number;
  seeders?: number;
  flags?: IndexerFlag[];
};

/** A file already in the library. */
export type CurrentFile = {
  release: Release;
  title: string;
  sizeBytes?: number;
  /** Days since the first file for this item was imported (for upgrade.stopAfterDays). */
  firstImportedDaysAgo?: number;
  /** Authoritative probed music format (e.g. 'flac-24bit', 'mp3-128'), replacing filename-parsed music formats. */
  musicFormat?: MusicFormat;
};

export type Context = {
  /** Runtime covered by the release (a season pack covers every episode). */
  runtimeMinutes?: number;
  /** Episodes the release is judged for (a season pack covers all of them). */
  episodes?: number;
  /** Name ("Japanese") or ISO 639-1 code ("ja"). */
  originalLanguage?: string;
  current?: CurrentFile;
  /** Propers and repacks: rank higher and replace a same-quality file (default), only rank higher, or ignore. */
  propers?: 'preferAndUpgrade' | 'doNotUpgrade' | 'doNotPrefer';
  /** Install-wide release limits (0 or missing = no limit). */
  limits?: { minimumAgeMinutes?: number; retentionDays?: number; maximumSizeMb?: number; minimumSeeders?: number | Record<string, number> };
};

export type Evaluation = {
  accepted: boolean;
  rejections: string[];
  matches: string[];
  misses: string[];
  verdict: string;
  sortKey: number[];
};
