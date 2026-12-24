// High-accuracy from-scratch Library Import (v2):
// - Discovers movies, TV shows (including grouped loose episode files), and music across messy folder layouts
//   while filtering NAS/OS system junk (@eaDir, #recycle, $RECYCLE.BIN, etc.) and user-ignored folders.
// - Multi-signal auto-matching: embedded IDs, .nfo files, cascading TMDB queries, TMDB alternative_titles,
//   optional TVDB romaji/international fallback, ffprobe container-metadata rescue for unparseable videos,
//   and ffprobe audio-tag + MusicBrainz album-discography disambiguation for music.
// - Duplicate & multi-version detection (both within a scan and against existing library titles).
// - Persistent resumable scan sessions in Postgres with live SSE progress and saved manual confirmations.
// - Bulk apply with TV monitoring presets, per-title overrides, loose-file organization, and optional
//   Naming Studio organize preview & execution (with sidecar moves and undoable activity history).
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import { promisify } from 'node:util';
import { cachedJson, type Aggregator } from '@muse/cache';
import { HttpError, Tvdb, type Tmdb } from '@muse/metadata';
import { parse } from '@muse/parser';
import type pg from 'pg';
import { DEFAULT_NAMING, formatName, multiEpisode, qualityLabel, removeEmptyFolders, type NamingFormat } from './acquire.ts';
import { resolveBin } from './bins.ts';
import { getConfig, type Config } from './config.ts';
import { enqueue, getSetting, logActivity, metadataCooldownRemainingMs, publish, resolve as resolveAttention, setSetting } from './jobs.ts';
import { applyMonitorPreset, upsertWork, type Alias, type MonitorPreset } from './library.ts';
import { ffprobeAvailable, probeFile, type MediaInfo } from './mediainfo.ts';
import { mapMusicFiles, musicBrainz } from './music.ts';
import { isAbsoluteCrossPlatform, sanitizeFilenameSegment } from './paths.ts';
import { fromServerPath, normalizeAliases, type FolderMapping } from './routes-mediaserver.ts';

const execFileAsync = promisify(execFile);

export type ImportKind = 'movie' | 'series' | 'music';
export type MatchConfidence = 'exact' | 'high' | 'review' | 'unmatched' | 'manual';
export type DuplicateMode = 'replace' | 'version' | 'skip';

export type MatchCandidate = {
  provider: 'tmdb' | 'musicbrainz';
  id: string;
  title: string;
  originalTitle?: string | null;
  year: number | null;
  posterPath?: string | null;
  overview?: string | null;
  rating?: number | null;
  countries?: string[];
  disambiguation?: string | null;
  score: number;
  aliases: Alias[];
};

export type SeriesDiskStats = {
  maxSeason: number;
  seasonCount: number;
  episodeCount: number;
  maxEpisodeBySeason: Record<number, number>;
};

export type EpisodeAnalysis = {
  numberingStyle: 'aired' | 'absolute' | 'daily' | 'mixed' | 'unknown';
  suggestedOrdering: 'aired' | 'absolute';
  parsedCount: number;
  unparsedCount: number;
  parsedSamples: { file: string; label: string }[];
  unparsedSamples: string[];
  diskStats?: SeriesDiskStats;
};

export type KindHint = {
  suggestedKind: ImportKind;
  confidencePct: number;
  reason: string;
};

export type DiscoveredItem = {
  id: string;
  path: string;
  relPath: string;
  name: string;
  kind: ImportKind;
  isLooseFile: boolean;
  /** Set for full Blu-ray (BDMV) or DVD (VIDEO_TS) folder rips. */
  discRip?: 'bluray' | 'dvd' | null;
  /** True for Various Artists / Compilations / Soundtracks music folders. */
  isCompilation?: boolean;
  /** For loose TV show groups, every episode file belonging to this show. */
  loosePaths?: string[];
  /** For flat `Artist - Album` music layouts grouped under one artist, every album folder path. */
  flatAlbumDirs?: string[];
  primaryFile?: string | null;
  albumFolders?: string[];
  episodeAnalysis?: EpisodeAnalysis | null;
  fileCount: number;
  seasonCount: number;
  albumCount: number;
  totalBytes: number;
  quality: string | null;
  sampleFiles: string[];
  parsedTitle: string;
  parsedYear: number | null;
  parsedCountry: string | null;
  altTitles: string[];
  embeddedAliases: Alias[];
  nfoSource: boolean;
  nfoTitle?: string | null;
  nfoYear?: number | null;
  alreadyInLibrary: boolean;
  existingWorkId: string | null;
  existingTitle: string | null;
};

export type ScanItem = DiscoveredItem & {
  confidence: MatchConfidence;
  match: MatchCandidate | null;
  alternatives: MatchCandidate[];
  signals: string[];
  reason: string;
  /** Shared `provider:id` key when >=2 scanned items match the same title. */
  duplicateGroupKey?: string | null;
  /** Set when a new folder matches a TMDB/MBID already in the library at a different path. */
  duplicateOfExistingWorkId?: string | null;
  duplicateOfExistingTitle?: string | null;
  /** True for the highest-quality / largest copy inside a duplicate group. */
  recommendedBest?: boolean;
};

export type ScanCounts = {
  total: number;
  exact: number;
  high: number;
  review: number;
  unmatched: number;
  alreadyInLibrary: number;
  duplicates: number;
};

export type EpisodeOrdering = 'aired' | 'dvd' | 'absolute';

export type PerItemOverride = {
  targetId?: string | null;
  monitored?: boolean;
  monitorPreset?: MonitorPreset;
  ordering?: EpisodeOrdering;
  duplicateMode?: DuplicateMode;
  tags?: string[];
};

export type SessionEdits = {
  overrides: Record<string, MatchCandidate>;
  selected: Record<string, boolean>;
  perItem: Record<string, PerItemOverride>;
};

export type ScanSession = {
  id: string;
  path: string;
  kind: ImportKind;
  phase: 'discovering' | 'matching' | 'ready' | 'importing' | 'done' | 'cancelled' | 'error';
  error?: string;
  startedAt: number;
  finishedAt?: number;
  processed: number;
  total: number;
  current: string;
  counts: ScanCounts;
  kindHint?: KindHint | null;
  items: ScanItem[];
  edits: SessionEdits;
  importResult?: {
    imported: number;
    skipped: number;
    files: number;
    moved: number;
    failed: string[];
    rootFolderId: string | null;
    workIds?: string[];
    probeQueued?: number;
  };
  cancelled: boolean;
};

export type ApplyItemInput = {
  path: string;
  isLooseFile?: boolean;
  discRip?: 'bluray' | 'dvd' | null;
  loosePaths?: string[];
  flatAlbumDirs?: string[];
  match: {
    provider: 'tmdb' | 'musicbrainz' | 'muse';
    id: string;
    title: string;
    year?: number | null;
    posterPath?: string | null;
    overview?: string | null;
    rating?: number | null;
    aliases?: Alias[];
  };
  monitored?: boolean;
  monitorPreset?: MonitorPreset;
  ordering?: EpisodeOrdering;
  targetId?: string | null;
  duplicateMode?: DuplicateMode;
  tags?: string[];
};

export type ApplyLibraryInput = {
  sessionId?: string;
  rootPath: string;
  kind: ImportKind;
  addRootFolder?: boolean;
  organizeLooseFiles?: boolean;
  organizeWithNaming?: boolean;
  monitored?: boolean;
  monitorPreset?: MonitorPreset;
  targetId?: string | null;
  tags?: string[];
  probeMediaInfo?: boolean;
  items: ApplyItemInput[];
};

export const VIDEO_RE = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|wmv|mov|mpg|mpeg|flv|vob|iso)$/i;
export const AUDIO_RE = /\.(flac|mp3|m4a|aac|ogg|opus|wav|alac|ape|wv|dsf|dff|aiff|wma)$/i;
export const SAMPLE_RE = /(^|[ ._-])(sample|trailer|preview)([ ._-]|$)/i;
const EXTRA_DIR_RE = /^(extras?|featurettes?|behind[\s._-]*the[\s._-]*scenes?|deleted[\s._-]*scenes?|interviews?|scenes?|shorts?|trailers?|other|subs?|subtitles?|sample|artwork|extrafanart|extrathumbs|certificate|audio_ts)$/i;
const LOCAL_EXTRA_DIR_RE = /^(extras?|featurettes?|behind[\s._-]*the[\s._-]*scenes?|deleted[\s._-]*scenes?|interviews?|scenes?|shorts?|trailers?|other|bonus|subs?|subtitles?(?:[\s._-]*\[[^\]]+\])?|artwork|cover[\s._-]*art(?:\s*[-–—]\s*screens?)?|extrafanart|extrathumbs)$/i;
const ROOT_SIDECAR_RE = /^(poster|folder|cover|fanart|backdrop|banner|clearlogo|logo|disc|cdart|thumb|movie|tvshow)\.(jpg|jpeg|png|webp|nfo)$/i;
const COMPILATION_DIR_RE = /^(?:various[\s._-]*artists?|va|compilations?|soundtracks?|ost|original[\s._-]*soundtracks?)$/i;
const DISC_SUBDIR_RE = /^(?:cd|disc|disk|digital[\s._-]*media|(?:\d{1,2}["″]?\s*)?vinyl|cassette|tape|sacd|dvd|blu-?ray|bd|medium)[\s._-]*\d+$/i;
const VARIOUS_ARTISTS_MBID = '89ad4ac3-39f7-470e-963a-56509c546377';
const SEASON_DIR_RE = /^(?:season[\s._-]*(?:(?:19|20)\d{2}|\d{1,2}[a-z]?)(?:\s*\([^)]*\))?|s(?:(?:19|20)\d{2}|\d{1,2})|specials?|ova|extras?)$/i;
const EPISODE_FILE_RE = /(?<![a-z0-9])(s(?:(?:19|20)\d{2}|\d{1,2})[ ._-]?e\d{1,4}[a-d]?|\d{1,2}x\d{1,3}|(?:season[ ._-]*|s)(?:(?:19|20)\d{2}|\d{1,2})[ ._-]+(?:episode|ep\.?)[ ._-]*\d{1,4}|(?:episode|ep\.?)[ ._-]*\d{1,4})(?![a-z0-9])|\s-\s\d{1,4}(?:v\d)?(?=\s|$|\[|\()/i;
const NFO_MAX_BYTES = 65_536;

// Built-in NAS / OS / backup-tool junk folder filter (Synology, QNAP, Windows, macOS, GoodSync, Plex/arr internals).
const SYSTEM_JUNK_RE = /^(@eaDir|#recycle|@Recycle|\$RECYCLE\.BIN|System Volume Information|lost\+found|\.@__thumb|Thumbs\.db|Plex Versions|_UNPACK_.*|_FAILED_.*|_gsdata_|@transcode|TemporaryItems|Network Trash Folder)$/i;

/** Returns true for dotfiles and Synology/QNAP/Windows/macOS system junk folders that should never be scanned as media. */
export function isSystemJunkDir(name: string): boolean {
  return name.startsWith('.') || SYSTEM_JUNK_RE.test(name);
}

// ---------- Persistent Ignored Folders ----------

const IGNORED_SETTING = 'libraryImport.ignoredPaths';

export async function getIgnoredPaths(db: pg.Pool): Promise<string[]> {
  const list = (await getSetting<string[]>(db, IGNORED_SETTING)) ?? [];
  return [...new Set(list.map((p) => p.replace(/\/+$/, '')).filter(Boolean))].sort();
}

export async function addIgnoredPath(db: pg.Pool, rawPath: string): Promise<string[]> {
  const clean = rawPath.replace(/\/+$/, '');
  if (!clean || !isAbsolute(clean)) throw Object.assign(new Error('Use a full path starting with /'), { statusCode: 400 });
  const next = [...new Set([...(await getIgnoredPaths(db)), clean])].sort();
  await setSetting(db, IGNORED_SETTING, next);
  return next;
}

export async function removeIgnoredPath(db: pg.Pool, rawPath: string): Promise<string[]> {
  const clean = rawPath.replace(/\/+$/, '');
  const next = (await getIgnoredPaths(db)).filter((p) => p !== clean);
  await setSetting(db, IGNORED_SETTING, next);
  return next;
}

// ---------- Custom Glob Ignore Patterns ----------

const IGNORE_PATTERNS_SETTING = 'libraryImport.ignorePatterns';

export async function getIgnorePatterns(db: pg.Pool): Promise<string[]> {
  const list = (await getSetting<string[]>(db, IGNORE_PATTERNS_SETTING)) ?? [];
  return [...new Set(list.map((p) => p.trim()).filter(Boolean))].slice(0, 100);
}

export async function setIgnorePatterns(db: pg.Pool, patterns: string[]): Promise<string[]> {
  const clean = [...new Set(patterns.map((p) => p.trim()).filter((p) => p.length > 0 && p.length <= 160))].slice(0, 100);
  await setSetting(db, IGNORE_PATTERNS_SETTING, clean);
  return clean;
}

/** Compiles simple user glob patterns (`*` and `?`) into safe case-insensitive matchers. */
export function compileIgnorePatterns(patterns: string[]): RegExp[] {
  return patterns
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const escaped = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      return new RegExp(`^${escaped}$`, 'i');
    });
}

export function matchesIgnorePattern(nameOrRelPath: string, compiled: RegExp[]): boolean {
  if (!compiled.length) return false;
  const base = basename(nameOrRelPath);
  return compiled.some((re) => re.test(base) || re.test(nameOrRelPath));
}

// ---------- Plex / Jellyfin / Emby Match Rescue Index ----------

export type MediaServerHint = {
  serverName: string;
  serverKind: 'plex' | 'jellyfin' | 'emby';
  title: string;
  year: number | null;
  aliases: Alias[];
};

export type MediaServerIndex = {
  byPath: Map<string, MediaServerHint>;
  byBasename: Map<string, MediaServerHint | null>;
};

/**
 * Builds a local-path -> verified provider ID lookup from connected Plex/Jellyfin/Emby servers (`media_item`)
 * using each server's configured folder mappings (`fromServerPath`). Runs once per scan with zero extra API calls.
 */
export async function buildMediaServerIndex(db: pg.Pool, kind: ImportKind): Promise<MediaServerIndex> {
  const byPath = new Map<string, MediaServerHint>();
  const byBasename = new Map<string, MediaServerHint | null>();

  const servers = (await db.query<{
    id: string; kind: 'plex' | 'jellyfin' | 'emby'; name: string; settings: { folders?: FolderMapping[] };
  }>(`select id, kind, name, settings from media_server`).catch(() => ({ rows: [] }))).rows;
  if (!servers.length) return { byPath, byBasename };

  const serverById = new Map(servers.map((s) => [s.id, s]));
  const targetType = kind === 'movie' ? 'movie' : kind === 'series' ? 'show' : 'artist';

  const { rows: parents } = await db.query<{
    server_id: string; key: string; title: string; year: number | null;
    guids: { provider: string; namespace: string; value: string }[] | null;
    files: string[] | null;
  }>(
    `select server_id, key, title, year, guids, files from media_item where type = $1`,
    [targetType],
  ).catch(() => ({ rows: [] }));

  const childPathsByParent = new Map<string, string[]>();
  if (kind === 'series' || kind === 'music') {
    const childType = kind === 'series' ? 'episode' : 'track';
    const { rows: children } = await db.query<{ server_id: string; parent_key: string | null; files: string[] | null }>(
      `select server_id, parent_key, files from media_item where type = $1 and parent_key is not null and array_length(files, 1) > 0`,
      [childType],
    ).catch(() => ({ rows: [] }));
    for (const c of children) {
      const k = `${c.server_id}:${c.parent_key}`;
      const list = childPathsByParent.get(k) ?? [];
      for (const f of c.files ?? []) if (list.length < 10) list.push(f);
      childPathsByParent.set(k, list);
    }
  }

  const recordBasename = (name: string, hint: MediaServerHint) => {
    const k = name.toLowerCase();
    if (!k || k === '.' || k === '/') return;
    const prev = byBasename.get(k);
    if (prev === undefined) byBasename.set(k, hint);
    else if (prev && prev.aliases[0]?.value !== hint.aliases[0]?.value) byBasename.set(k, null); // ambiguous
  };

  for (const row of parents) {
    const srv = serverById.get(row.server_id);
    if (!srv) continue;
    const aliases = normalizeAliases((row.guids ?? []) as Parameters<typeof normalizeAliases>[0]);
    if (!aliases.length) continue;
    const hint: MediaServerHint = {
      serverName: srv.name,
      serverKind: srv.kind,
      title: row.title,
      year: row.year,
      aliases,
    };
    const maps = srv.settings?.folders ?? [];
    const rawPaths = [...(row.files ?? []), ...(childPathsByParent.get(`${row.server_id}:${row.key}`) ?? [])];
    for (const raw of rawPaths) {
      const local = fromServerPath(raw, maps).replace(/\/+$/, '');
      if (!local) continue;
      byPath.set(local, hint);
      const parentDir = dirname(local).replace(/\/+$/, '');
      if (parentDir && parentDir !== '/') {
        byPath.set(parentDir, hint);
        if (kind === 'movie') recordBasename(basename(parentDir), hint);
      }
      if (kind === 'series' || kind === 'music') {
        const grandDir = dirname(parentDir).replace(/\/+$/, '');
        if (grandDir && grandDir !== '/' && (SEASON_DIR_RE.test(basename(parentDir)) || kind === 'music')) {
          byPath.set(grandDir, hint);
          recordBasename(basename(grandDir), hint);
        } else if (parentDir && parentDir !== '/') {
          recordBasename(basename(parentDir), hint);
        }
      }
    }
  }

  return { byPath, byBasename };
}

export function lookupMediaServerHint(index: MediaServerIndex, item: Pick<DiscoveredItem, 'path' | 'name' | 'primaryFile'>): MediaServerHint | undefined {
  const cleanPath = item.path.replace(/\/+$/, '');
  const byExact = index.byPath.get(cleanPath) ?? (item.primaryFile ? index.byPath.get(item.primaryFile) : undefined);
  if (byExact) return byExact;
  const byBase = index.byBasename.get(item.name.toLowerCase());
  return byBase ?? undefined;
}

// ---------- Media Container / Audio Tag Inspection (ffprobe fallback) ----------

export type MediaTagInfo = {
  title?: string;
  year?: number;
  artist?: string;
  albumArtist?: string;
  album?: string;
  aliases: Alias[];
};

export type TagRunner = (filePath: string) => Promise<Record<string, string> | null>;
export type DurationRunner = (filePath: string) => Promise<number | null>;

const defaultDurationRunner: DurationRunner = async (filePath) => {
  if (!(await ffprobeAvailable())) return null;
  try {
    const { stdout } = await execFileAsync(
      resolveBin('ffprobe'),
      ['-v', 'quiet', '-print_format', 'json', '-show_entries', 'format=duration', '-protocol_whitelist', 'file', filePath],
      { timeout: 4000, maxBuffer: 64 * 1024 },
    );
    const dur = Number((JSON.parse(stdout) as { format?: { duration?: string } }).format?.duration);
    return Number.isFinite(dur) && dur > 60 ? Math.round(dur / 60) : null;
  } catch {
    return null;
  }
};

/** Reads a video file's duration in minutes via ffprobe (for runtime tie-breaking on ambiguous movies). */
export async function readMediaDurationMin(filePath: string, runner: DurationRunner = defaultDurationRunner): Promise<number | null> {
  return runner(filePath).catch(() => null);
}

const defaultTagRunner: TagRunner = async (filePath) => {
  if (!(await ffprobeAvailable())) return null;
  try {
    const { stdout } = await execFileAsync(
      resolveBin('ffprobe'),
      ['-v', 'quiet', '-print_format', 'json', '-show_entries', 'format_tags:stream_tags', '-protocol_whitelist', 'file', filePath],
      { timeout: 4000, maxBuffer: 512 * 1024 },
    );
    const data = JSON.parse(stdout) as { format?: { tags?: Record<string, string> }; streams?: { tags?: Record<string, string> }[] };
    const merged: Record<string, string> = {};
    for (const s of data.streams ?? []) {
      for (const [k, v] of Object.entries(s.tags ?? {})) {
        if (typeof v === 'string' && v.trim()) merged[k.toLowerCase()] = v.trim();
      }
    }
    for (const [k, v] of Object.entries(data.format?.tags ?? {})) {
      if (typeof v === 'string' && v.trim()) merged[k.toLowerCase()] = v.trim();
    }
    return Object.keys(merged).length ? merged : null;
  } catch {
    return null;
  }
};

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** Reads embedded MKV/MP4/FLAC/MP3 tags (title, year, artist, MusicBrainz/IMDb/TMDB IDs) via ffprobe. */
export async function readMediaTags(filePath: string, kind: ImportKind, runner: TagRunner = defaultTagRunner): Promise<MediaTagInfo | null> {
  const tags = await runner(filePath).catch(() => null);
  if (!tags) return null;
  const aliases: Alias[] = [];
  const seen = new Set<string>();
  const add = (provider: string, namespace: string, value: string) => {
    const v = value.trim();
    if (!v) return;
    const k = `${provider}:${namespace}:${v.toLowerCase()}`;
    if (!seen.has(k)) { seen.add(k); aliases.push({ provider, namespace, value: provider === 'imdb' || provider === 'musicbrainz' ? v.toLowerCase() : v }); }
  };

  if (kind === 'music') {
    for (const key of ['muse', 'museid', 'muse_id', 'muse id']) {
      const m = tags[key]?.match(/ms_(?:ar|al|tr)_[0-9A-HJKMNP-TV-Z]{26}/i);
      if (m) add('muse', m[0]!.toLowerCase().startsWith('ms_al_') ? 'album' : 'artist', normalizeMuseId(m[0]!));
    }
    for (const key of ['musicbrainz_albumartistid', 'musicbrainz album artist id', 'musicbrainz_artistid', 'musicbrainz artist id']) {
      const m = tags[key]?.match(new RegExp(UUID_RE, 'i'));
      if (m) add('musicbrainz', 'artist', m[0]!);
    }
    return {
      artist: tags.artist,
      albumArtist: tags.album_artist ?? tags.albumartist,
      album: tags.album,
      aliases,
    };
  }

  const ns = kind === 'movie' ? 'movie' : 'series';
  const tmdbNs = kind === 'movie' ? 'movie' : 'tv';
  for (const key of ['muse', 'museid', 'muse_id', 'muse id']) {
    const m = tags[key]?.match(/ms_(?:m|s)_[0-9A-HJKMNP-TV-Z]{26}/i);
    if (m) add('muse', ns, normalizeMuseId(m[0]!));
  }
  if (tags.tmdb && /^\d+$/.test(tags.tmdb)) add('tmdb', tmdbNs, tags.tmdb);
  if (tags.imdb && /^tt\d{6,10}$/i.test(tags.imdb)) add('imdb', ns, tags.imdb);
  if (tags.tvdb && /^\d+$/.test(tags.tvdb)) add('tvdb', ns, tags.tvdb);
  for (const field of [tags.comment, tags.description, tags.title]) {
    if (!field) continue;
    for (const a of extractEmbeddedIds(field, kind)) add(a.provider, a.namespace, a.value);
  }
  const rawTitle = tags.title?.trim();
  const cleanTitle = rawTitle && rawTitle.length >= 2 && !/^(title_t\d+|video|movie|disc\s*\d+|track\s*\d+)$/i.test(rawTitle) ? rawTitle : undefined;
  const dateStr = tags.date ?? tags.year ?? tags.creation_time ?? '';
  const ym = dateStr.match(/\b((?:19|20)\d{2})\b/);
  return {
    ...(cleanTitle ? { title: cleanTitle } : {}),
    ...(ym ? { year: Number(ym[1]) } : {}),
    aliases,
  };
}

// ---------- ID extraction (folder names, file names, .nfo files) ----------

/** Normalizes a MuseID to canonical casing (lowercase prefix + uppercase 26-char Crockford Base32 ULID suffix). */
function normalizeMuseId(raw: string): string {
  const m = /^(ms_(?:m|s|ar|al|tr|se|e|d|tk)_)([0-9A-HJKMNP-TV-Z]{26})$/i.exec(raw.trim());
  return m ? `${m[1]!.toLowerCase()}${m[2]!.toUpperCase()}` : raw.trim();
}

/** Extracts MuseID, TMDB, TVDB, IMDb, and MusicBrainz IDs embedded in folder or file names. */
export function extractEmbeddedIds(name: string, kind: ImportKind): Alias[] {
  const out: Alias[] = [];
  const seen = new Set<string>();
  const add = (provider: string, namespace: string, value: string) => {
    const k = `${provider}:${namespace}:${value.toLowerCase()}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ provider, namespace, value });
  };

  const museTag = name.match(/[{\[\(]muse(?:id)?[-_:=](ms_(?:m|s|ar|al|tr)_[0-9A-HJKMNP-TV-Z]{26})[}\]\)]/i);
  if (museTag) {
    const museNs = kind === 'movie' ? 'movie' : kind === 'series' ? 'series' : 'artist';
    add('muse', museNs, normalizeMuseId(museTag[1]!));
  }

  if (kind === 'music') {
    const mb = name.match(new RegExp(`[{\\[\\(](?:mb|mbid|musicbrainz)[-_:=]?(${UUID_RE})[}\\]\\)]`, 'i'));
    if (mb) add('musicbrainz', 'artist', mb[1]!.toLowerCase());
    return out;
  }

  const ns = kind === 'movie' ? 'movie' : 'series';
  const tmdbNs = kind === 'movie' ? 'movie' : 'tv';
  const tmdb = name.match(/[{\[\(]tmdb(?:id)?[-_:=](\d+)[}\]\)]/i);
  const tvdb = name.match(/[{\[\(]tvdb(?:id)?[-_:=](\d+)[}\]\)]/i);
  const imdb = name.match(/[{\[\(](?:imdb(?:id)?[-_:=])?(tt\d{6,10})[}\]\)]/i) ?? name.match(/(?<![a-z0-9])(tt\d{7,10})(?![a-z0-9])/i);
  if (tmdb) add('tmdb', tmdbNs, tmdb[1]!);
  if (tvdb) add('tvdb', ns, tvdb[1]!);
  if (imdb) add('imdb', ns, imdb[1]!.toLowerCase());
  return out;
}

export type NfoFacts = { aliases: Alias[]; title?: string; originalTitle?: string; year?: number };

/** Extracts external IDs and title/year from Kodi / Plex / Jellyfin / TinyMediaManager .nfo files. */
export function parseNfoContent(content: string, kind: ImportKind): NfoFacts {
  const aliases: Alias[] = [];
  const seen = new Set<string>();
  const add = (provider: string, namespace: string, value: string) => {
    const clean = value.trim();
    if (!clean) return;
    const k = `${provider}:${namespace}:${clean.toLowerCase()}`;
    if (seen.has(k)) return;
    seen.add(k);
    aliases.push({ provider, namespace, value: provider === 'imdb' || provider === 'musicbrainz' ? clean.toLowerCase() : clean });
  };

  if (kind === 'music') {
    for (const m of content.matchAll(/<uniqueid\b[^>]*type=["']([^"']+)["'][^>]*>\s*([^<]+?)\s*<\/uniqueid>/gi)) {
      const type = m[1]!.toLowerCase();
      const val = m[2]!.trim();
      if ((type === 'muse' || type === 'museid') && /^ms_(?:ar|al|tr)_[0-9A-HJKMNP-TV-Z]{26}$/i.test(val)) {
        add('muse', val.toLowerCase().startsWith('ms_al_') ? 'album' : 'artist', normalizeMuseId(val));
      }
    }
    const musicMuseTag = content.match(/<museid>\s*(ms_(?:ar|al|tr)_[0-9A-HJKMNP-TV-Z]{26})\s*<\/museid>/i);
    if (musicMuseTag) {
      const norm = normalizeMuseId(musicMuseTag[1]!);
      add('muse', norm.startsWith('ms_al_') ? 'album' : 'artist', norm);
    }
    const mbid = content.match(new RegExp(`<musicbrainzartistid>\\s*(${UUID_RE})\\s*</musicbrainzartistid>`, 'i'))
      ?? content.match(new RegExp(`musicbrainz\\.org/artist/(${UUID_RE})`, 'i'));
    if (mbid) add('musicbrainz', 'artist', mbid[1]!);
    const title = content.match(/<name>\s*([^<]{1,200})\s*<\/name>/i)?.[1]?.trim();
    return { aliases, ...(title ? { title: decodeXml(title) } : {}) };
  }

  const ns = kind === 'movie' ? 'movie' : 'series';
  const tmdbNs = kind === 'movie' ? 'movie' : 'tv';

  for (const m of content.matchAll(/<uniqueid\b[^>]*type=["']([^"']+)["'][^>]*>\s*([^<]+?)\s*<\/uniqueid>/gi)) {
    const type = m[1]!.toLowerCase();
    const val = m[2]!.trim();
    if ((type === 'muse' || type === 'museid') && /^ms_(?:m|s|ar|al|tr)_[0-9A-HJKMNP-TV-Z]{26}$/i.test(val)) add('muse', ns, normalizeMuseId(val));
    else if (type === 'tmdb' && /^\d+$/.test(val)) add('tmdb', tmdbNs, val);
    else if (type === 'tvdb' && /^\d+$/.test(val)) add('tvdb', ns, val);
    else if (type === 'imdb' && /^tt\d{6,10}$/i.test(val)) add('imdb', ns, val);
  }
  const museTag = content.match(/<museid>\s*(ms_(?:m|s)_[0-9A-HJKMNP-TV-Z]{26})\s*<\/museid>/i);
  if (museTag) add('muse', ns, normalizeMuseId(museTag[1]!));
  const tmdbTag = content.match(/<tmdbid>\s*(\d+)\s*<\/tmdbid>/i)
    ?? content.match(/themoviedb\.org\/(?:movie|tv)\/(\d+)/i);
  if (tmdbTag) add('tmdb', tmdbNs, tmdbTag[1]!);

  const tvdbTag = content.match(/<tvdbid>\s*(\d+)\s*<\/tvdbid>/i)
    ?? content.match(/thetvdb\.com\/[^"'\s<>]*?(?:[?&]id=|series\/)(\d+)/i);
  if (tvdbTag) add('tvdb', ns, tvdbTag[1]!);

  const imdbTag = content.match(/<(?:imdbid|imdb)>\s*(tt\d{6,10})\s*<\/(?:imdbid|imdb)>/i)
    ?? content.match(/<id>\s*(tt\d{6,10})\s*<\/id>/i)
    ?? content.match(/imdb\.com\/title\/(tt\d{6,10})/i);
  if (imdbTag) add('imdb', ns, imdbTag[1]!);

  // Bare <id>12345</id> in tvshow.nfo is historically TVDB (Kodi convention) when numeric.
  if (kind === 'series' && !aliases.some((a) => a.provider === 'tvdb')) {
    const bareId = content.match(/<id>\s*(\d{4,8})\s*<\/id>/i);
    if (bareId) add('tvdb', 'series', bareId[1]!);
  }

  const title = content.match(/<title>\s*([^<]{1,200})\s*<\/title>/i)?.[1]?.trim();
  const originalTitle = content.match(/<originaltitle>\s*([^<]{1,200})\s*<\/originaltitle>/i)?.[1]?.trim();
  const yearStr = content.match(/<year>\s*((?:19|20)\d{2})\s*<\/year>/i)?.[1]
    ?? content.match(/<(?:premiered|releasedate)>\s*((?:19|20)\d{2})/i)?.[1];
  return {
    aliases,
    ...(title ? { title: decodeXml(title) } : {}),
    ...(originalTitle ? { originalTitle: decodeXml(originalTitle) } : {}),
    ...(yearStr ? { year: Number(yearStr) } : {}),
  };
}

const decodeXml = (s: string) =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");

async function readFolderNfo(dir: string, kind: ImportKind, sampleFile?: string): Promise<NfoFacts> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const nfos = entries.filter((e) => e.isFile() && /\.nfo$/i.test(e.name)).map((e) => e.name);
  if (!nfos.length) return { aliases: [] };
  const preferred = kind === 'series' ? ['tvshow.nfo'] : kind === 'music' ? ['artist.nfo'] : ['movie.nfo'];
  if (sampleFile) preferred.unshift(`${basename(sampleFile, extname(sampleFile))}.nfo`);
  nfos.sort((a, b) => {
    const ia = preferred.findIndex((p) => p.toLowerCase() === a.toLowerCase());
    const ib = preferred.findIndex((p) => p.toLowerCase() === b.toLowerCase());
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  for (const name of nfos.slice(0, 2)) {
    const full = join(dir, name);
    const s = await stat(full).catch(() => undefined);
    if (!s || s.size > NFO_MAX_BYTES) continue;
    const text = await readFile(full, 'utf8').catch(() => '');
    const parsed = parseNfoContent(text, kind);
    if (parsed.aliases.length || parsed.title) return parsed;
  }
  return { aliases: [] };
}

// ---------- Title cleaning, normalization & multi-signal scoring ----------

const COUNTRY_TAGS: Record<string, string> = {
  us: 'US', usa: 'US', uk: 'GB', gb: 'GB', au: 'AU', aus: 'AU', ca: 'CA', can: 'CA',
  nz: 'NZ', jp: 'JP', jpn: 'JP', kr: 'KR', kor: 'KR', de: 'DE', fr: 'FR', es: 'ES',
  it: 'IT', se: 'SE', no: 'NO', dk: 'DK', nl: 'NL', ie: 'IE', in: 'IN',
};

const ROMAN_MAP: Record<string, string> = {
  ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9', x: '10', xi: '11', xii: '12',
};

const ARABIC_TO_ROMAN: Record<string, string> = {
  '2': 'II', '3': 'III', '4': 'IV', '5': 'V', '6': 'VI', '7': 'VII', '8': 'VIII', '9': 'IX', '10': 'X', '11': 'XI', '12': 'XII',
};

const WORD_NUM: Record<string, string> = {
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
};

const NUM_TO_WORD: Record<string, string> = {
  '1': 'One', '2': 'Two', '3': 'Three', '4': 'Four', '5': 'Five', '6': 'Six', '7': 'Seven', '8': 'Eight', '9': 'Nine', '10': 'Ten',
};

const SEQUEL_LABEL_RE = /(?:^|[\s:–—-])(?:part|pt\.?|chapter|vol\.?|volume|episode|ep\.?|book|act)\s+$/i;

/**
 * Generates bidirectional sequel numeral variants for search queries:
 * - "Superman 2" -> ["Superman II"]
 * - "Superman II" -> ["Superman 2"]
 * - "Dune: Part 2" -> ["Dune: Part II", "Dune: Part Two"]
 * - "Dune: Part Two" -> ["Dune: Part 2", "Dune: Part II"]
 * Never converts leading numbers ("12 Angry Men", "8 Mile") or lowercase "v" ("Batman v Superman").
 */
export function numeralVariantQueries(title: string): string[] {
  const out: string[] = [];
  const push = (cand: string) => {
    const t = cand.replace(/\s+/g, ' ').trim();
    if (t && t.toLowerCase() !== title.trim().toLowerCase() && !out.some((x) => x.toLowerCase() === t.toLowerCase())) {
      out.push(t);
    }
  };

  // 1. Arabic sequel number (2..12) -> Roman (II..XII) and word form after Part/Chapter/Vol/Book/Act
  const toRoman = title.replace(/\b(1[0-2]|[2-9])\b/g, (full, num: string, offset: number) => {
    if (offset === 0) return full;
    const prevChar = title[offset - 1] ?? '';
    if (/[$#:./]/.test(prevChar)) return full;
    const nextChar = title[offset + full.length] ?? '';
    if (nextChar === ':' && /^\d/.test(title.slice(offset + full.length + 1))) return full; // time like 2:30
    return ARABIC_TO_ROMAN[num] ?? full;
  });
  push(toRoman);

  const toWord = title.replace(/\b(10|[1-9])\b/g, (full, num: string, offset: number) => {
    if (offset === 0) return full;
    const before = title.slice(0, offset);
    if (!SEQUEL_LABEL_RE.test(before)) return full;
    return NUM_TO_WORD[num] ?? full;
  });
  push(toWord);

  // 2. Roman sequel numeral (II..XII) -> Arabic (2..12) and word form after Part/Chapter/Vol/Book/Act
  const toArabicFromRoman = title.replace(/\b(XII|XI|IX|VIII|VII|VI|IV|III|II|V|X)\b/gi, (full, rom: string, offset: number) => {
    if (offset === 0) return full;
    const lower = rom.toLowerCase();
    // Single-letter V / X: only swap when uppercase and at end, before punctuation, or after Part/Vol/Chapter (not "Batman v Superman").
    if (lower === 'v' || lower === 'x') {
      if (rom !== rom.toUpperCase()) return full;
      const before = title.slice(0, offset);
      const after = title.slice(offset + full.length);
      if (!SEQUEL_LABEL_RE.test(before) && !/^\s*(?:$|[:–—-])/.test(after)) return full;
    }
    return ROMAN_MAP[lower] ?? full;
  });
  push(toArabicFromRoman);

  // 3. Spelled sequel number after Part/Chapter/Vol/Book/Act ("Dune: Part Two" -> "Dune: Part 2", "Dune: Part II")
  const toArabicFromWord = title.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/gi, (full, word: string, offset: number) => {
    if (offset === 0) return full;
    const before = title.slice(0, offset);
    if (!SEQUEL_LABEL_RE.test(before)) return full;
    return WORD_NUM[word.toLowerCase()] ?? full;
  });
  if (toArabicFromWord !== title) {
    push(toArabicFromWord);
    const toRomanFromWord = toArabicFromWord.replace(/\b(1[0-2]|[2-9])\b/g, (full, num: string, offset: number) => {
      if (offset === 0) return full;
      const before = toArabicFromWord.slice(0, offset);
      if (!SEQUEL_LABEL_RE.test(before)) return full;
      return ARABIC_TO_ROMAN[num] ?? full;
    });
    push(toRomanFromWord);
  }

  return out;
}

const EDITION_NOISE = /\b(?:extended(?:\s+cut|\s+edition)?|director'?s?\s+cut|final\s+cut|theatrical(?:\s+cut|\s+edition)?|unrated|remastered|imax|criterion|special\s+edition|ultimate\s+edition|collector'?s?\s+edition|(?:\d+(?:st|nd|rd|th)\s+)?anniversary(?:\s+edition)?|open\s+matte|uncut|complete(?:\s+series|\s+collection)?|multi|dual[\s._-]*audio|proper|repack(?:\s*\d+)?|internal)\b/gi;
const TECH_NOISE = /\b(?:2160p|1080p|720p|576p|480p|4k|uhd|hdr10(?:\+|[\s._-]*plus)?|hdr|dv|dovi|dolby[\s._-]*vision|remux|blu-?ray|bdrip|brrip|web-?dl|webrip|hdrip|hdtv|dvdrip|x265|x264|h\.?265|h\.?264|hevc|avc|av1|xvid|divx|10[\s._-]*bit|8[\s._-]*bit|truehd|atmos|dts-?hd(?:\s*ma)?|dts-?x|dts|ddp?\d\.\d|ac3|aac|flac|upscaled|reseed|eng(?:lish)?\s+subs?|amzn|nf|dsnp|atvp|hmax)\b/gi;
// Split-file markers ("- Part 2 of 2", "Part 1/2", "CD1", "Disc 2", or hyphen-glued "-part1"/"-part2").
// Leaves real sequel titles ("Dune: Part Two", "Part 2") intact.
const SPLIT_PART_NOISE = /(?:(?:\s*[-–—]\s*|\s+)(?:(?:part|pt\.?|disc|disk|cd|dvd)\s*\d+\s*(?:of|\/)\s*\d+|(?:disc|disk|cd|dvd)\s*[._-]?\s*\d+)|-(?:part|pt|disc|disk|cd)\d+)\s*$/i;
// Unambiguous collection/playlist order prefixes ("8b. ", "01. ", "02 - ", "3) ", "054)Title", "(04) ", "#5 ", "01 ", "8b ").
// Never strips 4-digit years ("1917", "2001"), "007", "3D"/"4K"/"8K", ordinals ("2nd", "3rd"), or plain-space titles ("12 Angry Men", "8 Mile").
const EXPLICIT_ORDER_PREFIX_RE = /^(?:\s*#\s*\d{1,3}[a-z]?(?:[.)]|\s*[-–—])?\s+|\s*\(\s*#?\d{1,3}[a-z]?\s*\)\s+|\s*(?!3d\b|4k\b|8k\b|007\b)\d{1,3}[a-z]?(?:\.\s+|\)\s*|\s+[-–—]\s+)|\s*(?!007\b)0\d{1,2}[a-z]?[\s._-]+|\s*(?!3d\b|4k\b|8k\b)\d{1,3}[a-z][\s._-]+)/i;
// TV multi-season / complete-series pack suffixes in show folder names (e.g. "Season 1-4 S01-04 + Specials", "The Complete ORIGINAL TV Series, Season 1,2,3,4 and Movie").
const TV_PACK_FOLDER_NOISE = /(?:\s*[-–—,]\s*|\s+)(?:(?:the\s+)?complete(?:\s+(?:original|animated))?\s+(?:tv\s+)?(?:series|seasons?)(?:\b.*)?|(?:season|seasons)\s+\d+(?:\s*(?:[-–—,]|and|to)\s*\d+)*(?:\s+s\d{1,2}(?:[-–—]s?\d{1,2})?)?(?:\s*(?:\+|and)\s*(?:specials?|extras?|movies?|ova))?.*|s\d{1,2}\s*[-–—]\s*s?\d{1,2}(?:\s*(?:\+|and)\s*(?:specials?|extras?|movies?|ova))?.*|,\s*s\d{1,2}\b.*)|\s*\+\s*(?:specials?|extras?|movies?|ova)\b.*$/i;
const LOOSE_LEADING_NUMBER_RE = /^\s*(?!007\b)\d{1,3}\s+(.+)$/;
// Explicit numbered movie-pack prefixes: "Disney Classic - 13 - Alice In Wonderland", "MCU - 01 - Iron Man",
// "Disney Classic #13 - Alice In Wonderland", "Disney Classic (13) - Alice In Wonderland".
const PACK_INDEX_PREFIX_RE = /^\s*([^[\](){}\n]{2,60}?)(?:\s+[-–—]\s+#?\d{1,3}[a-z]?\s+[-–—]\s+|\s+#\d{1,3}[a-z]?\s+[-–—]\s+|\s+\(\s*#?\d{1,3}[a-z]?\s*\)\s+[-–—]\s+)(.+)$/i;
// Known studio, TV network, streamer, and category pack prefixes — safe with BOTH tight ("Hallmark-Title") and spaced ("Hallmark - Title") hyphens.
const PACK_KNOWN_STUDIO_PREFIX_RE = /^\s*(?:(?:walt\s+disney|disney\+?|pixar|dreamworks|studio\s+ghibli|ghibli|marvel|mcu|dceu|criterion|a24|warner\s+bros\.?|universal|sony|national\s+geographic|imax|007|james\s+bond|hallmark(?:\s+(?:channel|movies(?:\s*&\s*mysteries)?|originals?))?|lifetime(?:\s+(?:movies?|originals?))?|ion(?:\s+(?:television|tv))?|abc\s+family|freeform|uptv|gac(?:\s+family)?|great\s+american\s+family|syfy|hbo(?:\s+max)?|showtime|netflix|amazon|hulu|apple\s+tv\+?|paramount\+?|peacock|lionsgate|miramax|blumhouse|shudder|tubi|cartoon\s+network|nickelodeon|movies?|films?|specials?|tv\s+movies?|hc\s+[a-z]{2}\s+subs?)(?:\s+(?:animated|animation|classic|classics|short|shorts|film|films|movie|movies|collection|pack|anthology|cinematic\s+universe|universe|studios?|originals?|pictures))?)\s*[-–—]\s*(.+)$/i;
// Short uppercase network/studio acronyms with tight or spaced hyphen (e.g. "UP-Title", "NBC-Title", "DC-Title").
// Case-sensitive so ordinary title words ("Up", "Fox") are never falsely stripped unless uppercase or spaced.
const PACK_UPPER_NETWORK_PREFIX_RE = /^\s*(?:UP|GMC|DC|ABC|CBS|NBC|PBS|BBC|FOX|HBO|ION|TCM|MGM|ESPN)\s*[-–—]\s*(.+)$/;
// Generic unnumbered collection prefixes — require a spaced dash (" - ") so hyphenated titles like "Scooby-Doo" or "Spider-Man" are never split.
const PACK_GENERIC_COLLECTION_PREFIX_RE = /^\s*(?:(?:dc|fox|bbc)\s+[-–—]\s+|[^-–—\n]{2,45}?\b(?:collection|pack|anthology|box[\s-]?set|trilogy|quadrilogy|classics|top\s+\d+|best\s+of\b[^-–—\n]{0,25})\s+[-–—]\s+)(.+)$/i;
// Trailing video file extensions when users paste full filenames into search or folder parsers.
const TRAILING_VIDEO_EXT_RE = /\.(?:mkv|mp4|m4v|avi|mov|wmv|ts|m2ts|flv|webm|mpg|mpeg|iso)$/i;
// Trailing standalone genre tag suffixes (e.g. "Title - Horror", "Title - Animation", "Title - Sci-Fi/Thriller").
// Requires a spaced dash (" - ") and matches only standalone genre tags at the end so real subtitles ("Adventure Awaits") stay untouched.
const GENRE_TOKEN = '(?:horror|comedy|action|drama|thriller|sci-?fi|science\\s+fiction|fantasy|romance|western|mystery|crime|animation|animated|family|documentary|musical|adventure|anime|classic|biopic|noir|slasher|suspense|holiday|christmas|war|sports?)';
const TRAILING_GENRE_SUFFIX_RE = new RegExp(`\\s+[-–—]\\s+${GENRE_TOKEN}(?:\\s*[\\/&,+]\\s*${GENRE_TOKEN})*\\s*$`, 'i');

/** Strips trailing standalone genre tags like ` - Horror`, ` - Animation`, or ` - Sci-Fi/Thriller`. */
export function stripTrailingGenreSuffix(s: string): { stripped: string; hadSuffix: boolean } {
  if (!TRAILING_GENRE_SUFFIX_RE.test(s)) return { stripped: s, hadSuffix: false };
  const stripped = s.replace(TRAILING_GENRE_SUFFIX_RE, '').trim();
  if (stripped.length < 2 || !/[a-z]{2}/i.test(stripped)) return { stripped: s, hadSuffix: false };
  return { stripped, hadSuffix: true };
}

/** Strips movie-pack / network / franchise-collection prefixes (e.g. `Disney Classic - 13 - Alice In Wonderland` or `Hallmark-Hats Off to Christmas!`). */
export function stripMoviePackPrefix(s: string): { stripped: string; hadPrefix: boolean; packName?: string } {
  const m1 = s.match(PACK_INDEX_PREFIX_RE);
  if (m1) {
    const pack = m1[1]!.trim();
    const rest = m1[2]!.trim();
    if (/[a-z]{2}/i.test(rest)) {
      return { stripped: rest, hadPrefix: true, packName: pack };
    }
  }
  const m2 = s.match(PACK_KNOWN_STUDIO_PREFIX_RE)
    ?? s.match(PACK_UPPER_NETWORK_PREFIX_RE)
    ?? s.match(PACK_GENERIC_COLLECTION_PREFIX_RE);
  if (m2) {
    const rest = m2[1]!.trim();
    if (/[a-z]{2}/i.test(rest)) {
      return { stripped: rest, hadPrefix: true };
    }
  }
  return { stripped: s, hadPrefix: false };
}

/**
 * Fallback helper for custom pack/network prefixes not in the known studio list
 * (e.g. "80s Sci-Fi - Blade Runner" or "CustomLabel-Hats Off to Christmas!").
 * Only invoked when primary matching fails; tight hyphens require a multi-word remainder
 * so hyphenated titles like "Spider-Man" or "Half-Life" are never split.
 */
export function extractAfterDashFallback(title: string): string | null {
  const spacedParts = title.split(/\s+[-–—]\s+/).map((p) => p.trim()).filter(Boolean);
  if (spacedParts.length >= 2) {
    const afterDash = stripOrderPrefix(spacedParts.at(-1)!).stripped;
    if (afterDash.length >= 3 && /[a-z]{2}/i.test(afterDash) && afterDash.toLowerCase() !== title.toLowerCase()) {
      return afterDash;
    }
  }
  const tight = title.match(/^[^-–—\n]{2,30}?[-–—](.+)$/);
  if (tight) {
    const afterDash = stripOrderPrefix(tight[1]!.trim()).stripped;
    if (afterDash.length >= 4 && /\S+\s+\S+/.test(afterDash) && /[a-z]{2}/i.test(afterDash) && afterDash.toLowerCase() !== title.toLowerCase()) {
      return afterDash;
    }
  }
  return null;
}

/** Strips trailing split-file markers like `- Part 2 of 2`, `Part 1/2`, `CD1`, or `Disc 2`. */
export function stripSplitPartSuffix(s: string): string {
  return s.replace(SPLIT_PART_NOISE, '').replace(/\s*[-–—]\s*$/, '').trim();
}

/** Strips unambiguous leading numbered collection/order prefixes (`8b. `, `01. `, `02 - `, `(03) `, `#4 `, `01 `). */
export function stripOrderPrefix(s: string): { stripped: string; hadPrefix: boolean } {
  const m = s.match(EXPLICIT_ORDER_PREFIX_RE);
  if (!m) return { stripped: s, hadPrefix: false };
  const rest = s.slice(m[0].length).trim();
  if (!/[a-z]{2}/i.test(rest)) return { stripped: s, hadPrefix: false };
  return { stripped: rest, hadPrefix: true };
}

/** Extracts a valid release year embedded inside a mixed parenthesized/bracketed group like `(2021 - 1080p BluRay)`. */
function extractYearFromGroup(inner: string, maxYear: number): number | null {
  const t = inner.trim();
  const m = t.match(/^((?:19|20)\d{2})(?:$|[\s,–—/|-]+)/)
    ?? t.match(/(?:^|[\s,–—/|-]+)((?:19|20)\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  return y >= 1900 && y <= maxYear ? y : null;
}

/** Moves trailing articles ("Godfather, The" → "The Godfather") back to the front. */
export function fixTrailingArticle(s: string): string {
  const m = s.match(/^(.+?),\s*(the|a|an)$/i);
  return m ? `${m[2]} ${m[1]}` : s;
}

export type ExtractedMeta = {
  title: string;
  year: number | null;
  country: string | null;
  altTitles: string[];
};

/**
 * Extracts a clean searchable title, release year, country disambiguator, and alternate titles
 * from a messy folder name and optional primary media filename.
 */
export function extractFolderMeta(rawName: string, kind: ImportKind, sampleFile?: string): ExtractedMeta {
  if (kind === 'music') {
    const clean = fixTrailingArticle(
      rawName
        .replace(/_[A-Za-z0-9-]+_(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2}-\d{6}-\d{4}_Conflict$/i, '')
        .replace(/[{[][^}\]]*[}\]]/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    );
    return { title: clean || rawName, year: null, country: null, altTitles: [] };
  }

  let country: string | null = null;
  const altTitles: string[] = [];
  const maxYear = new Date().getFullYear() + 2;

  let work = rawName
    .replace(TRAILING_VIDEO_EXT_RE, '')
    .replace(/[{\[](?:tmdb|tvdb|imdb|mb|mbid|musicbrainz)(?:id)?[-_:=][^}\]]+[}\]]/gi, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .trim();
  const leadingBracketMatch = work.match(/^\[([^\]]+)\]\s+(.+)$/);
  if (leadingBracketMatch && /[a-z]/i.test(leadingBracketMatch[2]!.replace(/[(\[]\s*(?:19|20)\d{2}(?:\s*[-–—]\s*(?:(?:19|20)\d{2})?)?\s*[)\]]/g, ''))) {
    const tag = leadingBracketMatch[1]!.trim();
    // Preserve short alphanumeric bracketed title tokens (e.g. "[C] The Money of Soul and Possibility Control",
    // "[REC]") as an altTitle while stripping other bracketed prefixes cleanly.
    const isShortTitleToken = /^[A-Za-z0-9]{1,3}$/.test(tag) && !TECH_NOISE.test(tag);
    TECH_NOISE.lastIndex = 0;
    if (isShortTitleToken) {
      const rawBracketTitle = work
        .replace(/[(\[]\s*(?:19|20)\d{2}(?:\s*[-–—]\s*(?:(?:19|20)\d{2})?)?\s*[)\]]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (rawBracketTitle.length >= 2) altTitles.push(rawBracketTitle);
    }
    work = leadingBracketMatch[2]!.trim();
  } else {
    work = work.replace(/^\[[^\]]+\]\s*/, '');
  }
  let packRes = kind === 'movie' ? stripMoviePackPrefix(work) : { stripped: work, hadPrefix: false };
  const orderRes = stripOrderPrefix(packRes.stripped);
  work = orderRes.stripped;
  if (kind === 'movie' && !packRes.hadPrefix && orderRes.hadPrefix) {
    packRes = stripMoviePackPrefix(work);
    work = stripOrderPrefix(packRes.stripped).stripped;
  }

  work = work.replace(/\(([A-Za-z]{2,3})\)/g, (full, code: string) => {
    const mapped = COUNTRY_TAGS[code.toLowerCase()];
    if (mapped) {
      country = country ?? mapped;
      return ' ';
    }
    return full;
  });

  let year: number | null = null;
  const parenYears = [...work.matchAll(/[(\[]\s*((?:19|20)\d{2})(?:\s*[-–—]\s*(?:(?:19|20)\d{2})?)?\s*[)\]]/g)];
  if (parenYears.length) {
    const last = parenYears.at(-1)!;
    const candidateYear = Number(last[1]);
    if (candidateYear >= 1900 && candidateYear <= maxYear) {
      year = candidateYear;
      // A lone all-caps token or a "-Suffix" after "(year)" is a tag, never part of the title
      // ("Film (2010) TAG", "Film (2010) -Tag").  "Film (2010) - Final Cut" is left for the edition rules.
      const tail = work.slice(last.index + last[0].length);
      work = (work.slice(0, last.index) + ' ' + (/^\s*(?:(?=[A-Z0-9.-]*[A-Z])[A-Z0-9][A-Z0-9.-]{1,11}|-[A-Za-z0-9][A-Za-z0-9.]{1,11})\s*$/.test(tail) ? '' : tail)).trim();
    }
  }

  work = work.replace(/\(([^()]{1,80})\)/g, (_full, inner: string) => {
    const trimmed = inner.trim();
    const embeddedYear = extractYearFromGroup(trimmed, maxYear);
    if (year === null && embeddedYear !== null) year = embeddedYear;
    if (
      trimmed.length >= 2
      && !/^\d{4}$/.test(trimmed)
      && !/^#?\d{1,3}[a-z]?$/i.test(trimmed)
      && embeddedYear === null
      && !TECH_NOISE.test(trimmed)
      && !EDITION_NOISE.test(trimmed)
    ) {
      altTitles.push(fixTrailingArticle(trimmed));
    }
    TECH_NOISE.lastIndex = 0;
    EDITION_NOISE.lastIndex = 0;
    return ' ';
  });

  work = work.replace(/\[([^\]]*)\]/g, (_full, inner: string) => {
    if (year === null) {
      const embeddedYear = extractYearFromGroup(inner, maxYear);
      if (embeddedYear !== null) year = embeddedYear;
    }
    return ' ';
  });

  if (kind === 'series') {
    work = work.replace(TV_PACK_FOLDER_NOISE, ' ').trim();
  }

  const looksLikeRelease = /\.\d{4}\.|_\d{4}_|\b(?:2160p|1080p|720p|480p|bluray|web-?dl|webrip|hdrip|remux|hdtv|dvdrip|x264|x265|hevc|xvid|divx|ac3|s(?:(?:19|20)\d{2}|\d{1,2})e\d{1,4})\b/i.test(work);
  if (looksLikeRelease || year === null) {
    const parsed = parse(work);
    const parsedYearValid = parsed.year !== undefined && parsed.year >= 1900 && parsed.year <= maxYear;
    if (year === null && parsedYearValid && parsed.title.length >= 2) {
      // If the year was a bare trailing 4-digit number with no release tags (e.g. "Wonder Woman 1984"),
      // keep the full unstripped title as an altTitle so in-title years still match if year-filtered search misses.
      const bareTrailingYear = !looksLikeRelease && new RegExp(`\\s${parsed.year}\\s*$`).test(work.trim());
      if (bareTrailingYear) {
        const fullUnstripped = stripSplitPartSuffix(
          work.replace(EDITION_NOISE, ' ').replace(TECH_NOISE, ' ').replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim(),
        );
        if (fullUnstripped.length >= 4) altTitles.push(fixTrailingArticle(fullUnstripped));
      }
      year = parsed.year!;
      work = parsed.title;
    } else if (looksLikeRelease && parsed.title.length >= 2) {
      work = parsed.title;
    }
  }

  let clean = stripSplitPartSuffix(
    work
      .replace(EDITION_NOISE, ' ')
      .replace(TECH_NOISE, ' ')
      .replace(/[._]/g, ' ')
      .replace(/\s*[-–—,]\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  if (kind === 'series') {
    clean = clean.replace(TV_PACK_FOLDER_NOISE, '').replace(/\s*[-–—,]\s*$/, '').trim();
  }
  clean = stripOrderPrefix(clean).stripped;
  if (kind === 'movie') {
    const genreRes = stripTrailingGenreSuffix(clean);
    if (genreRes.hadSuffix) {
      // Preserve the unstripped title as an altTitle in case a real title legitimately ends with " - <Genre>".
      altTitles.push(fixTrailingArticle(clean));
      clean = genreRes.stripped;
    }
  }
  if (kind === 'movie' && packRes.packName && clean.length >= 2) {
    // Keep "<Franchise> <Title>" as an altTitle so franchise packs like "Harry Potter - 3 - Prisoner of Azkaban"
    // match "Harry Potter and the Prisoner of Azkaban" while studio packs like "Disney Classic - 13 - Alice In Wonderland"
    // match "Alice in Wonderland" directly on the primary title.
    altTitles.push(`${packRes.packName} ${clean}`.replace(/\s+/g, ' ').trim());
  }

  if (!clean) clean = rawName.replace(/[{\[][^}\]]*[}\]]/g, '').replace(/\((?:19|20)\d{2}\)/g, '').replace(/[._]/g, ' ').trim();

  clean = fixTrailingArticle(clean);

  const aka = clean.split(/\s+(?:\/|aka)\s+/i).map((s) => s.trim()).filter(Boolean);
  if (aka.length > 1) {
    clean = fixTrailingArticle(aka[0]!);
    for (const extra of aka.slice(1)) altTitles.push(fixTrailingArticle(extra));
  }

  if (sampleFile) {
    const sampleStem = basename(sampleFile, extname(sampleFile));
    const sampleMeta = extractFolderMeta(sampleStem, kind);
    const fileTitle = sampleMeta.title;
    if (fileTitle.length >= 3 && !/^(movie|video|film|disc\s*\d|cd\s*\d|part\s*\d|s\d+e\d+|title\s*t\d+)$/i.test(fileTitle)) {
      if (canonicalize(fileTitle) !== canonicalize(clean)) altTitles.push(fileTitle);
      if (year === null && sampleMeta.year !== null) year = sampleMeta.year;
    }
  }

  const dedupedAlts = [...new Set(altTitles.filter((t) => t.length >= 2 && canonicalize(t) !== canonicalize(clean)))];
  return { title: clean, year, country, altTitles: dedupedAlts };
}

/** Canonical form for robust comparison: strips diacritics, normalizes &, roman numerals, and spelled sequel numbers. */
export function canonicalize(s: string): string {
  const base = s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[&+]/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const tokens = base.split(/\s+/).filter(Boolean).map((tok, idx, arr) => {
    if (idx > 0 && ROMAN_MAP[tok]) return ROMAN_MAP[tok]!;
    if (idx > 0 && /^(part|pt|chapter|vol|volume|episode|ep|book|act)$/.test(arr[idx - 1]!) && WORD_NUM[tok]) return WORD_NUM[tok]!;
    return tok;
  });
  return tokens.join(' ');
}

const stripArticle = (canon: string) => canon.replace(/^(?:the|a|an)\s+/, '');
const compact = (canon: string) => canon.replace(/\s+/g, '');

function sequelNumbers(canon: string): string[] {
  const toks = canon.split(' ');
  const out: string[] = [];
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i]!;
    if (/^\d{1,2}$/.test(t) && Number(t) >= 2 && Number(t) <= 20) {
      if (i === toks.length - 1 || /^(part|pt|chapter|vol|volume|episode|ep|season|book)$/.test(toks[i - 1]!)) {
        out.push(t);
      }
    }
  }
  return out;
}

function diceBigrams(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      m.set(bg, (m.get(bg) ?? 0) + 1);
    }
    return m;
  };
  const ma = bigrams(a);
  const mb = bigrams(b);
  let hits = 0;
  for (const [bg, ca] of ma) hits += Math.min(ca, mb.get(bg) ?? 0);
  return (2 * hits) / (a.length - 1 + (b.length - 1));
}

function levenshteinSim(a: string, b: string): number {
  if (a === b) return 1;
  const n = a.length;
  const m = b.length;
  if (!n || !m) return 0;
  if (Math.abs(n - m) > Math.max(n, m) * 0.6) return 0;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  let curr = new Array<number>(m + 1);
  for (let i = 1; i <= n; i++) {
    curr[0] = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return 1 - prev[m]! / Math.max(n, m);
}

/** Similarity in [0, 1] between two titles using canonical, compact, token, bigram, and edit-distance signals. */
export function titleSimilarity(rawA: string, rawB: string): number {
  const a = canonicalize(rawA);
  const b = canonicalize(rawB);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (compact(a) === compact(b)) return 0.98;
  const aa = stripArticle(a);
  const bb = stripArticle(b);
  if (aa === bb) return 0.97;
  if (compact(aa) === compact(bb)) return 0.95;

  const ta = new Set(aa.split(' ').filter(Boolean));
  const tb = new Set(bb.split(' ').filter(Boolean));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const jaccard = inter / (ta.size + tb.size - inter);
  const containment = inter / Math.min(ta.size, tb.size);
  const dice = diceBigrams(aa, bb);
  const lev = levenshteinSim(aa, bb);

  let sim = jaccard * 0.42 + dice * 0.34 + lev * 0.24;
  if (containment === 1 && Math.min(ta.size, tb.size) >= 2) {
    const ratio = Math.min(aa.length, bb.length) / Math.max(aa.length, bb.length);
    sim = Math.max(sim, 0.62 + ratio * 0.32);
  }
  return Math.min(1, sim);
}

export type TmdbSearchRow = {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  overview?: string;
  popularity?: number;
  vote_count?: number;
  vote_average?: number;
  runtime?: number | null;
  origin_country?: string[];
  number_of_seasons?: number | null;
  number_of_episodes?: number | null;
  seasons?: { season_number?: number; episode_count?: number }[];
};

export function scoreTmdbCandidate(
  query: { title: string; altTitles: string[]; year: number | null; country: string | null; nfoTitle?: string | null; nfoYear?: number | null },
  cand: TmdbSearchRow,
  kind: 'movie' | 'series',
  extraCandidateTitles: string[] = [],
): { score: number; titleSim: number; yearDelta: number | null; signals: string[] } {
  const candTitle = cand.title ?? cand.name ?? '';
  const candOrig = cand.original_title ?? cand.original_name ?? '';
  const candYearStr = (cand.release_date || cand.first_air_date || '').slice(0, 4);
  const candYear = /^\d{4}$/.test(candYearStr) ? Number(candYearStr) : null;

  const queryTitles = [
    { text: query.title, weight: 1.0, label: 'folder' },
    ...(query.nfoTitle ? [{ text: query.nfoTitle, weight: 1.0, label: 'nfo' }] : []),
    ...query.altTitles.map((text) => ({ text, weight: 0.97, label: 'alt' })),
  ];
  const candTitles = [
    { text: candTitle, isAlt: false },
    ...(candOrig && candOrig !== candTitle ? [{ text: candOrig, isAlt: false }] : []),
    ...extraCandidateTitles.map((text) => ({ text, isAlt: true })),
  ].filter((c) => Boolean(c.text));

  let bestSim = 0;
  let bestQuery = query.title;
  let bestCand = candTitle;
  let usedAlt = false;
  let usedCandAlt = false;

  for (const qt of queryTitles) {
    for (const ct of candTitles) {
      const s = titleSimilarity(qt.text, ct.text) * qt.weight;
      if (s > bestSim) {
        bestSim = s;
        bestQuery = qt.text;
        bestCand = ct.text;
        usedAlt = qt.label === 'alt';
        usedCandAlt = ct.isAlt;
      }
    }
  }

  let score = bestSim * 65;
  const signals: string[] = [];
  if (usedCandAlt && bestSim >= 0.9) signals.push('Alternative title');
  else if (bestSim >= 0.96) signals.push(usedAlt ? 'Filename/alt title match' : 'Exact title');
  else if (bestSim >= 0.8) signals.push('Strong title match');

  const qSeq = sequelNumbers(canonicalize(bestQuery));
  const cSeq = sequelNumbers(canonicalize(bestCand));
  if ((qSeq.length || cSeq.length) && qSeq.join(',') !== cSeq.join(',')) {
    score -= 28;
    signals.push('Sequel mismatch');
  }

  const effectiveYear = query.year ?? query.nfoYear ?? null;
  // When the year itself is literally part of both query and candidate titles (e.g. "Wonder Woman 1984 (2020)"),
  // don't penalize the candidate for a release-year delta against the title's embedded year.
  const yearIsInTitle = effectiveYear !== null
    && new RegExp(`\\b${effectiveYear}\\b`).test(bestQuery)
    && new RegExp(`\\b${effectiveYear}\\b`).test(bestCand);
  let yearDelta: number | null = null;
  if (effectiveYear !== null && candYear !== null && !yearIsInTitle) {
    yearDelta = Math.abs(effectiveYear - candYear);
    if (yearDelta === 0) {
      score += 25;
      signals.push('Exact year');
    } else if (yearDelta === 1) {
      score += 17;
      signals.push('Year ±1');
    } else if (yearDelta === 2) {
      score += 5;
      signals.push('Year ±2');
    } else if (yearDelta <= 5) {
      score -= 16;
    } else {
      score -= 26;
    }
  } else if ((effectiveYear === null || yearIsInTitle) && candYear !== null) {
    score += 4;
  }

  if (query.country && cand.origin_country?.length) {
    if (cand.origin_country.includes(query.country)) {
      score += 15;
      signals.push(`Country (${query.country})`);
    } else {
      score -= 24;
      signals.push(`Country conflict (${cand.origin_country[0]})`);
    }
  }

  const votes = cand.vote_count ?? 0;
  const pop = cand.popularity ?? 0;
  const popBonus = Math.min(10, Math.log10(votes + 1) * 2.1 + Math.log10(pop + 1) * 1.1);
  score += popBonus;
  if (effectiveYear === null && votes === 0 && pop < 1) score -= 8;
  if (kind === 'series' && bestSim < 0.6) score -= 10;

  return { score: Math.max(0, Math.min(100, Math.round(score))), titleSim: bestSim, yearDelta, signals };
}

function toTmdbCandidate(cand: TmdbSearchRow, kind: 'movie' | 'series', score: number): MatchCandidate {
  const ns = kind === 'movie' ? 'movie' : 'tv';
  const date = cand.release_date || cand.first_air_date || '';
  const title = cand.title ?? cand.name ?? 'Untitled';
  const originalTitle = cand.original_title ?? cand.original_name ?? null;
  const rating = cand.vote_average && (cand.vote_count ?? 1) > 0 ? Math.round(cand.vote_average * 10) / 10 : null;
  return {
    provider: 'tmdb',
    id: String(cand.id),
    title,
    originalTitle: originalTitle && originalTitle !== title ? originalTitle : null,
    year: /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null,
    posterPath: cand.poster_path ?? null,
    overview: cand.overview ? cand.overview.slice(0, 240) : null,
    rating,
    countries: cand.origin_country ?? [],
    score,
    aliases: [{ provider: 'tmdb', namespace: ns, value: String(cand.id) }],
  };
}

// ---------- Multi-stage TMDB, TVDB, Container-Tag & MusicBrainz Matcher ----------

export type MatchOutcome = {
  confidence: MatchConfidence;
  match: MatchCandidate | null;
  alternatives: MatchCandidate[];
  signals: string[];
  reason: string;
};

type CacheBag = {
  db?: pg.Pool;
  purpose?: 'interactive' | 'import';
  throwOnError?: boolean;
  attempts?: number;
  isCancelled?: () => boolean;
  rateLimitedUntil: number;
  search: Map<string, Promise<TmdbSearchRow[]>>;
  find: Map<string, Promise<{ movie_results: TmdbSearchRow[]; tv_results: TmdbSearchRow[] }>>;
  detail: Map<string, Promise<TmdbSearchRow | null>>;
  altTitles: Map<string, Promise<string[]>>;
};

export type MatchCacheOptions = {
  db?: pg.Pool;
  purpose?: 'interactive' | 'import';
  throwOnError?: boolean;
  attempts?: number;
  isCancelled?: () => boolean;
};

export function createMatchCache(opts: MatchCacheOptions = {}): CacheBag {
  return {
    db: opts.db,
    purpose: opts.purpose,
    throwOnError: opts.throwOnError,
    attempts: opts.attempts,
    isCancelled: opts.isCancelled,
    rateLimitedUntil: 0,
    search: new Map(),
    find: new Map(),
    detail: new Map(),
    altTitles: new Map(),
  };
}

async function sleepCancelable(ms: number, isCancelled?: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (isCancelled?.()) return;
    await new Promise((r) => setTimeout(r, Math.min(250, deadline - Date.now())));
  }
}

function tmdbReqOpts(cache: CacheBag): { headers?: Record<string, string>; attempts?: number } | undefined {
  const headers = cache.purpose ? { 'x-muse-purpose': cache.purpose } : undefined;
  if (!headers && cache.attempts === undefined) return undefined;
  return { ...(headers ? { headers } : {}), ...(cache.attempts !== undefined ? { attempts: cache.attempts } : {}) };
}

/**
 * Runs a TMDB lookup with optional local Postgres `api_cache` reuse and shared 429 Retry-After backoff.
 * Errors are never written into `api_cache`; interactive searches propagate non-404 errors instead of
 * returning silent empty arrays.
 */
async function runTmdbCached<T>(
  cache: CacheBag,
  path: string,
  query: Record<string, string>,
  fetchFn: () => Promise<T>,
  fallback: T,
): Promise<T> {
  const fetchWithBackoff = async (): Promise<T> => {
    if (!cache.throwOnError && Date.now() < cache.rateLimitedUntil) {
      await sleepCancelable(cache.rateLimitedUntil - Date.now(), cache.isCancelled);
      if (cache.isCancelled?.()) throw Object.assign(new Error('Scan cancelled'), { cancelled: true });
    }
    try {
      return await fetchFn();
    } catch (err) {
      if (!cache.throwOnError && err instanceof HttpError && err.status === 429 && !cache.isCancelled?.()) {
        const waitMs = Math.min(Math.max(500, (err.retryAfterSec ?? 15) * 1000), 65_000);
        cache.rateLimitedUntil = Math.max(cache.rateLimitedUntil, Date.now() + waitMs);
        await sleepCancelable(cache.rateLimitedUntil - Date.now(), cache.isCancelled);
        if (!cache.isCancelled?.()) return await fetchFn();
      }
      throw err;
    }
  };

  try {
    return cache.db
      ? await cachedJson<T>(cache.db, path, query, fetchWithBackoff, 'tmdb')
      : await fetchWithBackoff();
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return fallback;
    throw err;
  }
}

async function cachedTmdbSearch(tmdb: Tmdb, cache: CacheBag, type: 'movie' | 'tv', query: string, year?: number | null): Promise<TmdbSearchRow[]> {
  const q = query.trim();
  if (!q) return [];
  const key = `${type}:${q.toLowerCase()}:${year ?? ''}`;
  let p = cache.search.get(key);
  if (!p) {
    const params: Record<string, string> = { query: q };
    if (year) params[type === 'movie' ? 'year' : 'first_air_date_year'] = String(year);
    const reqOpts = tmdbReqOpts(cache);
    p = runTmdbCached(
      cache,
      `/search/${type}`,
      params,
      () => tmdb.get<{ results?: TmdbSearchRow[] }>(`/search/${type}`, params, reqOpts),
      { results: [] },
    ).then(
      (r) => r.results ?? [],
      (err) => {
        cache.search.delete(key);
        if (cache.throwOnError) throw err;
        return [];
      },
    );
    cache.search.set(key, p);
  }
  return p;
}

async function cachedTmdbFind(tmdb: Tmdb, cache: CacheBag, value: string, source: 'imdb_id' | 'tvdb_id') {
  const key = `${source}:${value}`;
  let p = cache.find.get(key);
  if (!p) {
    const reqOpts = tmdbReqOpts(cache);
    p = runTmdbCached(
      cache,
      `/find/${encodeURIComponent(value)}`,
      { external_source: source },
      () => tmdb.find(value, source, reqOpts),
      { movie_results: [], tv_results: [] },
    ).then(
      (r) => ({
        movie_results: (r.movie_results ?? []) as TmdbSearchRow[],
        tv_results: (r.tv_results ?? []) as TmdbSearchRow[],
      }),
      (err) => {
        cache.find.delete(key);
        if (cache.throwOnError) throw err;
        return { movie_results: [], tv_results: [] };
      },
    );
    cache.find.set(key, p);
  }
  return p;
}

async function cachedTmdbDetail(tmdb: Tmdb, cache: CacheBag, type: 'movie' | 'tv', id: string): Promise<TmdbSearchRow | null> {
  const key = `${type}:${id}`;
  let p = cache.detail.get(key);
  if (!p) {
    const reqOpts = tmdbReqOpts(cache);
    p = (async () => {
      if (cache.db) {
        const saved = (await cache.db.query<{ payload: TmdbSearchRow }>(
          `select payload from source_record where provider = 'tmdb' and namespace = $1 and value = $2 limit 1`,
          [type, id],
        ).catch(() => ({ rows: [] as { payload: TmdbSearchRow }[] }))).rows[0]?.payload;
        if (saved && typeof saved.id === 'number') return saved;
      }
      return runTmdbCached<TmdbSearchRow | null>(
        cache,
        `/${type}/${id}`,
        {},
        () => tmdb.get<TmdbSearchRow>(`/${type}/${id}`, {}, reqOpts),
        null,
      );
    })().catch((err) => {
      cache.detail.delete(key);
      if (cache.throwOnError) throw err;
      return null;
    });
    cache.detail.set(key, p);
  }
  return p;
}

async function cachedTmdbAltTitles(tmdb: Tmdb, cache: CacheBag, type: 'movie' | 'tv', id: number): Promise<string[]> {
  const key = `${type}:${id}`;
  let p = cache.altTitles.get(key);
  if (!p) {
    const reqOpts = tmdbReqOpts(cache);
    p = runTmdbCached<{ titles?: { title?: string }[]; results?: { title?: string }[] }>(
      cache,
      `/${type}/${id}/alternative_titles`,
      {},
      () => tmdb.get<{ titles?: { title?: string }[]; results?: { title?: string }[] }>(`/${type}/${id}/alternative_titles`, {}, reqOpts),
      {},
    ).then(
      (r) => [...(r.titles ?? []), ...(r.results ?? [])].map((t) => t.title ?? '').filter(Boolean),
      (err) => {
        cache.altTitles.delete(key);
        if (cache.throwOnError) throw err;
        return [];
      },
    );
    cache.altTitles.set(key, p);
  }
  return p;
}

export type MatchVideoOptions = {
  cache?: CacheBag;
  tvdb?: Pick<Tvdb, 'search'>;
  agg?: Aggregator;
  fetch?: typeof fetch;
  tagRunner?: TagRunner;
  durationRunner?: DurationRunner;
  primaryFile?: string | null;
  mediaServerHint?: MediaServerHint;
  seriesDiskStats?: SeriesDiskStats | null;
};

/**
 * Multi-stage matcher for one discovered movie/TV folder or loose file.
 * Stage 1: Deterministic IDs from folder name, filename, .nfo, or connected Plex/Jellyfin/Emby server.
 * Stage 2: Cascading TMDB queries + TMDB alternative_titles verification.
 * Stage 3: TVDB fallback (for anime romaji / international series when TVDB is configured).
 * Stage 4: Container metadata (ffprobe) rescue & runtime tie-breaking for ambiguous movies.
 */
export async function matchVideoItem(
  tmdb: Tmdb | undefined,
  item: {
    kind: 'movie' | 'series';
    parsedTitle: string;
    parsedYear: number | null;
    parsedCountry: string | null;
    altTitles: string[];
    embeddedAliases: Alias[];
    nfoSource: boolean;
    nfoTitle?: string | null;
    nfoYear?: number | null;
  },
  optsOrCache: CacheBag | MatchVideoOptions = createMatchCache(),
  _fromContainerRescue = false,
): Promise<MatchOutcome> {
  const opts: MatchVideoOptions = 'search' in optsOrCache ? { cache: optsOrCache } : optsOrCache;
  const cache = opts.cache ?? createMatchCache();
  const type = item.kind === 'movie' ? 'movie' : 'tv';

  // Stage 1: Deterministic ID resolution (folder tag, filename tag, .nfo, or connected Plex/Jellyfin/Emby server).
  const msHint = !item.embeddedAliases.length ? opts.mediaServerHint : undefined;
  const stage1Aliases = item.embeddedAliases.length ? item.embeddedAliases : (msHint?.aliases ?? []);
  if (stage1Aliases.length) {
    const museAlias = stage1Aliases.find((a) => a.provider === 'muse');
    const tmdbAlias = stage1Aliases.find((a) => a.provider === 'tmdb');
    const imdbAlias = stage1Aliases.find((a) => a.provider === 'imdb');
    const tvdbAlias = stage1Aliases.find((a) => a.provider === 'tvdb');
    const msLabel = msHint ? `Matched via ${msHint.serverName || msHint.serverKind}` : '';
    const srcLabel = msHint ? msLabel : _fromContainerRescue ? 'Container ID' : item.nfoSource ? 'NFO ID' : 'Embedded ID';

    // Prefer canonical MuseID when embedded in folder name, NFO, or Plex/Jellyfin metadata.
    if (museAlias) {
      let museEntity = opts.agg && typeof opts.agg.museEntity === 'function'
        ? await opts.agg.museEntity(museAlias.value).catch(() => undefined)
        : undefined;
      if (!museEntity && cache.db) {
        const saved = (await cache.db.query<{ payload: Record<string, unknown> }>(
          `select payload from source_record where provider = 'muse' and value = $1 limit 1`,
          [museAlias.value],
        ).catch(() => ({ rows: [] as { payload: Record<string, unknown> }[] }))).rows[0]?.payload;
        if (saved && typeof saved.title === 'string') {
          museEntity = {
            museId: museAlias.value,
            kind: item.kind,
            title: saved.title,
            year: typeof saved.year === 'number' ? saved.year : null,
            status: 'active',
            mergedInto: null,
            revision: 1,
            canonical: saved as unknown as import('@muse/cache').MuseEntityCanonical,
          };
        }
      }
      if (museEntity) {
        const c = museEntity.canonical;
        const resolvedAliases: Alias[] = [{ provider: 'muse', namespace: item.kind, value: museEntity.museId }];
        if (c.ids?.tmdb) resolvedAliases.push({ provider: 'tmdb', namespace: type, value: String(c.ids.tmdb) });
        if (c.ids?.tvdb) resolvedAliases.push({ provider: 'tvdb', namespace: item.kind, value: String(c.ids.tvdb) });
        if (c.ids?.imdb) resolvedAliases.push({ provider: 'imdb', namespace: item.kind, value: c.ids.imdb.toLowerCase() });
        return {
          confidence: 'exact',
          match: {
            provider: 'tmdb',
            id: c.ids?.tmdb ? String(c.ids.tmdb) : `muse:${museEntity.museId}`,
            title: c.title || museEntity.title,
            year: c.year ?? museEntity.year ?? item.parsedYear ?? item.nfoYear ?? null,
            posterPath: c.posterPath ?? null,
            overview: c.overview ?? null,
            rating: typeof c.voteAverage === 'number' ? c.voteAverage : null,
            score: 100,
            aliases: mergeAliases(resolvedAliases, stage1Aliases),
          },
          alternatives: [],
          signals: [srcLabel, `MuseID ${museEntity.museId}`],
          reason: '',
        };
      }
    }

    const tmdbCoolingDown = Boolean(cache.db && metadataCooldownRemainingMs(cache.db) > 0);
    if (tmdb && tmdbAlias && !tmdbCoolingDown) {
      // When a connected media server (Plex/Jellyfin/Emby) already supplies title + TMDB ID, reuse local source_record
      // without firing a separate bare /{type}/{id} call — batched backfill-metadata hydrates full artwork on import.
      let detail: TmdbSearchRow | null = null;
      if (msHint?.title && cache.db) {
        detail = (await cache.db.query<{ payload: TmdbSearchRow }>(
          `select payload from source_record where provider = 'tmdb' and namespace = $1 and value = $2 limit 1`,
          [type, tmdbAlias.value],
        ).catch(() => ({ rows: [] as { payload: TmdbSearchRow }[] }))).rows[0]?.payload ?? null;
      } else {
        detail = await cachedTmdbDetail(tmdb, cache, type, tmdbAlias.value);
      }
      if (detail) {
        const cand = toTmdbCandidate(detail, item.kind, 100);
        cand.aliases = mergeAliases(cand.aliases, stage1Aliases);
        return { confidence: 'exact', match: cand, alternatives: [], signals: [srcLabel, `TMDB #${tmdbAlias.value}`], reason: '' };
      }
    }
    if (imdbAlias || tvdbAlias) {
      const lookups: [Alias, 'imdb_id' | 'tvdb_id'][] = [];
      if (imdbAlias) lookups.push([imdbAlias, 'imdb_id']);
      if (tvdbAlias) lookups.push([tvdbAlias, 'tvdb_id']);
      for (const [al, src] of lookups) {
        let found: { movie_results: TmdbSearchRow[]; tv_results: TmdbSearchRow[] } | undefined;
        // Always check saved /find mappings in api_cache even during TMDB cooldown.
        if (cache.db && (tmdbCoolingDown || !tmdb)) {
          const findKey = `tmdb:/find/${encodeURIComponent(al.value)}?external_source=${src}`;
          found = (await cache.db.query<{ body: { movie_results?: TmdbSearchRow[]; tv_results?: TmdbSearchRow[] } }>(
            `select body from api_cache where key = $1 limit 1`,
            [findKey],
          ).catch(() => ({ rows: [] as { body: { movie_results?: TmdbSearchRow[]; tv_results?: TmdbSearchRow[] } }[] }))).rows[0]?.body as
            { movie_results: TmdbSearchRow[]; tv_results: TmdbSearchRow[] } | undefined;
        } else if (tmdb && !tmdbCoolingDown) {
          found = await cachedTmdbFind(tmdb, cache, al.value, src);
        }
        const hit = found ? (type === 'movie' ? (found.movie_results ?? []) : (found.tv_results ?? []))[0] : undefined;
        if (hit) {
          const cand = toTmdbCandidate(hit, item.kind, 99);
          cand.aliases = mergeAliases(cand.aliases, stage1Aliases);
          return { confidence: 'exact', match: cand, alternatives: [], signals: [srcLabel, `${al.provider.toUpperCase()} ${al.value}`], reason: '' };
        }
      }
    }
    const primary = museAlias ?? tmdbAlias ?? tvdbAlias ?? imdbAlias ?? stage1Aliases[0]!;
    return {
      confidence: 'exact',
      match: {
        provider: 'tmdb',
        // Keep non-TMDB fallback IDs clearly prefixed so naming/dedupe never mistake a MuseID, TVDB, or IMDb ID for a TMDB ID.
        id: tmdbAlias?.value ?? `${primary.provider}:${primary.value}`,
        title: msHint?.title || item.nfoTitle || item.parsedTitle,
        year: msHint?.year ?? item.parsedYear ?? item.nfoYear ?? null,
        score: 99,
        aliases: stage1Aliases,
      },
      alternatives: [],
      signals: [srcLabel, `${primary.provider.toUpperCase()} ${primary.value}`],
      reason: '',
    };
  }

  if (!tmdb) {
    return {
      confidence: 'unmatched',
      match: null,
      alternatives: [],
      signals: [],
      reason: 'TMDB is not configured. Configure TMDB or embed IDs like {tmdb-123} in folder names.',
    };
  }

  // Stage 2: Cascading TMDB queries.
  const byId = new Map<number, TmdbSearchRow>();
  const extraAltMap = new Map<number, string[]>();
  const tvdbAliasMap = new Map<number, Alias[]>();
  const addRows = (rows: TmdbSearchRow[]) => {
    for (const r of rows) if (!byId.has(r.id)) byId.set(r.id, r);
  };

  const primaryYear = item.parsedYear ?? item.nfoYear ?? null;
  const fallbackQueryAlts: string[] = [];
  const queryObj = { title: item.parsedTitle, altTitles: item.altTitles, year: item.parsedYear, country: item.parsedCountry, nfoTitle: item.nfoTitle, nfoYear: item.nfoYear };
  const rankAll = () =>
    [...byId.values()]
      .map((row) => ({
        row,
        ...scoreTmdbCandidate(
          fallbackQueryAlts.length ? { ...queryObj, altTitles: [...queryObj.altTitles, ...fallbackQueryAlts] } : queryObj,
          row,
          item.kind,
          extraAltMap.get(row.id) ?? [],
        ),
      }))
      .sort((a, b) => b.score - a.score || (b.row.vote_count ?? 0) - (a.row.vote_count ?? 0));

  if (primaryYear) addRows(await cachedTmdbSearch(tmdb, cache, type, item.parsedTitle, primaryYear));
  let ranked = rankAll();

  if (!ranked.length || ranked[0]!.score < 92 || !primaryYear) {
    addRows(await cachedTmdbSearch(tmdb, cache, type, item.parsedTitle, null));
    ranked = rankAll();
  }

  if (!ranked.length || ranked[0]!.score < 85) {
    const extraQueries: { q: string; includeAsAlt?: boolean; tryYearFirst?: boolean }[] = [];
    if (item.nfoTitle && canonicalize(item.nfoTitle) !== canonicalize(item.parsedTitle)) extraQueries.push({ q: item.nfoTitle });
    for (const alt of item.altTitles.slice(0, 3)) extraQueries.push({ q: alt });
    // Fallback for plain leading list numbers ("1 Iron Man", "7 Guardians of the Galaxy") only when the full title didn't match strongly.
    const looseNum = item.parsedTitle.match(LOOSE_LEADING_NUMBER_RE);
    if (looseNum) {
      const stripped = stripSplitPartSuffix(looseNum[1]!.trim());
      if (stripped.length >= 3 && /[a-z]{2}/i.test(stripped)) {
        extraQueries.push({ q: stripped, includeAsAlt: true, tryYearFirst: true });
      }
    }
    const dehyphen = item.parsedTitle.replace(/[-–—:]/g, ' ').replace(/\s+/g, ' ').trim();
    if (dehyphen.toLowerCase() !== item.parsedTitle.toLowerCase()) extraQueries.push({ q: dehyphen });
    for (const v of numeralVariantQueries(item.parsedTitle)) {
      extraQueries.push({ q: v, tryYearFirst: true });
    }
    const romanNormalized = canonicalize(item.parsedTitle);
    if (romanNormalized !== item.parsedTitle.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()) {
      extraQueries.push({ q: romanNormalized });
    }
    const beforeSub = item.parsedTitle.split(/\s*[:–—-]\s*/)[0]?.trim();
    if (!ranked.length && beforeSub && beforeSub.length >= 4 && beforeSub !== item.parsedTitle) extraQueries.push({ q: beforeSub });
    // Fallback for custom movie-pack / network prefixes ("80s Sci-Fi - Blade Runner", "CustomLabel-Hats Off to Christmas!"):
    // only tried when the full title didn't match strongly.
    const afterDash = extractAfterDashFallback(item.parsedTitle);
    if (afterDash) {
      extraQueries.push({ q: afterDash, includeAsAlt: true, tryYearFirst: true });
    }

    const seenQ = new Set([item.parsedTitle.toLowerCase()]);
    for (const entry of extraQueries) {
      const q = entry.q;
      if (seenQ.has(q.toLowerCase())) continue;
      seenQ.add(q.toLowerCase());
      if (entry.includeAsAlt) fallbackQueryAlts.push(q);
      if (entry.tryYearFirst && primaryYear) {
        addRows(await cachedTmdbSearch(tmdb, cache, type, q, primaryYear));
        ranked = rankAll();
        if (ranked[0] && ranked[0].score >= 92) break;
      }
      addRows(await cachedTmdbSearch(tmdb, cache, type, q, null));
      ranked = rankAll();
      if (ranked[0] && ranked[0].score >= 92) break;
    }
  }

  // Stage 2b: Check TMDB alternative_titles on top 2 candidates when international/localized title may have lowered the score.
  if (ranked.length && ranked[0]!.score < 78) {
    for (const c of ranked.slice(0, 2)) {
      const alts = await cachedTmdbAltTitles(tmdb, cache, type, c.row.id);
      if (alts.length) extraAltMap.set(c.row.id, alts);
    }
    ranked = rankAll();
  }

  // Stage 3: TVDB fallback (via aggregator zero-config or local TVDB_API_KEY) for anime romaji, international series,
  // or closely tied yearless TV series.
  let usedTvdbFallback = false;
  const tvdb: Pick<Tvdb, 'search'> | undefined = opts.tvdb
    ?? (opts.agg
      ? { search: async (query, searchOpts) => (await opts.agg!.tvdbSearch(query, searchOpts)) ?? [] }
      : process.env.TVDB_API_KEY
        ? new Tvdb({ apiKey: process.env.TVDB_API_KEY, fetch: opts.fetch })
        : undefined);
  const isCloseSeriesTie = item.kind === 'series' && primaryYear === null && ranked.length >= 2 && ranked[0]!.score - ranked[1]!.score < 8;
  let tvdbPrimaryTmdbId: number | null = null;
  if (item.kind === 'series' && tvdb && (!ranked.length || ranked[0]!.score < 76 || isCloseSeriesTie)) {
    const tvdbHits = await tvdb.search(item.parsedTitle, { type: 'series', year: primaryYear ?? undefined, limit: 5 }).catch(() => []);
    for (let hitIdx = 0; hitIdx < Math.min(3, tvdbHits.length); hitIdx++) {
      const hit = tvdbHits[hitIdx]!;
      const names = [hit.name, ...Object.values(hit.translations ?? {}), ...(hit.aliases ?? [])].filter((s): s is string => Boolean(s));
      const bestTvdbSim = Math.max(0, ...names.map((n) => titleSimilarity(item.parsedTitle, n)));
      if (bestTvdbSim < 0.72) continue;
      const tvdbId = String(hit.tvdb_id ?? hit.id?.replace(/^series-/, '') ?? '').replace(/\D+/g, '');
      const imdbRemote = hit.remote_ids?.find((r) => /^tt\d{6,10}$/i.test(r.id))?.id?.toLowerCase();
      let foundRow: TmdbSearchRow | undefined;
      if (tvdbId) {
        foundRow = (await cachedTmdbFind(tmdb, cache, tvdbId, 'tvdb_id')).tv_results[0];
      }
      if (!foundRow && imdbRemote) {
        foundRow = (await cachedTmdbFind(tmdb, cache, imdbRemote, 'imdb_id')).tv_results[0];
      }
      if (foundRow) {
        addRows([foundRow]);
        extraAltMap.set(foundRow.id, [...(extraAltMap.get(foundRow.id) ?? []), ...names]);
        const extraAliases: Alias[] = [];
        if (tvdbId) extraAliases.push({ provider: 'tvdb', namespace: 'series', value: tvdbId });
        if (imdbRemote) extraAliases.push({ provider: 'imdb', namespace: 'series', value: imdbRemote });
        tvdbAliasMap.set(foundRow.id, extraAliases);
        if (hitIdx === 0 && tvdbPrimaryTmdbId === null) tvdbPrimaryTmdbId = foundRow.id;
        usedTvdbFallback = true;
        break;
      }
    }
    if (usedTvdbFallback) ranked = rankAll();
  }

  // Stage 4: Container metadata (ffprobe) rescue when filename/folder failed to identify clearly.
  if (!_fromContainerRescue && opts.primaryFile && (!ranked.length || ranked[0]!.score < 68)) {
    const tags = await readMediaTags(opts.primaryFile, item.kind, opts.tagRunner);
    if (tags && (tags.aliases.length || (tags.title && canonicalize(tags.title) !== canonicalize(item.parsedTitle)))) {
      const rescued = await matchVideoItem(
        tmdb,
        {
          ...item,
          parsedTitle: tags.title ?? item.parsedTitle,
          parsedYear: tags.year ?? item.parsedYear,
          altTitles: tags.title ? [item.parsedTitle, ...item.altTitles] : item.altTitles,
          embeddedAliases: tags.aliases,
        },
        opts,
        true,
      );
      if (rescued.match && (!ranked.length || rescued.match.score > ranked[0]!.score + 5)) {
        return {
          ...rescued,
          signals: ['Container metadata', ...rescued.signals.filter((s) => s !== 'Container metadata')],
        };
      }
    }
  }

  // Stage 4b: Runtime tie-breaker via ffprobe when top movie candidates are closely tied (e.g. short film vs feature).
  if (item.kind === 'movie' && opts.primaryFile && ranked.length >= 2 && ranked[0]!.score >= 55 && ranked[0]!.score - ranked[1]!.score < 10) {
    const fileMin = await readMediaDurationMin(opts.primaryFile, opts.durationRunner);
    if (fileMin && fileMin > 0) {
      let adjusted = false;
      for (const r of ranked.slice(0, 3)) {
        const detail = await cachedTmdbDetail(tmdb, cache, 'movie', String(r.row.id));
        const candMin = detail?.runtime ?? r.row.runtime ?? null;
        if (!candMin || candMin <= 0) continue;
        const diff = Math.abs(fileMin - candMin);
        if (diff <= 5) {
          r.score = Math.min(100, r.score + 15);
          r.signals = [...r.signals, `Runtime match (~${candMin}m)`];
          adjusted = true;
        } else if (diff <= 12) {
          r.score = Math.min(100, r.score + 9);
          r.signals = [...r.signals, `Runtime ~${candMin}m`];
          adjusted = true;
        } else if (diff >= 35) {
          r.score = Math.max(0, r.score - 18);
          adjusted = true;
        }
      }
      if (adjusted) ranked.sort((a, b) => b.score - a.score || (b.row.vote_count ?? 0) - (a.row.vote_count ?? 0));
    }
  }

  // Stage 4c: On-disk season & episode count disambiguation for closely tied TV series (e.g. "Yellowstone" 2018 vs 2009).
  const diskStats = opts.seriesDiskStats;
  const hasDiskSeriesSignals = Boolean(diskStats && (diskStats.maxSeason > 0 || diskStats.episodeCount >= 2));
  const hasSeriesTie = ranked.length >= 2 && ranked[0]!.score >= 55 && (
    ranked[0]!.score - ranked[1]!.score < 12
    || (primaryYear === null && ranked[0]!.titleSim >= 0.94 && ranked[1]!.titleSim >= 0.94)
  );
  if (item.kind === 'series' && hasSeriesTie && (hasDiskSeriesSignals || tvdbPrimaryTmdbId !== null)) {
    let adjusted = false;
    const topSlice = ranked.slice(0, 3);
    if (hasDiskSeriesSignals) {
      const details = await Promise.all(topSlice.map((r) => cachedTmdbDetail(tmdb, cache, 'tv', String(r.row.id))));
      const fitFlags: boolean[] = [];
      for (let i = 0; i < topSlice.length; i++) {
        const r = topSlice[i]!;
        const d = details[i];
        const candSeasons = d?.number_of_seasons ?? null;
        const candEpisodes = d?.number_of_episodes ?? null;
        if (!d || (candSeasons == null && candEpisodes == null)) {
          fitFlags.push(false);
          continue;
        }
        const regularSeasonMap = new Map<number, number>();
        for (const s of d.seasons ?? []) {
          if (typeof s.season_number === 'number' && s.season_number > 0 && typeof s.episode_count === 'number') {
            regularSeasonMap.set(s.season_number, s.episode_count);
          }
        }
        const seasonTooHigh = diskStats!.maxSeason > 0 && candSeasons !== null && diskStats!.maxSeason > candSeasons;
        const episodesTooHigh = diskStats!.episodeCount >= 2 && candEpisodes !== null && diskStats!.episodeCount > Math.ceil(candEpisodes * 1.15) + 2;
        let seasonEpOverflow = false;
        for (const [sStr, maxEp] of Object.entries(diskStats!.maxEpisodeBySeason)) {
          const expected = regularSeasonMap.get(Number(sStr));
          if (expected !== undefined && expected > 0 && maxEp > expected + 2) {
            seasonEpOverflow = true;
            break;
          }
        }
        if (seasonTooHigh || episodesTooHigh || seasonEpOverflow) {
          r.score = Math.max(0, r.score - 20);
          r.signals = [...r.signals, `Season/episode mismatch (TMDB ${candSeasons ?? '?'}s/${candEpisodes ?? '?'}e)`];
          fitFlags.push(false);
          adjusted = true;
        } else {
          const fits = (diskStats!.maxSeason <= 0 || candSeasons === null || candSeasons >= diskStats!.maxSeason)
            && (diskStats!.episodeCount < 2 || candEpisodes === null || candEpisodes >= diskStats!.episodeCount);
          fitFlags.push(fits);
          if (fits && (diskStats!.maxSeason >= 2 || diskStats!.episodeCount >= 6)) {
            r.score = Math.min(100, r.score + 14);
            r.signals = [...r.signals, `Fits ${diskStats!.maxSeason > 0 ? `${diskStats!.maxSeason}s/` : ''}${diskStats!.episodeCount}e on disk`];
            adjusted = true;
          }
        }
      }
      // When multiple candidates fit on-disk counts (e.g. 1-season folder vs an obscure/unreleased remake),
      // give a decisive edge to a vastly more established show.
      const fitting = topSlice.filter((_, i) => fitFlags[i]);
      if (fitting.length >= 2) {
        const byVotes = [...fitting].sort((a, b) => (b.row.vote_count ?? 0) - (a.row.vote_count ?? 0));
        const topV = byVotes[0]!.row.vote_count ?? 0;
        const secondV = byVotes[1]!.row.vote_count ?? 0;
        if (topV >= 100 && topV >= Math.max(10, secondV) * 5) {
          byVotes[0]!.score = Math.min(100, byVotes[0]!.score + 8);
          byVotes[0]!.signals = [...byVotes[0]!.signals, 'Clear popularity match'];
          adjusted = true;
        }
      }
    }
    if (tvdbPrimaryTmdbId !== null) {
      const hit = topSlice.find((r) => r.row.id === tvdbPrimaryTmdbId && !r.signals.some((s) => s.startsWith('Season/episode mismatch')));
      if (hit) {
        hit.score = Math.min(100, hit.score + 6);
        hit.signals = [...hit.signals, 'TVDB primary match'];
        adjusted = true;
      }
    }
    if (adjusted) ranked.sort((a, b) => b.score - a.score || (b.row.vote_count ?? 0) - (a.row.vote_count ?? 0));
  }

  if (!ranked.length) {
    return { confidence: 'unmatched', match: null, alternatives: [], signals: [], reason: `No TMDB results found for “${item.parsedTitle}”.` };
  }

  const top = ranked[0]!;
  const second = ranked[1];
  const margin = second ? top.score - second.score : 99;
  const topCand = toTmdbCandidate(top.row, item.kind, top.score);
  if (tvdbAliasMap.has(top.row.id)) topCand.aliases = mergeAliases(topCand.aliases, tvdbAliasMap.get(top.row.id)!);
  const alternatives = ranked.slice(1, 6).filter((r) => r.score >= 25).map((r) => {
    const c = toTmdbCandidate(r.row, item.kind, r.score);
    if (tvdbAliasMap.has(r.row.id)) c.aliases = mergeAliases(c.aliases, tvdbAliasMap.get(r.row.id)!);
    return c;
  });
  const signals = usedTvdbFallback ? ['TVDB fallback', ...top.signals] : top.signals;

  if (top.score < 48 || top.titleSim < 0.42) {
    return {
      confidence: 'unmatched',
      match: null,
      alternatives: [topCand, ...alternatives].slice(0, 6),
      signals,
      reason: `Closest result “${topCand.title}${topCand.year ? ` (${topCand.year})` : ''}” doesn’t match closely enough.`,
    };
  }

  const yearConflict = top.yearDelta !== null && top.yearDelta >= 2;
  const closeTie = second !== undefined && margin < 7 && top.score < 94;
  const secondAlsoExact = second !== undefined && second.titleSim >= 0.94;
  const sequelConflict = top.signals.includes('Sequel mismatch');
  const countryConflict = top.signals.some((s) => s.startsWith('Country conflict'));
  // Folders without a release year on disk (standard for TV libraries like "mixed-ish", "gen-LOCK",
  // "dinnerladies", "Zumbo's Just Desserts", "Zou") cap at 69 + popBonus(0..10), so less-popular
  // shows with an exact title match score 69-75 instead of >=76. Auto-accept unambiguous exact title
  // matches when there is no year/sequel/country conflict and no competing exact-title candidate.
  const unambiguousNoYearExact =
    primaryYear === null
    && top.titleSim >= 0.96
    && top.score >= 66
    && !sequelConflict
    && !countryConflict
    && !closeTie
    && !(secondAlsoExact && margin < 12);

  if (top.score >= 92 && !yearConflict && !sequelConflict && !countryConflict && margin >= 6) {
    return { confidence: 'exact', match: topCand, alternatives, signals, reason: '' };
  }
  if ((top.score >= 76 && !yearConflict && !sequelConflict && !countryConflict && !closeTie) || unambiguousNoYearExact) {
    return {
      confidence: 'high',
      match: topCand,
      alternatives,
      signals,
      reason: top.yearDelta === 1 ? `Folder says ${primaryYear}, TMDB lists ${topCand.year} (±1 yr).` : '',
    };
  }

  const reasons: string[] = [];
  if (countryConflict) reasons.push(`Country tag (${item.parsedCountry}) differs from TMDB (${topCand.countries?.[0] ?? 'unknown'}).`);
  if (sequelConflict) reasons.push('Sequel or part number differs — double-check it’s the right entry.');
  if (yearConflict) reasons.push(`Folder says ${primaryYear}, but TMDB lists ${topCand.year}.`);
  if (closeTie && second) reasons.push(`Close match with “${second.row.title ?? second.row.name} (${(second.row.release_date || second.row.first_air_date || '').slice(0, 4) || '?'})”.`);
  if (!reasons.length && primaryYear === null && top.titleSim < 0.95) reasons.push('No year on disk and title isn’t an exact match.');
  if (!reasons.length) reasons.push('Partial match — confirm this is the right title.');

  return {
    confidence: 'review',
    match: topCand,
    alternatives,
    signals,
    reason: reasons.join(' '),
  };
}

/**
 * Matches a music artist folder using:
 * 1. NFO / folder MBID
 * 2. Embedded audio file MUSICBRAINZ_ARTISTID / ALBUMARTIST tag (via ffprobe)
 * 3. MusicBrainz search + album-folder discography cross-checking when multiple artists share a name.
 */
export async function matchMusicItem(
  item: Pick<DiscoveredItem, 'parsedTitle' | 'embeddedAliases' | 'nfoSource' | 'nfoTitle' | 'primaryFile' | 'albumFolders' | 'isCompilation'>,
  opts: { fetch?: typeof fetch; agg?: Aggregator; db?: pg.Pool; tagRunner?: TagRunner; mediaServerHint?: MediaServerHint } = {},
): Promise<MatchOutcome> {
  const mb = musicBrainz(opts.fetch);

  // Compilations / Soundtracks / Various Artists folders map deterministically to the canonical Various Artists MBID.
  if (item.isCompilation && !item.embeddedAliases.length) {
    return {
      confidence: 'exact',
      match: {
        provider: 'musicbrainz',
        id: VARIOUS_ARTISTS_MBID,
        title: 'Various Artists',
        year: null,
        disambiguation: 'Compilations & soundtracks',
        score: 100,
        aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: VARIOUS_ARTISTS_MBID }],
      },
      alternatives: [],
      signals: ['Compilation / Soundtracks'],
      reason: '',
    };
  }

  // Check audio file tags for deterministic MuseID/MBID or cleaner album_artist tag.
  let audioTags: MediaTagInfo | null = null;
  if (!item.embeddedAliases.length && !opts.mediaServerHint?.aliases.length && item.primaryFile) {
    audioTags = await readMediaTags(item.primaryFile, 'music', opts.tagRunner);
  }

  const allAliases = mergeAliases(
    mergeAliases(item.embeddedAliases, opts.mediaServerHint?.aliases ?? []),
    audioTags?.aliases ?? [],
  );
  const museAlias = allAliases.find((a) => a.provider === 'muse');
  if (museAlias) {
    const normMuseId = normalizeMuseId(museAlias.value);
    let museEntity = opts.agg && typeof opts.agg.museEntity === 'function'
      ? await opts.agg.museEntity(normMuseId).catch(() => undefined)
      : undefined;
    if (!museEntity && opts.db) {
      const { rows: [sr] } = await opts.db.query<{ payload: Record<string, unknown> }>(
        `select payload from source_record where provider = 'muse' and value = $1 limit 1`,
        [normMuseId],
      ).catch(() => ({ rows: [] as { payload: Record<string, unknown> }[] }));
      if (sr?.payload) {
        const c = sr.payload as { title?: string; year?: number | null; ids?: { musicbrainz?: string | null }; coverUrl?: string | null; posterPath?: string | null; overview?: string | null };
        museEntity = {
          museId: normMuseId,
          kind: 'artist',
          title: c.title ?? item.parsedTitle,
          year: c.year ?? null,
          status: 'active',
          mergedInto: null,
          revision: 1,
          canonical: {
            museId: normMuseId,
            kind: 'artist',
            title: c.title ?? item.parsedTitle,
            year: c.year ?? null,
            posterPath: c.posterPath ?? c.coverUrl ?? null,
            overview: c.overview ?? null,
            ids: { muse: normMuseId, musicbrainz: c.ids?.musicbrainz ?? null },
            revision: 1,
          },
        };
      }
    }
    const mbid = museEntity?.canonical?.ids?.musicbrainz?.toLowerCase() ?? allAliases.find((a) => a.provider === 'musicbrainz')?.value.toLowerCase();
    const resolvedAliases = mergeAliases(
      [
        { provider: 'muse', namespace: 'artist', value: museEntity?.museId ?? normMuseId },
        ...(mbid ? [{ provider: 'musicbrainz', namespace: 'artist', value: mbid }] : []),
      ],
      allAliases,
    );
    const sig = item.embeddedAliases.length
      ? (item.nfoSource ? 'NFO MuseID' : 'Embedded MuseID')
      : opts.mediaServerHint?.aliases.length
        ? `Matched via ${opts.mediaServerHint.serverName || opts.mediaServerHint.serverKind}`
        : 'Audio tag MuseID';
    return {
      confidence: 'exact',
      match: {
        provider: 'musicbrainz',
        id: mbid ?? `muse:${museEntity?.museId ?? normMuseId}`,
        title: museEntity?.canonical?.title || museEntity?.title || opts.mediaServerHint?.title || item.nfoTitle || audioTags?.albumArtist || item.parsedTitle,
        year: museEntity?.canonical?.year ?? museEntity?.year ?? null,
        posterPath: museEntity?.canonical?.posterPath ?? museEntity?.canonical?.coverUrl ?? null,
        overview: museEntity?.canonical?.overview ?? null,
        score: 100,
        aliases: resolvedAliases,
      },
      alternatives: [],
      signals: [sig, `MuseID ${museEntity?.museId ?? normMuseId}`],
      reason: '',
    };
  }
  const mbAlias = allAliases.find((a) => a.provider === 'musicbrainz');
  if (mbAlias) {
    const artist = await mb.artist(mbAlias.value).catch(() => null);
    const cand: MatchCandidate = {
      provider: 'musicbrainz',
      id: artist?.mbid ?? mbAlias.value,
      title: artist?.name ?? opts.mediaServerHint?.title ?? item.nfoTitle ?? audioTags?.albumArtist ?? item.parsedTitle,
      year: artist?.begin ? Number(artist.begin.slice(0, 4)) || null : null,
      countries: artist?.country ? [artist.country] : [],
      disambiguation: artist?.disambiguation || null,
      score: 100,
      aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: artist?.mbid ?? mbAlias.value }],
    };
    const sig = item.embeddedAliases.length
      ? (item.nfoSource ? 'NFO MBID' : 'Embedded MBID')
      : opts.mediaServerHint?.aliases.length
        ? `Matched via ${opts.mediaServerHint.serverName || opts.mediaServerHint.serverKind}`
        : 'Audio tag MBID';
    return { confidence: 'exact', match: cand, alternatives: [], signals: [sig], reason: '' };
  }

  const searchTerm = audioTags?.albumArtist && titleSimilarity(audioTags.albumArtist, item.parsedTitle) < 0.8
    ? audioTags.albumArtist
    : item.parsedTitle;
  const hits = await mb.searchArtists(searchTerm, { limit: 6 }).catch(() => []);
  if (!hits.length) {
    return { confidence: 'unmatched', match: null, alternatives: [], signals: [], reason: `No MusicBrainz artist found for “${searchTerm}”.` };
  }

  const scored = hits.map((a) => {
    const sim = Math.max(
      titleSimilarity(item.parsedTitle, a.name),
      audioTags?.albumArtist ? titleSimilarity(audioTags.albumArtist, a.name) : 0,
    );
    const mbScore = (a.score ?? 50) / 100;
    const score = Math.round(Math.min(100, sim * 75 + mbScore * 25));
    const cand: MatchCandidate = {
      provider: 'musicbrainz',
      id: a.mbid,
      title: a.name,
      year: a.begin ? Number(a.begin.slice(0, 4)) || null : null,
      countries: a.country ? [a.country] : [],
      disambiguation: a.disambiguation || null,
      score,
      aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: a.mbid }],
    };
    return { cand, sim, albumHits: 0 };
  }).sort((a, b) => b.cand.score - a.cand.score);

  // Disambiguate same-name artists (e.g. Nirvana US vs Nirvana UK) by checking on-disk album folders against each candidate's discography!
  const diskAlbums = (item.albumFolders ?? [])
    .map((f) => canonicalize(f.replace(/\(?\b(19|20)\d{2}\b\)?/g, '').replace(/\[[^\]]*\]/g, '').trim()))
    .filter((s) => s.length >= 2);
  const exactCount = scored.filter((s) => s.sim >= 0.94).length;
  const needsDisambig = diskAlbums.length > 0 && (exactCount > 1 || (scored.length > 1 && scored[0]!.cand.score - scored[1]!.cand.score < 12));
  let discographyMatched = false;

  if (needsDisambig) {
    for (const entry of scored.slice(0, 3)) {
      const rgs = await mb.releaseGroups(entry.cand.id, { types: ['album', 'ep'] }).catch(() => []);
      if (!rgs.length) continue;
      let matchedAlbums = 0;
      for (const da of diskAlbums) {
        if (rgs.some((rg) => titleSimilarity(da, rg.title) >= 0.85)) matchedAlbums++;
      }
      entry.albumHits = matchedAlbums;
      if (matchedAlbums > 0) {
        entry.cand.score = Math.min(100, Math.round(entry.cand.score * 0.85 + 15 + Math.min(12, matchedAlbums * 4)));
      }
    }
    scored.sort((a, b) => b.albumHits - a.albumHits || b.cand.score - a.cand.score);
    if (scored[0]!.albumHits > 0 && scored[0]!.albumHits > (scored[1]?.albumHits ?? 0)) {
      discographyMatched = true;
    }
  }

  const top = scored[0]!;
  const second = scored[1];
  const alternatives = scored.slice(1, 6).map((s) => s.cand);

  if (top.cand.score < 50) {
    return { confidence: 'unmatched', match: null, alternatives: [top.cand, ...alternatives].slice(0, 6), signals: [], reason: `Closest artist “${top.cand.title}” doesn’t match closely enough.` };
  }
  if (discographyMatched) {
    return {
      confidence: 'exact',
      match: top.cand,
      alternatives,
      signals: [`Album discography (${top.albumHits} matched)`],
      reason: '',
    };
  }
  if (top.sim >= 0.96 && exactCount === 1) {
    return { confidence: 'exact', match: top.cand, alternatives, signals: ['Exact artist name'], reason: '' };
  }
  if (top.cand.score >= 82 && (!second || top.cand.score - second.cand.score >= 10)) {
    return { confidence: 'high', match: top.cand, alternatives, signals: ['Strong artist match'], reason: '' };
  }
  return {
    confidence: 'review',
    match: top.cand,
    alternatives,
    signals: exactCount > 1 ? ['Multiple artists with same name'] : ['Partial name match'],
    reason: exactCount > 1 ? 'Multiple artists share this name — check the disambiguation or country.' : 'Confirm this is the right artist.',
  };
}

function mergeAliases(a: Alias[], b: Alias[]): Alias[] {
  const seen = new Set<string>();
  const out: Alias[] = [];
  for (const x of [...a, ...b]) {
    const k = `${x.provider}:${x.namespace}:${x.value}`;
    if (!seen.has(k)) { seen.add(k); out.push(x); }
  }
  return out;
}

// ---------- Smart Filesystem Discovery ----------

const RES_RANK: Record<string, number> = { '2160p': 5, '1080p': 4, '720p': 3, '576p': 2, '480p': 1 };

function bestQualityFromFiles(files: string[]): string | null {
  let best: { score: number; label: string } | null = null;
  for (const f of files.slice(0, 10)) {
    const p = parse(basename(f, extname(f)));
    const r = p.resolution ? (RES_RANK[p.resolution] ?? 0) : 0;
    const parts: string[] = [];
    if (p.resolution) parts.push(p.resolution === '2160p' ? '4K' : p.resolution);
    if (p.hdr.length) parts.push(p.hdr[0] === 'dv' ? 'DV' : 'HDR');
    if (p.source) parts.push(p.source === 'remux' ? 'Remux' : p.source === 'bluray' ? 'BluRay' : p.source === 'webdl' ? 'WEB-DL' : p.source.toUpperCase());
    if (!parts.length) continue;
    const score = r * 10 + (p.source === 'remux' ? 4 : p.source === 'bluray' ? 3 : p.source === 'webdl' ? 2 : 1) + (p.hdr.length ? 2 : 0);
    if (!best || score > best.score) best = { score, label: parts.join(' ') };
  }
  return best?.label ?? null;
}

function qualityScore(item: Pick<ScanItem, 'quality' | 'totalBytes'>): number {
  const q = item.quality ?? '';
  const res = q.includes('4K') ? 500 : q.includes('1080p') ? 400 : q.includes('720p') ? 300 : q.includes('576p') ? 200 : q.includes('480p') ? 100 : 0;
  const src = q.includes('Remux') ? 40 : q.includes('BluRay') ? 30 : q.includes('WEB-DL') ? 20 : 0;
  const hdr = q.includes('DV') ? 12 : q.includes('HDR') ? 8 : 0;
  return res + src + hdr + Math.min(50, item.totalBytes / 1e9);
}

async function collectMediaFiles(dir: string, mediaRe: RegExp, maxDepth = 6): Promise<{ path: string; size: number }[]> {
  const out: { path: string; size: number }[] = [];
  const walk = async (cur: string, depth: number) => {
    if (depth > maxDepth) return;
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (isSystemJunkDir(e.name)) continue;
      const full = join(cur, e.name);
      if (e.isDirectory()) {
        if (EXTRA_DIR_RE.test(e.name)) continue;
        await walk(full, depth + 1);
      } else if (e.isFile() && mediaRe.test(e.name)) {
        const s = await stat(full).catch(() => undefined);
        if (!s) continue;
        if (SAMPLE_RE.test(e.name) && s.size < 300 * 2 ** 20) continue;
        out.push({ path: full, size: s.size });
      }
    }
  };
  await walk(dir, 0);
  return out;
}

function areDistinctMovies(files: string[]): boolean {
  if (files.length <= 1) return false;
  const stems = new Set<string>();
  for (const f of files) {
    const meta = extractFolderMeta(basename(f, extname(f)), 'movie');
    const c = canonicalize(meta.title.replace(/\b(?:cd|disc|disk|part|pt)\s*\d+$/i, '').trim());
    if (c) stems.add(c);
  }
  return stems.size >= 2;
}

/** Detects full Blu-ray (BDMV/STREAM) or DVD (VIDEO_TS) disc-rip movie folders. */
export async function detectDiscRip(dir: string, subdirNames?: string[]): Promise<{ kind: 'bluray' | 'dvd'; files: { path: string; size: number }[] } | null> {
  const names = subdirNames ?? (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name);
  const bdmv = names.find((n) => n.toUpperCase() === 'BDMV');
  if (bdmv) {
    const streamDir = join(dir, bdmv, 'STREAM');
    const streams = await collectMediaFiles(streamDir, /\.m2ts$/i, 1);
    const files = streams.length ? streams : await collectMediaFiles(join(dir, bdmv), VIDEO_RE, 2);
    if (files.length) return { kind: 'bluray', files };
  }
  const videoTs = names.find((n) => n.toUpperCase() === 'VIDEO_TS');
  if (videoTs) {
    const vobs = await collectMediaFiles(join(dir, videoTs), /\.(vob|mpg|mpeg)$/i, 1);
    if (vobs.length) return { kind: 'dvd', files: vobs };
  }
  return null;
}

/** Extracts a single season number from a TV directory name ("Season 2", "Season 2023", "Show - Season 10", "Show S1", "Specials" -> 0). Returns null for multi-season pack folders ("Season 1-4", "S01-S06"). */
export function extractSeasonNumberFromDir(dirName: string): number | null {
  const name = dirName.trim();
  if (!name) return null;
  if (/^(?:specials?|ova|ovas?)$/i.test(name)) return 0;
  // Ignore multi-season pack folders ("Season 1-4", "S01-S06", "Season 1,2,3,4") or movie subdirs ("Season 3b - Movie")
  if (/\b(?:movie|film)\b/i.test(name)) return null;
  if (/\bseason[\s._-]*\d+\s*(?:[-–—,]|and|to)\s*\d+/i.test(name) || /\bs\d{1,2}\s*[-–—]\s*s?\d{1,2}\b/i.test(name)) return null;

  const seasonWord = name.match(/(?:^|[\s._,-])season[\s._-]*((?:19|20)\d{2}|\d{1,2})[a-z]?(?:$|[\s._,()[\]-])/i);
  if (seasonWord) return Number(seasonWord[1]);
  const sShort = name.match(/(?:^|[\s._,-])s((?:19|20)\d{2}|\d{1,2})(?:$|[\s._,()[\]-])/i);
  if (sShort) return Number(sShort[1]);
  return null;
}

const EXCLUDED_SEE_NUMS = new Set([264, 265, 480, 576, 720]);

/**
 * Parses a TV episode filename using both `@muse/parser` and parent season-folder context:
 * - Supports S2023E01, S04E03b, 8x1, Season 1 Episode 2, Episode 28, Ep. 01
 * - Resolves folder-scoped `Season 2/Episode 28`, `Season 3/E04`, `Season 1/001 - Title`, and 3-digit `S1/Show 101` / `S5/Show 511 - 512`
 */
export function parseEpisodeInContext(filePath: string) {
  const stem = basename(filePath, extname(filePath));
  const f = parse(stem);
  const parentDir = basename(dirname(filePath));
  const folderSeason = extractSeasonNumberFromDir(parentDir);

  if (f.season !== undefined && f.episodes?.length) return f;

  // 1. Filename had "Episode 28" / "Ep. 01" (parsed as absoluteEpisodes) inside a single-season folder -> map to aired SxxEyy!
  if (f.absoluteEpisodes?.length && folderSeason !== null) {
    const first = f.absoluteEpisodes[0]!;
    if (first >= 1 && first <= 50) {
      return { ...f, season: folderSeason, episodes: [...f.absoluteEpisodes] };
    }
    return f;
  }

  if (f.airDate || f.absoluteEpisodes?.length) return f;

  // 2. Standalone "E04" / "E04-E05" inside a season folder (no Sxx in filename)
  if (folderSeason !== null) {
    const eOnly = stem.match(/(?<![a-z0-9])e(\d{1,4})(?:[a-d])?(?:-e?(\d{1,4}))?(?![a-z0-9])/i);
    if (eOnly) {
      const a = Number(eOnly[1]);
      const b = eOnly[2] ? Number(eOnly[2]) : a;
      const eps = b > a && b - a <= 20 ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : [a];
      return { ...f, season: folderSeason, episodes: eps };
    }
  }

  // 3. 3-digit SEE / double-SEE matching folder season ("Show S1/Show 101 Title", "Show S5/Show 511 Title - 512 Title")
  if (folderSeason !== null && folderSeason >= 1 && folderSeason <= 9) {
    const seeEps: number[] = [];
    for (const m of stem.matchAll(/(?<![a-z0-9])([1-9]\d{2})(?![a-z0-9])/gi)) {
      const num = Number(m[1]);
      if (EXCLUDED_SEE_NUMS.has(num)) continue;
      const after = stem.slice((m.index ?? 0) + m[0].length);
      if (/^(?:p|i|k|fps|kbps|mbps|bit)/i.test(after)) continue;
      if (Math.floor(num / 100) === folderSeason) {
        const ep = num % 100;
        if (ep >= 1 && ep <= 50 && !seeEps.includes(ep)) seeEps.push(ep);
      }
    }
    if (seeEps.length) {
      seeEps.sort((a, b) => a - b);
      return { ...f, season: folderSeason, episodes: seeEps };
    }
  }

  // 4. Leading episode number inside a season folder ("Season 01/001 - Title", "Season 06/094 - Title", "Season 2/05. Title")
  const leadEp = stem.match(/^\s*(\d{1,3})\s*[-._)]\s+/);
  if (leadEp) {
    const rawNum = leadEp[1]!;
    const n = Number(rawNum);
    if (n >= 1 && n <= 999) {
      // 3-digit zero-padded numbers in Season 2+ or > 35 (e.g. "Season 06/094 - Title") are absolute episode numbers!
      if (rawNum.length === 3 && (folderSeason === null || folderSeason >= 2 || n > 35)) {
        return { ...f, absoluteEpisodes: [n] };
      }
      if (folderSeason !== null && n <= 40) {
        return rawNum.length === 3 && folderSeason === 1
          ? { ...f, season: folderSeason, episodes: [n], absoluteEpisodes: [n] }
          : { ...f, season: folderSeason, episodes: [n] };
      }
      return { ...f, absoluteEpisodes: [n] };
    }
  }

  // 5. Bare anime/dash episode number without leading [Group]: "Show - 042 [1080p]"
  const bareAbs = stem.match(/\s-\s(\d{1,4})(?:v\d)?(?=\s|$|\[|\()/);
  if (bareAbs) {
    const n = Number(bareAbs[1]);
    if (n >= 1 && n <= 2000 && !(n >= 1900 && n <= new Date().getFullYear() + 2)) {
      return folderSeason !== null && n <= 40
        ? { ...f, season: folderSeason, episodes: [n], absoluteEpisodes: [n] }
        : { ...f, absoluteEpisodes: [n] };
    }
  }

  return f;
}

/** Analyzes TV episode files for numbering style (aired SxxEyy, anime absolute, daily) and unparseable files. */
/** Summarizes on-disk season and episode counts from a TV folder's video files for disambiguating yearless remakes. */
export function summarizeSeriesFiles(filePaths: string[]): SeriesDiskStats {
  const seasons = new Set<number>();
  const maxEpisodeBySeason: Record<number, number> = {};
  let maxSeason = 0;
  let episodeCount = 0;
  for (const p of filePaths) {
    const f = parseEpisodeInContext(p);
    if (f.season !== undefined && f.episodes?.length) {
      if (f.season > 0 && f.season < 1000) {
        seasons.add(f.season);
        if (f.season > maxSeason) maxSeason = f.season;
        const maxEp = Math.max(...f.episodes);
        maxEpisodeBySeason[f.season] = Math.max(maxEpisodeBySeason[f.season] ?? 0, maxEp);
      }
      episodeCount += f.episodes.length;
    } else if (f.absoluteEpisodes?.length) {
      episodeCount += f.absoluteEpisodes.length;
    } else if (f.airDate) {
      episodeCount += 1;
    }
  }
  return { maxSeason, seasonCount: seasons.size, episodeCount, maxEpisodeBySeason };
}

export function analyzeEpisodeFiles(filePaths: string[]): EpisodeAnalysis {
  let aired = 0;
  let absolute = 0;
  let daily = 0;
  const seasons = new Set<number>();
  const maxEpisodeBySeason: Record<number, number> = {};
  let maxSeason = 0;
  let episodeCount = 0;
  const parsedSamples: { file: string; label: string }[] = [];
  const unparsedSamples: string[] = [];

  for (const p of filePaths) {
    const name = basename(p);
    const f = parseEpisodeInContext(p);
    if (f.season !== undefined && f.episodes?.length) {
      aired++;
      if (f.season > 0 && f.season < 1000) {
        seasons.add(f.season);
        if (f.season > maxSeason) maxSeason = f.season;
        const maxEp = Math.max(...f.episodes);
        maxEpisodeBySeason[f.season] = Math.max(maxEpisodeBySeason[f.season] ?? 0, maxEp);
      }
      episodeCount += f.episodes.length;
      if (parsedSamples.length < 20) {
        const sStr = f.season >= 1000 ? String(f.season) : String(f.season).padStart(2, '0');
        const eps = f.episodes.map((e) => `E${String(e).padStart(2, '0')}`).join('');
        parsedSamples.push({ file: name, label: `S${sStr}${eps}` });
      }
    } else if (f.absoluteEpisodes?.length) {
      absolute++;
      episodeCount += f.absoluteEpisodes.length;
      if (parsedSamples.length < 20) {
        parsedSamples.push({ file: name, label: `Ep ${String(f.absoluteEpisodes[0]).padStart(2, '0')}` });
      }
    } else if (f.airDate) {
      daily++;
      episodeCount += 1;
      if (parsedSamples.length < 20) parsedSamples.push({ file: name, label: f.airDate });
    } else if (unparsedSamples.length < 15) {
      unparsedSamples.push(name);
    }
  }

  const parsedCount = aired + absolute + daily;
  const unparsedCount = Math.max(0, filePaths.length - parsedCount);
  const styles = [aired > 0 && 'aired', absolute > 0 && 'absolute', daily > 0 && 'daily'].filter(Boolean) as ('aired' | 'absolute' | 'daily')[];
  const numberingStyle: EpisodeAnalysis['numberingStyle'] =
    styles.length === 0 ? 'unknown' : styles.length > 1 ? 'mixed' : styles[0]!;
  const suggestedOrdering: 'aired' | 'absolute' = absolute > aired && absolute >= 2 ? 'absolute' : 'aired';
  return {
    numberingStyle,
    suggestedOrdering,
    parsedCount,
    unparsedCount,
    parsedSamples,
    unparsedSamples,
    diskStats: { maxSeason, seasonCount: seasons.size, episodeCount, maxEpisodeBySeason },
  };
}

/** Detects if the user accidentally scanned a folder with the wrong media type selected. */
export async function detectKindHint(rootPath: string, kind: ImportKind, items: DiscoveredItem[]): Promise<KindHint | null> {
  if (kind === 'movie' && items.length >= 1) {
    const tvLike = items.filter((it) =>
      it.sampleFiles.some((f) => EPISODE_FILE_RE.test(f)) || EPISODE_FILE_RE.test(it.name) || SEASON_DIR_RE.test(it.name),
    ).length;
    const pct = Math.round((tvLike / items.length) * 100);
    const singleShowSeason = items.length === 1 && tvLike === 1 && (
      items[0]!.sampleFiles.filter((f) => EPISODE_FILE_RE.test(f)).length >= 2 || SEASON_DIR_RE.test(items[0]!.name)
    );
    if ((tvLike >= 2 && pct >= 40) || singleShowSeason) {
      return { suggestedKind: 'series', confidencePct: pct, reason: `${pct}% of items look like TV episodes (S01E01 / Season folders).` };
    }
  }
  if (kind === 'series' && items.length >= 3) {
    const movieLike = items.filter((it) =>
      !it.isLooseFile && it.fileCount <= 2 && it.episodeAnalysis?.parsedCount === 0 && it.parsedYear !== null,
    ).length;
    const pct = Math.round((movieLike / items.length) * 100);
    if (pct >= 60) {
      return { suggestedKind: 'movie', confidencePct: pct, reason: `${pct}% of folders look like single-file movies rather than TV series.` };
    }
  }
  if (items.length === 0) {
    const sampleAudio = await collectMediaFiles(rootPath, AUDIO_RE, 3);
    if (sampleAudio.length >= 3 && kind !== 'music') {
      return { suggestedKind: 'music', confidencePct: 95, reason: `Found ${sampleAudio.length} audio files here — switch to Music?` };
    }
    const sampleVideo = await collectMediaFiles(rootPath, VIDEO_RE, 3);
    if (sampleVideo.length >= 2 && kind === 'music') {
      const epCount = sampleVideo.filter((f) => EPISODE_FILE_RE.test(basename(f.path))).length;
      const suggestedKind: ImportKind = epCount > sampleVideo.length / 2 ? 'series' : 'movie';
      return { suggestedKind, confidencePct: 90, reason: `Found ${sampleVideo.length} video files here — switch to ${suggestedKind === 'series' ? 'TV shows' : 'Movies'}?` };
    }
  }
  return null;
}

export type DetectedMediaFolder = {
  path: string;
  name: string;
  kind: ImportKind;
  estimatedItems: number;
  reason: string;
};

/** Inspects child folders of a parent media mount (e.g. `/media`) and classifies each as Movies, TV shows, or Music. */
export async function detectMediaSubfolders(rootPath: string): Promise<DetectedMediaFolder[]> {
  const root = rootPath.replace(/\/+$/, '') || '/';
  const st = await stat(root).catch(() => undefined);
  if (!st?.isDirectory()) throw Object.assign(new Error(`Folder not found: ${root}`), { statusCode: 400 });

  const entries = (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory() && !isSystemJunkDir(e.name) && !EXTRA_DIR_RE.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 60);

  const out: DetectedMediaFolder[] = [];
  for (const e of entries) {
    const full = join(root, e.name);
    const children = (await readdir(full, { withFileTypes: true }).catch(() => [])).filter((c) => !isSystemJunkDir(c.name));
    if (!children.length) continue;

    const lower = e.name.toLowerCase();
    let audioHits = 0;
    let videoHits = 0;
    let epHits = 0;
    let seasonDirHits = 0;

    for (const c of children.slice(0, 30)) {
      if (c.isFile()) {
        if (AUDIO_RE.test(c.name)) audioHits++;
        else if (VIDEO_RE.test(c.name)) {
          videoHits++;
          if (EPISODE_FILE_RE.test(c.name)) epHits++;
        }
      } else if (c.isDirectory() && !EXTRA_DIR_RE.test(c.name)) {
        const sub = (await readdir(join(full, c.name), { withFileTypes: true }).catch(() => [])).filter((x) => !isSystemJunkDir(x.name));
        for (const s of sub.slice(0, 12)) {
          if (s.isDirectory() && SEASON_DIR_RE.test(s.name)) seasonDirHits++;
          else if (s.isFile()) {
            if (AUDIO_RE.test(s.name)) audioHits++;
            else if (VIDEO_RE.test(s.name)) {
              videoHits++;
              if (EPISODE_FILE_RE.test(s.name)) epHits++;
            }
          } else if (s.isDirectory()) {
            const sub2 = (await readdir(join(full, c.name, s.name), { withFileTypes: true }).catch(() => [])).slice(0, 8);
            if (sub2.some((x) => x.isFile() && AUDIO_RE.test(x.name))) audioHits++;
            if (sub2.some((x) => x.isFile() && VIDEO_RE.test(x.name))) {
              videoHits++;
              if (sub2.some((x) => x.isFile() && EPISODE_FILE_RE.test(x.name))) epHits++;
            }
          }
        }
      }
    }

    const totalHits = audioHits + videoHits + seasonDirHits;
    if (!totalHits) continue;

    let kind: ImportKind;
    let reason: string;
    if (audioHits > videoHits && audioHits >= 2) {
      kind = 'music';
      reason = 'Audio tracks & album folders detected';
    } else if (seasonDirHits >= 1 || epHits >= 2 || /\b(tv|shows?|series|anime|kdrama|documentary series)\b/i.test(lower)) {
      kind = 'series';
      reason = seasonDirHits ? `${seasonDirHits} season folder${seasonDirHits === 1 ? '' : 's'} detected` : epHits ? 'Episode naming (SxxEyy) detected' : 'Folder name suggests TV';
    } else if (/\b(music|audio|flac|mp3|albums?|artists?)\b/i.test(lower) && audioHits > 0) {
      kind = 'music';
      reason = 'Music folder name & audio files';
    } else {
      kind = 'movie';
      reason = /\b(movies?|films?|cinema|4k|uhd)\b/i.test(lower) ? 'Movie folder & video files' : 'Video files detected';
    }

    const estDirs = children.filter((c) => c.isDirectory() && !EXTRA_DIR_RE.test(c.name)).length;
    const estFiles = children.filter((c) => c.isFile() && (kind === 'music' ? AUDIO_RE.test(c.name) : VIDEO_RE.test(c.name))).length;
    out.push({ path: full, name: e.name, kind, estimatedItems: Math.max(estDirs, estFiles), reason });
  }
  return out;
}

/**
 * Discovers every movie, TV show (including grouped loose episode files), or music artist under `rootPath`.
 * Automatically skips NAS/OS junk directories and user-ignored folders.
 */
export async function discoverLibraryItems(
  db: pg.Pool,
  rootPath: string,
  kind: ImportKind,
  onProgress?: (discovered: number, current: string) => void,
): Promise<DiscoveredItem[]> {
  const root = rootPath.replace(/\/+$/, '') || '/';
  const rootStat = await stat(root).catch(() => undefined);
  if (!rootStat?.isDirectory()) {
    throw Object.assign(new Error(`Muse 360 can’t see a folder at ${root}. Check the path and permissions.`), { statusCode: 400 });
  }

  const [knownWorks, knownFiles, ignoredList, ignorePatterns] = await Promise.all([
    db.query<{ id: string; title: string; path: string }>(`select id, title, path from work where path is not null and added_at is not null and status = 'active'`),
    db.query<{ path: string; work_id: string; title: string }>(`select f.path, f.work_id, w.title from file f join work w on w.id = f.work_id where w.added_at is not null and w.status = 'active'`),
    getIgnoredPaths(db),
    getIgnorePatterns(db),
  ]);
  const workByPath = new Map(knownWorks.rows.map((w) => [w.path.replace(/\/+$/, ''), w]));
  const workByFile = new Map(knownFiles.rows.map((f) => [f.path, f]));
  const ignored = new Set(ignoredList);
  const compiledIgnore = compileIgnorePatterns(ignorePatterns);
  const isIgnored = (p: string) => {
    const clean = p.replace(/\/+$/, '');
    if (ignored.has(clean)) return true;
    const rel = relative(root, clean);
    return matchesIgnorePattern(rel || basename(clean), compiledIgnore);
  };

  const items: DiscoveredItem[] = [];

  const pushMovieDir = async (dir: string, directFiles: { path: string; size: number }[], discRip: 'bluray' | 'dvd' | null = null) => {
    if (isIgnored(dir)) return;
    const allFiles = directFiles.length ? directFiles : await collectMediaFiles(dir, VIDEO_RE, 3);
    if (!allFiles.length) return;
    allFiles.sort((a, b) => b.size - a.size);
    const primary = allFiles[0]!.path;
    const name = basename(dir);
    const nfo = await readFolderNfo(dir, 'movie', primary);
    const folderIds = extractEmbeddedIds(name, 'movie');
    const fileIds = extractEmbeddedIds(basename(primary), 'movie');
    const embeddedAliases = mergeAliases(mergeAliases(folderIds, nfo.aliases), fileIds);
    const meta = extractFolderMeta(name, 'movie', discRip ? undefined : primary);
    const existing = workByPath.get(dir) ?? workByFile.get(primary);
    items.push({
      id: randomUUID(),
      path: dir,
      relPath: relative(root, dir) || name,
      name,
      kind: 'movie',
      isLooseFile: false,
      discRip,
      primaryFile: primary,
      fileCount: allFiles.length,
      seasonCount: 0,
      albumCount: 0,
      totalBytes: allFiles.reduce((s, f) => s + f.size, 0),
      quality: discRip === 'bluray' ? 'BluRay Disc' : discRip === 'dvd' ? 'DVD Disc' : bestQualityFromFiles(allFiles.map((f) => f.path)),
      sampleFiles: allFiles.slice(0, 3).map((f) => basename(f.path)),
      parsedTitle: meta.title,
      parsedYear: meta.year,
      parsedCountry: meta.country,
      altTitles: meta.altTitles,
      embeddedAliases,
      nfoSource: nfo.aliases.length > 0 && !folderIds.length,
      nfoTitle: nfo.title ?? null,
      nfoYear: nfo.year ?? null,
      alreadyInLibrary: Boolean(existing),
      existingWorkId: existing ? ('work_id' in existing ? existing.work_id : existing.id) : null,
      existingTitle: existing?.title ?? null,
    });
    onProgress?.(items.length, name);
  };

  const pushLooseMovie = async (filePath: string, size: number) => {
    if (isIgnored(filePath)) return;
    const name = basename(filePath);
    const stem = basename(filePath, extname(filePath));
    const nfoPath = join(dirname(filePath), `${stem}.nfo`);
    const nfoText = await readFile(nfoPath, 'utf8').catch(() => '');
    const nfo = nfoText ? parseNfoContent(nfoText, 'movie') : { aliases: [] };
    const fileIds = extractEmbeddedIds(name, 'movie');
    const embeddedAliases = mergeAliases(fileIds, nfo.aliases);
    const meta = extractFolderMeta(stem, 'movie');
    const existing = workByFile.get(filePath);
    items.push({
      id: randomUUID(),
      path: filePath,
      relPath: relative(root, filePath) || name,
      name,
      kind: 'movie',
      isLooseFile: true,
      primaryFile: filePath,
      fileCount: 1,
      seasonCount: 0,
      albumCount: 0,
      totalBytes: size,
      quality: bestQualityFromFiles([filePath]),
      sampleFiles: [name],
      parsedTitle: meta.title,
      parsedYear: meta.year,
      parsedCountry: meta.country,
      altTitles: meta.altTitles,
      embeddedAliases,
      nfoSource: nfo.aliases.length > 0 && !fileIds.length,
      nfoTitle: nfo.title ?? null,
      nfoYear: nfo.year ?? null,
      alreadyInLibrary: Boolean(existing),
      existingWorkId: existing?.work_id ?? null,
      existingTitle: existing?.title ?? null,
    });
    onProgress?.(items.length, name);
  };

  const walkMovies = async (dir: string, depth: number) => {
    if (depth > 0 && isIgnored(dir)) return;
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => !isSystemJunkDir(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    const subdirs = entries.filter((e) => e.isDirectory() && !EXTRA_DIR_RE.test(e.name));
    const directVideos: { path: string; size: number }[] = [];
    for (const e of entries) {
      if (!e.isFile() || !VIDEO_RE.test(e.name)) continue;
      const full = join(dir, e.name);
      const s = await stat(full).catch(() => undefined);
      if (!s) continue;
      if (SAMPLE_RE.test(e.name) && s.size < 300 * 2 ** 20) continue;
      directVideos.push({ path: full, size: s.size });
    }

    if (depth === 0) {
      for (const v of directVideos) await pushLooseMovie(v.path, v.size);
      for (const d of subdirs) await walkMovies(join(dir, d.name), 1);
      return;
    }

    // Full Blu-ray (BDMV/STREAM) or DVD (VIDEO_TS) folder rip -> treat as one movie folder!
    const disc = await detectDiscRip(dir, subdirs.map((d) => d.name));
    if (disc) {
      await pushMovieDir(dir, disc.files, disc.kind);
      return;
    }

    if (directVideos.length > 0) {
      if (areDistinctMovies(directVideos.map((v) => v.path))) {
        for (const v of directVideos) await pushLooseMovie(v.path, v.size);
        if (depth < 3) for (const d of subdirs) await walkMovies(join(dir, d.name), depth + 1);
      } else {
        await pushMovieDir(dir, directVideos);
      }
      return;
    }

    if (subdirs.length > 0 && depth < 3) {
      for (const d of subdirs) await walkMovies(join(dir, d.name), depth + 1);
    } else if (subdirs.length > 0) {
      await pushMovieDir(dir, []);
    }
  };

  const walkSeries = async (dir: string, depth: number) => {
    if (depth > 0 && isIgnored(dir)) return;
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => !isSystemJunkDir(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    const subdirs = entries.filter((e) => e.isDirectory() && !EXTRA_DIR_RE.test(e.name));

    if (depth === 0) {
      // Group any loose TV episode files sitting directly in the TV root folder by parsed show title!
      const looseGroups = new Map<string, { displayTitle: string; year: number | null; files: { path: string; size: number; season: number }[] }>();
      for (const e of entries) {
        if (!e.isFile() || !VIDEO_RE.test(e.name) || SAMPLE_RE.test(e.name)) continue;
        const full = join(dir, e.name);
        if (isIgnored(full)) continue;
        const s = await stat(full).catch(() => undefined);
        if (!s) continue;
        const p = parse(basename(e.name, extname(e.name)));
        const title = fixTrailingArticle(p.title || basename(e.name, extname(e.name)));
        const key = stripArticle(canonicalize(title)) || e.name.toLowerCase();
        const g = looseGroups.get(key) ?? { displayTitle: title, year: p.year ?? null, files: [] };
        if (!g.year && p.year) g.year = p.year;
        g.files.push({ path: full, size: s.size, season: p.season ?? 1 });
        looseGroups.set(key, g);
      }
      for (const g of looseGroups.values()) {
        g.files.sort((a, b) => a.path.localeCompare(b.path));
        const primary = g.files[0]!.path;
        const seasons = new Set(g.files.map((f) => f.season));
        const existing = g.files.map((f) => workByFile.get(f.path)).find(Boolean);
        const embeddedAliases = extractEmbeddedIds(basename(primary), 'series');
        const meta = extractFolderMeta(g.displayTitle, 'series');
        const looseFilePaths = g.files.map((f) => f.path);
        items.push({
          id: randomUUID(),
          path: primary,
          relPath: `${g.displayTitle} (${g.files.length} loose episode${g.files.length === 1 ? '' : 's'})`,
          name: g.displayTitle,
          kind: 'series',
          isLooseFile: true,
          loosePaths: looseFilePaths,
          primaryFile: primary,
          episodeAnalysis: analyzeEpisodeFiles(looseFilePaths),
          fileCount: g.files.length,
          seasonCount: seasons.size || 1,
          albumCount: 0,
          totalBytes: g.files.reduce((sum, f) => sum + f.size, 0),
          quality: bestQualityFromFiles(g.files.map((f) => f.path)),
          sampleFiles: g.files.slice(0, 3).map((f) => basename(f.path)),
          parsedTitle: meta.title,
          parsedYear: g.year ?? meta.year,
          parsedCountry: meta.country,
          altTitles: meta.altTitles,
          embeddedAliases,
          nfoSource: false,
          alreadyInLibrary: Boolean(existing),
          existingWorkId: existing?.work_id ?? null,
          existingTitle: existing?.title ?? null,
        });
        onProgress?.(items.length, g.displayTitle);
      }

      for (const d of subdirs) await walkSeries(join(dir, d.name), 1);
      return;
    }

    const directVideos = entries.filter((e) => e.isFile() && VIDEO_RE.test(e.name) && !SAMPLE_RE.test(e.name));
    const hasSeasonDirs = subdirs.some((d) => SEASON_DIR_RE.test(d.name));
    const hasTvshowNfo = entries.some((e) => e.isFile() && e.name.toLowerCase() === 'tvshow.nfo');
    const hasEpisodeFiles = directVideos.some((f) => EPISODE_FILE_RE.test(f.name));

    if (!hasSeasonDirs && !hasTvshowNfo && !directVideos.length && subdirs.length > 0 && depth < 2) {
      let looksLikeGroup = false;
      for (const child of subdirs.slice(0, 5)) {
        const sub = await readdir(join(dir, child.name), { withFileTypes: true }).catch(() => []);
        if (sub.some((x) => (x.isDirectory() && SEASON_DIR_RE.test(x.name)) || (x.isFile() && (VIDEO_RE.test(x.name) || x.name.toLowerCase() === 'tvshow.nfo')))) {
          looksLikeGroup = true;
          break;
        }
      }
      if (looksLikeGroup) {
        for (const d of subdirs) await walkSeries(join(dir, d.name), depth + 1);
        return;
      }
    }

    if (!hasSeasonDirs && !hasTvshowNfo && !hasEpisodeFiles && !directVideos.length && !subdirs.length) return;
    const allFiles = await collectMediaFiles(dir, VIDEO_RE, 4);
    if (!allFiles.length) return;

    const name = basename(dir);
    const nfo = await readFolderNfo(dir, 'series');
    const folderIds = extractEmbeddedIds(name, 'series');
    const sampleEp = allFiles[0]!.path;
    const embeddedAliases = mergeAliases(folderIds, nfo.aliases);
    const meta = extractFolderMeta(name, 'series', sampleEp);

    const seasons = new Set<number>();
    for (const d of subdirs) {
      const m = d.name.match(/^(?:season[\s._-]*|s)(\d{1,2})$/i);
      if (m) seasons.add(Number(m[1]));
      else if (/^specials?$/i.test(d.name)) seasons.add(0);
    }
    if (!seasons.size) {
      for (const f of allFiles.slice(0, 60)) {
        const p = parse(basename(f.path, extname(f.path)));
        if (p.season !== undefined) seasons.add(p.season);
      }
    }

    const existing = workByPath.get(dir) ?? workByFile.get(sampleEp);
    const epAnalysis = analyzeEpisodeFiles(allFiles.map((f) => f.path));
    items.push({
      id: randomUUID(),
      path: dir,
      relPath: relative(root, dir) || name,
      name,
      kind: 'series',
      isLooseFile: false,
      primaryFile: sampleEp,
      episodeAnalysis: epAnalysis,
      fileCount: allFiles.length,
      seasonCount: seasons.size || 1,
      albumCount: 0,
      totalBytes: allFiles.reduce((s, f) => s + f.size, 0),
      quality: bestQualityFromFiles(allFiles.map((f) => f.path)),
      sampleFiles: allFiles.slice(0, 3).map((f) => basename(f.path)),
      parsedTitle: meta.title,
      parsedYear: meta.year,
      parsedCountry: meta.country,
      altTitles: meta.altTitles,
      embeddedAliases,
      nfoSource: nfo.aliases.length > 0 && !folderIds.length,
      nfoTitle: nfo.title ?? null,
      nfoYear: nfo.year ?? null,
      alreadyInLibrary: Boolean(existing),
      existingWorkId: existing ? ('work_id' in existing ? existing.work_id : existing.id) : null,
      existingTitle: existing?.title ?? null,
    });
    onProgress?.(items.length, name);
  };

  const walkMusic = async (dir: string) => {
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory() && !isSystemJunkDir(e.name) && !EXTRA_DIR_RE.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    // Group flat "Artist - Album (Year)" folders under their artist so they aren't misidentified as separate artists.
    const flatGroups = new Map<string, {
      artistName: string;
      dirs: string[];
      albumNames: string[];
      files: { path: string; size: number }[];
      embeddedAliases: Alias[];
      nfoSource: boolean;
      nfoTitle: string | null;
      existing?: { id: string; title: string };
    }>();

    for (const e of entries) {
      const full = join(dir, e.name);
      if (isIgnored(full)) continue;
      const allFiles = (await collectMediaFiles(full, AUDIO_RE, 4)).filter((f) => !isIgnored(f.path));
      if (!allFiles.length) continue;

      const subdirs = (await readdir(full, { withFileTypes: true }).catch(() => []))
        .filter((d) => d.isDirectory() && !isSystemJunkDir(d.name))
        .map((d) => d.name);
      const nonDiscSubdirs = subdirs.filter((s) => !DISC_SUBDIR_RE.test(s));
      const isCompilation = COMPILATION_DIR_RE.test(e.name);
      const nfo = await readFolderNfo(full, 'music');
      const folderIds = extractEmbeddedIds(e.name, 'music');
      const embeddedAliases = mergeAliases(folderIds, nfo.aliases);

      // Flat album layout: no non-disc album subfolders and folder name is "Artist - Album".
      const flatMatch = !isCompilation && nonDiscSubdirs.length === 0 ? e.name.match(/^(.+?)\s+-\s+(.+)$/) : null;
      if (flatMatch && flatMatch[1]!.trim().length >= 2 && flatMatch[2]!.trim().length >= 2) {
        const artistMeta = extractFolderMeta(flatMatch[1]!.trim(), 'music');
        const artistName = artistMeta.title || flatMatch[1]!.trim();
        const albumName = flatMatch[2]!.trim();
        const key = canonicalize(artistName) || artistName.toLowerCase();
        const g = flatGroups.get(key) ?? {
          artistName,
          dirs: [],
          albumNames: [],
          files: [],
          embeddedAliases: [],
          nfoSource: false,
          nfoTitle: null,
          existing: workByPath.get(full),
        };
        g.dirs.push(full);
        g.albumNames.push(albumName);
        g.files.push(...allFiles);
        g.embeddedAliases = mergeAliases(g.embeddedAliases, embeddedAliases);
        if (nfo.aliases.length > 0 && !folderIds.length) g.nfoSource = true;
        if (nfo.title && !g.nfoTitle) g.nfoTitle = nfo.title;
        if (!g.existing) g.existing = workByPath.get(full);
        flatGroups.set(key, g);
        continue;
      }

      const meta = extractFolderMeta(e.name, 'music');
      const existing = workByPath.get(full);
      items.push({
        id: randomUUID(),
        path: full,
        relPath: relative(root, full) || e.name,
        name: e.name,
        kind: 'music',
        isLooseFile: false,
        isCompilation,
        primaryFile: allFiles[0]!.path,
        albumFolders: subdirs,
        fileCount: allFiles.length,
        seasonCount: 0,
        albumCount: subdirs.length || 1,
        totalBytes: allFiles.reduce((s, f) => s + f.size, 0),
        quality: extname(allFiles[0]!.path).replace(/^\./, '').toUpperCase() || null,
        sampleFiles: subdirs.slice(0, 3),
        parsedTitle: isCompilation ? 'Various Artists' : meta.title,
        parsedYear: null,
        parsedCountry: null,
        altTitles: [],
        embeddedAliases,
        nfoSource: nfo.aliases.length > 0 && !folderIds.length,
        nfoTitle: nfo.title ?? null,
        nfoYear: null,
        alreadyInLibrary: Boolean(existing),
        existingWorkId: existing?.id ?? null,
        existingTitle: existing?.title ?? null,
      });
      onProgress?.(items.length, e.name);
    }

    for (const g of flatGroups.values()) {
      const primaryDir = g.dirs[0]!;
      items.push({
        id: randomUUID(),
        path: primaryDir,
        relPath: g.dirs.length > 1 ? `${g.artistName} (${g.dirs.length} album folders)` : (relative(root, primaryDir) || basename(primaryDir)),
        name: g.artistName,
        kind: 'music',
        isLooseFile: false,
        flatAlbumDirs: g.dirs,
        primaryFile: g.files[0]!.path,
        albumFolders: g.albumNames,
        fileCount: g.files.length,
        seasonCount: 0,
        albumCount: g.albumNames.length,
        totalBytes: g.files.reduce((s, f) => s + f.size, 0),
        quality: extname(g.files[0]!.path).replace(/^\./, '').toUpperCase() || null,
        sampleFiles: g.albumNames.slice(0, 3),
        parsedTitle: g.artistName,
        parsedYear: null,
        parsedCountry: null,
        altTitles: [],
        embeddedAliases: g.embeddedAliases,
        nfoSource: g.nfoSource,
        nfoTitle: g.nfoTitle,
        nfoYear: null,
        alreadyInLibrary: Boolean(g.existing),
        existingWorkId: g.existing?.id ?? null,
        existingTitle: g.existing?.title ?? null,
      });
      onProgress?.(items.length, g.artistName);
    }
  };

  if (kind === 'movie') await walkMovies(root, 0);
  else if (kind === 'series') await walkSeries(root, 0);
  else await walkMusic(root);

  return items;
}

// ---------- Duplicate & Multi-Version Detection ----------

/**
 * Annotates scanned items with in-scan duplicates (e.g. 1080p + 4K copy of the same film)
 * and existing library ID conflicts (same TMDB/MBID already in MUSE at another path).
 */
export async function annotateDuplicates(db: pg.Pool, items: ScanItem[], kind: ImportKind): Promise<number> {
  const matched = items.filter((it) => !it.alreadyInLibrary && it.match?.id);
  if (!matched.length) return 0;

  // 1. Check against external_ids already in the active library.
  const provider = kind === 'music' ? 'musicbrainz' : 'tmdb';
  const namespace = kind === 'music' ? 'artist' : kind === 'movie' ? 'movie' : 'tv';
  const ids = [...new Set(matched.map((it) => it.match!.id))];
  const { rows: existingRows } = await db.query<{ value: string; work_id: string; title: string }>(
    `select e.value, e.work_id, w.title
     from external_id e join work w on w.id = e.work_id
     where e.provider = $1 and e.namespace = $2 and e.value = any ($3::text[])
       and e.status = 'current' and w.added_at is not null and w.status = 'active'`,
    [provider, namespace, ids],
  );
  const existingById = new Map(existingRows.map((r) => [r.value, r]));

  // 2. Group within this scan by matched provider:id.
  const groups = new Map<string, ScanItem[]>();
  for (const it of matched) {
    const k = `${it.match!.provider}:${it.match!.id}`;
    const list = groups.get(k) ?? [];
    list.push(it);
    groups.set(k, list);
  }

  let duplicateCount = 0;
  for (const it of items) {
    it.duplicateGroupKey = null;
    it.duplicateOfExistingWorkId = null;
    it.duplicateOfExistingTitle = null;
    it.recommendedBest = false;
  }

  for (const [k, group] of groups) {
    const existing = existingById.get(group[0]!.match!.id);
    if (group.length > 1) {
      const sorted = [...group].sort((a, b) => qualityScore(b) - qualityScore(a));
      sorted[0]!.recommendedBest = true;
      for (const it of group) {
        it.duplicateGroupKey = k;
        if (existing) {
          it.duplicateOfExistingWorkId = existing.work_id;
          it.duplicateOfExistingTitle = existing.title;
        }
        duplicateCount++;
      }
    } else if (existing) {
      const it = group[0]!;
      it.duplicateGroupKey = k;
      it.duplicateOfExistingWorkId = existing.work_id;
      it.duplicateOfExistingTitle = existing.title;
      duplicateCount++;
    }
  }
  return duplicateCount;
}

// ---------- Persistent Scan Session Manager ----------

const sessions = new Map<string, ScanSession>();
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

function pruneMemorySessions() {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (s.finishedAt && now - s.finishedAt > SESSION_TTL_MS) sessions.delete(id);
  }
  while (sessions.size > 20) {
    const oldest = sessions.keys().next().value;
    if (oldest) sessions.delete(oldest);
    else break;
  }
}

async function persistSession(db: pg.Pool, s: ScanSession) {
  const payload = {
    startedAt: s.startedAt,
    finishedAt: s.finishedAt ?? null,
    processed: s.processed,
    total: s.total,
    current: s.current,
    error: s.error ?? null,
    counts: s.counts,
    kindHint: s.kindHint ?? null,
    items: s.items.filter(Boolean),
    edits: s.edits,
    importResult: s.importResult ?? null,
  };
  await db.query(
    `insert into library_import_session (id, path, kind, phase, state, updated_at)
     values ($1, $2, $3, $4, $5::jsonb, now())
     on conflict (id) do update set phase = excluded.phase, state = excluded.state, updated_at = now()`,
    [s.id, s.path, s.kind, s.phase, JSON.stringify(payload)],
  ).catch(() => undefined);
}

/** Deletes persisted Library Import sessions older than `maxAgeDays` (called by the daily prune-jobs worker). */
export async function pruneLibraryImportSessions(db: pg.Pool, maxAgeDays = 30): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `delete from library_import_session where updated_at < now() - make_interval(days => $1) returning id`,
    [maxAgeDays],
  ).catch(() => ({ rows: [] as { id: string }[] }));
  for (const r of rows) sessions.delete(r.id);
  return rows.length;
}

export function sessionSummary(s: ScanSession) {
  const elapsedMs = (s.finishedAt ?? Date.now()) - s.startedAt;
  const rate = s.processed > 0 ? elapsedMs / s.processed : 0;
  const remaining = Math.max(0, s.total - s.processed);
  return {
    id: s.id,
    path: s.path,
    kind: s.kind,
    phase: s.phase,
    error: s.error,
    processed: s.processed,
    total: s.total,
    current: s.current,
    counts: s.counts,
    kindHint: s.kindHint ?? null,
    elapsedMs,
    etaMs: s.phase === 'matching' && rate > 0 ? Math.round(rate * remaining) : 0,
    edits: s.edits,
    importResult: s.importResult,
  };
}

/** Loads an active or persisted Library Import session (memory first, Postgres fallback). */
export async function getLibraryScan(db: pg.Pool, id: string): Promise<ScanSession | undefined> {
  const cached = sessions.get(id);
  if (cached) return cached;
  const { rows: [row] } = await db.query<{
    id: string; path: string; kind: ImportKind; phase: ScanSession['phase'];
    state: {
      startedAt?: number; finishedAt?: number | null; processed?: number; total?: number;
      current?: string; error?: string | null; counts?: ScanCounts; kindHint?: KindHint | null;
      items?: ScanItem[]; edits?: SessionEdits; importResult?: ScanSession['importResult'] | null;
    };
  }>(`select id, path, kind, phase, state from library_import_session where id = $1`, [id]).catch(() => ({ rows: [] }));
  if (!row) return undefined;
  const st = row.state ?? {};
  const loaded: ScanSession = {
    id: row.id,
    path: row.path,
    kind: row.kind,
    phase: row.phase,
    error: st.error ?? undefined,
    startedAt: st.startedAt ?? Date.now(),
    finishedAt: st.finishedAt ?? undefined,
    processed: st.processed ?? 0,
    total: st.total ?? 0,
    current: st.current ?? '',
    counts: st.counts ?? { total: 0, exact: 0, high: 0, review: 0, unmatched: 0, alreadyInLibrary: 0, duplicates: 0 },
    kindHint: st.kindHint ?? null,
    items: st.items ?? [],
    edits: st.edits ?? { overrides: {}, selected: {}, perItem: {} },
    importResult: st.importResult ?? undefined,
    cancelled: row.phase === 'cancelled',
  };
  sessions.set(loaded.id, loaded);
  return loaded;
}

/** Lists recent persisted scan sessions so users can resume a large review after reloading. */
export async function listRecentLibraryScans(db: pg.Pool) {
  const { rows } = await db.query<{
    id: string; path: string; kind: ImportKind; phase: string; updated_at: Date;
    counts: ScanCounts | null;
  }>(
    `select id, path, kind, phase, updated_at, state->'counts' as counts
     from library_import_session
     where phase in ('ready', 'done', 'matching', 'importing')
     order by updated_at desc limit 8`,
  ).catch(() => ({ rows: [] }));
  return rows.map((r) => ({
    id: r.id,
    path: r.path,
    kind: r.kind,
    phase: r.phase,
    updatedAt: r.updated_at.toISOString(),
    counts: r.counts ?? { total: 0, exact: 0, high: 0, review: 0, unmatched: 0, alreadyInLibrary: 0, duplicates: 0 },
  }));
}

/** Computes effective items for a session with manual overrides, live duplicates, and ignored paths applied. */
export function computeEffectiveSessionItems(s: ScanSession, ignoredSet?: Set<string>) {
  const base = s.items
    .filter((it): it is ScanItem => Boolean(it) && !(ignoredSet?.has(it.path.replace(/\/+$/, ''))))
    .map((it) => {
      const manual = s.edits.overrides[it.id];
      return manual ? { ...it, match: manual, confidence: 'manual' as MatchConfidence, reason: '' } : it;
    });

  const byKey = new Map<string, ScanItem[]>();
  for (const it of base) {
    if (it.alreadyInLibrary || !it.match?.id) continue;
    const k = `${it.match.provider}:${it.match.id}`;
    const list = byKey.get(k) ?? [];
    list.push(it);
    byKey.set(k, list);
  }
  const bestIdByKey = new Map<string, string>();
  for (const [k, group] of byKey) {
    if (group.length > 1) {
      const sorted = [...group].sort((a, b) => qualityScore(b) - qualityScore(a));
      bestIdByKey.set(k, sorted[0]!.id);
    }
  }

  return base.map((it) => {
    if (it.alreadyInLibrary || !it.match?.id) return it;
    const k = `${it.match.provider}:${it.match.id}`;
    const group = byKey.get(k);
    if (group && group.length > 1) {
      return { ...it, duplicateGroupKey: k, recommendedBest: bestIdByKey.get(k) === it.id };
    }
    if (it.duplicateOfExistingWorkId) return { ...it, duplicateGroupKey: k, recommendedBest: false };
    return { ...it, duplicateGroupKey: null, recommendedBest: false };
  });
}

function defaultSelectedFor(it: ScanItem): boolean {
  const skipNonBestDupe = Boolean(it.duplicateGroupKey && !it.duplicateOfExistingWorkId && !it.recommendedBest);
  return !it.alreadyInLibrary && Boolean(it.match) && (it.confidence === 'exact' || it.confidence === 'high' || it.confidence === 'manual') && !skipNonBestDupe;
}

export function isItemSelected(s: ScanSession, it: ScanItem): boolean {
  if (it.alreadyInLibrary || !it.match) return false;
  if (s.edits.perItem[it.id]?.duplicateMode === 'skip') return false;
  const explicit = s.edits.selected[it.id];
  return explicit !== undefined ? explicit : defaultSelectedFor(it);
}

export type SessionStats = {
  total: number;
  ready: number;
  review: number;
  unmatched: number;
  duplicates: number;
  existing: number;
  loose: number;
  totalSize: number;
  totalFiles: number;
  matchPct: number;
  selectedCount: number;
  selectedFiles: number;
  selectedBytes: number;
  selectedLoose: number;
  confirmCount: number;
};

/** Server-side paginated, filtered view of a scan session (keeps 25,000+ item libraries instant in the browser). */
export async function getSessionPage(
  db: pg.Pool,
  id: string,
  opts: { filter?: 'all' | 'ready' | 'review' | 'unmatched' | 'duplicates' | 'existing'; q?: string; offset?: number; limit?: number } = {},
) {
  const s = await getLibraryScan(db, id);
  if (!s) return undefined;
  const ignoredSet = new Set(await getIgnoredPaths(db));
  const effective = computeEffectiveSessionItems(s, ignoredSet);

  const stats: SessionStats = {
    total: effective.length, ready: 0, review: 0, unmatched: 0, duplicates: 0, existing: 0, loose: 0,
    totalSize: 0, totalFiles: 0, matchPct: 100, selectedCount: 0, selectedFiles: 0, selectedBytes: 0, selectedLoose: 0, confirmCount: 0,
  };
  const confirmQueueIds: string[] = [];

  for (const it of effective) {
    stats.totalSize += it.totalBytes;
    stats.totalFiles += it.fileCount;
    if (it.isLooseFile && !it.alreadyInLibrary) stats.loose++;
    if (!it.alreadyInLibrary && (it.duplicateGroupKey || it.duplicateOfExistingWorkId)) stats.duplicates++;
    if (it.alreadyInLibrary) {
      stats.existing++;
    } else if (it.confidence === 'exact' || it.confidence === 'high' || it.confidence === 'manual') {
      stats.ready++;
    } else if (it.confidence === 'review') {
      stats.review++;
      stats.confirmCount++;
      if (confirmQueueIds.length < 200) confirmQueueIds.push(it.id);
    } else {
      stats.unmatched++;
      stats.confirmCount++;
      if (confirmQueueIds.length < 200) confirmQueueIds.push(it.id);
    }
    if (isItemSelected(s, it)) {
      stats.selectedCount++;
      stats.selectedFiles += it.fileCount;
      stats.selectedBytes += it.totalBytes;
      if (it.isLooseFile) stats.selectedLoose++;
    }
  }
  const newTotal = stats.total - stats.existing;
  stats.matchPct = newTotal > 0 ? Math.round((stats.ready / newTotal) * 100) : 100;

  const filter = opts.filter ?? 'all';
  const needle = (opts.q ?? '').trim().toLowerCase();
  let list = effective.filter((it) => {
    if (filter === 'ready') return !it.alreadyInLibrary && (it.confidence === 'exact' || it.confidence === 'high' || it.confidence === 'manual');
    if (filter === 'review') return !it.alreadyInLibrary && it.confidence === 'review';
    if (filter === 'unmatched') return !it.alreadyInLibrary && it.confidence === 'unmatched';
    if (filter === 'duplicates') return !it.alreadyInLibrary && Boolean(it.duplicateGroupKey || it.duplicateOfExistingWorkId);
    if (filter === 'existing') return it.alreadyInLibrary;
    return true;
  });
  if (needle) {
    list = list.filter((it) =>
      it.name.toLowerCase().includes(needle)
      || it.relPath.toLowerCase().includes(needle)
      || it.parsedTitle.toLowerCase().includes(needle)
      || (it.match?.title.toLowerCase().includes(needle) ?? false),
    );
  }

  const offset = opts.offset ?? 0;
  const limit = opts.limit ?? 5000;
  const slice = list.slice(offset, offset + limit).map((it) => ({
    ...it,
    selected: isItemSelected(s, it),
    perItem: s.edits.perItem[it.id] ?? null,
  }));

  return {
    ...sessionSummary(s),
    stats,
    confirmQueueIds,
    filteredTotal: list.length,
    items: slice,
  };
}

export type SessionEditDelta = {
  overrides?: Record<string, MatchCandidate>;
  removeOverrides?: string[];
  selected?: Record<string, boolean>;
  perItem?: Record<string, PerItemOverride>;
  bulkAction?: 'select-matched' | 'keep-best-duplicates' | 'deselect-all';
  /** When true, replaces maps wholesale (backwards compatible); default merges deltas. */
  replace?: boolean;
};

/** Persists delta edits (confirmations, selections, per-title overrides, or bulk actions) on a scan session. */
export async function saveSessionEdits(db: pg.Pool, id: string, patch: SessionEditDelta): Promise<boolean> {
  const s = await getLibraryScan(db, id);
  if (!s) return false;

  if (patch.replace) {
    if (patch.overrides) s.edits.overrides = patch.overrides;
    if (patch.selected) s.edits.selected = patch.selected;
    if (patch.perItem) s.edits.perItem = patch.perItem;
  } else {
    if (patch.overrides) Object.assign(s.edits.overrides, patch.overrides);
    for (const k of patch.removeOverrides ?? []) delete s.edits.overrides[k];
    if (patch.selected) Object.assign(s.edits.selected, patch.selected);
    if (patch.perItem) {
      for (const [k, v] of Object.entries(patch.perItem)) {
        // null clears a field back to the import default (JSON can't carry undefined).
        s.edits.perItem[k] = Object.fromEntries(Object.entries({ ...(s.edits.perItem[k] ?? {}), ...v }).filter(([, x]) => x !== null)) as PerItemOverride;
      }
    }
  }

  if (patch.bulkAction) {
    const ignoredSet = new Set(await getIgnoredPaths(db));
    const effective = computeEffectiveSessionItems(s, ignoredSet);
    if (patch.bulkAction === 'select-matched') {
      for (const it of effective) {
        if (!it.alreadyInLibrary && it.match && ['exact', 'high', 'manual'].includes(it.confidence)) {
          s.edits.selected[it.id] = true;
          if (s.edits.perItem[it.id]?.duplicateMode === 'skip') s.edits.perItem[it.id]!.duplicateMode = 'replace';
        }
      }
    } else if (patch.bulkAction === 'deselect-all') {
      for (const it of effective) s.edits.selected[it.id] = false;
    } else if (patch.bulkAction === 'keep-best-duplicates') {
      for (const it of effective) {
        if (!it.duplicateGroupKey && !it.duplicateOfExistingWorkId) continue;
        if (it.duplicateOfExistingWorkId) {
          s.edits.selected[it.id] = false;
          s.edits.perItem[it.id] = { ...(s.edits.perItem[it.id] ?? {}), duplicateMode: 'skip' };
        } else if (it.recommendedBest) {
          s.edits.selected[it.id] = true;
          s.edits.perItem[it.id] = { ...(s.edits.perItem[it.id] ?? {}), duplicateMode: 'replace' };
        } else {
          s.edits.selected[it.id] = false;
          s.edits.perItem[it.id] = { ...(s.edits.perItem[it.id] ?? {}), duplicateMode: 'skip' };
        }
      }
    }
  }

  await persistSession(db, s);
  return true;
}

/** Builds ApplyItemInput[] directly on the server from a persisted session's selected items (supports 25k+ libraries). */
export async function selectedItemsFromSession(db: pg.Pool, id: string): Promise<{ session: ScanSession; items: ApplyItemInput[] } | undefined> {
  const s = await getLibraryScan(db, id);
  if (!s) return undefined;
  const ignoredSet = new Set(await getIgnoredPaths(db));
  const effective = computeEffectiveSessionItems(s, ignoredSet);
  const items: ApplyItemInput[] = [];
  for (const it of effective) {
    if (!isItemSelected(s, it) || !it.match) continue;
    const ov = s.edits.perItem[it.id];
    const ordering = ov?.ordering ?? (it.kind === 'series' && it.episodeAnalysis?.suggestedOrdering === 'absolute' ? 'absolute' : undefined);
    items.push({
      path: it.path,
      isLooseFile: it.isLooseFile,
      discRip: it.discRip ?? null,
      ...(it.loosePaths?.length ? { loosePaths: it.loosePaths } : {}),
      ...(it.flatAlbumDirs?.length ? { flatAlbumDirs: it.flatAlbumDirs } : {}),
      ...(ov?.targetId !== undefined ? { targetId: ov.targetId } : {}),
      ...(ov?.monitored !== undefined ? { monitored: ov.monitored } : {}),
      ...(ov?.monitorPreset ? { monitorPreset: ov.monitorPreset } : {}),
      ...(ordering ? { ordering } : {}),
      ...(ov?.duplicateMode ? { duplicateMode: ov.duplicateMode } : {}),
      ...(ov?.tags?.length ? { tags: ov.tags } : {}),
      match: {
        provider: it.match.provider,
        id: it.match.id,
        title: it.match.title,
        year: it.match.year,
        posterPath: it.match.posterPath ?? null,
        overview: it.match.overview ?? null,
        rating: it.match.rating ?? null,
        aliases: it.match.aliases,
      },
    });
  }
  return { session: s, items };
}

/** Returns live background enrichment progress (refresh-metadata, sync-episodes, probe-work) for a completed import. */
export async function getEnrichmentStatus(db: pg.Pool, sessionId: string) {
  const s = await getLibraryScan(db, sessionId);
  if (!s?.importResult?.workIds?.length) {
    return { total: 0, done: 0, running: 0, queued: 0, failed: 0, pct: 100, breakdown: { metadata: { done: 0, total: 0 }, episodes: { done: 0, total: 0 }, probe: { done: 0, total: 0 } } };
  }
  const workIds = s.importResult.workIds;
  const keys = workIds.flatMap((id) => [`refresh-metadata:${id}`, `sync-episodes:${id}`, `probe-work:${id}`]);
  const { rows } = await db.query<{ kind: string; status: string; n: number }>(
    `select kind, status, count(*)::int as n from job where dedupe_key = any ($1::text[]) group by kind, status`,
    [keys],
  );
  let total = 0, done = 0, running = 0, queued = 0, failed = 0;
  const breakdown = {
    metadata: { done: 0, total: 0 },
    episodes: { done: 0, total: 0 },
    probe: { done: 0, total: 0 },
  };
  for (const r of rows) {
    total += r.n;
    if (r.status === 'done') done += r.n;
    else if (r.status === 'running') running += r.n;
    else if (r.status === 'queued') queued += r.n;
    else if (r.status === 'failed') failed += r.n;
    const bucket = r.kind === 'refresh-metadata' ? breakdown.metadata : r.kind === 'sync-episodes' ? breakdown.episodes : r.kind === 'probe-work' ? breakdown.probe : null;
    if (bucket) {
      bucket.total += r.n;
      if (r.status === 'done') bucket.done += r.n;
    }
  }
  const pct = total > 0 ? Math.round(((done + failed) / total) * 100) : 100;
  return { total, done, running, queued, failed, pct, breakdown };
}

/** Rich on-demand file & metadata inspector for the "Needs confirmation" cover-art popup. */
export async function inspectScanItem(
  db: pg.Pool,
  sessionId: string,
  itemId: string,
  opts: { tagRunner?: TagRunner } = {},
) {
  const s = await getLibraryScan(db, sessionId);
  const item = s?.items.find((it) => it && it.id === itemId);
  if (!item) return undefined;

  const files: { relPath: string; size: number }[] = [];
  if (item.isLooseFile) {
    const list = item.loosePaths?.length ? item.loosePaths : [item.path];
    for (const p of list.slice(0, 40)) {
      const st = await stat(p).catch(() => undefined);
      if (st?.isFile()) files.push({ relPath: basename(p), size: st.size });
    }
  } else {
    const dirs = item.flatAlbumDirs?.length ? item.flatAlbumDirs : [item.path];
    const collectAll = async (cur: string, rootDir: string, depth: number) => {
      if (depth > 3 || files.length >= 40) return;
      const entries = (await readdir(cur, { withFileTypes: true }).catch(() => []))
        .filter((e) => !isSystemJunkDir(e.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (files.length >= 40) break;
        const full = join(cur, e.name);
        if (e.isDirectory()) await collectAll(full, rootDir, depth + 1);
        else if (e.isFile()) {
          const st = await stat(full).catch(() => undefined);
          if (st) files.push({ relPath: relative(rootDir, full) || e.name, size: st.size });
        }
      }
    };
    for (const d of dirs) await collectAll(d, dirs.length > 1 ? dirname(d) : d, 0);
  }

  let mediaInfo: MediaInfo | null = null;
  let containerTags: MediaTagInfo | null = null;
  const primary = item.primaryFile ?? (item.isLooseFile ? item.path : undefined);
  if (primary) {
    mediaInfo = await probeFile(primary).catch(() => null);
    containerTags = await readMediaTags(primary, item.kind, opts.tagRunner).catch(() => null);
  }
  const nfo = !item.isLooseFile ? await readFolderNfo(item.path, item.kind, primary ?? undefined) : { aliases: [] as Alias[] };

  return {
    id: item.id,
    path: item.path,
    name: item.name,
    files,
    mediaInfo,
    containerTags,
    nfo: {
      title: nfo.title ?? item.nfoTitle ?? null,
      year: nfo.year ?? item.nfoYear ?? null,
      aliases: nfo.aliases,
    },
  };
}

/** Returns imported TV files that still have no mapped episode (`unit_ids = '{}'`), plus candidate episodes per show. */
export async function getSessionUnmappedFiles(db: pg.Pool, sessionId: string) {
  const s = await getLibraryScan(db, sessionId);
  if (!s?.importResult?.workIds?.length || s.kind !== 'series') {
    return { unmappedCount: 0, groups: [] as { workId: string; title: string; year: number | null; files: { id: string; path: string; name: string; size: number }[]; units: { id: string; season: number; episode: number; title: string }[] }[] };
  }
  const workIds = s.importResult.workIds;
  const { rows: unmapped } = await db.query<{
    id: string; work_id: string; path: string; size: string; work_title: string; work_year: number | null;
  }>(
    `select f.id, f.work_id, f.path, f.size, w.title as work_title, w.year as work_year
     from file f join work w on w.id = f.work_id
     where f.work_id = any ($1::uuid[]) and coalesce(array_length(f.unit_ids, 1), 0) = 0
     order by w.title, f.path limit 200`,
    [workIds],
  );
  if (!unmapped.length) return { unmappedCount: 0, groups: [] };

  const affectedWorkIds = [...new Set(unmapped.map((r) => r.work_id))];
  const { rows: unitRows } = await db.query<{
    id: string; work_id: string; title: string; season: number | null; episode: number | null;
  }>(
    `select id, work_id, title,
            coalesce((numbering->'aired'->>'season')::int, 0) as season,
            coalesce((numbering->'aired'->>'episode')::int, 0) as episode
     from unit
     where work_id = any ($1::uuid[]) and kind = 'episode'
     order by season, episode limit 4000`,
    [affectedWorkIds],
  );
  const unitsByWork = new Map<string, { id: string; season: number; episode: number; title: string }[]>();
  for (const u of unitRows) {
    const list = unitsByWork.get(u.work_id) ?? [];
    list.push({ id: u.id, season: u.season ?? 0, episode: u.episode ?? 0, title: u.title });
    unitsByWork.set(u.work_id, list);
  }

  const groupMap = new Map<string, {
    workId: string; title: string; year: number | null;
    files: { id: string; path: string; name: string; size: number }[];
    units: { id: string; season: number; episode: number; title: string }[];
  }>();
  for (const r of unmapped) {
    const g = groupMap.get(r.work_id) ?? {
      workId: r.work_id,
      title: r.work_title,
      year: r.work_year,
      files: [],
      units: unitsByWork.get(r.work_id) ?? [],
    };
    g.files.push({ id: r.id, path: r.path, name: basename(r.path), size: Number(r.size) });
    groupMap.set(r.work_id, g);
  }
  return { unmappedCount: unmapped.length, groups: [...groupMap.values()] };
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Exports filtered session items as RFC-4180 CSV or JSON for offline audit / cleanup. */
export async function exportSessionReport(
  db: pg.Pool,
  sessionId: string,
  opts: { format: 'csv' | 'json'; filter?: 'all' | 'ready' | 'review' | 'unmatched' | 'duplicates' | 'existing'; q?: string },
): Promise<{ contentType: string; filename: string; body: string } | undefined> {
  const page = await getSessionPage(db, sessionId, { filter: opts.filter ?? 'all', q: opts.q, offset: 0, limit: 25000 });
  if (!page) return undefined;
  const rows = page.items.map((it) => ({
    path: it.path,
    relPath: it.relPath,
    name: it.name,
    kind: it.kind,
    confidence: it.alreadyInLibrary ? 'in_library' : it.confidence,
    selected: it.selected,
    parsedTitle: it.parsedTitle,
    parsedYear: it.parsedYear,
    matchedProvider: it.match?.provider ?? '',
    matchedId: it.match?.id ?? '',
    matchedTitle: it.match?.title ?? '',
    matchedYear: it.match?.year ?? '',
    score: it.match?.score ?? '',
    duplicate: Boolean(it.duplicateGroupKey || it.duplicateOfExistingWorkId),
    recommendedBest: Boolean(it.recommendedBest),
    files: it.fileCount,
    bytes: it.totalBytes,
    quality: it.quality ?? '',
    signals: it.signals.join('; '),
    reason: it.reason,
  }));

  const slug = `${page.kind}-${opts.filter ?? 'all'}-${sessionId.slice(0, 8)}`;
  if (opts.format === 'json') {
    return {
      contentType: 'application/json; charset=utf-8',
      filename: `muse-import-${slug}.json`,
      body: JSON.stringify({ sessionId, path: page.path, kind: page.kind, exportedAt: new Date().toISOString(), stats: page.stats, items: rows }, null, 2),
    };
  }
  const headers = ['path', 'relPath', 'name', 'kind', 'confidence', 'selected', 'parsedTitle', 'parsedYear', 'matchedProvider', 'matchedId', 'matchedTitle', 'matchedYear', 'score', 'duplicate', 'recommendedBest', 'files', 'bytes', 'quality', 'signals', 'reason'] as const;
  const lines = [
    headers.join(','),
    ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(',')),
  ];
  return {
    contentType: 'text/csv; charset=utf-8',
    filename: `muse-import-${slug}.csv`,
    body: lines.join('\r\n') + '\r\n',
  };
}

export async function cancelLibraryScan(db: pg.Pool, id: string): Promise<boolean> {
  const s = await getLibraryScan(db, id);
  if (!s) return false;
  s.cancelled = true;
  if (s.phase === 'discovering' || s.phase === 'matching') {
    s.phase = 'cancelled';
    s.finishedAt = Date.now();
    publish('library-import', sessionSummary(s));
    await persistSession(db, s);
  }
  return true;
}

/** Starts an asynchronous discover + multi-signal match scan session, streaming live updates via SSE. */
export async function startLibraryScan(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  opts: { path: string; kind: ImportKind; agg?: Aggregator; fetch?: typeof fetch; tvdb?: Pick<Tvdb, 'search'>; tagRunner?: TagRunner; durationRunner?: DurationRunner },
): Promise<ScanSession> {
  const cleanPath = opts.path.replace(/\/+$/, '') || '/';
  if (!isAbsolute(cleanPath)) throw Object.assign(new Error('Use a full path starting with /, like /media/movies.'), { statusCode: 400 });
  const st = await stat(cleanPath).catch(() => undefined);
  if (!st?.isDirectory()) throw Object.assign(new Error(`Muse 360 can’t see a folder at ${cleanPath}. Check the path and permissions.`), { statusCode: 400 });

  pruneMemorySessions();
  const session: ScanSession = {
    id: randomUUID(),
    path: cleanPath,
    kind: opts.kind,
    phase: 'discovering',
    startedAt: Date.now(),
    processed: 0,
    total: 0,
    current: cleanPath,
    counts: { total: 0, exact: 0, high: 0, review: 0, unmatched: 0, alreadyInLibrary: 0, duplicates: 0 },
    items: [],
    edits: { overrides: {}, selected: {}, perItem: {} },
    cancelled: false,
  };
  sessions.set(session.id, session);
  publish('library-import', sessionSummary(session));

  void runScanSession(db, tmdb, session, opts);
  return session;
}

async function runScanSession(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  session: ScanSession,
  opts: { agg?: Aggregator; fetch?: typeof fetch; tvdb?: Pick<Tvdb, 'search'>; tagRunner?: TagRunner; durationRunner?: DurationRunner },
) {
  let lastEmit = 0;
  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 150) return;
    lastEmit = now;
    publish('library-import', sessionSummary(session));
  };

  try {
    const discovered = await discoverLibraryItems(db, session.path, session.kind, (n, cur) => {
      session.total = n;
      session.counts.total = n;
      session.current = cur;
      emit();
    });
    if (session.cancelled) return;

    session.kindHint = (await detectKindHint(session.path, session.kind, discovered)) ?? undefined;
    session.total = discovered.length;
    session.counts.total = discovered.length;
    session.phase = 'matching';
    session.items = new Array(discovered.length);
    emit(true);

    const cache = createMatchCache({ db, purpose: 'import', isCancelled: () => session.cancelled });
    const msIndex = await buildMediaServerIndex(db, session.kind);
    const concurrency = session.kind === 'music' ? 1 : 6;
    let nextIdx = 0;

    const worker = async () => {
      while (!session.cancelled) {
        const idx = nextIdx++;
        if (idx >= discovered.length) return;
        const item = discovered[idx]!;
        session.current = item.name;

        let outcome: MatchOutcome;
        if (item.alreadyInLibrary) {
          outcome = {
            confidence: 'exact',
            match: item.existingTitle ? {
              provider: session.kind === 'music' ? 'musicbrainz' : 'tmdb',
              id: item.existingWorkId ?? '',
              title: item.existingTitle,
              year: item.parsedYear,
              score: 100,
              aliases: [],
            } : null,
            alternatives: [],
            signals: ['Already in library'],
            reason: '',
          };
          session.counts.alreadyInLibrary++;
        } else {
          const mediaServerHint = lookupMediaServerHint(msIndex, item);
          outcome = session.kind === 'music'
            ? await matchMusicItem(item, { fetch: opts.fetch, agg: opts.agg, db, tagRunner: opts.tagRunner, mediaServerHint })
            : await matchVideoItem(tmdb, { ...item, kind: session.kind }, {
                cache,
                tvdb: opts.tvdb,
                agg: opts.agg,
                fetch: opts.fetch,
                tagRunner: opts.tagRunner,
                durationRunner: opts.durationRunner,
                primaryFile: item.primaryFile,
                mediaServerHint,
                seriesDiskStats: item.episodeAnalysis?.diskStats ?? null,
              });
          if (outcome.confidence === 'exact') session.counts.exact++;
          else if (outcome.confidence === 'high') session.counts.high++;
          else if (outcome.confidence === 'review') session.counts.review++;
          else session.counts.unmatched++;
        }

        session.items[idx] = { ...item, ...outcome };
        session.processed++;
        emit();
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, discovered.length)) }, () => worker()));
    if (session.cancelled) return;

    session.counts.duplicates = await annotateDuplicates(db, session.items, session.kind);
    session.phase = 'ready';
    session.finishedAt = Date.now();
    session.current = '';
    await persistSession(db, session);
    emit(true);
  } catch (err) {
    session.phase = 'error';
    session.error = (err as Error).message;
    session.finishedAt = Date.now();
    await persistSession(db, session);
    emit(true);
  }
}

// ---------- Inline Manual Match Search ----------

export async function searchCandidates(
  tmdb: Tmdb | undefined,
  kind: ImportKind,
  rawQuery: string,
  fetchImpl?: typeof fetch,
  db?: pg.Pool,
  agg?: Aggregator,
): Promise<MatchCandidate[]> {
  const q = rawQuery.trim();
  if (!q) return [];

  // Direct pasted MuseID lookup (e.g. ms_m_..., ms_s_..., ms_ar_..., muse:ms_...): works across movie, TV, and music!
  const pastedMuse = q.match(/^(?:muse[:#-])?(ms_(?:m|s|ar|al|tr)_[0-9A-HJKMNP-TV-Z]{26})$/i)?.[1];
  if (pastedMuse) {
    const normMuseId = normalizeMuseId(pastedMuse);
    let entity = agg && typeof agg.museEntity === 'function'
      ? await agg.museEntity(normMuseId).catch(() => undefined)
      : undefined;
    if (!entity && db) {
      const { rows: [sr] } = await db.query<{ namespace: string; payload: Record<string, unknown> }>(
        `select namespace, payload from source_record where provider = 'muse' and value = $1 limit 1`,
        [normMuseId],
      ).catch(() => ({ rows: [] as { namespace: string; payload: Record<string, unknown> }[] }));
      if (sr?.payload) {
        const c = sr.payload as { title?: string; year?: number | null; posterPath?: string | null; coverUrl?: string | null; overview?: string | null; voteAverage?: number | null; ids?: { tmdb?: number | null; tvdb?: number | null; imdb?: string | null; musicbrainz?: string | null } };
        const entKind = (sr.namespace === 'movie' || sr.namespace === 'series' || sr.namespace === 'artist' || sr.namespace === 'album' || sr.namespace === 'track')
          ? sr.namespace
          : (kind === 'music' ? 'artist' : kind);
        entity = {
          museId: normMuseId,
          kind: entKind,
          title: c.title ?? normMuseId,
          year: c.year ?? null,
          status: 'active',
          mergedInto: null,
          revision: 1,
          canonical: {
            museId: normMuseId,
            kind: entKind,
            title: c.title ?? normMuseId,
            year: c.year ?? null,
            posterPath: c.posterPath ?? c.coverUrl ?? null,
            overview: c.overview ?? null,
            voteAverage: c.voteAverage ?? null,
            ids: { muse: normMuseId, ...(c.ids ?? {}) },
            revision: 1,
          },
        };
      }
    }
    if (entity) {
      const c = entity.canonical;
      const isMusic = kind === 'music' || entity.kind === 'artist' || entity.kind === 'album' || entity.kind === 'track';
      const ns = isMusic ? (entity.kind === 'album' ? 'album' : 'artist') : kind === 'movie' ? 'movie' : 'series';
      const aliases: Alias[] = [{ provider: 'muse', namespace: ns, value: entity.museId }];
      if (isMusic) {
        if (c.ids.musicbrainz) aliases.push({ provider: 'musicbrainz', namespace: entity.kind === 'album' ? 'release_group' : 'artist', value: c.ids.musicbrainz.toLowerCase() });
      } else {
        if (c.ids.tmdb) aliases.push({ provider: 'tmdb', namespace: kind === 'movie' ? 'movie' : 'tv', value: String(c.ids.tmdb) });
        if (c.ids.tvdb) aliases.push({ provider: 'tvdb', namespace: ns, value: String(c.ids.tvdb) });
        if (c.ids.imdb) aliases.push({ provider: 'imdb', namespace: ns, value: c.ids.imdb.toLowerCase() });
      }
      return [{
        provider: isMusic ? 'musicbrainz' : 'tmdb',
        id: isMusic ? (c.ids.musicbrainz ?? `muse:${entity.museId}`) : (c.ids.tmdb ? String(c.ids.tmdb) : `muse:${entity.museId}`),
        title: c.title || entity.title,
        year: c.year ?? entity.year ?? null,
        posterPath: c.posterPath ?? c.coverUrl ?? null,
        overview: c.overview ?? null,
        rating: typeof c.voteAverage === 'number' ? c.voteAverage : null,
        score: 100,
        aliases,
      }];
    }
    return [];
  }

  if (kind === 'music') {
    const mb = musicBrainz(fetchImpl);
    if (new RegExp(`^${UUID_RE}$`, 'i').test(q)) {
      const a = await mb.artist(q).catch(() => null);
      if (!a) return [];
      return [{
        provider: 'musicbrainz', id: a.mbid, title: a.name,
        year: a.begin ? Number(a.begin.slice(0, 4)) || null : null,
        countries: a.country ? [a.country] : [], disambiguation: a.disambiguation || null,
        score: 100, aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: a.mbid }],
      }];
    }
    const hits = await mb.searchArtists(q, { limit: 10 }).catch(() => []);
    return hits.map((a) => ({
      provider: 'musicbrainz', id: a.mbid, title: a.name,
      year: a.begin ? Number(a.begin.slice(0, 4)) || null : null,
      countries: a.country ? [a.country] : [], disambiguation: a.disambiguation || null,
      score: a.score ?? 80, aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: a.mbid }],
    }));
  }

  if (!tmdb) {
    throw Object.assign(new Error('TMDB metadata is not configured. Add a TMDB API key in Settings → Media.'), { statusCode: 503 });
  }
  const type = kind === 'movie' ? 'movie' : 'tv';
  // Interactive manual search: fail fast (attempts=1) and propagate non-404 errors (429/403/5xx)
  // so the UI shows a clear error banner instead of silent empty results.
  const cache = createMatchCache({ db, purpose: 'interactive', throwOnError: true, attempts: 1 });

  const maxYear = new Date().getFullYear() + 2;
  const explicitTmdbId = q.match(/^tmdb[:#-]?(\d{1,8})$/i)?.[1];
  if (explicitTmdbId) {
    const d = await cachedTmdbDetail(tmdb, cache, type, explicitTmdbId);
    if (d) return [toTmdbCandidate(d, kind, 100)];
  }
  const imdbId = q.match(/^(?:imdb[:#-]?)?(tt\d{6,10})$/i)?.[1]?.toLowerCase();
  if (imdbId) {
    const f = await cachedTmdbFind(tmdb, cache, imdbId, 'imdb_id');
    const rows = type === 'movie' ? f.movie_results : f.tv_results;
    if (rows.length) {
      return rows.map((r) => {
        const c = toTmdbCandidate(r, kind, 100);
        c.aliases = mergeAliases(c.aliases, [{ provider: 'imdb', namespace: kind === 'movie' ? 'movie' : 'series', value: imdbId }]);
        return c;
      });
    }
  }
  const tvdbId = q.match(/^tvdb[:#-]?(\d{1,8})$/i)?.[1];
  if (tvdbId) {
    const f = await cachedTmdbFind(tmdb, cache, tvdbId, 'tvdb_id');
    const rows = type === 'movie' ? f.movie_results : f.tv_results;
    if (rows.length) {
      return rows.map((r) => {
        const c = toTmdbCandidate(r, kind, 100);
        c.aliases = mergeAliases(c.aliases, [{ provider: 'tvdb', namespace: kind === 'movie' ? 'movie' : 'series', value: tvdbId }]);
        return c;
      });
    }
  }

  // Bare numeric queries (e.g. "1917", "300", "2012", or a pasted TMDB ID like "550"):
  // search TMDB by title first and also include the direct ID lookup when not a realistic release year.
  if (/^\d{1,8}$/.test(q)) {
    const asNum = Number(q);
    const looksLikeYearTitle = q.length === 4 && asNum >= 1900 && asNum <= maxYear;
    const [titleHits, directHit] = await Promise.all([
      cachedTmdbSearch(tmdb, cache, type, q, null),
      looksLikeYearTitle ? Promise.resolve(null) : cachedTmdbDetail(tmdb, cache, type, q),
    ]);
    const scoredTitleHits = titleHits
      .map((r) => {
        const s = scoreTmdbCandidate({ title: q, altTitles: [], year: null, country: null }, r, kind);
        return toTmdbCandidate(r, kind, s.score);
      })
      .sort((a, b) => b.score - a.score);
    const out: MatchCandidate[] = [];
    const seenIds = new Set<string>();
    for (const c of scoredTitleHits) {
      if (!seenIds.has(c.id)) { seenIds.add(c.id); out.push(c); }
    }
    if (directHit && !seenIds.has(String(directHit.id))) {
      // Exact numeric title matches (like "300") stay ahead of an unrelated ID match,
      // while pasting a bare TMDB ID (like "550") puts the ID match at the top.
      const idCand = toTmdbCandidate(directHit, kind, scoredTitleHits[0]?.score && scoredTitleHits[0].score >= 85 ? 84 : 100);
      if (idCand.score === 100) out.unshift(idCand);
      else out.push(idCand);
    }
    return out.slice(0, 12);
  }

  // Strip trailing video extension when users paste a full filename (e.g. "Hallmark-Hats Off to Christmas! [2013].mkv").
  const normalizedQ = q.replace(TRAILING_VIDEO_EXT_RE, '').trim();
  const qBase = normalizedQ || q;

  // Parse trailing or embedded years cleanly across all common formats:
  // "The Thing 1982", "The Thing (1982)", "The Thing [1982]", "The Thing - 1982", "8b. Title - Part 2 of 2 (2021 - 1080p)".
  const trailingYearMatch = qBase.match(/^(.*?)(?:[\s,–—-]+)?[(\[]?\s*((?:19|20)\d{2})\s*[)\]]?$/);
  const trailingYearNum = trailingYearMatch ? Number(trailingYearMatch[2]) : null;
  const hasValidTrailingYear = Boolean(
    trailingYearMatch
    && trailingYearMatch[1]!.replace(/[\s,–—-]+$/, '').trim().length >= 2
    && trailingYearNum !== null
    && trailingYearNum >= 1900
    && trailingYearNum <= maxYear,
  );
  const trailingWasBracketed = Boolean(trailingYearMatch && /[(\[]\s*(?:19|20)\d{2}\s*[)\]]$/.test(qBase));

  let queryTitle = hasValidTrailingYear
    ? trailingYearMatch![1]!.replace(/[\s,–—-]+$/, '').trim()
    : qBase;
  let queryYear: number | null = hasValidTrailingYear ? trailingYearNum : null;

  // Also parse messy pasted filenames (e.g. "8b. ZACK SNYDER's Justice League - Part 2 of 2 (2021 - 1080p BluRay)").
  const metaCleaned = extractFolderMeta(qBase, kind);
  if (queryYear === null && metaCleaned.year !== null) queryYear = metaCleaned.year;
  if (metaCleaned.title && metaCleaned.title.toLowerCase() !== queryTitle.toLowerCase() && metaCleaned.title.length >= 2) {
    // Prefer the cleaned title when the raw query had folder/release noise, numbering prefixes, or split-part markers.
    const hadNoise = metaCleaned.year !== null && !hasValidTrailingYear
      || stripOrderPrefix(queryTitle).hadPrefix
      || (kind === 'movie' && stripMoviePackPrefix(queryTitle).hadPrefix)
      || (kind === 'movie' && stripTrailingGenreSuffix(queryTitle).hadSuffix)
      || stripSplitPartSuffix(queryTitle) !== queryTitle
      || /[[\]()]/.test(queryTitle);
    if (hadNoise) queryTitle = metaCleaned.title;
  }

  const altQueryTitles: string[] = [];
  if (hasValidTrailingYear && !trailingWasBracketed) altQueryTitles.push(qBase);
  if (metaCleaned.title && canonicalize(metaCleaned.title) !== canonicalize(queryTitle)) altQueryTitles.push(metaCleaned.title);
  for (const a of metaCleaned.altTitles.slice(0, 2)) {
    if (canonicalize(a) !== canonicalize(queryTitle)) altQueryTitles.push(a);
  }

  // Query BOTH with the extracted year AND without the year in parallel so exact release years match immediately
  // while festival ±1 year offsets or remakes/re-releases are never lost to an empty year-filtered response.
  const numeralAlts = numeralVariantQueries(queryTitle);
  const searchPromises: Promise<TmdbSearchRow[]>[] = [
    queryYear ? cachedTmdbSearch(tmdb, cache, type, queryTitle, queryYear) : Promise.resolve([]),
    cachedTmdbSearch(tmdb, cache, type, queryTitle, null),
  ];
  // Bidirectional Roman/Arabic sequel lookup ("Superman 2" <-> "Superman II", "Rocky 4" <-> "Rocky IV", "Dune: Part 2" <-> "Dune: Part Two").
  for (const numAlt of numeralAlts.slice(0, 2)) {
    if (queryYear) searchPromises.push(cachedTmdbSearch(tmdb, cache, type, numAlt, queryYear));
    searchPromises.push(cachedTmdbSearch(tmdb, cache, type, numAlt, null));
  }
  if (hasValidTrailingYear && !trailingWasBracketed) {
    // Handles titles whose name literally ends in a year (e.g. "Wonder Woman 1984").
    searchPromises.push(cachedTmdbSearch(tmdb, cache, type, qBase, null));
  }
  const resultLists = await Promise.all(searchPromises);
  const deduped = new Map<number, TmdbSearchRow>();
  for (const list of resultLists) {
    for (const r of list) if (!deduped.has(r.id)) deduped.set(r.id, r);
  }

  // Fallback for plain leading list numbers ("1 Iron Man 2008") or custom pack/network prefixes ("80s Sci-Fi - Blade Runner", "CustomTag-Hats Off to Christmas!") if primary search returned nothing.
  if (!deduped.size) {
    const fallbackCandidates: string[] = [];
    const looseNum = queryTitle.match(LOOSE_LEADING_NUMBER_RE)?.[1]?.trim();
    if (looseNum && looseNum.length >= 3 && /[a-z]{2}/i.test(looseNum)) fallbackCandidates.push(looseNum);
    const afterDash = extractAfterDashFallback(queryTitle);
    if (afterDash) fallbackCandidates.push(afterDash);
    for (const fb of fallbackCandidates) {
      altQueryTitles.push(fb);
      const [yRows, anyRows] = await Promise.all([
        queryYear ? cachedTmdbSearch(tmdb, cache, type, fb, queryYear) : Promise.resolve([]),
        cachedTmdbSearch(tmdb, cache, type, fb, null),
      ]);
      for (const r of [...yRows, ...anyRows]) if (!deduped.has(r.id)) deduped.set(r.id, r);
      if (deduped.size) break;
    }
  }

  // Score ALL candidates BEFORE slicing and sort highest-scoring matches first so the requested year ranks #1!
  return [...deduped.values()]
    .map((r) => {
      const s = scoreTmdbCandidate({ title: queryTitle, altTitles: altQueryTitles, year: queryYear, country: metaCleaned.country }, r, kind);
      return { cand: toTmdbCandidate(r, kind, s.score), votes: r.vote_count ?? 0, pop: r.popularity ?? 0 };
    })
    .sort((a, b) => b.cand.score - a.cand.score || b.votes - a.votes || b.pop - a.pop)
    .slice(0, 12)
    .map((x) => x.cand);
}

// ---------- Safe Server Folder Browser ----------

async function listWindowsDrives(): Promise<{ name: string; path: string }[]> {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const checks = await Promise.all([...letters].map(async (ch) => {
    const p = `${ch}:\\`;
    const s = await stat(p).catch(() => undefined);
    return s?.isDirectory() ? { name: `${ch}:`, path: p } : null;
  }));
  return checks.filter((x): x is { name: string; path: string } => Boolean(x));
}

export async function browseDirectories(db: pg.Pool, rawPath?: string) {
  const roots = (await db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder order by path`)).rows;
  const home = homedir();
  const isWin = process.platform === 'win32';
  const winDrives = isWin ? await listWindowsDrives() : [];
  const common = isWin
    ? [
        join(home, 'Videos'),
        join(home, 'Movies'),
        join(home, 'Music'),
        join(home, 'Downloads'),
        ...winDrives.map((d) => d.path),
      ]
    : process.platform === 'darwin'
      ? [
          join(home, 'Movies'),
          join(home, 'Music'),
          join(home, 'Downloads'),
          '/Volumes',
          '/media',
          '/data',
        ]
      : [
          '/media',
          '/data',
          '/mnt',
          join(home, 'Videos'),
          join(home, 'Music'),
          join(home, 'Downloads'),
          '/movies',
          '/tv',
          '/music',
        ];
  const quick: { path: string; label: string; kind?: string }[] = roots.map((r) => ({ path: r.path, label: r.path, kind: r.kind }));
  const seen = new Set(quick.map((q) => (isWin ? q.path.toLowerCase() : q.path)));
  for (const p of common) {
    const key = isWin ? p.toLowerCase() : p;
    if (seen.has(key)) continue;
    const s = await stat(p).catch(() => undefined);
    if (s?.isDirectory()) { seen.add(key); quick.push({ path: p, label: p }); }
  }

  // On Windows, browsing the virtual "Drives" root lists all mounted drive letters.
  if (isWin && rawPath === '__drives__') {
    return { path: '', parent: null, entries: winDrives, quick };
  }

  const target = rawPath && (isAbsolute(rawPath) || isAbsoluteCrossPlatform(rawPath))
    ? resolvePath(rawPath)
    : (quick[0]?.path ?? (isWin ? (winDrives[0]?.path ?? home) : '/'));
  const st = await stat(target).catch(() => undefined);
  if (!st?.isDirectory()) throw Object.assign(new Error(`Folder not found: ${target}`), { statusCode: 400 });

  const entries = (await readdir(target, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory() && !isSystemJunkDir(e.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 300)
    .map((e) => ({ name: e.name, path: join(target, e.name) }));

  const parentDir = dirname(target);
  const parent = parentDir === target ? (isWin ? '__drives__' : null) : parentDir;
  return { path: target, parent, entries, quick };
}

// ---------- Naming Studio Organize Preview & Safe File Mover ----------

const sanitizeFolder = (s: string) => sanitizeFilenameSegment(s);

const labelToken = (s?: string) => (s ? ({ remux: 'Remux', bluray: 'BluRay', webdl: 'WEB-DL', webrip: 'WEBRip', hdtv: 'HDTV', dvd: 'DVD', h265: 'H.265', h264: 'H.264', av1: 'AV1', dv: 'Dolby Vision', hdr10plus: 'HDR10+', hdr10: 'HDR10', hdr: 'HDR', truehd: 'TrueHD', 'dts-hd-ma': 'DTS-HD MA', 'dts-x': 'DTS-X', ddp: 'DD+', dd: 'DD', aac: 'AAC', flac: 'FLAC', opus: 'Opus' }[s] ?? s.toUpperCase()) : undefined);

async function computeNamingTargetPath(
  rootPath: string,
  kind: ImportKind,
  match: ApplyItemInput['match'],
  filePath: string,
  naming: NamingFormat,
  colons: Config['media']['colonReplacement'],
  multiStyle: Config['media']['multiEpisodeStyle'],
): Promise<{ dir: string; filePath: string }> {
  const ext = extname(filePath);
  const facts = parse(basename(filePath, ext));
  const idOf = (p: string) => {
    const fromAlias = match.aliases?.find((a) => a.provider === p)?.value;
    if (fromAlias) return fromAlias;
    if (match.provider === p && (p !== 'tmdb' || /^\d+$/.test(match.id))) return match.id;
    return undefined;
  };
  const vars: Record<string, string | number | undefined> = {
    title: match.title,
    year: match.year ?? undefined,
    quality: qualityLabel(facts),
    resolution: facts.resolution,
    source: labelToken(facts.source),
    hdr: labelToken(facts.hdr[0]),
    videoCodec: labelToken(facts.videoCodec),
    audioCodec: facts.atmos ? 'Atmos' : labelToken(facts.audioCodecs[0]),
    audioChannels: facts.audioChannels,
    edition: facts.edition,
    releaseGroup: facts.releaseGroup,
    tmdbId: idOf('tmdb'),
    tvdbId: idOf('tvdb'),
    imdbId: idOf('imdb'),
    museId: idOf('muse'),
  };

  if (kind === 'movie') {
    const folderName = formatName(naming.movieFolder, vars, colons) || sanitizeFolder(match.year ? `${match.title} (${match.year})` : match.title);
    const fileName = formatName(naming.movieFile, vars, colons) || basename(filePath, ext);
    const dir = join(rootPath, folderName);
    return { dir, filePath: join(dir, `${fileName}${ext}`) };
  }

  if (kind === 'series') {
    const season = facts.season ?? facts.seasons?.[0] ?? 1;
    const eps = facts.episodes ?? [];
    const showDir = join(rootPath, formatName(naming.seriesFolder, vars, colons) || sanitizeFolder(match.year ? `${match.title} (${match.year})` : match.title));
    // No episode number in the file name: leave it where it is rather than rename it to a numberless "S01E".
    if (!eps.length) return { dir: showDir, filePath };
    const seasonDir = join(showDir, formatName(naming.seasonFolder, { ...vars, season }, colons) || `Season ${String(season).padStart(2, '0')}`);
    let fileName = formatName(naming.episodeFile, { ...vars, season, episode: eps[0] }, colons);
    if (eps.length > 1) fileName = fileName.replace(/S\d+E\d+/i, multiEpisode(season, eps, multiStyle));
    return { dir: showDir, filePath: join(seasonDir, `${fileName || basename(filePath, ext)}${ext}`) };
  }

  // Music: keep album subfolder & filename under formatted artist folder.
  const artistDir = join(rootPath, formatName(naming.artistFolder ?? '{artist}', { artist: match.title, title: match.title, museId: idOf('muse') }, colons) || sanitizeFolder(match.title));
  const albumName = basename(dirname(filePath));
  return { dir: artistDir, filePath: join(artistDir, albumName, basename(filePath)) };
}

export type OrganizePreviewRow = {
  itemTitle: string;
  from: string;
  to: string;
  changed: boolean;
  conflict: boolean;
};

/** Dry-run Naming Studio rename preview before importing. */
export async function previewLibraryOrganize(
  db: pg.Pool,
  input: { rootPath: string; kind: ImportKind; items: ApplyItemInput[]; limit?: number },
): Promise<{ moves: OrganizePreviewRow[]; changedCount: number; unchangedCount: number; conflictCount: number }> {
  const rootPath = input.rootPath.replace(/\/+$/, '') || '/';
  const naming = { ...DEFAULT_NAMING, ...(await getSetting<Partial<NamingFormat>>(db, 'naming')) };
  const media = await getConfig(db, 'media');
  const mediaRe = input.kind === 'music' ? AUDIO_RE : VIDEO_RE;
  const limit = input.limit ?? 500;
  const moves: OrganizePreviewRow[] = [];
  const plannedDests = new Set<string>();
  let changedCount = 0;
  let unchangedCount = 0;
  let conflictCount = 0;

  for (const it of input.items) {
    if (it.duplicateMode === 'skip' || it.discRip) continue;
    const files = it.isLooseFile
      ? (it.loosePaths?.length ? it.loosePaths : [it.path])
      : it.flatAlbumDirs?.length
        ? (await Promise.all(it.flatAlbumDirs.map((d) => collectMediaFiles(d, mediaRe, 3)))).flat().map((f) => f.path)
        : (await collectMediaFiles(it.path, mediaRe, input.kind === 'series' ? 4 : 3)).map((f) => f.path);

    for (const f of files) {
      const target = await computeNamingTargetPath(rootPath, input.kind, it.match, f, naming, media.colonReplacement, media.multiEpisodeStyle);
      const changed = target.filePath !== f;
      const existsOnDisk = changed && Boolean(await stat(target.filePath).catch(() => undefined));
      const conflict = changed && (existsOnDisk || plannedDests.has(target.filePath));
      if (changed) {
        plannedDests.add(target.filePath);
        if (conflict) conflictCount++;
        else changedCount++;
      } else {
        unchangedCount++;
      }
      if (moves.length < limit) {
        moves.push({ itemTitle: it.match.title, from: f, to: target.filePath, changed, conflict });
      }
    }
  }
  return { moves, changedCount, unchangedCount, conflictCount };
}

/** Moves a file, falling back to verified copy+unlink when source and destination span different filesystems (EXDEV). */
export async function safeMoveFile(src: string, dst: string): Promise<void> {
  try {
    await rename(src, dst);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    const srcStat = await stat(src);
    await copyFile(src, dst);
    const dstStat = await stat(dst);
    if (dstStat.size !== srcStat.size) {
      await unlink(dst).catch(() => undefined);
      throw new Error(`Cross-device copy size mismatch for ${basename(src)}`);
    }
    await unlink(src);
  }
}

/** Moves a media file plus matching stem sidecars (.srt, .nfo, artwork) safely. Never overwrites existing files. */
async function moveFileWithSidecars(srcFile: string, dstFile: string, cleanupStopAt?: string): Promise<boolean> {
  if (srcFile === dstFile) return false;
  if (await stat(dstFile).catch(() => undefined)) return false;
  await mkdir(dirname(dstFile), { recursive: true });
  await safeMoveFile(srcFile, dstFile);

  const srcDir = dirname(srcFile);
  const dstDir = dirname(dstFile);
  const srcStem = basename(srcFile, extname(srcFile));
  const dstStem = basename(dstFile, extname(dstFile));
  const siblings = await readdir(srcDir, { withFileTypes: true }).catch(() => []);
  for (const e of siblings) {
    if (!e.isFile() || e.name === basename(srcFile)) continue;
    if (!e.name.startsWith(`${srcStem}.`)) continue;
    const ext = extname(e.name).toLowerCase();
    if (!/^\.(srt|ass|ssa|sub|idx|vtt|nfo|jpg|jpeg|png|webp)$/.test(ext)) continue;
    const suffix = e.name.slice(srcStem.length); // preserves e.g. ".en.srt"
    const dstSidecar = join(dstDir, `${dstStem}${suffix}`);
    if (!(await stat(dstSidecar).catch(() => undefined))) {
      await safeMoveFile(join(srcDir, e.name), dstSidecar).catch(() => undefined);
    }
  }
  if (cleanupStopAt && srcDir !== dstDir) {
    await removeEmptyFolders(srcDir, cleanupStopAt).catch(() => undefined);
  }
  return true;
}

/**
 * Moves Plex/Jellyfin local extras folders (Featurettes, Trailers, Deleted Scenes, Subs, etc.)
 * and root artwork/NFO files from `srcDir` into `dstDir` when Naming Studio relocates a title folder.
 */
async function moveLocalExtras(
  srcDir: string,
  dstDir: string,
  cleanupStopAt: string,
  undoMoves: { from: string; to: string }[],
): Promise<number> {
  if (srcDir === dstDir) return 0;
  let movedExtras = 0;
  const entries = await readdir(srcDir, { withFileTypes: true }).catch(() => []);
  const walkCopyDir = async (curSrc: string, curDst: string, depth: number) => {
    if (depth > 3) return;
    const kids = await readdir(curSrc, { withFileTypes: true }).catch(() => []);
    for (const k of kids) {
      if (isSystemJunkDir(k.name)) continue;
      const from = join(curSrc, k.name);
      const to = join(curDst, k.name);
      if (k.isDirectory()) {
        await walkCopyDir(from, to, depth + 1);
      } else if (k.isFile()) {
        if (await stat(to).catch(() => undefined)) continue;
        await mkdir(dirname(to), { recursive: true });
        await safeMoveFile(from, to).then(() => {
          movedExtras++;
          undoMoves.push({ from: to, to: from });
        }).catch(() => undefined);
      }
    }
    await removeEmptyFolders(curSrc, cleanupStopAt).catch(() => undefined);
  };

  for (const e of entries) {
    if (isSystemJunkDir(e.name)) continue;
    const from = join(srcDir, e.name);
    const to = join(dstDir, e.name);
    if (e.isDirectory() && LOCAL_EXTRA_DIR_RE.test(e.name)) {
      await walkCopyDir(from, to, 0);
    } else if (e.isFile() && ROOT_SIDECAR_RE.test(e.name)) {
      if (!(await stat(to).catch(() => undefined))) {
        await mkdir(dstDir, { recursive: true });
        await safeMoveFile(from, to).then(() => {
          movedExtras++;
          undoMoves.push({ from: to, to: from });
        }).catch(() => undefined);
      }
    }
  }
  await removeEmptyFolders(srcDir, cleanupStopAt).catch(() => undefined);
  return movedExtras;
}

const normalizeImportTags = (lists: (string[] | undefined)[]): string[] =>
  [...new Set(
    lists.flatMap((l) => l ?? [])
      .map((t) => t.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, ''))
      .filter(Boolean),
  )].slice(0, 20);

// ---------- Bulk Apply ----------

/** Imports confirmed items from a Library Import review into MUSE. Idempotent and safe (never deletes files). */
export async function applyLibraryImport(
  db: pg.Pool,
  input: ApplyLibraryInput,
  opts: { watchRoots?: () => void; fetch?: typeof fetch; agg?: Aggregator } = {},
) {
  const rootPath = input.rootPath.replace(/\/+$/, '') || '/';
  const session = input.sessionId ? await getLibraryScan(db, input.sessionId) : undefined;
  if (session) {
    session.phase = 'importing';
    session.processed = 0;
    session.total = input.items.length;
    publish('library-import', sessionSummary(session));
  }

  let rootFolderId: string | null = null;
  if (input.addRootFolder !== false) {
    const { rows: [r] } = await db.query<{ id: string }>(
      `insert into root_folder (path, kind) values ($1, $2) on conflict (path) do update set path = excluded.path returning id`,
      [rootPath, input.kind],
    );
    rootFolderId = r!.id;
    opts.watchRoots?.();
  } else {
    const { rows: [r] } = await db.query<{ id: string }>(`select id from root_folder where path = $1`, [rootPath]);
    rootFolderId = r?.id ?? null;
  }

  const naming = input.organizeWithNaming ? { ...DEFAULT_NAMING, ...(await getSetting<Partial<NamingFormat>>(db, 'naming')) } : undefined;
  const media = input.organizeWithNaming ? await getConfig(db, 'media') : undefined;

  let imported = 0;
  let skipped = 0;
  let totalFiles = 0;
  let moved = 0;
  let probeQueued = 0;
  const workIds: string[] = [];
  const undoMoves: { from: string; to: string }[] = [];
  const failed: string[] = [];
  const workKind = input.kind === 'music' ? 'artist' : input.kind;
  const mediaRe = input.kind === 'music' ? AUDIO_RE : VIDEO_RE;

  let lastEmit = 0;
  for (let i = 0; i < input.items.length; i++) {
    const it = input.items[i]!;
    if (it.duplicateMode === 'skip') {
      skipped++;
      continue;
    }
    const preset: MonitorPreset | undefined = input.kind === 'series' ? (it.monitorPreset ?? input.monitorPreset) : undefined;
    const monitored = preset ? preset !== 'none' : (it.monitored ?? input.monitored ?? true);
    const targetId = it.targetId !== undefined ? it.targetId : (input.targetId ?? null);
    const mergedTags = normalizeImportTags([input.tags, it.tags]);

    try {
      let workPath: string | null = it.isLooseFile ? null : it.path;
      let filesToRecord: { path: string; size: number; mtime: Date }[] = [];

      const rawFilePaths = it.isLooseFile
        ? (it.loosePaths?.length ? it.loosePaths : [it.path])
        : it.flatAlbumDirs?.length
          ? (await Promise.all(it.flatAlbumDirs.map((d) => collectMediaFiles(d, mediaRe, 3)))).flat().map((f) => f.path)
          : (await collectMediaFiles(it.path, mediaRe, input.kind === 'series' ? 4 : 3)).map((f) => f.path);

      if (input.organizeWithNaming && naming && media && !it.discRip) {
        let movedAnyForItem = false;
        let finalWorkDir = workPath;
        for (const src of rawFilePaths) {
          const target = await computeNamingTargetPath(rootPath, input.kind, it.match, src, naming, media.colonReplacement, media.multiEpisodeStyle);
          let finalPath = src;
          if (await moveFileWithSidecars(src, target.filePath, rootPath)) {
            finalPath = target.filePath;
            workPath = target.dir;
            finalWorkDir = target.dir;
            movedAnyForItem = true;
            moved++;
            undoMoves.push({ from: target.filePath, to: src });
          }
          const s = await stat(finalPath).catch(() => undefined);
          if (s?.isFile()) filesToRecord.push({ path: finalPath, size: s.size, mtime: s.mtime });
        }
        if (movedAnyForItem && !it.isLooseFile && !it.flatAlbumDirs?.length && finalWorkDir && it.path !== finalWorkDir) {
          moved += await moveLocalExtras(it.path, finalWorkDir, rootPath, undoMoves);
        }
      } else if (it.isLooseFile) {
        for (const src of rawFilePaths) {
          let finalPath = src;
          if (input.organizeLooseFiles && (input.kind === 'movie' || input.kind === 'series')) {
            const label = sanitizeFolder(it.match.year ? `${it.match.title} (${it.match.year})` : it.match.title) || sanitizeFolder(basename(src, extname(src)));
            const baseDir = join(rootPath, label);
            let dstFile = join(baseDir, basename(src));
            if (input.kind === 'series') {
              const epFacts = parse(basename(src, extname(src)));
              const seasonNum = epFacts.season ?? 1;
              dstFile = join(baseDir, `Season ${String(seasonNum).padStart(2, '0')}`, basename(src));
            }
            if (await moveFileWithSidecars(src, dstFile, rootPath)) {
              finalPath = dstFile;
              workPath = baseDir;
              moved++;
              undoMoves.push({ from: dstFile, to: src });
            }
          }
          const s = await stat(finalPath).catch(() => undefined);
          if (s?.isFile()) filesToRecord.push({ path: finalPath, size: s.size, mtime: s.mtime });
        }
      } else {
        filesToRecord = (await Promise.all(rawFilePaths.map(async (p) => {
          const s = await stat(p).catch(() => undefined);
          return s?.isFile() ? { path: p, size: s.size, mtime: s.mtime } : null;
        }))).filter((x): x is { path: string; size: number; mtime: Date } => Boolean(x));
      }

      const rawId = String(it.match.id);
      const isMuseMatchId = it.match.provider === 'muse' || /^muse:ms_/i.test(rawId) || /^ms_(?:m|s|ar|al|tr)_/i.test(rawId);
      const aliases: Alias[] = it.match.aliases?.length
        ? it.match.aliases
        : isMuseMatchId
          ? [{
              provider: 'muse',
              namespace: workKind,
              value: normalizeMuseId(rawId.replace(/^muse:/i, '')),
            }]
          : [{
              provider: it.match.provider,
              namespace: it.match.provider === 'musicbrainz' ? 'artist' : input.kind === 'movie' ? 'movie' : 'tv',
              value: rawId,
            }];

      const isExtraVersion = it.duplicateMode === 'version';
      if (isExtraVersion) workPath = null;

      if (workPath) {
        const holder = (await db.query<{ id: string }>(`select id from work where path = $1`, [workPath])).rows[0]?.id;
        if (holder) {
          const { id } = await upsertWork(db, { kind: workKind, title: it.match.title, year: it.match.year ?? null, aliases, monitored });
          if (id !== holder) workPath = null;
        }
      }

      const { id: workId, created } = await upsertWork(db, {
        kind: workKind,
        title: it.match.title,
        year: it.match.year ?? null,
        aliases,
        path: workPath,
        rootFolderId,
        monitored,
      });
      workIds.push(workId);

      if (targetId && !isExtraVersion) {
        await db.query(`update work set target_id = $2 where id = $1`, [workId, targetId]);
      }
      if (mergedTags.length) {
        await db.query(
          `update work set tags = (select array_agg(distinct t order by t) from unnest(coalesce(tags, '{}'::text[]) || $2::text[]) as t) where id = $1`,
          [workId, mergedTags],
        );
      }

      const metaPatch: Record<string, unknown> = {};
      if (it.match.posterPath) metaPatch.poster_path = it.match.posterPath;
      if (it.match.overview) metaPatch.overview = it.match.overview;
      if (typeof it.match.rating === 'number' && Number.isFinite(it.match.rating) && it.match.rating > 0) {
        metaPatch.vote_average = Math.round(it.match.rating * 10) / 10;
      }
      if (preset) metaPatch.importedMonitorPreset = preset;
      if (input.kind === 'series' && it.ordering) metaPatch.ordering = it.ordering;
      if (it.discRip) metaPatch.discRip = it.discRip;
      if (isExtraVersion && targetId) {
        // Add targetId to work.metadata.versions array for multi-version tracking.
        await db.query(
          `update work set metadata = jsonb_set(metadata, '{versions}', coalesce(metadata->'versions', '[]'::jsonb) || to_jsonb($2::text))
           where id = $1 and not (coalesce(metadata->'versions', '[]'::jsonb) ? $2)`,
          [workId, targetId],
        );
      }
      if (Object.keys(metaPatch).length) {
        await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [workId, metaPatch]);
      }

      if (filesToRecord.length) {
        const versionTag = isExtraVersion && targetId ? { version: targetId } : {};
        const factsList = filesToRecord.map((f) => {
          const own = parse(basename(f.path).replace(/\.[^.]+$/, ''));
          const facts = own.resolution || own.episodes ? own : { ...parse(basename(dirname(f.path))), ...own };
          return JSON.stringify({ ...facts, ...versionTag });
        });
        await db.query(
          `insert into file (work_id, path, size, mtime, release_title, facts)
           select $1, p, s, m, r, f::jsonb from unnest($2::text[], $3::bigint[], $4::timestamptz[], $5::text[], $6::text[]) as t(p, s, m, r, f)
           on conflict (path) do update set work_id = excluded.work_id, size = excluded.size, mtime = excluded.mtime, facts = excluded.facts`,
          [workId, filesToRecord.map((f) => f.path), filesToRecord.map((f) => f.size), filesToRecord.map((f) => f.mtime), filesToRecord.map((f) => basename(f.path)), factsList],
        );
        totalFiles += filesToRecord.length;
      }

      await resolveAttention(db, `unmatched:${it.path}`);

      if (input.kind === 'movie' || input.kind === 'series') {
        if (input.kind === 'series') {
          const { mapFileUnits } = await import('./scanner.ts');
          await mapFileUnits(db, workId);
          if (preset) {
            const { rows: [hasUnits] } = await db.query<{ n: number }>(`select count(*)::int as n from unit where work_id = $1`, [workId]);
            if (hasUnits && hasUnits.n > 0) await applyMonitorPreset(db, workId, preset);
          }
        }
        const hasTmdbId = aliases.some((a) => a.provider === 'tmdb' && /^\d+$/.test(a.value));
        if (!hasTmdbId || input.items.length <= 50) {
          await enqueue(db, 'refresh-metadata', { workId }, { dedupeKey: `refresh-metadata:${workId}` });
        }
      } else if (input.kind === 'music') {
        await enqueue(db, 'sync-albums', { workId }, { dedupeKey: `sync-albums:${workId}` });
        await mapMusicFiles(db, workId).catch(() => undefined);
      }

      if (input.probeMediaInfo && filesToRecord.length) {
        await enqueue(db, 'probe-work', { workId }, { dedupeKey: `probe-work:${workId}`, priority: -15 });
        probeQueued++;
      }

      if (created) imported++;
      else skipped++;
    } catch (err) {
      failed.push(`${basename(it.path)}: ${(err as Error).message}`);
    }

    if (session) {
      session.processed = i + 1;
      session.current = it.match.title;
      const now = Date.now();
      if (now - lastEmit > 150) {
        lastEmit = now;
        publish('library-import', sessionSummary(session));
      }
    }
  }

  if (rootFolderId) await resolveAttention(db, `loose-files:${rootFolderId}`);
  if ((input.kind === 'movie' || input.kind === 'series') && workIds.length > 0) {
    await enqueue(db, 'backfill-metadata', {}, { dedupeKey: 'schedule:backfill-metadata' });
  }

  const result = { imported, skipped, files: totalFiles, moved, failed, rootFolderId, workIds, probeQueued };
  await logActivity(db, {
    kind: 'library-import',
    message: `Imported ${imported} ${input.kind === 'movie' ? 'movie' : input.kind === 'series' ? 'show' : 'artist'}${imported === 1 ? '' : 's'} (${totalFiles} files)${moved ? `, organized ${moved} file${moved === 1 ? '' : 's'}` : ''} from ${rootPath}`,
    data: result,
    ...(undoMoves.length ? { undo: { action: 'rename-back', moves: undoMoves } } : {}),
  });

  if (session) {
    session.phase = 'done';
    session.importResult = result;
    session.finishedAt = Date.now();
    session.current = '';
    await persistSession(db, session);
    emitSessionDone(session);
  }
  return result;
}

function emitSessionDone(session: ScanSession) {
  publish('library-import', sessionSummary(session));
}
