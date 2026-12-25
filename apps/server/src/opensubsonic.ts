// OpenSubsonic API compatibility server (/rest/*), Two-Way Scrobbling (ListenBrainz & Last.fm),
// and Auto-Generated Daily Mixes for mobile native streaming (Amperfy, Symfonium, Substreamer, CarPlay).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { basename, extname } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { canAccessWork, canUseMusic } from './access.ts';
import { awayLimit, playbackRefusal, policyOf } from './playback-policy.ts';
import { authClientIp, BROWSER_ONLY, createAuthRateLimiter, isBrowserSession, USER_COLS, type User } from './auth.ts';
import { getSetting, setSetting } from './jobs.ts';
import { AUDIO_MIME, cleanMusicTrackTitle, COVER, parseMusicTrackFilename, streamableAudioSql } from './music.ts';
import { streamAudioWithProfile, TRACK_MS } from './music-audio.ts';
import { interleaveRadioTracks, readLocalLrcForFile } from './music-power.ts';
import { openFields, sealFields } from './secrets.ts';

const SUBSONIC_VERSION = '1.16.1';
const SERVER_TYPE = 'Muse 360';
const SERVER_VERSION = '0.2.0';
const LASTFM_API = 'https://ws.audioscrobbler.com/2.0/';
const LB_API = 'https://api.listenbrainz.org/1';

type SubsonicCred = {
  username: string;
  password: string;
  createdAt: string;
};

export type ScrobbleServicesConfig = {
  listenbrainzNowPlaying: boolean;
  lastfm: {
    username: string;
    apiKey: string;
    apiSecret: string;
    sessionKey: string;
    scrobble: boolean;
    nowPlaying: boolean;
    lovedSyncedAt?: string | null;
  };
};

const DEFAULT_SCROBBLE: ScrobbleServicesConfig = {
  listenbrainzNowPlaying: true,
  lastfm: {
    username: '',
    apiKey: '',
    apiSecret: '',
    sessionKey: '',
    scrobble: false,
    nowPlaying: true,
    lovedSyncedAt: null,
  },
};

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

const safeEq = (a: string, b: string) => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
};

/** Computes the standard Last.fm MD5 `api_sig` over sorted non-format params + shared secret. */
export function signLastFmParams(params: Record<string, string>, apiSecret: string): string {
  const keys = Object.keys(params).filter((k) => k !== 'format' && k !== 'callback').sort();
  const base = keys.map((k) => `${k}${params[k]}`).join('') + apiSecret;
  return md5(base);
}

/** Decodes Subsonic `p` password param (plain or `enc:<hex>`). */
export function decodeSubsonicPassword(raw: string): string {
  if (raw.startsWith('enc:')) {
    try {
      return Buffer.from(raw.slice(4), 'hex').toString('utf8');
    } catch {
      return '';
    }
  }
  return raw;
}

/** Minimal XML serializer for Subsonic responses (`f=xml`, the Subsonic default). */
function escXml(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toXmlNode(tag: string, value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return `<${tag}>${escXml(value)}</${tag}>`;
  if (Array.isArray(value)) return value.map((item) => toXmlNode(tag, item)).join('');
  const attrs: string[] = [];
  const children: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'object') {
      if (Array.isArray(v)) {
        for (const item of v) children.push(toXmlNode(k, item));
      } else {
        children.push(toXmlNode(k, v));
      }
    } else {
      attrs.push(`${k}="${escXml(v)}"`);
    }
  }
  const attrStr = attrs.length ? ` ${attrs.join(' ')}` : '';
  if (!children.length) return `<${tag}${attrStr}/>`;
  return `<${tag}${attrStr}>${children.join('')}</${tag}>`;
}

export function formatSubsonicResponse(
  format: string | undefined,
  callback: string | undefined,
  payload: Record<string, unknown>,
  status: 'ok' | 'failed' = 'ok',
): { contentType: string; body: string } {
  const envelope = {
    status,
    version: SUBSONIC_VERSION,
    type: SERVER_TYPE,
    serverVersion: SERVER_VERSION,
    openSubsonic: true,
    ...payload,
  };
  const f = (format || 'xml').toLowerCase();
  if (f === 'json' || f === 'jsonp') {
    const json = JSON.stringify({ 'subsonic-response': envelope });
    if (f === 'jsonp' && callback && /^[a-zA-Z0-9_$.]+$/.test(callback)) {
      return { contentType: 'application/javascript; charset=utf-8', body: `${callback}(${json});` };
    }
    return { contentType: 'application/json; charset=utf-8', body: json };
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${toXmlNode('subsonic-response', {
    xmlns: 'http://subsonic.org/restapi',
    ...envelope,
  })}`;
  return { contentType: 'application/xml; charset=utf-8', body: xml };
}

function parseLrcToStructuredLines(raw: string): { value: string; start?: number }[] {
  const lines: { value: string; start?: number }[] = [];
  for (const line of raw.split('\n')) {
    const m = /^\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/.exec(line.trim());
    if (m) {
      const mins = Number(m[1]);
      const secs = Number(m[2]);
      const frac = m[3] ? Number(m[3].padEnd(3, '0')) : 0;
      lines.push({ start: (mins * 60 + secs) * 1000 + frac, value: m[4] ?? '' });
    } else if (line.trim() && !/^\[[a-z]+:/i.test(line.trim())) {
      lines.push({ value: line.trim() });
    }
  }
  return lines;
}

type OwnedTrackRow = {
  file_id: string;
  work_id: string;
  path: string;
  size: number | null;
  facts: Record<string, unknown> | null;
  imported_at: string | null;
  work_title: string;
  work_kind?: string;
  year: number | null;
  work_meta: Record<string, unknown> | null;
  unit_title: string | null;
  disc: number | null;
  track: number | null;
  length_ms: number | null;
  album_mbid: string | null;
  track_gain_db?: number | null;
  album_gain_db?: number | null;
  track_peak_db?: number | null;
  album_peak_db?: number | null;
  bpm?: number | null;
};

function toSubsonicSong(r: OwnedTrackRow) {
  const meta = r.work_meta ?? {};
  const facts = r.facts ?? {};
  const isArtistOwned = r.work_kind === 'artist';
  const parsedFolder = isArtistOwned ? parseMusicTrackFilename(r.path).albumDirName : null;
  const artist = isArtistOwned ? r.work_title : String(meta.artistName ?? 'Unknown Artist');
  const album = isArtistOwned
    ? (parsedFolder && parsedFolder.toLowerCase() !== r.work_title.toLowerCase() ? parsedFolder : 'Unknown Album')
    : String(meta.albumTitle ?? r.work_title ?? 'Unknown Album');
  const title = r.unit_title || cleanMusicTrackTitle(r.path);
  const ext = extname(r.path).replace(/^\./, '').toLowerCase() || 'mp3';
  const contentType = AUDIO_MIME[`.${ext}`] ?? 'audio/mpeg';
  const durationSec = r.length_ms ? Math.max(1, Math.round(r.length_ms / 1000)) : Math.max(1, Number(facts.durationSec ?? 180));
  const bitRate = Number(facts.bitrateKbps ?? 0) || undefined;
  const replayGain: Record<string, number> = {};
  if (typeof r.track_gain_db === 'number' && Number.isFinite(r.track_gain_db)) replayGain.trackGain = r.track_gain_db;
  if (typeof r.album_gain_db === 'number' && Number.isFinite(r.album_gain_db)) replayGain.albumGain = r.album_gain_db;
  if (typeof r.track_peak_db === 'number' && Number.isFinite(r.track_peak_db)) replayGain.trackPeak = Number((10 ** (r.track_peak_db / 20)).toFixed(4));
  if (typeof r.album_peak_db === 'number' && Number.isFinite(r.album_peak_db)) replayGain.albumPeak = Number((10 ** (r.album_peak_db / 20)).toFixed(4));
  return {
    id: r.file_id,
    parent: r.work_id,
    isDir: false,
    title,
    album,
    artist,
    track: r.track ?? 1,
    discNumber: r.disc ?? 1,
    year: r.year ?? undefined,
    genre: Array.isArray(meta.genres) && typeof meta.genres[0] === 'string' ? meta.genres[0] : undefined,
    coverArt: `al-${r.work_id}`,
    size: Number(r.size ?? 0),
    contentType,
    suffix: ext,
    duration: durationSec,
    ...(bitRate ? { bitRate } : {}),
    ...(typeof r.bpm === 'number' && r.bpm > 0 ? { bpm: Math.round(r.bpm) } : {}),
    ...(Object.keys(replayGain).length ? { replayGain } : {}),
    path: `${artist}/${album}/${basename(r.path)}`,
    albumId: r.work_id,
    artistId: `ar-${Buffer.from(artist.toLowerCase()).toString('base64url').slice(0, 24)}`,
    type: 'music',
    isVideo: false,
    created: r.imported_at ?? undefined,
  };
}

const artistIdOf = (name: string) => `ar-${Buffer.from(name.trim().toLowerCase() || 'unknown').toString('base64url').slice(0, 24)}`;

const coverUrlOf = (workMeta: Record<string, unknown> | null, albumMbid: string | null): string | null => {
  const explicit = workMeta?.coverUrl;
  if (typeof explicit === 'string' && explicit.startsWith('http')) return explicit;
  if (albumMbid) return COVER(albumMbid);
  return null;
};

async function loadScrobbleConfig(db: pg.Pool, userId: string): Promise<ScrobbleServicesConfig> {
  const raw = await getSetting<Record<string, unknown>>(db, `scrobble-services:${userId}`).catch(() => null);
  if (!raw || typeof raw !== 'object') return structuredClone(DEFAULT_SCROBBLE);
  const opened = openFields(raw) as Partial<ScrobbleServicesConfig>;
  return {
    listenbrainzNowPlaying: opened.listenbrainzNowPlaying ?? true,
    lastfm: {
      ...DEFAULT_SCROBBLE.lastfm,
      ...(opened.lastfm ?? {}),
    },
  };
}

/** Dispatches real-time Now Playing or completed Scrobble to ListenBrainz and/or Last.fm. */
export async function dispatchExternalScrobble(
  db: pg.Pool,
  userId: string,
  kind: 'now_playing' | 'scrobble',
  track: { artist: string; title: string; album?: string | null; durationSec?: number | null; timestamp?: number },
  fetchImpl: typeof fetch = fetch,
): Promise<{ listenbrainz: boolean; lastfm: boolean; errors: string[] }> {
  const errors: string[] = [];
  let listenbrainzOk = false;
  let lastfmOk = false;

  const [cfg, lbRaw] = await Promise.all([
    loadScrobbleConfig(db, userId),
    getSetting<Record<string, unknown>>(db, `listenbrainz:${userId}`).catch(() => null),
  ]);
  const lb = lbRaw ? (openFields(lbRaw) as { username?: string; token?: string; scrobble?: boolean }) : null;

  // 1. ListenBrainz
  if (lb?.token && lb.scrobble && (kind === 'scrobble' || cfg.listenbrainzNowPlaying)) {
    try {
      const payload = kind === 'now_playing'
        ? {
            listen_type: 'playing_now',
            payload: [{
              track_metadata: {
                artist_name: track.artist,
                track_name: track.title,
                ...(track.album ? { release_name: track.album } : {}),
              },
            }],
          }
        : {
            listen_type: 'single',
            payload: [{
              listened_at: track.timestamp ?? Math.floor(Date.now() / 1000),
              track_metadata: {
                artist_name: track.artist,
                track_name: track.title,
                ...(track.album ? { release_name: track.album } : {}),
              },
            }],
          };
      const res = await fetchImpl(`${LB_API}/submit-listens`, {
        method: 'POST',
        headers: { Authorization: `Token ${lb.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) listenbrainzOk = true;
      else errors.push(`ListenBrainz answered ${res.status}`);
    } catch (err) {
      errors.push(`ListenBrainz: ${(err as Error).message}`);
    }
  }

  // 2. Last.fm
  const lfm = cfg.lastfm;
  if (lfm.apiKey && lfm.apiSecret && lfm.sessionKey && lfm.scrobble && (kind === 'scrobble' || lfm.nowPlaying)) {
    try {
      const params: Record<string, string> = {
        method: kind === 'now_playing' ? 'track.updateNowPlaying' : 'track.scrobble',
        api_key: lfm.apiKey,
        sk: lfm.sessionKey,
        artist: track.artist,
        track: track.title,
      };
      if (track.album) params.album = track.album;
      if (track.durationSec && track.durationSec > 0) params.duration = String(Math.round(track.durationSec));
      if (kind === 'scrobble') params.timestamp = String(track.timestamp ?? Math.floor(Date.now() / 1000));
      const apiSig = signLastFmParams(params, lfm.apiSecret);
      const body = new URLSearchParams({ ...params, api_sig: apiSig, format: 'json' });
      const res = await fetchImpl(LASTFM_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) lastfmOk = true;
      else errors.push(`Last.fm answered ${res.status}`);
    } catch (err) {
      errors.push(`Last.fm: ${(err as Error).message}`);
    }
  }

  return { listenbrainz: listenbrainzOk, lastfm: lastfmOk, errors };
}

export type DailyMix = {
  id: string;
  title: string;
  subtitle: string;
  reason: string;
  accent: string;
  covers: string[];
  tracks: {
    key: string;
    fileId: string;
    workId: string;
    title: string;
    artist: string;
    album: string;
    coverUrl: string | null;
    durationMs: number | null;
    year: number | null;
  }[];
};

/** Builds personalized Auto-Generated Daily Mixes from play history, ratings, and owned music library. */
export async function buildDailyMixes(db: pg.Pool, userId: string | null): Promise<DailyMix[]> {
  const { rows: allOwned } = await db.query<OwnedTrackRow>(
    `select f.id as file_id, f.work_id, f.path, f.size, f.facts, f.imported_at::text,
            w.title as work_title, w.kind as work_kind, w.year, w.metadata as work_meta,
            u.title as unit_title,
            coalesce((u.numbering->>'disc')::int, 1) as disc,
            coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 1) as track,
            (u.metadata->>'lengthMs')::int as length_ms,
            (select e.value from external_id e where e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current' limit 1) as album_mbid
       from file f
       join work w on w.id = f.work_id
       left join unit u on u.id = f.unit_ids[1]
      where w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active' and ${streamableAudioSql('f')}
      order by f.imported_at desc nulls last
      limit 400`,
  );
  if (allOwned.length === 0) return [];

  const toMixTrack = (r: OwnedTrackRow) => {
    const isArtistOwned = r.work_kind === 'artist';
    const parsedFolder = isArtistOwned ? parseMusicTrackFilename(r.path).albumDirName : null;
    return {
      key: `file:${r.file_id}`,
      fileId: r.file_id,
      workId: r.work_id,
      title: r.unit_title || cleanMusicTrackTitle(r.path),
      artist: isArtistOwned ? r.work_title : String(r.work_meta?.artistName ?? 'Unknown Artist'),
      album: isArtistOwned
        ? (parsedFolder && parsedFolder.toLowerCase() !== r.work_title.toLowerCase() ? parsedFolder : r.work_title)
        : String(r.work_meta?.albumTitle ?? r.work_title),
      coverUrl: coverUrlOf(r.work_meta, r.album_mbid),
      durationMs: r.length_ms,
      year: r.year,
    };
  };

  // A signed-in user's mixes come from their own listening only (no user: the whole household, e.g. smart-home scenes).
  const MINE = `($1::uuid is null or account in (select a from app_user, unnest(array[plex_id, jellyfin_id, 'muse:' || id::text]) a where a is not null and id = $1::uuid))`;
  const [recentPlaysRes, olderPlaysRes, lovedRes] = await Promise.all([
    db.query<{ work_id: string; plays: number }>(
      `select work_id, count(*)::int as plays from play_history
        where media_type = 'track' and work_id is not null and started_at >= now() - interval '30 days' and ${MINE}
        group by work_id order by plays desc limit 40`,
      [userId],
    ).catch(() => ({ rows: [] as { work_id: string; plays: number }[] })),
    db.query<{ work_id: string; last_played: string }>(
      `select work_id, max(started_at)::text as last_played from play_history
        where media_type = 'track' and work_id is not null and ${MINE}
        group by work_id
        having max(started_at) < now() - interval '30 days'
        order by count(*) desc limit 40`,
      [userId],
    ).catch(() => ({ rows: [] as { work_id: string; last_played: string }[] })),
    userId
      ? db.query<{ work_id: string }>(
          `select work_id from user_rating where user_id = $1 and rating >= 8 order by rated_at desc limit 50`,
          [userId],
        ).catch(() => ({ rows: [] as { work_id: string }[] }))
      : Promise.resolve({ rows: [] as { work_id: string }[] }),
  ]);

  const byWork = new Map<string, OwnedTrackRow[]>();
  for (const r of allOwned) {
    const arr = byWork.get(r.work_id) ?? [];
    arr.push(r);
    byWork.set(r.work_id, arr);
  }

  const pickCovers = (tracks: DailyMix['tracks']) =>
    [...new Set(tracks.map((t) => t.coverUrl).filter((c): c is string => Boolean(c)))].slice(0, 4);

  const mixes: DailyMix[] = [];

  // 1. Heavy Rotation
  const heavyPool: DailyMix['tracks'] = [];
  const recentWorkIds = new Set(recentPlaysRes.rows.map((r) => r.work_id));
  for (const p of recentPlaysRes.rows) {
    for (const row of (byWork.get(p.work_id) ?? []).slice(0, 4)) heavyPool.push(toMixTrack(row));
  }
  if (heavyPool.length < 8) {
    for (const row of allOwned.slice(0, 24)) {
      if (!heavyPool.some((t) => t.fileId === row.file_id)) heavyPool.push(toMixTrack(row));
    }
  }
  const heavyTracks = interleaveRadioTracks(heavyPool, 20);
  if (heavyTracks.length > 0) {
    mixes.push({
      id: 'heavy-rotation',
      title: 'Heavy Rotation',
      subtitle: recentPlaysRes.rows.length ? 'Most-played tracks from the last 30 days' : 'Fresh additions ready to spin',
      reason: 'Based on recent listening',
      accent: '#e05a2b',
      covers: pickCovers(heavyTracks),
      tracks: heavyTracks,
    });
  }

  // 2. Forgotten Favorites
  const forgottenIds = new Set([...olderPlaysRes.rows.map((r) => r.work_id), ...lovedRes.rows.map((r) => r.work_id)]);
  const forgottenPool: DailyMix['tracks'] = [];
  for (const wid of forgottenIds) {
    if (recentWorkIds.has(wid)) continue;
    for (const row of (byWork.get(wid) ?? []).slice(0, 3)) forgottenPool.push(toMixTrack(row));
  }
  if (forgottenPool.length < 6 && allOwned.length > 10) {
    // Fall back to oldest imported library gems not in recent rotation
    for (const row of [...allOwned].reverse().slice(0, 24)) {
      if (!recentWorkIds.has(row.work_id) && !forgottenPool.some((t) => t.fileId === row.file_id)) {
        forgottenPool.push(toMixTrack(row));
      }
    }
  }
  const forgottenTracks = interleaveRadioTracks(forgottenPool, 20);
  if (forgottenTracks.length > 0) {
    mixes.push({
      id: 'forgotten-favorites',
      title: 'Forgotten Favorites',
      subtitle: 'Loved albums & deep cuts you haven’t spun lately',
      reason: 'Rediscover your library',
      accent: '#2e8b7a',
      covers: pickCovers(forgottenTracks),
      tracks: forgottenTracks,
    });
  }

  // 3. Genre / Era Spotlight Mix
  const genreCounts = new Map<string, OwnedTrackRow[]>();
  for (const row of allOwned) {
    const genres = Array.isArray(row.work_meta?.genres) ? row.work_meta.genres : [];
    for (const g of genres) {
      if (typeof g !== 'string' || !g.trim()) continue;
      const key = g.trim();
      const list = genreCounts.get(key) ?? [];
      list.push(row);
      genreCounts.set(key, list);
    }
  }
  const topGenre = [...genreCounts.entries()].sort((a, b) => b[1].length - a[1].length)[0];
  if (topGenre && topGenre[1].length >= 2) {
    const genreTracks = interleaveRadioTracks(topGenre[1].map(toMixTrack), 20);
    mixes.push({
      id: `genre-${topGenre[0].toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      title: `${topGenre[0]} Mix`,
      subtitle: `Curated blend of your ${topGenre[0]} library`,
      reason: `${topGenre[1].length} tracks in collection`,
      accent: '#5b5ce6',
      covers: pickCovers(genreTracks),
      tracks: genreTracks,
    });
  }

  // 4. Discovery & Shuffle Mix (diverse artists across the library)
  const daySeed = new Date().toISOString().slice(0, 10);
  const seeded = [...allOwned].sort((a, b) => {
    const ha = md5(`${daySeed}:${a.file_id}`);
    const hb = md5(`${daySeed}:${b.file_id}`);
    return ha.localeCompare(hb);
  });
  const discoveryTracks = interleaveRadioTracks(seeded.slice(0, 40).map(toMixTrack), 20);
  if (discoveryTracks.length > 0) {
    mixes.push({
      id: 'daily-discovery',
      title: 'Daily Shuffle Mix',
      subtitle: `Fresh daily sequence for ${daySeed}`,
      reason: 'Balanced artist rotation',
      accent: '#c74c8a',
      covers: pickCovers(discoveryTracks),
      tracks: discoveryTracks,
    });
  }

  return mixes;
}

export function openSubsonicAndScrobbleRoutes(app: FastifyInstance, { db, fetch: fetchImpl = fetch }: { db: pg.Pool; fetch?: typeof fetch }) {
  // ---------- 1. Subsonic Per-User App Password Management ----------
  app.get('/api/me/subsonic-credentials', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const raw = await getSetting<Record<string, unknown>>(db, `subsonic-cred:${req.user.id}`).catch(() => null);
    const cred = raw ? (openFields(raw) as Partial<SubsonicCred>) : null;
    return {
      configured: Boolean(cred?.password),
      username: cred?.username || req.user.username,
      endpoint: '/rest',
      createdAt: cred?.createdAt ?? null,
    };
  });

  app.post<{ Body?: { password?: string } }>('/api/me/subsonic-credentials', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    // An app password outlives the key or token that asked for it, and nothing but this route ends it.
    if (!isBrowserSession(req)) return reply.code(403).send({ error: BROWSER_ONLY });
    const custom = req.body?.password?.trim();
    const password = custom && custom.length >= 8 ? custom.slice(0, 64) : randomBytes(15).toString('base64url');
    const record: SubsonicCred = {
      username: req.user.username,
      password,
      createdAt: new Date().toISOString(),
    };
    await setSetting(db, `subsonic-cred:${req.user.id}`, sealFields(record));
    return {
      configured: true,
      username: record.username,
      password,
      endpoint: '/rest',
      createdAt: record.createdAt,
    };
  });

  app.delete('/api/me/subsonic-credentials', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await db.query(`delete from setting where key = $1`, [`subsonic-cred:${req.user.id}`]);
    return { ok: true, configured: false };
  });

  // ---------- 2. Two-Way Scrobbling (ListenBrainz & Last.fm) ----------
  app.get('/api/me/scrobble-services', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const [cfg, lbRaw] = await Promise.all([
      loadScrobbleConfig(db, req.user.id),
      getSetting<Record<string, unknown>>(db, `listenbrainz:${req.user.id}`).catch(() => null),
    ]);
    const lb = lbRaw ? (openFields(lbRaw) as { username?: string; token?: string; scrobble?: boolean }) : null;
    return {
      listenbrainz: {
        configured: Boolean(lb?.username && lb?.token),
        username: lb?.username ?? '',
        scrobble: Boolean(lb?.scrobble),
        nowPlaying: cfg.listenbrainzNowPlaying,
      },
      lastfm: {
        configured: Boolean(cfg.lastfm.apiKey && cfg.lastfm.apiSecret && cfg.lastfm.sessionKey),
        username: cfg.lastfm.username,
        hasApiKey: Boolean(cfg.lastfm.apiKey),
        hasApiSecret: Boolean(cfg.lastfm.apiSecret),
        hasSessionKey: Boolean(cfg.lastfm.sessionKey),
        scrobble: cfg.lastfm.scrobble,
        nowPlaying: cfg.lastfm.nowPlaying,
        lovedSyncedAt: cfg.lastfm.lovedSyncedAt ?? null,
      },
    };
  });

  app.put<{
    Body: {
      listenbrainzNowPlaying?: boolean;
      lastfm?: {
        username?: string;
        apiKey?: string;
        apiSecret?: string;
        sessionKey?: string;
        scrobble?: boolean;
        nowPlaying?: boolean;
      };
    };
  }>('/api/me/scrobble-services', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const cur = await loadScrobbleConfig(db, req.user.id);
    const next: ScrobbleServicesConfig = {
      listenbrainzNowPlaying: req.body?.listenbrainzNowPlaying ?? cur.listenbrainzNowPlaying,
      lastfm: {
        username: req.body?.lastfm?.username !== undefined ? req.body.lastfm.username.trim() : cur.lastfm.username,
        apiKey: req.body?.lastfm?.apiKey !== undefined && req.body.lastfm.apiKey.trim() ? req.body.lastfm.apiKey.trim() : cur.lastfm.apiKey,
        apiSecret: req.body?.lastfm?.apiSecret !== undefined && req.body.lastfm.apiSecret.trim() ? req.body.lastfm.apiSecret.trim() : cur.lastfm.apiSecret,
        sessionKey: req.body?.lastfm?.sessionKey !== undefined && req.body.lastfm.sessionKey.trim() ? req.body.lastfm.sessionKey.trim() : cur.lastfm.sessionKey,
        scrobble: req.body?.lastfm?.scrobble ?? cur.lastfm.scrobble,
        nowPlaying: req.body?.lastfm?.nowPlaying ?? cur.lastfm.nowPlaying,
        lovedSyncedAt: cur.lastfm.lovedSyncedAt ?? null,
      },
    };
    await setSetting(db, `scrobble-services:${req.user.id}`, sealFields(next));
    return {
      ok: true,
      lastfmConfigured: Boolean(next.lastfm.apiKey && next.lastfm.apiSecret && next.lastfm.sessionKey),
    };
  });

  app.post<{ Body: { artist: string; title: string; album?: string | null; durationSec?: number | null } }>(
    '/api/music/scrobble/now-playing',
    async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
      const { artist, title, album, durationSec } = req.body ?? {};
      if (!artist?.trim() || !title?.trim()) return reply.code(400).send({ error: 'artist and title are required' });
      return dispatchExternalScrobble(db, req.user.id, 'now_playing', { artist: artist.trim(), title: title.trim(), album, durationSec }, fetchImpl);
    },
  );

  app.post<{ Body: { artist: string; title: string; album?: string | null; durationSec?: number | null; timestamp?: number } }>(
    '/api/music/scrobble/submit',
    async (req, reply) => {
      if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
      const { artist, title, album, durationSec, timestamp } = req.body ?? {};
      if (!artist?.trim() || !title?.trim()) return reply.code(400).send({ error: 'artist and title are required' });
      return dispatchExternalScrobble(db, req.user.id, 'scrobble', { artist: artist.trim(), title: title.trim(), album, durationSec, timestamp }, fetchImpl);
    },
  );

  app.post('/api/me/scrobble-services/sync-loved', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const cfg = await loadScrobbleConfig(db, req.user.id);
    const lbRaw = await getSetting<Record<string, unknown>>(db, `listenbrainz:${req.user.id}`).catch(() => null);
    const lb = lbRaw ? (openFields(lbRaw) as { username?: string; token?: string }) : null;

    let importedFromLastFm = 0;
    let importedFromListenBrainz = 0;
    let pushedToListenBrainz = 0;
    const errors: string[] = [];

    // Helper: match loved track/artist to owned album/track work and mark 5-star rating
    const markWorkLoved = async (artistName: string, trackTitle: string): Promise<boolean> => {
      const { rows: [hit] } = await db.query<{ id: string }>(
        `select id from work
          where kind in ('album', 'track') and status = 'active'
            and lower(coalesce(metadata->>'artistName', '')) = lower($1)
            and (lower(title) = lower($2) or exists (select 1 from unit u where u.work_id = work.id and lower(u.title) = lower($2)))
          limit 1`,
        [artistName, trackTitle],
      );
      if (!hit) return false;
      await db.query(
        `insert into user_rating (user_id, work_id, rating, rated_at) values ($1, $2, 10, now())
         on conflict (user_id, work_id) do update set rating = greatest(user_rating.rating, 10), rated_at = now()`,
        [req.user!.id, hit.id],
      );
      return true;
    };

    // Pull Last.fm loved tracks
    if (cfg.lastfm.username && cfg.lastfm.apiKey) {
      try {
        const u = `${LASTFM_API}?method=user.getlovedtracks&user=${encodeURIComponent(cfg.lastfm.username)}&api_key=${encodeURIComponent(cfg.lastfm.apiKey)}&limit=100&format=json`;
        const res = await fetchImpl(u, { signal: AbortSignal.timeout(10_000) });
        if (res.ok) {
          const json = (await res.json()) as { lovedtracks?: { track?: { name?: string; artist?: { name?: string } }[] } };
          for (const t of json.lovedtracks?.track ?? []) {
            if (t.name && t.artist?.name && await markWorkLoved(t.artist.name, t.name)) importedFromLastFm++;
          }
        } else {
          errors.push(`Last.fm loved tracks answered ${res.status}`);
        }
      } catch (err) {
        errors.push(`Last.fm loved sync: ${(err as Error).message}`);
      }
    }

    // Pull ListenBrainz loved feedback + push local 5-star recording MBIDs back
    if (lb?.username && lb.token) {
      try {
        const res = await fetchImpl(`${LB_API}/feedback/user/${encodeURIComponent(lb.username)}/get-feedback?score=1&count=100&metadata=true`, {
          headers: { Authorization: `Token ${lb.token}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const json = (await res.json()) as { feedback?: { track_metadata?: { artist_name?: string; track_name?: string } }[] };
          for (const fb of json.feedback ?? []) {
            const a = fb.track_metadata?.artist_name;
            const t = fb.track_metadata?.track_name;
            if (a && t && await markWorkLoved(a, t)) importedFromListenBrainz++;
          }
        }
        const { rows: localLoved } = await db.query<{ rec_mbid: string }>(
          `select distinct e.value as rec_mbid
             from user_rating r
             join external_id e on e.work_id = r.work_id and e.provider = 'musicbrainz' and e.namespace = 'recording'
            where r.user_id = $1 and r.rating >= 10
            limit 25`,
          [req.user.id],
        );
        for (const row of localLoved) {
          const pushRes = await fetchImpl(`${LB_API}/feedback/recording-feedback`, {
            method: 'POST',
            headers: { Authorization: `Token ${lb.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ recording_mbid: row.rec_mbid, score: 1 }),
            signal: AbortSignal.timeout(8_000),
          }).catch(() => null);
          if (pushRes?.ok) pushedToListenBrainz++;
        }
      } catch (err) {
        errors.push(`ListenBrainz loved sync: ${(err as Error).message}`);
      }
    }

    cfg.lastfm.lovedSyncedAt = new Date().toISOString();
    await setSetting(db, `scrobble-services:${req.user.id}`, sealFields(cfg));
    return { ok: true, importedFromLastFm, importedFromListenBrainz, pushedToListenBrainz, errors };
  });

  // ---------- 3. Auto-Generated Daily Mixes ----------
  app.get('/api/music/daily-mixes', async (req) => {
    const mixes = await buildDailyMixes(db, req.user?.id ?? null);
    return { mixes };
  });

  app.post<{ Params: { mixId: string } }>('/api/music/daily-mixes/:mixId/save', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const mixes = await buildDailyMixes(db, req.user.id);
    const mix = mixes.find((m) => m.id === req.params.mixId);
    if (!mix) return reply.code(404).send({ error: 'Daily mix not found' });

    const title = `${mix.title} (${new Date().toISOString().slice(0, 10)})`;
    const { rows: [pl] } = await db.query<{ id: string }>(
      `insert into music_playlist (owner_id, title, description, cover_url) values ($1, $2, $3, $4) returning id`,
      [req.user.id, title, mix.subtitle, mix.covers[0] ?? null],
    );
    for (let i = 0; i < mix.tracks.length; i++) {
      const t = mix.tracks[i]!;
      await db.query(
        `insert into music_playlist_track (playlist_id, position, work_id, file_id, title, artist_name, album_title, cover_url, duration_ms, added_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [pl!.id, i + 1, t.workId, t.fileId, t.title, t.artist, t.album, t.coverUrl, t.durationMs, req.user.id],
      );
    }
    return { ok: true, playlistId: pl!.id, title, trackCount: mix.tracks.length };
  });

  // ---------- 4. OpenSubsonic Compatibility API (/rest/:op and /rest/:op.view) ----------
  const authenticateSubsonic = async (params: Record<string, string | undefined>, req: FastifyRequest): Promise<{ id: string; username: string } | null> => {
    // Allow X-Api-Key header or apiKey param (matches app_user.api_key SHA-256 hash in auth.ts)
    const apiKey = String(params.apiKey ?? req.headers['x-api-key'] ?? '').trim();
    if (apiKey) {
      const hash = createHash('sha256').update(apiKey).digest('hex');
      const { rows: [u] } = await db.query<{ id: string; username: string }>(
        `select id, username from app_user where api_key = $1`,
        [hash],
      ).catch(() => ({ rows: [] as { id: string; username: string }[] }));
      if (u) return u;
    }

    const username = (params.u ?? '').trim();
    if (!username) return null;
    const { rows: [user] } = await db.query<{ id: string; username: string }>(
      `select id, username from app_user where lower(username) = lower($1) limit 1`,
      [username],
    );
    if (!user) return null;

    const raw = await getSetting<Record<string, unknown>>(db, `subsonic-cred:${user.id}`).catch(() => null);
    const cred = raw ? (openFields(raw) as Partial<SubsonicCred>) : null;
    if (!cred?.password) return null;

    // Salted MD5 token auth (Subsonic API 1.13+): t = md5(password + s)
    if (params.t && params.s) {
      const expected = md5(`${cred.password}${params.s}`);
      return safeEq(expected, params.t.toLowerCase()) ? user : null;
    }
    // Plain or enc:<hex> password auth
    if (params.p) {
      const decoded = decodeSubsonicPassword(params.p);
      return decoded && safeEq(cred.password, decoded) ? user : null;
    }
    return null;
  };

  const sendSubsonic = (reply: FastifyReply, params: Record<string, string | undefined>, payload: Record<string, unknown>, status: 'ok' | 'failed' = 'ok') => {
    const out = formatSubsonicResponse(params.f, params.callback, payload, status);
    return reply.header('cache-control', 'no-store').type(out.contentType).send(out.body);
  };

  const wrong = createAuthRateLimiter(30, 10 * 60_000);
  const checking = new Map<string, number>(); // sign-ins being checked right now, per address and name
  const handleSubsonic = async (req: FastifyRequest<{ Params: { op: string } }>, reply: FastifyReply) => {
    const op = req.params.op.replace(/\.view$/i, '');
    // Repeated query keys arrive as arrays and JSON bodies can hold anything: keep the first string so handlers never see a non-string.
    const params: Record<string, string | undefined> = {};
    for (const src of [req.query, req.body]) {
      if (!src || typeof src !== 'object') continue;
      for (const [k, v] of Object.entries(src)) {
        const one: unknown = Array.isArray(v) ? v[0] : v;
        if (typeof one === 'string') params[k] = one;
        else if (typeof one === 'number' || typeof one === 'boolean') params[k] = String(one);
      }
    }

    // Wrong passwords and keys are counted per address and name: 30 in ten minutes, then that name waits from that
    // address (other people there carry on, and a request that names nobody is not a guess). At most 60 are checked
    // at once, so a burst sent together cannot all be answered before the first is counted.
    const key = String(params.apiKey ?? req.headers['x-api-key'] ?? '').trim();
    const name = (params.u ?? '').trim().toLowerCase().slice(0, 80);
    const guess = Boolean(key || (name && (params.p || (params.t && params.s))));
    const from = `rest:${authClientIp(req)}:${key ? '\0key' : name}`;
    const wait = guess ? wrong.blocked(from) || ((checking.get(from) ?? 0) >= 60 ? 1 : 0) : 0;
    if (wait) {
      void reply.code(429).header('retry-after', String(wait));
      return sendSubsonic(reply, params, { error: { code: 0, message: 'Too many wrong passwords. Wait a few minutes and try again.' } }, 'failed');
    }
    if (guess) checking.set(from, (checking.get(from) ?? 0) + 1);
    const user = await authenticateSubsonic(params, req).finally(() => {
      if (!guess) return;
      if ((checking.get(from) ?? 1) <= 1) checking.delete(from); else checking.set(from, checking.get(from)! - 1);
    });
    if (!user) {
      if (guess) wrong.check(from);
      return sendSubsonic(reply, params, { error: { code: 40, message: 'Wrong username or password' } }, 'failed');
    }
    // /rest is outside the /api guard, so the library check for music is made here.
    const { rows: [viewer] } = await db.query<User>(`select ${USER_COLS} from app_user where id = $1`, [user.id]);
    if (!viewer || !(await canUseMusic(db, viewer))) {
      return sendSubsonic(reply, params, { error: { code: 50, message: 'Your account does not have access to this' } }, 'failed');
    }

    const loadAllOwned = async () => {
      const { rows } = await db.query<OwnedTrackRow>(
        `select f.id as file_id, f.work_id, f.path, f.size, f.facts, f.imported_at::text,
                w.title as work_title, w.kind as work_kind, w.year, w.metadata as work_meta,
                u.title as unit_title,
                coalesce((u.numbering->>'disc')::int, 1) as disc,
                coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 1) as track,
                (u.metadata->>'lengthMs')::int as length_ms,
                (select e.value from external_id e where e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current' limit 1) as album_mbid,
                aa.track_gain_db, aa.album_gain_db, aa.track_peak_db, aa.album_peak_db, aa.bpm
           from file f
           join work w on w.id = f.work_id
           left join unit u on u.id = f.unit_ids[1]
           left join audio_analysis aa on aa.file_id = f.id
          where w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active' and ${streamableAudioSql('f')}
          order by w.title asc, coalesce((u.numbering->>'disc')::int, 1) asc, coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 1) asc
          limit 2000`,
      );
      return rows;
    };

    switch (op) {
      case 'ping':
        return sendSubsonic(reply, params, {});

      case 'getLicense':
        return sendSubsonic(reply, params, { license: { valid: true, email: `${user.username}@muse.local`, licenseExpires: '2099-01-01T00:00:00Z' } });

      case 'getOpenSubsonicExtensions':
        return sendSubsonic(reply, params, {
          openSubsonicExtensions: [
            { name: 'songLyrics', versions: [1] },
            { name: 'formPost', versions: [1] },
            { name: 'transcodeOffset', versions: [1] },
          ],
        });

      case 'getMusicFolders':
        return sendSubsonic(reply, params, { musicFolders: { musicFolder: [{ id: 1, name: 'Muse 360 Music' }] } });

      case 'getArtists':
      case 'getIndexes': {
        const rows = await loadAllOwned();
        const byArtist = new Map<string, { id: string; name: string; albums: Set<string>; coverArt?: string }>();
        for (const r of rows) {
          const name = String(r.work_meta?.artistName ?? 'Unknown Artist');
          const id = artistIdOf(name);
          const cur = byArtist.get(id) ?? { id, name, albums: new Set<string>(), coverArt: `al-${r.work_id}` };
          cur.albums.add(r.work_id);
          byArtist.set(id, cur);
        }
        const byLetter = new Map<string, { id: string; name: string; albumCount: number; coverArt?: string }[]>();
        for (const a of [...byArtist.values()].sort((x, y) => x.name.localeCompare(y.name))) {
          const ch = a.name.charAt(0).toUpperCase();
          const letter = /[A-Z]/.test(ch) ? ch : '#';
          const list = byLetter.get(letter) ?? [];
          list.push({ id: a.id, name: a.name, albumCount: a.albums.size, coverArt: a.coverArt });
          byLetter.set(letter, list);
        }
        const index = [...byLetter.entries()].map(([name, artist]) => ({ name, artist }));
        if (op === 'getIndexes') return sendSubsonic(reply, params, { indexes: { lastModified: Date.now(), ignoredArticles: 'The El La Los Las Le Les', index } });
        return sendSubsonic(reply, params, { artists: { ignoredArticles: 'The El La Los Las Le Les', index } });
      }

      case 'getArtist': {
        const id = params.id ?? '';
        const rows = await loadAllOwned();
        const matched = rows.filter((r) => artistIdOf(String(r.work_meta?.artistName ?? 'Unknown Artist')) === id);
        if (!matched.length) return sendSubsonic(reply, params, { error: { code: 70, message: 'Artist not found' } }, 'failed');
        const name = String(matched[0]!.work_meta?.artistName ?? 'Unknown Artist');
        const byAlbum = new Map<string, OwnedTrackRow[]>();
        for (const r of matched) {
          const arr = byAlbum.get(r.work_id) ?? [];
          arr.push(r);
          byAlbum.set(r.work_id, arr);
        }
        const album = [...byAlbum.entries()].map(([wid, list]) => ({
          id: wid,
          name: String(list[0]!.work_meta?.albumTitle ?? list[0]!.work_title),
          artist: name,
          artistId: id,
          coverArt: `al-${wid}`,
          songCount: list.length,
          duration: list.reduce((s, x) => s + Math.max(1, Math.round((x.length_ms ?? 180_000) / 1000)), 0),
          year: list[0]!.year ?? undefined,
          created: list[0]!.imported_at ?? undefined,
        }));
        return sendSubsonic(reply, params, { artist: { id, name, coverArt: `al-${matched[0]!.work_id}`, albumCount: album.length, album } });
      }

      case 'getArtistInfo2':
        return sendSubsonic(reply, params, { artistInfo2: { biography: '', similarArtist: [] } });

      case 'getAlbumList':
      case 'getAlbumList2': {
        const type = params.type ?? 'newest';
        const size = Math.max(1, Math.min(200, Number(params.size ?? 20) || 20));
        const offset = Math.max(0, Number(params.offset ?? 0) || 0);
        const rows = await loadAllOwned();
        const byAlbum = new Map<string, OwnedTrackRow[]>();
        for (const r of rows) {
          const arr = byAlbum.get(r.work_id) ?? [];
          arr.push(r);
          byAlbum.set(r.work_id, arr);
        }
        let albums = [...byAlbum.entries()].map(([wid, list]) => {
          const first = list[0]!;
          const artist = String(first.work_meta?.artistName ?? 'Unknown Artist');
          return {
            id: wid,
            name: String(first.work_meta?.albumTitle ?? first.work_title),
            artist,
            artistId: artistIdOf(artist),
            coverArt: `al-${wid}`,
            songCount: list.length,
            duration: list.reduce((s, x) => s + Math.max(1, Math.round((x.length_ms ?? 180_000) / 1000)), 0),
            year: first.year ?? undefined,
            created: first.imported_at ?? '',
          };
        });
        if (type === 'alphabeticalByName') albums.sort((a, b) => a.name.localeCompare(b.name));
        else if (type === 'alphabeticalByArtist') albums.sort((a, b) => a.artist.localeCompare(b.artist));
        else if (type === 'random') albums.sort(() => Math.random() - 0.5);
        else albums.sort((a, b) => b.created.localeCompare(a.created));
        albums = albums.slice(offset, offset + size);
        return sendSubsonic(reply, params, op === 'getAlbumList' ? { albumList: { album: albums } } : { albumList2: { album: albums } });
      }

      case 'getAlbum': {
        const id = params.id ?? '';
        const rows = (await loadAllOwned()).filter((r) => r.work_id === id);
        if (!rows.length) return sendSubsonic(reply, params, { error: { code: 70, message: 'Album not found' } }, 'failed');
        const first = rows[0]!;
        const artist = String(first.work_meta?.artistName ?? 'Unknown Artist');
        const song = rows.map(toSubsonicSong);
        return sendSubsonic(reply, params, {
          album: {
            id,
            name: String(first.work_meta?.albumTitle ?? first.work_title),
            artist,
            artistId: artistIdOf(artist),
            coverArt: `al-${id}`,
            songCount: song.length,
            duration: song.reduce((s, x) => s + x.duration, 0),
            year: first.year ?? undefined,
            created: first.imported_at ?? undefined,
            song,
          },
        });
      }

      case 'getSong': {
        const id = params.id ?? '';
        const rows = (await loadAllOwned()).filter((r) => r.file_id === id);
        if (!rows.length) return sendSubsonic(reply, params, { error: { code: 70, message: 'Song not found' } }, 'failed');
        return sendSubsonic(reply, params, { song: toSubsonicSong(rows[0]!) });
      }

      case 'getRandomSongs': {
        const size = Math.max(1, Math.min(100, Number(params.size ?? 20) || 20));
        const rows = await loadAllOwned();
        const shuffled = [...rows].sort(() => Math.random() - 0.5).slice(0, size);
        return sendSubsonic(reply, params, { randomSongs: { song: shuffled.map(toSubsonicSong) } });
      }

      case 'search2':
      case 'search3': {
        const query = (params.query ?? '').trim().toLowerCase();
        const rows = await loadAllOwned();
        const matchedSongs = rows.filter((r) => {
          if (!query || query === '""') return true;
          const title = (r.unit_title || r.work_title || '').toLowerCase();
          const artist = String(r.work_meta?.artistName ?? '').toLowerCase();
          const album = String(r.work_meta?.albumTitle ?? r.work_title ?? '').toLowerCase();
          return title.includes(query) || artist.includes(query) || album.includes(query);
        });
        // Clients page with <kind>Count / <kind>Offset; a count of 0 means "none of these".
        const page = <T>(all: T[], kind: 'song' | 'album' | 'artist'): T[] => {
          const count = Number(params[`${kind}Count`] ?? 20);
          const offset = Number(params[`${kind}Offset`] ?? 0);
          const from = Number.isInteger(offset) && offset > 0 ? offset : 0;
          return all.slice(from, from + (Number.isInteger(count) && count >= 0 ? count : 20));
        };
        const albumMap = new Map<string, ReturnType<typeof toSubsonicSong>>();
        const artistMap = new Map<string, { id: string; name: string; albumCount: number }>();
        for (const s of matchedSongs.map(toSubsonicSong)) {
          if (!albumMap.has(s.albumId)) {
            albumMap.set(s.albumId, s);
            const ar = artistMap.get(s.artistId) ?? { id: s.artistId, name: s.artist, albumCount: 0 };
            ar.albumCount++;
            artistMap.set(s.artistId, ar);
          }
        }
        const song = page(matchedSongs, 'song').map(toSubsonicSong);
        const album = page([...albumMap.values()], 'album').map((s) => ({ id: s.albumId, name: s.album, artist: s.artist, artistId: s.artistId, coverArt: s.coverArt, songCount: 1, duration: s.duration }));
        const artist = page([...artistMap.values()], 'artist');
        return sendSubsonic(reply, params, op === 'search2' ? { searchResult2: { artist, album, song } } : { searchResult3: { artist, album, song } });
      }

      case 'getPlaylists': {
        const { rows } = await db.query<{ id: string; title: string; description: string | null; created_at: string; updated_at: string; song_count: number; duration_ms: string }>(
          `select p.id, p.title, p.description, p.created_at::text, p.updated_at::text,
                  count(t.id)::int as song_count, coalesce(sum(t.duration_ms), 0)::text as duration_ms
             from music_playlist p
             left join music_playlist_track t on t.playlist_id = p.id
            where p.owner_id = $1 or p.is_shared = true or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $1)
            group by p.id order by p.updated_at desc`,
          [user.id],
        ).catch(() => ({ rows: [] }));
        return sendSubsonic(reply, params, {
          playlists: {
            playlist: rows.map((p) => ({
              id: p.id,
              name: p.title,
              comment: p.description ?? undefined,
              owner: user.username,
              public: true,
              songCount: p.song_count,
              duration: Math.round(Number(p.duration_ms) / 1000),
              created: p.created_at,
              changed: p.updated_at,
            })),
          },
        });
      }

      case 'getPlaylist': {
        const id = params.id ?? '';
        const { rows: [pl] } = await db.query<{ id: string; title: string; description: string | null; created_at: string; updated_at: string }>(
          `select p.id, p.title, p.description, p.created_at::text, p.updated_at::text
             from music_playlist p
            where p.id = $1
              and (p.owner_id = $2 or p.is_shared = true or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $2))`,
          [id, user.id],
        ).catch(() => ({ rows: [] }));
        if (!pl) return sendSubsonic(reply, params, { error: { code: 70, message: 'Playlist not found' } }, 'failed');
        const { rows: tracks } = await db.query<{ file_id: string | null; work_id: string | null; title: string; artist_name: string; album_title: string | null; duration_ms: number | null }>(
          `select file_id, work_id, title, artist_name, album_title, duration_ms from music_playlist_track where playlist_id = $1 order by position asc`,
          [id],
        );
        const entry = tracks.filter((t) => t.file_id).map((t) => ({
          id: t.file_id!,
          title: t.title,
          artist: t.artist_name,
          album: t.album_title ?? '',
          albumId: t.work_id ?? undefined,
          coverArt: t.work_id ? `al-${t.work_id}` : undefined,
          duration: Math.max(1, Math.round((t.duration_ms ?? 180_000) / 1000)),
          type: 'music',
          isDir: false,
          isVideo: false,
        }));
        return sendSubsonic(reply, params, {
          playlist: {
            id: pl.id,
            name: pl.title,
            comment: pl.description ?? undefined,
            owner: user.username,
            public: true,
            songCount: entry.length,
            duration: entry.reduce((s, e) => s + e.duration, 0),
            created: pl.created_at,
            changed: pl.updated_at,
            entry,
          },
        });
      }

      case 'getLyricsBySongId': {
        const id = params.id ?? '';
        const local = await readLocalLrcForFile(db, id);
        if (!local) return sendSubsonic(reply, params, { lyricsList: { structuredLyrics: [] } });
        const lines = parseLrcToStructuredLines(local.syncedLyrics ?? local.raw);
        return sendSubsonic(reply, params, {
          lyricsList: {
            structuredLyrics: [{
              displayArtist: '',
              displayTitle: '',
              lang: 'und',
              synced: Boolean(local.syncedLyrics),
              line: lines,
            }],
          },
        });
      }

      case 'getCoverArt': {
        const id = (params.id ?? '').replace(/^al-/, '');
        if (!id) return reply.code(404).send();
        const { rows: [row] } = await db.query<{ metadata: Record<string, unknown> | null; album_mbid: string | null }>(
          `select w.metadata,
                  (select e.value from external_id e where e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current' limit 1) as album_mbid
             from work w where w.id = $1 and w.kind in ('artist', 'album', 'track')`,
          [id],
        ).catch(() => ({ rows: [] }));
        const url = row ? coverUrlOf(row.metadata, row.album_mbid) : null;
        if (!url) return reply.code(404).send();
        return reply.redirect(url, 302);
      }

      case 'stream':
      case 'download': {
        const why = playbackRefusal(req, viewer, { kind: op === 'download' ? 'download' : 'play' });
        if (why) return sendSubsonic(reply, params, { error: { code: 50, message: why } }, 'failed');
        const id = params.id ?? '';
        const { rows: [fRow] } = await db.query<{ id: string; path: string; durationMs: number | null }>(
          `select f.id, f.path, ${TRACK_MS} as "durationMs" from file f join work w on w.id = f.work_id left join unit u on u.id = f.unit_ids[1]
            where f.id = $1 and w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'`,
          [id],
        ).catch(() => ({ rows: [] }));
        if (!fRow?.path) return reply.code(404).send({ error: 'Audio file not found' });
        const wantRaw = params.format === 'raw';
        const maxBitRate = op === 'stream' && !wantRaw && params.maxBitRate ? Number(params.maxBitRate) : undefined;
        const reqFmt = op === 'stream' && !wantRaw && params.format ? params.format : undefined;
        const offsetSec = op === 'stream' && params.timeOffset ? Number(params.timeOffset) : 0;
        return streamAudioWithProfile(req, reply, fRow, {
          format: reqFmt,
          bitrate: maxBitRate && Number.isFinite(maxBitRate) && maxBitRate > 0 ? maxBitRate : undefined,
          offsetSec: Number.isFinite(offsetSec) && offsetSec > 0 ? offsetSec : 0,
          attachmentName: op === 'download' ? basename(fRow.path) : undefined,
          noConvert: !policyOf(viewer).transcode,
          ...(op === 'stream' ? { maxKbps: awayLimit(req, viewer), durationMs: fRow.durationMs } : {}),
        });
      }

      case 'scrobble': {
        const id = params.id ?? '';
        const submission = params.submission !== 'false';
        const rows = (await loadAllOwned()).filter((r) => r.file_id === id);
        if (rows[0]) {
          const song = toSubsonicSong(rows[0]);
          void dispatchExternalScrobble(
            db,
            user.id,
            submission ? 'scrobble' : 'now_playing',
            { artist: song.artist, title: song.title, album: song.album, durationSec: song.duration },
            fetchImpl,
          );
        }
        return sendSubsonic(reply, params, {});
      }

      case 'star':
      case 'unstar': {
        const rawId = params.albumId || params.id || '';
        if (rawId) {
          // Resolve file_id -> work_id if needed
          const { rows: [f] } = await db.query<{ work_id: string }>(`select work_id from file where id = $1`, [rawId]).catch(() => ({ rows: [] }));
          const workId = f?.work_id ?? rawId;
          // Only a title they may see (a film or show id works here too, so the rating limit and libraries apply).
          if (!(await canAccessWork(db, viewer, workId))) return sendSubsonic(reply, params, { error: { code: 70, message: 'Not found' } }, 'failed');
          if (op === 'star') {
            await db.query(
              `insert into user_rating (user_id, work_id, rating, rated_at) values ($1, $2, 10, now())
               on conflict (user_id, work_id) do update set rating = 10, rated_at = now()`,
              [user.id, workId],
            ).catch(() => undefined);
          } else {
            await db.query(`delete from user_rating where user_id = $1 and work_id = $2`, [user.id, workId]).catch(() => undefined);
          }
        }
        return sendSubsonic(reply, params, {});
      }

      case 'getStarred':
      case 'getStarred2': {
        const { rows: rated } = await db.query<{ work_id: string }>(
          `select work_id from user_rating where user_id = $1 and rating >= 8 order by rated_at desc limit 100`,
          [user.id],
        ).catch(() => ({ rows: [] }));
        const set = new Set(rated.map((r) => r.work_id));
        const songs = (await loadAllOwned()).filter((r) => set.has(r.work_id)).map(toSubsonicSong);
        return sendSubsonic(reply, params, op === 'getStarred' ? { starred: { song: songs } } : { starred2: { song: songs } });
      }

      default:
        return sendSubsonic(reply, params, { error: { code: 0, message: `Unsupported OpenSubsonic method: ${op}` } }, 'failed');
    }
  };

  // Own scope so the form parser (the advertised formPost extension) stays off the cookie-authenticated /api routes.
  void app.register(async (rest) => {
    rest.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));
    rest.get<{ Params: { op: string } }>('/rest/:op', handleSubsonic);
    rest.post<{ Params: { op: string } }>('/rest/:op', handleSubsonic);
  });
}
