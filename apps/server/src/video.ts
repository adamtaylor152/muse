// Video for Muse's own players: the file itself over HTTP with Range (so a browser can seek in a large file), short-lived
// signed URLs for clients that cannot send a cookie or API key with a media request, and the playback decision.
import { extraName } from './extras.ts';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { getSetting } from './jobs.ts';
import { sendAudioFileWithRange } from './music-audio.ts';
import { capToQuality, decidePlayback, type CapabilityProfile } from './playback-decision.ts';
import { applyPolicy, fileKbps, isRemote, playbackRefusal, policyOf, streamsAreCounted, UNCOUNTED_CHECK_MS, uncountedStreamRefusal } from './playback-policy.ts';
import { DEVICE, pickAudio, pickSubtitle, titleChoice, withTitleChoice, preferencesFor } from './playback-preferences.ts';
import { scopeFor, withinScope, type Viewer } from './access.ts';
import { USER_COLS, type User } from './auth.ts';
import { isSealed, seal, unseal } from './secrets.ts';
import { addressKind, localAddresses } from './port-mapping.ts';
import { isImageSubtitle } from './mediainfo.ts';
import { keyframeIndexEnabled, probeFileStreams, STREAM_COLS, type FileStream } from './streams.ts';

const VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.avi': 'video/x-msvideo', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.wmv': 'video/x-ms-wmv', '.ogv': 'video/ogg',
};

/** How long a signed stream URL works. A player asks for a new one when it needs to. */
export const SIGNED_URL_TTL_SEC = 6 * 3600;

export type PlayableFile = { id: string; path: string; workId: string; unitIds: string[]; durationMs: number | null; size: number | null };

/**
 * The one place that says whether a person may play a file: a film or episode file of a title in the library, within
 * their libraries and rating limit (access.ts). Everything that serves video (the stream, signed URLs, the decision,
 * subtitles) asks here.
 */
export async function playableFile(db: pg.Pool, user: Viewer | undefined, fileId: string): Promise<PlayableFile | undefined> {
  return (await db.query<PlayableFile>(
    `select f.id, f.path, f.work_id as "workId", f.unit_ids as "unitIds", f.duration_ms::float8 as "durationMs", f.size::float8 as size
       from file f join work w on w.id = f.work_id
      where f.id = $1 and w.kind in ('movie', 'series') and w.status = 'active' and ${withinScope('$2')}`,
    [fileId, scopeFor(user)],
  )).rows[0];
}

type Episode = { id: string; title: string | null; season: number; episode: number; fileId: string; durationMs: number | null; watched: boolean; positionMs: number; updatedAt: string | null };
export type PlayTarget = {
  workId: string; kind: 'movie' | 'series'; title: string; year: number | null;
  /** The episode to play, for a series. */
  unit: { id: string; season: number; episode: number; title: string | null } | null;
  /** Null when Muse has no file for it. */
  file: { id: string; durationMs: number | null } | null;
  /** Where this person left off, and whether they have already seen it. */
  positionMs: number; watched: boolean;
  /** Set when what plays is one of the title's extras: no watched state, no history, nothing after it. */
  extra?: true;
  /** Every file Muse has of what plays, best first, when there is more than one: ask again with `file` to play another. */
  versions?: Version[];
  /** The episode after this one that has a file. */
  next: { unitId: string; season: number; episode: number; title: string | null } | null;
};

export type Version = { fileId: string; label: string; size: number; durationMs: number | null };

/**
 * The files of a film or an episode, largest first, and the one to play: the one asked for, else the one this person
 * was part way through, else the largest.
 */
async function versionsOf(db: pg.Pool, workId: string, unitId: string | null, me: string | null, resuming: boolean, wanted?: string): Promise<{ file?: Version; versions?: Version[] }> {
  const read = async () => (await db.query<Omit<Version, 'label'> & { path: string; probed: boolean; width: number | null; height: number | null; hdr: string[] | null; codec: string | null; resolution: string | null; edition: string | null; played: Date | null }>(
    `select f.id as "fileId", f.path, (f.streams_probed_at is not null or f.stream_probe_failed_at is not null) as probed, f.size::float8 as size, f.duration_ms::float8 as "durationMs", v.width, v.height, v.hdr, v.codec,
            f.facts->>'resolution' as resolution, f.facts->>'edition' as edition,
            (select max(s.started_at) from playback_session s where s.file_id = f.id and s.user_id = $3) as played
       from file f left join lateral (select width, height, hdr, codec from file_stream where file_id = f.id and kind = 'video' order by idx limit 1) v on true
      where f.work_id = $1 and f.extra is null and ($2::uuid is null or $2 = any (f.unit_ids)) order by f.size desc nulls last, f.id`, [workId, unitId, me])).rows;
  let rows = await read();
  // Told apart by what is in them, so one Muse has not looked inside yet is read now (the background pass usually has).
  const unread = rows.length > 1 ? rows.filter((r) => !r.probed) : [];
  if (unread.length) {
    await Promise.all(unread.map((r) => probeFileStreams(db, { id: r.fileId, path: r.path }).catch(() => null)));
    rows = await read();
  }
  const all = rows.map((r) => ({ fileId: r.fileId, label: versionLabel(r), size: r.size, durationMs: r.durationMs }));
  const last = resuming ? rows.filter((r) => r.played).sort((a, b) => Number(b.played) - Number(a.played))[0]?.fileId : undefined;
  const file = wanted ? all.find((v) => v.fileId === wanted) : all.find((v) => v.fileId === last) ?? all[0];
  return { file, ...(all.length > 1 ? { versions: all } : {}) };
}

const HDR_NAME: Record<string, string> = { dv: 'Dolby Vision', hdr10plus: 'HDR10+', hdr10: 'HDR10', hlg: 'HLG' };
const CODEC_NAME: Record<string, string> = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', mpeg2video: 'MPEG-2', mpeg4: 'MPEG-4', vc1: 'VC-1' };
/** What tells one version from another: "Extended, 4K HDR10, HEVC". A wide film is 1920 across and 800 high, and still 1080p. */
export function versionLabel(v: { width: number | null; height: number | null; hdr: string[] | null; codec: string | null; resolution?: string | null; edition?: string | null }): string {
  const w = v.width ?? 0;
  const size = w >= 3800 ? '4K' : w >= 2500 ? '1440p' : w >= 1900 ? '1080p' : w >= 1260 ? '720p' : v.height ? `${v.height}p` : v.resolution === '2160p' ? '4K' : v.resolution;
  const hdr = Object.keys(HDR_NAME).find((k) => v.hdr?.includes(k));
  return [v.edition, [size, hdr && HDR_NAME[hdr]].filter(Boolean).join(' '), v.codec && (CODEC_NAME[v.codec] ?? v.codec.toUpperCase())].filter(Boolean).join(', ') || 'Unknown quality';
}

/**
 * What pressing Play on a title should play for this person: the film, or for a series the episode asked for, else the
 * one they are partway through, else the first they have not seen. Undefined when they may not see the title.
 * With several versions, versionsOf says which; `fileId` asks for one by name, and a file that is not this title's is not found.
 */
export async function playTarget(db: pg.Pool, user: (Viewer & { id?: string }) | undefined, workId: string, unitId?: string, fileId?: string): Promise<PlayTarget | undefined> {
  const { rows: [work] } = await db.query<{ id: string; kind: 'movie' | 'series'; title: string; year: number | null }>(
    `select w.id, w.kind, w.title, w.year from work w
      where w.id = $1 and w.kind in ('movie', 'series') and w.status = 'active' and ${withinScope('$2')}`,
    [workId, scopeFor(user)],
  );
  if (!work) return undefined;
  const base = { workId: work.id, kind: work.kind, title: work.title, year: work.year };
  // An extra of the title (a trailer, a making-of) is asked for by its file id in the episode's place. It plays from
  // the start each time and never counts towards the title being watched (recordProgress).
  if (unitId) {
    const { rows: [x] } = await db.query<{ id: string; path: string; durationMs: number | null }>(
      `select id, path, duration_ms::float8 as "durationMs" from file where id = $1 and work_id = $2 and extra is not null`, [unitId, work.id]);
    if (x) return { ...base, title: `${work.title}: ${extraName(x.path)}`, unit: null, file: { id: x.id, durationMs: x.durationMs }, positionMs: 0, watched: false, next: null, extra: true };
  }
  const me = user?.id ?? null;
  if (work.kind === 'movie') {
    const { rows: [ws] } = await db.query<{ watched: boolean; positionMs: number }>(
      `select watched, position_ms::float8 as "positionMs" from watch_state where user_id = $2 and work_id = $1 and unit_id is null`, [work.id, me]);
    const { file, versions } = await versionsOf(db, work.id, null, me, (ws?.positionMs ?? 0) > 0, fileId);
    if (fileId && !file) return undefined;
    return {
      ...base, unit: null, file: file ? { id: file.fileId, durationMs: file.durationMs } : null, ...(versions ? { versions } : {}),
      positionMs: file ? ws?.positionMs ?? 0 : 0, watched: file ? ws?.watched ?? false : false, next: null,
    };
  }
  // Every episode that has a file, in order, specials last.
  const { rows: eps } = await db.query<Episode>(
    `select u.id, u.title, (u.numbering->'aired'->>'season')::int as season, (u.numbering->'aired'->>'episode')::int as episode,
            f.id as "fileId", f.duration_ms as "durationMs", coalesce(ws.watched, false) as watched, coalesce(ws.position_ms, 0)::float8 as "positionMs", ws.updated_at as "updatedAt"
       from unit u
       join lateral (select f.id, f.duration_ms::float8 as duration_ms from file f where u.id = any (f.unit_ids) and f.extra is null order by f.size desc nulls last limit 1) f on true
       left join watch_state ws on ws.user_id = $2 and ws.work_id = u.work_id and ws.unit_id = u.id
      where u.work_id = $1 and u.kind = 'episode' and u.numbering->'aired'->>'season' is not null
      order by (u.numbering->'aired'->>'season')::int = 0, 3, 4`, [work.id, me]);
  // The episode touched last, if it was left part way: an older half-watched one does not hold the show back.
  const when = (e: Episode) => (e.updatedAt ? new Date(e.updatedAt).getTime() : 0);
  const latest = eps.filter((e) => e.updatedAt).sort((a, b) => when(b) - when(a))[0];
  const inProgress = latest && latest.positionMs > 0 && !latest.watched ? latest : undefined;
  const lastSeen = eps.findLastIndex((e) => e.watched && e.season > 0);
  const ep = unitId ? eps.find((e) => e.id === unitId)
    : inProgress ?? eps.slice(lastSeen + 1).find((e) => !e.watched && e.season > 0) ?? eps.find((e) => !e.watched) ?? eps[0];
  if (!ep) {
    if (!unitId) return { ...base, unit: null, file: null, positionMs: 0, watched: false, next: null };
    // An episode Muse knows but has no file for: say which, so the player can say so.
    const { rows: [u] } = await db.query<{ id: string; title: string | null; season: number; episode: number }>(
      `select id, title, (numbering->'aired'->>'season')::int as season, (numbering->'aired'->>'episode')::int as episode from unit where id = $1 and work_id = $2 and kind = 'episode'`, [unitId, work.id]);
    return u ? { ...base, unit: u, file: null, positionMs: 0, watched: false, next: null } : undefined;
  }
  const { file, versions } = await versionsOf(db, work.id, ep.id, me, ep.positionMs > 0, fileId);
  if (!file) return undefined; // (the file asked for is not this episode's)
  const after = ep.season > 0 ? eps[eps.indexOf(ep) + 1] : undefined;
  return {
    ...base,
    unit: { id: ep.id, season: ep.season, episode: ep.episode, title: ep.title },
    file: { id: file.fileId, durationMs: file.durationMs }, ...(versions ? { versions } : {}),
    positionMs: ep.positionMs, watched: ep.watched,
    next: after && after.season > 0 ? { unitId: after.id, season: after.season, episode: after.episode, title: after.title } : null,
  };
}

let secret: Promise<string> | undefined;
/** The key signed URLs are made with: random, made on first use, kept sealed in settings. */
const signingSecret = (db: pg.Pool) => (secret ??= (async () => {
  const read = async () => {
    const saved = await getSetting<string>(db, 'video.streamSecret');
    try { return saved && isSealed(saved) ? unseal(saved) : undefined; } catch { return undefined; } // sealed with a key this server no longer has
  };
  const have = await read();
  if (have) return have;
  // First use (or an unreadable one): insert-if-absent, so servers starting together all end up reading the same key.
  // Only the exact unreadable value goes, so a key another server has just made is never removed.
  await db.query(`delete from setting where key = 'video.streamSecret' and value = $1::jsonb`, [JSON.stringify(await getSetting(db, 'video.streamSecret') ?? null)]);
  await db.query(`insert into setting (key, value) values ('video.streamSecret', $1) on conflict (key) do nothing`, [JSON.stringify(seal(randomBytes(32).toString('hex')))]);
  const made = await read();
  if (!made) throw new Error('Could not create the key for signed video links');
  return made;
})().catch((err) => { secret = undefined; throw err; }));

/** What a link is tied to besides the file and time: the person, their password as it was (changing it ends their links), and when one of their devices was last signed out (so does that). */
const userStamp = async (db: pg.Pool, userId: string) => {
  const { rows: [u] } = await db.query<User & { hash: string | null }>(`select ${USER_COLS}, coalesce(password_hash, '') || coalesce(links_reset_at::text, '') as hash from app_user where id = $1`, [userId]);
  return u && { viewer: u, stamp: createHmac('sha256', 'muse-video-link').update(u.hash ?? '').digest('base64url') };
};

const sign = (key: string, fileId: string, userId: string, stamp: string, exp: number) =>
  createHmac('sha256', key).update(`${fileId}:${userId}:${stamp}:${exp}`).digest('base64url');

/** A URL that plays this file for this person until it expires, with no cookie or key. Undefined when the person is gone. */
export async function signedStreamUrl(db: pg.Pool, fileId: string, userId: string, nowSec = Math.floor(Date.now() / 1000)) {
  const user = await userStamp(db, userId);
  if (!user) return undefined;
  const exp = nowSec + SIGNED_URL_TTL_SEC;
  const q = new URLSearchParams({ u: userId, e: String(exp), s: sign(await signingSecret(db), fileId, userId, user.stamp, exp) });
  return { url: `/api/video/signed/${fileId}?${q}`, expiresAt: new Date(exp * 1000).toISOString() };
}

// ---------- Casting: a link a device on the network (an Apple TV, a Chromecast) fetches the stream with ----------
// The device is not signed in, so the link carries its own proof: a ticket for one file, one person and one playback
// session. It works while that session is open, and no longer than the file could take to watch; every request made
// with it asks again whether the person may play the file.

/** How long a cast link can live at most: twice the file's length and an hour, up to twelve hours. */
const castTtlSec = (durationMs: number | null) => Math.min(12 * 3600, Math.round((durationMs ?? 0) / 500) + 3600);
const castSign = (key: string, fileId: string, userId: string, stamp: string, sessionId: string, exp: number) =>
  createHmac('sha256', key).update(`cast:${fileId}:${userId}:${stamp}:${sessionId}:${exp}`).digest('base64url');
// The ticket names the session; the session says whose it is and which file, and the signature covers both.
const TICKET = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d{1,12})\.([\w-]{43})$/;

/** The ticket for a file played in a session of this person's. Undefined when the person is gone. */
export async function castTicket(db: pg.Pool, file: PlayableFile, userId: string, sessionId: string, nowSec = Math.floor(Date.now() / 1000)) {
  const user = await userStamp(db, userId);
  if (!user) return undefined;
  const exp = nowSec + castTtlSec(file.durationMs);
  return { ticket: `${sessionId}.${exp}.${castSign(await signingSecret(db), file.id, userId, user.stamp, sessionId, exp)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/**
 * Who a ticket stands for and what it plays, or undefined: forged, expired, its session over, or the person no longer
 * allowed the file (their access as it is now, through playableFile).
 */
export async function castViewer(db: pg.Pool, ticket: string): Promise<{ viewer: User; file: PlayableFile; sessionId: string } | undefined> {
  const m = TICKET.exec(ticket);
  if (!m) return undefined;
  const [, sessionId, e, s] = m as unknown as [string, string, string, string];
  const exp = Number(e);
  const { rows: [session] } = await db.query<{ userId: string; fileId: string | null }>(`select user_id as "userId", file_id as "fileId" from playback_session where id = $1 and stopped_at is null`, [sessionId]);
  const user = session?.fileId ? await userStamp(db, session.userId) : undefined;
  if (!session?.fileId || !user) return undefined;
  const { userId, fileId } = session;
  const given = Buffer.from(s), expected = Buffer.from(castSign(await signingSecret(db), fileId, userId, user.stamp, sessionId, exp));
  if (given.length !== expected.length || !timingSafeEqual(given, expected) || exp < Date.now() / 1000) return undefined;
  const file = await playableFile(db, user.viewer, fileId);
  return file && { viewer: user.viewer, file, sessionId };
}

/** A cast device is another origin (a Chromecast reads HLS with script), and the ticket is all the proof there is. */
export const castHeaders = (reply: FastifyReply) => reply.header('access-control-allow-origin', '*').header('access-control-allow-headers', 'range').header('access-control-expose-headers', 'content-range, content-length');

/**
 * The address a device on the same network can reach Muse at: the one this browser used, unless that is this computer
 * alone (localhost), in which case the home-network address the Network page shows. Null when Muse listens only on
 * this computer.
 */
export async function reachableBase(req: FastifyRequest, { host = process.env.HOST ?? '127.0.0.1', port = Number(process.env.PORT ?? 4000), addresses = localAddresses } = {}): Promise<string | null> {
  const local = (h: string) => /^(localhost|[\w-]+\.localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)(:\d+)?$/i.test(h);
  // What a reverse proxy says the browser asked for. Believed from anyone: the answer goes only to whoever sent the
  // header, about their own session, so a made-up one spoils nobody's link but their own.
  const first = (name: string) => { const h = req.headers[name]; return typeof h === 'string' ? h.split(',')[0]!.trim() : ''; };
  const used = first('x-forwarded-host') || req.headers.host || '';
  const scheme = /^https?$/.test(first('x-forwarded-proto')) ? first('x-forwarded-proto') : req.protocol;
  if (/^([\w.-]+|\[[0-9a-f:]+\])(:\d+)?$/i.test(used) && !local(used)) return `${scheme}://${used}`;
  if (/^(localhost|127(\.\d{1,3}){3}|::1)$/i.test(host)) return null; // listening on this computer only
  // One address Muse was told to listen on, or (listening on all of them) the home-network one the Network page shows.
  // ponytail: in a container that address and port are the container's own; open Muse by its network address there.
  const lan = /^(0\.0\.0\.0|::)$/.test(host) ? (await addresses()).lan : host;
  return lan && addressKind(lan) === 'private' ? `http://${lan}:${port}` : null;
}

const uuid = { type: 'string', format: 'uuid' } as const;
const idParam = { type: 'object', properties: { id: uuid } } as const;
const short = { type: 'string', minLength: 1, maxLength: 24 } as const;
const dim = { type: 'integer', minimum: 1, maximum: 100_000 } as const;
export const profileSchema = {
  type: 'object', required: ['containers', 'video', 'audio'], additionalProperties: false,
  properties: {
    containers: { type: 'array', maxItems: 32, items: short },
    video: { type: 'array', maxItems: 64, items: { type: 'object', required: ['codec'], additionalProperties: false, properties: {
      codec: short, maxWidth: dim, maxHeight: dim, maxBitDepth: { type: 'integer', minimum: 8, maximum: 16 }, hdr: { type: 'array', maxItems: 8, items: short },
    } } },
    audio: { type: 'array', maxItems: 64, items: { type: 'object', required: ['codec'], additionalProperties: false, properties: { codec: short, maxChannels: { type: 'integer', minimum: 1, maximum: 64 } } } },
    audioTrackSwitching: { type: 'boolean' },
    refused: { enum: ['file', 'streams'] },
  },
} as const;

/** A file this person may play, with its stream rows. A file that has not been read yet is read now. */
export async function streamsFor(db: pg.Pool, user: Viewer | undefined, fileId: string): Promise<{ file: PlayableFile; streams: FileStream[] } | undefined> {
  let file = await playableFile(db, user, fileId);
  if (!file) return undefined;
  const read = async () => (await db.query<FileStream>(`select ${STREAM_COLS} from file_stream where file_id = $1 order by idx`, [fileId])).rows;
  let streams = await read();
  if (!streams.length) {
    await probeFileStreams(db, file).catch(() => null);
    streams = await read();
    file = (await playableFile(db, user, fileId)) ?? file; // the probe also measures its length
  }
  return { file, streams };
}

/** The mime type a video file is sent as, by its extension. */
export const videoMime = (path: string) => VIDEO_MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';

/**
 * Sends a video file, with Range. It checks nothing: the caller has already asked playableFile and the person's
 * playback rules. Every route that sends a film or episode as it is (the stream, signed links, cast links, a download
 * kept on a device) sends it through here.
 */
export async function sendVideoFile(req: FastifyRequest, reply: FastifyReply, file: PlayableFile) {
  const st = await stat(file.path).catch(() => null);
  if (!st?.isFile()) return reply.code(404).send({ error: 'The file is missing on disk' });
  const type = videoMime(file.path);
  const headers = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  // A HEAD answers with the headers alone: sending the stream would read the whole file off the disk for nothing.
  if (req.method === 'HEAD') {
    reply.hijack(); // Fastify would report an empty body as zero bytes long
    reply.raw.writeHead(200, { ...headers, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store', 'content-type': type, 'content-length': String(st.size) }).end();
    return reply;
  }
  return sendAudioFileWithRange(req, reply, file.path, type, { cacheControl: 'private, no-store', extraHeaders: headers });
}

export function videoRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const send = sendVideoFile;
  /** Answers 403 with the reason when this person's playback rules (playback-policy.ts) do not let them play this file from here. */
  const policyRefused = (req: FastifyRequest, reply: FastifyReply, user: Parameters<typeof playbackRefusal>[1], file: PlayableFile) => {
    const why = playbackRefusal(req, user, { file });
    return why ? reply.code(403).send({ error: why, code: 'playback-policy' }) : undefined;
  };

  /**
   * Answers 409 when this person has a limit on streams at once and has read this title too long with no session
   * playing it. A response that goes out is looked at again every minute, since one request can carry a whole film.
   */
  const uncounted = async (req: FastifyRequest, reply: FastifyReply, user: Parameters<typeof uncountedStreamRefusal>[1], file: PlayableFile) => {
    if (req.method === 'HEAD' || !(await streamsAreCounted(db, user))) return undefined; // a HEAD sends none of the film
    const why = await uncountedStreamRefusal(db, user, file);
    if (why) return reply.code(409).send(why);
    const again = setInterval(() => void uncountedStreamRefusal(db, user, file).then((no) => { if (no) reply.raw.destroy(); }, () => undefined), UNCOUNTED_CHECK_MS);
    again.unref();
    reply.raw.once('close', () => clearInterval(again));
    return undefined;
  };

  /** What to play for a title: the file, where this person left off, and the episode after it. */
  app.get<{ Params: { id: string }; Querystring: { unit?: string; file?: string } }>('/api/video/play/:id', {
    schema: { params: idParam, querystring: { type: 'object', additionalProperties: false, properties: { unit: uuid, file: uuid } } },
  }, async (req, reply) => (await playTarget(db, req.user, req.params.id, req.query.unit, req.query.file)) ?? reply.code(404).send({ error: 'Title not found' }));

  /** The file as it is, with Range, for a signed-in person (cookie, API key or Bearer). */
  app.get<{ Params: { id: string } }>('/api/video/files/:id/stream', { schema: { params: idParam } }, async (req, reply) => {
    const file = await playableFile(db, req.user, req.params.id);
    if (!file) return reply.code(404).send({ error: 'File not found' });
    return policyRefused(req, reply, req.user, file) ?? await uncounted(req, reply, req.user, file) ?? send(req, reply, file);
  });

  /** A signed URL for the same stream, for a player that cannot send a cookie or key with its media requests. */
  app.post<{ Params: { id: string } }>('/api/video/files/:id/stream-url', { schema: { params: idParam } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const file = await playableFile(db, req.user, req.params.id);
    if (file && policyRefused(req, reply, req.user, file)) return reply;
    return (file && await signedStreamUrl(db, file.id, req.user.id)) ?? reply.code(404).send({ error: 'File not found' });
  });

  /** The stream by signed URL: no sign-in, but only until it expires, and only while that person may still play the file. */
  app.get<{ Params: { id: string }; Querystring: { u: string; e: number; s: string } }>('/api/video/signed/:id', {
    schema: { params: idParam, querystring: { type: 'object', required: ['u', 'e', 's'], properties: { u: uuid, e: { type: 'integer', minimum: 0 }, s: { type: 'string', minLength: 20, maxLength: 64 } } } },
  }, async (req, reply) => {
    const refused = () => reply.code(403).send({ error: 'This link is not valid or has expired' });
    const { u, e, s } = req.query;
    const user = await userStamp(db, u);
    if (!user) return refused();
    const given = Buffer.from(s);
    const expected = Buffer.from(sign(await signingSecret(db), req.params.id, u, user.stamp, e));
    if (given.length !== expected.length || !timingSafeEqual(given, expected) || e < Date.now() / 1000) return refused();
    const file = await playableFile(db, user.viewer, req.params.id); // their access as it is now, not as it was when the link was made
    if (!file) return refused();
    return policyRefused(req, reply, user.viewer, file) ?? await uncounted(req, reply, user.viewer, file) ?? send(req, reply, file); // and their playback rules as they are now
  });

  /**
   * A link for a cast device: the file itself, or a converted stream of it (`transcodeId`), for the playback session
   * the person is watching in. 409 when no device could reach this server.
   */
  app.post<{ Body: { sessionId: string; transcodeId?: string } }>('/api/video/cast', {
    schema: { body: { type: 'object', required: ['sessionId'], additionalProperties: false, properties: { sessionId: uuid, transcodeId: uuid } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rows: [session] } = await db.query<{ fileId: string | null }>(`select file_id as "fileId" from playback_session where id = $1 and user_id = $2 and stopped_at is null`, [req.body.sessionId, req.user.id]);
    const file = session?.fileId ? await playableFile(db, req.user, session.fileId) : undefined;
    if (!file) return reply.code(404).send({ error: 'Start playing it first' });
    if (policyRefused(req, reply, req.user, file)) return reply;
    const base = await reachableBase(req);
    if (!base) return reply.code(409).send({ error: 'Muse is only listening on this computer, so another device cannot fetch the video from it. Open Muse by its address on your network, or let it listen there.', code: 'not-reachable' });
    const made = await castTicket(db, file, req.user.id, req.body.sessionId);
    if (!made) return reply.code(404).send({ error: 'Start playing it first' });
    const at = `${base}/api/video/cast/${made.ticket}`;
    return req.body.transcodeId
      ? { url: `${at}/${req.body.transcodeId}/index.m3u8`, contentType: 'application/vnd.apple.mpegurl', expiresAt: made.expiresAt }
      : { url: `${at}/file`, contentType: VIDEO_MIME[extname(file.path).toLowerCase()] ?? 'application/octet-stream', expiresAt: made.expiresAt };
  });

  /** The file by cast ticket, with Range: no sign-in, while the ticket holds and the person's playback rules allow. */
  app.get<{ Params: { ticket: string } }>('/api/video/cast/:ticket/file', async (req, reply) => {
    castHeaders(reply);
    const cast = await castViewer(db, req.params.ticket);
    if (!cast) return reply.code(403).send({ error: 'This link is not valid or has ended' });
    return policyRefused(req, reply, cast.viewer, cast.file) ?? send(req, reply, cast.file);
  });
  app.options('/api/video/cast/*', async (_req, reply) => castHeaders(reply).code(204).send());

  /**
   * Can this client play this file as it is? The client sends what it can play; the answer is direct play, or what
   * stands in the way, in words a viewer can read. A file not read yet is read now.
   */
  app.post<{ Body: { fileId: string; profile: CapabilityProfile; audioStreamIndex?: number | null; burnSubtitleStreamIndex?: number | null; deviceId?: string } }>('/api/playback/decision', {
    schema: { body: { type: 'object', required: ['fileId', 'profile'], additionalProperties: false, properties: {
      fileId: uuid, profile: profileSchema, audioStreamIndex: { type: ['integer', 'null'], minimum: 0, maximum: 9999 },
      burnSubtitleStreamIndex: { type: ['integer', 'null'], minimum: 0, maximum: 9999 }, deviceId: DEVICE,
    } } },
  }, async (req, reply) => {
    const found = await streamsFor(db, req.user, req.body.fileId);
    if (!found) return reply.code(404).send({ error: 'File not found' });
    const { file, streams } = found;
    const wanted = req.body.audioStreamIndex;
    if (wanted != null && !streams.some((x) => x.kind === 'audio' && x.idx === wanted)) return reply.code(400).send({ error: 'This file has no audio track with that index' });
    // The person's own choices (playback-preferences.ts): the tracks they prefer, and the quality they asked for.
    const preferences = await preferencesFor(db, req.user?.id, req.body.deviceId);
    // A track asked for outright decides. Otherwise decide as the file stands, then move to the preferred language
    // only if this client can play that track as it is and switch to it: a preference never makes a file need converting.
    // Converting copies the picture only with a keyframe index to cut it by: there is one, or one is made on first play.
    const canCopyVideo = keyframeIndexEnabled() || Boolean((await db.query(`select 1 from file_keyframes where file_id = $1`, [file.id])).rowCount);
    const burnSubtitleStreamIndex = req.body.burnSubtitleStreamIndex;
    if (burnSubtitleStreamIndex != null && !streams.some((x) => x.kind === 'subtitle' && x.idx === burnSubtitleStreamIndex && isImageSubtitle(x.codec))) return reply.code(400).send({ error: 'This file has no image subtitle track with that index' });
    let decision = decidePlayback(file, streams, req.body.profile, { audioStreamIndex: wanted, canCopyVideo, burnSubtitleStreamIndex });
    // What they picked in a player for this title before (its other episodes) comes before their general choices.
    const remembered = await titleChoice(db, req.user?.id, file.workId);
    const here = withTitleChoice(preferences, remembered);
    // (A file that has nothing in the language picked there falls back to the general choice.)
    const preferred = wanted == null ? pickAudio(streams, here) ?? pickAudio(streams, preferences) : null;
    if (preferred != null && preferred !== decision.audioStreamIndex && decision.audio.find((a) => a.index === preferred)?.selectable) {
      const withPreferred = decidePlayback(file, streams, req.body.profile, { audioStreamIndex: preferred, canCopyVideo, burnSubtitleStreamIndex });
      if (withPreferred.reasons.length <= decision.reasons.length) decision = withPreferred;
    }
    const selected = { audioStreamIndex: decision.audioStreamIndex, subtitleStreamIndex: remembered.subtitleLanguage === 'off' ? null : pickSubtitle(streams, here, decision.audioStreamIndex) ?? pickSubtitle(streams, preferences, decision.audioStreamIndex) };
    const [remote, kbps] = [isRemote(req), fileKbps(file)];
    const policy = policyOf(req.user);
    let policed = applyPolicy(decision, policy, { remote, kbps });
    // The quality they chose for where they are: a file above it is converted to fit. It never turns a file that plays
    // into one that is refused (converting turned off for them), and a lower limit on their account comes first.
    const maxKbps = remote ? preferences.remoteQualityKbps : preferences.homeQualityKbps;
    const quality = { maxKbps, over: maxKbps != null && kbps != null && kbps > maxKbps };
    if (quality.over && policy.transcode && !(remote && policy.maxRemoteBitrateKbps != null && policy.maxRemoteBitrateKbps <= maxKbps!)) policed = capToQuality(policed, maxKbps!, kbps);
    return { fileId: file.id, workId: file.workId, durationMs: file.durationMs, ...policed, bitrateKbps: kbps, mayConvert: policy.transcode, selected, remembered, quality, preferences };
  });
}
