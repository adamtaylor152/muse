// Spotify library & playlist importer (MUSE-37):
// 1) Direct Spotify OAuth 2.0 + PKCE (BYO Client ID with 127.0.0.1 loopback / publicUrl support, plus optional aggregator relay).
// 2) Zero-API File Importer (Spotify Privacy Data Export .zip / YourLibrary.json / Playlist*.json / StreamingHistory*.json + Exportify/Soundiiz .csv).
// 3) Shared multi-stage background matcher & importer: instant local library match -> ISRC/barcode lookup -> throttled MusicBrainz fallback
//    -> idempotent materialization into music_like, music_playlist, music_playlist_track, play_event, and optional wantlist/auto-acquire.
import { createHash, randomBytes } from 'node:crypto';
import { crc32, inflateRawSync } from 'node:zlib';
import { cachedJson, type Aggregator } from '@muse/cache';
import type { Fetch, MbAlbum, MbRecording } from '@muse/metadata';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { can, type User } from './auth.ts';
import { enqueue, getSetting, publish, setSetting } from './jobs.ts';
import { addAlbum, addArtist, addTrack, COVER, musicBrainz, streamableAudioSql } from './music.ts';
import { refreshPlays } from './plays.ts';
import { createMusicRequest } from './routes-people.ts';
import { seal, unseal } from './secrets.ts';

const SPOTIFY_AUTH_URL = 'https://accounts.spotify.com/authorize';
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_API_URL = 'https://api.spotify.com/v1';
const SPOTIFY_SCOPES = [
  'user-library-read',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-follow-read',
].join(' ');

const PKCE_TTL_MS = 15 * 60_000;
const SPOTIFY_TIMEOUT_MS = 20_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_UPLOAD_ZIP_BYTES = 18 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 12 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 45 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 200;
const MAX_UNMATCHED_STORED = 500;

export type SpotifyImportPolicy = 'match_only' | 'wantlist' | 'acquire';

export type SpotifyTrack = {
  spotifyId?: string | null;
  title: string;
  artistName: string;
  albumTitle?: string | null;
  albumSpotifyId?: string | null;
  isrc?: string | null;
  durationMs?: number | null;
  explicit?: boolean;
  coverUrl?: string | null;
  addedAt?: string | null;
};

export type SpotifyAlbum = {
  spotifyId?: string | null;
  title: string;
  artistName: string;
  upc?: string | null;
  year?: number | null;
  coverUrl?: string | null;
  addedAt?: string | null;
};

export type SpotifyArtist = {
  spotifyId?: string | null;
  name: string;
  coverUrl?: string | null;
};

export type SpotifyPlaylist = {
  spotifyId?: string | null;
  name: string;
  description?: string | null;
  coverUrl?: string | null;
  snapshotId?: string | null;
  ownerName?: string | null;
  tracks: SpotifyTrack[];
};

export type SpotifyPlayHistoryEntry = {
  playedAt: string;
  artistName: string;
  trackName: string;
  albumTitle?: string | null;
  spotifyId?: string | null;
  msPlayed: number;
};

export type SpotifySnapshot = {
  likedTracks: SpotifyTrack[];
  savedAlbums: SpotifyAlbum[];
  followedArtists: SpotifyArtist[];
  playlists: SpotifyPlaylist[];
  streamingHistory: SpotifyPlayHistoryEntry[];
};

export type SpotifyImportOptions = {
  importLiked?: boolean;
  importAlbums?: boolean;
  importArtists?: boolean;
  importPlaylists?: boolean;
  importHistory?: boolean;
  selectedPlaylistIds?: string[];
  selectedPlaylistNames?: string[];
  skipUnchangedPlaylists?: boolean;
  resolveMusicBrainz?: boolean;
  maxMbLookups?: number;
  foldAlbumsThreshold?: number;
  maxAcquire?: number;
  followArtistsInLibrary?: boolean;
};

export type SpotifyImportStats = {
  likedTotal: number;
  likedMatchedLocal: number;
  likedMatchedMb: number;
  albumsTotal: number;
  albumsMatchedLocal: number;
  albumsMatchedMb: number;
  artistsTotal: number;
  artistsMatchedLocal: number;
  artistsMatchedMb: number;
  playlistsTotal: number;
  playlistsImported: number;
  playlistsSkippedUnchanged: number;
  playlistTracksTotal: number;
  playlistTracksMatchedLocal: number;
  playlistTracksMatchedMb: number;
  historyImported: number;
  wantlistAdded: number;
  acquiredQueued: number;
  acquiredRequested: number;
  acquiredSkipped: number;
  mbLookupsPerformed: number;
  unmatchedCount: number;
  stage: 'queued' | 'fetching' | 'matching_local' | 'materializing' | 'enriching_mb' | 'acquiring' | 'done' | 'error';
};

export type SpotifyUnmatchedItem = {
  kind: 'track' | 'album' | 'artist';
  source: string;
  title: string;
  artistName?: string | null;
  albumTitle?: string | null;
  isrc?: string | null;
  spotifyId?: string | null;
  explicit?: boolean;
  reason: string;
};

type SpotifyAppSetting = { clientId: string; redirectUri?: string | null };
type SpotifyStoredAccount = {
  spotifyUserId: string;
  displayName: string;
  avatarUrl?: string | null;
  accessToken: string;
  refreshToken?: string | null;
  expiresAt: string;
};

type PkcePending = {
  ownerKey: string;
  userId: string | null;
  verifier: string;
  redirectUri: string;
  clientId: string;
  expiresAt: number;
};

export class SpotifyApiError extends Error {
  readonly statusCode: number;
  readonly reason?: string;
  constructor(message: string, statusCode: number, reason?: string) {
    super(message);
    this.statusCode = statusCode;
    this.reason = reason;
  }
}

const ownerKeyOf = (user: User | undefined) => user?.id ?? 'local';
const isAdminUser = (user: User | undefined) => !user || can(user, 'admin');
const sha256Hex = (input: string) => createHash('sha256').update(input).digest('hex');
const pkceVerifier = () => randomBytes(32).toString('base64url');
const pkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

/** Normalizes music text for resilient matching across punctuation, accents, and remaster/featuring tags. */
export function normalizeMusicText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\((?:\d{4}\s+)?(?:feat\.?|ft\.?|featuring|remaster(?:ed)?|deluxe|bonus|explicit|clean|radio edit|single version|album version|live|mono|stereo)[^)]*\)/gi, ' ')
    .replace(/\[(?:\d{4}\s+)?(?:feat\.?|ft\.?|featuring|remaster(?:ed)?|deluxe|bonus|explicit|clean|live)[^\]]*\]/gi, ' ')
    .replace(/\s*-\s*(?:remaster(?:ed)?(?:\s+\d{4})?|single version|radio edit|bonus track|live|explicit|clean)\s*$/i, ' ')
    .replace(/\b(?:feat|ft|featuring)\.?\s+.+$/i, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^the\s+/, '')
    .trim();
}

function primaryArtist(artist: string): string {
  const first = artist.split(/\s*(?:;|,|\/|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i)[0]?.trim();
  return first || artist.trim();
}

function spotifyIdFromUri(uri: string | null | undefined): string | null {
  if (!uri || typeof uri !== 'string') return null;
  const m = /spotify:(?:track|album|artist|playlist):([A-Za-z0-9]+)/.exec(uri.trim());
  if (m) return m[1]!;
  const u = /open\.spotify\.com\/(?:track|album|artist|playlist)\/([A-Za-z0-9]+)/.exec(uri.trim());
  return u ? u[1]! : null;
}

function safeHttpsImageUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 500) return null;
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Builds a safe canonical link back to open.spotify.com for Spotify Branding & Attribution compliance. */
export function spotifyOpenUrl(
  kind: 'track' | 'album' | 'artist' | 'playlist' | 'user',
  id: string | null | undefined,
): string | null {
  if (!id || typeof id !== 'string') return null;
  const trimmed = id.trim();
  if (!trimmed || trimmed.includes(':') || trimmed.length > 128) return null;
  if (kind === 'user') {
    return /^[A-Za-z0-9._-]+$/.test(trimmed) ? `https://open.spotify.com/user/${encodeURIComponent(trimmed)}` : null;
  }
  return /^[A-Za-z0-9_-]{4,64}$/.test(trimmed) ? `https://open.spotify.com/${kind}/${encodeURIComponent(trimmed)}` : null;
}

const SPOTIFY_CDN_HOST_RE = /(?:^|\.)(?:scdn\.co|spotifycdn\.com)$/i;
/** Host-only PostgreSQL regex matching Spotify CDN artwork URLs without matching path segments on custom domains. */
const SPOTIFY_CDN_HOST_SQL_RE = String.raw`^https?://([^/?#]*\.)?(scdn\.co|spotifycdn\.com)([:/?#]|$)`;

/** Returns null if the URL points to Spotify's CDN so Spotify artwork is never persisted detached from Spotify attribution. */
function nonSpotifyCoverUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (SPOTIFY_CDN_HOST_RE.test(u.hostname)) return null;
    return url;
  } catch {
    return url;
  }
}

// ---------- 1. Pure-Node ZIP, CSV & Spotify Data Export Parsers ----------

/** Extracts only .json and .csv files from a ZIP buffer with strict zip-bomb and CRC-32 checks. */
export function extractZipTextFiles(buf: Buffer): { name: string; content: string }[] {
  if (buf.length > MAX_UPLOAD_ZIP_BYTES) {
    throw new Error(`ZIP archive exceeds ${Math.round(MAX_UPLOAD_ZIP_BYTES / (1024 * 1024))} MB limit`);
  }
  if (buf.length < 22) throw new Error('Invalid ZIP archive');

  let eocd = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid ZIP archive');

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > buf.length) throw new Error('Corrupt ZIP central directory');
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive has too many entries (max ${MAX_ZIP_ENTRIES})`);
  }

  const outFiles: { name: string; content: string }[] = [];
  let totalBytes = 0;
  let pos = cdOffset;

  for (let n = 0; n < totalEntries && pos + 46 <= cdOffset + cdSize; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const extAttr = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (!name || name.endsWith('/') || name.startsWith('__MACOSX/') || name.includes('..')) continue;
    if (((extAttr >>> 16) & 0o170000) === 0o120000) continue; // skip symlinks
    if (!/\.(json|csv)$/i.test(name)) continue;
    if (method !== 0 && method !== 8) continue;
    if (uncompSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`ZIP entry ${name} exceeds ${Math.round(MAX_ZIP_ENTRY_BYTES / (1024 * 1024))} MB limit`);
    }
    if (totalBytes + uncompSize > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('ZIP archive exceeds maximum uncompressed size');
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) continue;

    const raw = buf.subarray(dataStart, dataStart + compSize);
    const unpacked = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    if (unpacked.length !== uncompSize) {
      throw new Error(`Corrupt ZIP entry ${name}: size mismatch`);
    }
    if ((crc32(unpacked) >>> 0) !== expectedCrc) {
      throw new Error(`Corrupt ZIP entry ${name}: CRC-32 mismatch`);
    }
    totalBytes += unpacked.length;
    if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('ZIP archive exceeds maximum uncompressed size');
    }
    outFiles.push({ name, content: unpacked.toString('utf8') });
  }
  return outFiles;
}

/** RFC-4180 CSV parser supporting UTF-8 BOM, quoted commas, newlines, and escaped double quotes. */
export function parseCsvRows(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

function prettyFilenameTitle(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const stem = base.replace(/\.(csv|json|zip)$/i, '').replace(/[_-]+/g, ' ').trim();
  return stem || 'Imported Spotify Playlist';
}

function parseDurationMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) return null;
    // Values under 3600 are likely seconds; otherwise milliseconds.
    return n < 3600 ? n * 1000 : n;
  }
  const mmss = /^(\d+):(\d{2})$/.exec(trimmed);
  if (mmss) return (Number(mmss[1]) * 60 + Number(mmss[2])) * 1000;
  return null;
}

function parseSpotifyJsonContent(filename: string, rawText: string, acc: SpotifySnapshot): void {
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    return;
  }

  // 1) Streaming history arrays: StreamingHistory_music_*.json or Streaming_History_Audio_*.json
  if (Array.isArray(data)) {
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue;
      const r = entry as Record<string, unknown>;
      // Standard Privacy Export: { endTime: "2025-11-01 18:22", artistName, trackName, msPlayed }
      if (typeof r.trackName === 'string' && typeof r.artistName === 'string' && typeof r.endTime === 'string') {
        const msPlayed = typeof r.msPlayed === 'number' ? r.msPlayed : Number(r.msPlayed ?? 0);
        if (msPlayed < 15_000) continue; // skip accidental skips
        const iso = r.endTime.includes('T') ? r.endTime : `${r.endTime.replace(' ', 'T')}:00Z`;
        if (!Number.isNaN(Date.parse(iso))) {
          acc.streamingHistory.push({
            playedAt: new Date(iso).toISOString(),
            artistName: r.artistName.trim(),
            trackName: r.trackName.trim(),
            msPlayed: Math.round(msPlayed),
          });
        }
        continue;
      }
      // Extended Streaming History: { ts, master_metadata_track_name, master_metadata_album_artist_name, ... }
      if (typeof r.master_metadata_track_name === 'string' && typeof r.master_metadata_album_artist_name === 'string' && typeof r.ts === 'string') {
        const msPlayed = typeof r.ms_played === 'number' ? r.ms_played : Number(r.ms_played ?? 0);
        if (msPlayed < 15_000 || Number.isNaN(Date.parse(r.ts))) continue;
        acc.streamingHistory.push({
          playedAt: new Date(r.ts).toISOString(),
          artistName: r.master_metadata_album_artist_name.trim(),
          trackName: r.master_metadata_track_name.trim(),
          albumTitle: typeof r.master_metadata_album_album_name === 'string' ? r.master_metadata_album_album_name.trim() : null,
          spotifyId: spotifyIdFromUri(typeof r.spotify_track_uri === 'string' ? r.spotify_track_uri : null),
          msPlayed: Math.round(msPlayed),
        });
      }
    }
    return;
  }

  if (!data || typeof data !== 'object') return;
  const obj = data as Record<string, unknown>;

  // 2) Spotify Privacy Export: YourLibrary.json ({ tracks, albums, artists })
  if (Array.isArray(obj.tracks) || Array.isArray(obj.albums) || Array.isArray(obj.artists)) {
    if (Array.isArray(obj.tracks)) {
      for (const raw of obj.tracks) {
        if (!raw || typeof raw !== 'object') continue;
        const t = raw as Record<string, unknown>;
        const title = String(t.track ?? t.title ?? t.name ?? '').trim();
        const artistName = String(t.artist ?? t.artistName ?? '').trim();
        if (!title || !artistName) continue;
        acc.likedTracks.push({
          spotifyId: spotifyIdFromUri(typeof t.uri === 'string' ? t.uri : null),
          title,
          artistName,
          albumTitle: typeof t.album === 'string' ? t.album.trim() || null : null,
          isrc: typeof t.isrc === 'string' ? t.isrc.trim() || null : null,
        });
      }
    }
    if (Array.isArray(obj.albums)) {
      for (const raw of obj.albums) {
        if (!raw || typeof raw !== 'object') continue;
        const a = raw as Record<string, unknown>;
        const title = String(a.album ?? a.title ?? a.name ?? '').trim();
        const artistName = String(a.artist ?? a.artistName ?? '').trim();
        if (!title || !artistName) continue;
        acc.savedAlbums.push({
          spotifyId: spotifyIdFromUri(typeof a.uri === 'string' ? a.uri : null),
          title,
          artistName,
          upc: typeof a.upc === 'string' ? a.upc.trim() || null : null,
        });
      }
    }
    if (Array.isArray(obj.artists)) {
      for (const raw of obj.artists) {
        if (!raw || typeof raw !== 'object') continue;
        const a = raw as Record<string, unknown>;
        const name = String(a.name ?? a.artist ?? '').trim();
        if (!name) continue;
        acc.followedArtists.push({
          spotifyId: spotifyIdFromUri(typeof a.uri === 'string' ? a.uri : null),
          name,
        });
      }
    }
  }

  // 3) Spotify Privacy Export: Playlist1.json ({ playlists: [...] })
  if (Array.isArray(obj.playlists)) {
    for (const raw of obj.playlists) {
      if (!raw || typeof raw !== 'object') continue;
      const p = raw as Record<string, unknown>;
      const name = String(p.name ?? '').trim();
      const items = Array.isArray(p.items) ? p.items : Array.isArray(p.tracks) ? p.tracks : [];
      if (!name || !items.length) continue;
      const tracks: SpotifyTrack[] = [];
      for (const entry of items) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const tr = (e.track && typeof e.track === 'object' ? e.track : e) as Record<string, unknown>;
        const title = String(tr.trackName ?? tr.name ?? tr.title ?? '').trim();
        const artistName = String(tr.artistName ?? tr.artist ?? '').trim();
        if (!title || !artistName) continue;
        tracks.push({
          spotifyId: spotifyIdFromUri(typeof tr.trackUri === 'string' ? tr.trackUri : typeof tr.uri === 'string' ? tr.uri : null),
          title,
          artistName,
          albumTitle: typeof tr.albumName === 'string' ? tr.albumName.trim() || null : typeof tr.album === 'string' ? tr.album.trim() || null : null,
          isrc: typeof tr.isrc === 'string' ? tr.isrc.trim() || null : null,
          addedAt: typeof e.addedDate === 'string' ? e.addedDate : null,
        });
      }
      if (tracks.length) {
        const lastMod = typeof p.lastModifiedDate === 'string' ? p.lastModifiedDate : null;
        const explicitId = typeof p.id === 'string' && p.id.trim() ? p.id.trim() : null;
        const idxSuffix = acc.playlists.length;
        acc.playlists.push({
          spotifyId: explicitId ?? `export:${sha256Hex(`${filename}|${idxSuffix}|${name.toLowerCase()}`).slice(0, 16)}`,
          name,
          description: typeof p.description === 'string' && p.description.trim() ? p.description.trim() : null,
          snapshotId: lastMod,
          tracks,
        });
      }
    }
    return;
  }

  // 4) Single playlist JSON object ({ name, items/tracks })
  if (typeof obj.name === 'string' && (Array.isArray(obj.items) || Array.isArray(obj.tracks))) {
    const fake = { playlists: [obj] };
    parseSpotifyJsonContent(filename, JSON.stringify(fake), acc);
  }
}

function parseSpotifyCsvContent(filename: string, rawText: string, acc: SpotifySnapshot): void {
  const rows = parseCsvRows(rawText);
  if (rows.length < 2) return;
  const headers = rows[0]!.map((h) => h.trim().toLowerCase());
  const isIdLike = (h: string) => /\b(uri|url|id|ids)\b/i.test(h) || /uri\(s\)/i.test(h);
  const col = (candidates: string[], allowIdCols = false) => {
    // 1) Exact match first so e.g. "Track Name" always beats "Track URI".
    for (const c of candidates) {
      const exact = headers.findIndex((h) => h === c);
      if (exact >= 0) return exact;
    }
    // 2) Substring fallback, skipping URI/URL/ID columns unless explicitly requested.
    for (const c of candidates) {
      const sub = headers.findIndex((h) => (allowIdCols || !isIdLike(h)) && h.includes(c));
      if (sub >= 0) return sub;
    }
    return -1;
  };

  const idxTitle = col(['track name', 'song name', 'title', 'track', 'song']);
  const idxArtist = col(['artist name(s)', 'artist name', 'artist', 'artists']);
  const idxAlbum = col(['album name', 'album']);
  const idxIsrc = col(['isrc'], true);
  const idxDur = col(['track duration (ms)', 'duration (ms)', 'duration_ms', 'duration']);
  const idxUri = col(['track uri', 'spotify uri', 'uri', 'track id', 'spotify id'], true);
  const idxAdded = col(['added at', 'added date', 'date added']);
  const idxPlaylist = col(['playlist name', 'playlist']);

  if (idxTitle < 0 || idxArtist < 0) return;

  const isLikedFile = /(?:^|[\\/ _-])liked(?:[ _-]?songs)?\.csv$/i.test(filename);
  const byPlaylist = new Map<string, SpotifyTrack[]>();
  const defaultName = prettyFilenameTitle(filename);

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i]!;
    const title = (r[idxTitle] ?? '').trim();
    const rawArtist = (r[idxArtist] ?? '').trim();
    if (!title || !rawArtist) continue;
    const artistName = rawArtist.replace(/\s*;\s*/g, ', ');
    const uriCell = idxUri >= 0 ? (r[idxUri] ?? '').trim() : '';
    const spotifyId = spotifyIdFromUri(uriCell) ?? (/^[A-Za-z0-9]{22}$/.test(uriCell) ? uriCell : null);
    const track: SpotifyTrack = {
      spotifyId,
      title,
      artistName,
      albumTitle: idxAlbum >= 0 ? (r[idxAlbum] ?? '').trim() || null : null,
      isrc: idxIsrc >= 0 ? (r[idxIsrc] ?? '').trim().toUpperCase() || null : null,
      durationMs: idxDur >= 0 ? parseDurationMs(r[idxDur]) : null,
      addedAt: idxAdded >= 0 ? (r[idxAdded] ?? '').trim() || null : null,
    };

    const plName = idxPlaylist >= 0 ? (r[idxPlaylist] ?? '').trim() : '';
    if (!plName && isLikedFile) {
      acc.likedTracks.push(track);
    } else {
      const targetName = plName || defaultName;
      const list = byPlaylist.get(targetName) ?? [];
      list.push(track);
      byPlaylist.set(targetName, list);
    }
  }

  for (const [name, tracks] of byPlaylist) {
    if (!tracks.length) continue;
    acc.playlists.push({
      spotifyId: `csv:${sha256Hex(`${filename}|${name.toLowerCase()}`).slice(0, 16)}`,
      name,
      tracks,
    });
  }
}

function dedupeSnapshot(snap: SpotifySnapshot): SpotifySnapshot {
  const seenLiked = new Set<string>();
  const likedTracks = snap.likedTracks.filter((t) => {
    const k = t.spotifyId ? `id:${t.spotifyId}` : `${normalizeMusicText(t.artistName)}|${normalizeMusicText(t.title)}`;
    if (seenLiked.has(k)) return false;
    seenLiked.add(k);
    return true;
  });

  const seenAlbums = new Set<string>();
  const savedAlbums = snap.savedAlbums.filter((a) => {
    const k = a.spotifyId ? `id:${a.spotifyId}` : `${normalizeMusicText(a.artistName)}|${normalizeMusicText(a.title)}`;
    if (seenAlbums.has(k)) return false;
    seenAlbums.add(k);
    return true;
  });

  const seenArtists = new Set<string>();
  const followedArtists = snap.followedArtists.filter((a) => {
    const k = a.spotifyId ? `id:${a.spotifyId}` : normalizeMusicText(a.name);
    if (!k || seenArtists.has(k)) return false;
    seenArtists.add(k);
    return true;
  });

  // Merge playlists with identical spotifyId or normalized name.
  const plMap = new Map<string, SpotifyPlaylist>();
  for (const p of snap.playlists) {
    const key = p.spotifyId ? `id:${p.spotifyId}` : `name:${p.name.trim().toLowerCase()}`;
    const existing = plMap.get(key);
    if (!existing) {
      plMap.set(key, { ...p, tracks: [...p.tracks] });
    } else {
      existing.tracks.push(...p.tracks);
      if (!existing.description && p.description) existing.description = p.description;
      if (!existing.coverUrl && p.coverUrl) existing.coverUrl = p.coverUrl;
    }
  }

  return {
    likedTracks,
    savedAlbums,
    followedArtists,
    playlists: [...plMap.values()],
    streamingHistory: snap.streamingHistory,
  };
}

/** Parses uploaded Spotify Privacy Data Export (.zip / .json) and Exportify/Soundiiz (.csv) files. */
export function parseSpotifyFiles(
  files: { name: string; content: string; encoding?: 'utf8' | 'base64' }[],
): SpotifySnapshot {
  const acc: SpotifySnapshot = {
    likedTracks: [],
    savedAlbums: [],
    followedArtists: [],
    playlists: [],
    streamingHistory: [],
  };

  for (const f of files) {
    const name = f.name.trim();
    if (!name) continue;
    if (/\.zip$/i.test(name) || f.encoding === 'base64') {
      const buf = Buffer.from(f.content, 'base64');
      if (/\.zip$/i.test(name) || (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50)) {
        const inner = extractZipTextFiles(buf);
        for (const entry of inner) {
          if (/\.json$/i.test(entry.name)) parseSpotifyJsonContent(entry.name, entry.content, acc);
          else if (/\.csv$/i.test(entry.name)) parseSpotifyCsvContent(entry.name, entry.content, acc);
        }
      } else {
        const utf8 = buf.toString('utf8');
        if (/\.json$/i.test(name)) parseSpotifyJsonContent(name, utf8, acc);
        else if (/\.csv$/i.test(name)) parseSpotifyCsvContent(name, utf8, acc);
      }
      continue;
    }
    if (/\.json$/i.test(name)) {
      parseSpotifyJsonContent(name, f.content, acc);
    } else if (/\.csv$/i.test(name)) {
      parseSpotifyCsvContent(name, f.content, acc);
    } else {
      // Try JSON first, then CSV
      const trimmed = f.content.trimStart();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) parseSpotifyJsonContent(name, f.content, acc);
      else parseSpotifyCsvContent(name, f.content, acc);
    }
  }

  return dedupeSnapshot(acc);
}

// ---------- 2. Spotify OAuth 2.0 + PKCE & Web API Client ----------

export function computeRecommendedSpotifyRedirectUri(publicUrl: string | null | undefined, reqHost?: string | null): string {
  const pub = publicUrl?.trim().replace(/\/+$/, '');
  if (pub) {
    try {
      const u = new URL(pub);
      if (u.protocol === 'https:' || u.hostname === '127.0.0.1' || u.hostname === '[::1]') {
        return `${u.origin}${u.pathname.replace(/\/+$/, '')}/api/music/spotify/callback`;
      }
      // Spotify forbids http://localhost — rewrite localhost to 127.0.0.1.
      if (u.protocol === 'http:' && u.hostname === 'localhost') {
        return `http://127.0.0.1${u.port ? `:${u.port}` : ''}${u.pathname.replace(/\/+$/, '')}/api/music/spotify/callback`;
      }
    } catch { /* fall through */ }
  }
  const host = reqHost?.trim() ?? '';
  const portMatch = /:(\d+)$/.exec(host);
  const port = portMatch?.[1] ?? process.env.PORT ?? '3000';
  return `http://127.0.0.1:${port}/api/music/spotify/callback`;
}

export function spotifyClient(db: pg.Pool, agg: Aggregator | undefined, f: Fetch = fetch) {
  let cachedAggClient: { value: { clientId: string; redirectUri?: string; pkce?: boolean } | null; at: number } | undefined;

  const getAppConfig = async (reqHost?: string | null): Promise<{
    configured: boolean;
    source: 'settings' | 'env' | 'aggregator' | 'none';
    clientId: string | null;
    redirectUri: string;
    recommendedRedirectUri: string;
    pkceRelay: boolean;
  }> => {
    const publicUrl = await getSetting<string>(db, 'publicUrl');
    const recommendedRedirectUri = computeRecommendedSpotifyRedirectUri(publicUrl, reqHost);

    const saved = await getSetting<SpotifyAppSetting>(db, 'spotify.app');
    if (saved?.clientId?.trim()) {
      return {
        configured: true,
        source: 'settings',
        clientId: saved.clientId.trim(),
        redirectUri: saved.redirectUri?.trim() || recommendedRedirectUri,
        recommendedRedirectUri,
        pkceRelay: false,
      };
    }

    const envId = process.env.SPOTIFY_CLIENT_ID?.trim();
    if (envId) {
      return {
        configured: true,
        source: 'env',
        clientId: envId,
        redirectUri: process.env.SPOTIFY_REDIRECT_URI?.trim() || recommendedRedirectUri,
        recommendedRedirectUri,
        pkceRelay: false,
      };
    }

    if (agg) {
      if (!cachedAggClient || Date.now() - cachedAggClient.at > 600_000) {
        try {
          const res = await agg.json<{ clientId?: string; redirectUri?: string; pkce?: boolean }>('/v1/spotify/client');
          cachedAggClient = {
            value: res?.clientId ? { clientId: res.clientId, redirectUri: res.redirectUri, pkce: Boolean(res.pkce) } : null,
            at: Date.now(),
          };
        } catch {
          cachedAggClient = { value: null, at: Date.now() };
        }
      }
      if (cachedAggClient.value?.clientId) {
        const defaultAggRedirect = `${agg.url.replace(/\/+$/, '')}/spotify/callback`;
        return {
          configured: true,
          source: 'aggregator',
          clientId: cachedAggClient.value.clientId,
          redirectUri: cachedAggClient.value.redirectUri || defaultAggRedirect,
          recommendedRedirectUri,
          pkceRelay: Boolean(cachedAggClient.value.pkce),
        };
      }
    }

    return {
      configured: false,
      source: 'none',
      clientId: null,
      redirectUri: recommendedRedirectUri,
      recommendedRedirectUri,
      pkceRelay: false,
    };
  };

  const getAccount = async (ownerKey: string, userId: string | null): Promise<SpotifyStoredAccount | null> => {
    if (userId) {
      const { rows: [row] } = await db.query<{
        external_id: string;
        username: string | null;
        thumb: string | null;
        token: string | null;
        refresh_token: string | null;
        expires_at: string | null;
      }>(
        `select external_id, username, thumb, token, refresh_token, expires_at
           from identity
          where user_id = $1 and provider = 'spotify'`,
        [userId],
      );
      if (!row?.token) return null;
      return {
        spotifyUserId: row.external_id,
        displayName: row.username ?? row.external_id,
        avatarUrl: row.thumb,
        accessToken: unseal(row.token),
        refreshToken: row.refresh_token ? unseal(row.refresh_token) : null,
        expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : new Date(0).toISOString(),
      };
    }
    const raw = await getSetting<{
      spotifyUserId: string;
      displayName: string;
      avatarUrl?: string | null;
      token: string;
      refreshToken?: string | null;
      expiresAt: string;
    }>(db, `spotify.account:${ownerKey}`);
    if (!raw?.token) return null;
    return {
      spotifyUserId: raw.spotifyUserId,
      displayName: raw.displayName,
      avatarUrl: raw.avatarUrl ?? null,
      accessToken: unseal(raw.token),
      refreshToken: raw.refreshToken ? unseal(raw.refreshToken) : null,
      expiresAt: raw.expiresAt,
    };
  };

  const saveAccount = async (
    ownerKey: string,
    userId: string | null,
    acct: {
      spotifyUserId: string;
      displayName: string;
      avatarUrl?: string | null;
      accessToken: string;
      refreshToken?: string | null;
      expiresIn: number;
    },
  ) => {
    const expiresAt = new Date(Date.now() + Math.max(60, acct.expiresIn) * 1000);
    if (userId) {
      await db.query(
        `insert into identity (user_id, provider, external_id, username, thumb, token, refresh_token, expires_at, checked_at)
         values ($1, 'spotify', $2, $3, $4, $5, $6, $7, now())
         on conflict (user_id, provider) do update set
           external_id = excluded.external_id,
           username = excluded.username,
           thumb = excluded.thumb,
           token = excluded.token,
           refresh_token = coalesce(excluded.refresh_token, identity.refresh_token),
           expires_at = excluded.expires_at,
           checked_at = now()`,
        [
          userId,
          acct.spotifyUserId,
          acct.displayName,
          acct.avatarUrl ?? null,
          seal(acct.accessToken),
          acct.refreshToken ? seal(acct.refreshToken) : null,
          expiresAt,
        ],
      );
    } else {
      const existing = await getAccount(ownerKey, null);
      await setSetting(db, `spotify.account:${ownerKey}`, {
        spotifyUserId: acct.spotifyUserId,
        displayName: acct.displayName,
        avatarUrl: acct.avatarUrl ?? null,
        token: seal(acct.accessToken),
        refreshToken: acct.refreshToken ? seal(acct.refreshToken) : (existing?.refreshToken ? seal(existing.refreshToken) : null),
        expiresAt: expiresAt.toISOString(),
      });
    }
  };

  const disconnectAccount = async (ownerKey: string, userId: string | null) => {
    if (userId) {
      await db.query(`delete from identity where user_id = $1 and provider = 'spotify'`, [userId]);
    } else {
      await db.query(`delete from setting where key = $1`, [`spotify.account:${ownerKey}`]);
    }
  };

  const refreshing = new Map<string, Promise<string | null>>();

  const refreshAccessToken = (ownerKey: string, userId: string | null): Promise<string | null> => {
    let inflight = refreshing.get(ownerKey);
    if (!inflight) {
      inflight = (async () => {
        // Capture the exact stored connection snapshot so a concurrent disconnect or reconnect is never overwritten.
        let prevSealedRefresh: string | null = null;
        let prevSpotifyUserId: string | null = null;
        if (userId) {
          const { rows: [cur] } = await db.query<{ external_id: string; refresh_token: string | null }>(
            `select external_id, refresh_token from identity where user_id = $1 and provider = 'spotify'`,
            [userId],
          );
          if (!cur?.refresh_token) return null;
          prevSpotifyUserId = cur.external_id;
          prevSealedRefresh = cur.refresh_token;
        } else {
          const cur = await getSetting<{ spotifyUserId: string; refreshToken?: string | null }>(db, `spotify.account:${ownerKey}`);
          if (!cur?.refreshToken) return null;
          prevSpotifyUserId = cur.spotifyUserId;
          prevSealedRefresh = cur.refreshToken;
        }
        const refreshToken = unseal(prevSealedRefresh);
        const cfg = await getAppConfig();
        if (!cfg.clientId) return null;
        const res = await f(SPOTIFY_TOKEN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: cfg.clientId,
          }),
          signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
        });
        if (!res.ok) {
          if (res.status === 400 || res.status === 401) {
            if (userId) {
              await db.query(
                `delete from identity where user_id = $1 and provider = 'spotify' and external_id = $2 and refresh_token = $3`,
                [userId, prevSpotifyUserId, prevSealedRefresh],
              );
            } else {
              const still = await getSetting<{ spotifyUserId: string; refreshToken?: string | null }>(db, `spotify.account:${ownerKey}`);
              if (still && still.spotifyUserId === prevSpotifyUserId && still.refreshToken === prevSealedRefresh) {
                await db.query(`delete from setting where key = $1`, [`spotify.account:${ownerKey}`]);
              }
            }
          }
          return null;
        }
        const body = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
        if (!body.access_token) return null;
        const nextExpiresAt = new Date(Date.now() + Math.max(60, body.expires_in ?? 3600) * 1000);
        const nextSealedRefresh = body.refresh_token ? seal(body.refresh_token) : prevSealedRefresh;
        if (userId) {
          const upd = await db.query(
            `update identity
                set token = $2,
                    refresh_token = $3,
                    expires_at = $4,
                    checked_at = now()
              where user_id = $1 and provider = 'spotify' and external_id = $5 and refresh_token = $6`,
            [userId, seal(body.access_token), nextSealedRefresh, nextExpiresAt, prevSpotifyUserId, prevSealedRefresh],
          );
          if (!upd.rowCount) return null; // account was disconnected or replaced while refreshing
        } else {
          const still = await getSetting<{
            spotifyUserId: string;
            displayName: string;
            avatarUrl?: string | null;
            token: string;
            refreshToken?: string | null;
            expiresAt: string;
          }>(db, `spotify.account:${ownerKey}`);
          if (!still || still.spotifyUserId !== prevSpotifyUserId || still.refreshToken !== prevSealedRefresh) return null;
          await setSetting(db, `spotify.account:${ownerKey}`, {
            ...still,
            token: seal(body.access_token),
            refreshToken: nextSealedRefresh,
            expiresAt: nextExpiresAt.toISOString(),
          });
        }
        return body.access_token;
      })().finally(() => { refreshing.delete(ownerKey); });
      refreshing.set(ownerKey, inflight);
    }
    return inflight;
  };

  const validToken = async (ownerKey: string, userId: string | null): Promise<string> => {
    const acct = await getAccount(ownerKey, userId);
    if (!acct) throw new SpotifyApiError('Connect your Spotify account first', 401);
    const expMs = Date.parse(acct.expiresAt);
    if (Number.isFinite(expMs) && expMs > Date.now() + 60_000) return acct.accessToken;
    const next = await refreshAccessToken(ownerKey, userId);
    if (!next) throw new SpotifyApiError('Your Spotify session expired. Reconnect Spotify to continue.', 401);
    return next;
  };

  const apiGet = async <T>(ownerKey: string, userId: string | null, urlOrPath: string): Promise<T> => {
    const fullUrl = urlOrPath.startsWith('https://') ? urlOrPath : `${SPOTIFY_API_URL}${urlOrPath}`;
    let token = await validToken(ownerKey, userId);

    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await f(fullUrl, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
      });
      if (res.status === 401 && attempt === 0) {
        const refreshed = await refreshAccessToken(ownerKey, userId);
        if (refreshed) {
          token = refreshed;
          continue;
        }
        throw new SpotifyApiError('Your Spotify session expired. Reconnect Spotify to continue.', 401);
      }
      if (res.status === 429) {
        const retryAfter = res.headers.get('retry-after');
        const body = await res.json().catch(() => ({})) as { error?: { reason?: string; message?: string }; reason?: string };
        const reason = body.reason ?? body.error?.reason;
        if (reason === 'QUOTA_EXCEEDED') {
          throw new SpotifyApiError('Spotify developer quota reached for this account. Try again later or upload a Spotify Data Export ZIP / Exportify CSV.', 429, 'QUOTA_EXCEEDED');
        }
        throw new SpotifyApiError(`Spotify rate limited this request${retryAfter ? ` (retry after ${retryAfter}s)` : ''}. Try again shortly.`, 429);
      }
      if (res.status === 403) {
        throw new SpotifyApiError(
          'Spotify denied access (403). If using a Personal Tier / Development Mode app, make sure your Spotify account has Premium and is listed under User Management in the Spotify Developer Dashboard.',
          403,
        );
      }
      if (!res.ok) {
        throw new SpotifyApiError(`Spotify API request failed (${res.status})`, res.status === 404 ? 404 : 502);
      }
      return (await res.json()) as T;
    }
    throw new SpotifyApiError('Spotify API request failed', 502);
  };

  type RelayPending = PkcePending & { state: string };

  const exchangeCodeAndSave = async (
    pending: Pick<PkcePending, 'ownerKey' | 'userId' | 'verifier' | 'redirectUri' | 'clientId'>,
    code: string,
  ): Promise<{ displayName: string; spotifyUserId: string }> => {
    const verifier = unseal(pending.verifier);
    const tokenRes = await f(SPOTIFY_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
        client_id: pending.clientId,
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
    });
    if (!tokenRes.ok) {
      throw new SpotifyApiError(`Spotify token exchange failed (${tokenRes.status}). Check that your Redirect URI matches the Spotify Developer Dashboard exactly.`, 400);
    }
    const tok = (await tokenRes.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!tok.access_token) throw new SpotifyApiError('Spotify did not return an access token', 502);

    const meRes = await f(`${SPOTIFY_API_URL}/me`, {
      headers: { authorization: `Bearer ${tok.access_token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS),
    });
    if (!meRes.ok) {
      throw new SpotifyApiError(
        meRes.status === 403
          ? 'Spotify denied profile access (403). Make sure this account is allowlisted in your Spotify Developer Dashboard.'
          : `Could not read Spotify profile (${meRes.status})`,
        meRes.status === 403 ? 403 : 502,
      );
    }
    const me = (await meRes.json()) as { id: string; display_name?: string | null; images?: { url?: string }[] };
    const displayName = me.display_name?.trim() || me.id;
    const avatarUrl = safeHttpsImageUrl(me.images?.[0]?.url);

    await saveAccount(pending.ownerKey, pending.userId, {
      spotifyUserId: me.id,
      displayName,
      avatarUrl,
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token ?? null,
      expiresIn: tok.expires_in ?? 3600,
    });
    return { displayName, spotifyUserId: me.id };
  };

  const startAuth = async (ownerKey: string, userId: string | null, reqHost?: string | null) => {
    const cfg = await getAppConfig(reqHost);
    if (!cfg.configured || !cfg.clientId) {
      throw new SpotifyApiError('Spotify Client ID is not configured yet. Add your Spotify Client ID in the setup panel first.', 400);
    }
    const verifier = pkceVerifier();

    // When configured through the shared Muse Aggregator, use its zero-knowledge PKCE callback relay
    // so tokens never touch the aggregator and self-hosted LAN installs need zero redirect setup.
    if (cfg.source === 'aggregator' && cfg.pkceRelay && agg) {
      const relay = await agg.json<{ state: string; redirectUri?: string; expiresIn?: number; interval?: number }>(
        '/v1/spotify/pkce/start',
        {},
      ).catch(() => {
        throw new SpotifyApiError('Spotify sign-in relay is unavailable right now. Try again shortly or upload an Export ZIP / CSV.', 503);
      });
      const redirectUri = relay.redirectUri || cfg.redirectUri;
      const expiresIn = relay.expiresIn ?? 600;
      const interval = relay.interval ?? 2;
      const pending: RelayPending = {
        state: relay.state,
        ownerKey,
        userId,
        verifier: seal(verifier),
        redirectUri,
        clientId: cfg.clientId,
        expiresAt: Date.now() + expiresIn * 1000,
      };
      await setSetting(db, `spotify.pkce.relay:${ownerKey}`, pending);
      const qs = new URLSearchParams({
        response_type: 'code',
        client_id: cfg.clientId,
        scope: SPOTIFY_SCOPES,
        redirect_uri: redirectUri,
        state: relay.state,
        code_challenge_method: 'S256',
        code_challenge: pkceChallenge(verifier),
      });
      return {
        mode: 'pkce_relay' as const,
        authUrl: `${SPOTIFY_AUTH_URL}?${qs.toString()}`,
        redirectUri,
        expiresIn,
        interval,
      };
    }

    const state = randomBytes(24).toString('base64url');
    const pending: PkcePending = {
      ownerKey,
      userId,
      verifier: seal(verifier),
      redirectUri: cfg.redirectUri,
      clientId: cfg.clientId,
      expiresAt: Date.now() + PKCE_TTL_MS,
    };
    await setSetting(db, `spotify.pkce:${state}`, pending);
    const qs = new URLSearchParams({
      response_type: 'code',
      client_id: cfg.clientId,
      scope: SPOTIFY_SCOPES,
      redirect_uri: cfg.redirectUri,
      state,
      code_challenge_method: 'S256',
      code_challenge: pkceChallenge(verifier),
    });
    return {
      mode: 'redirect' as const,
      authUrl: `${SPOTIFY_AUTH_URL}?${qs.toString()}`,
      redirectUri: cfg.redirectUri,
      expiresIn: Math.round(PKCE_TTL_MS / 1000),
    };
  };

  const completeAuthCallback = async (code: string, state: string): Promise<{ displayName: string; spotifyUserId: string }> => {
    const key = `spotify.pkce:${state}`;
    const { rows: [deleted] } = await db.query<{ value: PkcePending }>(
      `delete from setting where key = $1 returning value`,
      [key],
    );
    const pending = deleted?.value;
    if (!pending || pending.expiresAt < Date.now()) {
      throw new SpotifyApiError('Spotify sign-in link expired. Please start again.', 400);
    }
    return exchangeCodeAndSave(pending, code);
  };

  // One relay poll at a time per user so tab-focus + interval ticks never race on a one-time code.
  const polling = new Map<string, Promise<{ state: 'pending' | 'connected' | 'denied' | 'expired' | 'failed'; displayName?: string; spotifyUserId?: string; error?: string }>>();

  const pollAuth = (ownerKey: string): Promise<{ state: 'pending' | 'connected' | 'denied' | 'expired' | 'failed'; displayName?: string; spotifyUserId?: string; error?: string }> => {
    let inflight = polling.get(ownerKey);
    if (!inflight) {
      inflight = (async (): Promise<{ state: 'pending' | 'connected' | 'denied' | 'expired' | 'failed'; displayName?: string; spotifyUserId?: string; error?: string }> => {
        if (!agg) return { state: 'expired' };
        const key = `spotify.pkce.relay:${ownerKey}`;
        const pending = await getSetting<RelayPending>(db, key);
        if (!pending || pending.expiresAt < Date.now()) {
          await db.query(`delete from setting where key = $1`, [key]);
          return { state: 'expired' };
        }
        const r = await agg.json<{ state: string; code?: string }>('/v1/spotify/pkce/poll', { state: pending.state }).catch((): { state: string; code?: string } => ({ state: 'pending' }));
        if (r.state === 'pending' || r.state === 'slow_down') return { state: 'pending' };

        // Consume local relay state atomically before exchanging the one-time authorization code.
        const { rows: [consumed] } = await db.query<{ value: RelayPending }>(
          `delete from setting where key = $1 returning value`,
          [key],
        );
        if (!consumed?.value) return { state: 'expired' };
        if (r.state === 'denied') return { state: 'denied' };
        if (r.state === 'expired') return { state: 'expired' };
        if (r.state !== 'ok' || !r.code) return { state: 'failed' };

        try {
          const acct = await exchangeCodeAndSave(consumed.value, r.code);
          return { state: 'connected', displayName: acct.displayName, spotifyUserId: acct.spotifyUserId };
        } catch (err) {
          return { state: 'failed', error: err instanceof SpotifyApiError ? err.message : 'Could not complete Spotify sign-in' };
        }
      })().finally(() => { polling.delete(ownerKey); });
      polling.set(ownerKey, inflight);
    }
    return inflight;
  };

  type RawSpotifyTrackObj = {
    id?: string | null;
    type?: string;
    name?: string;
    explicit?: boolean;
    duration_ms?: number | null;
    external_ids?: { isrc?: string | null };
    artists?: { id?: string; name?: string }[];
    album?: { id?: string; name?: string; images?: { url?: string }[] };
  };

  const mapRawTrack = (tr: RawSpotifyTrackObj | null | undefined, addedAt?: string | null): SpotifyTrack | null => {
    if (!tr || !tr.name) return null;
    if (tr.type && tr.type !== 'track') return null; // skip podcast episodes
    const artists = (tr.artists ?? []).map((a) => a.name?.trim()).filter((x): x is string => Boolean(x));
    const artistName = artists.join(', ');
    if (!artistName) return null;
    return {
      spotifyId: tr.id ?? null,
      title: tr.name.trim(),
      artistName,
      albumTitle: tr.album?.name?.trim() || null,
      albumSpotifyId: tr.album?.id ?? null,
      isrc: tr.external_ids?.isrc?.trim().toUpperCase() || null,
      durationMs: typeof tr.duration_ms === 'number' && tr.duration_ms > 0 ? tr.duration_ms : null,
      explicit: Boolean(tr.explicit),
      coverUrl: safeHttpsImageUrl(tr.album?.images?.[0]?.url),
      addedAt: addedAt ?? null,
    };
  };

  const fetchPlaylistsMeta = async (ownerKey: string, userId: string | null) => {
    const out: {
      spotifyId: string;
      name: string;
      description: string | null;
      coverUrl: string | null;
      snapshotId: string | null;
      ownerName: string | null;
      trackCount: number;
    }[] = [];
    let next: string | null = '/me/playlists?limit=50';
    for (let page = 0; next && page < 20; page++) {
      const res: {
        items?: {
          id?: string;
          name?: string;
          description?: string | null;
          snapshot_id?: string | null;
          images?: { url?: string }[] | null;
          owner?: { display_name?: string | null; id?: string | null } | null;
          items?: { total?: number } | null;
          tracks?: { total?: number } | null;
        }[];
        next?: string | null;
      } = await apiGet(ownerKey, userId, next);
      for (const p of res.items ?? []) {
        if (!p?.id || !p.name) continue;
        out.push({
          spotifyId: p.id,
          name: p.name.trim(),
          description: p.description?.trim() || null,
          coverUrl: safeHttpsImageUrl(p.images?.[0]?.url),
          snapshotId: p.snapshot_id ?? null,
          ownerName: p.owner?.display_name?.trim() || p.owner?.id || null,
          trackCount: p.items?.total ?? p.tracks?.total ?? 0,
        });
      }
      next = res.next ?? null;
    }
    return out;
  };

  const fetchPlaylistItems = async (ownerKey: string, userId: string | null, playlistId: string): Promise<SpotifyTrack[]> => {
    const tracks: SpotifyTrack[] = [];
    // Spotify 2026 Web API uses /playlists/{id}/items; fall back to /tracks only if an older proxy returns 404.
    let next: string | null = `/playlists/${encodeURIComponent(playlistId)}/items?limit=50`;
    let triedLegacy = false;
    for (let page = 0; next && page < 100; page++) {
      let res: {
        items?: { added_at?: string | null; item?: RawSpotifyTrackObj | null; track?: RawSpotifyTrackObj | null }[];
        next?: string | null;
      };
      try {
        res = await apiGet(ownerKey, userId, next);
      } catch (err) {
        if (err instanceof SpotifyApiError && err.statusCode === 404 && !triedLegacy && page === 0) {
          triedLegacy = true;
          next = `/playlists/${encodeURIComponent(playlistId)}/tracks?limit=50`;
          continue;
        }
        throw err;
      }
      for (const entry of res.items ?? []) {
        const mapped = mapRawTrack(entry.item ?? entry.track, entry.added_at);
        if (mapped) tracks.push(mapped);
      }
      next = res.next ?? null;
    }
    if (next) {
      throw new SpotifyApiError('Playlist exceeds maximum supported length (5,000 tracks); aborting so a partial playlist is not marked synced.', 422);
    }
    return tracks;
  };

  const fetchOverview = async (ownerKey: string, userId: string | null) => {
    const [tracksMeta, albumsMeta, artistsMeta, playlists] = await Promise.all([
      apiGet<{ total?: number }>(ownerKey, userId, '/me/tracks?limit=1').catch(() => ({ total: 0 })),
      apiGet<{ total?: number }>(ownerKey, userId, '/me/albums?limit=1').catch(() => ({ total: 0 })),
      apiGet<{ artists?: { total?: number } }>(ownerKey, userId, '/me/following?type=artist&limit=1').catch(() => ({ artists: { total: 0 } })),
      fetchPlaylistsMeta(ownerKey, userId),
    ]);

    const { rows: existing } = await db.query<{ id: string; external_id: string; external_snapshot_id: string | null; last_synced_at: string | null }>(
      `select id, external_id, external_snapshot_id, last_synced_at
         from music_playlist
        where coalesce(owner_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($1::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
          and external_source = 'spotify'
          and external_id is not null`,
      [userId],
    );
    const byExt = new Map(existing.map((e) => [e.external_id, e]));

    return {
      likedCount: tracksMeta.total ?? 0,
      savedAlbumsCount: albumsMeta.total ?? 0,
      followedArtistsCount: artistsMeta.artists?.total ?? 0,
      playlists: playlists.map((p) => {
        const ex = byExt.get(p.spotifyId);
        return {
          ...p,
          spotifyUrl: spotifyOpenUrl('playlist', p.spotifyId),
          musePlaylistId: ex?.id ?? null,
          alreadyImported: Boolean(ex),
          changedSinceSync: Boolean(ex && p.snapshotId && ex.external_snapshot_id !== p.snapshotId),
          lastSyncedAt: ex?.last_synced_at ?? null,
        };
      }),
    };
  };

  const fetchSnapshot = async (
    ownerKey: string,
    userId: string | null,
    opts: SpotifyImportOptions,
  ): Promise<{ snapshot: SpotifySnapshot; skippedUnchanged: number }> => {
    const snap: SpotifySnapshot = {
      likedTracks: [],
      savedAlbums: [],
      followedArtists: [],
      playlists: [],
      streamingHistory: [],
    };
    let skippedUnchanged = 0;

    if (opts.importLiked !== false) {
      let next: string | null = '/me/tracks?limit=50';
      for (let page = 0; next && page < 100; page++) {
        const res: { items?: { added_at?: string | null; track?: RawSpotifyTrackObj | null }[]; next?: string | null } = await apiGet(ownerKey, userId, next);
        for (const it of res.items ?? []) {
          const m = mapRawTrack(it.track, it.added_at);
          if (m) snap.likedTracks.push(m);
        }
        next = res.next ?? null;
      }
    }

    if (opts.importAlbums !== false) {
      let next: string | null = '/me/albums?limit=50';
      for (let page = 0; next && page < 60; page++) {
        const res: {
          items?: {
            added_at?: string | null;
            album?: {
              id?: string;
              name?: string;
              release_date?: string;
              external_ids?: { upc?: string | null };
              images?: { url?: string }[];
              artists?: { name?: string }[];
            };
          }[];
          next?: string | null;
        } = await apiGet(ownerKey, userId, next);
        for (const it of res.items ?? []) {
          const a = it.album;
          if (!a?.name) continue;
          const artistName = (a.artists ?? []).map((x) => x.name?.trim()).filter(Boolean).join(', ');
          if (!artistName) continue;
          const year = a.release_date ? Number(a.release_date.slice(0, 4)) || null : null;
          snap.savedAlbums.push({
            spotifyId: a.id ?? null,
            title: a.name.trim(),
            artistName,
            upc: a.external_ids?.upc?.trim() || null,
            year,
            coverUrl: safeHttpsImageUrl(a.images?.[0]?.url),
            addedAt: it.added_at ?? null,
          });
        }
        next = res.next ?? null;
      }
    }

    if (opts.importArtists !== false) {
      let next: string | null = '/me/following?type=artist&limit=50';
      for (let page = 0; next && page < 40; page++) {
        const res: {
          artists?: {
            items?: { id?: string; name?: string; images?: { url?: string }[] }[];
            next?: string | null;
          };
        } = await apiGet(ownerKey, userId, next);
        for (const ar of res.artists?.items ?? []) {
          if (!ar?.name) continue;
          snap.followedArtists.push({
            spotifyId: ar.id ?? null,
            name: ar.name.trim(),
            coverUrl: safeHttpsImageUrl(ar.images?.[0]?.url),
          });
        }
        next = res.artists?.next ?? null;
      }
    }

    if (opts.importPlaylists !== false) {
      const allPl = await fetchPlaylistsMeta(ownerKey, userId);
      const allowIds = opts.selectedPlaylistIds !== undefined ? new Set(opts.selectedPlaylistIds) : null;
      const chosen = allowIds ? allPl.filter((p) => allowIds.has(p.spotifyId)) : allPl;

      const existingSnaps = new Map<string, { snapshotId: string | null; hasLegacyArt: boolean }>();
      if (opts.skipUnchangedPlaylists) {
        const { rows } = await db.query<{ external_id: string; external_snapshot_id: string | null; has_legacy_art: boolean }>(
          `select p.external_id, p.external_snapshot_id,
                  (coalesce(p.cover_url ~* $2, false)
                   or exists (select 1 from music_playlist_track t where t.playlist_id = p.id and t.cover_url ~* $2)) as has_legacy_art
             from music_playlist p
            where coalesce(p.owner_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($1::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
              and p.external_source = 'spotify' and p.external_id is not null`,
          [userId, SPOTIFY_CDN_HOST_SQL_RE],
        );
        for (const r of rows) existingSnaps.set(r.external_id, { snapshotId: r.external_snapshot_id, hasLegacyArt: r.has_legacy_art });
      }

      for (const p of chosen) {
        const ex = existingSnaps.get(p.spotifyId);
        if (opts.skipUnchangedPlaylists && p.snapshotId && ex && ex.snapshotId === p.snapshotId && !ex.hasLegacyArt) {
          skippedUnchanged++;
          continue;
        }
        const tracks = await fetchPlaylistItems(ownerKey, userId, p.spotifyId);
        snap.playlists.push({
          spotifyId: p.spotifyId,
          name: p.name,
          description: p.description,
          coverUrl: p.coverUrl,
          snapshotId: p.snapshotId,
          ownerName: p.ownerName,
          tracks,
        });
      }
    }

    return { snapshot: dedupeSnapshot(snap), skippedUnchanged };
  };

  return {
    getAppConfig,
    getAccount,
    disconnectAccount,
    startAuth,
    pollAuth,
    completeAuthCallback,
    fetchOverview,
    fetchSnapshot,
    fetchPlaylistItems,
    fetchPlaylistsMeta,
  };
}

// ---------- 3. Multi-Stage Local + ISRC/Barcode + MusicBrainz Matching & Import Engine ----------

type LocalTrackEntry = {
  fileId: string;
  workId: string;
  unitId: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  mbid: string | null;
  albumMbid: string | null;
  durationMs: number | null;
  coverUrl: string | null;
};

type LocalAlbumEntry = {
  workId: string;
  title: string;
  artistName: string;
  mbid: string | null;
  coverUrl: string | null;
};

type LocalArtistEntry = {
  workId: string;
  name: string;
  mbid: string | null;
  coverUrl: string | null;
};

type ResolvedTrack = {
  track: SpotifyTrack;
  fileId: string | null;
  workId: string | null;
  unitId: string | null;
  mbid: string | null;
  albumMbid: string | null;
  coverUrl: string | null;
  matchedBy: 'local' | 'mb_isrc' | 'mb_search' | 'none';
};

type ResolvedAlbum = {
  album: SpotifyAlbum;
  workId: string | null;
  mbid: string | null;
  coverUrl: string | null;
  matchedBy: 'local' | 'mb_barcode' | 'mb_search' | 'none';
};

type ResolvedArtist = {
  artist: SpotifyArtist;
  workId: string | null;
  mbid: string | null;
  coverUrl: string | null;
  matchedBy: 'local' | 'mb_search' | 'none';
};

function pickPrimaryRelease(releases?: MbRecording['releases']) {
  if (!releases?.length) return undefined;
  const studio = releases.find((r) => r.releaseGroupMbid && (r.primaryType === 'Album' || r.primaryType === 'EP') && !r.secondaryTypes.length);
  return studio ?? releases.find((r) => r.releaseGroupMbid) ?? releases[0];
}

async function loadLocalLibraryIndex(db: pg.Pool) {
  const [tracksRes, albumsRes, artistsRes, spotifyIdsRes] = await Promise.all([
    db.query<{
      file_id: string;
      work_id: string;
      unit_id: string | null;
      title: string;
      artist_name: string;
      album_title: string | null;
      mbid: string | null;
      album_mbid: string | null;
      duration_ms: number | null;
      cover_url: string | null;
    }>(
      `select f.id as file_id, w.id as work_id, u.id as unit_id,
              coalesce(u.title, case when w.kind = 'track' then w.title end, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
              coalesce(nullif(w.metadata->>'artistName', ''), '') as artist_name,
              case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end as album_title,
              coalesce(u.metadata->>'recordingMbid', te.value) as mbid,
              case when w.kind = 'album' then ae.value else w.metadata->>'albumMbid' end as album_mbid,
              coalesce((u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as duration_ms,
              coalesce(nullif(w.metadata->>'poster_path', ''), case when (case when w.kind = 'album' then ae.value else w.metadata->>'albumMbid' end) is not null then 'https://coverartarchive.org/release-group/' || (case when w.kind = 'album' then ae.value else w.metadata->>'albumMbid' end) || '/front-500' end) as cover_url
         from file f
         join work w on w.id = f.work_id and w.status = 'active' and w.added_at is not null and w.kind in ('album', 'track')
         left join unit u on u.id = f.unit_ids[1]
         left join external_id te on te.work_id = w.id and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
         left join external_id ae on ae.work_id = w.id and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
        where ${streamableAudioSql('f')}`,
    ),
    db.query<{ work_id: string; title: string; artist_name: string; mbid: string | null; cover_url: string | null }>(
      `select w.id as work_id, w.title,
              coalesce(nullif(w.metadata->>'artistName', ''), '') as artist_name,
              ae.value as mbid,
              coalesce(nullif(w.metadata->>'poster_path', ''), case when ae.value is not null then 'https://coverartarchive.org/release-group/' || ae.value || '/front-500' end) as cover_url
         from work w
         left join external_id ae on ae.work_id = w.id and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
        where w.kind = 'album' and w.status = 'active' and w.added_at is not null`,
    ),
    db.query<{ work_id: string; name: string; mbid: string | null; cover_url: string | null }>(
      `select w.id as work_id, w.title as name,
              ae.value as mbid,
              nullif(w.metadata->>'poster_path', '') as cover_url
         from work w
         left join external_id ae on ae.work_id = w.id and ae.provider = 'musicbrainz' and ae.namespace = 'artist' and ae.status = 'current'
        where w.kind = 'artist' and w.status = 'active' and w.added_at is not null`,
    ),
    db.query<{ namespace: string; value: string; work_id: string | null; unit_id: string | null }>(
      `select namespace, value, work_id, unit_id
         from external_id
        where provider = 'spotify' and status = 'current'`,
    ),
  ]);

  const tracksByKey = new Map<string, LocalTrackEntry[]>();
  const tracksByMbid = new Map<string, LocalTrackEntry>();
  const tracksByWorkId = new Map<string, LocalTrackEntry>();
  const tracksByUnitId = new Map<string, LocalTrackEntry>();

  for (const r of tracksRes.rows) {
    const entry: LocalTrackEntry = {
      fileId: r.file_id,
      workId: r.work_id,
      unitId: r.unit_id,
      title: r.title,
      artistName: r.artist_name,
      albumTitle: r.album_title,
      mbid: r.mbid,
      albumMbid: r.album_mbid,
      durationMs: r.duration_ms,
      coverUrl: r.cover_url,
    };
    const normTitle = normalizeMusicText(r.title);
    const normArtist = normalizeMusicText(primaryArtist(r.artist_name));
    if (normTitle && normArtist) {
      const k = `${normArtist}|${normTitle}`;
      const list = tracksByKey.get(k) ?? [];
      list.push(entry);
      tracksByKey.set(k, list);
    }
    if (r.mbid) tracksByMbid.set(r.mbid.toLowerCase(), entry);
    if (!tracksByWorkId.has(r.work_id)) tracksByWorkId.set(r.work_id, entry);
    if (r.unit_id) tracksByUnitId.set(r.unit_id, entry);
  }

  const albumsByKey = new Map<string, LocalAlbumEntry>();
  const albumsByMbid = new Map<string, LocalAlbumEntry>();
  const albumsByWorkId = new Map<string, LocalAlbumEntry>();
  for (const r of albumsRes.rows) {
    const entry: LocalAlbumEntry = { workId: r.work_id, title: r.title, artistName: r.artist_name, mbid: r.mbid, coverUrl: r.cover_url };
    const k = `${normalizeMusicText(primaryArtist(r.artist_name))}|${normalizeMusicText(r.title)}`;
    if (k !== '|') albumsByKey.set(k, entry);
    if (r.mbid) albumsByMbid.set(r.mbid.toLowerCase(), entry);
    albumsByWorkId.set(r.work_id, entry);
  }

  const artistsByKey = new Map<string, LocalArtistEntry>();
  const artistsByMbid = new Map<string, LocalArtistEntry>();
  const artistsByWorkId = new Map<string, LocalArtistEntry>();
  for (const r of artistsRes.rows) {
    const entry: LocalArtistEntry = { workId: r.work_id, name: r.name, mbid: r.mbid, coverUrl: r.cover_url };
    const k = normalizeMusicText(r.name);
    if (k) artistsByKey.set(k, entry);
    if (r.mbid) artistsByMbid.set(r.mbid.toLowerCase(), entry);
    artistsByWorkId.set(r.work_id, entry);
  }

  const spotifyTrackMap = new Map<string, LocalTrackEntry>();
  const spotifyAlbumMap = new Map<string, LocalAlbumEntry>();
  const spotifyArtistMap = new Map<string, LocalArtistEntry>();
  for (const r of spotifyIdsRes.rows) {
    if (r.namespace === 'track') {
      const hit = (r.unit_id ? tracksByUnitId.get(r.unit_id) : undefined) ?? (r.work_id ? tracksByWorkId.get(r.work_id) : undefined);
      if (hit) spotifyTrackMap.set(r.value, hit);
    } else if (r.namespace === 'album' && r.work_id) {
      const hit = albumsByWorkId.get(r.work_id);
      if (hit) spotifyAlbumMap.set(r.value, hit);
    } else if (r.namespace === 'artist' && r.work_id) {
      const hit = artistsByWorkId.get(r.work_id);
      if (hit) spotifyArtistMap.set(r.value, hit);
    }
  }

  const matchLocalTrack = (t: SpotifyTrack): LocalTrackEntry | null => {
    if (t.spotifyId && spotifyTrackMap.has(t.spotifyId)) return spotifyTrackMap.get(t.spotifyId)!;
    const normTitle = normalizeMusicText(t.title);
    const normArtist = normalizeMusicText(primaryArtist(t.artistName));
    if (!normTitle || !normArtist) return null;
    const candidates = tracksByKey.get(`${normArtist}|${normTitle}`);
    if (!candidates?.length) return null;
    if (candidates.length === 1) return candidates[0]!;
    // Prefer matching album title, then closest duration.
    const normAlbum = normalizeMusicText(t.albumTitle);
    if (normAlbum) {
      const sameAlb = candidates.find((c) => normalizeMusicText(c.albumTitle) === normAlbum);
      if (sameAlb) return sameAlb;
    }
    if (t.durationMs) {
      const close = candidates.find((c) => c.durationMs && Math.abs(c.durationMs - t.durationMs!) <= 6000);
      if (close) return close;
    }
    return candidates[0]!;
  };

  const matchLocalAlbum = (a: SpotifyAlbum): LocalAlbumEntry | null => {
    if (a.spotifyId && spotifyAlbumMap.has(a.spotifyId)) return spotifyAlbumMap.get(a.spotifyId)!;
    const k = `${normalizeMusicText(primaryArtist(a.artistName))}|${normalizeMusicText(a.title)}`;
    return albumsByKey.get(k) ?? null;
  };

  const matchLocalArtist = (a: SpotifyArtist): LocalArtistEntry | null => {
    if (a.spotifyId && spotifyArtistMap.has(a.spotifyId)) return spotifyArtistMap.get(a.spotifyId)!;
    const k = normalizeMusicText(a.name);
    return artistsByKey.get(k) ?? null;
  };

  return {
    matchLocalTrack,
    matchLocalAlbum,
    matchLocalArtist,
    tracksByMbid,
    albumsByMbid,
    artistsByMbid,
  };
}

function emptyStats(): SpotifyImportStats {
  return {
    likedTotal: 0,
    likedMatchedLocal: 0,
    likedMatchedMb: 0,
    albumsTotal: 0,
    albumsMatchedLocal: 0,
    albumsMatchedMb: 0,
    artistsTotal: 0,
    artistsMatchedLocal: 0,
    artistsMatchedMb: 0,
    playlistsTotal: 0,
    playlistsImported: 0,
    playlistsSkippedUnchanged: 0,
    playlistTracksTotal: 0,
    playlistTracksMatchedLocal: 0,
    playlistTracksMatchedMb: 0,
    historyImported: 0,
    wantlistAdded: 0,
    acquiredQueued: 0,
    acquiredRequested: 0,
    acquiredSkipped: 0,
    mbLookupsPerformed: 0,
    unmatchedCount: 0,
    stage: 'queued',
  };
}

function trackTargetId(r: ResolvedTrack): string {
  if (r.fileId) return `file:${r.fileId}`;
  if (r.mbid) return `mbid:${r.mbid.toLowerCase()}`;
  if (r.track.spotifyId) return `spotify:track:${r.track.spotifyId}`;
  return `spotify:track:${sha256Hex(`${normalizeMusicText(r.track.artistName)}|${normalizeMusicText(r.track.title)}`).slice(0, 20)}`;
}

function albumTargetId(r: ResolvedAlbum): string {
  if (r.mbid) return `mbid:${r.mbid.toLowerCase()}`;
  if (r.workId) return `work:${r.workId}`;
  if (r.album.spotifyId) return `spotify:album:${r.album.spotifyId}`;
  return `spotify:album:${sha256Hex(`${normalizeMusicText(r.album.artistName)}|${normalizeMusicText(r.album.title)}`).slice(0, 20)}`;
}

function artistTargetId(r: ResolvedArtist): string {
  if (r.mbid) return `mbid:${r.mbid.toLowerCase()}`;
  if (r.workId) return `work:${r.workId}`;
  if (r.artist.spotifyId) return `spotify:artist:${r.artist.spotifyId}`;
  return `spotify:artist:${sha256Hex(normalizeMusicText(r.artist.name)).slice(0, 20)}`;
}

/** Runs one queued Spotify import job (supports bounded worker MB batches and retry-safe state). */
export async function runSpotifyImportJob(
  db: pg.Pool,
  importId: string,
  opts: { fetch?: Fetch; musicFetch?: Fetch; agg?: Aggregator; workerBatchLimit?: number; willRetry?: boolean } = {},
): Promise<SpotifyImportStats> {
  const { rows: [job] } = await db.query<{
    id: string;
    owner_key: string;
    user_id: string | null;
    source: 'oauth' | 'file';
    policy: SpotifyImportPolicy;
    options: SpotifyImportOptions;
    payload: Partial<SpotifySnapshot> & { _fetched?: boolean; _skippedUnchanged?: number };
  }>(
    `select id, owner_key, user_id, source, policy, options, payload
       from music_spotify_import
      where id = $1`,
    [importId],
  );
  if (!job) throw new Error(`Spotify import ${importId} not found`);

  const stats = emptyStats();
  const unmatched: SpotifyUnmatchedItem[] = [];
  const pushUnmatched = (item: SpotifyUnmatchedItem) => {
    stats.unmatchedCount++;
    if (unmatched.length < MAX_UNMATCHED_STORED) unmatched.push(item);
  };

  const persistProgress = async (status: 'queued' | 'running' | 'done' | 'error' = 'running', errorMsg?: string) => {
    await db.query(
      `update music_spotify_import
          set status = $2,
              stats = $3::jsonb,
              unmatched = $4::jsonb,
              error = $5,
              payload = case when $2 = 'done' then '{}'::jsonb else payload end,
              updated_at = now(),
              completed_at = case when $2 in ('done', 'error') then now() when $2 in ('queued', 'running') then null else completed_at end
        where id = $1`,
      [importId, status, JSON.stringify(stats), JSON.stringify(unmatched), errorMsg ?? null],
    );
    publish('activity', { kind: 'spotify-import', importId, status, stats });
  };

  const user = job.user_id
    ? (await db.query<User>(
      `select id, username, email, roles, avatar, rating_cap as "ratingCap", quota from app_user where id = $1`,
      [job.user_id],
    )).rows[0]
    : undefined;

  try {
    const impOpts: SpotifyImportOptions = job.options ?? {};
    let snapshot: SpotifySnapshot;

    if (job.source === 'oauth' && !job.payload?._fetched) {
      stats.stage = 'fetching';
      await persistProgress('running');
      const sp = spotifyClient(db, opts.agg, opts.fetch ?? fetch);
      const fetched = await sp.fetchSnapshot(job.owner_key, job.user_id, impOpts);
      snapshot = fetched.snapshot;
      stats.playlistsSkippedUnchanged = fetched.skippedUnchanged;
      // Persist fetched snapshot during worker execution so multi-batch continuations don't re-fetch Spotify.
      if (opts.workerBatchLimit) {
        await db.query(
          `update music_spotify_import set payload = $2::jsonb, updated_at = now() where id = $1`,
          [importId, JSON.stringify({ ...snapshot, _fetched: true, _skippedUnchanged: fetched.skippedUnchanged })],
        );
      }
    } else {
      snapshot = {
        likedTracks: Array.isArray(job.payload?.likedTracks) ? job.payload.likedTracks : [],
        savedAlbums: Array.isArray(job.payload?.savedAlbums) ? job.payload.savedAlbums : [],
        followedArtists: Array.isArray(job.payload?.followedArtists) ? job.payload.followedArtists : [],
        playlists: Array.isArray(job.payload?.playlists) ? job.payload.playlists : [],
        streamingHistory: Array.isArray(job.payload?.streamingHistory) ? job.payload.streamingHistory : [],
      };
      if (typeof job.payload?._skippedUnchanged === 'number') {
        stats.playlistsSkippedUnchanged = job.payload._skippedUnchanged;
      }
      if (job.source === 'file') {
        if (impOpts.importLiked === false) snapshot.likedTracks = [];
        if (impOpts.importAlbums === false) snapshot.savedAlbums = [];
        if (impOpts.importArtists === false) snapshot.followedArtists = [];
        if (impOpts.importPlaylists === false) {
          snapshot.playlists = [];
        } else if (impOpts.selectedPlaylistIds !== undefined) {
          const allow = new Set(impOpts.selectedPlaylistIds);
          snapshot.playlists = snapshot.playlists.filter((p) => Boolean(p.spotifyId && allow.has(p.spotifyId)));
        } else if (impOpts.selectedPlaylistNames !== undefined) {
          const allow = new Set(impOpts.selectedPlaylistNames.map((n) => n.toLowerCase()));
          snapshot.playlists = snapshot.playlists.filter((p) => allow.has(p.name.toLowerCase()));
        }
        if (impOpts.importHistory === false) snapshot.streamingHistory = [];
      }
    }

    stats.likedTotal = snapshot.likedTracks.length;
    stats.albumsTotal = snapshot.savedAlbums.length;
    stats.artistsTotal = snapshot.followedArtists.length;
    stats.playlistsTotal = snapshot.playlists.length;
    stats.playlistTracksTotal = snapshot.playlists.reduce((n, p) => n + p.tracks.length, 0);

    // Stage 1: Instant local library matching
    stats.stage = 'matching_local';
    await persistProgress('running');
    const localIdx = await loadLocalLibraryIndex(db);

    const resolveTrackLocal = (t: SpotifyTrack): ResolvedTrack => {
      const hit = localIdx.matchLocalTrack(t);
      if (hit) {
        return {
          track: t,
          fileId: hit.fileId,
          workId: hit.workId,
          unitId: hit.unitId,
          mbid: hit.mbid,
          albumMbid: hit.albumMbid,
          // Never persist Spotify CDN artwork detached from Spotify attribution; use local or MusicBrainz Cover Art Archive artwork only.
          coverUrl: nonSpotifyCoverUrl(hit.coverUrl),
          matchedBy: 'local',
        };
      }
      return {
        track: t,
        fileId: null,
        workId: null,
        unitId: null,
        mbid: null,
        albumMbid: null,
        coverUrl: null,
        matchedBy: 'none',
      };
    };

    const resolvedLiked: ResolvedTrack[] = snapshot.likedTracks.map(resolveTrackLocal);
    stats.likedMatchedLocal = resolvedLiked.filter((r) => r.matchedBy === 'local').length;

    const resolvedAlbums: ResolvedAlbum[] = snapshot.savedAlbums.map((a) => {
      const hit = localIdx.matchLocalAlbum(a);
      if (hit) {
        return { album: a, workId: hit.workId, mbid: hit.mbid, coverUrl: nonSpotifyCoverUrl(hit.coverUrl), matchedBy: 'local' };
      }
      return { album: a, workId: null, mbid: null, coverUrl: null, matchedBy: 'none' };
    });
    stats.albumsMatchedLocal = resolvedAlbums.filter((r) => r.matchedBy === 'local').length;

    const resolvedArtists: ResolvedArtist[] = snapshot.followedArtists.map((a) => {
      const hit = localIdx.matchLocalArtist(a);
      if (hit) {
        return { artist: a, workId: hit.workId, mbid: hit.mbid, coverUrl: nonSpotifyCoverUrl(hit.coverUrl), matchedBy: 'local' };
      }
      return { artist: a, workId: null, mbid: null, coverUrl: null, matchedBy: 'none' };
    });
    stats.artistsMatchedLocal = resolvedArtists.filter((r) => r.matchedBy === 'local').length;

    const resolvedPlaylists = snapshot.playlists.map((p) => ({
      playlist: p,
      tracks: p.tracks.map(resolveTrackLocal),
    }));
    stats.playlistTracksMatchedLocal = resolvedPlaylists.reduce(
      (n, p) => n + p.tracks.filter((t) => t.matchedBy === 'local').length,
      0,
    );

    // Stage 2: External MBID Enrichment (ISRC -> Barcode -> MusicBrainz search), deduplicated & cached.
    let needsContinuation = false;
    if (impOpts.resolveMusicBrainz !== false) {
      stats.stage = 'enriching_mb';
      await persistProgress('running');
      const mb = musicBrainz(opts.musicFetch ?? opts.fetch ?? fetch);
      const maxLookups = Math.max(0, Math.min(2000, impOpts.maxMbLookups ?? 250));
      let networkCallsThisTick = 0;
      const batchCap = opts.workerBatchLimit ?? Infinity;

      const trackCache = new Map<string, { mbid: string | null; albumMbid: string | null; coverUrl: string | null; by: 'mb_isrc' | 'mb_search' | 'none' }>();

      const resolveTrackMb = async (r: ResolvedTrack) => {
        if (r.fileId || r.mbid) return;
        const key = r.track.isrc
          ? `isrc:${r.track.isrc}`
          : `q:${normalizeMusicText(primaryArtist(r.track.artistName))}|${normalizeMusicText(r.track.title)}`;
        const cached = trackCache.get(key);
        if (cached) {
          r.mbid = cached.mbid;
          r.albumMbid = cached.albumMbid;
          r.coverUrl = r.coverUrl ?? cached.coverUrl;
          r.matchedBy = cached.by;
          if (r.mbid) {
            const localByMbid = localIdx.tracksByMbid.get(r.mbid.toLowerCase());
            if (localByMbid) {
              r.fileId = localByMbid.fileId;
              r.workId = localByMbid.workId;
              r.unitId = localByMbid.unitId;
              r.matchedBy = 'local';
            }
          }
          return;
        }
        if (stats.mbLookupsPerformed >= maxLookups) return;
        if (networkCallsThisTick >= batchCap) { needsContinuation = true; return; }

        let best: MbRecording | undefined;
        let by: 'mb_isrc' | 'mb_search' | 'none' = 'none';

        if (r.track.isrc) {
          stats.mbLookupsPerformed++;
          const hits = await cachedJson(db, `/spotify/isrc/${r.track.isrc}`, {}, async () => {
            networkCallsThisTick++;
            return mb.lookupByIsrc(r.track.isrc!);
          }, 'musicbrainz').catch(() => []);
          best = hits[0];
          if (best) by = 'mb_isrc';
        }
        if (!best && stats.mbLookupsPerformed < maxLookups) {
          if (networkCallsThisTick >= batchCap) { needsContinuation = true; return; }
          stats.mbLookupsPerformed++;
          const artist = primaryArtist(r.track.artistName).replace(/"/g, '').trim();
          const title = r.track.title.replace(/"/g, '').trim();
          const q = artist ? `recording:"${title}" AND artist:"${artist}"` : title;
          const hits = await cachedJson(db, `/spotify/rec/${sha256Hex(q).slice(0, 20)}`, {}, async () => {
            networkCallsThisTick++;
            return mb.searchRecordings(q, { limit: 3 });
          }, 'musicbrainz').catch(() => []);
          best = hits[0];
          if (best) by = 'mb_search';
        }

        if (best) {
          let rel = pickPrimaryRelease(best.releases);
          // /ws/2/isrc does not support inc=release-groups; fetch recording detail within budget if releaseGroupMbid is absent.
          if (!rel?.releaseGroupMbid && stats.mbLookupsPerformed < maxLookups && networkCallsThisTick < batchCap) {
            stats.mbLookupsPerformed++;
            const fullRec = await cachedJson(db, `/spotify/rec-rg/${best.mbid.toLowerCase()}`, {}, async () => {
              networkCallsThisTick++;
              return mb.recording(best!.mbid, { inc: ['artist-credits', 'releases', 'release-groups'] });
            }, 'musicbrainz').catch(() => null);
            if (fullRec?.releases?.length) rel = pickPrimaryRelease(fullRec.releases) ?? rel;
          }
          const albumMbid = rel?.releaseGroupMbid ?? null;
          const coverUrl = albumMbid ? COVER(albumMbid) : null;
          trackCache.set(key, { mbid: best.mbid, albumMbid, coverUrl, by });
          r.mbid = best.mbid;
          r.albumMbid = albumMbid;
          r.coverUrl = r.coverUrl ?? coverUrl;
          r.matchedBy = by;
          const localByMbid = localIdx.tracksByMbid.get(best.mbid.toLowerCase());
          if (localByMbid) {
            r.fileId = localByMbid.fileId;
            r.workId = localByMbid.workId;
            r.unitId = localByMbid.unitId;
            r.matchedBy = 'local';
          }
        } else {
          trackCache.set(key, { mbid: null, albumMbid: null, coverUrl: null, by: 'none' });
        }
      };

      for (const r of resolvedLiked) await resolveTrackMb(r);
      for (const pl of resolvedPlaylists) {
        for (const r of pl.tracks) await resolveTrackMb(r);
      }

      for (const r of resolvedAlbums) {
        if (r.workId || r.mbid || stats.mbLookupsPerformed >= maxLookups) continue;
        if (networkCallsThisTick >= batchCap) { needsContinuation = true; break; }
        let hit: MbAlbum | undefined;
        let by: 'mb_barcode' | 'mb_search' | 'none' = 'none';
        if (r.album.upc) {
          stats.mbLookupsPerformed++;
          const hits = await cachedJson(db, `/spotify/upc/${r.album.upc}`, {}, async () => {
            networkCallsThisTick++;
            return mb.lookupByBarcode(r.album.upc!);
          }, 'musicbrainz').catch(() => []);
          hit = hits[0];
          if (hit) by = 'mb_barcode';
        }
        if (!hit && stats.mbLookupsPerformed < maxLookups) {
          if (networkCallsThisTick >= batchCap) { needsContinuation = true; break; }
          stats.mbLookupsPerformed++;
          const q = `releasegroup:"${r.album.title.replace(/"/g, '')}" AND artist:"${primaryArtist(r.album.artistName).replace(/"/g, '')}"`;
          const hits = await cachedJson(db, `/spotify/rg/${sha256Hex(q).slice(0, 20)}`, {}, async () => {
            networkCallsThisTick++;
            return mb.searchReleaseGroups(q, { limit: 3 });
          }, 'musicbrainz').catch(() => []);
          hit = hits[0];
          if (hit) by = 'mb_search';
        }
        if (hit) {
          r.mbid = hit.mbid;
          r.coverUrl = r.coverUrl ?? COVER(hit.mbid);
          r.matchedBy = by;
          const localByMbid = localIdx.albumsByMbid.get(hit.mbid.toLowerCase());
          if (localByMbid) {
            r.workId = localByMbid.workId;
            r.matchedBy = 'local';
          }
        }
      }

      for (const r of resolvedArtists) {
        if (r.workId || r.mbid || stats.mbLookupsPerformed >= maxLookups) continue;
        if (networkCallsThisTick >= batchCap) { needsContinuation = true; break; }
        stats.mbLookupsPerformed++;
        const q = r.artist.name.trim();
        const hits = await cachedJson(db, `/spotify/artist/${sha256Hex(q.toLowerCase()).slice(0, 20)}`, {}, async () => {
          networkCallsThisTick++;
          return mb.searchArtists(q, { limit: 3 });
        }, 'musicbrainz').catch(() => []);
        const exact = hits.find((h) => normalizeMusicText(h.name) === normalizeMusicText(q)) ?? hits[0];
        if (exact) {
          r.mbid = exact.mbid;
          r.matchedBy = 'mb_search';
          const localByMbid = localIdx.artistsByMbid.get(exact.mbid.toLowerCase());
          if (localByMbid) {
            r.workId = localByMbid.workId;
            r.matchedBy = 'local';
          }
        }
      }

      // Recount post-enrichment match stats
      stats.likedMatchedLocal = resolvedLiked.filter((r) => r.matchedBy === 'local').length;
      stats.likedMatchedMb = resolvedLiked.filter((r) => r.matchedBy === 'mb_isrc' || r.matchedBy === 'mb_search').length;
      stats.albumsMatchedLocal = resolvedAlbums.filter((r) => r.matchedBy === 'local').length;
      stats.albumsMatchedMb = resolvedAlbums.filter((r) => r.matchedBy === 'mb_barcode' || r.matchedBy === 'mb_search').length;
      stats.artistsMatchedLocal = resolvedArtists.filter((r) => r.matchedBy === 'local').length;
      stats.artistsMatchedMb = resolvedArtists.filter((r) => r.matchedBy === 'mb_search').length;
      stats.playlistTracksMatchedLocal = resolvedPlaylists.reduce((n, p) => n + p.tracks.filter((t) => t.matchedBy === 'local').length, 0);
      stats.playlistTracksMatchedMb = resolvedPlaylists.reduce((n, p) => n + p.tracks.filter((t) => t.matchedBy === 'mb_isrc' || t.matchedBy === 'mb_search').length, 0);

      // Yield back to the priority queue between MusicBrainz batches so urgent download jobs never wait on bulk imports.
      if (needsContinuation) {
        await persistProgress('running');
        await enqueue(db, 'spotify-import', { importId }, { dedupeKey: `spotify-import:${importId}:cont`, priority: -14 });
        return stats;
      }
    }

    // Stage 3: Idempotent Materialization into music_like, music_playlist, music_playlist_track, external_id, play_event
    stats.stage = 'materializing';
    await persistProgress('running');

    // 3a. Liked Songs -> music_like (kind = 'track'), reconciling prior unowned rows to preserve rating & created_at.
    for (const r of resolvedLiked) {
      const preferredTarget = trackTargetId(r);
      const altTargets = [
        r.mbid ? `mbid:${r.mbid.toLowerCase()}` : null,
        r.track.spotifyId ? `spotify:track:${r.track.spotifyId}` : null,
        `spotify:track:${sha256Hex(`${normalizeMusicText(r.track.artistName)}|${normalizeMusicText(r.track.title)}`).slice(0, 20)}`,
      ].filter((x): x is string => Boolean(x && x !== preferredTarget));

      const { rows: [existingLike] } = await db.query<{ target_id: string }>(
        `select target_id
           from music_like
          where owner_key = $1
            and kind = 'track'
            and (
              target_id = $2
              or target_id = any($3::text[])
              or ($4::uuid is not null and file_id = $4::uuid)
              or ($5::text is not null and lower(mbid) = lower($5::text))
            )
          order by (target_id = $2) desc, created_at asc
          limit 1`,
        [job.owner_key, preferredTarget, altTargets, r.fileId, r.mbid],
      );
      const targetId = existingLike?.target_id ?? preferredTarget;

      await db.query(
        `insert into music_like (
           owner_key, user_id, kind, target_id, title, artist_name, album_title,
           cover_url, file_id, work_id, mbid, album_mbid, duration_ms, spotify_id, explicit
         ) values ($1, $2, 'track', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         on conflict (owner_key, kind, target_id) do update set
           title = excluded.title,
           artist_name = coalesce(excluded.artist_name, music_like.artist_name),
           album_title = coalesce(excluded.album_title, music_like.album_title),
           cover_url = case when music_like.cover_url ~* $15 then excluded.cover_url else coalesce(excluded.cover_url, music_like.cover_url) end,
           file_id = coalesce(excluded.file_id, music_like.file_id),
           work_id = coalesce(excluded.work_id, music_like.work_id),
           mbid = coalesce(excluded.mbid, music_like.mbid),
           album_mbid = coalesce(excluded.album_mbid, music_like.album_mbid),
           duration_ms = coalesce(excluded.duration_ms, music_like.duration_ms),
           spotify_id = coalesce(excluded.spotify_id, music_like.spotify_id),
           explicit = (music_like.explicit or excluded.explicit)`,
        [
          job.owner_key,
          job.user_id,
          targetId,
          r.track.title.slice(0, 300),
          r.track.artistName.slice(0, 300),
          r.track.albumTitle?.slice(0, 300) ?? null,
          r.coverUrl,
          r.fileId,
          r.workId,
          r.mbid,
          r.albumMbid,
          r.track.durationMs ?? null,
          r.track.spotifyId ?? null,
          Boolean(r.track.explicit),
          SPOTIFY_CDN_HOST_SQL_RE,
        ],
      );
      if (r.matchedBy === 'none') {
        pushUnmatched({
          kind: 'track',
          source: 'Liked Songs',
          title: r.track.title,
          artistName: r.track.artistName,
          albumTitle: r.track.albumTitle,
          isrc: r.track.isrc,
          spotifyId: r.track.spotifyId ?? null,
          explicit: r.track.explicit || undefined,
          reason: 'No local or MusicBrainz match',
        });
      }
    }

    // 3b. Saved Albums -> music_like (kind = 'album')
    for (const r of resolvedAlbums) {
      const preferredTarget = albumTargetId(r);
      const altTargets = [
        r.workId ? `work:${r.workId}` : null,
        r.album.spotifyId ? `spotify:album:${r.album.spotifyId}` : null,
        `spotify:album:${sha256Hex(`${normalizeMusicText(r.album.artistName)}|${normalizeMusicText(r.album.title)}`).slice(0, 20)}`,
      ].filter((x): x is string => Boolean(x && x !== preferredTarget));
      const { rows: [existingAlb] } = await db.query<{ target_id: string }>(
        `select target_id from music_like
          where owner_key = $1 and kind = 'album'
            and (target_id = $2 or target_id = any($3::text[]) or ($4::text is not null and lower(mbid) = lower($4::text)))
          order by (target_id = $2) desc, created_at asc limit 1`,
        [job.owner_key, preferredTarget, altTargets, r.mbid],
      );
      const targetId = existingAlb?.target_id ?? preferredTarget;
      await db.query(
        `insert into music_like (
           owner_key, user_id, kind, target_id, title, artist_name, cover_url, work_id, mbid, album_mbid, spotify_id
         ) values ($1, $2, 'album', $3, $4, $5, $6, $7, $8, $9, $10)
         on conflict (owner_key, kind, target_id) do update set
           title = excluded.title,
           artist_name = coalesce(excluded.artist_name, music_like.artist_name),
           cover_url = case when music_like.cover_url ~* $11 then excluded.cover_url else coalesce(excluded.cover_url, music_like.cover_url) end,
           work_id = coalesce(excluded.work_id, music_like.work_id),
           mbid = coalesce(excluded.mbid, music_like.mbid),
           album_mbid = coalesce(excluded.album_mbid, music_like.album_mbid),
           spotify_id = coalesce(excluded.spotify_id, music_like.spotify_id)`,
        [
          job.owner_key,
          job.user_id,
          targetId,
          r.album.title.slice(0, 300),
          r.album.artistName.slice(0, 300),
          r.coverUrl,
          r.workId,
          r.mbid,
          r.mbid,
          r.album.spotifyId ?? null,
          SPOTIFY_CDN_HOST_SQL_RE,
        ],
      );
      if (r.matchedBy === 'none') {
        pushUnmatched({ kind: 'album', source: 'Saved Albums', title: r.album.title, artistName: r.album.artistName, spotifyId: r.album.spotifyId ?? null, reason: 'No local or MusicBrainz match' });
      }
    }

    // 3c. Followed Artists -> music_like (kind = 'artist')
    for (const r of resolvedArtists) {
      const preferredTarget = artistTargetId(r);
      const altTargets = [
        r.workId ? `work:${r.workId}` : null,
        r.artist.spotifyId ? `spotify:artist:${r.artist.spotifyId}` : null,
        `spotify:artist:${sha256Hex(normalizeMusicText(r.artist.name)).slice(0, 20)}`,
      ].filter((x): x is string => Boolean(x && x !== preferredTarget));
      const { rows: [existingArt] } = await db.query<{ target_id: string }>(
        `select target_id from music_like
          where owner_key = $1 and kind = 'artist'
            and (target_id = $2 or target_id = any($3::text[]) or ($4::text is not null and lower(mbid) = lower($4::text)))
          order by (target_id = $2) desc, created_at asc limit 1`,
        [job.owner_key, preferredTarget, altTargets, r.mbid],
      );
      const targetId = existingArt?.target_id ?? preferredTarget;
      await db.query(
        `insert into music_like (
           owner_key, user_id, kind, target_id, title, cover_url, work_id, mbid, spotify_id
         ) values ($1, $2, 'artist', $3, $4, $5, $6, $7, $8)
         on conflict (owner_key, kind, target_id) do update set
           title = excluded.title,
           cover_url = case when music_like.cover_url ~* $9 then excluded.cover_url else coalesce(excluded.cover_url, music_like.cover_url) end,
           work_id = coalesce(excluded.work_id, music_like.work_id),
           mbid = coalesce(excluded.mbid, music_like.mbid),
           spotify_id = coalesce(excluded.spotify_id, music_like.spotify_id)`,
        [job.owner_key, job.user_id, targetId, r.artist.name.slice(0, 300), r.coverUrl, r.workId, r.mbid, r.artist.spotifyId ?? null, SPOTIFY_CDN_HOST_SQL_RE],
      );
      if (r.matchedBy === 'none') {
        pushUnmatched({ kind: 'artist', source: 'Followed Artists', title: r.artist.name, spotifyId: r.artist.spotifyId ?? null, reason: 'No local or MusicBrainz match' });
      }
    }

    // 3d. Playlists -> transactional music_playlist + music_playlist_track upsert (private by default on new imports)
    for (const { playlist: p, tracks } of resolvedPlaylists) {
      const extId = p.spotifyId || `import:${sha256Hex(p.name.toLowerCase()).slice(0, 16)}`;
      const { rows: [existing] } = await db.query<{ id: string; external_snapshot_id: string | null; has_legacy_art: boolean }>(
        `select p.id, p.external_snapshot_id,
                (coalesce(p.cover_url ~* $3, false)
                 or exists (select 1 from music_playlist_track t where t.playlist_id = p.id and t.cover_url ~* $3)) as has_legacy_art
           from music_playlist p
          where coalesce(p.owner_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($1::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
            and p.external_source = 'spotify'
            and p.external_id = $2`,
        [job.user_id, extId, SPOTIFY_CDN_HOST_SQL_RE],
      );
      if (existing && impOpts.skipUnchangedPlaylists && p.snapshotId && existing.external_snapshot_id === p.snapshotId && !existing.has_legacy_art) {
        stats.playlistsSkippedUnchanged++;
        continue;
      }

      // Use only local library or MusicBrainz Cover Art Archive artwork for persisted playlists; never persist Spotify CDN cover URLs.
      const coverUrl = tracks.find((t) => t.coverUrl)?.coverUrl ?? null;
      const plClient = await db.connect();
      try {
        await plClient.query('begin');
        let playlistId: string;
        if (existing) {
          playlistId = existing.id;
          await plClient.query(
            `update music_playlist
                set title = $2,
                    description = coalesce($3, description),
                    cover_url = case when cover_url ~* $6 then $4 else coalesce(cover_url, $4) end,
                    external_snapshot_id = $5,
                    last_synced_at = now(),
                    updated_at = now()
              where id = $1`,
            [playlistId, p.name.slice(0, 120), p.description?.slice(0, 500) ?? null, coverUrl, p.snapshotId ?? null, SPOTIFY_CDN_HOST_SQL_RE],
          );
          await plClient.query(`delete from music_playlist_track where playlist_id = $1`, [playlistId]);
        } else {
          const shareToken = randomBytes(12).toString('base64url');
          const { rows: [created] } = await plClient.query<{ id: string }>(
            `insert into music_playlist (
               owner_id, title, description, collaborative, is_shared, share_token, cover_url,
               folder_name, external_source, external_id, external_snapshot_id, last_synced_at
             ) values ($1, $2, $3, false, false, $4, $5, 'Spotify', 'spotify', $6, $7, now())
             returning id`,
            [job.user_id, p.name.slice(0, 120), p.description?.slice(0, 500) ?? null, shareToken, coverUrl, extId, p.snapshotId ?? null],
          );
          playlistId = created!.id;
        }

        for (let i = 0; i < tracks.length; i++) {
          const t = tracks[i]!;
          await plClient.query(
            `insert into music_playlist_track (
               playlist_id, position, work_id, file_id, mbid, album_mbid,
               title, artist_name, album_title, cover_url, duration_ms, added_by, spotify_id, explicit
             ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
            [
              playlistId,
              i,
              t.workId,
              t.fileId,
              t.mbid,
              t.albumMbid,
              t.track.title.slice(0, 300),
              t.track.artistName.slice(0, 300),
              t.track.albumTitle?.slice(0, 300) ?? null,
              t.coverUrl,
              t.track.durationMs ?? null,
              job.user_id,
              t.track.spotifyId ?? null,
              Boolean(t.track.explicit),
            ],
          );
        }
        await plClient.query('commit');
      } catch (err) {
        await plClient.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        plClient.release();
      }

      for (const t of tracks) {
        if (t.matchedBy === 'none') {
          pushUnmatched({
            kind: 'track',
            source: `Playlist: ${p.name}`,
            title: t.track.title,
            artistName: t.track.artistName,
            albumTitle: t.track.albumTitle,
            isrc: t.track.isrc,
            spotifyId: t.track.spotifyId ?? null,
            explicit: t.track.explicit || undefined,
            reason: 'No local or MusicBrainz match',
          });
        }
      }
      stats.playlistsImported++;
    }

    // 3e. Streaming History -> batched play_event import (full history, idempotent via deterministic session hash)
    if (snapshot.streamingHistory.length > 0 && impOpts.importHistory !== false) {
      const account = job.user_id ? `muse:${job.user_id}` : 'muse:local';
      const accountName = user?.username ?? 'Muse Player';
      const playerJson = JSON.stringify({ title: 'Spotify History Import', product: 'Spotify', imported: true });
      let inserted = 0;
      const CHUNK = 500;
      for (let off = 0; off < snapshot.streamingHistory.length; off += CHUNK) {
        const slice = snapshot.streamingHistory.slice(off, off + CHUNK);
        const sessions: string[] = [];
        const itemKeys: string[] = [];
        const titles: string[] = [];
        const artists: string[] = [];
        const albums: (string | null)[] = [];
        const workIds: (string | null)[] = [];
        const unitIds: (string | null)[] = [];
        const posMs: number[] = [];
        const durMs: number[] = [];
        const ats: string[] = [];

        for (const h of slice) {
          const local = localIdx.matchLocalTrack({
            spotifyId: h.spotifyId,
            title: h.trackName,
            artistName: h.artistName,
            albumTitle: h.albumTitle,
          });
          sessions.push(`spotify:${sha256Hex(`${account}|${h.playedAt}|${h.artistName}|${h.trackName}`).slice(0, 32)}`);
          itemKeys.push(local ? `file:${local.fileId}` : `spotify:${sha256Hex(`${normalizeMusicText(h.artistName)}|${normalizeMusicText(h.trackName)}`).slice(0, 20)}`);
          titles.push(h.trackName.slice(0, 300));
          artists.push(h.artistName.slice(0, 300));
          albums.push((h.albumTitle ?? local?.albumTitle ?? null)?.slice(0, 300) ?? null);
          workIds.push(local?.workId ?? null);
          unitIds.push(local?.unitId ?? null);
          posMs.push(h.msPlayed);
          durMs.push(local?.durationMs ?? h.msPlayed);
          ats.push(h.playedAt);
        }

        const { rowCount } = await db.query(
          `insert into play_event (
             server_id, session, item_key, account, account_name, media_type,
             title, show_title, album_title, work_id, unit_id,
             state, position_ms, duration_ms, watched_ms, decision, player, source, at
           )
           select null, s, ik, $1, $2, 'track',
                  t, ar, al, wid, uid,
                  'stopped', pm, dm, pm, 'direct play', $3::jsonb, 'muse_player', at_ts
             from unnest(
               $4::text[], $5::text[], $6::text[], $7::text[], $8::text[],
               $9::uuid[], $10::uuid[], $11::int[], $12::int[], $13::timestamptz[]
             ) as u(s, ik, t, ar, al, wid, uid, pm, dm, at_ts)
           on conflict (account, session) where source = 'muse_player' do nothing`,
          [account, accountName, playerJson, sessions, itemKeys, titles, artists, albums, workIds, unitIds, posMs, durMs, ats],
        );
        inserted += rowCount ?? 0;
      }
      stats.historyImported = inserted;
      if (inserted > 0) await refreshPlays(db).catch(() => undefined);
    }

    publish('activity', { kind: 'music-playlist' });

    // Stage 4: Policy actions (wantlist or acquire)
    if (job.policy === 'wantlist' || job.policy === 'acquire') {
      stats.stage = 'acquiring';
      await persistProgress('running');

      const missingTracks: ResolvedTrack[] = [];
      const seenTrackMbid = new Set<string>();
      for (const r of [...resolvedLiked, ...resolvedPlaylists.flatMap((p) => p.tracks)]) {
        if (r.fileId) continue;
        const mbKey = (r.mbid ?? r.albumMbid ?? '').toLowerCase();
        if (!mbKey || !UUID_RE.test(mbKey)) continue;
        if (seenTrackMbid.has(mbKey)) continue;
        seenTrackMbid.add(mbKey);
        missingTracks.push(r);
      }

      const missingAlbums: ResolvedAlbum[] = resolvedAlbums.filter((a) => !a.workId && a.mbid && UUID_RE.test(a.mbid));
      const missingArtists: ResolvedArtist[] = impOpts.followArtistsInLibrary
        ? resolvedArtists.filter((a) => !a.workId && a.mbid && UUID_RE.test(a.mbid))
        : [];

      if (job.policy === 'wantlist') {
        if (job.user_id) {
          for (const a of missingAlbums) {
            const { rows: [w] } = await db.query<{ inserted: boolean }>(
              `insert into music_watchlist_item (user_id, kind, mbid, title, artist_name, year, cover_url, source)
               values ($1, 'album', $2, $3, $4, $5, $6, 'spotify')
               on conflict (user_id, kind, mbid) do update set
                 cover_url = case when music_watchlist_item.cover_url ~* $7 then excluded.cover_url else music_watchlist_item.cover_url end
               returning (xmax = 0) as inserted`,
              [job.user_id, a.mbid!, a.album.title.slice(0, 300), a.album.artistName.slice(0, 300), a.album.year ?? null, a.coverUrl, SPOTIFY_CDN_HOST_SQL_RE],
            );
            if (w?.inserted) stats.wantlistAdded++;
          }
          for (const a of missingArtists) {
            const { rows: [w] } = await db.query<{ inserted: boolean }>(
              `insert into music_watchlist_item (user_id, kind, mbid, title, cover_url, source)
               values ($1, 'artist', $2, $3, $4, 'spotify')
               on conflict (user_id, kind, mbid) do update set
                 cover_url = case when music_watchlist_item.cover_url ~* $5 then excluded.cover_url else music_watchlist_item.cover_url end
               returning (xmax = 0) as inserted`,
              [job.user_id, a.mbid!, a.artist.name.slice(0, 300), a.coverUrl, SPOTIFY_CDN_HOST_SQL_RE],
            );
            if (w?.inserted) stats.wantlistAdded++;
          }
          for (const t of missingTracks) {
            const isRec = Boolean(t.mbid && UUID_RE.test(t.mbid));
            const kind = isRec ? 'track' : 'album';
            const mbid = isRec ? t.mbid! : t.albumMbid!;
            const { rows: [w] } = await db.query<{ inserted: boolean }>(
              `insert into music_watchlist_item (user_id, kind, mbid, title, artist_name, cover_url, source)
               values ($1, $2, $3, $4, $5, $6, 'spotify')
               on conflict (user_id, kind, mbid) do update set
                 cover_url = case when music_watchlist_item.cover_url ~* $7 then excluded.cover_url else music_watchlist_item.cover_url end
               returning (xmax = 0) as inserted`,
              [job.user_id, kind, mbid, t.track.title.slice(0, 300), t.track.artistName.slice(0, 300), t.coverUrl, SPOTIFY_CDN_HOST_SQL_RE],
            );
            if (w?.inserted) stats.wantlistAdded++;
          }
        }
      } else if (job.policy === 'acquire') {
        const adminDirect = isAdminUser(user);
        const canReq = adminDirect || (user ? can(user, 'request') : false);
        if (canReq) {
          const mb = musicBrainz(opts.musicFetch ?? opts.fetch ?? fetch);
          const root = adminDirect
            ? (await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`)).rows[0]
            : undefined;
          const maxAcquire = Math.max(1, Math.min(200, impOpts.maxAcquire ?? 50));
          const foldThreshold = Math.max(2, Math.min(20, impOpts.foldAlbumsThreshold ?? 5));

          // Album folding: if >= foldThreshold unowned tracks share an albumMbid, queue the album once instead of loose singles.
          const albumCounts = new Map<string, { albumMbid: string; title: string; artistName: string }>();
          const trackCountsByAlbum = new Map<string, number>();
          for (const t of missingTracks) {
            if (t.albumMbid && UUID_RE.test(t.albumMbid)) {
              const k = t.albumMbid.toLowerCase();
              trackCountsByAlbum.set(k, (trackCountsByAlbum.get(k) ?? 0) + 1);
              if (!albumCounts.has(k)) {
                albumCounts.set(k, {
                  albumMbid: t.albumMbid,
                  title: t.track.albumTitle ?? t.track.title,
                  artistName: t.track.artistName,
                });
              }
            }
          }

          const foldedAlbumMbids = new Set<string>();
          const foldCandidates = new Set<string>();
          const albumsToAcquire: { mbid: string; title: string; artistName: string }[] = [];
          const seenAlb = new Set<string>();
          for (const a of missingAlbums) {
            const k = a.mbid!.toLowerCase();
            if (!seenAlb.has(k)) {
              seenAlb.add(k);
              albumsToAcquire.push({ mbid: a.mbid!.toLowerCase(), title: a.album.title, artistName: a.album.artistName });
            }
          }
          for (const [k, count] of trackCountsByAlbum) {
            if (count >= foldThreshold) {
              foldCandidates.add(k);
              if (!seenAlb.has(k)) {
                seenAlb.add(k);
                const meta = albumCounts.get(k)!;
                albumsToAcquire.push({ mbid: meta.albumMbid.toLowerCase(), title: meta.title, artistName: meta.artistName });
              }
            }
          }

          let budget = maxAcquire;

          for (const a of albumsToAcquire) {
            if (budget <= 0) { stats.acquiredSkipped++; continue; }
            try {
              let albumCovered = false;
              if (adminDirect) {
                await addAlbum(db, mb, a.mbid, root?.id ?? null);
                stats.acquiredQueued++;
                albumCovered = true;
              } else {
                const res = await createMusicRequest(db, opts.musicFetch ?? opts.fetch, user, {
                  type: 'album',
                  mbid: a.mbid,
                  title: a.title,
                  artistName: a.artistName,
                  note: 'Imported from Spotify',
                });
                if (res.code === 409) {
                  stats.acquiredSkipped++;
                  albumCovered = true;
                } else if (res.code < 400) {
                  if ((res.body as { status?: string })?.status === 'approved') stats.acquiredQueued++;
                  else stats.acquiredRequested++;
                  albumCovered = true;
                }
              }
              if (albumCovered && foldCandidates.has(a.mbid)) foldedAlbumMbids.add(a.mbid);
              budget--;
            } catch {
              stats.acquiredSkipped++;
            }
          }

          for (const ar of missingArtists) {
            if (budget <= 0) { stats.acquiredSkipped++; continue; }
            try {
              if (adminDirect) {
                await addArtist(db, mb, ar.mbid!, 'future', root?.id ?? null);
                stats.acquiredQueued++;
              } else {
                const res = await createMusicRequest(db, opts.musicFetch ?? opts.fetch, user, {
                  type: 'artist',
                  mbid: ar.mbid!,
                  title: ar.artist.name,
                  note: 'Imported from Spotify',
                });
                if (res.code === 409) stats.acquiredSkipped++;
                else if (res.code < 400) {
                  if ((res.body as { status?: string })?.status === 'approved') stats.acquiredQueued++;
                  else stats.acquiredRequested++;
                }
              }
              budget--;
            } catch {
              stats.acquiredSkipped++;
            }
          }

          for (const t of missingTracks) {
            if (t.albumMbid && foldedAlbumMbids.has(t.albumMbid.toLowerCase())) continue;
            if (budget <= 0) { stats.acquiredSkipped++; continue; }
            const hasRec = Boolean(t.mbid && UUID_RE.test(t.mbid));
            if (!hasRec) continue;
            try {
              if (adminDirect) {
                await addTrack(db, mb, t.mbid!, root?.id ?? null, {
                  title: t.track.title,
                  artistName: t.track.artistName,
                  albumTitle: t.track.albumTitle,
                  albumMbid: t.albumMbid,
                  lengthMs: t.track.durationMs,
                });
                stats.acquiredQueued++;
              } else {
                const res = await createMusicRequest(db, opts.musicFetch ?? opts.fetch, user, {
                  type: 'track',
                  mbid: t.mbid!,
                  title: t.track.title,
                  artistName: t.track.artistName,
                  albumTitle: t.track.albumTitle ?? undefined,
                  albumMbid: t.albumMbid ?? undefined,
                  note: 'Imported from Spotify',
                });
                if (res.code === 409) stats.acquiredSkipped++;
                else if (res.code < 400) {
                  if ((res.body as { status?: string })?.status === 'approved') stats.acquiredQueued++;
                  else stats.acquiredRequested++;
                }
              }
              budget--;
            } catch {
              stats.acquiredSkipped++;
            }
          }
        }
      }
    }

    stats.stage = 'done';
    await persistProgress('done');
    return stats;
  } catch (err) {
    const msg = (err as Error).message || 'Spotify import failed';
    if (opts.willRetry) {
      stats.stage = 'queued';
      await persistProgress('queued', `Retrying after transient error: ${msg}`);
    } else {
      stats.stage = 'error';
      await persistProgress('error', msg);
    }
    throw err;
  }
}

// ---------- 4. Fastify Routes ----------

export function musicSpotifyRoutes(
  app: FastifyInstance,
  { db, fetch: f, musicFetch, agg }: { db: pg.Pool; fetch?: Fetch; musicFetch?: Fetch; agg?: Aggregator },
) {
  const sp = spotifyClient(db, agg, f ?? fetch);
  const hostOf = (req: FastifyRequest) => (typeof req.headers.host === 'string' ? req.headers.host : null);

  /** Status: OAuth app setup, current user's Spotify connection, and recent import jobs. */
  app.get('/api/music/spotify/status', async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const userId = req.user?.id ?? null;
    const [appCfg, account, importsRes] = await Promise.all([
      sp.getAppConfig(hostOf(req)),
      sp.getAccount(ownerKey, userId),
      db.query<{
        id: string;
        source: string;
        status: string;
        policy: string;
        stats: SpotifyImportStats;
        error: string | null;
        created_at: string;
        completed_at: string | null;
      }>(
        `select id, source, status, policy, stats, error, created_at, completed_at
           from music_spotify_import
          where owner_key = $1
          order by created_at desc
          limit 10`,
        [ownerKey],
      ),
    ]);
    return {
      app: {
        configured: appCfg.configured,
        source: appCfg.source,
        clientId: isAdminUser(req.user) ? appCfg.clientId : null,
        redirectUri: appCfg.redirectUri,
        recommendedRedirectUri: appCfg.recommendedRedirectUri,
      },
      account: account
        ? {
          connected: true,
          spotifyUserId: account.spotifyUserId,
          displayName: account.displayName,
          avatarUrl: account.avatarUrl ?? null,
          spotifyUrl: spotifyOpenUrl('user', account.spotifyUserId),
          expiresAt: account.expiresAt,
        }
        : { connected: false },
      recentImports: importsRes.rows.map((r) => ({
        id: r.id,
        source: r.source,
        status: r.status,
        policy: r.policy,
        stats: r.stats,
        error: r.error,
        createdAt: r.created_at,
        completedAt: r.completed_at,
      })),
    };
  });

  /** Admin: save or clear the BYO Spotify OAuth Client ID (PKCE, no client secret required). */
  app.put<{ Body: { clientId: string; redirectUri?: string | null } }>('/api/music/spotify/config', {
    schema: {
      body: {
        type: 'object',
        required: ['clientId'],
        additionalProperties: false,
        properties: {
          clientId: { type: 'string', maxLength: 120 },
          redirectUri: { type: ['string', 'null'], maxLength: 500 },
        },
      },
    },
  }, async (req, reply) => {
    const clientId = req.body.clientId.trim();
    const redirectUri = req.body.redirectUri?.trim() || null;
    if (redirectUri) {
      let parsed: URL;
      try { parsed = new URL(redirectUri); } catch {
        return reply.code(400).send({ error: 'Redirect URI must be a valid URL' });
      }
      if (parsed.protocol === 'http:' && parsed.hostname === 'localhost') {
        return reply.code(400).send({ error: 'Spotify rejects http://localhost — use http://127.0.0.1:<port>/api/music/spotify/callback or HTTPS instead' });
      }
      if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== '[::1]') {
        return reply.code(400).send({ error: 'Redirect URI must use https:// or an explicit loopback IP (127.0.0.1 / [::1])' });
      }
    }
    if (!clientId) {
      await db.query(`delete from setting where key = 'spotify.app'`);
    } else {
      await setSetting(db, 'spotify.app', { clientId, redirectUri });
    }
    const cfg = await sp.getAppConfig(hostOf(req));
    return {
      configured: cfg.configured,
      source: cfg.source,
      clientId: cfg.clientId,
      redirectUri: cfg.redirectUri,
      recommendedRedirectUri: cfg.recommendedRedirectUri,
    };
  });

  /** Starts Spotify OAuth 2.0 + PKCE authorization flow for the signed-in user. */
  app.post('/api/music/spotify/auth/start', async (req, reply) => {
    try {
      return await sp.startAuth(ownerKeyOf(req.user), req.user?.id ?? null, hostOf(req));
    } catch (err) {
      if (err instanceof SpotifyApiError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  /** Polls an active aggregator PKCE relay sign-in session and exchanges the one-time code directly with Spotify. */
  app.post('/api/music/spotify/auth/poll', async (req) => sp.pollAuth(ownerKeyOf(req.user)));

  /** Public OAuth callback verified via single-use cryptographic state token. */
  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/api/music/spotify/callback', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: true,
        properties: {
          code: { type: 'string', maxLength: 2000 },
          state: { type: 'string', maxLength: 200 },
          error: { type: 'string', maxLength: 200 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.query.error) {
      return reply.redirect(`/#/music/manage?tab=spotify&spotify=error&reason=${encodeURIComponent(req.query.error.slice(0, 120))}`);
    }
    if (!req.query.code || !req.query.state) {
      return reply.redirect('/#/music/manage?tab=spotify&spotify=error&reason=missing_code');
    }
    try {
      await sp.completeAuthCallback(req.query.code, req.query.state);
      return reply.redirect('/#/music/manage?tab=spotify&spotify=connected');
    } catch (err) {
      const msg = err instanceof SpotifyApiError ? err.message : 'Could not complete Spotify sign-in';
      return reply.redirect(`/#/music/manage?tab=spotify&spotify=error&reason=${encodeURIComponent(msg.slice(0, 180))}`);
    }
  });

  /** Disconnects the current user's Spotify account and deletes stored OAuth tokens. */
  app.delete('/api/music/spotify/account', async (req) => {
    await sp.disconnectAccount(ownerKeyOf(req.user), req.user?.id ?? null);
    return { disconnected: true };
  });

  /** Previews the connected Spotify account's library counts and playlists before importing. */
  app.get('/api/music/spotify/preview', async (req, reply) => {
    try {
      return await sp.fetchOverview(ownerKeyOf(req.user), req.user?.id ?? null);
    } catch (err) {
      if (err instanceof SpotifyApiError) {
        return reply.code(err.statusCode).send({ error: err.message, ...(err.reason ? { reason: err.reason } : {}) });
      }
      throw err;
    }
  });

  /** Starts an asynchronous Spotify library/playlist import from the connected OAuth account. */
  app.post<{
    Body: {
      policy?: SpotifyImportPolicy;
      options?: SpotifyImportOptions;
      runInline?: boolean;
    };
  }>('/api/music/spotify/import/oauth', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          policy: { enum: ['match_only', 'wantlist', 'acquire'] },
          runInline: { type: 'boolean' },
          options: {
            type: 'object',
            additionalProperties: false,
            properties: {
              importLiked: { type: 'boolean' },
              importAlbums: { type: 'boolean' },
              importArtists: { type: 'boolean' },
              importPlaylists: { type: 'boolean' },
              selectedPlaylistIds: { type: 'array', maxItems: 200, items: { type: 'string', maxLength: 100 } },
              skipUnchangedPlaylists: { type: 'boolean' },
              resolveMusicBrainz: { type: 'boolean' },
              maxMbLookups: { type: 'integer', minimum: 0, maximum: 2000 },
              foldAlbumsThreshold: { type: 'integer', minimum: 2, maximum: 20 },
              maxAcquire: { type: 'integer', minimum: 1, maximum: 200 },
              followArtistsInLibrary: { type: 'boolean' },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    const ownerKey = ownerKeyOf(req.user);
    const userId = req.user?.id ?? null;
    const acct = await sp.getAccount(ownerKey, userId);
    if (!acct) return reply.code(401).send({ error: 'Connect your Spotify account first' });

    const policy: SpotifyImportPolicy = req.body?.policy ?? 'match_only';
    const options: SpotifyImportOptions = req.body?.options ?? {};
    if (policy === 'acquire' && req.user && !can(req.user, 'admin') && !can(req.user, 'request')) {
      return reply.code(403).send({ error: 'You do not have permission to acquire music' });
    }

    if (req.body?.runInline) {
      const { rows: [row] } = await db.query<{ id: string }>(
        `insert into music_spotify_import (owner_key, user_id, source, status, policy, options, stats)
         values ($1, $2, 'oauth', 'queued', $3, $4::jsonb, $5::jsonb)
         returning id`,
        [ownerKey, userId, policy, JSON.stringify(options), JSON.stringify(emptyStats())],
      );
      const importId = row!.id;
      const stats = await runSpotifyImportJob(db, importId, { fetch: f, musicFetch, agg });
      return reply.code(200).send({ importId, status: 'done', stats });
    }

    const client = await db.connect();
    let importId: string;
    try {
      await client.query('begin');
      const { rows: [row] } = await client.query<{ id: string }>(
        `insert into music_spotify_import (owner_key, user_id, source, status, policy, options, stats)
         values ($1, $2, 'oauth', 'queued', $3, $4::jsonb, $5::jsonb)
         returning id`,
        [ownerKey, userId, policy, JSON.stringify(options), JSON.stringify(emptyStats())],
      );
      importId = row!.id;
      await enqueue(client, 'spotify-import', { importId }, { dedupeKey: `spotify-import:${importId}` });
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return reply.code(202).send({ importId, status: 'queued' });
  });

  /** Parses uploaded Spotify Data Export (.zip / .json) or Exportify/Soundiiz (.csv) files; dryRun=true previews without importing. */
  app.post<{
    Body: {
      files: { name: string; content: string; encoding?: 'utf8' | 'base64' }[];
      dryRun?: boolean;
      policy?: SpotifyImportPolicy;
      options?: SpotifyImportOptions;
      runInline?: boolean;
    };
  }>('/api/music/spotify/import/files', {
    bodyLimit: 32 * 1024 * 1024,
    schema: {
      body: {
        type: 'object',
        required: ['files'],
        additionalProperties: false,
        properties: {
          files: {
            type: 'array',
            minItems: 1,
            maxItems: 40,
            items: {
              type: 'object',
              required: ['name', 'content'],
              additionalProperties: false,
              properties: {
                name: { type: 'string', minLength: 1, maxLength: 260 },
                content: { type: 'string', maxLength: 30_000_000 },
                encoding: { enum: ['utf8', 'base64'] },
              },
            },
          },
          dryRun: { type: 'boolean' },
          runInline: { type: 'boolean' },
          policy: { enum: ['match_only', 'wantlist', 'acquire'] },
          options: {
            type: 'object',
            additionalProperties: false,
            properties: {
              importLiked: { type: 'boolean' },
              importAlbums: { type: 'boolean' },
              importArtists: { type: 'boolean' },
              importPlaylists: { type: 'boolean' },
              importHistory: { type: 'boolean' },
              selectedPlaylistIds: { type: 'array', maxItems: 200, items: { type: 'string', maxLength: 100 } },
              selectedPlaylistNames: { type: 'array', maxItems: 200, items: { type: 'string', maxLength: 200 } },
              resolveMusicBrainz: { type: 'boolean' },
              maxMbLookups: { type: 'integer', minimum: 0, maximum: 2000 },
              foldAlbumsThreshold: { type: 'integer', minimum: 2, maximum: 20 },
              maxAcquire: { type: 'integer', minimum: 1, maximum: 200 },
              followArtistsInLibrary: { type: 'boolean' },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    let snapshot: SpotifySnapshot;
    try {
      snapshot = parseSpotifyFiles(req.body.files);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message || 'Could not parse uploaded files' });
    }

    const totalItems = snapshot.likedTracks.length
      + snapshot.savedAlbums.length
      + snapshot.followedArtists.length
      + snapshot.playlists.length
      + snapshot.streamingHistory.length;
    if (totalItems === 0) {
      return reply.code(400).send({
        error: 'No Spotify tracks, albums, artists, playlists, or streaming history found in the uploaded files.',
      });
    }

    const summary = {
      likedCount: snapshot.likedTracks.length,
      savedAlbumsCount: snapshot.savedAlbums.length,
      followedArtistsCount: snapshot.followedArtists.length,
      historyCount: snapshot.streamingHistory.length,
      playlists: snapshot.playlists.map((p) => ({
        spotifyId: p.spotifyId,
        name: p.name,
        description: p.description ?? null,
        trackCount: p.tracks.length,
      })),
    };

    if (req.body.dryRun) {
      return { dryRun: true, summary };
    }

    const policy: SpotifyImportPolicy = req.body.policy ?? 'match_only';
    const options: SpotifyImportOptions = req.body.options ?? {};
    if (policy === 'acquire' && req.user && !can(req.user, 'admin') && !can(req.user, 'request')) {
      return reply.code(403).send({ error: 'You do not have permission to acquire music' });
    }

    const ownerKey = ownerKeyOf(req.user);
    const userId = req.user?.id ?? null;
    if (req.body.runInline) {
      const { rows: [row] } = await db.query<{ id: string }>(
        `insert into music_spotify_import (owner_key, user_id, source, status, policy, options, payload, stats)
         values ($1, $2, 'file', 'queued', $3, $4::jsonb, $5::jsonb, $6::jsonb)
         returning id`,
        [ownerKey, userId, policy, JSON.stringify(options), JSON.stringify(snapshot), JSON.stringify(emptyStats())],
      );
      const importId = row!.id;
      const stats = await runSpotifyImportJob(db, importId, { fetch: f, musicFetch, agg });
      return reply.code(200).send({ importId, status: 'done', summary, stats });
    }

    const client = await db.connect();
    let importId: string;
    try {
      await client.query('begin');
      const { rows: [row] } = await client.query<{ id: string }>(
        `insert into music_spotify_import (owner_key, user_id, source, status, policy, options, payload, stats)
         values ($1, $2, 'file', 'queued', $3, $4::jsonb, $5::jsonb, $6::jsonb)
         returning id`,
        [ownerKey, userId, policy, JSON.stringify(options), JSON.stringify(snapshot), JSON.stringify(emptyStats())],
      );
      importId = row!.id;
      await enqueue(client, 'spotify-import', { importId }, { dedupeKey: `spotify-import:${importId}` });
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return reply.code(202).send({ importId, status: 'queued', summary });
  });

  /** Lists the current user's Spotify import jobs. */
  app.get('/api/music/spotify/imports', async (req) => {
    const ownerKey = ownerKeyOf(req.user);
    const { rows } = await db.query<{
      id: string;
      source: string;
      status: string;
      policy: string;
      stats: SpotifyImportStats;
      error: string | null;
      created_at: string;
      updated_at: string;
      completed_at: string | null;
    }>(
      `select id, source, status, policy, stats, error, created_at, updated_at, completed_at
         from music_spotify_import
        where owner_key = $1
        order by created_at desc
        limit 25`,
      [ownerKey],
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        source: r.source,
        status: r.status,
        policy: r.policy,
        stats: r.stats,
        error: r.error,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        completedAt: r.completed_at,
      })),
    };
  });

  /** Detailed progress, counts, and unmatched items for a single Spotify import job. */
  app.get<{ Params: { id: string } }>('/api/music/spotify/imports/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    const ownerKey = ownerKeyOf(req.user);
    const { rows: [row] } = await db.query<{
      id: string;
      owner_key: string;
      source: string;
      status: string;
      policy: string;
      options: SpotifyImportOptions;
      stats: SpotifyImportStats;
      unmatched: SpotifyUnmatchedItem[];
      error: string | null;
      created_at: string;
      updated_at: string;
      completed_at: string | null;
    }>(
      `select id, owner_key, source, status, policy, options, stats, unmatched, error, created_at, updated_at, completed_at
         from music_spotify_import
        where id = $1`,
      [req.params.id],
    );
    if (!row) return reply.code(404).send({ error: 'Import job not found' });
    if (row.owner_key !== ownerKey && !isAdminUser(req.user)) {
      return reply.code(403).send({ error: 'You do not have access to this import job' });
    }
    return {
      id: row.id,
      source: row.source,
      status: row.status,
      policy: row.policy,
      options: row.options,
      stats: row.stats,
      unmatched: row.unmatched ?? [],
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  });

  /** Re-syncs a single Spotify-linked playlist (skips unchanged snapshot_id unless force=true). */
  app.post<{ Params: { id: string }; Body: { force?: boolean; policy?: SpotifyImportPolicy; runInline?: boolean } }>(
    '/api/music/spotify/playlists/:id/sync',
    {
      schema: {
        params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            force: { type: 'boolean' },
            policy: { enum: ['match_only', 'wantlist', 'acquire'] },
            runInline: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const ownerKey = ownerKeyOf(req.user);
      const userId = req.user?.id ?? null;
      const { rows: [pl] } = await db.query<{ id: string; owner_id: string | null; external_source: string | null; external_id: string | null }>(
        `select id, owner_id, external_source, external_id from music_playlist where id = $1`,
        [req.params.id],
      );
      if (!pl) return reply.code(404).send({ error: 'Playlist not found' });
      if (pl.owner_id !== userId) {
        return reply.code(403).send({ error: 'Only the playlist owner can re-sync it with their Spotify account' });
      }
      if (pl.external_source !== 'spotify' || !pl.external_id || pl.external_id.startsWith('export:') || pl.external_id.startsWith('csv:')) {
        return reply.code(400).send({ error: 'This playlist is not linked to a live Spotify playlist ID' });
      }
      const acct = await sp.getAccount(ownerKey, userId);
      if (!acct) return reply.code(401).send({ error: 'Connect your Spotify account first' });

      const policy: SpotifyImportPolicy = req.body?.policy ?? 'match_only';
      if (policy === 'acquire' && req.user && !can(req.user, 'admin') && !can(req.user, 'request')) {
        return reply.code(403).send({ error: 'You do not have permission to acquire music' });
      }
      const options: SpotifyImportOptions = {
        importLiked: false,
        importAlbums: false,
        importArtists: false,
        importPlaylists: true,
        selectedPlaylistIds: [pl.external_id],
        skipUnchangedPlaylists: !req.body?.force,
      };
      if (req.body?.runInline) {
        const { rows: [row] } = await db.query<{ id: string }>(
          `insert into music_spotify_import (owner_key, user_id, source, status, policy, options, stats)
           values ($1, $2, 'oauth', 'queued', $3, $4::jsonb, $5::jsonb)
           returning id`,
          [ownerKey, userId, policy, JSON.stringify(options), JSON.stringify(emptyStats())],
        );
        const importId = row!.id;
        const stats = await runSpotifyImportJob(db, importId, { fetch: f, musicFetch, agg });
        return { importId, status: 'done', stats };
      }

      const client = await db.connect();
      let importId: string;
      try {
        await client.query('begin');
        const { rows: [row] } = await client.query<{ id: string }>(
          `insert into music_spotify_import (owner_key, user_id, source, status, policy, options, stats)
           values ($1, $2, 'oauth', 'queued', $3, $4::jsonb, $5::jsonb)
           returning id`,
          [ownerKey, userId, policy, JSON.stringify(options), JSON.stringify(emptyStats())],
        );
        importId = row!.id;
        await enqueue(client, 'spotify-import', { importId }, { dedupeKey: `spotify-import:${importId}` });
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      return reply.code(202).send({ importId, status: 'queued' });
    },
  );
}
