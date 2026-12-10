// Music Power Suite: Release Radar, Music Health Audit, Auto-Tag/Cover/Lyrics Post-Processing,
// Smart Single→Album Folding, Playlist Import (M3U/Text/URL), ListenBrainz Scrobbling,
// Media Server Playlist Sync (Plex/Jellyfin/Navidrome), and Music Stats.
import { execFile } from 'node:child_process';
import { access, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { cachedJson } from '@muse/cache';
import { LrcLib, type Fetch } from '@muse/metadata';
import { JellyfinServer, PlexServer, SubsonicServer } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { getSetting, logActivity, setSetting } from './jobs.ts';
import { addAlbum, CAA_RELEASE_COVER, COVER, envFingerprinter, listenBrainz, mapMusicFiles, musicBrainz, pickPrimaryRelease, syncAlbumTracks } from './music.ts';
import { annotateMusicCards, type MusicCard } from './music-discover.ts';
import { openFields } from './secrets.ts';
import { sendNotification } from './routes-people.ts';

const execFileP = promisify(execFile);
const UA = 'MUSE/0.1 ( https://github.com/muse-media )';
const MBID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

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

/** Fetches cover.jpg from Cover Art Archive into a music folder if missing. Returns true if written. */
export async function fetchCoverArtFile(folder: string, releaseGroupMbid: string, f: Fetch = fetch): Promise<boolean> {
  if (!folder || !releaseGroupMbid) return false;
  const dest = join(folder, 'cover.jpg');
  if (await fileExists(dest)) return false;
  try {
    const res = await f(COVER(releaseGroupMbid), { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
    if (!res.ok) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 512) return false;
    await writeFile(dest, buf);
    return true;
  } catch {
    return false;
  }
}

/** Writes canonical metadata tags using ffmpeg (stream copy, atomic replace) when ffmpeg is available. */
async function writeAudioTags(filePath: string, meta: Record<string, string | null | undefined>): Promise<boolean> {
  const args = ['-y', '-v', 'error', '-i', filePath, '-map', '0', '-c', 'copy'];
  for (const [k, v] of Object.entries(meta)) {
    if (v && v.trim()) args.push('-metadata', `${k}=${v.trim()}`);
  }
  const tmp = `${filePath}.muse-tag${extname(filePath)}`;
  args.push(tmp);
  try {
    await execFileP('ffmpeg', args, { timeout: 15_000 });
    await rename(tmp, filePath);
    return true;
  } catch {
    return false;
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
          await writeFile(lrcPath, text, 'utf8').catch(() => undefined);
          out.lyrics++;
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
      if (ok) out.tagged++;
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
  const { rows: singles } = await db.query<{ id: string; title: string }>(
    `select id, title from work
     where kind = 'track' and added_at is not null and status = 'active'
       and lower(metadata->>'albumMbid') = lower($1)`,
    [albumMbid],
  );
  if (!singles.length) return { foldedSongs: 0, movedFiles: 0 };
  const ids = singles.map((s) => s.id);
  const moved = await db.query(`update file set work_id = $1, unit_ids = '{}' where work_id = any ($2::uuid[])`, [albumWorkId, ids]);
  await db.query(`update work set added_at = null, monitored = false, updated_at = now() where id = any ($1::uuid[])`, [ids]);
  if (moved.rowCount) await mapMusicFiles(db, albumWorkId).catch(() => undefined);
  await logActivity(db, { kind: 'imported', workId: albumWorkId, message: `Folded ${singles.length} individual ${singles.length === 1 ? 'song' : 'songs'} into the full album` });
  return { foldedSongs: singles.length, movedFiles: moved.rowCount ?? 0 };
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
    await db.query(`insert into music_radar_seen (mbid) values ($1) on conflict do nothing`, [key]);
    await logActivity(db, { kind: 'added', workId: rel.workId ?? undefined, message: `New release from ${rel.artistName}: ${rel.title}` });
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
    const { rows: [u] } = await db.query<{ username: string; plex_id: string | null; jellyfin_id: string | null }>(
      `select username, plex_id, jellyfin_id from app_user where id = $1`,
      [userId],
    );
    if (!u) continue;
    const { rows: plays } = await db.query<{
      play_key: string; started_at: Date; title: string; show_title: string | null; album_title: string | null; duration_ms: number | null; recording_mbid: string | null;
    }>(
      `select (p.server_id::text || ':' || coalesce(p.account, '') || ':' || p.item_key || ':' || extract(epoch from p.started_at)::bigint::text) as play_key,
              p.started_at, p.title, p.show_title, p.album_title, p.duration_ms,
              coalesce(u.metadata->>'recordingMbid', e.value) as recording_mbid
       from play_history p
       left join unit u on u.id = p.unit_id
       left join external_id e on e.work_id = p.work_id and e.provider = 'musicbrainz' and e.namespace = 'recording' and e.status = 'current'
       where p.media_type = 'track' and p.complete
         and (p.account = $2 or p.account = $3 or lower(p.account_name) = lower($4))
         and not exists (
           select 1 from listenbrainz_scrobble s
           where s.user_id = $1 and s.play_key = (p.server_id::text || ':' || coalesce(p.account, '') || ':' || p.item_key || ':' || extract(epoch from p.started_at)::bigint::text)
         )
       order by p.started_at asc limit 200`,
      [userId, u.plex_id ?? '', u.jellyfin_id ?? '', u.username],
    );
    if (!plays.length) continue;
    try {
      const batch = plays.filter((p) => p.show_title && p.title).map((p) => ({
        listenedAt: Math.floor(p.started_at.getTime() / 1000),
        artistName: p.show_title!,
        trackName: p.title,
        releaseName: p.album_title,
        recordingMbid: p.recording_mbid,
        durationMs: p.duration_ms,
      }));
      if (batch.length) {
        await lb.submitListens(opened.token, batch);
        await db.query(
          `insert into listenbrainz_scrobble (user_id, play_key) select $1, unnest($2::text[]) on conflict do nothing`,
          [userId, plays.map((p) => p.play_key)],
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
export async function syncMusicListPlaylists(
  db: pg.Pool,
  sub: { id: string; title: string; options: { syncPlaylist?: boolean } },
  items: { kind: 'artist' | 'album' | 'track'; mbid: string }[],
  f?: Fetch,
): Promise<{ synced: number; servers: string[]; error?: string }> {
  if (!sub.options?.syncPlaylist) return { synced: 0, servers: [] };
  const albumMbids = items.filter((i) => i.kind === 'album').map((i) => i.mbid.toLowerCase());
  const trackMbids = items.filter((i) => i.kind === 'track').map((i) => i.mbid.toLowerCase());
  const artistMbids = items.filter((i) => i.kind === 'artist').map((i) => i.mbid.toLowerCase());

  // Resolve local work IDs matching this list (albums, standalone songs, or artists' albums).
  const { rows: works } = await db.query<{ id: string }>(
    `select distinct w.id from work w
     join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.status = 'current'
     where w.added_at is not null and w.status = 'active'
       and (
         (e.namespace = 'release_group' and lower(e.value) = any ($1::text[]))
         or (e.namespace = 'recording' and lower(e.value) = any ($2::text[]))
         or (e.namespace = 'artist' and lower(e.value) = any ($3::text[]))
       )`,
    [albumMbids, trackMbids, artistMbids],
  );
  const workIds = works.map((w) => w.id);
  if (!workIds.length) return { synced: 0, servers: [] };

  const { rows: servers } = await db.query<{ id: string; kind: 'plex' | 'jellyfin' | 'emby' | 'subsonic'; name: string; settings: Record<string, string> }>(
    `select id, kind, name, settings from media_server where enabled`,
  );
  const syncedServers: string[] = [];
  let lastError: string | undefined;

  for (const srv of servers) {
    const s = openFields(srv.settings) as Record<string, string>;
    const { rows: mi } = await db.query<{ key: string }>(
      `select distinct mi.key from media_item mi
       where mi.server_id = $1 and mi.match = 'matched' and mi.work_id = any ($2::uuid[])
         and mi.type in ('track', 'album')
       limit 250`,
      [srv.id, workIds],
    );
    const keys = mi.map((r) => r.key);
    if (!keys.length) continue;

    const { rows: [existing] } = await db.query<{ playlist_key: string }>(
      `select playlist_key from music_list_playlist where subscription_id = $1 and server_id = $2`,
      [sub.id, srv.id],
    );
    try {
      let playlistKey = existing?.playlist_key ?? '';
      if (srv.kind === 'plex' && s.url && s.token && s.machineId) {
        const plex = new PlexServer({ url: s.url, token: s.token, fetch: f });
        if (playlistKey) {
          await plex.replaceAudioPlaylist(playlistKey, s.machineId, keys);
        } else {
          playlistKey = await plex.createAudioPlaylist({ machineId: s.machineId, title: sub.title, keys });
        }
      } else if ((srv.kind === 'jellyfin' || srv.kind === 'emby') && s.url && s.apiKey) {
        const jf = new JellyfinServer({ url: s.url, apiKey: s.apiKey, flavor: srv.kind, fetch: f });
        if (playlistKey) await jf.deletePlaylist(playlistKey).catch(() => undefined);
        playlistKey = await jf.createAudioPlaylist(sub.title, keys);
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

async function fetchPublicPlaylistLines(url: string, f: Fetch = fetch): Promise<{ name: string | null; tracks: ParsedPlaylistLine[] }> {
  const u = new URL(url);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http(s) playlist links are supported');
  const res = await f(u.href, { headers: { 'user-agent': UA, accept: 'text/html,application/json,text/plain' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Couldn’t load playlist page (${res.status})`);
  const ct = res.headers.get('content-type') ?? '';
  const body = await res.text();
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

// ---------- 7. Routes ----------
export function musicPowerRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  const mb = musicBrainz(f);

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
      acoustIdReady: Boolean(process.env.ACOUSTID_API_KEY),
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
    await mapMusicFiles(db, req.params.id, envFingerprinter(f));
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
    const next = { ...(await getMusicPostProcessConfig(db)), ...req.body };
    await setSetting(db, 'music.postprocess', next);
    return next;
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
      try {
        const fetched = await fetchPublicPlaylistLines(req.body.url.trim(), f ?? fetch);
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
        `select coalesce(nullif(show_title, ''), 'Unknown artist') as name, count(*)::int as plays,
                round(coalesce(sum(watched_ms), 0) / 60000.0)::int as minutes
         from play_history where media_type = 'track' and started_at >= $1
         group by 1 order by plays desc, minutes desc limit 12`,
        [since],
      ).then((r) => r.rows),
      db.query<{ title: string; artist: string | null; plays: number; minutes: number }>(
        `select coalesce(nullif(album_title, ''), 'Singles') as title, max(show_title) as artist, count(*)::int as plays,
                round(coalesce(sum(watched_ms), 0) / 60000.0)::int as minutes
         from play_history where media_type = 'track' and started_at >= $1
         group by 1 order by plays desc, minutes desc limit 12`,
        [since],
      ).then((r) => r.rows),
      db.query<{ title: string; artist: string | null; album: string | null; plays: number; minutes: number }>(
        `select title, max(show_title) as artist, max(album_title) as album, count(*)::int as plays,
                round(coalesce(sum(watched_ms), 0) / 60000.0)::int as minutes
         from play_history where media_type = 'track' and started_at >= $1
         group by 1 order by plays desc, minutes desc limit 15`,
        [since],
      ).then((r) => r.rows),
      db.query<{ id: string; title: string; artistName: string | null; mbid: string | null; year: number | null; bytes: number; addedAt: string }>(
        `select w.id, w.title, w.metadata->>'artistName' as "artistName", e.value as mbid, w.year,
                sum(f.size)::float8 as bytes, w.added_at as "addedAt"
         from work w join file f on f.work_id = w.id
         left join external_id e on e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current'
         where w.kind = 'album' and w.added_at is not null and w.status = 'active'
           and not exists (
             select 1 from play_history p where p.media_type = 'track'
               and (p.work_id = w.id or lower(coalesce(p.album_title, '')) = lower(w.title))
           )
         group by w.id, e.value order by sum(f.size) desc limit 10`,
      ).then((r) => r.rows),
      db.query<{ plays: number; minutes: number; listeners: number }>(
        `select count(*)::int as plays, round(coalesce(sum(watched_ms), 0) / 60000.0)::int as minutes,
                count(distinct coalesce(account, account_name))::int as listeners
         from play_history where media_type = 'track' and started_at >= $1`,
        [since],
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
