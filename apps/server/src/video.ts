// Video for Muse's own players: the file itself over HTTP with Range (so a browser can seek in a large file), short-lived
// signed URLs for clients that cannot send a cookie or API key with a media request, and the playback decision.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { getSetting } from './jobs.ts';
import { sendAudioFileWithRange } from './music-audio.ts';
import { decidePlayback, type CapabilityProfile } from './playback-decision.ts';
import { applyPolicy, fileKbps, isRemote, playbackRefusal, policyOf } from './playback-policy.ts';
import { scopeFor, withinScope, type Viewer } from './access.ts';
import { USER_COLS, type User } from './auth.ts';
import { isSealed, seal, unseal } from './secrets.ts';
import { probeFileStreams, STREAM_COLS, type FileStream } from './streams.ts';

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

const uuid = { type: 'string', format: 'uuid' } as const;
const idParam = { type: 'object', properties: { id: uuid } } as const;
const short = { type: 'string', minLength: 1, maxLength: 24 } as const;
const dim = { type: 'integer', minimum: 1, maximum: 100_000 } as const;
const profileSchema = {
  type: 'object', required: ['containers', 'video', 'audio'], additionalProperties: false,
  properties: {
    containers: { type: 'array', maxItems: 32, items: short },
    video: { type: 'array', maxItems: 64, items: { type: 'object', required: ['codec'], additionalProperties: false, properties: {
      codec: short, maxWidth: dim, maxHeight: dim, maxBitDepth: { type: 'integer', minimum: 8, maximum: 16 }, hdr: { type: 'array', maxItems: 8, items: short },
    } } },
    audio: { type: 'array', maxItems: 64, items: { type: 'object', required: ['codec'], additionalProperties: false, properties: { codec: short, maxChannels: { type: 'integer', minimum: 1, maximum: 64 } } } },
    audioTrackSwitching: { type: 'boolean' },
  },
} as const;

export function videoRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const send = async (req: Parameters<typeof sendAudioFileWithRange>[0], reply: Parameters<typeof sendAudioFileWithRange>[1], file: PlayableFile) => {
    const st = await stat(file.path).catch(() => null);
    if (!st?.isFile()) return reply.code(404).send({ error: 'The file is missing on disk' });
    const type = VIDEO_MIME[extname(file.path).toLowerCase()] ?? 'application/octet-stream';
    const headers = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
    // A HEAD answers with the headers alone: sending the stream would read the whole file off the disk for nothing.
    if (req.method === 'HEAD') {
      reply.hijack(); // Fastify would report an empty body as zero bytes long
      reply.raw.writeHead(200, { ...headers, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store', 'content-type': type, 'content-length': String(st.size) }).end();
      return reply;
    }
    return sendAudioFileWithRange(req, reply, file.path, type, { cacheControl: 'private, no-store', extraHeaders: headers });
  };

  /** Answers 403 with the reason when this person's playback rules (playback-policy.ts) do not let them play this file from here. */
  const policyRefused = (req: FastifyRequest, reply: FastifyReply, user: Parameters<typeof playbackRefusal>[1], file: PlayableFile) => {
    const why = playbackRefusal(req, user, { file });
    return why ? reply.code(403).send({ error: why, code: 'playback-policy' }) : undefined;
  };

  /** The file as it is, with Range, for a signed-in person (cookie, API key or Bearer). */
  app.get<{ Params: { id: string } }>('/api/video/files/:id/stream', { schema: { params: idParam } }, async (req, reply) => {
    const file = await playableFile(db, req.user, req.params.id);
    if (!file) return reply.code(404).send({ error: 'File not found' });
    return policyRefused(req, reply, req.user, file) ?? send(req, reply, file);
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
    return policyRefused(req, reply, user.viewer, file) ?? send(req, reply, file); // and their playback rules as they are now
  });

  /**
   * Can this client play this file as it is? The client sends what it can play; the answer is direct play, or what
   * stands in the way, in words a viewer can read. A file not read yet is read now.
   */
  app.post<{ Body: { fileId: string; profile: CapabilityProfile; audioStreamIndex?: number | null } }>('/api/playback/decision', {
    schema: { body: { type: 'object', required: ['fileId', 'profile'], additionalProperties: false, properties: {
      fileId: uuid, profile: profileSchema, audioStreamIndex: { type: ['integer', 'null'], minimum: 0, maximum: 9999 },
    } } },
  }, async (req, reply) => {
    const found = await playableFile(db, req.user, req.body.fileId);
    if (!found) return reply.code(404).send({ error: 'File not found' });
    let file = found;
    const read = async () => (await db.query<FileStream>(`select ${STREAM_COLS} from file_stream where file_id = $1 order by idx`, [found.id])).rows;
    let streams = await read();
    if (!streams.length) {
      await probeFileStreams(db, file).catch(() => null);
      streams = await read();
      file = (await playableFile(db, req.user, req.body.fileId)) ?? file; // the probe also measures its length
    }
    const wanted = req.body.audioStreamIndex;
    if (wanted != null && !streams.some((x) => x.kind === 'audio' && x.idx === wanted)) return reply.code(400).send({ error: 'This file has no audio track with that index' });
    const decision = decidePlayback(file, streams, req.body.profile, { audioStreamIndex: req.body.audioStreamIndex });
    return { fileId: file.id, workId: file.workId, durationMs: file.durationMs, ...applyPolicy(decision, policyOf(req.user), { remote: isRemote(req), kbps: fileKbps(file) }) };
  });
}
