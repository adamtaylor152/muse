// Music Power Suite: Release Radar, Music Health Audit, Auto-Tag/Cover/Lyrics Post-Processing,
// Smart Single→Album Folding, Playlist Import (M3U/Text/URL), ListenBrainz Scrobbling,
// Media Server Playlist Sync (Plex/Jellyfin/Navidrome), and Music Stats.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { createReadStream } from 'node:fs';
import { access, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { basename, dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { cachedJson, type Aggregator } from '@muse/cache';
import { LrcLib, type Fetch } from '@muse/metadata';
import { JellyfinServer, PlexServer, SubsonicServer } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { resolveBin } from './bins.ts';
import { enqueue, getSetting, logActivity, publish, setSetting } from './jobs.ts';
import { addAlbum, AUDIO_MIME, CAA_RELEASE_COVER, COVER, envFingerprinter, listenBrainz, mapMusicFiles, musicBrainz, pickPrimaryRelease, streamableAudioSql, syncAlbumTracks } from './music.ts';
import { annotateMusicCards, type MusicCard } from './music-discover.ts';
import { refreshPlays, visibleTo } from './plays.ts';
import { openFields } from './secrets.ts';
import { sendNotification } from './routes-people.ts';

const execFileP = promisify(execFile);
const UA = 'MUSE/0.1 ( https://github.com/muse-media )';
const MBID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

export type AudioQualityTier = 'hires' | 'lossless' | 'high' | 'standard' | 'unknown';
export type AudioQualitySummary = {
  tier: AudioQualityTier;
  label: string | null;
  detail: string | null;
  isLossless: boolean;
  upgradeEligible: boolean;
  bitDepth: number | null;
  sampleRateKhz: number | null;
  bitrateKbps: number | null;
};

/** Resolves the `.lrc` sidecar path beside an owned audio file on disk. */
export function sidecarLrcPath(audioPath: string): string {
  return `${audioPath.replace(/\.[^.\\/]+$/, '')}.lrc`;
}

/** Reads an existing local `.lrc` sidecar for an owned file ID, classifying synced `[mm:ss]` vs plain lyrics. */
export async function readLocalLrcForFile(
  db: pg.Pool,
  fileId: string,
): Promise<{ found: true; source: 'local'; syncedLyrics: string | null; plainLyrics: string | null; raw: string; instrumental: false } | null> {
  const { rows: [fRow] } = await db.query<{ path: string }>(
    `select f.path from file f join work w on w.id = f.work_id where f.id = $1 and w.kind in ('album', 'track')`,
    [fileId],
  );
  if (!fRow?.path) return null;
  const lrcPath = sidecarLrcPath(fRow.path);
  try {
    const raw = (await readFile(lrcPath, 'utf8')).replace(/\r\n/g, '\n').trim();
    if (!raw) return null;
    const hasTimestamps = /\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]/.test(raw);
    const plain = raw.replace(/^\s*(?:\[\d{1,3}:\d{2}(?:\.\d{1,3})?\])+\s*/gm, '').trim();
    return {
      found: true,
      source: 'local',
      syncedLyrics: hasTimestamps ? raw : null,
      plainLyrics: plain || raw,
      raw,
      instrumental: false,
    };
  } catch {
    return null;
  }
}

/** Interleaves tracks from multiple artists so the same artist never repeats back-to-back when alternatives exist. */
export function interleaveRadioTracks<T extends { artist: string }>(tracks: T[], limit: number): T[] {
  const byArtist = new Map<string, T[]>();
  for (const t of tracks) {
    const k = t.artist.trim().toLowerCase() || 'unknown';
    const arr = byArtist.get(k) ?? [];
    arr.push(t);
    byArtist.set(k, arr);
  }
  const out: T[] = [];
  let lastArtist = '';
  while (out.length < limit && byArtist.size > 0) {
    let pickedKey: string | null = null;
    for (const k of byArtist.keys()) {
      if (k !== lastArtist) { pickedKey = k; break; }
    }
    if (!pickedKey) pickedKey = byArtist.keys().next().value ?? null;
    if (!pickedKey) break;
    const bucket = byArtist.get(pickedKey)!;
    const item = bucket.shift()!;
    out.push(item);
    lastArtist = pickedKey;
    if (bucket.length === 0) byArtist.delete(pickedKey);
    else {
      // Rotate picked artist to the back of the map for balanced variety.
      byArtist.delete(pickedKey);
      byArtist.set(pickedKey, bucket);
    }
  }
  return out;
}

const LOSSLESS_FORMATS = new Set(['flac', 'alac', 'wav', 'aiff', 'aif', 'ape', 'wv', 'dsd', 'dsf', 'dff', 'pcm']);
const LOSSY_FORMATS = new Set(['mp3', 'aac', 'm4a', 'ogg', 'opus', 'wma']);

/** Classifies an audio file's ffprobe / extension facts into a display quality tier & lossless upgrade eligibility. */
export function classifyAudioQuality(info: {
  musicFormat?: string | null;
  bitDepth?: number | null;
  sampleRateKhz?: number | null;
  bitrateKbps?: number | null;
  path?: string | null;
}): AudioQualitySummary {
  const ext = info.path ? extname(info.path).replace(/^\./, '').toLowerCase() : '';
  const rawFmt = (info.musicFormat ?? '').trim().toLowerCase();
  const baseFmt = rawFmt.replace(/[\s_-]*24(?:bit)?$/i, '').replace(/^mp3[\s_-]*(320|v0|v2|192|128)$/i, 'mp3') || ext;
  const bitDepth = info.bitDepth && info.bitDepth > 0 ? info.bitDepth : /24/.test(rawFmt) ? 24 : null;
  const sampleRateKhz = info.sampleRateKhz && info.sampleRateKhz > 0 ? info.sampleRateKhz : null;
  const bitrateKbps = info.bitrateKbps && info.bitrateKbps > 0 ? info.bitrateKbps : null;

  if (!baseFmt) {
    return { tier: 'unknown', label: null, detail: null, isLossless: false, upgradeEligible: false, bitDepth, sampleRateKhz, bitrateKbps };
  }

  const fmtLabel = baseFmt === 'm4a' ? 'AAC' : baseFmt.toUpperCase();
  const rateText = bitDepth && sampleRateKhz
    ? `${bitDepth}-bit / ${sampleRateKhz}kHz`
    : bitDepth ? `${bitDepth}-bit`
    : sampleRateKhz ? `${sampleRateKhz}kHz`
    : null;

  if (LOSSLESS_FORMATS.has(baseFmt)) {
    const isHiRes = (bitDepth !== null && bitDepth >= 24) || (sampleRateKhz !== null && sampleRateKhz >= 88.2) || baseFmt === 'dsd' || baseFmt === 'dsf';
    const compactRate = bitDepth && sampleRateKhz ? `${bitDepth}/${sampleRateKhz}` : bitDepth ? `${bitDepth}-bit` : null;
    return {
      tier: isHiRes ? 'hires' : 'lossless',
      label: isHiRes
        ? `Hi-Res ${compactRate ? `${compactRate} ` : ''}${fmtLabel}`
        : compactRate ? `${fmtLabel} ${compactRate}` : fmtLabel,
      detail: rateText ? `${fmtLabel} · ${rateText}${bitrateKbps ? ` · ${bitrateKbps} kbps` : ''}` : fmtLabel,
      isLossless: true,
      upgradeEligible: false,
      bitDepth,
      sampleRateKhz,
      bitrateKbps,
    };
  }

  if (LOSSY_FORMATS.has(baseFmt)) {
    const br = bitrateKbps ?? (/320/.test(rawFmt) ? 320 : /v0/.test(rawFmt) ? 256 : null);
    const isHigh = br !== null && br >= 256;
    return {
      tier: isHigh ? 'high' : 'standard',
      label: br ? `${fmtLabel} ${br}` : fmtLabel,
      detail: br ? `${fmtLabel} · ${br} kbps (lossy)` : `${fmtLabel} (lossy)`,
      isLossless: false,
      upgradeEligible: true,
      bitDepth,
      sampleRateKhz,
      bitrateKbps: br,
    };
  }

  return {
    tier: 'unknown',
    label: fmtLabel,
    detail: rateText ? `${fmtLabel} · ${rateText}` : fmtLabel,
    isLossless: false,
    upgradeEligible: false,
    bitDepth,
    sampleRateKhz,
    bitrateKbps,
  };
}

// ---------- 1. Music Post-Processing (Tags, cover.jpg, synced .lrc lyrics) ----------
export type MusicPostProcessConfig = {
  writeTags: boolean;
  fetchCoverArt: boolean;
  fetchLyrics: boolean;
};

export const DEFAULT_POSTPROCESS: MusicPostProcessConfig = {
  writeTags: false,
  fetchCoverArt: true,
  fetchLyrics: true,
};

export async function getMusicPostProcessConfig(db: pg.Pool): Promise<MusicPostProcessConfig> {
  const saved = await getSetting<Partial<MusicPostProcessConfig>>(db, 'music.postprocess');
  return { ...DEFAULT_POSTPROCESS, ...(saved ?? {}) };
}

async function fileExists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}

/** Downloads and validates a cover image (2xx, image content-type if provided, >= 512 bytes). */
export async function downloadCoverImage(url: string, f: Fetch = fetch): Promise<Buffer | null> {
  if (!url) return null;
  try {
    const res = await f(url, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type')?.toLowerCase() ?? '';
    if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length >= 512 ? buf : null;
  } catch {
    return null;
  }
}

/** Fetches cover.jpg from Cover Art Archive into a music folder using an atomic write-and-rename. Pass `{ url, overwrite: true }` to replace an existing cover. */
export async function fetchCoverArtFile(
  folder: string,
  releaseGroupMbid: string,
  f: Fetch = fetch,
  opts: { url?: string; overwrite?: boolean; bytes?: Buffer } = {},
): Promise<boolean> {
  const sourceUrl = opts.url || (releaseGroupMbid ? COVER(releaseGroupMbid) : '');
  if (!folder || (!opts.bytes && !sourceUrl)) return false;
  const dest = join(folder, 'cover.jpg');
  if (!opts.overwrite && await fileExists(dest)) return false;
  const tmp = join(folder, `.cover.${randomUUID()}.tmp`);
  try {
    const buf = opts.bytes ?? await downloadCoverImage(sourceUrl, f);
    if (!buf || buf.length < 512) return false;
    await writeFile(tmp, buf);
    await rename(tmp, dest);
    return true;
  } catch {
    await unlink(tmp).catch(() => undefined);
    return false;
  }
}

/** Writes canonical metadata tags using ffmpeg (stream copy, atomic replace) when ffmpeg is available. */
async function writeAudioTags(filePath: string, meta: Record<string, string | null | undefined>): Promise<boolean> {
  const args = ['-y', '-v', 'error', '-i', filePath, '-map', '0', '-c', 'copy'];
  for (const [k, v] of Object.entries(meta)) {
    if (v && v.trim()) args.push('-metadata', `${k}=${v.trim()}`);
  }
  const tmp = `${filePath}.muse-tag-${randomUUID()}${extname(filePath)}`;
  args.push(tmp);
  try {
    await execFileP(resolveBin('ffmpeg'), args, { timeout: 15_000 });
    await rename(tmp, filePath);
    return true;
  } catch {
    return false;
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

/** Runs best-effort cover art, synced .lrc lyrics, and metadata tag writing after a music import. */
export async function postProcessMusicImport(db: pg.Pool, workId: string, files: string[], f?: Fetch): Promise<{ cover: boolean; lyrics: number; tagged: number }> {
  const out = { cover: false, lyrics: 0, tagged: 0 };
  if (!files.length) return out;
  const cfg = await getMusicPostProcessConfig(db);
  if (!cfg.fetchCoverArt && !cfg.fetchLyrics && !cfg.writeTags) return out;

  const { rows: [w] } = await db.query<{
    kind: string; title: string; year: number | null; path: string | null; metadata: Record<string, unknown>; mbid: string | null;
  }>(
    `select w.kind, w.title, w.year, w.path, w.metadata, e.value as mbid
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.status = 'current'
     where w.id = $1`,
    [workId],
  );
  if (!w || (w.kind !== 'album' && w.kind !== 'track')) return out;
  const artistName = String(w.metadata?.artistName ?? '').trim();
  const albumTitle = w.kind === 'album' ? w.title : String(w.metadata?.albumTitle ?? '').trim();
  const albumMbid = w.kind === 'album' ? w.mbid : (w.metadata?.albumMbid as string | undefined) ?? null;
  const folder = w.path || dirname(files[0]!);

  if (cfg.fetchCoverArt && albumMbid && folder) {
    out.cover = await fetchCoverArtFile(folder, albumMbid, f ?? fetch);
  }

  const unitByPath = new Map<string, { title: string; disc: number; track: number; lengthMs: number | null; recordingMbid: string | null }>();
  if (w.kind === 'album') {
    const { rows } = await db.query<{ path: string; title: string | null; disc: number; track: number; lengthMs: number | null; recordingMbid: string | null }>(
      `select f.path, u.title, coalesce((u.numbering->>'disc')::int, 1) as disc,
              coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 1) as track,
              (u.metadata->>'lengthMs')::int as "lengthMs", u.metadata->>'recordingMbid' as "recordingMbid"
       from file f join unit u on u.id = f.unit_ids[1] where f.work_id = $1`,
      [workId],
    );
    for (const r of rows) {
      if (r.title) unitByPath.set(r.path, { title: r.title, disc: r.disc, track: r.track, lengthMs: r.lengthMs, recordingMbid: r.recordingMbid });
    }
  }

  const lrc = new LrcLib({ userAgent: UA, fetch: f });
  for (const fp of files) {
    const u = unitByPath.get(fp);
    const trackTitle = u?.title ?? (w.kind === 'track' ? w.title : basename(fp, extname(fp)).replace(/^\d+[\s._-]+/, '').trim());
    const lengthMs = u?.lengthMs ?? (typeof w.metadata?.lengthMs === 'number' ? w.metadata.lengthMs : null);

    if (cfg.fetchLyrics && artistName && trackTitle) {
      const lrcPath = fp.replace(/\.[^.]+$/, '.lrc');
      if (!(await fileExists(lrcPath))) {
        const found = await lrc.get({ trackName: trackTitle, artistName, albumName: albumTitle || null, durationSec: lengthMs ? lengthMs / 1000 : null }).catch(() => null);
        const text = found?.syncedLyrics ?? found?.plainLyrics;
        if (text) {
          try {
            await writeFile(lrcPath, text, 'utf8');
            out.lyrics++;
          } catch { /* best-effort */ }
        }
      }
    }

    if (cfg.writeTags && artistName && trackTitle) {
      const ok = await writeAudioTags(fp, {
        title: trackTitle,
        artist: artistName,
        album_artist: artistName,
        album: albumTitle || undefined,
        date: w.year ? String(w.year) : undefined,
        track: u?.track ? String(u.track) : undefined,
        disc: u?.disc ? String(u.disc) : undefined,
        musicbrainz_trackid: u?.recordingMbid ?? (w.kind === 'track' ? w.mbid : undefined),
        musicbrainz_releasegroupid: albumMbid ?? undefined,
      });
      if (ok) {
        out.tagged++;
        const st = await stat(fp).catch(() => null);
        if (st) {
          await db.query(`update file set size = $2, mtime = $3 where path = $1`, [fp, st.size, st.mtime]).catch(() => undefined);
        }
      }
    }
  }
  return out;
}

// ---------- 2. Smart Single → Album Folding ----------
export type FoldableAlbum = {
  albumMbid: string;
  albumTitle: string;
  artistName: string;
  artistMbid: string | null;
  year: number | null;
  coverUrl: string;
  songCount: number;
  ownedFileCount: number;
  songs: { workId: string; title: string; mbid: string | null; hasFile: boolean }[];
};

export async function foldableSingles(db: pg.Pool): Promise<FoldableAlbum[]> {
  const { rows } = await db.query<{
    id: string; title: string; year: number | null; artist_name: string | null; artist_mbid: string | null;
    album_mbid: string; album_title: string | null; rec_mbid: string | null; has_file: boolean;
  }>(
    `select w.id, w.title, w.year, w.metadata->>'artistName' as artist_name, w.metadata->>'artistMbid' as artist_mbid,
            lower(w.metadata->>'albumMbid') as album_mbid, w.metadata->>'albumTitle' as album_title,
            e.value as rec_mbid, exists (select 1 from file f where f.work_id = w.id) as has_file
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'recording' and e.status = 'current'
     where w.kind = 'track' and w.added_at is not null and w.status = 'active'
       and w.metadata->>'albumMbid' ~* $1
       and not exists (
         select 1 from external_id ae join work aw on aw.id = ae.work_id
         where ae.provider = 'musicbrainz' and ae.namespace = 'release_group'
           and lower(ae.value) = lower(w.metadata->>'albumMbid') and aw.added_at is not null and aw.status = 'active'
       )
     order by w.added_at desc`,
    [MBID_RE],
  );
  const groups = new Map<string, FoldableAlbum>();
  for (const r of rows) {
    const g = groups.get(r.album_mbid) ?? {
      albumMbid: r.album_mbid,
      albumTitle: r.album_title ?? 'Album',
      artistName: r.artist_name ?? 'Unknown artist',
      artistMbid: r.artist_mbid,
      year: r.year,
      coverUrl: COVER(r.album_mbid),
      songCount: 0,
      ownedFileCount: 0,
      songs: [],
    };
    g.songCount++;
    if (r.has_file) g.ownedFileCount++;
    g.songs.push({ workId: r.id, title: r.title, mbid: r.rec_mbid, hasFile: r.has_file });
    groups.set(r.album_mbid, g);
  }
  return [...groups.values()].sort((a, b) => b.songCount - a.songCount);
}

/** Moves files from standalone songs belonging to `albumMbid` onto the full album work and retires duplicate track works. */
export async function foldStandaloneSongsIntoAlbum(db: pg.Pool, albumWorkId: string, albumMbid: string): Promise<{ foldedSongs: number; movedFiles: number }> {
  const { rows: singles } = await db.query<{ id: string; title: string; rec_mbid: string | null; file_count: number }>(
    `select distinct on (w.id) w.id, w.title, lower(e.value) as rec_mbid,
            (select count(*)::int from file f where f.work_id = w.id) as file_count
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'recording' and e.status = 'current'
     where w.kind = 'track' and w.added_at is not null and w.status = 'active'
       and lower(w.metadata->>'albumMbid') = lower($1)
     order by w.id`,
    [albumMbid],
  );
  if (!singles.length) return { foldedSongs: 0, movedFiles: 0 };

  const { rows: units } = await db.query<{ id: string; rec_mbid: string | null }>(
    `select id, lower(metadata->>'recordingMbid') as rec_mbid
     from unit where work_id = $1 and kind = 'track'`,
    [albumWorkId],
  );
  const unitsByRec = new Map<string, string[]>();
  for (const u of units) {
    if (!u.rec_mbid) continue;
    const list = unitsByRec.get(u.rec_mbid) ?? [];
    list.push(u.id);
    unitsByRec.set(u.rec_mbid, list);
  }

  let foldedSongs = 0;
  let movedFiles = 0;
  const client = await db.connect();
  try {
    await client.query('begin');
    for (const single of singles) {
      const matchedUnits = single.rec_mbid ? (unitsByRec.get(single.rec_mbid) ?? []) : [];
      const targetUnitId = matchedUnits.length === 1 ? matchedUnits[0]! : null;
      if (single.file_count > 0) {
        if (!targetUnitId) continue;
        const moved = await client.query(
          `update file set work_id = $1, unit_ids = array[$2::uuid] where work_id = $3`,
          [albumWorkId, targetUnitId, single.id],
        );
        movedFiles += moved.rowCount ?? 0;
      }
      await client.query(
        `update work set added_at = null, monitored = false, updated_at = now() where id = $1`,
        [single.id],
      );
      foldedSongs++;
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }

  if (foldedSongs > 0) {
    await logActivity(db, { kind: 'imported', workId: albumWorkId, message: `Folded ${foldedSongs} individual ${foldedSongs === 1 ? 'song' : 'songs'} into the full album` });
  }
  return { foldedSongs, movedFiles };
}

// ---------- 3. New Release Radar ----------
export type RadarRelease = MusicCard & {
  source: 'library' | 'listenbrainz';
  upcoming: boolean;
};

export async function musicReleaseRadar(db: pg.Pool, f?: Fetch): Promise<{ releases: RadarRelease[]; artistCount: number }> {
  const { rows: artists } = await db.query<{ mbid: string; name: string; work_id: string }>(
    `select lower(e.value) as mbid, w.title as name, w.id as work_id
     from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current'
     where w.kind = 'artist' and w.added_at is not null and w.status = 'active'`,
  );
  if (!artists.length) return { releases: [], artistCount: 0 };
  const artistSet = new Set(artists.map((a) => a.mbid));
  const today = new Date().toISOString().slice(0, 10);
  const cutoffPast = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
  const cutoffFuture = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);

  const lb = listenBrainz(f);
  const [fresh, libRecent] = await Promise.all([
    cachedJson(db, '/fresh/radar', {}, () => lb.freshReleases({ days: 45, future: true, sort: 'release_date' }), 'listenbrainz').catch(() => []),
    db.query<{ id: string; title: string; year: number | null; artist_name: string | null; artist_mbid: string | null; mbid: string; release_date: string; primary_type: string | null }>(
      `select w.id, w.title, w.year, w.metadata->>'artistName' as artist_name,
              ae.value as artist_mbid, e.value as mbid, w.metadata->>'releaseDate' as release_date, w.metadata->>'primaryType' as primary_type
       from work w
       join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
       left join external_id ae on ae.work_id::text = w.metadata->>'parentWorkId' and ae.provider = 'musicbrainz' and ae.namespace = 'artist' and ae.status = 'current'
       where w.kind = 'album' and w.added_at is not null and w.status = 'active'
         and w.metadata->>'releaseDate' between $1 and $2
       order by w.metadata->>'releaseDate' desc`,
      [cutoffPast, cutoffFuture],
    ).then((r) => r.rows),
  ]);

  const byRg = new Map<string, { kind: 'album'; mbid: string; title: string; artistName: string; artistMbid: string | null; year: number | null; releaseDate: string | null; primaryType: string | null; coverUrl: string; source: 'library' | 'listenbrainz' }>();
  for (const r of fresh) {
    if (!r.artistMbid || !artistSet.has(r.artistMbid.toLowerCase())) continue;
    const key = r.releaseGroupMbid.toLowerCase();
    byRg.set(key, {
      kind: 'album',
      mbid: r.releaseGroupMbid,
      title: r.title,
      artistName: r.artistName,
      artistMbid: r.artistMbid,
      year: r.releaseDate ? Number(r.releaseDate.slice(0, 4)) || null : null,
      releaseDate: r.releaseDate,
      primaryType: r.primaryType,
      coverUrl: r.caaReleaseMbid && r.caaId ? CAA_RELEASE_COVER(r.caaReleaseMbid, r.caaId) : COVER(r.releaseGroupMbid),
      source: 'listenbrainz',
    });
  }
  for (const r of libRecent) {
    const key = r.mbid.toLowerCase();
    if (byRg.has(key)) continue;
    byRg.set(key, {
      kind: 'album',
      mbid: r.mbid,
      title: r.title,
      artistName: r.artist_name ?? 'Unknown artist',
      artistMbid: r.artist_mbid,
      year: r.year,
      releaseDate: r.release_date,
      primaryType: r.primary_type,
      coverUrl: COVER(r.mbid),
      source: 'library',
    });
  }

  const annotated = await annotateMusicCards(db, [...byRg.values()]);
  const releases: RadarRelease[] = annotated
    .map((r) => ({ ...r, upcoming: Boolean(r.releaseDate && r.releaseDate > today) }))
    .sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''));
  return { releases, artistCount: artists.length };
}

/** Daily background job: notifies once when a followed artist drops a new release. */
export async function checkMusicRadar(db: pg.Pool, f?: Fetch): Promise<number> {
  const { releases } = await musicReleaseRadar(db, f);
  const today = new Date().toISOString().slice(0, 10);
  const dropped = releases.filter((r) => !r.upcoming && r.releaseDate && r.releaseDate <= today);
  if (!dropped.length) return 0;
  const { rows: seenRows } = await db.query<{ mbid: string }>(`select mbid from music_radar_seen where mbid = any ($1::text[])`, [dropped.map((d) => d.mbid.toLowerCase())]);
  const seen = new Set(seenRows.map((r) => r.mbid));
  let notified = 0;
  for (const rel of dropped) {
    const key = rel.mbid.toLowerCase();
    if (seen.has(key)) continue;
    const client = await db.connect();
    let activityRow: Record<string, unknown> | undefined;
    try {
      await client.query('begin');
      const { rowCount } = await client.query(
        `insert into music_radar_seen (mbid) values ($1) on conflict do nothing`,
        [key],
      );
      if (!rowCount) {
        await client.query('rollback');
        seen.add(key);
        continue;
      }
      const { rows: [row] } = await client.query<Record<string, unknown>>(
        `insert into activity (kind, work_id, message, data, undo) values ($1, $2, $3, $4, $5)
         returning id, at, kind, work_id as "workId", message, data`,
        ['added', rel.workId ?? null, `New release from ${rel.artistName}: ${rel.title}`, {}, null],
      );
      activityRow = row;
      await client.query('commit');
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
    seen.add(key);
    if (activityRow) publish('activity', activityRow);
    await sendNotification(db, {
      type: 'available',
      workId: rel.workId ?? undefined,
      title: `New music: ${rel.artistName} – ${rel.title}`,
      message: `${rel.primaryType ?? 'Album'} released ${rel.releaseDate ?? 'recently'}`,
    }, f).catch(() => undefined);
    notified++;
  }
  return notified;
}

// ---------- 4. ListenBrainz Scrobbling ----------
export async function syncListenBrainzScrobbles(db: pg.Pool, f?: Fetch, onlyUserId?: string): Promise<{ users: number; scrobbled: number; errors: number }> {
  const { rows } = await db.query<{ key: string; value: Record<string, unknown> }>(
    `select key, value from setting where key like 'listenbrainz:%'`,
  );
  const lb = listenBrainz(f);
  let users = 0;
  let scrobbled = 0;
  let errors = 0;
  for (const row of rows) {
    const userId = row.key.slice('listenbrainz:'.length);
    if (onlyUserId && userId !== onlyUserId) continue;
    const opened = openFields(row.value) as { username?: string; token?: string; scrobble?: boolean };
    if (!opened.username || !opened.token || !opened.scrobble) continue;
    users++;
    const { rows: [u] } = await db.query<{ plex_id: string | null; jellyfin_id: string | null }>(
      `select plex_id, jellyfin_id from app_user where id = $1`,
      [userId],
    );
    if (!u) continue;
    const { rows: plays } = await db.query<{
      play_key: string; started_at: Date; title: string; show_title: string; album_title: string | null; duration_ms: number | null; recording_mbid: string | null;
    }>(
      `select (coalesce(p.server_id::text, 'muse') || ':' || coalesce(p.account, '') || ':' || p.item_key || ':' || extract(epoch from p.started_at)::bigint::text) as play_key,
              p.started_at, p.title, p.show_title, p.album_title, p.duration_ms,
              coalesce(u.metadata->>'recordingMbid', e.value) as recording_mbid
       from play_history p
       left join media_server ms on ms.id = p.server_id
       left join unit u on u.id = p.unit_id
       left join lateral (
         select value from external_id
         where work_id = p.work_id and provider = 'musicbrainz' and namespace = 'recording' and status = 'current'
         limit 1
       ) e on true
       where p.media_type = 'track' and p.complete
         and nullif(trim(p.show_title), '') is not null
         and nullif(trim(p.title), '') is not null
         and (
           (p.source = 'muse_player' and p.account = ('muse:' || $1::text))
           or (ms.kind = 'plex' and $2::text is not null and p.account = $2)
           or (ms.kind in ('jellyfin', 'emby') and $3::text is not null and p.account = $3)
         )
         and not exists (
           select 1 from listenbrainz_scrobble s
           where s.user_id = $1::uuid and s.play_key = (coalesce(p.server_id::text, 'muse') || ':' || coalesce(p.account, '') || ':' || p.item_key || ':' || extract(epoch from p.started_at)::bigint::text)
         )
       order by p.started_at asc limit 200`,
      [userId, u.plex_id, u.jellyfin_id],
    );
    if (!plays.length) continue;
    try {
      const eligible = plays.filter((p) => p.show_title?.trim() && p.title?.trim());
      const batch = eligible.map((p) => ({
        listenedAt: Math.floor(p.started_at.getTime() / 1000),
        artistName: p.show_title.trim(),
        trackName: p.title.trim(),
        releaseName: p.album_title,
        recordingMbid: p.recording_mbid,
        durationMs: p.duration_ms,
      }));
      if (batch.length) {
        await lb.submitListens(opened.token, batch);
        await db.query(
          `insert into listenbrainz_scrobble (user_id, play_key) select $1, unnest($2::text[]) on conflict do nothing`,
          [userId, eligible.map((p) => p.play_key)],
        );
        scrobbled += batch.length;
      }
    } catch {
      errors++;
    }
  }
  return { users, scrobbled, errors };
}

// ---------- 5. Sync Music List → Media Server Playlists (Plex / Jellyfin / Navidrome) ----------
const playlistCleanupKey = (subscriptionId: string, serverId: string) => `music.playlist.cleanup:${subscriptionId}:${serverId}`;

async function recordStalePlaylistCleanup(db: pg.Pool, subscriptionId: string, serverId: string, playlistKey: string): Promise<void> {
  const key = playlistCleanupKey(subscriptionId, serverId);
  await db.query(
    `insert into setting (key, value) values ($1, jsonb_build_array($2::text))
     on conflict (key) do update set value = (
       select coalesce(jsonb_agg(distinct v), '[]'::jsonb)
       from jsonb_array_elements_text(
         case when jsonb_typeof(setting.value) = 'array' then setting.value else '[]'::jsonb end || jsonb_build_array($2::text)
       ) as t(v)
     )`,
    [key, playlistKey],
  );
}

async function flushStaleJellyfinPlaylists(
  db: pg.Pool,
  subscriptionId: string,
  serverId: string,
  jf: JellyfinServer,
  activePlaylistKey?: string,
): Promise<void> {
  const key = playlistCleanupKey(subscriptionId, serverId);
  const stale = await getSetting<string[]>(db, key);
  if (!Array.isArray(stale) || !stale.length) return;
  const remaining: string[] = [];
  for (const oldKey of stale) {
    if (!oldKey || oldKey === activePlaylistKey) continue;
    try {
      await jf.deletePlaylist(oldKey);
    } catch {
      remaining.push(oldKey);
    }
  }
  if (remaining.length) await setSetting(db, key, remaining);
  else await db.query(`delete from setting where key = $1`, [key]);
}

export async function syncMusicListPlaylists(
  db: pg.Pool,
  sub: { id: string; title: string; options: { syncPlaylist?: boolean } },
  items: { kind: 'artist' | 'album' | 'track'; mbid: string }[],
  f?: Fetch,
): Promise<{ synced: number; servers: string[]; error?: string }> {
  if (!sub.options?.syncPlaylist) return { synced: 0, servers: [] };
  const albumMbids = [...new Set(items.filter((i) => i.kind === 'album').map((i) => i.mbid.toLowerCase()))];
  const trackMbids = [...new Set(items.filter((i) => i.kind === 'track').map((i) => i.mbid.toLowerCase()))];
  const artistMbids = [...new Set(items.filter((i) => i.kind === 'artist').map((i) => i.mbid.toLowerCase()))];

  // Resolve local album/track work IDs (direct albums, standalone tracks, and albums/tracks of followed artists)
  // plus album track units matching subscribed recording MBIDs.
  const [worksRes, unitsRes] = await Promise.all([
    (albumMbids.length || trackMbids.length || artistMbids.length)
      ? db.query<{ id: string }>(
          `with matched_artists as (
             select w.id from work w
             join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'artist' and e.status = 'current'
             where w.kind = 'artist' and w.status = 'active'
               and lower(e.value) = any ($3::text[])
           )
           select distinct w.id from work w
           join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.status = 'current'
           where w.added_at is not null and w.status = 'active'
             and (
               (e.namespace = 'release_group' and lower(e.value) = any ($1::text[]))
               or (e.namespace = 'recording' and lower(e.value) = any ($2::text[]))
             )
           union
           select distinct w.id from work w
           where w.added_at is not null and w.status = 'active'
             and w.kind in ('album', 'track')
             and (
               w.metadata->>'parentWorkId' in (select id::text from matched_artists)
               or lower(coalesce(w.metadata->>'artistMbid', '')) = any ($3::text[])
             )`,
          [albumMbids, trackMbids, artistMbids],
        )
      : Promise.resolve({ rows: [] as { id: string }[] }),
    trackMbids.length
      ? db.query<{ id: string }>(
          `select distinct u.id from unit u
           join work w on w.id = u.work_id
           where u.kind = 'track' and w.added_at is not null and w.status = 'active'
             and lower(u.metadata->>'recordingMbid') = any ($1::text[])`,
          [trackMbids],
        )
      : Promise.resolve({ rows: [] as { id: string }[] }),
  ]);
  const workIds = worksRes.rows.map((w) => w.id);
  const unitIds = unitsRes.rows.map((u) => u.id);

  const { rows: servers } = await db.query<{ id: string; kind: 'plex' | 'jellyfin' | 'emby' | 'subsonic'; name: string; settings: Record<string, string> }>(
    `select id, kind, name, settings from media_server`,
  );
  const syncedServers: string[] = [];
  let lastError: string | undefined;

  for (const srv of servers) {
    const s = openFields(srv.settings) as Record<string, string>;
    let keys: string[] = [];
    if (workIds.length || unitIds.length) {
      if (srv.kind === 'subsonic') {
        // Subsonic requires song IDs; expand matched albums into their child tracks and combine with directly matched tracks.
        const { rows: mi } = await db.query<{ key: string }>(
          `select distinct t.key from media_item t
           where t.server_id = $1 and t.type = 'track'
             and not (t.key like 'album:%' or t.key like 'artist:%')
             and (
               (t.match = 'matched' and (t.work_id = any ($2::uuid[]) or t.unit_id = any ($3::uuid[])))
               or exists (
                 select 1 from media_item a
                 where a.server_id = t.server_id and a.type = 'album' and a.match = 'matched'
                   and a.work_id = any ($2::uuid[]) and a.key = t.parent_key
               )
             )
           limit 250`,
          [srv.id, workIds, unitIds],
        );
        keys = mi.map((r) => r.key);
      } else {
        const { rows: mi } = await db.query<{ key: string }>(
          `select distinct mi.key from media_item mi
           where mi.server_id = $1
             and (
               (mi.type = 'track' and mi.match = 'matched' and (mi.work_id = any ($2::uuid[]) or mi.unit_id = any ($3::uuid[])))
               or (mi.type = 'track' and exists (
                 select 1 from media_item a
                 where a.server_id = mi.server_id and a.type = 'album' and a.match = 'matched'
                   and a.work_id = any ($2::uuid[]) and a.key = mi.parent_key
               ))
               or (mi.type = 'album' and mi.match = 'matched' and mi.work_id = any ($2::uuid[]) and not exists (
                 select 1 from media_item t
                 where t.server_id = mi.server_id and t.type = 'track'
                   and (
                     (t.match = 'matched' and t.work_id = mi.work_id)
                     or t.parent_key = mi.key
                   )
               ))
             )
           limit 250`,
          [srv.id, workIds, unitIds],
        );
        keys = mi.map((r) => r.key);
      }
    }

    const { rows: [existing] } = await db.query<{ playlist_key: string }>(
      `select playlist_key from music_list_playlist where subscription_id = $1 and server_id = $2`,
      [sub.id, srv.id],
    );

    if (!keys.length) {
      if ((srv.kind === 'jellyfin' || srv.kind === 'emby') && s.url && s.apiKey) {
        const jf = new JellyfinServer({ url: s.url, apiKey: s.apiKey, flavor: srv.kind, fetch: f });
        await flushStaleJellyfinPlaylists(db, sub.id, srv.id, jf, existing?.playlist_key).catch(() => undefined);
      }
      if (!existing?.playlist_key) continue;
      try {
        if (srv.kind === 'plex' && s.url && s.token) {
          await new PlexServer({ url: s.url, token: s.token, fetch: f }).deletePlaylist(existing.playlist_key);
        } else if ((srv.kind === 'jellyfin' || srv.kind === 'emby') && s.url && s.apiKey) {
          await new JellyfinServer({ url: s.url, apiKey: s.apiKey, flavor: srv.kind, fetch: f }).deletePlaylist(existing.playlist_key);
        } else if (srv.kind === 'subsonic' && s.url && s.username && s.password) {
          await new SubsonicServer({ url: s.url, username: s.username, password: s.password, fetch: f }).deletePlaylist(existing.playlist_key);
        } else {
          continue;
        }
        await db.query(`delete from music_list_playlist where subscription_id = $1 and server_id = $2`, [sub.id, srv.id]);
        syncedServers.push(srv.name);
      } catch (err) {
        lastError = `${srv.name}: ${(err as Error).message}`;
      }
      continue;
    }

    try {
      let playlistKey = existing?.playlist_key ?? '';
      if (srv.kind === 'plex' && s.url && s.token && s.machineId) {
        const plex = new PlexServer({ url: s.url, token: s.token, fetch: f });
        if (playlistKey) {
          playlistKey = await plex.replaceAudioPlaylist(playlistKey, s.machineId, keys, { title: sub.title });
        } else {
          playlistKey = await plex.createAudioPlaylist({ machineId: s.machineId, title: sub.title, keys });
        }
      } else if ((srv.kind === 'jellyfin' || srv.kind === 'emby') && s.url && s.apiKey) {
        const jf = new JellyfinServer({ url: s.url, apiKey: s.apiKey, flavor: srv.kind, fetch: f });
        await flushStaleJellyfinPlaylists(db, sub.id, srv.id, jf, playlistKey).catch(() => undefined);
        const oldKey = playlistKey;
        // Create and persist the replacement before deleting the previous playlist so a failed creation preserves it.
        const newKey = await jf.createAudioPlaylist(sub.title, keys);
        if (newKey) {
          await db.query(
            `insert into music_list_playlist (subscription_id, server_id, playlist_key, title, updated_at)
             values ($1, $2, $3, $4, now())
             on conflict (subscription_id, server_id) do update set playlist_key = excluded.playlist_key, title = excluded.title, updated_at = now()`,
            [sub.id, srv.id, newKey, sub.title],
          );
          if (oldKey && oldKey !== newKey) {
            try {
              await jf.deletePlaylist(oldKey);
            } catch {
              await recordStalePlaylistCleanup(db, sub.id, srv.id, oldKey).catch(() => undefined);
            }
          }
          syncedServers.push(srv.name);
        }
        continue;
      } else if (srv.kind === 'subsonic' && s.url && s.username && s.password) {
        const subSrv = new SubsonicServer({ url: s.url, username: s.username, password: s.password, fetch: f });
        playlistKey = await subSrv.savePlaylist({ playlistId: playlistKey || null, name: sub.title, songIds: keys });
      } else {
        continue;
      }
      if (playlistKey) {
        await db.query(
          `insert into music_list_playlist (subscription_id, server_id, playlist_key, title, updated_at)
           values ($1, $2, $3, $4, now())
           on conflict (subscription_id, server_id) do update set playlist_key = excluded.playlist_key, title = excluded.title, updated_at = now()`,
          [sub.id, srv.id, playlistKey, sub.title],
        );
        syncedServers.push(srv.name);
      }
    } catch (err) {
      lastError = `${srv.name}: ${(err as Error).message}`;
    }
  }
  return { synced: syncedServers.length, servers: syncedServers, ...(lastError ? { error: lastError } : {}) };
}

export async function deleteMusicListPlaylists(db: pg.Pool, subscriptionId: string, f?: Fetch): Promise<void> {
  const { rows } = await db.query<{ server_id: string; playlist_key: string; kind: string; settings: Record<string, string> }>(
    `select p.server_id, p.playlist_key, m.kind, m.settings
     from music_list_playlist p join media_server m on m.id = p.server_id
     where p.subscription_id = $1`,
    [subscriptionId],
  );
  for (const r of rows) {
    const s = openFields(r.settings) as Record<string, string>;
    try {
      if (r.kind === 'plex' && s.url && s.token) await new PlexServer({ url: s.url, token: s.token, fetch: f }).deletePlaylist(r.playlist_key);
      else if ((r.kind === 'jellyfin' || r.kind === 'emby') && s.url && s.apiKey) await new JellyfinServer({ url: s.url, apiKey: s.apiKey, flavor: r.kind, fetch: f }).deletePlaylist(r.playlist_key);
      else if (r.kind === 'subsonic' && s.url && s.username && s.password) await new SubsonicServer({ url: s.url, username: s.username, password: s.password, fetch: f }).deletePlaylist(r.playlist_key);
    } catch { /* best-effort cleanup */ }
  }
  const { rows: cleanupRows } = await db.query<{ key: string; value: unknown }>(
    `select key, value from setting where key like $1`,
    [`music.playlist.cleanup:${subscriptionId}:%`],
  );
  for (const cr of cleanupRows) {
    const serverId = cr.key.slice(`music.playlist.cleanup:${subscriptionId}:`.length);
    const { rows: [srv] } = await db.query<{ kind: string; settings: Record<string, string> }>(
      `select kind, settings from media_server where id = $1`,
      [serverId],
    );
    if (srv && (srv.kind === 'jellyfin' || srv.kind === 'emby')) {
      const s = openFields(srv.settings) as Record<string, string>;
      if (s.url && s.apiKey) {
        const jf = new JellyfinServer({ url: s.url, apiKey: s.apiKey, flavor: srv.kind, fetch: f });
        for (const oldKey of Array.isArray(cr.value) ? (cr.value as string[]) : []) {
          await jf.deletePlaylist(oldKey).catch(() => undefined);
        }
      }
    }
    await db.query(`delete from setting where key = $1`, [cr.key]);
  }
  await db.query(`delete from music_list_playlist where subscription_id = $1`, [subscriptionId]);
}

// ---------- 6. Playlist Import Parser (M3U / plain lines / public URL) ----------
export type ParsedPlaylistLine = { artist: string; title: string };

export function parsePlaylistText(raw: string): ParsedPlaylistLine[] {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: ParsedPlaylistLine[] = [];
  const seen = new Set<string>();
  const push = (artist: string, title: string) => {
    const a = artist.trim();
    const t = title.trim();
    if (!t) return;
    const key = `${a.toLowerCase()}::${t.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ artist: a, title: t });
  };
  for (const line of lines) {
    if (line.startsWith('#EXTM3U') || line.startsWith('#EXT-X-')) continue;
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      if (comma < 0) continue;
      const body = line.slice(comma + 1).trim();
      const dash = body.split(/\s+[-–—]\s+/);
      if (dash.length >= 2) push(dash[0]!, dash.slice(1).join(' - '));
      else push('', body);
      continue;
    }
    if (line.startsWith('#') || /^[a-z]+:\/\//i.test(line) || /\.(flac|mp3|m4a|wav|ogg|opus)$/i.test(line)) continue;
    const cleaned = line.replace(/^\d+[.)]\s+/, '').trim();
    const byMatch = /^(.+?)\s+by\s+(.+)$/i.exec(cleaned);
    const dash = cleaned.split(/\s+[-–—]\s+/);
    if (dash.length >= 2) push(dash[0]!, dash.slice(1).join(' - '));
    else if (byMatch) push(byMatch[2]!, byMatch[1]!);
    else push('', cleaned);
  }
  return out.slice(0, 50);
}

const MAX_PLAYLIST_BYTES = 1024 * 1024; // 1 MB
const MAX_PLAYLIST_REDIRECTS = 5;
const PLAYLIST_FETCH_TIMEOUT_MS = 8000;

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.startsWith('0'))) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPublicIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return false; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay anycast
  if (a === 192 && b === 168) return false; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return false; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // Multicast & reserved/broadcast
  return true;
}

function parseIpv6Groups(ip: string): number[] | null {
  if (ip.includes('%')) return null; // Zone index -> link-local
  let working = ip.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon >= 0 && working.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(working.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const full = halves.length === 1 ? left : [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

export function isPublicIp(raw: string): boolean {
  const ip = raw.trim().replace(/^\[|\]$/g, '');
  const ver = isIP(ip);
  if (ver === 4) return isPublicIpv4(ip);
  if (ver === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return false;
    // Allow only Global Unicast (2000::/3), excluding documentation, Teredo/IETF special, and 6to4.
    if ((g[0]! & 0xe000) !== 0x2000) return false;
    if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // 2001:db8::/32 documentation
    if (g[0] === 0x2001 && (g[1]! & 0xfe00) === 0x0000) return false; // 2001::/23 IETF / Teredo / Benchmarking
    if (g[0] === 0x2002) return false; // 2002::/16 6to4
    return true;
  }
  return false;
}

type HostLookup = (hostname: string) => Promise<{ address: string; family: number }[]>;
const defaultHostLookup: HostLookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

async function resolvePublicTarget(u: URL, lookup: HostLookup): Promise<{ address: string; family: 4 | 6 }> {
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http(s) playlist links are supported');
  if (u.username || u.password) throw new Error('Playlist URL must not include credentials');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Private or local playlist URLs are not allowed');
  }
  const ipVer = isIP(host);
  if (ipVer) {
    if (!isPublicIp(host)) throw new Error('Private or local playlist URLs are not allowed');
    return { address: host, family: ipVer as 4 | 6 };
  }
  const addrs = await lookup(host).catch(() => []);
  if (!addrs.length) throw new Error('Could not resolve playlist host');
  for (const a of addrs) {
    if (!isPublicIp(a.address)) throw new Error('Private or local playlist URLs are not allowed');
  }
  const first = addrs[0]!;
  return { address: first.address, family: (first.family === 6 ? 6 : 4) as 4 | 6 };
}

async function readStreamCapped(res: Response, maxBytes: number): Promise<string> {
  const cl = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error('Playlist page is too large');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Playlist page is too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function pinnedRequestOnce(
  u: URL,
  target: { address: string; family: 4 | 6 },
  timeoutMs: number,
  maxBytes: number,
): Promise<{ status: number; contentType: string; location: string | null; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const mod = u.protocol === 'https:' ? https : http;
    const hostNoBrackets = u.hostname.replace(/^\[|\]$/g, '');
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (err?: Error, val?: { status: number; contentType: string; location: string | null; body: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) rejectReq(err);
      else resolveReq(val!);
    };
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: hostNoBrackets,
        port: u.port ? Number(u.port) : undefined,
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        headers: {
          host: u.host,
          'user-agent': UA,
          accept: 'text/html,application/json,text/plain',
          'accept-encoding': 'identity',
        },
        servername: u.protocol === 'https:' && !isIP(hostNoBrackets) ? hostNoBrackets : undefined,
        timeout: Math.max(1, timeoutMs),
        lookup: ((_hostname: string, opts: unknown, cb: (...args: unknown[]) => void) => {
          if (typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all) {
            cb(null, [{ address: target.address, family: target.family }]);
          } else {
            cb(null, target.address, target.family);
          }
        }) as unknown as typeof http.request extends (o: infer O, ...a: never[]) => unknown ? O extends { lookup?: infer L } ? L : never : never,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const ct = String(res.headers['content-type'] ?? '');
        const loc = typeof res.headers.location === 'string' ? res.headers.location : null;
        if (status >= 300 && status < 400 && loc) {
          res.resume();
          res.destroy();
          finish(undefined, { status, contentType: ct, location: loc, body: '' });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          res.destroy();
          finish(new Error(`Couldn’t load playlist page (${status})`));
          return;
        }
        const cl = Number(res.headers['content-length'] ?? '');
        if (Number.isFinite(cl) && cl > maxBytes) {
          res.destroy();
          finish(new Error('Playlist page is too large'));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            finish(new Error('Playlist page is too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish(undefined, { status, contentType: ct, location: null, body: Buffer.concat(chunks, total).toString('utf8') }));
        res.on('error', (err) => finish(err));
      },
    );
    timer = setTimeout(() => {
      req.destroy(new Error('Playlist request timed out'));
    }, Math.max(1, timeoutMs));
    req.on('timeout', () => {
      req.destroy(new Error('Playlist request timed out'));
    });
    req.on('error', (err) => finish(err));
    req.end();
  });
}

export async function fetchPublicPlaylistLines(
  url: string,
  opts: { fetch?: Fetch; lookup?: HostLookup; maxBytes?: number; maxRedirects?: number; timeoutMs?: number } = {},
): Promise<{ name: string | null; tracks: ParsedPlaylistLine[] }> {
  const lookup = opts.lookup ?? defaultHostLookup;
  const maxBytes = opts.maxBytes ?? MAX_PLAYLIST_BYTES;
  const maxRedirects = opts.maxRedirects ?? MAX_PLAYLIST_REDIRECTS;
  const deadline = Date.now() + (opts.timeoutMs ?? PLAYLIST_FETCH_TIMEOUT_MS);

  let current = new URL(url);
  let ct = '';
  let body = '';

  for (let hop = 0; ; hop++) {
    const target = await resolvePublicTarget(current, lookup);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Playlist request timed out');

    if (opts.fetch) {
      const res = await opts.fetch(current.href, {
        headers: { 'user-agent': UA, accept: 'text/html,application/json,text/plain' },
        redirect: 'manual',
        signal: AbortSignal.timeout(remaining),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        await res.body?.cancel().catch(() => undefined);
        if (!loc) throw new Error(`Couldn’t load playlist page (${res.status})`);
        if (hop >= maxRedirects) throw new Error('Too many redirects while loading playlist');
        current = new URL(loc, current);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`Couldn’t load playlist page (${res.status})`);
      }
      ct = res.headers.get('content-type') ?? '';
      body = await readStreamCapped(res, maxBytes);
      break;
    } else {
      const res = await pinnedRequestOnce(current, target, remaining, maxBytes);
      if (res.status >= 300 && res.status < 400 && res.location) {
        if (hop >= maxRedirects) throw new Error('Too many redirects while loading playlist');
        current = new URL(res.location, current);
        continue;
      }
      ct = res.contentType;
      body = res.body;
      break;
    }
  }
  if (ct.includes('audio/mpegurl') || ct.includes('text/plain') || body.trimStart().startsWith('#EXTM3U')) {
    return { name: null, tracks: parsePlaylistText(body) };
  }
  const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(body);
  const name = titleMatch ? titleMatch[1]!.replace(/\s*[-|–]\s*(Spotify|Apple Music|YouTube Music).*$/i, '').trim() : null;
  const tracks: ParsedPlaylistLine[] = [];
  // Extract JSON-LD MusicRecording / ItemList entries when present (Apple Music & public web playlists).
  const ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = ldRe.exec(body)) !== null) {
    try {
      const parsed = JSON.parse(m[1]!) as { track?: unknown[]; itemListElement?: unknown[] };
      const list = Array.isArray(parsed.track) ? parsed.track : Array.isArray(parsed.itemListElement) ? parsed.itemListElement : [];
      for (const entry of list) {
        const item = (entry as { item?: Record<string, unknown> })?.item ?? (entry as Record<string, unknown>);
        const t = typeof item?.name === 'string' ? item.name : '';
        const by = item?.byArtist as { name?: string } | { name?: string }[] | string | undefined;
        const a = typeof by === 'string' ? by : Array.isArray(by) ? by[0]?.name ?? '' : by?.name ?? '';
        if (t) tracks.push({ artist: a, title: t });
      }
    } catch { /* ignore malformed ld+json */ }
  }
  // Spotify embed/page meta descriptions often list "Listen to X on Spotify... Song · Artist".
  if (!tracks.length) {
    const metaRe = /<meta[^>]+name=["']music:song["'][^>]+content=["']([^"']+)["']/gi;
    const songs = [...body.matchAll(metaRe)].length;
    if (songs > 0) {
      const ogTitleRe = /"name":"([^"]{1,120})","type":"track"[\s\S]{0,300}?"artists":\[\{"name":"([^"]{1,120})"/g;
      for (const hit of body.matchAll(ogTitleRe)) tracks.push({ artist: hit[2]!, title: hit[1]! });
    }
  }
  return { name, tracks: tracks.slice(0, 50) };
}

// ---------- 7. Smart Music Auto-Mixes & Full-Track Audio Streaming ----------
export type SmartMixSlug = 'forgotten-favorites' | 'unplayed-albums' | 'new-arrivals' | 'lossless-showcase';

export type SmartMixTrack = {
  workId: string;
  unitId: string | null;
  fileId: string;
  mbid: string | null;
  albumMbid: string | null;
  title: string;
  artistName: string;
  albumTitle: string | null;
  coverUrl: string | null;
  lengthMs: number | null;
  audioFormat: string | null;
};

export type SmartMusicMix = {
  slug: SmartMixSlug;
  title: string;
  description: string;
  trackCount: number;
  artwork: string[];
  tracks: SmartMixTrack[];
};

const SMART_MIX_META: Record<SmartMixSlug, { title: string; description: string }> = {
  'forgotten-favorites': {
    title: 'Forgotten favorites',
    description: 'Tracks you played heavily in the past that haven’t spun in the last 30 days.',
  },
  'unplayed-albums': {
    title: 'Unplayed gems',
    description: 'Music sitting on disk with no listens yet in your connected media-server play history.',
  },
  'new-arrivals': {
    title: 'Freshly added',
    description: 'A quick sampler of the newest albums and songs added to your library.',
  },
  'lossless-showcase': {
    title: 'Lossless showcase',
    description: 'Your highest-fidelity FLAC, ALAC, and WAV tracks ready for critical listening.',
  },
};

const TRACK_PROJECTION = `
  w.id as "workId",
  u.id as "unitId",
  f.id as "fileId",
  coalesce(u.metadata->>'recordingMbid', te.value) as mbid,
  case when w.kind = 'album' then ae.value else w.metadata->>'albumMbid' end as "albumMbid",
  coalesce(u.title, case when w.kind = 'track' then w.title end, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
  coalesce(nullif(w.metadata->>'artistName', ''), 'Unknown artist') as "artistName",
  case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end as "albumTitle",
  coalesce(
    nullif(w.metadata->>'poster_path', ''),
    case
      when w.kind = 'album' and ae.value is not null then 'https://coverartarchive.org/release-group/' || ae.value || '/front-500'
      when nullif(w.metadata->>'albumMbid', '') is not null then 'https://coverartarchive.org/release-group/' || (w.metadata->>'albumMbid') || '/front-500'
    end
  ) as "coverUrl",
  coalesce((u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as "lengthMs",
  coalesce(nullif(f.facts->'mediaInfo'->>'musicFormat', ''), substring(lower(f.path) from '\\.([a-z0-9]+)$')) as "audioFormat"
`;

const TRACK_FROM = `
  from file f
  join work w on w.id = f.work_id
  left join unit u on u.id = f.unit_ids[1]
  left join external_id ae on ae.work_id = w.id and w.kind = 'album' and ae.provider = 'musicbrainz' and ae.namespace = 'release_group' and ae.status = 'current'
  left join external_id te on te.work_id = w.id and w.kind = 'track' and te.provider = 'musicbrainz' and te.namespace = 'recording' and te.status = 'current'
`;

function toSmartMix(slug: SmartMixSlug, tracks: SmartMixTrack[]): SmartMusicMix {
  const artwork: string[] = [];
  const seen = new Set<string>();
  for (const t of tracks) {
    if (!t.coverUrl || seen.has(t.coverUrl)) continue;
    seen.add(t.coverUrl);
    artwork.push(t.coverUrl);
    if (artwork.length >= 4) break;
  }
  return {
    slug,
    title: SMART_MIX_META[slug].title,
    description: SMART_MIX_META[slug].description,
    trackCount: tracks.length,
    artwork,
    tracks,
  };
}

export async function buildSmartMusicMixes(db: pg.Pool, viewerId: string | null): Promise<SmartMusicMix[]> {
  const cutoff = new Date(Date.now() - 30 * 86_400_000);
  const streamable = streamableAudioSql('f');
  const [forgotten, unplayed, arrivals, lossless] = await Promise.all([
    db.query<SmartMixTrack>(
      `with track_plays as (
         select h.work_id, h.unit_id, count(*)::int as plays, max(h.started_at) as last_played
         from play_history h
         where h.media_type = 'track' and h.work_id is not null and ${visibleTo(1)}
         group by h.work_id, h.unit_id
         having max(h.started_at) < $2
       ),
       dedup as (
         select distinct on (f.id) ${TRACK_PROJECTION}, tp.plays, tp.last_played
         ${TRACK_FROM}
         join track_plays tp on tp.work_id = w.id and (tp.unit_id is null or tp.unit_id = u.id)
         where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
           and ${streamable}
         order by f.id, tp.plays desc, tp.last_played asc
       )
       select "workId", "unitId", "fileId", mbid, "albumMbid", title, "artistName", "albumTitle", "coverUrl", "lengthMs", "audioFormat"
       from dedup
       order by plays desc, last_played asc
       limit 25`,
      [viewerId, cutoff],
    ).then((r) => r.rows),
    db.query<SmartMixTrack>(
      `with ranked as (
         select ${TRACK_PROJECTION}, w.added_at,
                row_number() over (partition by w.id order by coalesce((u.numbering->>'disc')::int, 1), coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 999), f.id) as rn
         ${TRACK_FROM}
         where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
           and ${streamable}
           and not exists (
             select 1 from play_history h
             where h.media_type = 'track' and ${visibleTo(1)}
               and (
                 (h.work_id is not null and h.work_id = w.id)
                 or (
                   h.work_id is null
                   and w.kind = 'album'
                   and lower(coalesce(nullif(trim(h.album_title), ''), '')) = lower(trim(w.title))
                   and nullif(trim(w.metadata->>'artistName'), '') is not null
                   and lower(coalesce(nullif(trim(h.show_title), ''), '')) = lower(trim(w.metadata->>'artistName'))
                 )
               )
           )
       )
       select "workId", "unitId", "fileId", mbid, "albumMbid", title, "artistName", "albumTitle", "coverUrl", "lengthMs", "audioFormat"
       from ranked where rn <= 3
       order by added_at desc, rn asc
       limit 25`,
      [viewerId],
    ).then((r) => r.rows),
    db.query<SmartMixTrack>(
      `with ranked as (
         select ${TRACK_PROJECTION}, w.added_at,
                row_number() over (partition by w.id order by coalesce((u.numbering->>'disc')::int, 1), coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 999), f.id) as rn
         ${TRACK_FROM}
         where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
           and ${streamable}
       )
       select "workId", "unitId", "fileId", mbid, "albumMbid", title, "artistName", "albumTitle", "coverUrl", "lengthMs", "audioFormat"
       from ranked where rn <= 3
       order by added_at desc, rn asc
       limit 25`,
    ).then((r) => r.rows),
    db.query<SmartMixTrack>(
      `with candidates as (
         select ${TRACK_PROJECTION},
                coalesce(
                  case when (f.facts->'mediaInfo'->>'audioBitDepth') ~ '^\\d+$' then (f.facts->'mediaInfo'->>'audioBitDepth')::int end,
                  case when (f.facts->>'bitDepth') ~ '^\\d+$' then (f.facts->>'bitDepth')::int end,
                  16
                ) as bit_depth,
                f.size,
                coalesce((u.numbering->>'disc')::int, 1) as disc_num,
                coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 999) as track_num,
                f.id as sort_file_id
         ${TRACK_FROM}
         where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
           and ${streamable}
           and (lower(f.path) like '%.flac' or lower(f.path) like '%.alac' or lower(f.path) like '%.wav' or coalesce((f.facts->>'lossless')::boolean, false))
       ),
       ranked as (
         select *,
                row_number() over (partition by "workId" order by bit_depth desc, size desc, disc_num asc, track_num asc, sort_file_id asc) as rn
         from candidates
       )
       select "workId", "unitId", "fileId", mbid, "albumMbid", title, "artistName", "albumTitle", "coverUrl", "lengthMs", "audioFormat"
       from ranked where rn <= 3
       order by bit_depth desc, size desc, disc_num asc, track_num asc, sort_file_id asc
       limit 25`,
    ).then((r) => r.rows),
  ]);

  return [
    toSmartMix('forgotten-favorites', forgotten),
    toSmartMix('unplayed-albums', unplayed),
    toSmartMix('new-arrivals', arrivals),
    toSmartMix('lossless-showcase', lossless),
  ].filter((m) => m.trackCount > 0);
}

const smartMixSyncLocks = new Map<string, Promise<void>>();

async function withSmartMixServerLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = smartMixSyncLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((r) => { release = r; });
  const tail = prev.then(() => next, () => next);
  smartMixSyncLocks.set(lockKey, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (smartMixSyncLocks.get(lockKey) === tail) smartMixSyncLocks.delete(lockKey);
  }
}

/** Pushes a Smart Music Mix as an audio playlist to all connected Plex / Jellyfin / Emby / Navidrome servers. */
export async function syncSmartMusicMix(
  db: pg.Pool,
  slug: SmartMixSlug,
  viewerId: string | null,
  f?: Fetch,
): Promise<{ slug: SmartMixSlug; title: string; trackCount: number; synced: number; servers: string[]; error?: string }> {
  const mixes = await buildSmartMusicMixes(db, viewerId);
  const mix = mixes.find((m) => m.slug === slug);
  const title = `Muse Mix: ${SMART_MIX_META[slug].title}`;
  if (!mix || !mix.tracks.length) {
    return { slug, title, trackCount: 0, synced: 0, servers: [] };
  }

  const unitIds = [...new Set(mix.tracks.map((t) => t.unitId).filter((v): v is string => Boolean(v)))];
  const standaloneWorkIds = [...new Set(mix.tracks.filter((t) => !t.unitId).map((t) => t.workId))];
  const recordingMbids = [...new Set(mix.tracks.map((t) => t.mbid?.toLowerCase()).filter((v): v is string => Boolean(v)))];

  const { rows: servers } = await db.query<{ id: string; kind: 'plex' | 'jellyfin' | 'emby' | 'subsonic'; name: string; settings: Record<string, string> }>(
    `select id, kind, name, settings from media_server`,
  );
  const syncedServers: string[] = [];
  let lastError: string | undefined;

  for (const srv of servers) {
    const s = openFields(srv.settings) as Record<string, string>;
    const subsonicGuard = srv.kind === 'subsonic' ? `and not (t.key like 'album:%' or t.key like 'artist:%')` : '';
    const { rows: mi } = await db.query<{ key: string; unit_id: string | null; work_id: string | null; rec_mbid: string | null }>(
      `select t.key, t.unit_id, t.work_id,
              (
                select lower(g->>'value')
                from jsonb_array_elements(t.guids) g
                where g->>'provider' = 'musicbrainz' and g->>'namespace' = 'recording'
                  and lower(g->>'value') = any ($4::text[])
                limit 1
              ) as rec_mbid
       from media_item t
       where t.server_id = $1 and t.type = 'track'
         ${subsonicGuard}
         and (
           (t.match = 'matched' and (t.unit_id = any ($2::uuid[]) or (t.unit_id is null and t.work_id = any ($3::uuid[]))))
           or exists (
             select 1 from jsonb_array_elements(t.guids) g
             where g->>'provider' = 'musicbrainz' and g->>'namespace' = 'recording'
               and lower(g->>'value') = any ($4::text[])
           )
         )`,
      [srv.id, unitIds, standaloneWorkIds, recordingMbids],
    );
    const byUnit = new Map<string, string>();
    const byWork = new Map<string, string>();
    const byRec = new Map<string, string>();
    for (const r of mi) {
      if (r.unit_id && !byUnit.has(r.unit_id)) byUnit.set(r.unit_id, r.key);
      if (!r.unit_id && r.work_id && !byWork.has(r.work_id)) byWork.set(r.work_id, r.key);
      if (r.rec_mbid && !byRec.has(r.rec_mbid)) byRec.set(r.rec_mbid, r.key);
    }
    const keys: string[] = [];
    const seenKeys = new Set<string>();
    for (const track of mix.tracks) {
      const key = (track.unitId ? byUnit.get(track.unitId) : byWork.get(track.workId))
        ?? (track.mbid ? byRec.get(track.mbid.toLowerCase()) : undefined);
      if (key && !seenKeys.has(key)) {
        seenKeys.add(key);
        keys.push(key);
      }
    }
    if (!keys.length) continue;

    const settingKey = `music.mix.playlist:${slug}:${srv.id}`;
    await withSmartMixServerLock(settingKey, async () => {
      const saved = await getSetting<{ playlistKey?: string }>(db, settingKey);
      let playlistKey = saved?.playlistKey ?? '';
      try {
        if (srv.kind === 'plex' && s.url && s.token && s.machineId) {
          const plex = new PlexServer({ url: s.url, token: s.token, fetch: f });
          playlistKey = playlistKey
            ? await plex.replaceAudioPlaylist(playlistKey, s.machineId, keys, { title })
            : await plex.createAudioPlaylist({ machineId: s.machineId, title, keys });
        } else if ((srv.kind === 'jellyfin' || srv.kind === 'emby') && s.url && s.apiKey) {
          const jf = new JellyfinServer({ url: s.url, apiKey: s.apiKey, flavor: srv.kind, fetch: f });
          const cleanupScope = `mix:${slug}`;
          const oldKey = playlistKey;
          const newKey = await jf.createAudioPlaylist(title, keys);
          if (newKey) {
            playlistKey = newKey;
            await setSetting(db, settingKey, { playlistKey: newKey, title, updatedAt: new Date().toISOString() });
            if (oldKey && oldKey !== newKey) {
              try {
                await jf.deletePlaylist(oldKey);
              } catch {
                await recordStalePlaylistCleanup(db, cleanupScope, srv.id, oldKey);
              }
            }
            await flushStaleJellyfinPlaylists(db, cleanupScope, srv.id, jf, newKey);
            syncedServers.push(srv.name);
          }
          return;
        } else if (srv.kind === 'subsonic' && s.url && s.username && s.password) {
          const subSrv = new SubsonicServer({ url: s.url, username: s.username, password: s.password, fetch: f });
          playlistKey = await subSrv.savePlaylist({ playlistId: playlistKey || null, name: title, songIds: keys });
        } else {
          return;
        }
        if (playlistKey) {
          await setSetting(db, settingKey, { playlistKey, title, updatedAt: new Date().toISOString() });
          syncedServers.push(srv.name);
        }
      } catch (err) {
        lastError = `${srv.name}: ${(err as Error).message}`;
      }
    });
  }
  return { slug, title, trackCount: mix.trackCount, synced: syncedServers.length, servers: syncedServers, ...(lastError ? { error: lastError } : {}) };
}

export const ALL_SMART_MIX_SLUGS: SmartMixSlug[] = ['forgotten-favorites', 'unplayed-albums', 'new-arrivals', 'lossless-showcase'];

export type SmartMixAutoSyncConfig = {
  enabled: boolean;
  slugs: SmartMixSlug[];
  everyHours: number;
  lastRunAt: string | null;
  lastSummary: string | null;
};

export const DEFAULT_MIX_AUTOSYNC: SmartMixAutoSyncConfig = {
  enabled: false,
  slugs: [...ALL_SMART_MIX_SLUGS],
  everyHours: 24,
  lastRunAt: null,
  lastSummary: null,
};

export async function getSmartMixAutoSyncConfig(db: pg.Pool): Promise<SmartMixAutoSyncConfig> {
  const saved = (await getSetting<Partial<SmartMixAutoSyncConfig>>(db, 'music.mixes.autoSync')) ?? {};
  const validSlugs = Array.isArray(saved.slugs)
    ? saved.slugs.filter((s): s is SmartMixSlug => ALL_SMART_MIX_SLUGS.includes(s as SmartMixSlug))
    : DEFAULT_MIX_AUTOSYNC.slugs;
  const everyHours = Math.max(1, Math.min(168, Number(saved.everyHours) || DEFAULT_MIX_AUTOSYNC.everyHours));
  return {
    enabled: Boolean(saved.enabled),
    slugs: validSlugs.length ? [...new Set(validSlugs)] : [...ALL_SMART_MIX_SLUGS],
    everyHours,
    lastRunAt: typeof saved.lastRunAt === 'string' ? saved.lastRunAt : null,
    lastSummary: typeof saved.lastSummary === 'string' ? saved.lastSummary : null,
  };
}

/** Scheduled worker job: refreshes enabled `Muse Mix:*` playlists on connected Plex / Jellyfin / Emby / Navidrome servers. */
export async function runScheduledSmartMixSync(
  db: pg.Pool,
  f?: Fetch,
  opts: { force?: boolean } = {},
): Promise<{ ran: boolean; syncedMixes: number; totalServerUpdates: number; errors: string[] }> {
  const cfg = await getSmartMixAutoSyncConfig(db);
  if (!opts.force) {
    if (!cfg.enabled) return { ran: false, syncedMixes: 0, totalServerUpdates: 0, errors: [] };
    if (cfg.lastRunAt) {
      const elapsedMs = Date.now() - Date.parse(cfg.lastRunAt);
      if (Number.isFinite(elapsedMs) && elapsedMs < cfg.everyHours * 3_600_000 - 60_000) {
        return { ran: false, syncedMixes: 0, totalServerUpdates: 0, errors: [] };
      }
    }
  }
  let syncedMixes = 0;
  let totalServerUpdates = 0;
  const errors: string[] = [];
  for (const slug of cfg.slugs) {
    const res = await syncSmartMusicMix(db, slug, null, f);
    if (res.synced > 0) {
      syncedMixes++;
      totalServerUpdates += res.synced;
    }
    if (res.error) errors.push(`${slug}: ${res.error}`);
  }
  const summary = errors.length
    ? `Updated ${syncedMixes} ${syncedMixes === 1 ? 'mix' : 'mixes'} (${errors.length} ${errors.length === 1 ? 'error' : 'errors'})`
    : syncedMixes > 0
      ? `Updated ${syncedMixes} ${syncedMixes === 1 ? 'mix' : 'mixes'} across ${totalServerUpdates} server ${totalServerUpdates === 1 ? 'playlist' : 'playlists'}`
      : 'No matching server tracks to sync';
  await setSetting(db, 'music.mixes.autoSync', {
    ...cfg,
    lastRunAt: new Date().toISOString(),
    lastSummary: summary,
  });
  if (syncedMixes > 0) {
    await logActivity(db, { kind: 'playlist-sync', message: `Smart Mix auto-sync: ${summary}` });
  }
  return { ran: true, syncedMixes, totalServerUpdates, errors };
}

// ---------- 8. Routes ----------
export function musicPowerRoutes(app: FastifyInstance, { db, fetch: f, agg }: { db: pg.Pool; fetch?: Fetch; agg?: Aggregator }) {
  const mb = musicBrainz(f);

  /** Full-track audio streaming for owned music files with HTTP Range (206 Partial Content) support. */
  app.get<{ Params: { fileId: string } }>('/api/music/stream/:fileId', {
    schema: { params: { type: 'object', properties: { fileId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    const { rows: [row] } = await db.query<{ path: string }>(
      `select f.path from file f join work w on w.id = f.work_id
       where f.id = $1 and w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'`,
      [req.params.fileId],
    );
    if (!row) return reply.code(404).send({ error: 'Audio file not found' });
    const mime = AUDIO_MIME[extname(row.path).toLowerCase()];
    if (!mime) return reply.code(415).send({ error: 'Unsupported audio format' });

    const st = await stat(row.path).catch(() => null);
    if (!st || !st.isFile()) return reply.code(404).send({ error: 'Audio file missing on disk' });
    const size = st.size;

    reply.header('accept-ranges', 'bytes');
    reply.header('cache-control', 'private, max-age=3600');
    reply.header('content-type', mime);

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (!m || (!m[1] && !m[2])) {
        reply.header('content-range', `bytes */${size}`);
        return reply.code(416).send();
      }
      let start: number;
      let end: number;
      if (!m[1] && m[2]) {
        const suffix = Number(m[2]);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          reply.header('content-range', `bytes */${size}`);
          return reply.code(416).send();
        }
        start = Math.max(0, size - suffix);
        end = size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
        reply.header('content-range', `bytes */${size}`);
        return reply.code(416).send();
      }
      reply.code(206);
      reply.header('content-range', `bytes ${start}-${end}/${size}`);
      reply.header('content-length', String(end - start + 1));
      return reply.send(createReadStream(row.path, { start, end }));
    }

    reply.header('content-length', String(size));
    return reply.send(createReadStream(row.path));
  });

  /** Dynamic Smart Music Auto-Mixes generated from library files & listening history. */
  app.get('/api/music/mixes', async (req) => {
    const viewerId = req.user && !can(req.user, 'admin') ? req.user.id : null;
    const [mixes, srvCount] = await Promise.all([
      buildSmartMusicMixes(db, viewerId),
      db.query<{ n: number }>(`select count(*)::int as n from media_server`).then((r) => r.rows[0]?.n ?? 0),
    ]);
    return { mixes, hasMediaServers: srvCount > 0 };
  });

  /** Admin: push a Smart Music Auto-Mix to all connected Plex / Jellyfin / Emby / Navidrome servers as a playlist. */
  app.post<{ Params: { slug: SmartMixSlug } }>('/api/music/mixes/:slug/sync', {
    schema: {
      params: {
        type: 'object',
        properties: { slug: { enum: ['forgotten-favorites', 'unplayed-albums', 'new-arrivals', 'lossless-showcase'] } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can sync mixes to media servers' });
    return syncSmartMusicMix(db, req.params.slug, null, f);
  });

  /** Admin: sync all enabled Smart Mixes to connected media servers right now. */
  app.post('/api/music/mixes/sync-all', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can sync mixes to media servers' });
    return runScheduledSmartMixSync(db, f, { force: true });
  });

  /** Auto-scheduled Smart Mix playlist sync settings. */
  app.get('/api/settings/music-mixes', async () => getSmartMixAutoSyncConfig(db));
  app.put<{ Body: { enabled?: boolean; slugs?: SmartMixSlug[]; everyHours?: number } }>('/api/settings/music-mixes', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          slugs: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: { enum: ['forgotten-favorites', 'unplayed-albums', 'new-arrivals', 'lossless-showcase'] },
          },
          everyHours: { type: 'integer', minimum: 1, maximum: 168 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can change Smart Mix auto-sync settings' });
    const cur = await getSmartMixAutoSyncConfig(db);
    const next: SmartMixAutoSyncConfig = {
      ...cur,
      ...(req.body.enabled !== undefined ? { enabled: req.body.enabled } : {}),
      ...(req.body.slugs?.length ? { slugs: [...new Set(req.body.slugs)] } : {}),
      ...(req.body.everyHours !== undefined ? { everyHours: req.body.everyHours } : {}),
    };
    await setSetting(db, 'music.mixes.autoSync', next);
    return next;
  });

  /** Records a completed full-track in-app playback into local play_event/play_history (feeds Music Stats, Smart Mixes & ListenBrainz). */
  app.post<{
    Body: {
      fileId: string;
      listenedMs: number;
      durationMs?: number | null;
      title?: string;
      artistName?: string;
      albumTitle?: string | null;
    };
  }>('/api/music/scrobble-play', {
    schema: {
      body: {
        type: 'object',
        required: ['fileId', 'listenedMs'],
        additionalProperties: false,
        properties: {
          fileId: { type: 'string', format: 'uuid' },
          listenedMs: { type: 'integer', minimum: 1000, maximum: 86_400_000 },
          durationMs: { type: ['integer', 'null'], minimum: 0, maximum: 86_400_000 },
          title: { type: 'string', maxLength: 300 },
          artistName: { type: 'string', maxLength: 300 },
          albumTitle: { type: ['string', 'null'], maxLength: 300 },
        },
      },
    },
  }, async (req, reply) => {
    const { rows: [row] } = await db.query<{
      file_id: string; work_id: string; unit_id: string | null; title: string; artist_name: string; album_title: string | null; length_ms: number | null;
    }>(
      `select f.id as file_id, w.id as work_id, u.id as unit_id,
              coalesce(u.title, case when w.kind = 'track' then w.title end, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
              coalesce(nullif(w.metadata->>'artistName', ''), '') as artist_name,
              case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end as album_title,
              coalesce((u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as length_ms
       from file f
       join work w on w.id = f.work_id
       left join unit u on u.id = f.unit_ids[1]
       where f.id = $1 and w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'`,
      [req.body.fileId],
    );
    if (!row) return reply.code(404).send({ error: 'Audio file not found' });

    const durationMs = req.body.durationMs && req.body.durationMs > 0 ? req.body.durationMs : (row.length_ms ?? req.body.listenedMs);
    const minListen = durationMs > 0 ? Math.min(30_000, Math.round(durationMs * 0.5)) : 15_000;
    if (req.body.listenedMs < Math.max(5_000, minListen)) {
      return { recorded: false, reason: 'Track play was too short to scrobble' };
    }

    const title = row.title || req.body.title?.trim() || 'Unknown track';
    const artistName = row.artist_name || req.body.artistName?.trim() || 'Unknown artist';
    const albumTitle = row.album_title ?? req.body.albumTitle?.trim() ?? null;
    const account = req.user ? `muse:${req.user.id}` : 'muse:local';
    const accountName = req.user?.username ?? 'Muse Player';
    const session = `muse:${randomUUID()}`;

    await db.query(
      `insert into play_event (
         server_id, session, item_key, account, account_name, media_type,
         title, show_title, album_title, work_id, unit_id,
         state, position_ms, duration_ms, watched_ms, decision, player, source
       ) values (
         null, $1, $2, $3, $4, 'track',
         $5, $6, $7, $8, $9,
         'stopped', $10, $11, $12, 'direct play', $13::jsonb, 'muse_player'
       )`,
      [
        session, `file:${row.file_id}`, account, accountName,
        title, artistName, albumTitle, row.work_id, row.unit_id,
        req.body.listenedMs, durationMs, req.body.listenedMs,
        JSON.stringify({ title: 'Muse Web Player', product: 'MUSE' }),
      ],
    );
    await refreshPlays(db);

    if (req.user) {
      const lbCfg = await getSetting<{ scrobble?: boolean }>(db, `listenbrainz:${req.user.id}`).catch(() => null);
      if (lbCfg?.scrobble) {
        await enqueue(db, 'listenbrainz-scrobble', {}, { dedupeKey: 'listenbrainz-scrobble', runAfter: new Date(Date.now() + 5_000) }).catch(() => undefined);
      }
    }

    return { recorded: true, workId: row.work_id, unitId: row.unit_id, title, artistName, albumTitle };
  });

  /** Release Radar: new and upcoming releases from artists in your library. */
  app.get('/api/music/radar', async () => musicReleaseRadar(db, f));

  /** Smart Single → Album folding suggestions. */
  app.get('/api/music/fold-suggestions', async () => ({ items: await foldableSingles(db) }));

  /** Complete an album: add the full album, sync tracks, and fold standalone song files into it. */
  app.post<{ Params: { mbid: string } }>('/api/music/albums/:mbid/complete', {
    schema: { params: { type: 'object', properties: { mbid: { type: 'string', pattern: MBID_RE } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can complete albums' });
    const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
    const albumId = await addAlbum(db, mb, req.params.mbid, root?.id, { foldSingles: false });
    await syncAlbumTracks(db, mb, albumId).catch(() => undefined);
    const folded = await foldStandaloneSongsIntoAlbum(db, albumId, req.params.mbid);
    return { albumId, ...folded };
  });

  /** Local `.lrc` sidecar read/write for owned audio files (used by the Lyrics drawer editor & export). */
  app.get<{ Params: { fileId: string } }>('/api/music/lyrics/local/:fileId', {
    schema: { params: { type: 'object', properties: { fileId: { type: 'string', pattern: UUID_RE } } } },
  }, async (req) => {
    const local = await readLocalLrcForFile(db, req.params.fileId);
    return local ?? { found: false, source: 'local', syncedLyrics: null, plainLyrics: null, raw: null, instrumental: false };
  });

  app.put<{ Params: { fileId: string }; Body: { text: string } }>('/api/music/lyrics/local/:fileId', {
    schema: {
      params: { type: 'object', properties: { fileId: { type: 'string', pattern: UUID_RE } } },
      body: { type: 'object', required: ['text'], additionalProperties: false, properties: { text: { type: 'string', minLength: 1, maxLength: 65_536 } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can edit local .lrc sidecar files' });
    const { rows: [fRow] } = await db.query<{ path: string; work_id: string }>(
      `select f.path, f.work_id from file f join work w on w.id = f.work_id where f.id = $1 and w.kind in ('album', 'track')`,
      [req.params.fileId],
    );
    if (!fRow?.path) return reply.code(404).send({ error: 'Audio file not found in library' });
    const text = req.body.text.replace(/\r\n/g, '\n').trim();
    if (!text) return reply.code(400).send({ error: 'Lyrics text cannot be empty' });
    const dest = sidecarLrcPath(fRow.path);
    const tmp = `${dest}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, `${text}\n`, 'utf8');
      await rename(tmp, dest);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      return reply.code(500).send({ error: `Could not write .lrc file: ${(err as Error).message}` });
    }
    const isSynced = /\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]/.test(text);
    return { ok: true, path: dest, isSynced };
  });

  /** Smart Artist / Album / Song Radio: builds an interleaved 25-track queue from library full tracks + ListenBrainz similar artists. */
  app.get<{ Querystring: { artistMbid?: string; artist?: string; title?: string; limit?: number } }>('/api/music/radio', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          artistMbid: { type: 'string', pattern: MBID_RE },
          artist: { type: 'string', maxLength: 200 },
          title: { type: 'string', maxLength: 200 },
          limit: { type: 'integer', minimum: 5, maximum: 50 },
        },
      },
    },
  }, async (req) => {
    const limit = req.query.limit ?? 25;
    const seedArtistMbid = req.query.artistMbid?.toLowerCase() ?? null;
    const seedArtistName = req.query.artist?.trim() ?? '';
    const lb = listenBrainz(f);

    const similarArtists: { mbid: string; name: string }[] = [];
    if (seedArtistMbid) {
      const sim = await cachedJson(
        db,
        `/radio/similar/${seedArtistMbid}`,
        {},
        () => lb.similarArtists(seedArtistMbid, 12),
        'listenbrainz',
      ).catch(() => []);
      for (const a of sim) {
        if (a.artistMbid && a.name) similarArtists.push({ mbid: a.artistMbid.toLowerCase(), name: a.name });
      }
    }

    const candidateArtistNames = [
      ...(seedArtistName ? [seedArtistName] : []),
      ...similarArtists.map((a) => a.name),
    ].filter(Boolean);
    const lowerNames = [...new Set(candidateArtistNames.map((n) => n.toLowerCase()))];

    type RadioTrack = {
      key: string;
      title: string;
      artist: string;
      album: string | null;
      coverUrl: string | null;
      fileId: string | null;
      durationMs: number | null;
      source: 'library' | 'discovery';
    };

    const pool: RadioTrack[] = [];
    const seenTitleArtist = new Set<string>();

    // 1. Owned full-track library files matching seed artist & similar artists
    if (lowerNames.length > 0) {
      const { rows } = await db.query<{
        file_id: string;
        title: string;
        artist_name: string;
        album_title: string | null;
        cover_url: string | null;
        duration_ms: number | null;
      }>(
        `select f.id as file_id,
                coalesce(u.title, w.title) as title,
                coalesce(w.metadata->>'artistName', 'Unknown artist') as artist_name,
                case when w.kind = 'album' then w.title else w.metadata->>'album' end as album_title,
                coalesce(w.metadata->>'poster_path', case when e.value is not null then 'https://coverartarchive.org/release-group/' || e.value || '/front-500' end) as cover_url,
                case when (f.facts->'mediaInfo'->>'durationSec') ~ '^[0-9]+$' then (f.facts->'mediaInfo'->>'durationSec')::int * 1000 else null end as duration_ms
           from file f
           join work w on w.id = f.work_id
           left join unit u on u.id = f.unit_ids[1]
           left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
          where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
            and lower(coalesce(w.metadata->>'artistName', '')) = any ($1::text[])
            and ${streamableAudioSql('f')}
          order by random()
          limit 80`,
        [lowerNames],
      );
      for (const r of rows) {
        const sig = `${r.artist_name.toLowerCase()}|${r.title.toLowerCase()}`;
        if (seenTitleArtist.has(sig)) continue;
        seenTitleArtist.add(sig);
        pool.push({
          key: `radio-file-${r.file_id}`,
          title: r.title,
          artist: r.artist_name,
          album: r.album_title,
          coverUrl: r.cover_url,
          fileId: r.file_id,
          durationMs: r.duration_ms,
          source: 'library',
        });
      }
    }

    // 2. Discovery top-up via ListenBrainz top recordings for seed + top similar artists
    if (pool.length < limit) {
      const lookupMbids = [
        ...(seedArtistMbid ? [{ mbid: seedArtistMbid, name: seedArtistName || 'Artist' }] : []),
        ...similarArtists.slice(0, 6),
      ];
      const topGroups = await Promise.all(
        lookupMbids.map(async (a) => ({
          artist: a,
          recs: await cachedJson(db, `/radio/top/${a.mbid}`, {}, () => lb.artistTopRecordings(a.mbid, 6), 'listenbrainz').catch(() => []),
        })),
      );
      for (const g of topGroups) {
        for (const rec of g.recs) {
          const title = rec.title?.trim();
          const artist = rec.artistName?.trim() || g.artist.name;
          if (!title || !artist) continue;
          const sig = `${artist.toLowerCase()}|${title.toLowerCase()}`;
          if (seenTitleArtist.has(sig)) continue;
          seenTitleArtist.add(sig);
          pool.push({
            key: `radio-lb-${rec.recordingMbid || sig}`,
            title,
            artist,
            album: rec.releaseName ?? null,
            coverUrl: rec.caaReleaseMbid ? CAA_RELEASE_COVER(rec.caaReleaseMbid) : null,
            fileId: null,
            durationMs: rec.lengthMs ?? null,
            source: 'discovery',
          });
        }
      }
    }

    const interleaved = interleaveRadioTracks(pool, limit);
    return {
      seedLabel: req.query.title ? `${req.query.title} Radio` : seedArtistName ? `${seedArtistName} Radio` : 'Muse Radio',
      totalTracks: interleaved.length,
      ownedCount: interleaved.filter((t) => t.source === 'library').length,
      tracks: interleaved,
    };
  });

  /** One-click Lossless (FLAC) upgrade: admins/auto-approve switch target to lossless & search now; requesters open a lossless upgrade request. */
  app.post<{ Params: { id: string } }>('/api/music/albums/:id/upgrade-lossless', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', pattern: UUID_RE } } } },
  }, async (req, reply) => {
    const canSearch = !req.user || can(req.user, 'admin') || can(req.user, 'auto_approve');
    if (!canSearch && !can(req.user, 'request')) {
      return reply.code(403).send({ error: 'You do not have permission to request lossless upgrades' });
    }
    const { rows: [work] } = await db.query<{ id: string; kind: string; title: string; target_id: string | null }>(
      `select id, kind, title, target_id from work where id = $1 and kind in ('album', 'track') and status = 'active'`,
      [req.params.id],
    );
    if (!work) return reply.code(404).send({ error: 'Album or track not found in library' });

    if (canSearch) {
      const { rows: [losslessTarget] } = await db.query<{ id: string; name: string }>(
        `select id, name from quality_target
          where (lower(name) ~ '(hi-?res|lossless|flac|24-?bit)' or config->>'mediaType' = 'music')
          order by
            case when lower(name) ~ '(hi-?res|24-?bit)' then 0
                 when lower(name) ~ '(lossless|flac)' then 1
                 else 2 end,
            is_default desc
          limit 1`,
      );
      await db.query(
        `update work
            set monitored = true,
                target_id = coalesce($2::uuid, target_id),
                metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{losslessUpgradeRequestedAt}', to_jsonb(now()::text), true)
          where id = $1`,
        [work.id, losslessTarget?.id ?? null],
      );
      await enqueue(db, 'search', { workId: work.id, upgrade: true, lossless: true });
      await logActivity(db, {
        kind: 'music.lossless_upgrade',
        workId: work.id,
        message: losslessTarget ? `Queued lossless upgrade search for “${work.title}” (${losslessTarget.name})` : `Queued lossless upgrade search for “${work.title}”`,
      });
      publish('activity', { kind: 'music.lossless_upgrade', workId: work.id });
      return { ok: true, mode: 'searching' as const, workId: work.id, targetName: losslessTarget?.name ?? null };
    }

    const { rows: [existing] } = await db.query<{ id: string }>(
      `select id from request where work_id = $1 and status = 'pending' and note ilike '%lossless%' limit 1`,
      [work.id],
    );
    if (existing) {
      return { ok: true, mode: 'requested' as const, workId: work.id, requestId: existing.id, alreadyRequested: true };
    }
    const { rows: [created] } = await db.query<{ id: string }>(
      `insert into request (work_id, user_id, status, note) values ($1, $2, 'pending', 'Lossless (FLAC) quality upgrade requested') returning id`,
      [work.id, req.user?.id ?? null],
    );
    await logActivity(db, { kind: 'request.created', workId: work.id, message: `${req.user?.username ?? 'Someone'} requested a lossless upgrade for “${work.title}”` });
    publish('activity', { kind: 'request.created', workId: work.id });
    return reply.code(201).send({ ok: true, mode: 'requested' as const, workId: work.id, requestId: created!.id, alreadyRequested: false });
  });

  /** Music Health Audit: incomplete albums, lossy upgrade candidates, missing cover art, unmatched audio, foldable singles. */
  app.get('/api/music/health', async () => {
    const [incomplete, lossy, missingCoverRows, unmatched, foldable] = await Promise.all([
      db.query<{ id: string; title: string; artistName: string | null; mbid: string | null; year: number | null; have: number; total: number }>(
        `select w.id, w.title, w.metadata->>'artistName' as "artistName", e.value as mbid, w.year,
                (select count(distinct u.id) from unit u join file f on f.work_id = w.id and u.id = any (f.unit_ids) where u.work_id = w.id and u.kind = 'track')::int as have,
                (select count(*) from unit u where u.work_id = w.id and u.kind = 'track')::int as total
         from work w
         left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
         where w.kind = 'album' and w.added_at is not null and w.status = 'active'
           and exists (select 1 from file f where f.work_id = w.id)
         order by w.title`,
      ).then((r) => r.rows.filter((a) => a.total > 0 && a.have > 0 && a.have < a.total)),
      db.query<{ id: string; kind: string; title: string; artistName: string | null; mbid: string | null; year: number | null; format: string; size: number }>(
        `select w.id, w.kind, w.title, w.metadata->>'artistName' as "artistName", e.value as mbid, w.year,
                coalesce(nullif(min(f.facts->'mediaInfo'->>'musicFormat'), ''), substring(lower(min(f.path)) from '\\.([a-z0-9]+)$')) as format,
                sum(f.size)::float8 as size
         from work w join file f on f.work_id = w.id
         left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.status = 'current'
         where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
           and not (lower(f.path) like '%.flac' or lower(f.path) like '%.alac' or lower(f.path) like '%.wav' or coalesce((f.facts->>'lossless')::boolean, false))
         group by w.id, e.value
         order by sum(f.size) desc limit 100`,
      ).then((r) => r.rows),
      db.query<{ id: string; title: string; artistName: string | null; mbid: string; path: string }>(
        `select w.id, w.title, w.metadata->>'artistName' as "artistName", e.value as mbid, w.path
         from work w join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
         where w.kind = 'album' and w.added_at is not null and w.status = 'active' and w.path is not null
           and exists (select 1 from file f where f.work_id = w.id)
         limit 120`,
      ).then(async (r) => {
        const out: typeof r.rows = [];
        for (const row of r.rows) {
          if (!(await fileExists(join(row.path, 'cover.jpg'))) && !(await fileExists(join(row.path, 'folder.jpg')))) out.push(row);
        }
        return out;
      }),
      db.query<{ workId: string; title: string; artistName: string | null; mbid: string | null; count: number; samplePath: string }>(
        `select w.id as "workId", w.title, w.metadata->>'artistName' as "artistName", e.value as mbid,
                count(f.id)::int as count, min(f.path) as "samplePath"
         from file f join work w on w.id = f.work_id
         left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.status = 'current'
         where w.kind = 'album' and w.added_at is not null and w.status = 'active' and cardinality(f.unit_ids) = 0
         group by w.id, e.value order by count(f.id) desc limit 50`,
      ).then((r) => r.rows),
      foldableSingles(db),
    ]);
    return {
      incompleteAlbums: incomplete,
      lossyAlbums: lossy,
      missingCover: missingCoverRows,
      unmatchedAudio: unmatched,
      foldableSingles: foldable,
      acoustIdReady: Boolean(envFingerprinter(f, agg)),
    };
  });

  /** Admin: fetch cover.jpg from Cover Art Archive for albums missing local folder artwork. */
  app.post<{ Body?: { workIds?: string[] } }>('/api/music/health/fetch-covers', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can fetch cover art' });
    const ids = req.body?.workIds;
    const { rows } = await db.query<{ id: string; path: string; mbid: string }>(
      `select w.id, w.path, e.value as mbid from work w
       join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
       where w.kind = 'album' and w.path is not null and ($1::uuid[] is null or w.id = any ($1::uuid[])) limit 100`,
      [ids?.length ? ids : null],
    );
    let saved = 0;
    for (const r of rows) {
      if (await fetchCoverArtFile(r.path, r.mbid, f ?? fetch)) saved++;
    }
    return { checked: rows.length, saved };
  });

  /** Admin: run AcoustID fingerprinting & track mapping on an album with unmatched audio files. */
  app.post<{ Params: { id: string } }>('/api/music/health/fingerprint/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can identify audio files' });
    await mapMusicFiles(db, req.params.id, envFingerprinter(f, agg));
    const { rows: [remaining] } = await db.query<{ n: number }>(`select count(*)::int as n from file where work_id = $1 and cardinality(unit_ids) = 0`, [req.params.id]);
    return { ok: true, unmatchedRemaining: remaining?.n ?? 0 };
  });

  /** Music Post-Processing settings (auto-tag, cover.jpg, .lrc lyrics on import). */
  app.get('/api/settings/music-postprocess', async () => getMusicPostProcessConfig(db));
  app.put<{ Body: Partial<MusicPostProcessConfig> }>('/api/settings/music-postprocess', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          writeTags: { type: 'boolean' },
          fetchCoverArt: { type: 'boolean' },
          fetchLyrics: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can update music import settings' });
    const { rows: [row] } = await db.query<{ value: Partial<MusicPostProcessConfig> }>(
      `insert into setting (key, value) values ($1, $2::jsonb)
       on conflict (key) do update set value = (
         case when jsonb_typeof(setting.value) = 'object' then setting.value else '{}'::jsonb end
       ) || excluded.value
       returning value`,
      ['music.postprocess', JSON.stringify(req.body ?? {})],
    );
    return { ...DEFAULT_POSTPROCESS, ...(row?.value ?? {}) };
  });

  /** Trigger ListenBrainz scrobble sync now for the signed-in user. */
  app.post('/api/me/listenbrainz/scrobble', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const res = await syncListenBrainzScrobbles(db, f, req.user.id);
    return res;
  });

  /** Import a playlist from M3U text, plain "Artist - Song" lines, or a public playlist URL and match tracks on MusicBrainz. */
  app.post<{ Body: { text?: string; url?: string } }>('/api/music/playlists/import', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', maxLength: 50_000 },
          url: { type: 'string', maxLength: 1000 },
        },
      },
    },
  }, async (req, reply) => {
    let title: string | null = null;
    let parsed: ParsedPlaylistLine[] = [];
    if (req.body.url?.trim()) {
      if (!req.user) return reply.code(401).send({ error: 'Sign in as an admin to import a playlist from a URL' });
      if (!req.user.roles.includes('admin')) return reply.code(403).send({ error: 'Admin access required for URL import' });
      try {
        const fetched = await fetchPublicPlaylistLines(req.body.url.trim());
        title = fetched.name;
        parsed = fetched.tracks;
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
    } else if (req.body.text?.trim()) {
      parsed = parsePlaylistText(req.body.text);
    } else {
      return reply.code(400).send({ error: 'Paste track lines (M3U or “Artist - Song”) or a playlist URL' });
    }
    if (!parsed.length) return reply.code(400).send({ error: 'No tracks found. Try pasting “Artist - Song” lines or M3U text.' });

    const matched: {
      query: ParsedPlaylistLine;
      match: (MusicCard & { albumTitle: string | null; albumMbid: string | null; lengthMs: number | null }) | null;
    }[] = [];

    // Cap live MusicBrainz lookups per import to 20 so the UI answers promptly.
    const batch = parsed.slice(0, 20);
    const rawMatches: {
      query: ParsedPlaylistLine;
      hit: { kind: 'track'; mbid: string; title: string; artistName: string | null; artistMbid: string | null; albumTitle: string | null; albumMbid: string | null; year: number | null; lengthMs: number | null; coverUrl: string | null } | null;
    }[] = [];

    for (const line of batch) {
      const q = line.artist ? `recording:"${line.title.replace(/"/g, '')}" AND artist:"${line.artist.replace(/"/g, '')}"` : line.title;
      const hits = await mb.searchRecordings(q, { limit: 3 }).catch(() => []);
      const best = hits[0] ?? (line.artist ? (await mb.searchRecordings(`${line.artist} ${line.title}`, { limit: 2 }).catch(() => []))[0] : undefined);
      if (best) {
        const rel = pickPrimaryRelease(best.releases);
        const albumMbid = rel?.releaseGroupMbid ?? null;
        const dt = best.firstReleaseDate ?? rel?.date ?? null;
        rawMatches.push({
          query: line,
          hit: {
            kind: 'track',
            mbid: best.mbid,
            title: best.title,
            artistName: best.artistCredit ?? (line.artist || null),
            artistMbid: best.artistMbid ?? null,
            albumTitle: rel?.title ?? null,
            albumMbid,
            year: dt ? Number(dt.slice(0, 4)) || null : null,
            lengthMs: best.lengthMs,
            coverUrl: albumMbid ? COVER(albumMbid) : null,
          },
        });
      } else {
        rawMatches.push({ query: line, hit: null });
      }
    }

    const toAnnotate = rawMatches.map((r) => r.hit).filter((h): h is NonNullable<typeof h> => Boolean(h));
    const annotated = await annotateMusicCards(db, toAnnotate);
    const byMbid = new Map(annotated.map((a) => [a.mbid.toLowerCase(), a]));
    for (const r of rawMatches) {
      matched.push({
        query: r.query,
        match: r.hit ? (byMbid.get(r.hit.mbid.toLowerCase()) ?? { ...r.hit, inLibrary: false, workId: null, status: 'none' }) : null,
      });
    }
    return {
      title,
      totalParsed: parsed.length,
      processed: batch.length,
      matchedCount: matched.filter((m) => m.match).length,
      items: matched,
    };
  });

  /** Music Stats & Listening Insights: top artists/albums/tracks, lossless vs lossy breakdown, unplayed albums. */
  app.get<{ Querystring: { days?: number } }>('/api/stats/music', {
    schema: { querystring: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 3650 } } } },
  }, async (req) => {
    const days = req.query.days ?? 365;
    const since = new Date(Date.now() - days * 86_400_000);
    const viewerId = can(req.user, 'admin') ? null : req.user!.id;
    const [totals, formats, topArtists, topAlbums, topTracks, unplayed, listenTotals] = await Promise.all([
      db.query<{ artists: number; albums: number; songs: number; files: number; bytes: number }>(
        `select
           (select count(*)::int from work where kind = 'artist' and added_at is not null and status = 'active') as artists,
           (select count(*)::int from work where kind = 'album' and added_at is not null and status = 'active') as albums,
           (select count(*)::int from work where kind = 'track' and added_at is not null and status = 'active') as songs,
           (select count(*)::int from file f join work w on w.id = f.work_id where w.kind in ('album', 'track')) as files,
           (select coalesce(sum(f.size), 0)::float8 from file f join work w on w.id = f.work_id where w.kind in ('album', 'track')) as bytes`,
      ).then((r) => r.rows[0]!),
      db.query<{ format: string; lossless: boolean; files: number; bytes: number }>(
        `select
           case
             when coalesce((f.facts->>'bitDepth')::int, 0) >= 24 and lower(f.path) like '%.flac' then '24-bit FLAC'
             when lower(f.path) like '%.flac' then 'FLAC'
             when lower(f.path) like '%.alac' then 'ALAC'
             when lower(f.path) like '%.wav' then 'WAV'
             when lower(f.path) like '%.mp3' then 'MP3'
             when lower(f.path) like '%.m4a' then 'AAC'
             when lower(f.path) like '%.opus' then 'Opus'
             when lower(f.path) like '%.ogg' then 'OGG'
             else upper(coalesce(nullif(f.facts->'mediaInfo'->>'musicFormat', ''), 'Other'))
           end as format,
           bool_or(lower(f.path) like '%.flac' or lower(f.path) like '%.alac' or lower(f.path) like '%.wav' or coalesce((f.facts->>'lossless')::boolean, false)) as lossless,
           count(*)::int as files,
           coalesce(sum(f.size), 0)::float8 as bytes
         from file f join work w on w.id = f.work_id
         where w.kind in ('album', 'track')
         group by 1 order by count(*) desc`,
      ).then((r) => r.rows),
      db.query<{ name: string; plays: number; minutes: number }>(
        `select coalesce(nullif(h.show_title, ''), 'Unknown artist') as name, count(*)::int as plays,
                round(coalesce(sum(h.watched_ms), 0) / 60000.0)::int as minutes
         from play_history h where h.media_type = 'track' and h.started_at >= $1 and ${visibleTo(2)}
         group by 1 order by plays desc, minutes desc limit 12`,
        [since, viewerId],
      ).then((r) => r.rows),
      db.query<{ title: string; artist: string | null; plays: number; minutes: number }>(
        `select coalesce(max(case when w.kind = 'album' then w.title end), max(nullif(h.album_title, '')), 'Singles') as title,
                coalesce(max(case when w.kind = 'album' then w.metadata->>'artistName' end), max(nullif(h.show_title, ''))) as artist,
                count(*)::int as plays,
                round(coalesce(sum(h.watched_ms), 0) / 60000.0)::int as minutes
         from play_history h
         left join work w on w.id = h.work_id
         where h.media_type = 'track' and h.started_at >= $1 and ${visibleTo(2)}
         group by
           case
             when w.kind = 'album' then 'work:' || w.id::text
             else 'meta:' || lower(coalesce(nullif(trim(h.show_title), ''), '')) || '::' || lower(coalesce(nullif(trim(h.album_title), ''), 'singles'))
           end
         order by plays desc, minutes desc limit 12`,
        [since, viewerId],
      ).then((r) => r.rows),
      db.query<{ title: string; artist: string | null; album: string | null; plays: number; minutes: number }>(
        `select coalesce(max(u.title), max(case when w.kind = 'track' then w.title end), max(h.title)) as title,
                coalesce(max(w.metadata->>'artistName'), max(nullif(h.show_title, ''))) as artist,
                coalesce(max(case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end), max(nullif(h.album_title, ''))) as album,
                count(*)::int as plays,
                round(coalesce(sum(h.watched_ms), 0) / 60000.0)::int as minutes
         from play_history h
         left join unit u on u.id = h.unit_id
         left join work w on w.id = h.work_id
         where h.media_type = 'track' and h.started_at >= $1 and ${visibleTo(2)}
         group by
           case
             when h.unit_id is not null then 'unit:' || h.unit_id::text
             when w.kind = 'track' then 'work:' || w.id::text
             else 'meta:' || lower(coalesce(nullif(trim(h.show_title), ''), '')) || '::' || lower(coalesce(nullif(trim(h.album_title), ''), '')) || '::' || lower(coalesce(nullif(trim(h.title), ''), ''))
           end
         order by plays desc, minutes desc limit 15`,
        [since, viewerId],
      ).then((r) => r.rows),
      db.query<{ id: string; title: string; artistName: string | null; mbid: string | null; year: number | null; bytes: number; addedAt: string }>(
        `select w.id, w.title, w.metadata->>'artistName' as "artistName", e.value as mbid, w.year,
                sum(f.size)::float8 as bytes, w.added_at as "addedAt"
         from work w join file f on f.work_id = w.id
         left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
         where w.kind = 'album' and w.added_at is not null and w.status = 'active'
           and not exists (
             select 1 from play_history h where h.media_type = 'track'
               and ${visibleTo(1)}
               and (
                 (h.work_id is not null and h.work_id = w.id)
                 or (
                   h.work_id is null
                   and lower(coalesce(nullif(trim(h.album_title), ''), '')) = lower(trim(w.title))
                   and nullif(trim(w.metadata->>'artistName'), '') is not null
                   and lower(coalesce(nullif(trim(h.show_title), ''), '')) = lower(trim(w.metadata->>'artistName'))
                 )
               )
           )
         group by w.id, e.value order by sum(f.size) desc limit 10`,
        [viewerId],
      ).then((r) => r.rows),
      db.query<{ plays: number; minutes: number; listeners: number }>(
        `select count(*)::int as plays, round(coalesce(sum(h.watched_ms), 0) / 60000.0)::int as minutes,
                count(distinct coalesce(h.account, h.account_name))::int as listeners
         from play_history h where h.media_type = 'track' and h.started_at >= $1 and ${visibleTo(2)}`,
        [since, viewerId],
      ).then((r) => r.rows[0]!),
    ]);

    const losslessFiles = formats.filter((x) => x.lossless).reduce((s, x) => s + x.files, 0);
    const totalFiles = formats.reduce((s, x) => s + x.files, 0);
    return {
      days,
      totals,
      listening: listenTotals,
      losslessPct: totalFiles ? Math.round((100 * losslessFiles) / totalFiles) : 0,
      formats,
      topArtists,
      topAlbums,
      topTracks,
      unplayedAlbums: unplayed,
    };
  });
}
