// Global behaviour settings, grouped like the *arr apps' Media Management / Download Handling / Indexer options.
// Each section is one setting row; unset keys fall back to these defaults, so older installs keep today's behaviour.
import type pg from 'pg';
import { getSetting, setSetting } from './jobs.ts';

export const CONFIG = {
  media: {
    /** Rename files on import using the naming format; off keeps the original file name inside the title's folder. */
    renameOnImport: true,
    /** What a colon in a title becomes in file names. */
    colonReplacement: 'delete' as 'delete' | 'dash' | 'spaceDash' | 'smart',
    /** How a file holding several episodes is named. */
    multiEpisodeStyle: 'prefixedRange' as 'prefixedRange' | 'range' | 'repeat' | 'duplicate',
    /** Bring side files (subtitles, cue sheets, ...) along with the media file they belong to. */
    importExtraFiles: true,
    extraFileExtensions: 'srt,ass,ssa,sub,idx,vtt,cue',
    /** Where replaced and deleted files go; empty means a .recycle folder in the title's library folder. */
    recycleBinPath: '',
    /** Days a file stays in the recycle bin; 0 keeps it until you empty the bin yourself. */
    recycleBinDays: 7,
    /** Refuse to import when the library drive would drop below this (MB); 0 turns the check off. */
    minFreeSpaceMb: 100,
    /** Remove folders left empty by a rename, upgrade or delete. */
    deleteEmptyFolders: true,
    /** Propers and repacks: replace a file with one of the same quality, only rank them higher, or ignore them. */
    propers: 'preferAndUpgrade' as 'preferAndUpgrade' | 'doNotUpgrade' | 'doNotPrefer',
    /** Write Kodi / Jellyfin .nfo sidecar files (with canonical MuseID + TMDB/TVDB/IMDb/MBID) alongside media. */
    nfoSidecars: false,
  },
  downloads: {
    /** Import finished downloads automatically. Off leaves them in the client for a manual import. */
    completedHandling: true,
    /** After a download fails, search for another release. */
    redownloadFailed: true,
    /** Remove a failed download (and its data) from the client. */
    removeFailed: true,
    /** Minutes without progress before a stalled download counts as failed; 0 waits forever. */
    stallMinutes: 60,
    /** Automatically engage speed-limit / alt-speed mode on download clients while someone is streaming. */
    throttleWhileStreaming: false,
    /** Only throttle downloads for remote (WAN) streams; leave local LAN streams at full speed. */
    throttleRemoteOnly: true,
    /** Download speed cap (KB/s) when throttled; 0 uses each client's built-in Alt-Speed (or 25% on SABnzbd). */
    throttleLimitKbps: 0,
    /** Automatically unpack .zip / .rar / .7z scene archives during download import. */
    autoUnpack: true,
    /** Automatically adopt and import completed items found in watched download client categories when they match your library. */
    adoptExternalDownloads: true,
  },
  indexing: {
    /** How often new releases are checked from indexer feeds (minutes); 0 turns RSS off. */
    rssIntervalMinutes: 15,
    /** Usenet: wait until a post is this old (minutes) so it has spread across servers. */
    minimumAgeMinutes: 0,
    /** Usenet: skip posts older than your provider keeps (days); 0 = no limit. */
    retentionDays: 0,
    /** Skip releases larger than this (MB); 0 = no limit. */
    maximumSizeMb: 0,
    /** Titles searched in the background each run (every 6 hours), missing ones first, longest-unsearched first; 0 turns it off. */
    backgroundSearchesPerRun: 25,
    /** When to start looking for a movie: once it's out on disc or streaming, once it's in cinemas, or as soon as it's announced. */
    movieAvailability: 'released' as 'released' | 'inCinemas' | 'announced',
    /** Start looking this many days before that date. */
    availabilityDaysEarly: 14,
  },
};

export type Config = typeof CONFIG;
export type Section = keyof Config;

const ENUMS: Record<string, readonly string[]> = {
  colonReplacement: ['delete', 'dash', 'spaceDash', 'smart'],
  multiEpisodeStyle: ['prefixedRange', 'range', 'repeat', 'duplicate'],
  propers: ['preferAndUpgrade', 'doNotUpgrade', 'doNotPrefer'],
  movieAvailability: ['released', 'inCinemas', 'announced'],
};

/** Request-body schema for one section, derived from its defaults (types, enums, non-negative numbers). */
export const sectionSchema = (section: Section) => ({
  type: 'object',
  additionalProperties: false,
  properties: Object.fromEntries(Object.entries(CONFIG[section]).map(([k, v]) => [k,
    ENUMS[k] ? { enum: ENUMS[k] }
      : typeof v === 'boolean' ? { type: 'boolean' }
      : typeof v === 'number' ? { type: 'integer', minimum: 0, maximum: 10_000_000 }
      : { type: 'string', maxLength: 500 }])),
});

export async function getConfig<S extends Section>(db: pg.Pool | pg.ClientBase, section: S): Promise<Config[S]> {
  return { ...CONFIG[section], ...(await getSetting<Partial<Config[S]>>(db, `config.${section}`)) };
}

export async function setConfig<S extends Section>(db: pg.Pool, section: S, patch: Partial<Config[S]>) {
  const next = { ...(await getConfig(db, section)), ...patch };
  await setSetting(db, `config.${section}`, next);
  return next;
}

/** Per-indexer options (Settings → Indexers → an indexer). Missing keys use these. */
export const INDEXER_OPTIONS = {
  enableRss: true,
  enableAutomaticSearch: true,
  enableInteractiveSearch: true,
  minimumSeeders: 1,
  downloadClientId: null as string | null,
  /** Remove completed torrent from client once upload ratio reaches this (0 = keep seeding). */
  seedRatioLimit: 0,
  /** Remove completed torrent from client once seeding time reaches this many minutes (0 = keep seeding). */
  seedTimeMinutes: 0,
  /** Hit-and-Run floor: never auto-remove or recycle a seeding torrent before upload ratio reaches this (0 = off). */
  minSeedRatio: 0,
  /** Hit-and-Run floor: never auto-remove or recycle a seeding torrent before seeding this many minutes (0 = off). */
  minSeedTimeMinutes: 0,
  /** Daily API search request budget for this indexer (0 = unlimited). */
  dailyApiLimit: 0,
  /** Daily grab limit for this indexer (0 = unlimited). */
  dailyGrabLimit: 0,
  /** Optional HTTP/HTTPS proxy URL for outbound indexer requests. */
  proxyUrl: '',
  /** Optional FlareSolverr v1 endpoint (e.g. http://flaresolverr:8191/v1) used on Cloudflare 403/503 challenges. */
  flaresolverrUrl: '',
  /** Optional Newznab/Torznab category IDs (e.g. [2000, 5000]); empty uses media-kind defaults. */
  categories: [] as number[],
  /** Optional sync manager tag (e.g. 'prowlarr') for live automated indexer syncing. */
  managedBy: '',
};
/** Per-media-type category overrides on a download client (e.g. movies / tv / music). */
export type ClientCategories = {
  movie?: string;
  series?: string;
  music?: string;
};
/** Per-download-client options. Lower priority numbers are tried first among clients for the same protocol. */
export const CLIENT_OPTIONS = {
  priority: 1,
  addPaused: false,
  removeCompleted: false,
  categories: {} as ClientCategories,
};
export type IndexerOptions = typeof INDEXER_OPTIONS;
export type ClientOptions = typeof CLIENT_OPTIONS;

/** Normalizes a client `categories` map by trimming whitespace and dropping blank keys. */
export function normalizeClientCategories(raw: unknown): ClientCategories {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw as Record<string, unknown>;
  const out: ClientCategories = {};
  for (const key of ['movie', 'series', 'music'] as const) {
    const val = typeof src[key] === 'string' ? src[key].trim() : '';
    if (val) out[key] = val;
  }
  return out;
}

export const optionsSchema = (table: 'indexer' | 'download_client') => ({
  type: 'object', additionalProperties: false,
  properties: table === 'indexer'
    ? {
      enableRss: { type: 'boolean' },
      enableAutomaticSearch: { type: 'boolean' },
      enableInteractiveSearch: { type: 'boolean' },
      minimumSeeders: { type: 'integer', minimum: 0, maximum: 100000 },
      downloadClientId: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] },
      seedRatioLimit: { type: 'number', minimum: 0, maximum: 1000 },
      seedTimeMinutes: { type: 'integer', minimum: 0, maximum: 10_000_000 },
      minSeedRatio: { type: 'number', minimum: 0, maximum: 1000 },
      minSeedTimeMinutes: { type: 'integer', minimum: 0, maximum: 10_000_000 },
      dailyApiLimit: { type: 'integer', minimum: 0, maximum: 1_000_000 },
      dailyGrabLimit: { type: 'integer', minimum: 0, maximum: 1_000_000 },
      proxyUrl: { type: 'string', maxLength: 500, pattern: '^(|https?://.+)$' },
      flaresolverrUrl: { type: 'string', maxLength: 500, pattern: '^(|https?://.+)$' },
      categories: { type: 'array', maxItems: 64, items: { type: 'integer', minimum: 1, maximum: 999_999 } },
      managedBy: { type: 'string', maxLength: 40 },
    }
    : {
      priority: { type: 'integer', minimum: 1, maximum: 50 },
      addPaused: { type: 'boolean' },
      removeCompleted: { type: 'boolean' },
      categories: {
        type: 'object',
        additionalProperties: false,
        properties: {
          movie: { type: 'string', maxLength: 120 },
          series: { type: 'string', maxLength: 120 },
          music: { type: 'string', maxLength: 120 },
        },
      },
    },
});
