// Clean-room Tautulli SQLite history parser: reads raw table rows and produces normalized plays for MUSE.
import type { Row } from './seerr.ts';
import type { PlanAlias } from './types.ts';

export type TautulliInput = {
  rows: {
    session_history: Row[];
    session_history_metadata?: Row[];
    session_history_media_info?: Row[];
    users?: Row[];
  };
};

export type TautulliUser = {
  userId: string;
  username: string;
  friendlyName?: string;
  email?: string;
  thumb?: string;
  plays: number;
};

export type TautulliPlay = {
  id: number;
  referenceId: number;
  ratingKey: string;
  mediaType: 'movie' | 'episode' | 'track';
  title: string;
  showTitle?: string;
  albumTitle?: string;
  year?: number;
  season?: number;
  episode?: number;
  aliases: PlanAlias[];
  accountId: string;
  accountName: string;
  accountThumb?: string;
  startedAt: number; // Unix seconds
  stoppedAt: number; // Unix seconds
  watchedMs: number;
  positionMs: number;
  durationMs?: number;
  decision?: 'direct play' | 'direct stream' | 'transcode';
  player: { title?: string; product?: string; platform?: string; address?: string; local?: boolean };
  stream: Record<string, unknown>;
};

export type TautulliPlan = {
  source: { app: 'tautulli' };
  plays: TautulliPlay[];
  users: TautulliUser[];
  counts: { plays: number; movies: number; episodes: number; tracks: number; users: number; hours: number };
  span?: { from: string; to: string };
  warnings: string[];
};

const MAX_PG_INT4 = 2_147_483_647;
const MAX_SENSIBLE_WATCH_MS = 86_400_000; // 24 hours; caps corrupted/abandoned sessions left open for days

const num = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};
const clampInt4 = (v: number | undefined): number | undefined => {
  if (v === undefined || !Number.isFinite(v)) return undefined;
  const r = Math.round(v);
  if (r < 0) return 0;
  return r > MAX_PG_INT4 ? MAX_PG_INT4 : r;
};
const clampOptionalIndex = (v: number | undefined): number | undefined => {
  if (v === undefined || !Number.isFinite(v)) return undefined;
  const r = Math.round(v);
  if (r < 0 || r > MAX_PG_INT4) return undefined;
  return r;
};
const toUnixSeconds = (v: number | undefined): number | undefined => {
  if (v === undefined || !Number.isFinite(v)) return undefined;
  return Math.round(Math.abs(v) > 1e12 ? v / 1000 : v);
};
const str = (v: unknown): string | undefined => {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s || undefined;
};

/** Extracts TMDB/TVDB/IMDb aliases from legacy or new Plex GUID strings stored by Tautulli. */
function parseTautulliGuid(guid: string | undefined, mediaType: 'movie' | 'episode' | 'track'): PlanAlias[] {
  if (!guid) return [];
  const ns = mediaType === 'movie' ? 'movie' : mediaType === 'episode' ? 'tv' : 'track';
  const out: PlanAlias[] = [];
  const imdb = /\b(tt\d{5,})\b/.exec(guid);
  if (imdb) out.push({ provider: 'imdb', namespace: mediaType === 'episode' ? 'series' : ns, value: imdb[1]! });
  const tmdb = /(?:themoviedb|tmdb):\/\/(\d+)/i.exec(guid);
  if (tmdb) out.push({ provider: 'tmdb', namespace: ns, value: tmdb[1]! });
  const tvdb = /(?:thetvdb|tvdb):\/\/(\d+)/i.exec(guid);
  if (tvdb) out.push({ provider: 'tvdb', namespace: 'series', value: tvdb[1]! });
  return out;
}

function normalizeDecision(v: string | undefined): TautulliPlay['decision'] {
  if (!v) return undefined;
  const s = v.toLowerCase();
  if (s === 'transcode') return 'transcode';
  if (s === 'copy' || s === 'direct stream') return 'direct stream';
  if (s === 'direct play') return 'direct play';
  return undefined;
}

/**
 * Turns Tautulli's SQLite rows into normalized plays with exact wall-clock-minus-pause durations,
 * players, transcode decisions and GUIDs. Pure function — never touches SQLite or Postgres.
 */
export function readTautulli(input: TautulliInput): TautulliPlan {
  const metaById = new Map<number, Row>();
  for (const m of input.rows.session_history_metadata ?? []) {
    const id = num(m.id);
    if (id !== undefined) metaById.set(id, m);
  }
  const infoById = new Map<number, Row>();
  for (const m of input.rows.session_history_media_info ?? []) {
    const id = num(m.id);
    if (id !== undefined) infoById.set(id, m);
  }
  const userById = new Map<string, Row>();
  for (const u of input.rows.users ?? []) {
    const id = str(u.user_id);
    if (id) userById.set(id, u);
  }

  const plays: TautulliPlay[] = [];
  const userStats = new Map<string, TautulliUser>();
  let movies = 0, episodes = 0, tracks = 0;
  let totalMs = 0;
  let minAt = Infinity, maxAt = -Infinity;
  let skipped = 0;

  for (const h of input.rows.session_history ?? []) {
    const id = num(h.id);
    const rawType = str(h.media_type);
    if (id === undefined || (rawType !== 'movie' && rawType !== 'episode' && rawType !== 'track')) {
      skipped++;
      continue;
    }
    const startedAt = toUnixSeconds(num(h.started));
    const stoppedAt = toUnixSeconds(num(h.stopped)) ?? startedAt;
    if (startedAt === undefined || stoppedAt === undefined) {
      skipped++;
      continue;
    }
    const meta = metaById.get(id) ?? {};
    const info = infoById.get(id) ?? {};
    const rawUid = str(h.user_id) ?? '0';
    // Tautulli stores local unauthenticated plays as user_id 0; owner/friends use their plex.tv ID.
    const uRow = userById.get(rawUid);
    const accountName = str(uRow?.friendly_name) || str(uRow?.username) || str(h.user) || 'Local';
    const accountThumb = str(uRow?.custom_avatar_url) || str(uRow?.thumb);
    const durationMs = clampInt4(num(meta.duration));
    const pausedSec = Math.max(num(h.paused_counter) ?? 0, 0);
    const watchedSec = Math.max(stoppedAt - startedAt - pausedSec, 0);
    const rawWatchedMs = Math.round(watchedSec * 1000);
    // Cap corrupted/runaway sessions left paused or unstopped for days so stats stay accurate and never overflow Postgres INT4.
    const maxWatchCap = Math.min(Math.max(durationMs ?? 0, MAX_SENSIBLE_WATCH_MS), MAX_PG_INT4);
    const watchedMs = clampInt4(Math.min(rawWatchedMs, maxWatchCap)) ?? 0;
    // Tautulli stores view_offset in seconds on newer builds, or milliseconds on older builds/entries
    // (including entries missing metadata.duration, where values > 86,400 cannot plausibly be seconds).
    const rawOffset = Math.max(num(h.view_offset) ?? 0, 0);
    const offsetAlreadyMs =
      (durationMs !== undefined && rawOffset > durationMs / 1000 + 60)
      || rawOffset > 86_400
      || (rawOffset >= 1000 && rawOffset % 1000 === 0 && watchedSec > 0 && Math.abs(rawOffset / 1000 - watchedSec) < Math.abs(rawOffset - watchedSec));
    const positionMs = clampInt4(offsetAlreadyMs ? rawOffset : rawOffset * 1000) ?? 0;

    const title = str(meta.title) || str(meta.full_title) || 'Untitled';
    const showTitle = rawType === 'episode' || rawType === 'track' ? str(meta.grandparent_title) : undefined;
    const albumTitle = rawType === 'track' ? str(meta.parent_title) : undefined;
    const season = rawType === 'episode' ? clampOptionalIndex(num(meta.parent_media_index)) : undefined;
    const episode = rawType === 'episode' || rawType === 'track' ? clampOptionalIndex(num(meta.media_index)) : undefined;
    const year = clampOptionalIndex(num(meta.year));
    const ratingKey = str(h.rating_key) ?? String(id);
    const aliases = parseTautulliGuid(str(meta.guid), rawType);
    const decision = normalizeDecision(str(info.transcode_decision));
    const location = str(h.location)?.toLowerCase();

    const player: TautulliPlay['player'] = {
      ...(str(h.player) ? { title: str(h.player) } : {}),
      ...(str(h.product) ? { product: str(h.product) } : {}),
      ...(str(h.platform) ? { platform: str(h.platform) } : {}),
      ...(str(h.ip_address) ? { address: str(h.ip_address) } : {}),
      ...(location === 'lan' ? { local: true } : location === 'wan' ? { local: false } : {}),
    };
    const stream: Record<string, unknown> = {
      ...(num(h.bandwidth) ? { bandwidth: num(h.bandwidth) } : {}),
      ...(location === 'lan' || location === 'wan' ? { location } : {}),
      ...(h.relayed !== undefined ? { relayed: Boolean(num(h.relayed)) } : {}),
      ...(str(info.video_decision) ? { videoDecision: str(info.video_decision) } : {}),
      ...(str(info.audio_decision) ? { audioDecision: str(info.audio_decision) } : {}),
      ...(str(info.subtitle_decision) ? { subtitleDecision: str(info.subtitle_decision) } : {}),
      ...(str(info.video_codec) ? { videoCodec: str(info.video_codec) } : {}),
      ...(str(info.audio_codec) ? { audioCodec: str(info.audio_codec) } : {}),
      ...(str(info.video_full_resolution) || str(info.video_resolution) ? { videoResolution: str(info.video_full_resolution) || str(info.video_resolution) } : {}),
      ...(str(info.transcode_video_codec) ? { transcodeVideoCodec: str(info.transcode_video_codec) } : {}),
      ...(str(info.transcode_audio_codec) ? { transcodeAudioCodec: str(info.transcode_audio_codec) } : {}),
      ...(info.transcode_hw_decoding || info.transcode_hw_encoding ? { transcodeHw: Boolean(num(info.transcode_hw_decoding) || num(info.transcode_hw_encoding)) } : {}),
      ...(str(h.ip_address) ? { ip: str(h.ip_address) } : {}),
    };

    plays.push({
      id,
      referenceId: num(h.reference_id) ?? id,
      ratingKey,
      mediaType: rawType,
      title,
      showTitle,
      albumTitle,
      year,
      season,
      episode,
      aliases,
      accountId: rawUid,
      accountName,
      accountThumb,
      startedAt,
      stoppedAt,
      watchedMs,
      positionMs: positionMs || watchedMs,
      durationMs,
      decision,
      player,
      stream,
    });

    if (rawType === 'movie') movies++;
    else if (rawType === 'episode') episodes++;
    else tracks++;
    totalMs += watchedMs;
    if (startedAt < minAt) minAt = startedAt;
    if (stoppedAt > maxAt) maxAt = stoppedAt;

    const u = userStats.get(rawUid) ?? {
      userId: rawUid,
      username: str(uRow?.username) || accountName,
      friendlyName: str(uRow?.friendly_name),
      email: str(uRow?.email),
      thumb: accountThumb,
      plays: 0,
    };
    u.plays++;
    userStats.set(rawUid, u);
  }

  const warnings: string[] = [];
  if (skipped > 0) warnings.push(`Skipped ${skipped} non-library rows (clips, live TV or incomplete entries).`);
  return {
    source: { app: 'tautulli' },
    plays,
    users: [...userStats.values()].sort((a, b) => b.plays - a.plays),
    counts: { plays: plays.length, movies, episodes, tracks, users: userStats.size, hours: Math.round((totalMs / 3_600_000) * 10) / 10 },
    ...(Number.isFinite(minAt) && Number.isFinite(maxAt) ? { span: { from: new Date(minAt * 1000).toISOString(), to: new Date(maxAt * 1000).toISOString() } } : {}),
    warnings,
  };
}
