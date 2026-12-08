// Play history: recording what people watch on Plex, importing Plex's own history, and reading it back.
import { HttpError, plexUser, type Fetch, type PlexServer, type JellyfinServer, type PlexHistoryEntry, type PlexSession } from '@muse/mediaserver';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { enqueue, getSetting, logActivity, setSetting } from './jobs.ts';
import { accountToken } from './identity.ts';
import { connect, withPlex } from './routes-mediaserver.ts';

type ServerRow = Parameters<typeof withPlex>[1];
type Live = { session: string; ratingKey: string; state: string; pos: number; recordedAt: number; seenAt: number; credits?: number; last: PlexSession };

const RECORD_EVERY_MS = 60_000;

/** The plex.tv ID of the server owner: Plex calls the owner account "1" on their own server. */
async function ownerAccount(db: pg.Pool, f?: Fetch) {
  let id = await getSetting<string>(db, 'plex.ownerId');
  const token = id ? undefined : await accountToken(db);
  if (!id && token) await setSetting(db, 'plex.ownerId', (id = String((await plexUser(token, { fetch: f })).id)));
  return id;
}
const accountOf = (raw: string | undefined, owner: string | undefined) => (raw === '1' && owner ? owner : raw ?? 'unknown');

/** Asks for the play history to be rebuilt soon (several stops in a row make one refresh). */
export const refreshPlaysSoon = (db: pg.Pool) => enqueue(db, 'refresh-plays', {}, { dedupeKey: 'refresh-plays', runAfter: new Date(Date.now() + 10_000) });
export const refreshPlays = (db: pg.Pool) => db.query(`refresh materialized view concurrently play_history`);

/**
 * Watches one media server. Plex: its live notifications say when something starts, pauses or stops, and a poll every
 * 30 seconds backs them up. Jellyfin and Emby: the poll (and their webhooks) alone. Each poll reads what's playing and
 * saves a moment of each stream when its state changes, it jumps, or a minute has passed; a stream that's gone gets its
 * last position saved as stopped.
 */
export class ServerActivity {
  readonly db: pg.Pool;
  row: ServerRow;
  readonly f?: Fetch;
  readonly active = new Map<string, Live>();
  #ws?: WebSocket;
  #timer?: ReturnType<typeof setInterval>;
  #poke?: ReturnType<typeof setTimeout>;
  #retry?: ReturnType<typeof setTimeout>;
  #backoff = 5_000;
  #stopped = false;
  #polling?: Promise<void>;

  constructor(db: pg.Pool, row: ServerRow, f?: Fetch) {
    this.db = db;
    this.row = row;
    this.f = f;
  }

  start() {
    this.#timer = setInterval(() => void this.poll().catch(() => {}), 30_000);
    if (this.row.kind === 'plex') this.#listen();
    void this.poll().catch(() => {});
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#timer);
    clearTimeout(this.#poke);
    clearTimeout(this.#retry);
    this.#ws?.close();
  }

  /** Something happened (a notification or webhook): look again in a second. */
  poke() {
    clearTimeout(this.#poke);
    this.#poke = setTimeout(() => void this.poll().catch(() => {}), 1_000);
  }

  #listen() {
    if (this.#stopped || typeof WebSocket === 'undefined') return;
    const ws = new WebSocket(`${this.row.settings.url.replace(/^http/, 'ws').replace(/\/+$/, '')}/:/websockets/notifications?X-Plex-Token=${encodeURIComponent(this.row.settings.token ?? '')}`);
    this.#ws = ws;
    ws.onopen = () => { this.#backoff = 5_000; };
    ws.onmessage = (m) => {
      const text = String(m.data);
      if (!text.includes('"playing"') && !text.includes('"timeline"')) return;
      try {
        const n = (JSON.parse(text) as { NotificationContainer?: { type?: string; TimelineEntry?: { state?: number; type?: number }[] } }).NotificationContainer;
        if (n?.type === 'playing') this.poke();
        // 5 = an item finished processing, 9 = deleted: read the changed libraries again.
        if (n?.type === 'timeline' && n.TimelineEntry?.some((t) => (t.state === 5 || t.state === 9) && [1, 2, 4].includes(t.type ?? 0))) {
          void enqueue(this.db, 'media-sync-quick', {}, { dedupeKey: 'media-sync-quick', runAfter: new Date(Date.now() + 60_000) });
        }
      } catch { /* not JSON: ignore */ }
    };
    // Reconnect with backoff; the poll keeps recording meanwhile. The URL carries the token, so errors aren't logged.
    ws.onclose = () => {
      if (this.#stopped) return;
      this.#retry = setTimeout(() => this.#listen(), this.#backoff);
      this.#backoff = Math.min(this.#backoff * 2, 5 * 60_000);
    };
    ws.onerror = () => {}; // a close always follows; calling close() here fires another error, forever
  }

  /** One look at what's playing. Concurrent calls share the same look. */
  poll(now = Date.now()): Promise<void> {
    this.#polling ??= this.#poll(now).finally(() => { this.#polling = undefined; });
    return this.#polling;
  }

  async #poll(now: number) {
    const plex = this.row.kind === 'plex';
    const jf = plex ? undefined : (connect(this.row, this.f) as JellyfinServer);
    const sessions = jf ? await jf.sessions() : await withPlex(this.db, this.row, this.f, (p) => p.sessions());
    const owner = plex ? await ownerAccount(this.db, this.f).catch(() => undefined) : undefined;
    // Where the end credits start: reaching them counts as finished. Asked once per stream.
    const creditsAt = (key: string) => (jf ? jf.creditsAt(key) : withPlex(this.db, this.row, this.f, (p) => p.creditsAt(key))).catch(() => undefined);
    const seen = new Set<string>();
    let stopped = false;
    for (const s of sessions) {
      seen.add(s.sessionKey);
      let live = this.active.get(s.sessionKey);
      if (live && live.ratingKey !== s.ratingKey) { // same session, next episode: the last one stopped
        await this.#record(live.last, live.session, 'stopped', live.pos, owner, now, live.credits);
        stopped = true;
        live = undefined;
      }
      const state = ['playing', 'paused', 'buffering'].includes(s.state ?? '') ? s.state! : 'playing';
      const pos = s.viewOffset ?? 0;
      if (!live) {
        live = { session: `${s.sessionKey}:${s.ratingKey}:${now}`, ratingKey: s.ratingKey, state, pos, recordedAt: now, seenAt: now, credits: await creditsAt(s.ratingKey), last: s };
        this.active.set(s.sessionKey, live);
        await this.#record(s, live.session, state, pos, owner, now, live.credits);
        continue;
      }
      const expected = live.pos + (live.state === 'playing' ? now - live.seenAt : 0);
      if (state !== live.state || Math.abs(pos - expected) > 30_000 || now - live.recordedAt >= RECORD_EVERY_MS) {
        await this.#record(s, live.session, state, pos, owner, now, live.credits);
        live.recordedAt = now;
      }
      Object.assign(live, { state, pos, seenAt: now, last: s });
    }
    for (const [key, live] of this.active) {
      if (seen.has(key)) continue;
      await this.#record(live.last, live.session, 'stopped', live.pos, owner, now, live.credits);
      this.active.delete(key);
      stopped = true;
    }
    if (stopped) await refreshPlaysSoon(this.db);
  }

  async #record(s: PlexSession, session: string, state: string, pos: number, owner: string | undefined, now: number, credits?: number) {
    await this.db.query(
      `insert into play_event (server_id, session, item_key, account, account_name, account_thumb, media_type, title, show_title, season, episode,
         work_id, unit_id, state, position_ms, duration_ms, decision, player, at, credits_ms)
       select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, mi.work_id, mi.unit_id, $12, $13, $14, $15, $16, to_timestamp($17::double precision / 1000), $18
       from (select 1) one left join media_item mi on mi.server_id = $1 and mi.key = $3`,
      [this.row.id, session, s.ratingKey, accountOf(s.user?.id, owner), s.user?.title ?? null, s.user?.thumb ?? null, s.type, s.title, s.showTitle ?? null,
        s.season ?? null, s.episode ?? null, state, Math.round(pos), s.duration ?? null, s.decision, s.player, now, credits ?? null],
    );
  }
}

const watchers = new Map<string, ServerActivity>();

/** Starts a watcher for every media server and keeps the list current (servers added, removed or moved). */
export function startActivity(db: pg.Pool, f?: Fetch) {
  const sync = async () => {
    const { rows } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind in ('plex', 'jellyfin', 'emby')`);
    for (const [id, w] of watchers) if (!rows.some((r) => r.id === id)) { w.stop(); watchers.delete(id); }
    for (const row of rows) {
      const w = watchers.get(row.id);
      if (!w) { const n = new ServerActivity(db, row, f); watchers.set(row.id, n); n.start(); } else w.row = row;
    }
  };
  void sync().catch(() => {});
  const t = setInterval(() => void sync().catch(() => {}), 5 * 60_000);
  return () => { clearInterval(t); for (const w of watchers.values()) w.stop(); watchers.clear(); };
}

/** A webhook said something started or stopped: every watcher looks now. */
export const pokeActivity = () => { for (const w of watchers.values()) w.poke(); };

/**
 * Plex's own history, imported as finished plays (marked plex_history; their length is the item's length, an estimate).
 * Only views from before MUSE started recording this server, so nothing is counted twice. Safe to run again.
 */
export async function importPlexHistory(db: pg.Pool, serverId: string, f?: Fetch) {
  const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [serverId]);
  if (!row) return 0;
  const owner = await ownerAccount(db, f).catch(() => undefined);
  const cutoff = (await db.query<{ cutoff: Date | null }>(`select min(at) as cutoff from play_event where server_id = $1 and source = 'live'`, [serverId])).rows[0]?.cutoff;
  const names = new Map((await withPlex(db, row, f, (p) => p.accounts()).catch(() => [])).map((a) => [a.id, a]));
  let added = 0;
  let batch: PlexHistoryEntry[] = [];
  const flush = async () => {
    if (!batch.length) return;
    const rows = batch.map((h) => ({
      session: `history:${h.historyKey}`, item: h.ratingKey, account: accountOf(h.accountId, owner), name: names.get(h.accountId)?.name ?? null, thumb: names.get(h.accountId)?.thumb ?? null,
      type: h.type, title: h.title, show: h.showTitle ?? null, season: h.season ?? null, episode: h.episode ?? null, at: h.viewedAt,
    }));
    const r = await db.query(
      `insert into play_event (server_id, session, item_key, account, account_name, account_thumb, media_type, title, show_title, season, episode, work_id, unit_id,
         state, position_ms, duration_ms, source, at)
       select $1, x.session, x.item, x.account, x.name, x.thumb, x.type, x.title, x.show, x.season, x.episode, mi.work_id, mi.unit_id,
         'stopped', coalesce(mi.duration_ms, 0), mi.duration_ms, 'plex_history', to_timestamp(x.at)
       from jsonb_to_recordset($2::jsonb) as x(session text, item text, account text, name text, thumb text, type text, title text, show text, season int, episode int, at bigint)
       left join media_item mi on mi.server_id = $1 and mi.key = x.item
       on conflict (server_id, session) where source = 'plex_history' do nothing`,
      [serverId, JSON.stringify(rows)],
    );
    added += r.rowCount ?? 0;
    batch = [];
  };
  await withPlex(db, row, f, async (p) => {
    for await (const h of p.history()) {
      if (cutoff && h.viewedAt * 1000 >= cutoff.getTime()) break;
      if (h.type !== 'movie' && h.type !== 'episode') continue;
      batch.push(h);
      if (batch.length >= 500) await flush();
    }
    await flush();
  });
  await refreshPlays(db);
  await logActivity(db, { kind: 'plays-imported', message: `Imported ${added} ${added === 1 ? 'play' : 'plays'} from ${row.name}’s history`, data: { serverId, added } });
  return added;
}

/**
 * Who may see whose plays: admins see everyone; others see themselves and people who chose to share. Plays by
 * someone without a MUSE account are admin-only. `$n` is the viewer's user ID (or null for admins).
 */
export const visibleTo = (n: number) =>
  `($${n}::uuid is null or h.account in (select a from app_user, unnest(array[plex_id, jellyfin_id]) a where a is not null and (id = $${n}::uuid or share_activity)))`;
const viewer = (req: FastifyRequest) => (can(req.user, 'admin') ? null : req.user!.id);

export const HISTORY_COLS = `h.server_id as "serverId", h.id, h.account, h.account_name as "accountName", h.account_thumb as "accountThumb",
  u.id as "userId", u.username, u.avatar, h.media_type as "mediaType", h.title, h.show_title as "showTitle", h.season, h.episode,
  h.work_id as "workId", h.unit_id as "unitId", h.started_at as "startedAt", h.stopped_at as "stoppedAt", h.watched_ms::float8 as "watchedMs",
  h.position_ms as "positionMs", h.duration_ms as "durationMs", h.complete, h.decision, h.player, h.source, h.sessions`;

export function playsRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  /** Plays, newest first. Filters: a title, a person (MUSE user or Plex account), before a time (paging). */
  app.get<{ Querystring: { workId?: string; userId?: string; account?: string; before?: string; limit?: number } }>('/api/history', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: {
      workId: { type: 'string', format: 'uuid' }, userId: { type: 'string', format: 'uuid' }, account: { type: 'string' }, before: { type: 'string', format: 'date-time' }, limit: { type: 'integer', minimum: 1, maximum: 200 },
    } } },
  }, async (req) => {
    const q = req.query;
    return (await db.query(
      `select ${HISTORY_COLS} from play_history h left join app_user u on h.account in (u.plex_id, u.jellyfin_id)
       where ${visibleTo(1)} and ($2::uuid is null or h.work_id = $2) and ($3::uuid is null or u.id = $3) and ($4::text is null or h.account = $4)
         and ($5::timestamptz is null or h.started_at < $5)
       order by h.started_at desc limit $6`,
      [viewer(req), q.workId ?? null, q.userId ?? null, q.account ?? null, q.before ?? null, q.limit ?? 50],
    )).rows;
  });

  /** Everyone who watched a title: plays, time and when last, for the avatar row on the title page. */
  app.get<{ Params: { id: string } }>('/api/works/:id/watchers', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req) => (await db.query(
    `select h.account, coalesce(u.username, max(h.account_name)) as name, coalesce(u.avatar, max(h.account_thumb)) as avatar, u.id as "userId",
       count(*)::int as plays, count(*) filter (where h.complete)::int as finished, sum(h.watched_ms)::float8 as "watchedMs", max(h.stopped_at) as "lastAt"
     from play_history h left join app_user u on h.account in (u.plex_id, u.jellyfin_id)
     where h.work_id = $2 and ${visibleTo(1)}
     group by h.account, u.id, u.username, u.avatar order by max(h.stopped_at) desc`,
    [viewer(req), req.params.id],
  )).rows);

  /** Who watched which episodes of a show: one row per person and episode (season cards draw progress rings from these). */
  app.get<{ Params: { id: string } }>('/api/works/:id/episode-watchers', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req) => (await db.query(
    `select h.unit_id as "unitId", h.account, u.id as "userId", coalesce(u.username, max(h.account_name)) as name, coalesce(u.avatar, max(h.account_thumb)) as avatar,
       bool_or(h.complete) as finished, max(h.stopped_at) as "lastAt"
     from play_history h left join app_user u on h.account in (u.plex_id, u.jellyfin_id)
     where h.work_id = $2 and h.unit_id is not null and ${visibleTo(1)}
     group by h.unit_id, h.account, u.id, u.username, u.avatar order by max(h.stopped_at) desc`,
    [viewer(req), req.params.id],
  )).rows);

  /** Streams playing now (seen in the last two minutes and not stopped). */
  app.get('/api/now-playing', async (req) => (await db.query(
    `select h.session as id, h.server_id as "serverId", (select kind from media_server where id = h.server_id) as "serverKind", h.account, coalesce(u.username, h.account_name) as name, coalesce(u.avatar, h.account_thumb) as avatar, h.media_type as "mediaType",
       h.title, h.show_title as "showTitle", h.season, h.episode, h.work_id as "workId", h.state, h.position_ms as "positionMs", h.duration_ms as "durationMs",
       h.decision, h.player, h.at
     from (select distinct on (server_id, session) * from play_event where source = 'live' and at > now() - interval '2 minutes' order by server_id, session, at desc, id desc) h
     left join app_user u on h.account in (u.plex_id, u.jellyfin_id)
     where h.state <> 'stopped' and ${visibleTo(1)} order by h.at desc`,
    [viewer(req)],
  )).rows);

  /** Admin: end a Plex stream, with a message the player shows. `session` is the id from /api/now-playing. */
  app.post<{ Params: { serverId: string }; Body: { session: string; reason?: string } }>('/api/now-playing/:serverId/stop', {
    schema: {
      params: { type: 'object', properties: { serverId: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['session'], additionalProperties: false, properties: { session: { type: 'string', minLength: 1 }, reason: { type: 'string', maxLength: 200 } } },
    },
  }, async (req, reply) => {
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [req.params.serverId]);
    if (row?.kind !== 'plex') return reply.code(404).send({ error: 'Only Plex streams can be stopped from MUSE.' });
    const [sessionKey, ratingKey] = req.body.session.split(':');
    try {
      const stopped = await withPlex(db, row, f, async (plex: PlexServer) => {
        const s = (await plex.sessions()).find((x) => x.sessionKey === sessionKey && x.ratingKey === ratingKey);
        if (!s?.sessionId) return false;
        await plex.terminate(s.sessionId, req.body.reason?.trim() || 'This stream was stopped by the server owner.');
        return true;
      });
      if (!stopped) return reply.code(404).send({ error: 'That stream has already ended.' });
    } catch (e) {
      if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
      const status = (e as { status?: number }).status;
      return reply.code(502).send({ error: status === 401 || status === 403 ? 'Plex said no: stopping streams needs Plex Pass on the server.' : `Plex didn’t stop it: ${e.message}` });
    }
    pokeActivity(); // so Playing now catches up straight away
    return { stopped: true };
  });

  /**
   * Continue watching, for you: what you stopped partway through, and the next episode of shows you're watching (one
   * per title, last 60 days, newest first). The next episode is the first one after your last finished one that's in
   * the library or on a media server and that you haven't finished.
   */
  app.get('/api/me/continue', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    return (await db.query(
      `with mine as (
         select h.* from play_history h join app_user me on me.id = $1 and h.account in (me.plex_id, me.jellyfin_id) where h.work_id is not null
       ), last as (
         select distinct on (work_id) * from mine where stopped_at > now() - interval '60 days' order by work_id, stopped_at desc
       )
       select l.work_id as "workId", l.stopped_at as at,
         case when l.complete then 'next' else 'resume' end as kind,
         coalesce(n.id, l.unit_id) as "unitId", coalesce(n.s, lu.s) as season, coalesce(n.e, lu.e) as episode, coalesce(n.title, lu.title) as "episodeTitle",
         case when l.complete then null else l.position_ms end as "positionMs", case when l.complete then null else l.duration_ms end as "durationMs"
       from last l
         left join lateral (select u.title, (u.numbering->'aired'->>'season')::int as s, (u.numbering->'aired'->>'episode')::int as e from unit u where u.id = l.unit_id) lu on true
         left join lateral (
           select u.id, u.title, (u.numbering->'aired'->>'season')::int as s, (u.numbering->'aired'->>'episode')::int as e
           from unit u
           where l.complete and u.work_id = l.work_id and u.kind = 'episode' and (u.numbering->'aired'->>'season')::int > 0
             and ((u.numbering->'aired'->>'season')::int, (u.numbering->'aired'->>'episode')::int) > (lu.s, lu.e)
             and (exists (select 1 from file f where u.id = any(f.unit_ids)) or exists (select 1 from media_item mi where mi.unit_id = u.id))
             and not exists (select 1 from mine m where m.unit_id = u.id and m.complete)
           order by 3, 4 limit 1
         ) n on true
       where (not l.complete and l.position_ms > 60000) or n.id is not null
       order by l.stopped_at desc limit 20`,
      [req.user.id],
    )).rows;
  });

  app.get('/api/me/sharing', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    return (await db.query(`select share_activity as share, coalesce(plex_id, jellyfin_id) is not null as plex, coalesce(plex_id, jellyfin_id) as account from app_user where id = $1`, [req.user.id])).rows[0];
  });
  app.put<{ Body: { share: boolean } }>('/api/me/sharing', { schema: { body: { type: 'object', required: ['share'], additionalProperties: false, properties: { share: { type: 'boolean' } } } } }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in to continue' });
    await db.query(`update app_user set share_activity = $2 where id = $1`, [req.user.id, req.body.share]);
    return { ok: true };
  });

  /** Imports Plex's own history for a server (admin; runs as a job). */
  app.post<{ Params: { id: string } }>('/api/media-servers/:id/import-history', async (req, reply) => {
    await enqueue(db, 'import-plex-history', { serverId: req.params.id }, { dedupeKey: `import-plex-history:${req.params.id}` });
    return reply.code(202).send({ queued: true });
  });
}
