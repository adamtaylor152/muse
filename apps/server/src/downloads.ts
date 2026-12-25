// Offline downloads for the Muse Playback API (docs/API.md): a TV or phone app keeps a film or episode on the device.
//
// A download is a grant: one person may keep one file on one device until a date. There is no DRM and no key in it.
//   - Only a device signed in with its own token (device-sign-in.ts, music-mobile.ts) can hold one. An API key or a
//     browser session cannot ask for one, read one or fetch its bytes.
//   - It is good only while everything it rests on is: the device's sign-in, the person's `download` and `play` rules
//     (playback-policy.ts), and their sight of the title (access.ts, through `playableFile`). All of that is asked
//     again on every request, the bytes included. A grant that no longer holds is removed and the device is told.
//   - The original file is sent by the one function every video stream uses (video.ts `sendVideoFile`). A converted
//     copy is the existing converted stream (transcode.ts), started by the one route that starts them, so it takes a
//     converting slot like any other; its parts are fetched under the grant instead of under a playback session.
//   - What is already on a device cannot be taken back by the server. The contract with apps is that they ask for
//     their list when online and delete what is no longer in it.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { scopeFor, withinScope } from './access.ts';
import { authEvents, can, type User } from './auth.ts';
import { FORWARDED } from './client-api.ts';
import { onClientEvent, tellClients, type DownloadEndReason } from './client-events.ts';
import { getSetting } from './jobs.ts';
import { fileKbps, isRemote, playbackRefusal, policyOf } from './playback-policy.ts';
import { getTranscoderConfig, type TranscodeRoutes } from './transcode.ts';
import { playableFile, playTarget, profileSchema, sendVideoFile, videoMime } from './video.ts';

/** Admin settings (Settings key `downloads`): how long a download lasts, and how many a device and a person may hold. */
export type DownloadSettings = { days: number; perDevice: number; perPerson: number };
export const DOWNLOAD_DEFAULTS: DownloadSettings = { days: 30, perDevice: 100, perPerson: 300 };
const RANGE: Record<keyof DownloadSettings, [number, number]> = { days: [1, 365], perDevice: [1, 1000], perPerson: [1, 5000] };
const settingKeys = Object.keys(RANGE) as (keyof DownloadSettings)[];
/** The settings, with anything missing or out of range read as its default. */
export async function getDownloadSettings(db: pg.Pool | pg.PoolClient): Promise<DownloadSettings> {
  const saved = (await getSetting<Partial<DownloadSettings>>(db, 'downloads')) ?? {};
  return Object.fromEntries(settingKeys.map((k) => [k, Number.isInteger(saved[k]) && saved[k]! >= RANGE[k][0] && saved[k]! <= RANGE[k][1] ? saved[k]! : DOWNLOAD_DEFAULTS[k]])) as DownloadSettings;
}

type Row = { id: string; titleId: string; episodeId: string | null; fileId: string; maxKbps: number | null; createdAt: Date; expiresAt: Date; size: number | null; durationMs: number | null; path: string };
const at = (id: string) => `/api/v1/playback/downloads/${id}`;
/** A download as apps see it. The addresses need the device's token like every other: nothing here works by itself. */
const shape = (r: Row) => ({
  id: r.id, titleId: r.titleId, episodeId: r.episodeId, fileId: r.fileId,
  quality: r.maxKbps == null ? 'original' as const : 'converted' as const, maxKbps: r.maxKbps,
  sizeBytes: r.maxKbps == null ? r.size : null, durationMs: r.durationMs,
  contentType: r.maxKbps == null ? videoMime(r.path) : 'application/vnd.apple.mpegurl',
  createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(),
  fileUrl: r.maxKbps == null ? `${at(r.id)}/file` : null,
  conversionUrl: r.maxKbps == null ? null : `${at(r.id)}/conversion`,
});

/** The file of a grant `g` is one this person may play now: the same test as `playableFile`, as SQL. `p` is their scope. */
const playable = (p: string) => `exists (select 1 from file f join work w on w.id = f.work_id
  where f.id = g.file_id and w.kind in ('movie', 'series') and w.status = 'active' and ${withinScope(p)})`;
const mayDownload = (user: User) => { const p = policyOf(user); return p.play && p.download; };

/**
 * Ends the downloads on a device that no longer hold for the person now signed in on it: run out, kept by someone
 * else (the device moved to another profile), a title they may no longer see, or downloads turned off for them. Each
 * is removed and the device's event stream is told. Runs before every read, so what a read returns is what holds.
 */
export async function sweepDownloads(db: pg.Pool | pg.PoolClient, user: User, deviceId: string) {
  const { rows } = await db.query<{ id: string; userId: string; reason: DownloadEndReason }>(
    `with dead as (
       select g.id, g.user_id, case when g.expires_at <= now() then 'expired' else 'not-allowed' end as reason
         from download_grant g
        where g.device_id = $1 and (g.expires_at <= now() or g.user_id <> $2 or not $4::boolean or not ${playable('$3')})
     ), gone as (delete from download_grant g using dead where g.id = dead.id)
     select id, user_id as "userId", reason from dead`,
    [deviceId, user.id, scopeFor(user), mayDownload(user)]);
  // Told to the person the download was: after a device moves to another profile, the new one hears nothing of the
  // old one's downloads. (The routes below also listen, and stop what an ended download had converting or being sent.)
  for (const r of rows) tellClients({ type: 'download.ended', userId: r.userId, deviceId, downloadId: r.id, reason: r.reason });
}

const uuid = { type: 'string', format: 'uuid' } as const;
const idParam = { type: 'object', properties: { id: uuid } } as const;
const NOT_FOUND = { error: 'Download not found' };
const DEVICE_ONLY = { error: 'Downloads are kept by an app or TV signed in to Muse as a device. Ask from the device that will hold the download, with its own token.', code: 'device-required' };

export function downloadRoutes(app: FastifyInstance, { db, transcoder }: { db: pg.Pool; transcoder: TranscodeRoutes }) {
  /** Converted streams started for a download, by stream id. A stream not listed here is not served under a grant. */
  type Held = { downloadId: string; userId: string; household: string; tokenHash: string };
  const conversions = new Map<string, Held>();
  /** Downloads and households with a conversion being started right now: between asking and the stream existing. */
  const starting = new Set<string>();
  /** File responses being sent, so one can be cut the moment its download ends. */
  const sending = new Set<Held & { cut: () => void }>();

  /** Stops everything matching: converting, and bytes on their way. */
  const stop = async (match: (h: Held) => boolean) => {
    for (const s of [...sending]) if (match(s)) s.cut();
    for (const [streamId, h] of [...conversions]) if (match(h)) { conversions.delete(streamId); await transcoder.remove(streamId); }
  };
  // A download that ended (removed, run out, no longer allowed: the sweep above and DELETE below both say so), a
  // device signed out or moved to another profile, a person signed out everywhere, removed, or whose rules changed.
  const unhook = onClientEvent((e) => { if (e.type === 'download.ended') void stop((h) => h.downloadId === e.downloadId).catch(() => undefined); });
  const onSessionRevoked = (hash: string) => { void stop((h) => h.tokenHash === hash).catch(() => undefined); };
  const onUserRevoked = (userId: string) => { void stop((h) => h.userId === userId).catch(() => undefined); };
  authEvents.on('session-revoked', onSessionRevoked);
  authEvents.on('user-revoked', onUserRevoked);
  app.addHook('onClose', async () => { unhook(); authEvents.off('session-revoked', onSessionRevoked); authEvents.off('user-revoked', onUserRevoked); });
  const holder = (req: FastifyRequest, who: { user: User }, downloadId: string): Held =>
    ({ downloadId, userId: who.user.id, household: who.user.parentId ?? who.user.id, tokenHash: req.sessionTokenHash ?? '' });

  /** The device asking and the person it is signed in as; otherwise the refusal has been sent. */
  const device = (req: FastifyRequest, reply: FastifyReply): { user: User; deviceId: string } | undefined => {
    if (!req.user) { reply.code(401).send({ error: 'Sign in first' }); return undefined; }
    if (!req.mobileDeviceId) { reply.code(403).send(DEVICE_ONLY); return undefined; }
    return { user: req.user, deviceId: req.mobileDeviceId };
  };

  /** The downloads that hold on this device for this person now (one of them with `id`), newest first. */
  const held = async (who: { user: User; deviceId: string }, id?: string, q: pg.Pool | pg.PoolClient = db) => {
    await sweepDownloads(q, who.user, who.deviceId);
    return (await q.query<Row>(
      `select g.id, g.work_id as "titleId", g.unit_id as "episodeId", g.file_id as "fileId", g.max_kbps as "maxKbps", g.created_at as "createdAt", g.expires_at as "expiresAt",
              f.size::float8 as size, f.duration_ms::float8 as "durationMs", f.path
         from download_grant g join file f on f.id = g.file_id
        where g.device_id = $1 and g.user_id = $2 and g.expires_at > now() and $4::boolean and ${playable('$3')} and ($5::uuid is null or g.id = $5)
        order by g.created_at desc, g.id`,
      [who.deviceId, who.user.id, scopeFor(who.user), mayDownload(who.user), id ?? null])).rows;
  };
  const refused = (reply: FastifyReply, why: string) => reply.code(403).send({ error: why, code: 'playback-policy' });

  // How long downloads last and how many may be held. Admin only: the write through the auth guard, the read here.
  app.get('/api/settings/downloads', async (req, reply) => (can(req.user, 'admin') ? getDownloadSettings(db) : reply.code(403).send({ error: 'Only an admin can see these settings' })));
  app.put<{ Body: Partial<DownloadSettings> }>('/api/settings/downloads', {
    schema: { body: { type: 'object', additionalProperties: false, properties: Object.fromEntries(settingKeys.map((k) => [k, { type: 'integer', minimum: RANGE[k][0], maximum: RANGE[k][1] }])) } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only an admin can change these settings' });
    await db.query(`insert into setting (key, value) values ('downloads', $1) on conflict (key) do update set value = case when jsonb_typeof(setting.value) = 'object' then setting.value || excluded.value else excluded.value end`, [JSON.stringify(req.body ?? {})]);
    return getDownloadSettings(db);
  });

  /**
   * Keep a film or an episode on this device: the file as it is, or with `maxKbps` a converted copy at no more than
   * that bitrate (the file as it is when it is already within it). Asking again for the same file renews the download
   * and may change its quality. The auth guard has already held the request to the person's playback rules.
   */
  app.post<{ Body: { titleId: string; episodeId?: string; maxKbps?: number | null } }>('/api/playback/downloads', {
    schema: { body: { type: 'object', required: ['titleId'], additionalProperties: false, properties: { titleId: uuid, episodeId: uuid, maxKbps: { type: ['integer', 'null'], minimum: 200, maximum: 1_000_000 } } } },
  }, async (req, reply) => {
    const who = device(req, reply);
    if (!who) return reply;
    const { user, deviceId } = who;
    // The same answer for a title that is not there and one this person may not see.
    const target = await playTarget(db, user, req.body.titleId, req.body.episodeId);
    if (!target || (req.body.episodeId && target.unit?.id !== req.body.episodeId)) return reply.code(404).send({ error: 'Title not found' });
    if (target.kind === 'series' && !req.body.episodeId) return reply.code(400).send({ error: 'Say which episode to download: send episodeId.' });
    const file = target.file && await playableFile(db, user, target.file.id);
    if (!file) return reply.code(409).send({ error: 'Muse has no file for this yet.', code: 'no-file' });
    const kbps = fileKbps(file);
    // A quality the file is already within needs no converting: that download is the file itself.
    const maxKbps = req.body.maxKbps != null && !(kbps != null && kbps <= req.body.maxKbps) ? req.body.maxKbps : null;
    // The file as it is, away from home, is held to the person's bitrate limit there, as playing it is. A converted
    // copy is held to it when it is made (the converting route applies the lower of the two).
    const why = maxKbps == null ? playbackRefusal(req, user, { kind: 'download', file })
      : policyOf(user).transcode ? undefined : 'A copy at this quality needs converting, and converting is turned off for your account.';
    if (why) return refused(reply, why);
    const c = await db.connect();
    try {
      await c.query('begin');
      // One at a time per household, so downloads asked for together cannot each slip under a limit.
      await c.query(`select pg_advisory_xact_lock(hashtext('downloads:' || $1))`, [user.parentId ?? user.id]);
      // Housekeeping: downloads of devices that have been signed out or whose sign-in ran out are over for good.
      await c.query(`delete from download_grant g using mobile_device m where m.id = g.device_id and (m.revoked_at is not null or m.refresh_expires_at <= now())`);
      await sweepDownloads(c, user, deviceId);
      const settings = await getDownloadSettings(c);
      const { rows: [n] } = await c.query<{ device: number; person: number }>(
        `select count(*) filter (where g.device_id = $2)::int as device, count(*)::int as person
           from download_grant g where g.user_id = $1 and g.expires_at > now() and not (g.device_id = $2 and g.file_id = $3)`, [user.id, deviceId, file.id]);
      const full = n!.device >= settings.perDevice ? `This device already holds ${n!.device} downloads, the most allowed. Remove one first.`
        : n!.person >= settings.perPerson ? `You already hold ${n!.person} downloads across your devices, the most allowed. Remove one first.` : undefined;
      if (full) {
        await c.query('commit'); // keeps the housekeeping
        return reply.code(429).send({ error: full, code: 'download-limit' });
      }
      const { rows: [made] } = await c.query<{ id: string; created: boolean }>(
        `insert into download_grant (user_id, device_id, file_id, work_id, unit_id, max_kbps, expires_at)
         values ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))
         on conflict (device_id, file_id) do update set max_kbps = excluded.max_kbps, expires_at = excluded.expires_at, unit_id = excluded.unit_id
         returning id, (xmax = 0) as created`,
        [user.id, deviceId, file.id, file.workId, target.unit?.id ?? null, maxKbps, settings.days]);
      const [row] = await held(who, made!.id, c);
      await c.query('commit');
      return row ? reply.code(made!.created ? 201 : 200).send(shape(row)) : reply.code(404).send({ error: 'Title not found' });
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  });

  /** This device's downloads that still hold. One that is not listed is over: the app deletes what it kept of it. */
  app.get('/api/playback/downloads', async (req, reply) => {
    const who = device(req, reply);
    return who ? { downloads: (await held(who)).map(shape) } : reply;
  });

  /** One download. 404 once it is over, as for one that never was or is another device's or another person's. */
  app.get<{ Params: { id: string } }>('/api/playback/downloads/:id', { schema: { params: idParam } }, async (req, reply) => {
    const who = device(req, reply);
    if (!who) return reply;
    const [row] = await held(who, req.params.id);
    return row ? shape(row) : reply.code(404).send(NOT_FOUND);
  });

  /** Keep a download for another full term, while the person may still download it (the guard, and the bitrate limit away from home). */
  app.post<{ Params: { id: string } }>('/api/playback/downloads/:id/renew', { schema: { params: idParam } }, async (req, reply) => {
    const who = device(req, reply);
    if (!who) return reply;
    const [row] = await held(who, req.params.id);
    if (!row) return reply.code(404).send(NOT_FOUND);
    const why = row.maxKbps == null ? playbackRefusal(req, who.user, { kind: 'download', file: row }) : undefined;
    if (why) return refused(reply, why);
    const { days } = await getDownloadSettings(db);
    await db.query(`update download_grant set expires_at = now() + make_interval(days => $2) where id = $1`, [row.id, days]);
    const [renewed] = await held(who, row.id);
    return renewed ? shape(renewed) : reply.code(404).send(NOT_FOUND);
  });

  /** Remove a download. The app deletes its copy; any converting still running for it stops. */
  app.delete<{ Params: { id: string } }>('/api/playback/downloads/:id', { schema: { params: idParam } }, async (req, reply) => {
    const who = device(req, reply);
    if (!who) return reply;
    await sweepDownloads(db, who.user, who.deviceId); // one that is already over answers 404 here as everywhere
    const { rowCount } = await db.query(`delete from download_grant where id = $1 and device_id = $2 and user_id = $3`, [req.params.id, who.deviceId, who.user.id]);
    if (!rowCount) return reply.code(404).send(NOT_FOUND);
    await stop((h) => h.downloadId === req.params.id);
    tellClients({ type: 'download.ended', userId: who.user.id, deviceId: who.deviceId, downloadId: req.params.id, reason: 'removed' });
    return reply.code(204).send();
  });

  /**
   * The bytes of a download of the original file, with Range, so an interrupted download carries on where it stopped.
   * Everything is asked again on every request: the device's sign-in (the guard), the grant, the person's sight of the
   * file and their playback rules as they are now.
   */
  app.get<{ Params: { id: string } }>('/api/playback/downloads/:id/file', { schema: { params: idParam } }, async (req, reply) => {
    const who = device(req, reply);
    if (!who) return reply;
    const [row] = await held(who, req.params.id);
    const file = row && await playableFile(db, who.user, row.fileId);
    if (!row || !file) return reply.code(404).send(NOT_FOUND);
    if (row.maxKbps != null) return reply.code(409).send({ error: 'This download is a converted copy. Start its conversion and fetch the parts.', code: 'download-converted' });
    const why = playbackRefusal(req, who.user, { kind: 'download', file });
    if (why) return refused(reply, why);
    // One request can be the whole film. It is remembered while it is being sent, so it stops with the download.
    const open = { ...holder(req, who, row.id), cut: () => { reply.raw.destroy(); } };
    sending.add(open);
    reply.raw.once('close', () => sending.delete(open));
    return sendVideoFile(req, reply, file);
  });

  /**
   * Start making the converted copy of a download: the existing converted stream, at the download's quality, for what
   * this device can play (`profile`, as for a play plan). Answers with its playlist; the device fetches the playlist,
   * `init.mp4` and every numbered part. A conversion that ends before the device has every part is started again and
   * fetched from its beginning: parts of two conversions are never mixed.
   */
  app.post<{ Params: { id: string }; Body: { profile: object; audioStreamIndex?: number | null; burnSubtitleStreamIndex?: number | null } }>('/api/playback/downloads/:id/conversion', {
    schema: { params: idParam, body: { type: 'object', required: ['profile'], additionalProperties: false, properties: {
      profile: profileSchema, audioStreamIndex: { type: ['integer', 'null'], minimum: 0, maximum: 9999 }, burnSubtitleStreamIndex: { type: ['integer', 'null'], minimum: 0, maximum: 9999 },
    } } },
  }, async (req, reply) => {
    const who = device(req, reply);
    if (!who) return reply;
    const [row] = await held(who, req.params.id);
    if (!row) return reply.code(404).send(NOT_FOUND);
    if (row.maxKbps == null) return reply.code(409).send({ error: 'This download is the file as it is. Fetch it from its fileUrl.', code: 'download-original' });
    // One at a time for a download, and for a household: a request that arrives while another is being started waits its turn.
    const mine = holder(req, who, row.id);
    const busy = (error: string) => reply.code(429).header('retry-after', '30').send({ error, code: 'download-busy' });
    if (starting.has(row.id) || starting.has(mine.household)) return busy('A converted copy is already being started. Try again in a moment.');
    starting.add(row.id).add(mine.household);
    let made;
    try {
      // Asking again for the same download ends its earlier conversion. Ones that no longer exist are forgotten.
      for (const [streamId, h] of [...conversions]) {
        if (h.downloadId === row.id || !transcoder.get(streamId)) { conversions.delete(streamId); await transcoder.remove(streamId); }
      }
      // One converted copy at a time for a household (an account and its managed profiles). A download has no viewer
      // waiting and no playback session, so the limit on streams at once does not hold it back: this does. It lasts
      // until the device ends the conversion (stopUrl) or has fetched nothing of it for fifteen minutes.
      if ([...conversions.values()].some((h) => h.household === mine.household)) return busy('Another download is being converted for your household. This one can start when it has finished.');
      // And never the server's last free converting slot, which stays for someone pressing play. (A server with one
      // slot converts a download only while nothing else is converting.)
      const slots = (await getTranscoderConfig(db)).maxConcurrent;
      if (transcoder.running() >= Math.max(1, slots - 1)) {
        return reply.code(503).header('retry-after', '30').send({ error: 'This server is busy converting what people are watching. The download can be converted when that is done.', code: 'transcode-busy' });
      }
      // Started by the one route that starts them, as this same caller from this same address: its decision, the
      // person's rules (converting allowed, the bitrate limit away from home) and the limit on how many run at once.
      const forward = Object.fromEntries(FORWARDED.flatMap((k) => (req.headers[k] === undefined ? [] : [[k, req.headers[k]]])));
      made = await app.inject({
        method: 'POST', url: '/api/video/transcodes', headers: forward, remoteAddress: req.ip || '0.0.0.0',
        payload: { ...req.body, fileId: row.fileId, maxKbps: row.maxKbps },
      });
      if (made.statusCode === 201) conversions.set((made.json() as { id: string }).id, mine);
    } finally {
      starting.delete(row.id);
      starting.delete(mine.household);
    }
    if (made.statusCode !== 201) return reply.code(made.statusCode).headers(made.statusCode === 503 ? { 'retry-after': String(made.headers['retry-after'] ?? 5) } : {}).send(made.json());
    const t = made.json() as { id: string; durationMs: number | null; video: string; audio: string | null; height: number | null; videoKbps: number | null; audioStreamIndex: number | null; burnSubtitleStreamIndex: number | null };
    return reply.code(201).send({
      id: t.id, downloadId: row.id, playlistUrl: `${at(row.id)}/conversion/${t.id}/index.m3u8`, stopUrl: `/api/v1/video/transcodes/${t.id}`,
      durationMs: t.durationMs, video: t.video, audio: t.audio, height: t.height, videoKbps: t.videoKbps, audioStreamIndex: t.audioStreamIndex, burnSubtitleStreamIndex: t.burnSubtitleStreamIndex,
    });
  });

  /** The playlist (index.m3u8), the init segment (init.mp4) and the parts (0.m4s, 1.m4s, …) of a download's conversion. */
  app.get<{ Params: { id: string; transcodeId: string; name: string } }>('/api/playback/downloads/:id/conversion/:transcodeId/:name', {
    schema: { params: { type: 'object', properties: { id: uuid, transcodeId: uuid, name: { type: 'string', pattern: '^(index\\.m3u8|init\\.mp4|\\d{1,7}\\.m4s)$' } } } },
  }, async (req, reply) => {
    const who = device(req, reply);
    if (!who) return reply;
    const [row] = await held(who, req.params.id);
    if (!row || row.maxKbps == null) {
      await stop((h) => h.downloadId === req.params.id && h.tokenHash === req.sessionTokenHash); // an ended download converts nothing
      return reply.code(404).send(NOT_FOUND);
    }
    const policy = policyOf(who.user);
    let t = conversions.get(req.params.transcodeId)?.downloadId === row.id ? transcoder.get(req.params.transcodeId) : undefined;
    // The stream is this person's, of this download's file, and they may still have it: converting allowed, within
    // their bitrate limit from where they are now, the file still theirs to play. Otherwise it ends here.
    if (t && !(t.userId === who.user.id && t.file.id === row.fileId && policy.transcode
      && !(isRemote(req) && policy.maxRemoteBitrateKbps != null && (t.kbps == null || t.kbps > policy.maxRemoteBitrateKbps))
      && await playableFile(db, who.user, row.fileId))) {
      conversions.delete(t.id);
      await transcoder.remove(t.id);
      t = undefined;
    }
    // Not counted as playing: no playback session is asked for, so it takes none of the person's streams at once.
    return transcoder.serve(req, reply, t, req.params.name, false);
  });
}
