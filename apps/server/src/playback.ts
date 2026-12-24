// Native playback sessions: a client playing a file through Muse starts a session, reports progress, and stops it.
// Each session also writes play_event rows (no media server, account 'muse:<user id>'), so history, watchers and stats
// read one place whether a stream ran on Muse, Plex or Jellyfin.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { withinAllowed } from './library.ts';
import { refreshPlaysSoon } from './plays.ts';
import { allowedRatings } from './routes-people.ts';

export type PlaybackState = 'playing' | 'paused' | 'buffering' | 'stopped';
export type PlaybackSession = {
  id: string; userId: string; fileId: string | null; workId: string | null; unitId: string | null;
  state: PlaybackState; positionMs: number; durationMs: number | null;
  decision: 'direct play' | 'direct stream' | 'transcode';
  audioStreamIndex: number | null; subtitleStreamIndex: number | null;
  device: { id?: string; name?: string; platform?: string; app?: string; version?: string };
  startedAt: string; updatedAt: string; stoppedAt: string | null;
};
type Report = {
  state?: PlaybackState; positionMs?: number; durationMs?: number; decision?: PlaybackSession['decision'];
  audioStreamIndex?: number | null; subtitleStreamIndex?: number | null;
};

/** A session with no report for this long is taken to have ended (the player crashed or lost its connection). */
export const STALE_AFTER_SEC = 180;
/** While nothing changes, a session still writes a play_event this often, so Now Playing and watch time stay current. */
const EVENT_EVERY_SEC = 30;

const COLS = `s.id, s.user_id as "userId", s.file_id as "fileId", s.work_id as "workId", s.unit_id as "unitId", s.state,
  s.position_ms as "positionMs", s.duration_ms as "durationMs", s.decision,
  s.audio_stream_idx as "audioStreamIndex", s.subtitle_stream_idx as "subtitleStreamIndex",
  jsonb_strip_nulls(jsonb_build_object('id', s.player->'id', 'name', s.player->'title', 'platform', s.player->'platform', 'app', s.player->'product', 'version', s.player->'version')) as device,
  s.started_at as "startedAt", s.updated_at as "updatedAt", s.stopped_at as "stoppedAt"`;

/** Writes the session's current state as a play_event; titles are read from the library at that moment. */
async function recordEvent(db: pg.Pool, sessionId: string, at?: Date) {
  await db.query(
    `insert into play_event (server_id, session, item_key, account, account_name, account_thumb, media_type, title, show_title, album_title, season, episode,
       work_id, unit_id, state, position_ms, duration_ms, decision, player, source, at)
     select null, s.id::text, coalesce(s.unit_id, s.work_id, s.file_id, s.id)::text, 'muse:' || s.user_id::text, au.username, au.avatar,
       case w.kind when 'movie' then 'movie' when 'series' then 'episode' else 'track' end,
       coalesce(case when w.kind <> 'movie' then u.title end, w.title, 'Unknown title'),
       case when w.kind = 'series' then w.title end, case when w.kind = 'album' then w.title end,
       case when w.kind = 'series' then (u.numbering->'aired'->>'season')::int end,
       case when w.kind = 'series' then (u.numbering->'aired'->>'episode')::int end,
       s.work_id, s.unit_id, s.state, s.position_ms, s.duration_ms, s.decision, s.player, 'live', coalesce($2, now())
     from playback_session s join app_user au on au.id = s.user_id
       left join work w on w.id = s.work_id left join unit u on u.id = s.unit_id
     where s.id = $1`,
    [sessionId, at ?? null],
  );
}

/**
 * Applies one client report. A play_event is written when the state changes or every EVENT_EVERY_SEC, not per report,
 * so a player may report as often as it likes. Returns undefined when the session is not there (or not theirs), and the
 * stopped session untouched when it has already ended.
 */
export async function reportPlayback(db: pg.Pool, sessionId: string, userId: string | null, r: Report): Promise<(PlaybackSession & { ended?: true }) | undefined> {
  const { rows: [row] } = await db.query<PlaybackSession & { emit: boolean }>(
    `with prev as (
       select id, state, event_at from playback_session where id = $1 and ($2::uuid is null or user_id = $2) and stopped_at is null for update
     ), upd as (
       update playback_session s set
         state = coalesce($3, s.state),
         position_ms = least(coalesce($4, s.position_ms), coalesce($5, s.duration_ms, 2147483647)),
         duration_ms = coalesce($5, s.duration_ms),
         decision = coalesce($6, s.decision),
         audio_stream_idx = case when $7 then $8 else s.audio_stream_idx end,
         subtitle_stream_idx = case when $9 then $10 else s.subtitle_stream_idx end,
         updated_at = now(),
         stopped_at = case when $3 = 'stopped' then now() end,
         event_at = case when coalesce($3, s.state) <> s.state or s.event_at < now() - make_interval(secs => $11) then now() else s.event_at end
       from prev where s.id = prev.id
       returning ${COLS}, s.event_at = now() as emit
     ) select * from upd`,
    [sessionId, userId, r.state ?? null, r.positionMs ?? null, r.durationMs ?? null, r.decision ?? null,
      r.audioStreamIndex !== undefined, r.audioStreamIndex ?? null, r.subtitleStreamIndex !== undefined, r.subtitleStreamIndex ?? null, EVENT_EVERY_SEC],
  );
  if (!row) {
    const { rows: [ended] } = await db.query<PlaybackSession>(
      `select ${COLS} from playback_session s where s.id = $1 and ($2::uuid is null or s.user_id = $2)`, [sessionId, userId],
    );
    return ended && { ...ended, ended: true };
  }
  const { emit, ...session } = row;
  if (emit) await recordEvent(db, session.id);
  if (session.state === 'stopped') await refreshPlaysSoon(db);
  return session;
}

/** Ends sessions whose player went quiet, as of its last report, so they do not sit in Now Playing or count as watching. */
export async function reapStalePlayback(db: pg.Pool): Promise<number> {
  const { rows } = await db.query<{ id: string; at: Date }>(
    `update playback_session set state = 'stopped', stopped_at = updated_at, event_at = now()
      where stopped_at is null and updated_at < now() - make_interval(secs => $1)
      returning id, updated_at as at`,
    [STALE_AFTER_SEC],
  );
  for (const s of rows) await recordEvent(db, s.id, s.at);
  if (rows.length) await refreshPlaysSoon(db);
  return rows.length;
}

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const ms = { type: 'integer', minimum: 0, maximum: 2_000_000_000 } as const;
const streamIdx = { type: ['integer', 'null'], minimum: 0, maximum: 9999 } as const;
const short = { type: 'string', maxLength: 120 } as const;
const reportProps = {
  positionMs: ms, durationMs: { ...ms, minimum: 1 }, decision: { enum: ['direct play', 'direct stream', 'transcode'] },
  audioStreamIndex: streamIdx, subtitleStreamIndex: streamIdx,
} as const;
/** `optional`: the request may come with no body at all (pause and stop need say nothing). */
const reportBody = (extra: Record<string, unknown> = {}, optional = false) =>
  ({ type: optional ? ['object', 'null'] : 'object', additionalProperties: false, properties: { ...reportProps, ...extra } }) as const;

export function playbackRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  type StartBody = Report & { fileId: string; unitId?: string; state?: Exclude<PlaybackState, 'stopped'>; device?: PlaybackSession['device'] };

  /** Start playing a file. Answers with the session to report against. */
  app.post<{ Body: StartBody }>('/api/playback/sessions', {
    schema: { body: { type: 'object', required: ['fileId'], additionalProperties: false, properties: {
      ...reportProps,
      fileId: { type: 'string', format: 'uuid' }, unitId: { type: 'string', format: 'uuid' },
      state: { enum: ['playing', 'paused', 'buffering'] },
      device: { type: 'object', additionalProperties: false, properties: { id: short, name: short, platform: short, app: short, version: short } },
    } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const b = req.body;
    // The file must be one this person may see; a multi-episode file plays as its first episode unless told otherwise.
    const { rows: [file] } = await db.query<{ workId: string; unitId: string | null; durationMs: number | null }>(
      `select f.work_id as "workId", f.duration_ms::float8 as "durationMs",
              case when $2::uuid is null then f.unit_ids[1] when $2 = any (f.unit_ids) then $2 end as "unitId"
         from file f join work w on w.id = f.work_id
        where f.id = $1 and ${withinAllowed('$3')}`,
      [b.fileId, b.unitId ?? null, allowedRatings(req.user.ratingCap)],
    );
    if (!file) return reply.code(404).send({ error: 'File not found' });
    if (b.unitId && !file.unitId) return reply.code(400).send({ error: 'That episode or track is not in this file' });
    const duration = b.durationMs ?? (file.durationMs && file.durationMs < 2_000_000_000 ? Math.round(file.durationMs) : null);
    const d = b.device ?? {};
    const player = { id: d.id, title: d.name, product: d.app, platform: d.platform, version: d.version, address: req.ip };
    const { rows: [s] } = await db.query<PlaybackSession>(
      `insert into playback_session as s (user_id, file_id, work_id, unit_id, state, position_ms, duration_ms, decision, audio_stream_idx, subtitle_stream_idx, player)
       values ($1, $2, $3, $4, $5, least($6::int, coalesce($7::int, 2147483647)), $7, $8, $9, $10, $11)
       returning ${COLS}`,
      [req.user.id, b.fileId, file.workId, file.unitId, b.state ?? 'playing', b.positionMs ?? 0, duration, b.decision ?? 'direct play',
        b.audioStreamIndex ?? null, b.subtitleStreamIndex ?? null, JSON.stringify(player)],
    );
    await recordEvent(db, s!.id);
    return reply.code(201).send(s);
  });

  /** Sessions playing now: your own, or everyone's for an admin with `?all=true`. */
  app.get<{ Querystring: { all?: boolean } }>('/api/playback/sessions', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { all: { type: 'boolean' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await reapStalePlayback(db);
    const everyone = Boolean(req.query.all) && can(req.user, 'admin');
    return (await db.query<PlaybackSession>(
      `select ${COLS} from playback_session s where s.stopped_at is null and ($1::uuid is null or s.user_id = $1) order by s.started_at desc`,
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

  const report = async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, r: Report, anyOwner = false) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    const s = await reportPlayback(db, req.params.id, anyOwner && can(req.user, 'admin') ? null : req.user.id, r);
    if (!s) return reply.code(404).send({ error: 'Playback session not found' });
    if (s.ended) {
      const { ended: _ended, ...session } = s;
      // Stopping twice is fine; anything else on a finished session tells the player to start a new one.
      return r.state === 'stopped' ? session : reply.code(409).send({ error: 'This playback session has ended. Start a new one.', session });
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

  /** Ends the session. An admin may end anyone's. */
  app.post<{ Params: { id: string }; Body?: Report }>('/api/playback/sessions/:id/stop', {
    schema: { params: uuidParam, body: reportBody({}, true) },
  }, (req, reply) => report(req, reply, { ...req.body, state: 'stopped' }, true));

  /** Nothing changed, but the player is still there (paused on a menu, say). Without a report for three minutes a session ends. */
  app.post<{ Params: { id: string } }>('/api/playback/sessions/:id/heartbeat', { schema: { params: uuidParam } }, (req, reply) => report(req, reply, {}));
}
