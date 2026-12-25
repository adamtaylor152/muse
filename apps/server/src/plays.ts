// Play history: recording what people watch and listen to on Plex/Jellyfin, importing history, live controls & alerts.
import { HttpError, plexUser, type Fetch, type PlexServer, type JellyfinServer, type PlexHistoryEntry, type PlexSession } from '@muse/mediaserver';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { notifyHook, removeServerStreamThrottle, syncServerStreamThrottle } from './acquire.ts';
import { can } from './auth.ts';
import { enqueue, getSetting, logActivity, setSetting } from './jobs.ts';
import { accountToken } from './identity.ts';
import { MUSIC, serverStreams, streamsOnServers } from './playback-policy.ts';
import { getRetentionConfig, rescueFromRetention } from './retention.ts';
import { connect, withPlex } from './routes-mediaserver.ts';
import { sanitizeErrorMessage } from './secrets.ts';
import { scopeFor, withinScope } from './access.ts';
import { continueWatching, foldPeerPlays, latestPlayEventId } from './watch-state.ts';

type ServerRow = Parameters<typeof withPlex>[1];
const MAX_STOP_ATTEMPTS = 3;
type StopOutcome = 'stopped' | 'preview' | 'unsupported' | 'failed';
type Live = {
  session: string; ratingKey: string; state: string; pos: number; recordedAt: number; seenAt: number;
  pausedSince?: number; credits?: number; alertedTranscode?: boolean;
  /** When a rule ended it. It may be listed a moment longer without counting; an app that ignores the stop counts again after a minute. */ endedAt?: number;
  policyStopped?: boolean; policyPreviewed?: boolean; policyAttempts?: number;
  last: PlexSession;
};

export type PlaybackPolicy = {
  concurrentLimit: number;
  enforceConcurrent: boolean;
  autoStopPausedMinutes: number;
  pausedMessage: string;
  guard4kTranscode: 'off' | 'alert' | 'grab1080p' | 'stop';
  transcode4kMessage: string;
  exemptUserIds: string[];
  dryRun: boolean;
};

export const DEFAULT_PLAYBACK_POLICY: PlaybackPolicy = {
  concurrentLimit: 2,
  enforceConcurrent: false,
  autoStopPausedMinutes: 0,
  pausedMessage: 'Your stream has been paused for a while, freeing up the server.',
  guard4kTranscode: 'off',
  transcode4kMessage: '4K HDR is transcoding on your player — pick the 1080p copy or set remote quality to Original.',
  exemptUserIds: [],
  dryRun: true,
};

export async function getPlaybackPolicy(db: pg.Pool): Promise<PlaybackPolicy> {
  const saved = (await getSetting<Partial<PlaybackPolicy>>(db, 'playback.policy')) ?? {};
  const legacyLimit = await getSetting<number>(db, 'playback.concurrentLimit');
  const concurrentLimit = saved.concurrentLimit ?? legacyLimit ?? DEFAULT_PLAYBACK_POLICY.concurrentLimit;
  return {
    concurrentLimit: Math.max(0, Number(concurrentLimit) || 0),
    enforceConcurrent: Boolean(saved.enforceConcurrent),
    autoStopPausedMinutes: Math.max(0, Number(saved.autoStopPausedMinutes) || 0),
    pausedMessage: (saved.pausedMessage ?? DEFAULT_PLAYBACK_POLICY.pausedMessage).trim() || DEFAULT_PLAYBACK_POLICY.pausedMessage,
    guard4kTranscode: saved.guard4kTranscode ?? DEFAULT_PLAYBACK_POLICY.guard4kTranscode,
    transcode4kMessage: (saved.transcode4kMessage ?? DEFAULT_PLAYBACK_POLICY.transcode4kMessage).trim() || DEFAULT_PLAYBACK_POLICY.transcode4kMessage,
    exemptUserIds: Array.isArray(saved.exemptUserIds) ? saved.exemptUserIds.map(String) : [],
    dryRun: saved.dryRun ?? DEFAULT_PLAYBACK_POLICY.dryRun,
  };
}

const RECORD_EVERY_MS = 60_000;
const concurrentAlertAt = new Map<string, number>();

function streamSummary(s: PlexSession): string {
  const st = s.stream;
  const parts: string[] = [];
  if (s.player?.title) parts.push(s.player.title);
  if (st?.videoResolution || st?.videoCodec) {
    const src = [st.videoResolution, st.videoCodec?.toUpperCase()].filter(Boolean).join(' ');
    const dst = [st.transcodeResolution, st.transcodeVideoCodec?.toUpperCase()].filter(Boolean).join(' ');
    const speedParts: string[] = [];
    if (typeof st.transcodeSpeed === 'number' && Number.isFinite(st.transcodeSpeed) && st.transcodeSpeed >= 0) {
      speedParts.push(`${st.transcodeSpeed.toFixed(1)}x`);
    }
    if (st.transcodeThrottled) speedParts.push('throttled');
    const speedTag = speedParts.length ? ` ${speedParts.join(' ')}` : '';
    parts.push(dst && st.videoDecision === 'transcode' ? `${src} → ${dst}${st.transcodeHw ? ' (HW)' : ''}${speedTag}` : src);
  } else if (s.decision) {
    parts.push(s.decision);
  }
  if (st?.location) parts.push(st.location.toUpperCase());
  if (st?.bandwidth) parts.push(`${(st.bandwidth / 1000).toFixed(1)} Mbps`);
  return parts.join(' · ');
}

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
/** Rebuilds play_history, then brings what changed on Plex and Jellyfin into each person's native watch state. */
export async function refreshPlays(db: pg.Pool) {
  const upTo = await latestPlayEventId(db);
  await db.query(`refresh materialized view concurrently play_history`);
  // History is fresh either way: a fold that fails is retried on the next refresh, and must not fail the caller.
  await foldPeerPlays(db, upTo).catch((err) => console.error('Folding Plex/Jellyfin plays into watch state failed', err));
}

/** Removes media_item (and child/external_id) rows atomically when Plex WebSocket reports timeline state 9 (deleted) or after a merge. */
export async function removeDeletedPlexItems(db: pg.Pool, serverId: string, itemIds: string[]): Promise<number> {
  const unique = [...new Set(itemIds.filter(Boolean))];
  if (!unique.length) return 0;
  const { rows: [r] } = await db.query<{ n: number }>(
    `with deleted as (
       delete from media_item
       where server_id = $1::uuid and (key = any ($2::text[]) or parent_key = any ($2::text[]))
       returning key
     ), ext as (
       delete from external_id
       where provider = 'plex' and namespace = $1::text
         and (value = any ($2::text[]) or value in (select key from deleted))
     )
     select count(*)::int as n from deleted`,
    [serverId, unique],
  );
  return r?.n ?? 0;
}

/**
 * Watches one media server. Plex (`/:/websockets/notifications`) and Jellyfin/Emby (`/socket` or `/embywebsocket`)
 * push live session updates, backed up by a 30-second poll and optional webhooks. Each poll reads what's playing and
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
  #keepAlive?: ReturnType<typeof setInterval>;
  #poke?: ReturnType<typeof setTimeout>;
  #retry?: ReturnType<typeof setTimeout>;
  #lastJfFingerprint = '';
  #lastTranscodeFingerprint = '';
  #lastTranscodePokeAt = 0;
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
    else if (this.row.kind === 'jellyfin' || this.row.kind === 'emby') void this.#listenJellyfin().catch(() => {});
    void this.poll().catch(() => {});
  }

  stop() {
    this.#stopped = true;
    serverStreams.delete(this.row.id);
    clearInterval(this.#timer);
    clearInterval(this.#keepAlive);
    clearTimeout(this.#poke);
    clearTimeout(this.#retry);
    if (this.#ws && (this.row.kind === 'jellyfin' || this.row.kind === 'emby') && this.#ws.readyState === WebSocket.OPEN) {
      try { this.#ws.send(JSON.stringify({ MessageType: 'SessionsStop' })); } catch { /* ignore */ }
    }
    this.#ws?.close();
    this.#ws = undefined;
  }

  /** Something happened (a notification or webhook): look again in a second. */
  poke() {
    clearTimeout(this.#poke);
    this.#poke = setTimeout(() => {
      this.#poke = undefined;
      void this.poll().catch(() => {});
    }, 1_000);
  }

  #listen() {
    if (this.#stopped || typeof WebSocket === 'undefined') return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${this.row.settings.url.replace(/^http/, 'ws').replace(/\/+$/, '')}/:/websockets/notifications?X-Plex-Token=${encodeURIComponent(this.row.settings.token ?? '')}`);
    } catch {
      this.#retry = setTimeout(() => this.#listen(), this.#backoff);
      this.#backoff = Math.min(this.#backoff * 2, 5 * 60_000);
      return;
    }
    this.#ws = ws;
    ws.onopen = () => {
      if (this.#stopped || this.#ws !== ws) { ws.close(); return; }
      this.#backoff = 5_000;
    };
    ws.onmessage = (m) => {
      if (this.#stopped || this.#ws !== ws) return;
      const text = String(m.data);
      if (!text.includes('"playing"') && !text.includes('"timeline"') && !text.includes('"transcodeSession.')) return;
      try {
        const n = (JSON.parse(text) as {
          NotificationContainer?: {
            type?: string;
            TimelineEntry?: { state?: number; type?: number; itemID?: string | number }[];
            TranscodeSession?: { key?: string; throttled?: boolean | number | string; speed?: number | string }[];
          };
        }).NotificationContainer;
        if (n?.type === 'playing' || n?.type === 'transcodeSession.end') {
          this.poke();
        } else if (n?.type === 'transcodeSession.update') {
          // Plex emits transcodeSession.update every 1–2 s; avoid polling storms and never starve an already-pending poke.
          const sessions = Array.isArray(n.TranscodeSession) ? n.TranscodeSession : [];
          const fp = sessions
            .map((t) => `${t.key ?? ''}:${t.throttled === true || t.throttled === 1 || t.throttled === '1' ? 'T' : 'A'}:${Number(t.speed ?? 1) < 1 ? 'S' : 'F'}`)
            .sort()
            .join('|');
          const now = Date.now();
          if ((fp !== this.#lastTranscodeFingerprint || now - this.#lastTranscodePokeAt >= 15_000) && !this.#poke) {
            this.#lastTranscodeFingerprint = fp;
            this.#lastTranscodePokeAt = now;
            this.poke();
          }
        }
        if (n?.type === 'timeline' && Array.isArray(n.TimelineEntry)) {
          const mediaTypes = new Set([1, 2, 3, 4, 8, 9, 10]);
          const deletedIds = n.TimelineEntry
            .filter((t) => t.state === 9 && mediaTypes.has(t.type ?? 0) && t.itemID !== undefined && t.itemID !== null)
            .map((t) => String(t.itemID));
          if (deletedIds.length) {
            void removeDeletedPlexItems(this.db, this.row.id, deletedIds).catch(() => {});
          }
          // 5 = an item finished processing: read only the changed items for this server via incremental quick sync.
          if (n.TimelineEntry.some((t) => t.state === 5 && [1, 2, 4, 8, 9, 10].includes(t.type ?? 0))) {
            void enqueue(this.db, 'media-sync-quick', { serverId: this.row.id }, { dedupeKey: `media-sync-quick:${this.row.id}`, runAfter: new Date(Date.now() + 60_000) });
          }
        }
      } catch { /* not JSON: ignore */ }
    };
    // Reconnect with backoff; the poll keeps recording meanwhile. The URL carries the token, so errors aren't logged.
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.#ws = undefined;
      if (this.#stopped) return;
      this.#retry = setTimeout(() => this.#listen(), this.#backoff);
      this.#backoff = Math.min(this.#backoff * 2, 5 * 60_000);
    };
    ws.onerror = () => {}; // a close always follows; calling close() here fires another error, forever
  }

  async #listenJellyfin() {
    if (this.#stopped || typeof WebSocket === 'undefined') return;
    const scheduleRetry = () => {
      if (this.#stopped) return;
      clearTimeout(this.#retry);
      this.#retry = setTimeout(() => void this.#listenJellyfin().catch(() => {}), this.#backoff);
      this.#backoff = Math.min(this.#backoff * 2, 5 * 60_000);
    };
    let ws: WebSocket;
    try {
      const jf = connect(this.row, this.f) as JellyfinServer;
      const url = await jf.websocketUrl();
      if (this.#stopped) return;
      ws = new WebSocket(url);
    } catch {
      // Never log the URL/error here because the WebSocket URL carries api_key.
      scheduleRetry();
      return;
    }
    this.#ws = ws;
    const sendMsg = (type: string, data?: string) => {
      if (!this.#stopped && this.#ws === ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ MessageType: type, ...(data !== undefined ? { Data: data } : {}) })); } catch { /* ignore */ }
      }
    };
    const startKeepAlive = (intervalMs: number) => {
      if (this.#stopped || this.#ws !== ws) return;
      clearInterval(this.#keepAlive);
      this.#keepAlive = setInterval(() => sendMsg('KeepAlive'), Math.max(5_000, intervalMs));
    };
    ws.onopen = () => {
      if (this.#stopped || this.#ws !== ws) { ws.close(); return; }
      this.#backoff = 5_000;
      sendMsg('SessionsStart', '0,5000');
      startKeepAlive(30_000);
    };
    ws.onmessage = (m) => {
      if (this.#stopped || this.#ws !== ws) return;
      try {
        const msg = JSON.parse(String(m.data)) as { MessageType?: string; Data?: unknown };
        const type = msg.MessageType;
        if (type === 'ForceKeepAlive') {
          const secs = Number(msg.Data);
          if (Number.isFinite(secs) && secs > 0) startKeepAlive(Math.floor((secs * 1000) / 2));
          sendMsg('KeepAlive');
        } else if (type === 'Sessions') {
          // Only trigger an HTTP poll when active playback state actually starts, stops, changes item, or toggles pause.
          const list = Array.isArray(msg.Data) ? (msg.Data as Record<string, any>[]) : [];
          const playing = list
            .filter((s) => s.NowPlayingItem && ['Movie', 'Episode', 'Audio'].includes(String(s.NowPlayingItem.Type ?? '')))
            .map((s) => `${s.Id}:${s.NowPlayingItem.Id}:${s.PlayState?.IsPaused ? 'p' : 'r'}`)
            .sort()
            .join('|');
          if (playing !== this.#lastJfFingerprint || (playing === '' && this.active.size > 0)) {
            this.#lastJfFingerprint = playing;
            this.poke();
          }
        } else if (type === 'LibraryChanged') {
          void enqueue(this.db, 'media-sync-quick', { serverId: this.row.id }, { dedupeKey: `media-sync-quick:${this.row.id}`, runAfter: new Date(Date.now() + 60_000) });
        } else if (type === 'UserDataChanged') {
          // Ignore 10-second playback position ticks; only sync when a Played toggle/completion occurs (and scope to Jellyfin/Emby).
          const data = msg.Data as { UserDataList?: { Played?: boolean; PlaybackPositionTicks?: number }[] } | undefined;
          const entries = Array.isArray(data?.UserDataList) ? data.UserDataList : [];
          const toggledPlayed = entries.some((u) => u.Played === true || (u.Played === false && (u.PlaybackPositionTicks ?? 0) === 0));
          if (toggledPlayed) {
            void enqueue(this.db, 'sync-plex-watched', { jellyfinOnly: true }, { dedupeKey: 'sync-jf-watched', runAfter: new Date(Date.now() + 60_000) });
          }
        }
      } catch { /* non-JSON frame */ }
    };
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.#ws = undefined;
      clearInterval(this.#keepAlive);
      scheduleRetry();
    };
    ws.onerror = () => {};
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
    // Remove sessions absent from the current snapshot first so concurrent limits never count ended streams.
    const currentKeys = new Set(sessions.map((s) => s.sessionKey));
    let stopped = false;
    for (const [key, live] of this.active) {
      if (currentKeys.has(key)) continue;
      await this.#record(live.last, live.session, 'stopped', live.pos, owner, now, live.credits);
      this.active.delete(key);
      stopped = true;
    }
    for (const s of sessions) {
      let live = this.active.get(s.sessionKey);
      if (live && live.ratingKey !== s.ratingKey) { // same session, next episode: the last one stopped
        await this.#record(live.last, live.session, 'stopped', live.pos, owner, now, live.credits);
        stopped = true;
        live = undefined;
      }
      const state = ['playing', 'paused', 'buffering'].includes(s.state ?? '') ? s.state! : 'playing';
      const pos = s.viewOffset ?? 0;
      if (!live) {
        const isVideo = s.type === 'movie' || s.type === 'episode';
        live = {
          session: `${s.sessionKey}:${s.ratingKey}:${now}`, ratingKey: s.ratingKey, state, pos, recordedAt: now, seenAt: now,
          pausedSince: state === 'paused' ? now : undefined, credits: isVideo ? await creditsAt(s.ratingKey) : undefined, last: s,
        };
        this.active.set(s.sessionKey, live);
        const workId = await this.#record(s, live.session, state, pos, owner, now, live.credits);
        await this.#onStart(s, workId, owner, now);
        continue;
      }
      const pausedSince = state === 'paused' ? (live.pausedSince ?? now) : undefined;
      if (!pausedSince) {
        live.policyPreviewed = false;
        live.policyAttempts = 0;
      }
      live.pausedSince = pausedSince;
      if (!live.alertedTranscode && s.decision === 'transcode' && s.stream?.videoDecision === 'transcode') {
        const { rows: [mi] } = await this.db.query<{ work_id: string | null }>(`select work_id from media_item where server_id = $1 and key = $2`, [this.row.id, s.ratingKey]);
        if (await this.#alertTranscode(s, mi?.work_id ?? undefined, owner)) live.alertedTranscode = true;
      }
      if (pausedSince && !live.policyStopped) {
        const policy = await getPlaybackPolicy(this.db).catch(() => DEFAULT_PLAYBACK_POLICY);
        if (policy.autoStopPausedMinutes > 0 && now - pausedSince >= policy.autoStopPausedMinutes * 60_000) {
          const alreadyPreviewed = policy.dryRun && live.policyPreviewed;
          const exhausted = !policy.dryRun && (live.policyAttempts ?? 0) >= MAX_STOP_ATTEMPTS;
          if (!alreadyPreviewed && !exhausted) {
            const acct = accountOf(s.user?.id, owner);
            if (!(await this.#isExempt(acct, policy))) {
              const outcome = await this.#applyStopPolicy(s, policy.pausedMessage, `paused > ${policy.autoStopPausedMinutes} min`, policy);
              if (outcome === 'stopped' || outcome === 'unsupported') live.policyStopped = true;
              else if (outcome === 'preview') live.policyPreviewed = true;
              else if (outcome === 'failed') live.policyAttempts = (live.policyAttempts ?? 0) + 1;
            }
          }
        }
      }
      const expected = live.pos + (live.state === 'playing' ? now - live.seenAt : 0);
      if (state !== live.state || Math.abs(pos - expected) > 30_000 || now - live.recordedAt >= RECORD_EVERY_MS) {
        await this.#record(s, live.session, state, pos, owner, now, live.credits);
        live.recordedAt = now;
      }
      Object.assign(live, { state, pos, seenAt: now, pausedSince, last: s });
    }
    if (!this.#stopped) serverStreams.set(this.row.id, { at: Date.now(), accounts: [...this.active.values()].filter((l) => !justEnded(l) && l.last.type !== 'track').map((l) => accountOf(l.last.user?.id, owner)) });
    if (stopped) await refreshPlaysSoon(this.db);
    await syncServerStreamThrottle(
      this.db,
      this.row.id,
      [...this.active.values()].map((l) => ({ state: l.state, local: l.last.player?.local })),
      this.f,
    ).catch(() => undefined);
  }

  async #isExempt(acct: string, policy: PlaybackPolicy): Promise<boolean> {
    if (!policy.exemptUserIds.length) return false;
    const { rows } = await this.db.query<{ id: string }>(
      `select id from app_user where ($1 in (plex_id, jellyfin_id)) and id = any ($2::uuid[]) limit 1`,
      [acct, policy.exemptUserIds],
    );
    return rows.length > 0;
  }

  async #applyStopPolicy(s: PlexSession, reason: string, trigger: string, policy: PlaybackPolicy, workId?: string): Promise<StopOutcome> {
    const who = s.user?.title ?? 'Someone';
    const supported = this.row.kind === 'plex' || this.row.kind === 'jellyfin' || this.row.kind === 'emby';
    const sessionId = s.sessionId ?? (this.row.kind === 'jellyfin' || this.row.kind === 'emby' ? s.sessionKey : undefined);
    if (!supported) {
      await logActivity(this.db, {
        kind: 'playback-policy',
        workId,
        message: `Skipping auto-stop for ${who}’s stream of ${s.title} (${trigger}): ${this.row.kind} does not support stream termination`,
        data: { serverId: this.row.id, trigger, unsupported: true },
      });
      return 'unsupported';
    }
    if (!sessionId) {
      await logActivity(this.db, {
        kind: 'playback-policy',
        workId,
        message: `Couldn’t auto-stop ${who}’s stream of ${s.title} (${trigger}): missing session ID`,
        data: { serverId: this.row.id, trigger, missingSessionId: true },
      });
      return 'unsupported';
    }
    if (policy.dryRun) {
      await logActivity(this.db, {
        kind: 'playback-policy',
        workId,
        message: `[Dry run] Would stop ${who}’s stream of ${s.title} (${trigger})`,
        data: { serverId: this.row.id, trigger, dryRun: true, sessionId },
      });
      return 'preview';
    }
    try {
      if (this.row.kind === 'plex') {
        await withPlex(this.db, this.row, this.f, (p) => p.terminate(sessionId, reason));
      } else {
        const jf = connect(this.row, this.f) as JellyfinServer;
        await jf.terminate(sessionId, reason);
      }
      await logActivity(this.db, {
        kind: 'playback-policy',
        workId,
        message: `Auto-stopped ${who}’s stream of ${s.title} (${trigger})`,
        data: { serverId: this.row.id, trigger, sessionId },
      });
      const live = this.active.get(s.sessionKey);
      if (live) live.endedAt = Date.now();
      return 'stopped';
    } catch (e) {
      await logActivity(this.db, {
        kind: 'playback-policy',
        workId,
        message: `Couldn’t auto-stop ${who}’s stream of ${s.title}: ${sanitizeErrorMessage(e, 120)}`,
        data: { serverId: this.row.id, trigger },
      });
      return 'failed';
    }
  }

  async #onStart(s: PlexSession, workId: string | undefined, owner: string | undefined, now: number) {
    const label = s.showTitle && s.season !== undefined && s.episode !== undefined
      ? `S${String(s.season).padStart(2, '0')}E${String(s.episode).padStart(2, '0')}`
      : undefined;
    const who = s.user?.title ?? 'Someone';
    await notifyHook.send?.(this.db, {
      type: 'playback.started',
      workId,
      title: s.showTitle && s.type === 'episode' ? s.showTitle : s.title,
      episode: label,
      user: who,
      message: streamSummary(s),
    }).catch(() => {});

    if (s.decision === 'transcode' && s.stream?.videoDecision === 'transcode') {
      const live = this.active.get(s.sessionKey);
      if (await this.#alertTranscode(s, workId, owner) && live) live.alertedTranscode = true;
    }

    // Concurrent stream alert + optional policy enforcement per account.
    const policy = await getPlaybackPolicy(this.db).catch(() => DEFAULT_PLAYBACK_POLICY);
    const limit = policy.concurrentLimit;
    const acct = accountOf(s.user?.id, owner);
    if (limit > 0 && s.type !== 'track') {
      // One person's films and episodes, wherever they are: here, on the other servers, and in Muse itself (a session
      // there reports every ten seconds: one silent for a minute has most likely moved here).
      const here = [...this.active.values()].filter((x) => !justEnded(x) && x.last.type !== 'track' && accountOf(x.last.user?.id, owner) === acct).length;
      const { rows: [person] } = await this.db.query<{ accounts: string[]; muse: number }>(
        `select array_remove(array[plex_id, jellyfin_id], null) as accounts,
                (select count(*) from playback_session p where p.user_id = u.id and p.stopped_at is null and p.updated_at > now() - interval '1 minute' and not ${MUSIC('p')})::int as muse
           from app_user u where $1 in (plex_id, jellyfin_id) limit 1`, [acct]);
      const count = here + streamsOnServers(person?.accounts ?? [acct], this.row.id) + (person?.muse ?? 0);
      if (count > limit) {
        const lastAlert = concurrentAlertAt.get(`${this.row.id}:${acct}`) ?? 0;
        if (now - lastAlert > 15 * 60_000) {
          concurrentAlertAt.set(`${this.row.id}:${acct}`, now);
          await notifyHook.send?.(this.db, {
            type: 'playback.concurrent',
            workId,
            user: who,
            message: count > here ? `${count} active streams, ${here} of them on ${this.row.name} (limit ${limit}).` : `${count} active streams on ${this.row.name} (limit ${limit}).`,
          }).catch(() => {});
        }
        if (policy.enforceConcurrent && !(await this.#isExempt(acct, policy))) {
          const outcome = await this.#applyStopPolicy(s, `You have ${count} active streams (limit ${limit}). Please stop another stream first.`, `concurrent limit (${count}/${limit})`, policy, workId);
          const live = this.active.get(s.sessionKey);
          if (live) {
            if (outcome === 'stopped' || outcome === 'unsupported') live.policyStopped = true;
            else if (outcome === 'preview') live.policyPreviewed = true;
            else if (outcome === 'failed') live.policyAttempts = (live.policyAttempts ?? 0) + 1;
          }
        }
      }
    }

    // Auto-rescue from Leaving Soon when someone starts playing a queued title.
    if (workId) {
      const cfg = await getRetentionConfig(this.db).catch(() => undefined);
      if (cfg?.rescueOnPlay) {
        await rescueFromRetention(this.db, workId, { permanent: false, reason: `played by ${who}`, fetch: this.f }).catch(() => {});
      }
    }
  }

  async #alertTranscode(s: PlexSession, workId: string | undefined, owner?: string): Promise<boolean> {
    const label = s.showTitle && s.season !== undefined && s.episode !== undefined
      ? `S${String(s.season).padStart(2, '0')}E${String(s.episode).padStart(2, '0')}`
      : undefined;
    await notifyHook.send?.(this.db, {
      type: 'playback.transcode',
      workId,
      title: s.showTitle && s.type === 'episode' ? s.showTitle : s.title,
      episode: label,
      user: s.user?.title ?? 'Someone',
      message: streamSummary(s),
    }).catch(() => {});

    const is4k = /4k|2160/i.test(s.stream?.videoResolution ?? '');
    const isRemote = s.stream?.location === 'wan' || (s.stream?.location === undefined && s.player?.local === false);
    if (!is4k || !isRemote) return true;
    const policy = await getPlaybackPolicy(this.db).catch(() => DEFAULT_PLAYBACK_POLICY);
    if (policy.guard4kTranscode === 'off' || policy.guard4kTranscode === 'alert') return true;

    if (policy.guard4kTranscode === 'grab1080p' && workId) {
      const { rows: targets } = await this.db.query<{ id: string; name: string; config: { resolutions?: Record<string, string> } }>(`select id, name, config from quality_target order by name`);
      const valid1080 = targets.filter((t) => {
        const res = t.config?.resolutions;
        if (!res) return false;
        const r1080 = res['1080p'];
        const r2160 = res['2160p'];
        if (r1080 !== 'must' && r1080 !== 'prefer') return false;
        return r2160 === 'never' || (r1080 === 'must' && r2160 !== 'must');
      });
      const t1080 = valid1080.find((t) => /1080p/i.test(t.name)) ?? valid1080[0];
      if (t1080) {
        if (policy.dryRun) {
          const { rows: [w] } = await this.db.query<{ versions: string[] }>(`select coalesce(metadata->'versions', '[]') as versions from work where id = $1`, [workId]);
          if (w && !w.versions.includes(t1080.id)) {
            await logActivity(this.db, { kind: 'playback-policy', workId, message: `[Dry run] Would add “${t1080.name}” copy for ${s.title} after 4K transcode` });
          }
          return true;
        }
        const c = await this.db.connect();
        let added = false;
        try {
          await c.query('begin');
          const { rows: [w] } = await c.query<{ versions: string[] }>(
            `select coalesce(metadata->'versions', '[]') as versions from work where id = $1 for update`,
            [workId],
          );
          if (w && !w.versions.includes(t1080.id)) {
            const next = [...w.versions, t1080.id];
            await c.query(`update work set metadata = metadata || jsonb_build_object('versions', $2::jsonb) where id = $1`, [workId, JSON.stringify(next)]);
            await enqueue(c, 'search-work', { workId }, { dedupeKey: `search-work:${workId}` });
            added = true;
          }
          await c.query('commit');
        } catch {
          await c.query('rollback').catch(() => {});
          return false;
        } finally {
          c.release();
        }
        if (added) {
          await logActivity(this.db, { kind: 'playback-policy', workId, message: `Added “${t1080.name}” copy for ${s.title} after 4K transcode and started searching` });
        }
      }
      return true;
    }

    if (policy.guard4kTranscode === 'stop') {
      const acct = accountOf(s.user?.id, owner);
      if (await this.#isExempt(acct, policy)) return true;
      const outcome = await this.#applyStopPolicy(s, policy.transcode4kMessage, '4K video transcode', policy, workId);
      const live = this.active.get(s.sessionKey);
      if (live) {
        if (outcome === 'stopped' || outcome === 'unsupported') live.policyStopped = true;
        else if (outcome === 'preview') live.policyPreviewed = true;
        else if (outcome === 'failed') live.policyAttempts = (live.policyAttempts ?? 0) + 1;
      }
      return outcome !== 'failed';
    }
    return true;
  }

  async #record(s: PlexSession, session: string, state: string, pos: number, owner: string | undefined, now: number, credits?: number): Promise<string | undefined> {
    const { rows: [r] } = await this.db.query<{ work_id: string | null }>(
      `insert into play_event (server_id, session, item_key, account, account_name, account_thumb, media_type, title, show_title, album_title, season, episode,
         work_id, unit_id, state, position_ms, duration_ms, decision, player, stream, at, credits_ms)
       select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, mi.work_id, mi.unit_id, $13, $14, $15, $16, $17, $18, to_timestamp($19::double precision / 1000), $20
       from (select 1) one left join media_item mi on mi.server_id = $1 and mi.key = $3
       returning work_id`,
      [this.row.id, session, s.ratingKey, accountOf(s.user?.id, owner), s.user?.title ?? null, s.user?.thumb ?? null, s.type, s.title, s.showTitle ?? null, s.albumTitle ?? null,
        s.season ?? null, s.episode ?? null, state, Math.round(pos), s.duration ?? null, s.decision, s.player, s.stream ?? {}, now, credits ?? null],
    );
    return r?.work_id ?? undefined;
  }
}

const justEnded = (l: { endedAt?: number }) => Date.now() - (l.endedAt ?? -Infinity) < 60_000;

const watchers = new Map<string, ServerActivity>();

/** Starts a watcher for every media server and keeps the list current (servers added, removed or moved). */
export function startActivity(db: pg.Pool, f?: Fetch) {
  const sync = async () => {
    const { rows } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind in ('plex', 'jellyfin', 'emby')`);
    for (const [id, w] of watchers) {
      if (!rows.some((r) => r.id === id)) {
        w.stop();
        watchers.delete(id);
        await removeServerStreamThrottle(db, id, f).catch(() => undefined);
      }
    }
    for (const row of rows) {
      const w = watchers.get(row.id);
      if (!w) { const n = new ServerActivity(db, row, f); watchers.set(row.id, n); n.start(); } else w.row = row;
    }
  };
  void sync().catch(() => {});
  const t = setInterval(() => void sync().catch(() => {}), 5 * 60_000);
  return () => { clearInterval(t); for (const w of watchers.values()) w.stop(); watchers.clear(); };
}

/**
 * Looks again at the servers where these accounts were last seen watching, for up to three seconds: someone who has
 * just stopped there to go on in Muse should not be told they are still playing.
 */
export async function lookAgain(accounts: string[]) {
  const seen = [...watchers].filter(([id]) => serverStreams.get(id)?.accounts.some((a) => accounts.includes(a))).map(([, w]) => w.poll());
  if (!seen.length) return;
  let t: NodeJS.Timeout | undefined;
  await Promise.race([Promise.allSettled(seen), new Promise((r) => { t = setTimeout(r, 3_000); })]);
  clearTimeout(t);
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
      type: h.type, title: h.title, show: h.showTitle ?? null, album: h.albumTitle ?? null, season: h.season ?? null, episode: h.episode ?? null, at: h.viewedAt,
    }));
    const r = await db.query(
      `insert into play_event (server_id, session, item_key, account, account_name, account_thumb, media_type, title, show_title, album_title, season, episode, work_id, unit_id,
         state, position_ms, duration_ms, source, at)
       select $1, x.session, x.item, x.account, x.name, x.thumb, x.type, x.title, x.show, x.album, x.season, x.episode, mi.work_id, mi.unit_id,
         'stopped', coalesce(mi.duration_ms, 0), mi.duration_ms, 'plex_history', to_timestamp(x.at)
       from jsonb_to_recordset($2::jsonb) as x(session text, item text, account text, name text, thumb text, type text, title text, show text, album text, season int, episode int, at bigint)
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
      if (h.type !== 'movie' && h.type !== 'episode' && h.type !== 'track') continue;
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
 * Bootstraps day-one watch history for a Jellyfin or Emby server by reading each user's played movies and episodes
 * (with their LastPlayedDate) from before MUSE started recording live streams on that server. Safe to run again.
 */
export async function importJellyfinHistory(db: pg.Pool, serverId: string, f?: Fetch) {
  const { rows: [row] } = await db.query<ServerRow>(
    `select id, kind, name, settings from media_server where id = $1 and kind in ('jellyfin', 'emby')`,
    [serverId],
  );
  if (!row) return 0;
  const jf = connect(row, f) as JellyfinServer;
  const cutoff = (await db.query<{ cutoff: Date | null }>(
    `select min(at) as cutoff from play_event where server_id = $1 and source = 'live'`,
    [serverId],
  )).rows[0]?.cutoff;
  const users = await jf.users();
  let added = 0;

  for (const u of users) {
    const batch: {
      session: string; item: string; account: string; name: string; type: string;
      title: string; show: string | null; season: number | null; episode: number | null; at: number;
    }[] = [];
    const flush = async () => {
      if (!batch.length) return;
      const r = await db.query(
        `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, season, episode, work_id, unit_id,
           state, position_ms, duration_ms, source, at)
         select $1, x.session, x.item, x.account, x.name, x.type, x.title, x.show, x.season, x.episode, mi.work_id, mi.unit_id,
           'stopped', coalesce(mi.duration_ms, 0), mi.duration_ms, 'plex_history', to_timestamp(x.at)
         from jsonb_to_recordset($2::jsonb) as x(session text, item text, account text, name text, type text, title text, show text, season int, episode int, at bigint)
         left join media_item mi on mi.server_id = $1 and mi.key = x.item
         on conflict (server_id, session) where source = 'plex_history' do nothing`,
        [serverId, JSON.stringify(batch)],
      );
      added += r.rowCount ?? 0;
      // Remove superseded manual: watched marks for these imported items so they aren't double-counted.
      await db.query(
        `delete from play_event
         where server_id = $1 and account = $2 and session like 'manual:%' and item_key = any ($3::text[])`,
        [serverId, u.id, batch.map((b) => b.item)],
      );
      batch.length = 0;
    };

    try {
      for (let start = 0; ; ) {
        const page = await jf.items({ userId: u.id, includeItemTypes: ['Movie', 'Episode'], isPlayed: true, startIndex: start, limit: 500 });
        for (const it of page.items) {
          if (it.played === false) continue;
          const parsedPlayed = it.lastPlayedAt ? Date.parse(it.lastPlayedAt) : NaN;
          const parsedAdded = it.addedAt ? Date.parse(it.addedAt) : NaN;
          // Prefer LastPlayedDate, then DateCreated; if neither exists, use 1s before cutoff (or skip fabricating a "just watched" play).
          const atMs = Number.isFinite(parsedPlayed)
            ? parsedPlayed
            : Number.isFinite(parsedAdded)
              ? parsedAdded
              : (cutoff ? cutoff.getTime() - 1000 : NaN);
          if (!Number.isFinite(atMs)) continue;
          if (cutoff && atMs >= cutoff.getTime()) continue;
          const mediaType = it.type === 'Movie' ? 'movie' : it.type === 'Episode' ? 'episode' : null;
          if (!mediaType) continue;
          batch.push({
            session: `jf_history:${u.id}:${it.id}`,
            item: it.id,
            account: u.id,
            name: u.name,
            type: mediaType,
            title: it.name,
            show: mediaType === 'episode' ? (it.seriesName ?? null) : null,
            season: mediaType === 'episode' ? (it.parentIndexNumber ?? null) : null,
            episode: mediaType === 'episode' ? (it.indexNumber ?? null) : null,
            at: Math.floor(atMs / 1000),
          });
          if (batch.length >= 500) await flush();
        }
        start += page.items.length;
        if (page.items.length === 0 || (page.total > 0 && start >= page.total)) break;
      }
      await flush();
    } catch {
      // Skip a single disabled/unreachable user without discarding other users' imported plays.
    }
  }

  await refreshPlays(db);
  await logActivity(db, { kind: 'plays-imported', message: `Imported ${added} ${added === 1 ? 'play' : 'plays'} from ${row.name}’s history`, data: { serverId, added } });
  return added;
}

/** Imports play history for any supported media server (Plex, Jellyfin, or Emby). */
export async function importServerHistory(db: pg.Pool, serverId: string, f?: Fetch) {
  const { rows: [row] } = await db.query<{ kind: string }>(`select kind from media_server where id = $1`, [serverId]);
  if (!row) return 0;
  if (row.kind === 'plex') return importPlexHistory(db, serverId, f);
  if (row.kind === 'jellyfin' || row.kind === 'emby') return importJellyfinHistory(db, serverId, f);
  return 0;
}

/** Sends a weekly "Recently added" summary to channels subscribed to `media.digest`. */
export async function sendWeeklyDigest(db: pg.Pool, opts: { force?: boolean } = {}) {
  if (!opts.force) {
    const last = (await getSetting<number>(db, 'digest.lastSent')) ?? 0;
    if (Date.now() - last < 6.5 * 86_400_000) return 0;
  }
  const { rows } = await db.query<{ kind: string; title: string; year: number | null; files: number }>(
    `select w.kind, w.title, w.year, count(f.id)::int as files
     from file f join work w on w.id = f.work_id
     where f.imported_at > now() - interval '7 days'
     group by w.id, w.kind, w.title, w.year order by max(f.imported_at) desc limit 30`,
  );
  if (!rows.length) return 0;
  const movies = rows.filter((r) => r.kind === 'movie');
  const shows = rows.filter((r) => r.kind === 'series');
  const albums = rows.filter((r) => r.kind === 'album');
  const counts = [
    movies.length && `${movies.length} ${movies.length === 1 ? 'movie' : 'movies'}`,
    shows.length && `${shows.length} ${shows.length === 1 ? 'show' : 'shows'}`,
    albums.length && `${albums.length} ${albums.length === 1 ? 'album' : 'albums'}`,
  ].filter(Boolean).join(', ');
  const list = rows.slice(0, 10).map((r) => `• ${r.title}${r.year ? ` (${r.year})` : ''}${r.kind === 'series' && r.files > 1 ? ` (${r.files} episodes)` : ''}`).join('\n');
  const more = rows.length > 10 ? `\n…and ${rows.length - 10} more.` : '';
  await notifyHook.send?.(db, { type: 'media.digest', title: 'Recently added this week', message: `New this week: ${counts}.\n${list}${more}` });
  await setSetting(db, 'digest.lastSent', Date.now());
  return rows.length;
}

/**
 * Who may see whose plays: admins see everyone; others see themselves and people who chose to share. Plays by
 * someone without a MUSE account are admin-only. `$n` is the viewer's user ID (or null for admins).
 */
export const visibleTo = (n: number) =>
  `($${n}::uuid is null or h.account in (select a from app_user, unnest(array[plex_id, jellyfin_id, 'muse:' || id::text]) a where a is not null and (id = $${n}::uuid or share_activity)))`;
const viewer = (req: FastifyRequest) => (can(req.user, 'admin') ? null : req.user!.id);

export const HISTORY_COLS = `h.server_id as "serverId", h.id, h.account, h.account_name as "accountName", h.account_thumb as "accountThumb",
  u.id as "userId", u.username, u.avatar, h.media_type as "mediaType", h.title, h.show_title as "showTitle", h.album_title as "albumTitle", h.season, h.episode,
  h.work_id as "workId", h.unit_id as "unitId", h.started_at as "startedAt", h.stopped_at as "stoppedAt", h.watched_ms::float8 as "watchedMs",
  h.position_ms as "positionMs", h.duration_ms as "durationMs", h.complete, h.decision, h.player, h.stream, h.source, h.sessions`;

const LIVE_COLS = 'server_id, session, account, account_name, account_thumb, media_type, title, show_title, album_title, season, episode, work_id, state, position_ms, duration_ms, decision, player, stream, at';
/** Music playing in Muse by a player that hands in its plays itself (playback.ts `recordPlay`): it writes no play events, so it is read from its session. */
const MUSIC_NOW = `select null::uuid, s.id::text, 'muse:' || s.user_id::text, au.username, au.avatar, 'track', coalesce(un.title, w.title, 'Unknown title'),
    case when w.kind = 'artist' then w.title else w.metadata->>'artistName' end, case when w.kind = 'album' then w.title end, null::int, null::int,
    s.work_id, s.state, s.position_ms, s.duration_ms, s.decision, s.player, '{}'::jsonb, s.updated_at
  from playback_session s join app_user au on au.id = s.user_id left join work w on w.id = s.work_id left join unit un on un.id = s.unit_id
  where s.stopped_at is null and s.updated_at > now() - interval '2 minutes' and s.player->'recordPlay' = 'false'`;

export function playsRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  /** Plays, newest first. Filters: a title, a person (MUSE user or Plex account), media type, before a time (paging). */
  app.get<{ Querystring: { workId?: string; userId?: string; account?: string; type?: string; before?: string; limit?: number } }>('/api/history', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: {
      workId: { type: 'string', format: 'uuid' }, userId: { type: 'string', format: 'uuid' }, account: { type: 'string' }, type: { enum: ['movie', 'episode', 'track'] }, before: { type: 'string', format: 'date-time' }, limit: { type: 'integer', minimum: 1, maximum: 200 },
    } } },
  }, async (req) => {
    const q = req.query;
    return (await db.query(
      `select ${HISTORY_COLS} from play_history h left join app_user u on h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text)
       where ${visibleTo(1)} and ($2::uuid is null or h.work_id = $2) and ($3::uuid is null or u.id = $3) and ($4::text is null or h.account = $4)
         and ($5::text is null or h.media_type = $5) and ($6::timestamptz is null or h.started_at < $6)
         -- someone with limits sees plays of titles they may see; a play matched to no title is named only by its text, so it is left out
         and ($8::jsonb is null or exists (select 1 from work w where w.id = h.work_id and ${withinScope('$8')}))
       order by h.started_at desc limit $7`,
      [viewer(req), q.workId ?? null, q.userId ?? null, q.account ?? null, q.type ?? null, q.before ?? null, q.limit ?? 50, scopeFor(req.user)],
    )).rows;
  });

  /**
   * Everyone who watched a title: plays, time and when last, for the avatar row on the title page. One row per person,
   * whichever of Muse, Plex and Jellyfin they played it on (`account` is one of theirs); someone without a Muse account
   * stays a row per media server account.
   */
  app.get<{ Params: { id: string } }>('/api/works/:id/watchers', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req) => (await db.query(
    `select min(h.account) as account, coalesce(u.username, max(h.account_name)) as name, coalesce(u.avatar, max(h.account_thumb)) as avatar, u.id as "userId",
       count(*)::int as plays, count(*) filter (where h.complete)::int as finished, sum(h.watched_ms)::float8 as "watchedMs", max(h.stopped_at) as "lastAt"
     from play_history h left join app_user u on h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text)
     where h.work_id = $2 and ${visibleTo(1)}
     group by coalesce(u.id::text, h.account), u.id, u.username, u.avatar order by max(h.stopped_at) desc`,
    [viewer(req), req.params.id],
  )).rows);

  /**
   * Who watched which episodes of a show: one row per person and episode (season cards draw progress rings from these).
   * For someone with a Muse account `finished` is their watch state, so marking an episode unwatched empties the ring
   * though the play stays in history; for a media server account with no Muse account it is whether a play finished.
   */
  app.get<{ Params: { id: string } }>('/api/works/:id/episode-watchers', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req) => (await db.query(
    `select h.unit_id as "unitId", min(h.account) as account, u.id as "userId", coalesce(u.username, max(h.account_name)) as name, coalesce(u.avatar, max(h.account_thumb)) as avatar,
       coalesce(bool_or(ws.watched), bool_or(h.complete)) as finished, max(h.stopped_at) as "lastAt"
     from play_history h left join app_user u on h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text)
       left join watch_state ws on ws.user_id = u.id and ws.item_id = h.unit_id
     where h.work_id = $2 and h.unit_id is not null and ${visibleTo(1)}
     group by h.unit_id, coalesce(u.id::text, h.account), u.id, u.username, u.avatar order by max(h.stopped_at) desc`,
    [viewer(req), req.params.id],
  )).rows);

  /** Streams playing now (seen in the last two minutes and not stopped), with full stream diagnostics and terminate info. */
  app.get('/api/now-playing', async (req) => (await db.query(
    `select h.session as id, h.server_id as "serverId", coalesce(ms.name, 'Muse') as "serverName", coalesce(ms.kind, 'muse') as "serverKind",
       h.stream->>'sessionId' as "sessionId", h.account, coalesce(u.username, h.account_name) as name, coalesce(u.avatar, h.account_thumb) as avatar,
       h.media_type as "mediaType", h.title, h.show_title as "showTitle", h.album_title as "albumTitle", h.season, h.episode,
       h.work_id as "workId", w.kind as "workKind", coalesce(w.metadata->'versions', '[]') as versions,
       h.state, h.position_ms as "positionMs", h.duration_ms as "durationMs",
       h.decision, h.player, h.stream, h.at
     from (select * from (select distinct on (server_id, session) ${LIVE_COLS} from play_event where source = 'live' and at > now() - interval '2 minutes' order by server_id, session, at desc, id desc) e
       union all ${MUSIC_NOW}) h
     left join media_server ms on ms.id = h.server_id
     left join app_user u on h.account in (u.plex_id, u.jellyfin_id, 'muse:' || u.id::text)
     left join work w on w.id = h.work_id
     where h.state <> 'stopped' and (ms.id is not null or h.server_id is null) and ${visibleTo(1)} order by h.at desc`,
    [viewer(req)],
  )).rows);

  /** Admin: end a Plex, Jellyfin, or Emby stream, with a message the player shows. `session` is the id from /api/now-playing. */
  app.post<{ Params: { serverId: string }; Body: { session: string; reason?: string } }>('/api/now-playing/:serverId/stop', {
    schema: {
      params: { type: 'object', properties: { serverId: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['session'], additionalProperties: false, properties: { session: { type: 'string', minLength: 1 }, reason: { type: 'string', maxLength: 200 } } },
    },
  }, async (req, reply) => {
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [req.params.serverId]);
    if (!row || !['plex', 'jellyfin', 'emby'].includes(row.kind)) return reply.code(404).send({ error: 'Media server not found.' });
    const [sessionKey, ratingKey] = req.body.session.split(':');
    const reason = req.body.reason?.trim() || 'This stream was stopped by the server owner.';
    try {
      if (row.kind === 'plex') {
        const stopped = await withPlex(db, row, f, async (plex: PlexServer) => {
          const s = (await plex.sessions()).find((x) => x.sessionKey === sessionKey && x.ratingKey === ratingKey);
          if (!s?.sessionId) return false;
          await plex.terminate(s.sessionId, reason);
          return true;
        });
        if (!stopped) return reply.code(404).send({ error: 'That stream has already ended.' });
      } else {
        const jf = connect(row, f) as JellyfinServer;
        const s = (await jf.sessions()).find((x) => x.sessionKey === sessionKey && (!ratingKey || x.ratingKey === ratingKey));
        if (!s) return reply.code(404).send({ error: 'That stream has already ended.' });
        await jf.terminate(s.sessionId ?? s.sessionKey, reason);
      }
    } catch (e) {
      if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
      const status = (e as { status?: number }).status;
      if (row.kind === 'plex' && (status === 401 || status === 403)) {
        return reply.code(502).send({ error: 'Plex said no: stopping streams needs Plex Pass on the server.' });
      }
      return reply.code(502).send({ error: `${row.name} didn’t stop it: ${e.message}` });
    }
    pokeActivity(); // so Playing now catches up straight away
    return { stopped: true };
  });

  /** Stops an active Plex, Jellyfin, or Emby stream directly by sessionId with a message shown on the viewer's player (admin only). */
  app.post<{ Params: { id: string }; Body: { sessionId: string; reason?: string } }>('/api/media-servers/:id/sessions/terminate', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: { type: 'object', required: ['sessionId'], additionalProperties: false, properties: { sessionId: { type: 'string', minLength: 1 }, reason: { type: 'string', maxLength: 300 } } },
    },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can stop streams' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [req.params.id]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    const reason = req.body.reason?.trim() || 'Playback stopped by server admin.';
    if (row.kind === 'plex') {
      await withPlex(db, row, f, (p) => p.terminate(req.body.sessionId, reason));
    } else if (row.kind === 'jellyfin' || row.kind === 'emby') {
      const jf = connect(row, f) as JellyfinServer;
      await jf.terminate(req.body.sessionId, reason);
    } else {
      return reply.code(400).send({ error: 'Unsupported media server kind' });
    }
    await logActivity(db, { kind: 'session-terminated', message: `Stopped a stream on ${row.name}: “${reason}”`, data: { serverId: row.id } });
    pokeActivity();
    return { ok: true };
  });

  app.get('/api/settings/playback', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view playback policies' });
    return getPlaybackPolicy(db);
  });
  app.put<{ Body: Partial<PlaybackPolicy> }>('/api/settings/playback', {
    schema: { body: { type: 'object', additionalProperties: false, properties: {
      concurrentLimit: { type: 'integer', minimum: 0, maximum: 20 },
      enforceConcurrent: { type: 'boolean' },
      autoStopPausedMinutes: { type: 'integer', minimum: 0, maximum: 1440 },
      pausedMessage: { type: 'string', maxLength: 300 },
      guard4kTranscode: { enum: ['off', 'alert', 'grab1080p', 'stop'] },
      transcode4kMessage: { type: 'string', maxLength: 300 },
      exemptUserIds: { type: 'array', maxItems: 200, items: { type: 'string', format: 'uuid' } },
      dryRun: { type: 'boolean' },
    } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can change playback policies' });
    const next = { ...(await getPlaybackPolicy(db)), ...req.body };
    await setSetting(db, 'playback.policy', next);
    await setSetting(db, 'playback.concurrentLimit', next.concurrentLimit);
    return next;
  });

  /**
   * Continue watching, for you: what you stopped partway through, and the next episode of shows you're watching (one
   * per title, last 60 days, newest first). The next episode is the first one after your last finished one that's in
   * the library or on a media server and that you haven't finished.
   */
  app.get('/api/me/continue', async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    return continueWatching(db, req.user.id, scopeFor(req.user));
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
  app.post<{ Params: { id: string } }>('/api/media-servers/:id/import-history', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    await enqueue(db, 'import-plex-history', { serverId: req.params.id }, { dedupeKey: `import-plex-history:${req.params.id}` });
    return reply.code(202).send({ queued: true });
  });
}
