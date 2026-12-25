// Native playback sessions: a client playing a file through Muse starts a session, reports progress, and stops it.
// Each session also writes play_event rows (no media server, account 'muse:<user id>'), so history, watchers and stats
// read one place whether a stream ran on Muse, Plex or Jellyfin.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { can, PRINTABLE } from './auth.ts';
import { withinAllowed } from './library.ts';
import { enqueue, logActivity } from './jobs.ts';
import { everyServerHeard, syncServerStreamThrottle } from './acquire.ts';
import { DEFAULT_PLAYBACK_POLICY, getPlaybackPolicy, lookAgain, refreshPlaysSoon, type PlaybackPolicy } from './plays.ts';
import { recordProgress } from './watch-state.ts';
import { scopeFor } from './access.ts';
import { HOURS_OVER, hasStreamLimit, isRemote, MUSIC, onServers, streamLimitRefusal, streamsOnServers, withinHours } from './playback-policy.ts';
import type { Transcoder } from './transcode.ts';
import { tellClients, type ClientEvent, type SessionEndReason } from './client-events.ts';

export type PlaybackState = 'playing' | 'paused' | 'buffering' | 'stopped';
export type PlaybackSession = {
  id: string; userId: string; fileId: string | null; workId: string | null; unitId: string | null;
  state: PlaybackState; positionMs: number; durationMs: number | null;
  decision: 'direct play' | 'direct stream' | 'transcode';
  audioStreamIndex: number | null; subtitleStreamIndex: number | null;
  device: { id?: string; name?: string; platform?: string; app?: string; version?: string };
  startedAt: string; updatedAt: string; stoppedAt: string | null;
  /** What the viewer is told when Muse ended this session: an admin's message, or a playback rule's. Null when the player stopped or went quiet. */
  endMessage: string | null;
};
type Report = {
  state?: PlaybackState; positionMs?: number; durationMs?: number; decision?: PlaybackSession['decision'];
  /** The converted stream being played, when the client moved to one (or to another). */
  transcodeId?: string; decisionReasons?: string[];
  audioStreamIndex?: number | null; subtitleStreamIndex?: number | null;
};

/** Ends everything an account and its managed profiles are playing (they were signed out everywhere). */
export const endPlaybackOf = (db: pg.Pool, accountId: string) =>
  endSessions(db, `s.user_id in (select id from app_user where id = $1 or parent_id = $1)`, [accountId], 'now()', undefined, 'signed-out');

/** Ends what a person was playing on one app or TV that has just been signed out (devices.ts): its sessions name it as their player. */
export const endPlaybackOnDevice = (db: pg.Pool, userId: string, deviceId: string) =>
  endSessions(db, `s.user_id = $1 and s.player->>'id' = $2`, [userId, deviceId], 'now()', 'This device was signed out.', 'device-removed');

/** A session with no report for this long is taken to have ended (the player crashed or lost its connection). */
export const STALE_AFTER_SEC = 180;
/** While nothing changes, a session still writes a play_event this often, so Now Playing and watch time stay current. */
const EVENT_EVERY_SEC = 30;

/**
 * Has the worker look at once at what is playing, rather than at its next minute, so downloads slow down as a stream
 * starts. No dedupe key: a job already running has read the sessions, and would swallow a change that comes after.
 */
const streamsChanged = (db: pg.Pool | pg.PoolClient) => enqueue(db as pg.Pool, 'reap-playback', {}, { priority: 10 });

let throttling: Promise<unknown> = Promise.resolve();
/**
 * What Muse plays itself, counted with the Plex and Jellyfin streams for "slow down downloads while someone is streaming".
 * One at a time, so an older reading never lands after a newer one. A failure is only logged: ending stale sessions, in
 * the same job, must not wait for a download client.
 */
export function throttleForStreams(db: pg.Pool, f?: typeof fetch): Promise<unknown> {
  return (throttling = throttling.then(async () => {
    const { rows } = await db.query<{ state: string; local: boolean }>(
      `select state, coalesce(player->'local' <> 'false', true) as local from playback_session where stopped_at is null`);
    // Just started: a server not heard from yet may have someone watching, so nothing is lifted on Muse's word alone.
    if (process.uptime() < 120 && !rows.length && !(await everyServerHeard(db))) return;
    await syncServerStreamThrottle(db, 'muse', rows, f);
  }).catch((e: Error) => console.error(`could not set the download speed for streaming: ${e.message}`)));
}

/** Most sessions one person may have open at once (several devices, not a runaway client). */
export const MAX_OPEN_SESSIONS = 10;

// The same row shape under two names: `s.` columns for a plain read, and bare columns from a CTE of playback_session rows.
const cols = (t: string) => `${t}id, ${t}user_id as "userId", ${t}file_id as "fileId", ${t}work_id as "workId", ${t}unit_id as "unitId", ${t}state,
  ${t}position_ms as "positionMs", ${t}duration_ms as "durationMs", ${t}decision, ${t}decision_reasons as "decisionReasons",
  ${t}audio_stream_idx as "audioStreamIndex", ${t}subtitle_stream_idx as "subtitleStreamIndex",
  jsonb_strip_nulls(jsonb_build_object('id', ${t}player->'id', 'name', ${t}player->'title', 'platform', ${t}player->'platform', 'app', ${t}player->'product', 'version', ${t}player->'version')) as device,
  ${t}started_at as "startedAt", ${t}updated_at as "updatedAt", ${t}stopped_at as "stoppedAt", ${t}end_message as "endMessage"`;
const COLS = cols('s.');

/**
 * Writes the state of the sessions in CTE `from` as play_event rows, in the same statement that changed them, so a
 * session and its events never disagree. Titles are read from the library at that moment. `at` is the event's time.
 */
const eventInsert = (from: string, where: string, at: string) => `
  insert into play_event (server_id, session, item_key, account, account_name, account_thumb, media_type, title, show_title, album_title, season, episode,
    work_id, unit_id, state, position_ms, duration_ms, decision, player, source, at)
  select null, s.id::text, coalesce(s.unit_id, s.work_id, s.file_id, s.id)::text, 'muse:' || s.user_id::text, au.username, au.avatar,
    case w.kind when 'movie' then 'movie' when 'series' then 'episode' else 'track' end,
    coalesce(case when w.kind <> 'movie' then u.title end, w.title, 'Unknown title'),
    case when w.kind = 'series' then w.title end, case when w.kind = 'album' then w.title end,
    case when w.kind = 'series' then (u.numbering->'aired'->>'season')::int end,
    case when w.kind = 'series' then (u.numbering->'aired'->>'episode')::int end,
    s.work_id, s.unit_id, s.state, s.position_ms, s.duration_ms, s.decision, s.player, 'live', ${at}
  from ${from} s join app_user au on au.id = s.user_id
    left join work w on w.id = s.work_id left join unit u on u.id = s.unit_id
  -- A trailer or a making-of is not a play of the film: nothing is written to the history for an extra.
  -- Nor for a player that hands in its plays itself (recordPlay).
  where ${where} and s.player->'recordPlay' is distinct from 'false' and not exists (select 1 from file x where x.id = s.file_id and x.extra is not null)`;

/**
 * Applies one client report. A play_event is written when the state changes or every EVENT_EVERY_SEC, not per report,
 * so a player may report as often as it likes. Returns undefined when the session is not there (or not theirs), and the
 * stopped session untouched when it has already ended.
 */
export async function reportPlayback(db: pg.Pool, sessionId: string, userId: string | null, r: Report, end?: { message: string; by: string }): Promise<(PlaybackSession & { ended?: true }) | undefined> {
  const { rows: [session] } = await db.query<PlaybackSession>(
    `with upd as (
       update playback_session s set
         state = coalesce($3, s.state),
         -- The scanned length wins; a client's own figure only fills in when the file has none.
         position_ms = least(coalesce($4, s.position_ms), coalesce(s.duration_ms, $5, 2147483647)),
         duration_ms = coalesce(s.duration_ms, $5),
         decision = coalesce($6, s.decision),
         decision_reasons = coalesce($14::text[], s.decision_reasons),
         audio_stream_idx = case when $7 then $8 else s.audio_stream_idx end,
         subtitle_stream_idx = case when $9 then $10 else s.subtitle_stream_idx end,
         updated_at = now(),
         stopped_at = case when $3 = 'stopped' then now() end,
         end_message = case when $3 = 'stopped' and s.user_id <> $13::uuid then $12::text end,
         -- When this pause began, for the "paused too long" rule; resuming starts the count again.
         paused_at = case when coalesce($3, s.state) = 'paused' then coalesce(s.paused_at, now()) end,
         policy_previewed_at = case when coalesce($3, s.state) = 'paused' then s.policy_previewed_at end,
         event_at = case when coalesce($3, s.state) <> s.state or s.event_at < now() - make_interval(secs => $11) then now() else s.event_at end
       where s.id = $1 and ($2::uuid is null or s.user_id = $2) and s.stopped_at is null
       returning s.*
     ), ev as (${eventInsert('upd', 's.event_at = now()', 'now()')})
     select ${cols('')} from upd`,
    [sessionId, userId, r.state ?? null, r.positionMs ?? null, r.durationMs ?? null, r.decision ?? null,
      r.audioStreamIndex !== undefined, r.audioStreamIndex ?? null, r.subtitleStreamIndex !== undefined, r.subtitleStreamIndex ?? null, EVENT_EVERY_SEC,
      end?.message ?? null, end?.by ?? null, r.decisionReasons ?? null],
  );
  if (!session) {
    const { rows: [ended] } = await db.query<PlaybackSession>(
      `select ${COLS} from playback_session s where s.id = $1 and ($2::uuid is null or s.user_id = $2)`, [sessionId, userId],
    );
    return ended && { ...ended, ended: true };
  }
  // The person's own watch state: where to resume, and watched once they are nearly through. Plex and Jellyfin hear of it too.
  if (r.positionMs !== undefined) {
    const { userId: uid, workId, unitId, fileId } = session;
    if (await recordProgress(db, { userId: uid, workId, unitId, fileId, positionMs: session.positionMs, durationMs: session.durationMs })) {
      await enqueue(db, 'push-watched', { userId: uid, workId, unitId, since: Date.now() }, { dedupeKey: `push-watched:${uid}:${unitId ?? workId}` });
    }
  }
  if (session.state === 'stopped') {
    tellClients({ type: 'session.ended', userId: session.userId, sessionId: session.id, reason: session.endMessage ? 'ended-by-admin' : 'stopped', message: session.endMessage });
    await refreshPlaysSoon(db);
    await streamsChanged(db);
  }
  return session;
}

/**
 * Ends the open sessions matching `where` (over `s`), each with its stopped event as of `at`. `reason`: why, in words
 * for the viewer, when Muse chose to; `code`: the same for the person's apps (client-events.ts).
 */
// `held`: inside a transaction, the events for the person's apps are put there and told once it commits (never if it rolls back).
async function endSessions(db: pg.Pool | pg.PoolClient, where: string, args: unknown[], at: 'now()' | 's.updated_at', reason: string | undefined, code: SessionEndReason, held?: ClientEvent[]): Promise<number> {
  const { rowCount, rows } = await db.query<{ id: string; userId: string }>(
    `with upd as (
       update playback_session s set state = 'stopped', stopped_at = ${at}, event_at = now(), end_message = $${args.length + 1}
        where s.stopped_at is null and ${where} returning s.*
     ), ev as (${eventInsert('upd', 'true', at === 'now()' ? 'now()' : 's.stopped_at')})
     select id, user_id as "userId" from upd`,
    [...args, reason ?? null],
  );
  for (const s of rows) {
    const e: ClientEvent = { type: 'session.ended', userId: s.userId, sessionId: s.id, reason: code, message: reason ?? null };
    if (held) held.push(e); else tellClients(e);
  }
  if (rowCount) { await refreshPlaysSoon(db as pg.Pool); await streamsChanged(db); } // only queries; inside a transaction they are queued with it
  return rowCount ?? 0;
}

/**
 * Ends sessions whose player went quiet, as of its last report, so they do not sit in Now Playing or count as watching.
 * Also drops sessions that ended over 30 days ago: their plays live on in play_event.
 */
export async function reapStalePlayback(db: pg.Pool | pg.PoolClient, held?: ClientEvent[]): Promise<number> {
  await db.query(`delete from playback_session where stopped_at < now() - interval '30 days'`);
  return endSessions(db, `s.updated_at < now() - make_interval(secs => $1)`, [STALE_AFTER_SEC], 's.updated_at', undefined, 'timed-out', held);
}

/**
 * The playback rules (Settings, Playback rules), for streams Muse plays itself: a stream left paused too long is
 * ended with the rule's message, which the player shows. In dry run nothing is ended; what would have been is written
 * to the activity log once per pause. People the rules exempt are left alone.
 * The limits on streams at once are checked when a session starts (`overStreamPolicy`, and playback-policy.ts).
 * ponytail: the 4K transcode guard covers the media servers only, not what Muse converts itself.
 */
export async function enforcePlaybackPolicy(db: pg.Pool): Promise<number> {
  const policy = await getPlaybackPolicy(db).catch(() => DEFAULT_PLAYBACK_POLICY);
  if (policy.autoStopPausedMinutes <= 0) return 0;
  const { rows } = await db.query<{ id: string; who: string; title: string; workId: string | null }>(
    `select s.id, u.username as who, coalesce(w.title, 'something') as title, s.work_id as "workId"
       from playback_session s join app_user u on u.id = s.user_id left join work w on w.id = s.work_id
      where s.stopped_at is null and s.state = 'paused' and s.paused_at < now() - make_interval(mins => $1)
        and not (s.user_id::text = any ($2::text[])) and ($3 or s.policy_previewed_at is null)`,
    [policy.autoStopPausedMinutes, policy.exemptUserIds, !policy.dryRun],
  );
  const trigger = `paused > ${policy.autoStopPausedMinutes} min`;
  let stopped = 0;
  for (const r of rows) {
    if (policy.dryRun) {
      // Still paused that long: one that started playing again in between is not marked (its next pause is written down afresh).
      const { rowCount } = await db.query(
        `update playback_session set policy_previewed_at = now() where id = $1 and state = 'paused' and paused_at < now() - make_interval(mins => $2)`,
        [r.id, policy.autoStopPausedMinutes]);
      if (rowCount) await logActivity(db, { kind: 'playback-policy', workId: r.workId, message: `[Dry run] Would stop ${r.who}’s stream of ${r.title} (${trigger})`, data: { trigger, dryRun: true, sessionId: r.id } });
    // Still paused that long when it is ended: one that started playing again in between is left alone.
    } else if (await endSessions(db, `s.id = $1 and s.state = 'paused' and s.paused_at < now() - make_interval(mins => $2)`, [r.id, policy.autoStopPausedMinutes], 'now()', policy.pausedMessage, 'paused-too-long')) {
      stopped++;
      await logActivity(db, { kind: 'playback-policy', workId: r.workId, message: `Auto-stopped ${r.who}’s stream of ${r.title} (${trigger})`, data: { trigger, sessionId: r.id } });
    }
  }
  return stopped;
}

/**
 * The server-wide limit on one person's streams at once (Settings → Stream rules), for a stream about to start in Muse:
 * what they have open here and on the connected servers. A managed profile is a person of its own. A session on the same player is about to be replaced, so it does not count.
 */
async function overStreamPolicy(c: pg.PoolClient, policy: PlaybackPolicy, user: { id: string }, deviceId?: string): Promise<string | undefined> {
  if (!policy.enforceConcurrent || policy.concurrentLimit <= 0 || policy.exemptUserIds.includes(user.id)) return undefined;
  const { rows: [u] } = await c.query<{ accounts: string[]; open: number }>(
    `select array_remove(array[plex_id, jellyfin_id], null) as accounts,
            (select count(*) from playback_session s where s.user_id = u.id and s.stopped_at is null and ($2::text is null or s.player->>'id' is distinct from $2) and not ${MUSIC('s')})::int as open
       from app_user u where id = $1`, [user.id, deviceId ?? null]);
  const elsewhere = streamsOnServers(u?.accounts ?? []);
  const count = (u?.open ?? 0) + elsewhere;
  return count >= policy.concurrentLimit ? `You already have ${count} ${count === 1 ? 'stream' : 'streams'} playing, the most this server allows one person${onServers(elsewhere)}. Stop one to play here.` : undefined;
}

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const ms = { type: 'integer', minimum: 0, maximum: 2_000_000_000 } as const;
const streamIdx = { type: ['integer', 'null'], minimum: 0, maximum: 9999 } as const;
const short = { type: 'string', maxLength: 120 } as const;
const reportProps = {
  transcodeId: { type: 'string', format: 'uuid' },
  positionMs: ms, durationMs: { ...ms, minimum: 1 }, decision: { enum: ['direct play', 'direct stream', 'transcode'] },
  audioStreamIndex: streamIdx, subtitleStreamIndex: streamIdx,
} as const;
/** `optional`: the request may come with no body at all (pause and stop need say nothing). */
const reportBody = (extra: Record<string, unknown> = {}, optional = false) =>
  ({ type: optional ? ['object', 'null'] : 'object', additionalProperties: false, properties: { ...reportProps, ...extra } }) as const;

export function playbackRoutes(app: FastifyInstance, { db, transcoder }: { db: pg.Pool; transcoder?: Transcoder }) {
  /**
   * The converted stream a session says it is playing (transcode.ts): the caller's own, of that file. The session then
   * records how and why it is converted from the stream itself, whatever the client reports, and the stream is tied to
   * the session so it ends with it. `false` when there is no such stream.
   */
  const streamOf = (req: FastifyRequest, transcodeId: string | undefined, fileId?: string) => {
    if (!transcodeId) return undefined;
    const t = transcoder?.get(transcodeId);
    return t && t.userId === (req.user?.id ?? null) && (!fileId || t.file.id === fileId) ? t : false;
  };
  const GONE = { error: 'That stream has ended. Start it again.', code: 'transcode-gone' };
  const recorded = (t: NonNullable<ReturnType<Transcoder['get']>>) => ({ decision: t.decision === 'transcode' ? 'transcode' as const : 'direct stream' as const, decisionReasons: t.reasons });

  type StartBody = Report & { fileId: string; unitId?: string; state?: Exclude<PlaybackState, 'stopped'>; device?: PlaybackSession['device']; recordPlay?: boolean };

  /** Start playing a file. Answers with the session to report against. */
  app.post<{ Body: StartBody }>('/api/playback/sessions', {
    schema: { body: { type: 'object', required: ['fileId'], additionalProperties: false, properties: {
      ...reportProps,
      fileId: { type: 'string', format: 'uuid' }, unitId: { type: 'string', format: 'uuid' },
      state: { enum: ['playing', 'paused', 'buffering'] },
      recordPlay: { type: 'boolean' },
      device: { type: 'object', additionalProperties: false, properties: { id: short, name: short, platform: short, app: short, version: short } },
    } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const b = req.body;
    const stream = streamOf(req, b.transcodeId, b.fileId);
    if (stream === false) return reply.code(404).send(GONE);
    // The file must be one this person may see; a multi-episode file plays as its first episode unless told otherwise.
    const { rows: [file] } = await db.query<{ workId: string; kind: string; unitId: string | null; durationMs: number | null }>(
      `select f.work_id as "workId", w.kind, f.duration_ms::float8 as "durationMs",
              case when $2::uuid is null then f.unit_ids[1] when $2 = any (f.unit_ids) then $2 end as "unitId"
         from file f join work w on w.id = f.work_id
        where f.id = $1 and ${withinAllowed('$3')}`,
      [b.fileId, b.unitId ?? null, scopeFor(req.user)],
    );
    if (!file) return reply.code(404).send({ error: 'File not found' });
    if (b.unitId && !file.unitId) return reply.code(400).send({ error: 'That episode or track is not in this file' });
    const duration = file.durationMs && file.durationMs < 2_000_000_000 ? Math.round(file.durationMs) : b.durationMs ?? null;
    // A TV or app signed in as a device (device-sign-in.ts) need not describe itself again: its sign-in says what it is.
    const d = b.device ?? (req.mobileDeviceId ? (await db.query<NonNullable<StartBody['device']>>(
      `select id::text, device_name as name, platform, app_version as version from mobile_device where id = $1`, [req.mobileDeviceId])).rows[0] : undefined) ?? {};
    const deviceId = d.id || undefined; // an empty id is no id
    const music = ['artist', 'album', 'track'].includes(file.kind); // the limits on streams at once are about films and episodes
    const player = { id: deviceId, title: d.name, product: d.app, platform: d.platform, version: d.version, address: req.ip, local: !isRemote(req),
      // A music player that hands in each play when enough of it was heard (POST /api/music/scrobble-play): the session is only for what is playing now. Never for a film.
      ...(b.recordPlay === false && music ? { recordPlay: false } : {}) };
    // Counting, replacing the player's earlier session and adding the new one happen under one lock per household,
    // so two starts in the same instant cannot both slip under a limit on streams at once.
    const policy = await getPlaybackPolicy(db);
    if (policy.enforceConcurrent || hasStreamLimit(req.user)) {
      await lookAgain((await db.query<{ accounts: string[] }>(
        `select array_remove(array[plex_id, jellyfin_id], null) as accounts from app_user where id = $1 or parent_id = $1`, [req.user.parentId ?? req.user.id])).rows.flatMap((r) => r.accounts));
    }
    let over: string | undefined;
    const c = await db.connect();
    let s: PlaybackSession | undefined;
    const ended: ClientEvent[] = []; // sessions ended in the transaction below: told once it has committed
    try {
      await c.query('begin');
      await c.query(`select pg_advisory_xact_lock(hashtext('streams:' || $1))`, [req.user.parentId ?? req.user.id]);
      await reapStalePlayback(c, ended);
      // The person's limit (playback-policy.ts), checked before anything is ended: a refused start changes nothing.
      over = music ? undefined : await overStreamPolicy(c, policy, req.user, deviceId);
      const limit = (music ? undefined : await streamLimitRefusal(c, req.user, deviceId)) ?? (policy.dryRun ? undefined : over);
      // A player that starts again (a crash, a reload) replaces its own session, not piles up next to it.
      if (!limit && deviceId) await endSessions(c, `s.user_id = $1 and s.player->>'id' = $2`, [req.user.id, deviceId], 'now()', undefined, 'replaced', ended);
      const { rows: [open] } = await c.query<{ n: number }>(`select count(*)::int as n from playback_session where user_id = $1 and stopped_at is null`, [req.user.id]);
      const refusal = limit ? { error: limit, code: 'stream-limit' } : open!.n >= MAX_OPEN_SESSIONS ? { error: 'Too many playback sessions are open. Stop one first.' } : undefined;
      if (refusal) {
        await c.query('commit'); // keeps the reaping
        ended.forEach(tellClients);
        return reply.code(429).send(refusal);
      }
      ({ rows: [s] } = await c.query<PlaybackSession>(
        `with ins as (
           insert into playback_session (user_id, file_id, work_id, unit_id, state, position_ms, duration_ms, decision, audio_stream_idx, subtitle_stream_idx, player, paused_at, decision_reasons)
           values ($1, $2, $3, $4, $5, least($6::int, coalesce($7::int, 2147483647)), $7, $8, $9, $10, $11, case when $5 = 'paused' then now() end, $12)
           returning *
         ), ev as (${eventInsert('ins', 'true', 'now()')})
         select ${cols('')} from ins`,
        [req.user.id, b.fileId, file.workId, file.unitId, b.state ?? 'playing', b.positionMs ?? 0, duration, stream ? recorded(stream).decision : b.decision ?? 'direct play',
          b.audioStreamIndex ?? null, b.subtitleStreamIndex ?? null, JSON.stringify(player), stream ? stream.reasons : []],
      ));
      await streamsChanged(c);
      await c.query('commit');
      ended.forEach(tellClients);
      if (s) tellClients({ type: 'session.started', userId: s.userId, sessionId: s.id });
      if (stream && s) await transcoder!.attach(stream, s.id);
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
    if (over && policy.dryRun) await logActivity(db, { kind: 'playback-policy', workId: file.workId, message: `[Dry run] Would not have let ${req.user.username} start another stream (${policy.concurrentLimit} at once)`, data: { trigger: 'concurrent limit', dryRun: true } }).catch(() => undefined);
    return reply.code(201).send(s);
  });

  /** Sessions playing now: your own, or everyone's for an admin with `?all=true`. */
  app.get<{ Querystring: { all?: boolean } }>('/api/playback/sessions', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { all: { type: 'boolean' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await reapStalePlayback(db);
    const everyone = Boolean(req.query.all) && can(req.user, 'admin');
    // `kbps` is the file's own bitrate (its size over its length): what a stream that plays as it is uses.
    return (await db.query<PlaybackSession & { kbps: number | null }>(
      `select ${COLS}, (select least(round(f.size * 8.0 / nullif(s.duration_ms, 0)), 2147483647)::int from file f where f.id = s.file_id) as kbps
         from playback_session s where s.stopped_at is null and ($1::uuid is null or s.user_id = $1) order by s.started_at desc`,
      [everyone ? null : req.user.id],
    )).rows;
  });

  app.get<{ Params: { id: string } }>('/api/playback/sessions/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const { rows: [s] } = await db.query<PlaybackSession>(
      `select ${COLS} from playback_session s where s.id = $1 and ($2::uuid is null or s.user_id = $2)`,
      [req.params.id, can(req.user, 'admin') ? null : req.user.id],
    );
    return s ?? reply.code(404).send({ error: 'Playback session not found' });
  });

  const report = async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, r: Report, anyOwner = false, message?: string) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const admin = anyOwner && can(req.user, 'admin');
    // A report that names a converted stream moves the session to it; one that reports direct play clears the reasons.
    // A stop never needs its stream, and a session that has ended answers for itself below (409 with why), whatever
    // became of the stream.
    let stream = r.state === 'stopped' ? undefined : streamOf(req, r.transcodeId);
    if (stream !== undefined) {
      const { rows: [open] } = await db.query<{ fileId: string }>(`select file_id as "fileId" from playback_session where id = $1 and user_id = $2 and stopped_at is null`, [req.params.id, req.user.id]);
      if (!open) stream = undefined;
      else if (!stream || stream.file.id !== open.fileId) return reply.code(404).send(GONE);
      else await transcoder!.attach(stream, req.params.id);
    }
    r = { ...r, ...(stream ? recorded(stream) : r.decision === 'direct play' ? { decisionReasons: [] } : {}) };
    // An admin ending someone else's playback can say why; the viewer's player gets it with its next report.
    let s = await reportPlayback(db, req.params.id, admin ? null : req.user.id, r, admin && message ? { message, by: req.user.id } : undefined);
    if (!s) return reply.code(404).send({ error: 'Playback session not found' });
    // Hours are looked at on every report, not only when a stream is asked for: something started inside the hours
    // ends when they do. The report is taken first, so where they got to is kept; then the session and its converted
    // stream end, and the player hears why with this answer (409, session-ended) and stops.
    if (!s.ended && r.state !== 'stopped' && !withinHours(req.user)) {
      await endSessions(db, `s.id = $1 and s.user_id = $2`, [req.params.id, req.user.id], 'now()', HOURS_OVER, 'hours-over');
      await transcoder?.endSession(req.params.id);
      s = (await reportPlayback(db, req.params.id, req.user.id, {})) ?? s;
    }
    if (s.ended) {
      const { ended: _ended, ...session } = s;
      // Stopping twice is fine; anything else on a finished session tells the player to start a new one.
      return r.state === 'stopped' ? session : reply.code(409).send({ error: session.endMessage ?? 'This playback session has ended. Start a new one.', code: 'session-ended', session });
    }
    return s;
  };

  /** Where playback is now. `state` moves between playing, paused and buffering (resuming is a progress report with `playing`). */
  app.post<{ Params: { id: string }; Body: Report }>('/api/playback/sessions/:id/progress', {
    schema: { params: uuidParam, body: { ...reportBody({ state: { enum: ['playing', 'paused', 'buffering'] } }), required: ['positionMs'] } },
  }, (req, reply) => report(req, reply, req.body));

  app.post<{ Params: { id: string }; Body?: Report }>('/api/playback/sessions/:id/pause', {
    schema: { params: uuidParam, body: reportBody({}, true) },
  }, (req, reply) => report(req, reply, { ...req.body, state: 'paused' }));

  /** Ends the session. An admin may end anyone's, with a `message` for the viewer. */
  app.post<{ Params: { id: string }; Body?: Report & { message?: string } }>('/api/playback/sessions/:id/stop', {
    schema: { params: uuidParam, body: reportBody({ message: { type: 'string', minLength: 1, maxLength: 200, pattern: PRINTABLE } }, true) },
  }, (req, reply) => {
    const { message, ...r } = req.body ?? {};
    return report(req, reply, { ...r, state: 'stopped' }, true, message?.trim() || undefined);
  });

  /** Nothing changed, but the player is still there (paused on a menu, say). Without a report for three minutes a session ends. */
  app.post<{ Params: { id: string } }>('/api/playback/sessions/:id/heartbeat', { schema: { params: uuidParam } }, (req, reply) => report(req, reply, {}));
}
