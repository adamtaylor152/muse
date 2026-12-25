// The event stream of the Muse Playback API (docs/API.md): what a TV or phone app holds open to hear that something
// it shows has changed, so it can fetch it again through the normal routes.
//
//   - An event says what changed by id and nothing else: no titles, no tokens, no addresses that work by themselves.
//   - Every event is checked as it is sent, against the person as they are at that moment: the sign-in the stream was
//     opened with must still work, and a title is named only if their libraries, rating limit and tags let them see
//     it now (the same predicate as everywhere else, access.ts `withinScope`).
//   - One person's playback sessions, progress and downloads go to that person's own streams and nobody else's.
//   - Events are hints. Nothing is kept for a client that was away: on (re)connect it fetches what it shows again.
//
// These events travel on their own emitter, not the one `/api/events` reads (jobs.ts `events`): that stream passes
// most of what it hears to every browser, which is right for the web app's refresh signals and wrong for these.
import { EventEmitter } from 'node:events';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { scopeFor, withinScope } from './access.ts';
import { authEvents, hashToken, sessionCookie, USER_COLS, type User } from './auth.ts';
import { events } from './jobs.ts';

/** Why a playback session ended. */
export type SessionEndReason = 'stopped' | 'replaced' | 'timed-out' | 'paused-too-long' | 'hours-over' | 'signed-out' | 'device-removed' | 'ended-by-admin';
/** Why a download ended. `not-allowed`: the person may no longer see the title, or downloads were turned off for them. */
export type DownloadEndReason = 'removed' | 'expired' | 'not-allowed';

export type ClientEvent =
  /** A title was added, removed or changed. Goes to everyone who may see it. */
  | { type: 'title.changed'; workId: string }
  /** Where a person is in a title, or whether they have seen it, changed. Goes to that person. */
  | { type: 'progress.changed'; userId: string; workId: string; unitId: string | null }
  | { type: 'session.started'; userId: string; sessionId: string }
  | { type: 'session.ended'; userId: string; sessionId: string; reason: SessionEndReason; message: string | null }
  /** Goes to the device the download was kept on. */
  | { type: 'download.ended'; userId: string; deviceId: string; downloadId: string; reason: DownloadEndReason };

const bus = new EventEmitter();
bus.setMaxListeners(0);
/** Tells the open client streams. Never throws, and never waits: the change it reports has already happened. */
export const tellClients = (e: ClientEvent) => { bus.emit('event', e); };
/** For the server's own parts that act on these (downloads.ts stops what an ended download had running). Returns how to stop listening. */
export const onClientEvent = (fn: (e: ClientEvent) => void) => { bus.on('event', fn); return () => { bus.off('event', fn); }; };

// A player reports where it is every few seconds; other devices hear of it at most this often per title or episode.
const PROGRESS_EVERY_MS = 10_000;
const lastProgress = new Map<string, number>();
/** A person's place in a title moved. `now` (they finished it, or marked it) is told at once; a moving position at most every ten seconds. */
export function tellProgress(p: { userId: string; workId: string | null; unitId: string | null }, now = false) {
  if (!p.workId) return;
  const key = `${p.userId}:${p.unitId ?? p.workId}`;
  const at = Date.now();
  if (!now && at - (lastProgress.get(key) ?? 0) < PROGRESS_EVERY_MS) return;
  lastProgress.set(key, at);
  if (lastProgress.size > 5000) for (const [k, t] of lastProgress) if (at - t > PROGRESS_EVERY_MS) lastProgress.delete(k);
  tellClients({ type: 'progress.changed', userId: p.userId, workId: p.workId, unitId: p.unitId });
}

/** Open streams one person may have (every app and tab holds one). */
export const MAX_CLIENT_STREAMS = 10;
export const KEEP_ALIVE_SECONDS = 25;
/** Events are gathered for this long and sent together, so a burst (an import, a player's reports) costs one check. */
const GATHER_MS = 250;
/** More titles than this changing at once is sent as one `library.changed`. */
const MANY_TITLES = 50;
/** Events one stream holds while it gathers or sends. Past this they are dropped for one `library.changed`: look at everything again. */
const MAX_WAITING = 500;
/** Bytes written that a client has not taken. Past this the client is not reading, and the stream is closed. */
const MAX_UNREAD_BYTES = 1024 * 1024;

type Credential = { kind: 'device' | 'session' | 'key'; hash: string };

export function clientEventRoutes(app: FastifyInstance, { db, onKeepAlive, keepAliveMs = KEEP_ALIVE_SECONDS * 1000 }: {
  db: pg.Pool;
  /** Run for a device's stream with each keep-alive: ends downloads that are over (downloads.ts), which tells the stream. */
  onKeepAlive?: (user: User, deviceId: string) => Promise<unknown>;
  keepAliveMs?: number;
}) {
  // Activity that names a title (added, imported, upgraded, removed…) is the one place every such change passes through.
  const onActivity = (e: { type: string; data?: { workId?: string | null } }) => {
    if (e.type === 'activity' && typeof e.data?.workId === 'string') tellClients({ type: 'title.changed', workId: e.data.workId });
  };
  events.on('event', onActivity);

  let closing = false;
  const open = new Set<() => void>();
  const count = new Map<string, number>();
  app.addHook('preClose', (done) => {
    closing = true;
    events.off('event', onActivity);
    for (const close of [...open]) close();
    done();
  });

  /**
   * The person a stream was opened as, read again: undefined once the sign-in it was opened with no longer works (the
   * device was removed or its token replaced, the browser signed out, the key changed, the account gone).
   */
  const personNow = async (userId: string, c: Credential) => (await db.query<User>(
    `select ${USER_COLS} from app_user
      where id = $1 and case $2::text
        when 'device' then exists (select 1 from mobile_device d where d.access_token_hash = $3 and d.user_id = app_user.id and d.revoked_at is null and d.access_expires_at > now())
        when 'session' then exists (select 1 from session s where s.token = $3 and s.user_id = app_user.id and s.expires_at > now())
        else api_key = $3 end`, [userId, c.kind, c.hash])).rows[0];

  app.get('/api/playback/events', (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    if (closing) return reply.code(503).send({ error: 'Server is shutting down' });
    // What the stream was opened with, so it can be asked again later whether that still works.
    const key = req.headers['x-api-key'];
    const cookie = sessionCookie(req);
    const credential: Credential | undefined = req.mobileDeviceId && req.sessionTokenHash ? { kind: 'device', hash: req.sessionTokenHash }
      : req.sessionTokenHash && cookie ? { kind: 'session', hash: req.sessionTokenHash }
      : typeof key === 'string' && key ? { kind: 'key', hash: hashToken(key) } : undefined;
    if (!credential) return reply.code(403).send({ error: 'Open the event stream signed in as a device, in a browser, or with an API key in the X-Api-Key header.' });
    const [userId, deviceId] = [req.user.id, req.mobileDeviceId ?? null];
    if ((count.get(userId) ?? 0) >= MAX_CLIENT_STREAMS) return reply.code(429).send({ error: 'Too many open connections for this account. Close one and try again.' });
    count.set(userId, (count.get(userId) ?? 0) + 1);

    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const write = (type: string, data: object) => {
      if (reply.raw.writableEnded) return;
      // A client that has stopped reading is let go: what is written for it would otherwise pile up in memory.
      if (reply.raw.writableLength > MAX_UNREAD_BYTES) return close();
      reply.raw.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    write('ready', { keepAliveSeconds: Math.round(keepAliveMs / 1000) });

    let closed = false;
    let waiting: ClientEvent[] = [];
    let overflowed = false;
    let timer: NodeJS.Timeout | undefined;
    let sending = Promise.resolve();

    /** Sends what has gathered, as the person is now. */
    const flush = async () => {
      timer = undefined;
      const batch = waiting;
      const many = overflowed;
      waiting = [];
      overflowed = false;
      if (closed || (!batch.length && !many)) return;
      const user = await personNow(userId, credential);
      if (!user) return close();
      // Which of the titles named may be named to this person, asked once for the whole batch.
      const ids = [...new Set(batch.flatMap((e) => ('workId' in e ? [e.workId] : [])))];
      const visible = new Set(ids.length ? (await db.query<{ id: string }>(
        `select w.id from work w where w.id = any ($1::uuid[]) and w.kind in ('movie', 'series') and ${withinScope('$2')}`, [ids, scopeFor(user)])).rows.map((r) => r.id) : []);
      if (closed) return;
      // More than a stream holds: one event that names nothing, and the app looks at everything again. Sent only when
      // something in it was this person's to hear (a title they may see, or their own session, progress or download).
      if (many) {
        if (batch.some((e) => ('workId' in e ? visible.has(e.workId) : true))) write('library.changed', {});
        return;
      }
      const titles = new Set<string>();
      const progress = new Map<string, { titleId: string; episodeId: string | null }>();
      for (const e of batch) {
        if (e.type === 'title.changed') { if (visible.has(e.workId)) titles.add(e.workId); }
        else if (e.type === 'progress.changed') { if (visible.has(e.workId)) progress.set(e.unitId ?? e.workId, { titleId: e.workId, episodeId: e.unitId }); }
        else if (e.type === 'session.started') write(e.type, { sessionId: e.sessionId });
        else if (e.type === 'session.ended') write(e.type, { sessionId: e.sessionId, reason: e.reason, message: e.message });
        else write(e.type, { downloadId: e.downloadId, reason: e.reason });
      }
      if (titles.size > MANY_TITLES) write('library.changed', {});
      else for (const titleId of titles) write('title.changed', { titleId });
      for (const p of progress.values()) write('progress.changed', p);
    };

    const onEvent = (e: ClientEvent) => {
      if (closed) return;
      // Another person's sessions, progress and downloads stop here; another device's downloads too.
      if ('userId' in e && e.userId !== userId) return;
      if (e.type === 'download.ended' && e.deviceId !== deviceId) return;
      // The same title again while it waits adds nothing. Past what a stream holds, the rest is dropped and the batch
      // is sent as one "look again" (one of the person's own events dropped is kept in place of a title's, so it counts).
      if (e.type === 'title.changed' && waiting.some((w) => w.type === 'title.changed' && w.workId === e.workId)) return;
      if (waiting.length < MAX_WAITING) waiting.push(e);
      else { overflowed = true; if ('userId' in e) waiting[waiting.length - 1] = e; }
      timer ??= setTimeout(() => { sending = sending.then(flush).catch(() => close()); }, GATHER_MS);
    };
    const keepAlive = setInterval(() => {
      if (reply.raw.writableLength > MAX_UNREAD_BYTES) return close();
      if (!reply.raw.writableEnded) reply.raw.write(': keep-alive\n\n');
      // Also the moment to notice a sign-in that ended without saying so (a token that ran out), and downloads that are over.
      sending = sending.then(async () => {
        if (closed) return;
        const user = await personNow(userId, credential);
        if (!user) return close();
        if (deviceId) await onKeepAlive?.(user, deviceId);
      }).catch(() => close());
    }, keepAliveMs);
    keepAlive.unref();

    const onSessionRevoked = (hash: string) => { if (hash === credential.hash) close(); };
    const onUserRevoked = (id: string) => { if (id === userId) close(); }; // signed out everywhere, removed, or their access changed: the app connects again as they are now
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepAlive);
      if (timer) clearTimeout(timer);
      bus.off('event', onEvent);
      authEvents.off('session-revoked', onSessionRevoked);
      authEvents.off('user-revoked', onUserRevoked);
      open.delete(close);
      if ((count.get(userId) ?? 1) <= 1) count.delete(userId); else count.set(userId, count.get(userId)! - 1);
    };
    const close = () => {
      cleanup();
      if (!reply.raw.writableEnded) reply.raw.end();
    };
    open.add(close);
    bus.on('event', onEvent);
    authEvents.on('session-revoked', onSessionRevoked);
    authEvents.on('user-revoked', onUserRevoked);
    req.raw.on('close', cleanup);
    if (req.raw.destroyed || reply.raw.destroyed) cleanup();
  });
}
